/**
 * W4 (audit P2-2, P2-3): the KDS feed on a busy night.
 * - More than 500 active tickets: the board keeps the OLDEST ones (the tickets
 *   that have waited longest) and flags the overflow.
 * - Delivery providers come from ONE batched deliveries read, not one read per
 *   delivery ticket.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getPosDriver, KDS_ACTIVE_STATUSES, type CreateOrderInput, type OrderChannel } from "@/lib/db";
import { resetMockOrders, resetMockOnline } from "@/lib/db/mock";
import type { DeliveryRecord } from "@/lib/db";

vi.mock("@/lib/auth/tenant-guard", async () => ({
  requireTenantAccess: async (
    tenantId: string,
    _s: string,
    o?: { locationId?: string },
  ) => ({ ok: true, tenantId, locationId: o?.locationId ?? null }),
  requireOrderAccess: async () => ({ ok: false }),
}));

import { GET } from "@/app/api/kitchen/orders/route";

const TENANT = "10000000-0000-0000-0000-000000000001";
// A location with no demo seed tickets: only what each test creates.
const LOCATION = "10000000-0000-0000-0000-00000000b417";
const BASE = Date.now() - 60 * 60_000;
let seq = 0;

async function seed(channel: OrderChannel, minuteOffset: number): Promise<string> {
  seq += 1;
  const id = `busy-${seq}`;
  const input = {
    id,
    tenant_id: TENANT,
    location_id: LOCATION,
    channel,
    currency: "USD",
    items: [],
    discount_cents: 0,
    totals: {
      subtotal_cents: 0,
      discount_cents: 0,
      taxable_cents: 0,
      tax_cents: 0,
      tip_cents: 0,
      total_cents: 0,
    },
    notes: null,
    status: "placed",
    ...(channel === "online_delivery"
      ? {
          fulfillment: {
            type: "delivery",
            scheduled_for: "asap",
            promised_at: new Date().toISOString(),
            delivery_provider: "openpizza_driver",
          },
        }
      : {}),
  } as unknown as CreateOrderInput;
  const o = await getPosDriver().createOrder(input);
  // The mock stores the returned object: give each ticket a distinct age.
  o.created_at = new Date(BASE + minuteOffset * 1000).toISOString();
  return id;
}

const board = async () =>
  (
    await GET(
      new Request(`http://x/api/kitchen/orders?tenantId=${TENANT}&locationId=${LOCATION}`),
    )
  ).json();

beforeEach(() => {
  resetMockOrders();
  resetMockOnline();
});
afterEach(() => vi.restoreAllMocks());

describe("KDS on a busy night", () => {
  it("600 active tickets: the board keeps the oldest and flags the overflow", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 600; i++) ids.push(await seed("in_store", i));
    const oldest = ids[0]!;
    const newest = ids[599]!;

    const now = Date.now();
    const list = await getPosDriver().listKitchenOrders(TENANT, LOCATION, {
      statuses: KDS_ACTIVE_STATUSES,
      activeSince: new Date(now - 7 * 86_400_000).toISOString(),
      updatedSince: new Date(now - 15 * 60_000).toISOString(),
    });
    expect(list.overflow).toBe(true);
    expect(list.orders.some((o) => o.id === oldest)).toBe(true);

    const b = await board();
    expect(b.overflow).toBe(true);
    const shown = new Set(b.tickets.map((t: { order: { id: string } }) => t.order.id));
    expect(shown.has(oldest)).toBe(true);
    expect(shown.has(newest)).toBe(false);
    expect(b.tickets).toHaveLength(500);
  }, 30_000);

  it("exactly 500 active tickets: no overflow flag", async () => {
    for (let i = 0; i < 500; i++) await seed("in_store", i);
    const b = await board();
    expect(b.overflow).toBe(false);
    expect(b.tickets).toHaveLength(500);
  }, 30_000);

  it("20 delivery tickets: one batched deliveries read, none per ticket", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(await seed("online_delivery", i));
    const now = new Date().toISOString();
    // Half of them have a delivery record that says in-house.
    for (const id of ids.slice(0, 10)) {
      await getPosDriver().upsertDelivery({
        id: `del-${id}`,
        order_id: id,
        tenant_id: TENANT,
        location_id: LOCATION,
        provider: "in_house_manual",
        status: "pending_assignment",
        zone_id: null,
        fee_cents: 0,
        currency: "USD",
        eta_minutes: null,
        provider_delivery_id: null,
        tracking_ref: null,
        created_at: now,
        updated_at: now,
      } as unknown as DeliveryRecord);
    }

    const driver = getPosDriver();
    const batched = vi.spyOn(driver, "listDeliveriesForOrders");
    const single = vi.spyOn(driver, "getDeliveryForOrder");

    const b = await board();
    expect(batched).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(batched.mock.calls[0]![0]).toBe(TENANT);
    expect(new Set(batched.mock.calls[0]![1])).toEqual(new Set(ids));

    const byId = new Map(
      b.tickets.map((t: { order: { id: string }; deliveryProvider: string | null }) => [
        t.order.id,
        t.deliveryProvider,
      ]),
    );
    for (const id of ids.slice(0, 10)) expect(byId.get(id)).toBe("in_house_manual");
    for (const id of ids.slice(10)) expect(byId.get(id)).toBeNull();
  });

  it("the batched deliveries read is tenant-scoped", async () => {
    const id = await seed("online_delivery", 0);
    const now = new Date().toISOString();
    await getPosDriver().upsertDelivery({
      id: `del-${id}`,
      order_id: id,
      tenant_id: TENANT,
      location_id: LOCATION,
      provider: "in_house_manual",
      status: "pending_assignment",
      created_at: now,
      updated_at: now,
    } as unknown as DeliveryRecord);
    const driver = getPosDriver();
    expect(await driver.listDeliveriesForOrders(TENANT, [id])).toHaveLength(1);
    expect(
      await driver.listDeliveriesForOrders("20000000-0000-0000-0000-000000000002", [id]),
    ).toEqual([]);
  });

  it("no delivery tickets: no deliveries read at all", async () => {
    await seed("in_store", 0);
    const batched = vi.spyOn(getPosDriver(), "listDeliveriesForOrders");
    await board();
    expect(batched).not.toHaveBeenCalled();
  });

  it("a failed deliveries read leaves providers null instead of failing the board", async () => {
    const id = await seed("online_delivery", 0);
    vi.spyOn(getPosDriver(), "listDeliveriesForOrders").mockRejectedValue(new Error("down"));
    const b = await board();
    expect(b.tickets.find((t: { order: { id: string } }) => t.order.id === id).deliveryProvider).toBeNull();
  });
});
