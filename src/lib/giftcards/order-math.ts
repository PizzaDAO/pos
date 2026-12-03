/**
 * The order-balance rules the stored-value writers enforce, as pure functions.
 * Same rules as src/lib/payments/service.ts (`orderDueCents`, covering and
 * settled tenders) and the SQL in 20261113000910_stored_value.sql; kept here so
 * the writers do not import the payment service (which imports them).
 */
import type { Order, Payment } from "@/lib/db";

/** Order statuses a stored-value tender can never be added to. */
export const UNPAYABLE_ORDER_STATUSES: readonly string[] = [
  "voided",
  "abandoned",
  "refunded",
];

export function dueCents(order: Pick<Order, "totals">): number {
  return Math.max(0, order.totals.total_cents - (order.totals.tip_cents ?? 0));
}

function sameCurrency(order: Pick<Order, "currency">, p: Pick<Payment, "currency">) {
  return p.currency.toUpperCase() === order.currency.toUpperCase();
}

/** Base cents of tenders that cover the balance (pending/authorized/captured). */
export function coveredCents(
  order: Pick<Order, "currency">,
  payments: readonly Payment[],
): number {
  return payments
    .filter(
      (p) =>
        sameCurrency(order, p) &&
        (p.status === "pending" || p.status === "authorized" || p.status === "captured"),
    )
    .reduce((n, p) => n + p.amount_cents, 0);
}

/** What the order still owes (never negative). */
export function remainingCents(
  order: Pick<Order, "currency" | "totals">,
  payments: readonly Payment[],
): number {
  return Math.max(0, dueCents(order) - coveredCents(order, payments));
}

/** Covering tenders (pending/authorized/captured) in the order's currency. */
function covering(order: Pick<Order, "currency">, payments: readonly Payment[]): Payment[] {
  return payments.filter(
    (p) =>
      sameCurrency(order, p) &&
      (p.status === "pending" || p.status === "authorized" || p.status === "captured"),
  );
}

/** The order's tip not yet carried by a covering tender (never negative). */
export function tipOwedCents(
  order: Pick<Order, "currency" | "totals">,
  payments: readonly Payment[],
): number {
  const carried = covering(order, payments).reduce((n, p) => n + p.tip_cents, 0);
  return Math.max(0, (order.totals.tip_cents ?? 0) - carried);
}

/** Smallest card charge the online card form can take (Stripe's USD minimum). */
export const MIN_CARD_CHARGE_CENTS = 50;

/**
 * The most a gift card / store credit may cover on this order (audit 2026-11-18
 * pos P1-5). A stored-value tender carries no tip, and an order is `paid` as
 * soon as its FOOD is covered, so on an ONLINE order that still owes a tip the
 * card must leave some of the food for the card form, whose tender carries the
 * tip: at least 1 cent, and enough that food + tip reach the card minimum.
 * In-store orders take their tip on the tender at the till: no cap.
 */
export function storedValueCapCents(
  order: Pick<Order, "channel" | "currency" | "totals">,
  payments: readonly Payment[],
): number {
  const remaining = remainingCents(order, payments);
  if (order.channel === "in_store") return remaining;
  const tip = tipOwedCents(order, payments);
  if (tip <= 0) return remaining;
  return Math.max(0, remaining - Math.max(1, MIN_CARD_CHARGE_CENTS - tip));
}

/**
 * The base money a settled tender still HOLDS: its amount less what was
 * refunded or is held by a pending refund (the tip absorbs a refund first, as
 * the tip / base caps do). SQL: sv_order_settled_cents.
 */
export function heldBaseCents(
  p: Pick<Payment, "amount_cents" | "tip_cents" | "refunded_cents" | "refund_reserved_cents">,
): number {
  const left = p.amount_cents + p.tip_cents - p.refunded_cents - (p.refund_reserved_cents ?? 0);
  return Math.max(0, Math.min(p.amount_cents, left));
}

/**
 * Settled (captured/authorized) base cents, NET of refunds, cover the amount
 * due. A partially refunded sale tender counts only what it still holds, so a
 * part-refunded, not-yet-settled sale never activates the card for the full
 * amount. (What the order still OWES, `remainingCents`, is not netted.)
 */
export function isSettled(
  order: Pick<Order, "currency" | "totals">,
  payments: readonly Payment[],
): boolean {
  const settled = payments
    .filter(
      (p) =>
        sameCurrency(order, p) && (p.status === "captured" || p.status === "authorized"),
    )
    .reduce((n, p) => n + heldBaseCents(p), 0);
  return settled >= dueCents(order);
}
