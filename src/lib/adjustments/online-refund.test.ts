/**
 * Refunding a paid ONLINE order (pos.md P1-6) through the existing refund
 * service, from the till and from the back office's Orders view
 * (`via: "admin"`):
 *  - real mode, PINs in use: the till needs a PIN switch-in (staff_required),
 *    the back office a live owner/manager PIN unlock (admin_pin_required); the
 *    approval threshold applies to a cashier exactly as for in-store orders;
 *  - another tenant's session is refused on either path;
 *  - Stripe online, gift card (balance restored) and crypto (recorded for a
 *    manual return) tenders are refunded as the service always has;
 *  - an unpaid order can't be refunded (order_unpaid).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { SessionUser } from "@/lib/auth/session";

const session = vi.hoisted(() => ({ user: null as SessionUser | null }));
vi.mock("@/lib/auth/session", () => ({
  getCurrentUser: vi.fn(async () => session.user),
}));
const mode = vi.hoisted(() => ({ real: true }));
vi.mock("@/lib/auth/signing-secret", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth/signing-secret")>()),
  isRealMode: () => mode.real,
  signingSecret: () => "online-refund-test-secret-0123456789abcdef",
}));

import {
  DEMO_LOCATION_DOWNTOWN_ID as L,
  DEMO_LOCATION_UPTOWN_ID as UPTOWN,
  DEMO_TENANT_ID as T,
  getPosDriver,
  type CreateOrderInput,
  type MembershipRole,
  type Order,
  type Payment,
} from "@/lib/db";
import {
  resetMockOrders,
  resetMockPayments,
  resetMockPinState,
} from "@/lib/db/mock";
import { hashPin } from "@/lib/auth/pin";
import { ADMIN_UNLOCK_COOKIE } from "@/lib/auth/admin-gate";
import { ACTIVE_STAFF_COOKIE } from "@/lib/auth/active-staff";
import { POST as unlockPOST } from "@/app/api/admin/unlock/route";
import { POST as tillPinPOST } from "@/app/api/terminal/pin/route";
import { POST as refundPOST } from "@/app/api/orders/[id]/refund/route";
import { POST as voidPOST } from "@/app/api/orders/[id]/void/route";
import {
  createGiftCardSale,
  findAccountByCode,
  redeemStoredValue,
} from "@/lib/giftcards/service";
import { getStoredValueStore } from "@/lib/giftcards/store";
import { resetMockStoredValue } from "@/lib/giftcards/store-mock";
import { takePayment } from "@/lib/payments/service";

const CARMELA = "80000000-0000-0000-0000-000000000002"; // manager
const CHRIS = "80000000-0000-0000-0000-000000000003"; // cashier, PIN 3333
const CARMELA_PIN = "482915";

let ip = 0;
const nextIp = () => `10.77.${Math.floor(++ip / 250)}.${ip % 250}`;

function user(
  tenantId: string,
  role: MembershipRole,
  id = `device-${role}`,
): SessionUser {
  return {
    id,
    email: `${id}@example.com`,
    memberships: [
      {
        id: `m-${id}`,
        user_id: id,
        tenant_id: tenantId,
        role,
        created_at: "2025-01-01T00:00:00.000Z",
      },
    ],
    isPlatformAdmin: false,
    real: true,
  };
}

async function onlineOrder(
  totalCents = 2000,
  channel: "online_pickup" | "online_delivery" = "online_delivery",
  status: Order["status"] = "paid",
): Promise<Order> {
  const input: CreateOrderInput = {
    id: randomUUID(),
    tenant_id: T,
    location_id: L,
    channel,
    currency: "USD",
    items: [],
    discount_cents: 0,
    totals: {
      subtotal_cents: totalCents,
      discount_cents: 0,
      taxable_cents: totalCents,
      tax_cents: 0,
      tip_cents: 0,
      total_cents: totalCents,
    },
    notes: null,
    status,
    fulfillment: {
      type: channel === "online_delivery" ? "delivery" : "pickup",
      scheduled_for: "asap",
      promised_at: new Date().toISOString(),
      contact: { name: "Ada", phone: "5550104242" },
    } as CreateOrderInput["fulfillment"],
  };
  return getPosDriver().createOrder(input);
}

async function tender(
  order: Order,
  over: Partial<Payment> = {},
): Promise<Payment> {
  const at = new Date(Date.now() - 60_000).toISOString();
  return getPosDriver().upsertPayment({
    id: randomUUID(),
    order_id: order.id,
    tenant_id: order.tenant_id,
    location_id: order.location_id,
    rail: "stripe_online",
    status: "captured",
    amount_cents: order.totals.total_cents,
    tip_cents: 0,
    application_fee_cents: 0,
    currency: "USD",
    charge_id: null,
    connect_account_id: null,
    crypto_tx_hash: null,
    crypto_chain: null,
    cash_tendered_cents: null,
    cash_change_cents: null,
    refunded_cents: 0,
    simulated: true,
    raw: null,
    created_at: at,
    updated_at: at,
    ...over,
  });
}

function refund(
  orderId: string,
  body: Record<string, unknown>,
  cookies: Record<string, string> = {},
  handler = refundPOST,
) {
  const cookie = Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("; ");
  return handler(
    new Request(`http://localhost/api/orders/${orderId}/refund`, {
      method: "POST",
      headers: {
        "x-forwarded-for": nextIp(),
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({
        requestId: `rq-${randomUUID()}`,
        reasonCode: "quality",
        ...body,
      }),
    }),
    { params: Promise.resolve({ id: orderId }) },
  );
}

async function adminUnlock(staffId: string, pin: string): Promise<string> {
  const res = await unlockPOST(
    new Request("http://localhost/api/admin/unlock", {
      method: "POST",
      headers: { "x-forwarded-for": nextIp() },
      body: JSON.stringify({ tenantId: T, staffId, pin }),
    }),
  );
  const m = new RegExp(`${ADMIN_UNLOCK_COOKIE}=([^;]+)`).exec(
    res.headers.get("set-cookie") ?? "",
  );
  if (!m) throw new Error(`unlock failed: ${res.status}`);
  return decodeURIComponent(m[1]!);
}

async function tillSwitchIn(staffId: string, pin: string): Promise<string> {
  const res = await tillPinPOST(
    new Request("http://localhost/api/terminal/pin", {
      method: "POST",
      headers: { "x-forwarded-for": nextIp() },
      body: JSON.stringify({ staffId, pin }),
    }),
  );
  const m = new RegExp(`${ACTIVE_STAFF_COOKIE}=([^;]+)`).exec(
    res.headers.get("set-cookie") ?? "",
  );
  if (!m) throw new Error(`switch-in failed: ${res.status}`);
  return decodeURIComponent(m[1]!);
}

const refunded = async (orderId: string) =>
  (await getPosDriver().listPaymentsForOrder(orderId)).reduce(
    (n, p) => n + p.refunded_cents,
    0,
  );

beforeAll(async () => {
  await getPosDriver().setStaffPinHash(T, CARMELA, hashPin(CARMELA_PIN));
});

beforeEach(async () => {
  mode.real = true;
  session.user = user(T, "owner");
  resetMockOrders();
  resetMockPayments();
  resetMockPinState();
  vi.stubEnv("STRIPE_SECRET_KEY", "");
  await getPosDriver().setAdjustmentPolicy(T, L, {
    refund_approval_cents: 1000,
    comp_approval_cents: 0,
    void_approval_cents: 0,
  });
});

describe("real mode, PINs in use: who may refund an online order", () => {
  it("the till needs a PIN switch-in", async () => {
    const order = await onlineOrder();
    await tender(order);
    const res = await refund(order.id, { amountCents: 500 });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("staff_required");
    expect(await refunded(order.id)).toBe(0);
  });

  it("a switched-in cashier refunds under the threshold; above it a manager PIN approves (same as in store)", async () => {
    const order = await onlineOrder(3000);
    await tender(order);
    const cookie = await tillSwitchIn(CHRIS, "3333");
    const small = await refund(
      order.id,
      { amountCents: 500 },
      { [ACTIVE_STAFF_COOKIE]: cookie },
    );
    expect(small.status).toBe(200);

    const requestId = `rq-${randomUUID()}`;
    const big = await refund(
      order.id,
      { amountCents: 1500, requestId },
      { [ACTIVE_STAFF_COOKIE]: cookie },
    );
    expect(big.status).toBe(403);
    expect((await big.json()).code).toBe("approval_required");
    const approved = await refund(
      order.id,
      {
        amountCents: 1500,
        requestId,
        approval: { staffId: CARMELA, pin: CARMELA_PIN },
      },
      { [ACTIVE_STAFF_COOKIE]: cookie },
    );
    expect(approved.status).toBe(200);
    expect((await approved.json()).record).toMatchObject({
      staff_id: CHRIS,
      approved_by: CARMELA,
    });
    expect(await refunded(order.id)).toBe(2000);
  });

  it("the back office needs a live owner/manager PIN unlock; then the manager refunds any amount", async () => {
    const order = await onlineOrder(3000);
    await tender(order);
    const locked = await refund(order.id, { amountCents: 2500, via: "admin" });
    expect(locked.status).toBe(403);
    expect((await locked.json()).code).toBe("admin_pin_required");
    // A till switch-in is not a back-office unlock.
    const tillCookie = await tillSwitchIn(CARMELA, CARMELA_PIN);
    const tillOnly = await refund(
      order.id,
      { amountCents: 2500, via: "admin" },
      { [ACTIVE_STAFF_COOKIE]: tillCookie },
    );
    expect((await tillOnly.json()).code).toBe("admin_pin_required");

    const cookie = await adminUnlock(CARMELA, CARMELA_PIN);
    const ok = await refund(
      order.id,
      { amountCents: 2500, via: "admin" },
      { [ADMIN_UNLOCK_COOKIE]: cookie },
    );
    expect(ok.status).toBe(200);
    expect((await ok.json()).record).toMatchObject({
      staff_id: CARMELA,
      status: "completed",
    });
    expect(await refunded(order.id)).toBe(2500);
    const audit = (await getPosDriver().listAuditLog(T)).filter(
      (a) => a.action === "payment_refund",
    );
    expect(
      audit.some(
        (a) => a.detail?.includes(order.id) && a.detail?.includes(CARMELA),
      ),
    ).toBe(true);
  });

  it("a cashier's device session can't use the back-office path, and it only refunds", async () => {
    const order = await onlineOrder();
    await tender(order);
    session.user = user(T, "cashier");
    const res = await refund(order.id, { amountCents: 500, via: "admin" });
    expect(res.status).toBe(403);
    expect(await refunded(order.id)).toBe(0);

    session.user = user(T, "owner");
    const cookie = await adminUnlock(CARMELA, CARMELA_PIN);
    const v = await refund(
      order.id,
      { via: "admin", reasonCode: "entry_error" },
      { [ADMIN_UNLOCK_COOKIE]: cookie },
      voidPOST,
    );
    expect(v.status).toBe(422);
    const bogus = await refund(
      order.id,
      { amountCents: 500, via: "root" },
      { [ADMIN_UNLOCK_COOKIE]: cookie },
    );
    expect(bogus.status).toBe(422);
  });

  it("another tenant's staff are refused on either path", async () => {
    const order = await onlineOrder();
    await tender(order);
    const { tenant } = await getPosDriver().createTenant({
      businessName: `Rival ${randomUUID().slice(0, 6)}`,
      ownerEmail: `rival-${randomUUID().slice(0, 6)}@example.com`,
    });
    session.user = user(tenant.id, "owner", "rival-owner");
    for (const via of [undefined, "admin"]) {
      const res = await refund(order.id, {
        amountCents: 500,
        ...(via ? { via } : {}),
      });
      expect(res.status).toBe(403);
    }
    expect(await refunded(order.id)).toBe(0);
  });
});

describe("back office without an owner/manager PIN, and location scope", () => {
  it("an owner device session is refused via admin when the tenant only has cashier PINs", async () => {
    const driver = getPosDriver();
    const { tenant } = await driver.createTenant({
      businessName: `Cashiers ${randomUUID().slice(0, 6)}`,
      ownerEmail: `cashiers-${randomUUID().slice(0, 6)}@example.com`,
    });
    const location = await driver.createLocation({
      tenant_id: tenant.id,
      name: "Only",
    });
    await driver.upsertStaff({
      id: randomUUID(),
      tenant_id: tenant.id,
      name: "Cash Ier",
      role: "cashier",
      active: true,
      pin_hash: hashPin("5151"),
      created_at: new Date().toISOString(),
    });
    const order = await driver.createOrder({
      id: randomUUID(),
      tenant_id: tenant.id,
      location_id: location.id,
      channel: "online_pickup",
      currency: "USD",
      items: [],
      discount_cents: 0,
      totals: {
        subtotal_cents: 1000,
        discount_cents: 0,
        taxable_cents: 1000,
        tax_cents: 0,
        tip_cents: 0,
        total_cents: 1000,
      },
      notes: null,
      status: "paid",
    });
    await tender(order);
    session.user = user(tenant.id, "owner", "cashier-shop-owner");
    const res = await refund(order.id, { amountCents: 500, via: "admin" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("staff_pin_required");
    expect(await refunded(order.id)).toBe(0);
    // With no PINs at all in demo mode the device role still works (unchanged).
    mode.real = false;
    expect(
      (await refund(order.id, { amountCents: 500, via: "admin" })).status,
    ).toBe(200);
  });

  it("staff scoped to another location can't refund here, at the till or in the back office", async () => {
    const driver = getPosDriver();
    const order = await onlineOrder(3000);
    await tender(order);
    try {
      await driver.updateStaffProfile(T, CHRIS, { location_ids: [UPTOWN] });
      await driver.updateStaffProfile(T, CARMELA, { location_ids: [UPTOWN] });
      const till = await tillSwitchIn(CHRIS, "3333");
      const a = await refund(
        order.id,
        { amountCents: 500 },
        { [ACTIVE_STAFF_COOKIE]: till },
      );
      expect(a.status).toBe(403);
      expect((await a.json()).code).toBe("location_forbidden");
      const admin = await adminUnlock(CARMELA, CARMELA_PIN);
      const b = await refund(
        order.id,
        { amountCents: 500, via: "admin" },
        { [ADMIN_UNLOCK_COOKIE]: admin },
      );
      expect(b.status).toBe(403);
      expect((await b.json()).code).toBe("location_forbidden");
      expect(await refunded(order.id)).toBe(0);

      // Scoped to this location (or to none): allowed.
      await driver.updateStaffProfile(T, CARMELA, {
        location_ids: [UPTOWN, L],
      });
      const admin2 = await adminUnlock(CARMELA, CARMELA_PIN);
      const c = await refund(
        order.id,
        { amountCents: 500, via: "admin" },
        { [ADMIN_UNLOCK_COOKIE]: admin2 },
      );
      expect(c.status).toBe(200);
    } finally {
      await driver.updateStaffProfile(T, CHRIS, { location_ids: [] });
      await driver.updateStaffProfile(T, CARMELA, { location_ids: [] });
    }
  });
});

describe("tenders of an online order (back office, demo mode)", () => {
  beforeEach(() => {
    mode.real = false;
    resetMockStoredValue();
  });

  it("Stripe online: partial, then the rest, per tender", async () => {
    const order = await onlineOrder(2000, "online_pickup");
    const card = await tender(order, { rail: "stripe_online" });
    const first = await refund(order.id, {
      amountCents: 700,
      paymentId: card.id,
      via: "admin",
    });
    expect(first.status).toBe(200);
    expect(await refunded(order.id)).toBe(700);
    const rest = await refund(order.id, {
      amountCents: 1300,
      paymentId: card.id,
      via: "admin",
    });
    expect(rest.status).toBe(200);
    expect(await refunded(order.id)).toBe(2000);
    expect((await getPosDriver().getOrder(order.id))!.status).toBe("refunded");
    const more = await refund(order.id, { amountCents: 1, via: "admin" });
    expect(more.status).toBe(409);
  });

  it("gift card: the refund goes back on the card", async () => {
    const sale = await createGiftCardSale({
      tenantId: T,
      locationId: L,
      orderId: randomUUID(),
      amountCents: 5000,
      channel: "in_store",
      currency: "USD",
    });
    await takePayment({
      paymentId: randomUUID(),
      orderId: sale.order.id,
      tenantId: T,
      locationId: L,
      rail: "cash",
      amountCents: 5000,
      tipCents: 0,
      currency: "USD",
    });
    const order = await onlineOrder(2000, "online_pickup", "awaiting_payment");
    const account = (await findAccountByCode(T, sale.code!))!;
    const { payment } = await redeemStoredValue({
      order: (await getPosDriver().getOrder(order.id))!,
      account,
      paymentId: randomUUID(),
      amountCents: null,
      actorId: null,
      staffId: null,
    });
    const balance = async () =>
      (await (await getStoredValueStore()).getAccount(T, account.id))!
        .balance_cents;
    expect(await balance()).toBe(3000);
    const res = await refund(order.id, {
      amountCents: 800,
      paymentId: payment.id,
      via: "admin",
    });
    expect(res.status).toBe(200);
    expect(await balance()).toBe(3800);
  });

  it("crypto: recorded, with the note to return it by hand", async () => {
    const order = await onlineOrder(2000, "online_delivery");
    await tender(order, { rail: "crypto_coinbase", crypto_tx_hash: "0xabc" });
    const res = await refund(order.id, { amountCents: 2000, via: "admin" });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.manualRefund).toBe(true);
    expect(body.note).toMatch(/manually/);
  });

  it("an unpaid online order can't be refunded", async () => {
    const order = await onlineOrder(2000, "online_pickup", "placed");
    await tender(order, { amount_cents: 500 });
    const res = await refund(order.id, { amountCents: 100, via: "admin" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("order_unpaid");
  });
});
