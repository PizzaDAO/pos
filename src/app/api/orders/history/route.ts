/**
 * GET /api/orders/history?tenantId=&locationId=[&date=yyyy-mm-dd][&q=][&channel=][&cursor=][&limit=]
 *
 * The till's and the back office's "Orders" search (pos.md P1-6): one business
 * day of a location's orders across EVERY channel (in store, online pickup,
 * online delivery, marketplace), newest first, with their money state, so staff
 * can find a paid online order and refund it from its payment screen.
 *
 *  - `date`: the location's business date (its time zone + day cutoff);
 *    default today there.
 *  - `q`: order number, customer name, or phone (see lib/orders/history).
 *  - `channel`: one of in_store | online_pickup | online_delivery | marketplace,
 *    or `online` (pickup + delivery). Default all.
 *  - `cursor` / `limit` (1..50, default 25): keyset pages; the response's
 *    `nextCursor` is null on the last page.
 *
 * One indexed SQL page (`listOrderHistory`), then the page's tenders and refund
 * requests in two batch reads. Carts, unpaid online checkouts and abandoned
 * ones are not listed. Tenant member + location in tenant, like GET /api/orders.
 */
import { NextResponse } from "next/server";
import { getPosDriver, type OrderChannel } from "@/lib/db";
import { requireTenantMember } from "@/lib/auth/api";
import { requireLocationInTenant } from "@/lib/auth/tenant-guard";
import { buildHistoryRows } from "@/lib/payments/open-orders";
import {
  businessDayRange,
  decodeCursor,
  encodeCursor,
  HISTORY_CHANNELS,
  HISTORY_HIDDEN_STATUSES,
  parseHistorySearch,
  safeZone,
  todayAt,
  type HistoryCursor,
} from "@/lib/orders/history";
import { isValidDate } from "@/lib/owner-reports";

export const runtime = "nodejs";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;

function channelsFor(
  raw: string | null,
): readonly OrderChannel[] | null | "invalid" {
  if (!raw || raw === "all") return null;
  if (raw === "online") return ["online_pickup", "online_delivery"];
  return (HISTORY_CHANNELS as readonly string[]).includes(raw)
    ? [raw as OrderChannel]
    : "invalid";
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const tenantId = searchParams.get("tenantId");
  const locationId = searchParams.get("locationId");
  if (!tenantId || !locationId) {
    return NextResponse.json(
      { error: "tenantId and locationId are required." },
      { status: 400 },
    );
  }
  const auth = await requireTenantMember(tenantId);
  if (!auth.ok) return auth.res;
  const locationDenied = await requireLocationInTenant(tenantId, locationId);
  if (locationDenied) return locationDenied.res;

  const channels = channelsFor(searchParams.get("channel"));
  if (channels === "invalid") {
    return NextResponse.json({ error: "Unknown channel." }, { status: 422 });
  }
  const rawLimit = Number(searchParams.get("limit") ?? DEFAULT_LIMIT);
  const limit = Number.isSafeInteger(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), MAX_LIMIT)
    : DEFAULT_LIMIT;
  let before: HistoryCursor | null;
  try {
    before = decodeCursor(searchParams.get("cursor"));
  } catch {
    return NextResponse.json({ error: "Invalid cursor." }, { status: 422 });
  }

  const driver = getPosDriver();
  const location = (await driver.listLocations(tenantId)).find(
    (l) => l.id === locationId,
  );
  const timezone = safeZone(location?.timezone);
  const cutoff = Number(location?.business_day_cutoff_minutes ?? 0) || 0;
  const date = searchParams.get("date") || todayAt(timezone, cutoff);
  if (!isValidDate(date)) {
    return NextResponse.json(
      { error: "date must be yyyy-mm-dd." },
      { status: 422 },
    );
  }
  const { from, to } = businessDayRange(date, timezone, cutoff);

  // One extra row says whether another page exists.
  const page = await driver.listOrderHistory(tenantId, locationId, {
    from,
    to,
    channels: channels ?? undefined,
    excludeStatuses: HISTORY_HIDDEN_STATUSES,
    search: parseHistorySearch(searchParams.get("q")),
    before,
    limit: limit + 1,
  });
  const orders = page.slice(0, limit);
  const ids = orders.map((o) => o.id);
  const [payments, adjustments] = await Promise.all([
    driver.listPaymentsForOrders(ids),
    driver.listOrderAdjustmentsForOrders(ids),
  ]);
  const last = orders[orders.length - 1];
  return NextResponse.json({
    orders: buildHistoryRows(orders, payments, adjustments),
    nextCursor: page.length > limit && last ? encodeCursor(last) : null,
    date,
    timezone,
  });
}
