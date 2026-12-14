/**
 * The "Orders" search (pos.md P1-6) and the till's open-orders list (P2-4) on
 * the mock driver: tenant + location isolation, keyset pagination, search by
 * number / name / phone, channel and date filters, and an old unpaid in-store
 * order that no longer falls out behind a busy online day.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPosDriver,
  type CreateOrderInput,
  type Order,
  type Payment,
} from "@/lib/db";
import { resetMockOrders, resetMockPayments } from "@/lib/db/mock";

const member = vi.fn();
vi.mock("@/lib/auth/api", () => ({
  requireTenantMember: (...a: unknown[]) => member(...a),
  requireTenantRole: (...a: unknown[]) => member(...a),
}));

import { GET as historyGET } from "./route";
import { GET as openGET } from "../open/route";
import type { OrderHistoryRow } from "@/lib/payments/open-orders";
import { logger } from "@/lib/observability";

let shop: { tenantId: string; locationId: string };
let rival: { tenantId: string; locationId: string };

async function makeTenant(name: string, timezone = "America/New_York") {
  const driver = getPosDriver();
  const { tenant } = await driver.createTenant({
    businessName: `${name} ${Math.random().toString(36).slice(2, 7)}`,
    ownerEmail: `owner-${Math.random().toString(36).slice(2, 9)}@example.com`,
  });
  const location = await driver.createLocation({
    tenant_id: tenant.id,
    name: `${name} Main`,
    timezone,
  });
  return { tenantId: tenant.id, locationId: location.id };
}

/** Create an order "at" a given instant. */
async function orderAt(
  at: string,
  where: { tenantId: string; locationId: string },
  over: Partial<CreateOrderInput> = {},
): Promise<Order> {
  vi.setSystemTime(new Date(at));
  return getPosDriver().createOrder({
    id: globalThis.crypto.randomUUID(),
    tenant_id: where.tenantId,
    location_id: where.locationId,
    channel: "in_store",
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
    ...over,
  });
}

