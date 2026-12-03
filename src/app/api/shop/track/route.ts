/**
 * Customer order tracking feed — GET /api/shop/track?orderId=
 *
 * Returns the order's current status + (for delivery) the live delivery state.
 * This is the endpoint the customer tracking page polls through the REALTIME
 * polling seam (`src/lib/realtime/`), so status advances (placed → in_kitchen →
 * ready → out_for_delivery → completed) and driver/ETA updates appear without a
 * websocket. Refreshing the delivery here also pulls provider tracking (simulated
 * driver/ETA for in-house, provider tracking ref for DoorDash).
 *
 * PUBLIC: the unguessable order UUID is the customer's capability. Only ONLINE
 * orders are trackable here (in-store orders 404) so terminal orders are never
 * exposed through the public storefront.
 *
 * Audit 2026-11-18 pos P2-5: rate-limited per IP and per order; the provider is
 * pulled at most once per 30 s per delivery (every other poll reads the stored
 * record); and the delivery is returned as a customer-safe projection
 * (`toPublicDelivery`), never the raw record.
 *
 * No env vars required.
 */
import { NextResponse } from "next/server";
import { getPosDriver } from "@/lib/db";
import {
  TRACK_REFRESH_MIN_INTERVAL_MS,
  refreshDelivery,
} from "@/lib/delivery/service";
import { toPublicDelivery } from "@/lib/delivery/public";
import { captureError } from "@/lib/observability";
import { enforceSharedRateLimit } from "@/lib/security";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const orderId = searchParams.get("orderId");
  if (!orderId) {
    return NextResponse.json(
      { error: "orderId is required." },
      { status: 400 },
    );
  }
  const limited = await enforceSharedRateLimit(request, "track", {
    keys: [`order:${orderId}`],
  });
  if (limited) return limited;

  const driver = getPosDriver();
  const order = await driver.getOrder(orderId).catch(() => null);
  if (
    !order ||
    order.channel === "in_store" ||
    order.channel === "marketplace"
  ) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }

  let delivery = await driver.getDeliveryForOrder(orderId);
  // Pull live provider state when there's a dispatched delivery to track.
  // A provider error or timeout (DoorDash brown-out) falls back to the stored
  // record: the tracker keeps working instead of getting a 500.
  if (delivery) {
    const stored = delivery;
    delivery =
      (await refreshDelivery(stored.id, {
        minIntervalMs: TRACK_REFRESH_MIN_INTERVAL_MS,
      }).catch((err) => {
        captureError(err, {
          scope: "track-refresh-delivery",
          orderId,
          deliveryId: stored.id,
        });
        return null;
      })) ?? stored;
  }

  return NextResponse.json(
    {
      order: {
        id: order.id,
        order_number: order.order_number,
        status: order.status,
        channel: order.channel,
        currency: order.currency,
        totals: order.totals,
        // Server-owned lifecycle markers are not part of the public view.
        fulfillment: order.fulfillment
          ? (({
              late_payment,
              checkout_mode,
              paid_at,
              finalized_at,
              ...pub
            }) => {
              void late_payment;
              void checkout_mode;
              void paid_at;
              void finalized_at;
              return pub;
            })(order.fulfillment)
          : null,
        // Money settled after the checkout expired: "unresolved" until the
        // restaurant accepts or refunds it, then "accepted"/"refunded".
        // ("refund_owed_manual" = a refund is on its way but is sent by hand.)
        late_payment:
          order.fulfillment?.late_payment &&
          order.fulfillment.late_payment.kind !== "duplicate"
            ? (order.fulfillment.late_payment.resolved ?? "unresolved")
            : null,
        created_at: order.created_at,
        updated_at: order.updated_at,
      },
      delivery: delivery ? toPublicDelivery(delivery) : null,
      serverTime: new Date().toISOString(),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
