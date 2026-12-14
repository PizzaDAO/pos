/**
 * Order intake hardening — audit 2026-11-18 pos P2-9 and P2-10
 * (security-pos.md L1, L2).
 *
 * P2-9 (repro R2): an anonymous POST carrying an in-store order's id returned
 * that order (channel in_store, the cashier's staff_id). The idempotent replay
 * now 404s for anything that is not an online order of THIS storefront
 * location, and returns only the public projection.
 *
 * P2-10: the body had no size cap, `notes` threw a 500 when not a string,
 * `deliveryNotes` was unchecked, there was no item cap and a non-UUID id
 * reached the uuid column.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEMO_LOCATION_UPTOWN_ID,
  DEMO_TENANT_ID,
  getPosDriver,
} from "@/lib/db";
import { POST } from "./route";

const SALAD = "30000000-0000-0000-0000-000000000020";
const SALAD_SIZE = "40000000-0000-0000-0000-000000000031";

let seq = 0;
const uuid = (n: number) =>
  `9a000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function line() {
  return {
    id: "line-1",
    item_id: SALAD,
    item_name: "Caesar Salad",
    size_id: SALAD_SIZE,
    size_name: "Regular",
    base_price_cents: 899,
    quantity: 1,
    modifiers: [],
    notes: null,
    voided: false,
    unit_price_cents: 899,
    line_total_cents: 899,
  };
}

function body(over: Record<string, unknown> = {}) {
  seq += 1;
  return {
    id: uuid(seq),
    locationSlug: "tonys-uptown",
    items: [line()],
    fulfillmentType: "pickup",
    scheduledFor: "asap",
    customer: { email: `intake${seq}@example.com` },
    ...over,
  };
}

function req(b: unknown) {
  const text = typeof b === "string" ? b : JSON.stringify(b);
  return new Request("http://localhost/api/shop/orders", {
    method: "POST",
    headers: { "x-forwarded-for": "5.5.5.5" },
    body: text,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-03T16:00:00.000Z"));
});
afterEach(() => vi.useRealTimers());

describe("P2-9: the idempotent replay never hands out other orders", () => {
  it("404s for an in-store order id (repro R2)", async () => {
    const id = uuid(900);
    await getPosDriver().createOrder({
      id,
      tenant_id: DEMO_TENANT_ID,
      location_id: DEMO_LOCATION_UPTOWN_ID,
      channel: "in_store",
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
      notes: "cashier note",
      status: "placed",
      staff_id: "staff-secret",
    } as Parameters<ReturnType<typeof getPosDriver>["createOrder"]>[0]);

    const res = await POST(req(body({ id })));
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain("staff-secret");
    expect(text).not.toContain("in_store");
  });

  it("returns the public projection on a replay of the same online order", async () => {
    const b = body();
    const first = await POST(req(b));
    expect(first.status).toBe(201);
    const placed = (await first.json()).order;
    expect(placed).not.toHaveProperty("staff_id");
    expect(placed).not.toHaveProperty("customer_id");
    expect(placed.fulfillment).not.toHaveProperty("checkout_mode");

    const again = await POST(req(b));
    expect(again.status).toBe(200);
    const replay = (await again.json()).order;
    expect(replay.id).toBe(b.id);
    expect(replay.totals.total_cents).toBe(placed.totals.total_cents);
    expect(replay.items).toHaveLength(1);
    expect(replay).not.toHaveProperty("staff_id");
    expect(replay).not.toHaveProperty("customer_id");
    expect(replay.fulfillment).not.toHaveProperty("checkout_mode");
  });

  it("404s when the order belongs to another storefront location", async () => {
    const b = body();
    expect((await POST(req(b))).status).toBe(201);
    const res = await POST(req({ ...b, locationSlug: "tonys-downtown" }));
    expect(res.status).toBe(404);
  });
});

describe("P2-10: bounded, typed intake", () => {
  it("413s a 2 MB body", async () => {
    const res = await POST(req(body({ notes: "x".repeat(2 * 1024 * 1024) })));
    expect(res.status).toBe(413);
  });

  it("400s a non-string notes or deliveryNotes (was a 500)", async () => {
    expect((await POST(req(body({ notes: 42 })))).status).toBe(400);
    expect((await POST(req(body({ notes: { a: 1 } })))).status).toBe(400);
    expect((await POST(req(body({ deliveryNotes: ["x"] })))).status).toBe(400);
  });

  it("400s a non-UUID order id before any DB read", async () => {
    const spy = vi.spyOn(getPosDriver(), "getOrder");
    const res = await POST(req(body({ id: "not-a-uuid" })));
    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("422s more than 100 cart lines", async () => {
    const items = Array.from({ length: 101 }, (_, i) => ({
      ...line(),
      id: `l${i}`,
    }));
    expect((await POST(req(body({ items })))).status).toBe(422);
  });

  it("caps notes at 500 characters", async () => {
    const res = await POST(req(body({ notes: "n".repeat(900) })));
    expect(res.status).toBe(201);
    const { order } = await res.json();
    expect(order.notes).toHaveLength(500);
  });
});
