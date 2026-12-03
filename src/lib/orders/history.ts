/**
 * Order history search (pos.md P1-6, P2-4): the pure rules shared by the
 * driver's `listOrderHistory` (SQL on Supabase, in memory on the mock), the
 * `/api/orders/history` route and the till's open-orders list. No I/O.
 *
 *  - The search term is sanitized here, ONCE, to letters, digits, spaces,
 *    apostrophes and hyphens: the Supabase driver puts it in a PostgREST `or()`
 *    filter, where `, . : ( ) " * %` would change the query.
 *  - A term matches the order number, the per-order contact name, the call-out
 *    name, or (a term with no letters and 4+ digits) the contact phone with its
 *    non-digits stripped, so "555-1234" finds "(555) 123-4567". In SQL the
 *    stripped phone is the computed column `contact_phone_digits(orders)`
 *    (migration 20261203000110).
 *  - Days are the LOCATION's business day (time zone + cutoff), as half-open
 *    UTC ranges [from, to).
 */
import type { Order, OrderChannel, OrderStatus } from "@/lib/db/menu-types";
import { isGuid, isIsoTimestamp } from "@/lib/db/paging";
import {
  businessDay,
  isValidDate,
  isValidTimezone,
  localClock,
} from "@/lib/owner-reports";

/** The header fields a history / open-orders row needs (no item graph). */
export type OrderHistoryHead = Pick<
  Order,
  | "id"
  | "tenant_id"
  | "location_id"
  | "status"
  | "channel"
  | "currency"
  | "order_number"
  | "totals"
  | "discount_cents"
  | "fulfillment"
  | "core_ext"
  | "created_at"
>;

/** A sanitized search term (see the module comment). */
export interface HistorySearch {
  /** Letters, digits, spaces, apostrophes and hyphens only; never empty. */
  text: string;
  /** Digits to match against the phone, or null (term has letters / < 4 digits). */
  digits: string | null;
}

/** Statuses that are never listed in history: a cart, or a checkout nobody paid. */
export const HISTORY_HIDDEN_STATUSES: readonly OrderStatus[] = [
  "draft",
  "awaiting_payment",
  "abandoned",
];

/** Channels a history view can filter to. */
export const HISTORY_CHANNELS: readonly OrderChannel[] = [
  "in_store",
  "online_pickup",
  "online_delivery",
  "marketplace",
];

export const SEARCH_MAX_LENGTH = 64;

