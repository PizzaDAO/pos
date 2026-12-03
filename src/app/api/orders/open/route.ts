/**
 * GET /api/orders/open?tenantId=&locationId=[&view=recent]
 *
 * The till's unpaid in-store orders (balance > 0, live tenders only) plus the
 * live marketplace orders it must accept, computed server-side. Polled every
 * 15 s, so it reads as little as it can (pos.md P2-4):
 *  - in-store orders in an owing status, from SQL (`listOrderHistory`, channel
 *    and status filtered there, header fields only), newest first, in keyset
 *    pages, for the last OPEN_LOOKBACK_DAYS. Online orders no longer share a
 *    300-row window with them, so a busy online day can't push the morning's
 *    unpaid counter order off the list;
 *  - live marketplace orders, one small SQL page.
 *
 * `view=recent`: the last 50 in-store orders with their money state (kept for
 * older tills; the till now uses GET /api/orders/history).
 *
 * Tenant member + location scoped exactly like GET /api/orders.
 */
import { NextResponse } from "next/server";
import { getPosDriver } from "@/lib/db";
import { requireTenantMember } from "@/lib/auth/api";
import { requireLocationInTenant } from "@/lib/auth/tenant-guard";
import {
  MARKETPLACE_LIVE_STATUS_LIST,
  OWING_STATUS_LIST,
  selectOpenOrders,
  selectRecentOrders,
  type OpenOrderRow,
} from "@/lib/payments/open-orders";
import type { HistoryCursor, OrderHistoryHead } from "@/lib/orders/history";

export const runtime = "nodejs";

/** How far back an unpaid in-store order stays on the till. */
const OPEN_LOOKBACK_DAYS = 3;
/** Rows per SQL page, and the most in-store rows one poll scans. */
const PAGE = 200;
const OPEN_SCAN_CAP = 2000;
const MAX_ROWS = 50;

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

  const driver = getPosDriver();
  const from = new Date(
    Date.now() - OPEN_LOOKBACK_DAYS * 86_400_000,
  ).toISOString();

  if (searchParams.get("view") === "recent") {
    const orders = await driver.listOrderHistory(tenantId, locationId, {
      channels: ["in_store"],
      excludeStatuses: ["draft"],
      limit: MAX_ROWS,
    });
    const ids = orders.map((o) => o.id);
    const [payments, adjustments] = await Promise.all([
      driver.listPaymentsForOrders(ids),
      driver.listOrderAdjustmentsForOrders(ids),
    ]);
    return NextResponse.json({
      orders: selectRecentOrders(orders, payments, MAX_ROWS, adjustments),
    });
  }

  const marketplace = await driver.listOrderHistory(tenantId, locationId, {
    from,
    channels: ["marketplace"],
    statuses: MARKETPLACE_LIVE_STATUS_LIST,
    limit: MAX_ROWS,
  });
  const created = new Map<string, string>(
    marketplace.map((o) => [o.id, o.created_at]),
  );
  const rows: OpenOrderRow[] = selectOpenOrders(
    marketplace,
    new Map(),
    MAX_ROWS,
  );

  // In-store: page newest first until 50 open orders, the window, or the cap.
  const open: OpenOrderRow[] = [];
  let before: HistoryCursor | null = null;
  for (let scanned = 0; open.length < MAX_ROWS && scanned < OPEN_SCAN_CAP; ) {
    const page: OrderHistoryHead[] = await driver.listOrderHistory(
      tenantId,
      locationId,
      {
        from,
        channels: ["in_store"],
        statuses: OWING_STATUS_LIST,
        before,
        limit: PAGE,
      },
    );
    scanned += page.length;
    const payments = await driver.listPaymentsForOrders(page.map((o) => o.id));
    for (const o of page) created.set(o.id, o.created_at);
    open.push(...selectOpenOrders(page, payments, MAX_ROWS - open.length));
    const last = page[page.length - 1];
    if (page.length < PAGE || !last) break;
    before = { created_at: last.created_at, id: last.id };
  }
  rows.push(...open);
  rows.sort(
    (a, b) =>
      (created.get(b.id) ?? "").localeCompare(created.get(a.id) ?? "") ||
      b.id.localeCompare(a.id),
  );
  return NextResponse.json({ orders: rows });
}
