/**
 * Online-order intake — POST /api/shop/orders
 *
 * The single entry point for a customer placing an order from /shop. It:
 *  1. Resolves the customer (guest upsert by email) via the DB abstraction.
 *  2. Validates the requested fulfillment time against store hours + prep
 *     (ASAP) or the scheduling window (scheduled) — server-side, never trusting
 *     the client.
 *  3. For DELIVERY: re-quotes the address through the DeliveryProvider (the zone
 *     GATE — out-of-zone/below-minimum is rejected here too) and folds the
 *     delivery fee into the order. The quote (provider, quote id, ETA) is
 *     PERSISTED on the order; the delivery is dispatched only after payment.
 *  4. Creates the order with the correct CHANNEL (online_pickup/online_delivery)
 *     and status `awaiting_payment`: it is invisible to the KDS, inventory is not
 *     depleted and nothing is dispatched until payment settles
 *     (`finalizeOnlinePayment`, src/lib/shop/finalize.ts). An unpaid order is
 *     abandoned by the sweeper (src/lib/shop/lifecycle.ts) or the cancel route.
 *
 * Idempotent on the client order UUID (the client keeps ONE id per checkout, so
 * retries reuse the same order): an existing `awaiting_payment`/paid order is
 * returned unchanged; an `abandoned` one is 409 and the client mints a new id.
 * No env vars required — payments + delivery providers run simulated with none.
 */
import { NextResponse } from "next/server";
import {
  getPosDriver,
  type CreateOrderInput,
  type DeliveryAddress,
  type OrderFulfillment,
  type OrderItem,
} from "@/lib/db";
import { computeOrderTotals } from "@/lib/pricing";
import { RepriceError, repriceItems } from "@/lib/shop/reprice";
import { enforceRateLimit, isMoneyCents } from "@/lib/security";
import { ensureCustomer } from "@/lib/shop/auth";
import { resolveStorefrontLocation } from "@/lib/shop/resolve-location";
import {
  asapAvailability,
  checkScheduledTime,
  usableTimeZone,
} from "@/lib/shop/scheduling";
import { quoteDelivery } from "@/lib/delivery/service";
import { deploymentCheckoutMode } from "@/lib/payments/env";
import {
  ONLINE_PAYMENT_UNAVAILABLE_CODE,
  ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
  anyOnlinePaymentAllowed,
} from "@/lib/shop/training-online";
import { DeliveryUnavailableError } from "@/lib/delivery";
import { captureError } from "@/lib/observability";
import { scheduledFireAt } from "@/lib/kds/fire";
import {
  canUseOnlineOrdering,
  resolveEntitlements,
} from "@/lib/saas/entitlements";
import { DELIVERY_UNAVAILABLE_MESSAGE, UpstreamTimeoutError } from "@/lib/net/timeout";

export const runtime = "nodejs";

interface ShopOrderBody {
  id: string;
  /** Storefront tenant slug (locations.slug is only unique per tenant). */
  tenantSlug?: string;
  locationSlug: string;
  items: OrderItem[];
  fulfillmentType: "pickup" | "delivery";
  scheduledFor: "asap" | string;
  customer: { email: string; name?: string; phone?: string };
  address?: DeliveryAddress;
  deliveryNotes?: string;
  notes?: string;
  tipCents?: number;
}

function isValid(body: unknown): body is ShopOrderBody {
  if (!body || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.id === "string" &&
    typeof b.locationSlug === "string" &&
    Array.isArray(b.items) &&
    (b.fulfillmentType === "pickup" || b.fulfillmentType === "delivery") &&
    (b.scheduledFor === "asap" || typeof b.scheduledFor === "string") &&
    typeof b.customer === "object" &&
    b.customer !== null &&
    typeof (b.customer as Record<string, unknown>).email === "string"
  );
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const ADDRESS_MAX: Record<string, number> = {
  line1: 120,
  line2: 80,
  city: 80,
  region: 40,
  postal_code: 20,
  country: 2,
};

/** Every present address field must be a string within its length cap. */
function addressWithinLimits(address: unknown): boolean {
  if (!address || typeof address !== "object") return false;
  const a = address as Record<string, unknown>;
  return Object.entries(ADDRESS_MAX).every(
    ([k, max]) =>
      a[k] === undefined ||
      a[k] === null ||
      (typeof a[k] === "string" && (a[k] as string).length <= max),
  );
}

/** A trimmed, length-bounded optional string from client input, else null. */
function cleanText(v: unknown, max: number): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
}