export function parseHistorySearch(
  raw: string | null | undefined,
): HistorySearch | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.normalize("NFKC").slice(0, SEARCH_MAX_LENGTH);
  const text = trimmed
    .replace(/[^\p{L}\p{N}' -]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  const digits = trimmed.replace(/\D/g, "");
  const hasLetters = /\p{L}/u.test(text);
  return {
    text,
    digits: !hasLetters && digits.length >= PHONE_MIN_DIGITS ? digits : null,
  };
}

/** `ilike` pattern (PostgREST `*` wildcards) for the text fields. */
export function textPattern(s: HistorySearch): string {
  return `*${s.text.replace(/ /g, "*")}*`;
}

/** Fewest digits that search the phone (fewer would match most numbers). */
export const PHONE_MIN_DIGITS = 4;

/** The contact phone with every non-digit removed (SQL: contact_phone_digits). */
export function phoneDigits(phone: string | null | undefined): string {
  return typeof phone === "string" ? phone.replace(/\D/g, "") : "";
}

/** `like` pattern on the stripped phone: the digits as one run. */
export function phonePattern(digits: string): string {
  return `*${digits}*`;
}

/** SQL `ilike` with `*` as `%` (the mock driver's mirror of PostgREST). */
export function ilikeMatch(
  value: string | null | undefined,
  pattern: string,
): boolean {
  if (typeof value !== "string") return false;
  const re = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${re}$`, "is").test(value);
}

export function contactOf(order: Pick<Order, "fulfillment" | "core_ext">): {
  name: string | null;
  phone: string | null;
} {
  const c = (
    order.fulfillment as
      | { contact?: { name?: unknown; phone?: unknown } }
      | undefined
  )?.contact;
  const callout = order.core_ext?.callout_name;
  const name =
    (typeof c?.name === "string" && c.name.trim()) ||
    (typeof callout === "string" && callout.trim()) ||
    null;
  const phone =
    typeof c?.phone === "string" && c.phone.trim() ? c.phone.trim() : null;
  return { name, phone };
}

/** Does an order match a search (exactly what the SQL filter does)? */
export function matchesHistorySearch(
  order: Pick<Order, "order_number" | "fulfillment" | "core_ext">,
  s: HistorySearch,
): boolean {
  const p = textPattern(s);
  const c = (
    order.fulfillment as
      | { contact?: { name?: unknown; phone?: unknown } }
      | undefined
  )?.contact;
  if (ilikeMatch(order.order_number, p)) return true;
  if (ilikeMatch(typeof c?.name === "string" ? c.name : null, p)) return true;
  if (ilikeMatch(order.core_ext?.callout_name ?? null, p)) return true;
  if (
    s.digits &&
    ilikeMatch(
      phoneDigits(typeof c?.phone === "string" ? c.phone : null),
      phonePattern(s.digits),
    )
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Business days
// ---------------------------------------------------------------------------

/** UTC ms of a local wall-clock time in `tz` (DST-correct to the minute). */
function wallToUtc(
  y: number,
  mo: number,
  d: number,
  minutes: number,
  tz: string,
): number {
  const target = Date.UTC(y, mo - 1, d, 0, minutes);
  let t = target;
  for (let i = 0; i < 3; i++) {
    const c = localClock(new Date(t).toISOString(), tz);
    const wall = Date.UTC(c.y, c.mo - 1, c.d, c.h, c.mi);
    if (wall === target) break;
    t += target - wall;
  }
  return t;
}

/** A usable zone: the location's when valid, else UTC. */
export function safeZone(tz: string | null | undefined): string {
  return tz && isValidTimezone(tz) ? tz : "UTC";
}

/** Today's business date ("yyyy-mm-dd") at a location. */
export function todayAt(
  tz: string,
  cutoffMinutes = 0,
  now: Date = new Date(),
): string {
  return businessDay(now.toISOString(), safeZone(tz), cutoffMinutes).date;
}

/** The half-open UTC range [from, to) of one business date at a location. */
export function businessDayRange(
  date: string,
  tz: string,
  cutoffMinutes = 0,
): { from: string; to: string } {
  if (!isValidDate(date)) throw new Error("invalid date");
  const zone = safeZone(tz);
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const cutoff = Number.isFinite(cutoffMinutes) ? cutoffMinutes : 0;
  const from = wallToUtc(y, mo, d, cutoff, zone);
  const to = wallToUtc(y, mo, d + 1, cutoff, zone);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
}

// ---------------------------------------------------------------------------
// Keyset cursor (newest first)
// ---------------------------------------------------------------------------

export interface HistoryCursor {
  created_at: string;
  id: string;
}

export function encodeCursor(c: HistoryCursor): string {
  return `${c.created_at}_${c.id}`;
}

/** Parse a cursor; null when absent, throws on a malformed one. */
export function decodeCursor(
  raw: string | null | undefined,
): HistoryCursor | null {
  if (!raw) return null;
  const i = raw.lastIndexOf("_");
  const created_at = raw.slice(0, i);
  const id = raw.slice(i + 1);
  if (i <= 0 || !isIsoTimestamp(created_at) || !isGuid(id))
    throw new Error("invalid cursor");
  return { created_at: utcTimestamp(created_at), id };
}

/**
 * An ISO timestamp in `Z` form, KEEPING its sub-millisecond digits (Postgres
 * stores microseconds: rounding a keyset bound to milliseconds could skip a
 * row created in the same millisecond). A literal `+` is unsafe in a PostgREST
 * filter, so `+00:00` becomes `Z`; any other offset is converted.
 */
export function utcTimestamp(iso: string): string {
  if (iso.endsWith("Z")) return iso;
  if (iso.endsWith("+00:00")) return `${iso.slice(0, -6)}Z`;
  return new Date(iso).toISOString();
}

/** Newest first by (created_at, id): the history's total order. */
export function newestFirst(a: HistoryCursor, b: HistoryCursor): number {
  return b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);
}

/** Strictly after `cursor` in newest-first order. */
export function isBeforeCursor(
  o: HistoryCursor,
  cursor: HistoryCursor,
): boolean {
  return (
    o.created_at < cursor.created_at ||
    (o.created_at === cursor.created_at && o.id < cursor.id)
  );
}