async function pay(order: Order, over: Partial<Payment> = {}) {
  const at = new Date().toISOString();
  return getPosDriver().upsertPayment({
    id: globalThis.crypto.randomUUID(),
    order_id: order.id,
    tenant_id: order.tenant_id,
    location_id: order.location_id,
    rail: "cash",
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

function online(
  type: "pickup" | "delivery",
  contact: { name: string | null; phone: string | null },
): Partial<CreateOrderInput> {
  return {
    channel: type === "delivery" ? "online_delivery" : "online_pickup",
    fulfillment: {
      type,
      scheduled_for: "asap",
      promised_at: new Date().toISOString(),
      contact,
    } as CreateOrderInput["fulfillment"],
  };
}

async function history(
  params: Record<string, string>,
  where = shop,
): Promise<{
  status: number;
  body: {
    orders: OrderHistoryRow[];
    nextCursor: string | null;
    date: string;
    error?: string;
  };
}> {
  const qs = new URLSearchParams({
    tenantId: where.tenantId,
    locationId: where.locationId,
    ...params,
  });
  const res = await historyGET(
    new Request(`http://localhost/api/orders/history?${qs}`),
  );
  return { status: res.status, body: await res.json() };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  resetMockOrders();
  resetMockPayments();
  shop = await makeTenant("Shop");
  rival = await makeTenant("Rival");
  member.mockReset();
  member.mockResolvedValue({
    ok: true,
    user: {
      id: "u1",
      email: "staff@example.com",
      memberships: [{ tenant_id: shop.tenantId, role: "cashier" }],
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

// 2026-12-03 in New York (EST, UTC-5): 05:00Z .. next day 05:00Z.
const DAY = "2026-12-03";
const NOON = "2026-12-03T17:00:00.000Z";

describe("GET /api/orders/history", () => {
  it("lists every channel of the day, newest first, with money state and contact", async () => {
    const inStore = await orderAt("2026-12-03T15:00:00.000Z", shop);
    await pay(inStore);
    const pickup = await orderAt(
      "2026-12-03T16:00:00.000Z",
      shop,
      online("pickup", { name: "Ada Lovelace", phone: "(555) 010-4242" }),
    );
    await pay(pickup, { rail: "stripe_online" });
    const unpaid = await orderAt("2026-12-03T16:30:00.000Z", shop, {
      status: "placed",
    });
    await orderAt(
      NOON,
      shop,
      online("delivery", { name: "Grace Hopper", phone: "555 222 9999" }),
    );
    vi.setSystemTime(new Date("2026-12-03T18:00:00.000Z"));

    const { status, body } = await history({});
    expect(status).toBe(200);
    expect(body.date).toBe(DAY);
    expect(body.orders.map((o) => o.channel)).toEqual([
      "online_delivery",
      "in_store",
      "online_pickup",
      "in_store",
    ]);
    const p = body.orders.find((o) => o.id === pickup.id)!;
    expect(p).toMatchObject({
      money: "paid",
      customerName: "Ada Lovelace",
      phoneLast4: "4242",
      refundable: true,
      fulfillmentType: "pickup",
    });
    // The full phone number is not in the list.
    expect(JSON.stringify(body)).not.toContain("010-4242");
    const u = body.orders.find((o) => o.id === unpaid.id)!;
    expect(u).toMatchObject({
      money: "unpaid",
      refundable: false,
      balanceCents: 1000,
    });
  });

  it("never lists carts or unpaid / abandoned online checkouts", async () => {
    await orderAt(NOON, shop, { status: "draft" });
    await orderAt(NOON, shop, {
      ...online("pickup", { name: "X", phone: null }),
      status: "awaiting_payment",
    });
    await orderAt(NOON, shop, {
      ...online("pickup", { name: "Y", phone: null }),
      status: "abandoned",
    });
    const kept = await orderAt(NOON, shop);
    const { body } = await history({ date: DAY });
    expect(body.orders.map((o) => o.id)).toEqual([kept.id]);
  });

  it("is scoped to the location's business day; the date picker moves it", async () => {
    // 04:59Z on Dec 4 is still Dec 3 in New York; 05:00Z is Dec 4.
    const late = await orderAt("2026-12-04T04:59:00.000Z", shop);
    const next = await orderAt("2026-12-04T05:00:00.000Z", shop);
    const before = await orderAt("2026-12-03T04:59:00.000Z", shop);
    expect((await history({ date: DAY })).body.orders.map((o) => o.id)).toEqual(
      [late.id],
    );
    expect(
      (await history({ date: "2026-12-04" })).body.orders.map((o) => o.id),
    ).toEqual([next.id]);
    expect(
      (await history({ date: "2026-12-02" })).body.orders.map((o) => o.id),
    ).toEqual([before.id]);
    expect((await history({ date: "2026-13-01" })).status).toBe(422);
  });

  it("searches by order number, name (any case, words in order) and phone digits", async () => {
    const ada = await orderAt(
      NOON,
      shop,
      online("pickup", { name: "Ada Lovelace", phone: "(555) 010-4242" }),
    );
    const grace = await orderAt(
      NOON,
      shop,
      online("delivery", { name: "Grace Hopper", phone: "+1 555 222 9999" }),
    );
    const counter = await orderAt(NOON, shop);
    const ids = async (q: string) =>
      (await history({ date: DAY, q })).body.orders.map((o) => o.id).sort();

    expect(await ids("ada")).toEqual([ada.id]);
    expect(await ids("ADA love")).toEqual([ada.id]);
    expect(await ids("hopper")).toEqual([grace.id]);
    expect(await ids("5550104242")).toEqual([ada.id]);
    expect(await ids("222-9999")).toEqual([grace.id]);
    expect(await ids(counter.order_number)).toContain(counter.id);
    expect(await ids("nobody")).toEqual([]);
    // PostgREST syntax in a term is stripped, not passed through.
    expect((await history({ date: DAY, q: "ada),id.neq.(x" })).status).toBe(
      200,
    );
  });

  it("filters by channel", async () => {
    const counter = await orderAt(NOON, shop);
    const pickup = await orderAt(
      NOON,
      shop,
      online("pickup", { name: "A", phone: null }),
    );
    const delivery = await orderAt(
      NOON,
      shop,
      online("delivery", { name: "B", phone: null }),
    );
    const ids = async (channel: string) =>
      (await history({ date: DAY, channel })).body.orders
        .map((o) => o.id)
        .sort();
    expect(await ids("in_store")).toEqual([counter.id]);
    expect(await ids("online")).toEqual([pickup.id, delivery.id].sort());
    expect(await ids("online_delivery")).toEqual([delivery.id]);
    expect((await history({ date: DAY, channel: "bogus" })).status).toBe(422);
  });

  it("pages with a keyset cursor: every order once, in order, then no cursor", async () => {
    const made: Order[] = [];
    for (let i = 0; i < 7; i++) {
      made.push(await orderAt(`2026-12-03T1${i}:00:00.000Z`, shop));
    }
    // Two orders in the same millisecond still page apart (id tie-break).
    made.push(await orderAt("2026-12-03T16:00:00.000Z", shop));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const { body } = await history({
        date: DAY,
        limit: "3",
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...body.orders.map((o) => o.id));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(made.length);
    const expected = [...made]
      .sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
      )
      .map((o) => o.id);
    expect(seen).toEqual(expected);
    expect((await history({ date: DAY, cursor: "not-a-cursor" })).status).toBe(
      422,
    );
  });

  it("never returns another tenant's orders, and refuses a location of another tenant", async () => {
    await orderAt(
      NOON,
      rival,
      online("pickup", { name: "Ada Rival", phone: "5550104242" }),
    );
    const mine = await orderAt(
      NOON,
      shop,
      online("pickup", { name: "Ada Mine", phone: null }),
    );
    const { body } = await history({ date: DAY, q: "ada" });
    expect(body.orders.map((o) => o.id)).toEqual([mine.id]);

    // Shop's tenant with the rival's location: 403 before any read.
    const res = await historyGET(
      new Request(
        `http://localhost/api/orders/history?tenantId=${shop.tenantId}&locationId=${rival.locationId}&date=${DAY}`,
      ),
    );
    expect(res.status).toBe(403);
  });

  it("requires a member of the tenant", async () => {
    member.mockResolvedValueOnce({
      ok: false,
      res: new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403,
      }),
    });
    expect((await history({ date: DAY }, rival)).status).toBe(403);
    expect(member).toHaveBeenCalledWith(rival.tenantId);
  });
});

describe("GET /api/orders/open (pos.md P2-4)", () => {
  async function open(where = shop) {
    const qs = new URLSearchParams({
      tenantId: where.tenantId,
      locationId: where.locationId,
    });
    const res = await openGET(
      new Request(`http://localhost/api/orders/open?${qs}`),
    );
    return (await res.json()) as {
      orders: { id: string; balanceCents: number }[];
    };
  }

  it("keeps the morning's unpaid counter order behind 350 newer online orders", async () => {
    const morning = await orderAt("2026-12-03T14:00:00.000Z", shop, {
      status: "placed",
    });
    for (let i = 0; i < 350; i++) {
      await orderAt(
        `2026-12-03T15:${String(i % 60).padStart(2, "0")}:00.000Z`,
        shop,
        {
          ...online("pickup", { name: `C${i}`, phone: null }),
          status: "paid",
        },
      );
    }
    vi.setSystemTime(new Date("2026-12-03T20:00:00.000Z"));
    const { orders } = await open();
    expect(orders.map((o) => o.id)).toEqual([morning.id]);
    expect(orders[0]!.balanceCents).toBe(1000);
  });

  it("pages past paid in-store orders to the unpaid ones, never another tenant's", async () => {
    const unpaid = await orderAt("2026-12-03T13:00:00.000Z", shop, {
      status: "placed",
    });
    for (let i = 0; i < 230; i++) {
      const o = await orderAt(
        `2026-12-03T14:${String(i % 60).padStart(2, "0")}:00.000Z`,
        shop,
      );
      await pay(o);
    }
    await orderAt("2026-12-03T15:00:00.000Z", rival, { status: "placed" });
    vi.setSystemTime(new Date("2026-12-03T20:00:00.000Z"));
    expect((await open()).orders.map((o) => o.id)).toEqual([unpaid.id]);
  });

  it("drops unpaid orders older than the look-back window", async () => {
    await orderAt("2026-11-20T14:00:00.000Z", shop, { status: "placed" });
    const recent = await orderAt("2026-12-03T14:00:00.000Z", shop, {
      status: "placed",
    });
    vi.setSystemTime(new Date("2026-12-03T20:00:00.000Z"));
    expect((await open()).orders.map((o) => o.id)).toEqual([recent.id]);
  });

  it("never reads `paid` orders (settled by definition) from SQL", async () => {
    const spy = vi.spyOn(getPosDriver(), "listOrderHistory");
    const paid = await orderAt("2026-12-03T14:00:00.000Z", shop, {
      status: "paid",
    });
    const unpaid = await orderAt("2026-12-03T14:30:00.000Z", shop, {
      status: "placed",
    });
    vi.setSystemTime(new Date("2026-12-03T20:00:00.000Z"));
    const ids = (await open()).orders.map((o) => o.id);
    expect(ids).toEqual([unpaid.id]);
    expect(ids).not.toContain(paid.id);
    const inStore = spy.mock.calls.filter(([, , o]) =>
      o.channels?.includes("in_store"),
    );
    expect(inStore.length).toBeGreaterThan(0);
    for (const [, , o] of inStore) expect(o.statuses).not.toContain("paid");
    spy.mockRestore();
  });

  it("logs a warning when the scan cap stops it before 50 open orders", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    for (let i = 0; i < 2001; i++) {
      const o = await orderAt(
        new Date(
          Date.parse("2026-12-03T10:00:00.000Z") + i * 1000,
        ).toISOString(),
        shop,
        { status: "completed" },
      );
      await pay(o);
    }
    vi.setSystemTime(new Date("2026-12-03T20:00:00.000Z"));
    expect((await open()).orders).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      "open_orders_scan_cap",
      expect.objectContaining({
        tenantId: shop.tenantId,
        scanned: 2000,
        open: 0,
      }),
    );
    warn.mockClear();
    // Under the cap: no warning.
    resetMockOrders();
    await orderAt("2026-12-03T14:00:00.000Z", shop, { status: "placed" });
    await open();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
