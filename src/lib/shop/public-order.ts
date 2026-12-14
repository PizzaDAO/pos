/**
 * The customer-facing view of an online order (audit 2026-11-18 pos P2-9,
 * security-pos.md L1): what /api/shop/orders returns to whoever holds the
 * order id. Staff attribution, the customer record id, the change counter,
 * hold/source/core extras and server-owned lifecycle markers stay server-side.
 */
import type { Order, OrderFulfillment } from "@/lib/db";

/** Fields of `fulfillment` that are server lifecycle state, not customer data. */
const PRIVATE_FULFILLMENT_KEYS = [
  "late_payment",
  "checkout_mode",
  "paid_at",
  "finalized_at",
] as const;

export type PublicShopOrder = Pick<
  Order,
  | "id"
  | "tenant_id"
  | "location_id"
  | "order_number"
  | "status"
  | "channel"
  | "currency"
  | "items"
  | "discount_cents"
  | "totals"
  | "notes"
  | "created_at"
  | "updated_at"
> & { fulfillment: Partial<OrderFulfillment> | null };

export function toPublicShopOrder(order: Order): PublicShopOrder {
  let fulfillment: Partial<OrderFulfillment> | null = null;
  if (order.fulfillment) {
    const copy: Record<string, unknown> = { ...order.fulfillment };
    for (const k of PRIVATE_FULFILLMENT_KEYS) delete copy[k];
    fulfillment = copy as Partial<OrderFulfillment>;
  }
  return {
    id: order.id,
    tenant_id: order.tenant_id,
    location_id: order.location_id,
    order_number: order.order_number,
    status: order.status,
    channel: order.channel,
    currency: order.currency,
    items: order.items,
    discount_cents: order.discount_cents,
    totals: order.totals,
    notes: order.notes,
    fulfillment,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}

/** Online channels a storefront may show back to the customer. */
export function isStorefrontOrder(order: Pick<Order, "channel">): boolean {
  return (
    order.channel === "online_pickup" || order.channel === "online_delivery"
  );
}