export async function POST(request: Request) {
  // Unauthenticated intake: rate-limit per IP to blunt order-spam.
  const limited = enforceRateLimit(request, "orders");
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  if (!isValid(body)) {
    return NextResponse.json(
      { error: "Malformed order payload." },
      { status: 422 },
    );
  }

  const email = body.customer.email.trim();
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    return NextResponse.json(
      { error: "Enter a valid email address." },
      { status: 422 },
    );
  }
  body.customer.email = email;
  if (body.address && !addressWithinLimits(body.address)) {
    return NextResponse.json(
      { error: "Delivery address fields are too long." },
      { status: 422 },
    );
  }

  const driver = getPosDriver();

  // Idempotency: if this order id was already placed, return it unchanged.
  const existing = await driver.getOrder(body.id);
  if (existing) {
    // A marketplace order is never visible to the storefront.
    if (existing.channel === "marketplace") {
      return NextResponse.json({ error: "Order not found." }, { status: 404 });
    }
    // An abandoned checkout can never be revived: the client must start again
    // with a fresh order id.
    if (existing.status === "abandoned") {
      return NextResponse.json(
        {
          error: "This checkout expired. Please start again.",
          code: "checkout_abandoned",
        },
        { status: 409 },
      );
    }
    const delivery = await driver.getDeliveryForOrder(existing.id);
    return NextResponse.json({ order: existing, delivery }, { status: 200 });
  }

  // The tenant is derived from the resolved location — never the client.
  const resolved = await resolveStorefrontLocation({
    tenantSlug: body.tenantSlug,
    locationSlug: body.locationSlug,
  });
  if (!resolved.ok) {
    return NextResponse.json(
      { error: resolved.error },
      { status: resolved.status },
    );
  }
  const location = resolved.location;
  const tenantId = location.tenant_id;
  const locationId = location.id;

  // Training on a live database: no online rail could take real money here, so
  // refuse before an unpayable order is created (audit H3).
  if (!anyOnlinePaymentAllowed(tenantId)) {
    return NextResponse.json(
      {
        error: ONLINE_PAYMENT_UNAVAILABLE_MESSAGE,
        code: ONLINE_PAYMENT_UNAVAILABLE_CODE,
      },
      { status: 503 },
    );
  }

  // ---- Plan gate: online ordering requires the Pro plan or higher. ----------
  // The tenant's subscription tier gates customer online ordering (Phase 6). A
  // Starter-plan tenant's storefront cannot accept online orders; the server is
  // authoritative here even though the storefront also reflects it.
  // Independent reads in parallel (were three sequential round trips); the
  // gates below still run in the same order.
  const [subscription, settings, menu] = await Promise.all([
    driver.getSubscription(tenantId),
    driver.getStoreSettings(tenantId, locationId),
    driver.getMenu(tenantId, locationId),
  ]);
  const onlineGate = canUseOnlineOrdering(resolveEntitlements(subscription));
  if (!onlineGate.allowed) {
    return NextResponse.json(
      { error: onlineGate.reason, code: "plan_limit" },
      { status: 402 },
    );
  }

  const fulfillment = settings.fulfillment;
  if (!fulfillment) {
    return NextResponse.json(
      { error: "Online ordering is not configured for this location." },
      { status: 422 },
    );
  }

  // NEVER trust client prices: rebuild every line from the location's menu
  // (86'd items excluded, per-location overrides applied).
  let activeItems: OrderItem[];
  try {
    activeItems = repriceItems(menu, body.items);
  } catch (err) {
    if (err instanceof RepriceError) {
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    throw err;
  }
  if (activeItems.length === 0) {
    return NextResponse.json({ error: "Cart is empty." }, { status: 422 });
  }

  // Tip: a non-negative integer, capped at 100% of the (repriced) subtotal.
  const tipCents = body.tipCents ?? 0;
  const itemsSubtotal = computeOrderTotals({
    items: activeItems,
    discountCents: 0,
    taxRateBps: 0,
  }).subtotal_cents;
  if (!isMoneyCents(tipCents) || tipCents > itemsSubtotal) {
    return NextResponse.json(
      { error: "Invalid tip amount." },
      { status: 422 },
    );
  }

  // ---- Fulfillment-type gate ------------------------------------------------
  if (body.fulfillmentType === "pickup" && !fulfillment.pickup_enabled) {
    return NextResponse.json(
      { error: "Pickup is not available at this location." },
      { status: 422 },
    );
  }
  if (body.fulfillmentType === "delivery" && !fulfillment.delivery_enabled) {
    return NextResponse.json(
      { error: "Delivery is not available at this location." },
      { status: 422 },
    );
  }

  // ---- Time gate (hours + prep / scheduling window) -------------------------
  // Hours are local to the LOCATION's zone, never the server's (UTC on Vercel).
  // No usable zone: the gate refuses (fail-safe) and staff are alerted.
  const now = new Date();
  const timeZone = location.timezone;
  if (!usableTimeZone(timeZone)) {
    captureError(new Error("location has no usable timezone"), {
      scope: "shop.orders.timezone",
      locationId,
      timezone: timeZone ?? null,
    });
  }
  let promisedAt: string;
  if (body.scheduledFor === "asap") {
    const avail = asapAvailability(fulfillment, now, timeZone);
    if (!avail.available || !avail.promisedAt) {
      return NextResponse.json(
        { error: avail.reason ?? "ASAP ordering is unavailable." },
        { status: 422 },
      );
    }
    promisedAt = avail.promisedAt;
  } else {
    const check = checkScheduledTime(
      fulfillment,
      now,
      new Date(body.scheduledFor),
      timeZone,
    );
    if (!check.ok || !check.promisedAt) {
      return NextResponse.json(
        { error: check.reason ?? "Invalid scheduled time." },
        { status: 422 },
      );
    }
    promisedAt = check.promisedAt;
  }

  // ---- Customer (guest upsert) ---------------------------------------------
  const contactName = cleanText(body.customer.name, 120);
  const contactPhone = cleanText(body.customer.phone, 40);
  const customer = await ensureCustomer({
    tenantId,
    email: body.customer.email,
    name: contactName,
    phone: contactPhone,
  });

  // ---- Subtotal (pre-delivery) so zone minimums are checked correctly -------
  const baseTotals = computeOrderTotals({
    items: activeItems,
    discountCents: 0,
    taxRateBps: settings.tax_rate_bps,
    tipCents: 0,
  });

  // ---- Delivery quote + zone gate ------------------------------------------
  let deliveryFeeCents = 0;
  let quotedProvider: import("@/lib/delivery").DeliveryProviderKey | null = null;
  let zoneId: string | null = null;
  let etaMinutes: number | null = null;
  let quoteExpiresAt: string | undefined;
  const pickupAddress: DeliveryAddress = {
    line1: fulfillment.pickup_address ?? "Pickup",
    city: "",
    region: "",
    postal_code: "",
    country: "US",
  };

  if (body.fulfillmentType === "delivery") {
    if (!body.address) {
      return NextResponse.json(
        { error: "Delivery address is required." },
        { status: 422 },
      );
    }
    try {
      const { provider, quote } = await quoteDelivery({
        tenantId,
        locationId,
        dropoff: body.address,
        pickup: pickupAddress,
        subtotalCents: baseTotals.subtotal_cents,
        currency: settings.currency,
        scheduledFor:
          body.scheduledFor === "asap" ? undefined : body.scheduledFor,
      });
      quotedProvider = provider;
      deliveryFeeCents = quote.fee.amount;
      zoneId = quote.quoteId ?? null;
      etaMinutes = quote.etaMinutes ?? null;
      quoteExpiresAt = quote.expiresAt;
    } catch (err) {
      if (err instanceof DeliveryUnavailableError) {
        return NextResponse.json(
          { error: err.message, deliverable: false },
          { status: 422 },
        );
      }
      // The provider did not answer in time (audit P1-7): a clean 503.
      if (err instanceof UpstreamTimeoutError) {
        return NextResponse.json(
          { error: DELIVERY_UNAVAILABLE_MESSAGE, deliverable: false },
          { status: 503 },
        );
      }
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Delivery quote failed." },
        { status: 502 },
      );
    }
  }

  // ---- Final totals: subtotal + delivery fee, taxed, + tip ------------------
  // The delivery fee is modeled as a non-taxable add-on folded into the order
  // total (kept out of the taxable base — common for delivery fees).
  const totals = computeOrderTotals({
    items: activeItems,
    discountCents: 0,
    taxRateBps: settings.tax_rate_bps,
    tipCents,
  });
  totals.total_cents += deliveryFeeCents;

  const orderFulfillment: OrderFulfillment = {
    type: body.fulfillmentType,
    scheduled_for: body.scheduledFor,
    promised_at: promisedAt,
    // A scheduled order is held off the KDS and the printer until its fire time
    // (promised - prep); see src/lib/kds/fire.ts.
    ...(body.scheduledFor !== "asap"
      ? { kitchen_fire_at: scheduledFireAt(promisedAt, fulfillment.prep_minutes) }
      : {}),
    // Which deployment kind owns this order's sweeping (prod vs staging).
    checkout_mode: deploymentCheckoutMode(),
    // Per-order contact (what the customer typed now), independent of the
    // stored customer record.
    contact: { name: contactName, phone: contactPhone },
    ...(body.fulfillmentType === "delivery"
      ? {
          address: body.address,
          zone_id: zoneId ?? undefined,
          delivery_provider: quotedProvider ?? undefined,
          eta_minutes: etaMinutes,
          ...(quoteExpiresAt ? { quote_expires_at: quoteExpiresAt } : {}),
          delivery_fee_cents: deliveryFeeCents,
          delivery_notes: body.deliveryNotes,
        }
      : {}),
  };

  const payload: CreateOrderInput = {
    id: body.id,
    tenant_id: tenantId,
    location_id: locationId,
    channel:
      body.fulfillmentType === "delivery" ? "online_delivery" : "online_pickup",
    currency: settings.currency,
    items: activeItems,
    discount_cents: 0,
    totals,
    notes: body.notes?.trim() ? body.notes.trim() : null,
    // Unpaid until a tender settles: off the KDS, no depletion, no dispatch.
    status: "awaiting_payment",
    customer_id: customer.id,
    fulfillment: orderFulfillment,
  };

  const order = await driver.createOrder(payload);

  // Delivery is dispatched by finalizeOnlinePayment once the order is paid.
  const delivery = null;
  // Don't echo the stored customer record (name/phone/verified) back to
  // whoever typed this email — only the id the client needs.
  return NextResponse.json(
    { order, customer: { id: customer.id }, delivery },
    { status: 201 },
  );
}
