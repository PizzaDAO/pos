/**
 * Public tracking (audit 2026-11-18 pos P2-5): `/api/shop/track` returns a
 * customer-safe delivery projection, pulls the provider at most once per 30 s
 * per delivery, and is rate-limited per IP and per order.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  DEMO_LOCATION_DOWNTOWN_ID,
  DEMO_TENANT_ID,
  getPosDriver,
  type DeliveryRecord,
} from "@/lib/db";
import { resetMockOrders } from "@/lib/db/mock";
import { GET as trackGET } from "@/app/api/shop/track/route";
import { resetRefreshThrottleForTests } from "@/lib/delivery/service";
import { doorDashDriveProvider } from "@/lib/delivery/providers/doordash-drive";
import { toPublicDelivery } from "@/lib/delivery/public";

beforeEach(() => {
  resetMockOrders();
  resetRefreshThrottleForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function seed(over: Partial<DeliveryRecord> = {}) {
  const driver = getPosDriver();
  const orderId = randomUUID();
  await driver.createOrder({
    id: orderId,
    tenant_id: DEMO_TENANT_ID,
    location_id: DEMO_LOCATION_DOWNTOWN_ID,
    channel: "online_delivery",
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
    status: "paid",
  });
  const rec: DeliveryRecord = {
    id: randomUUID(),
    order_id: orderId,
    tenant_id: DEMO_TENANT_ID,
    location_id: DEMO_LOCATION_DOWNTOWN_ID,
    provider: "doordash_drive",
    status: "dispatched",
    zone_id: "zone-1",
    fee_cents: 499,
    currency: "USD",
    eta_minutes: 35,
    provider_delivery_id: "dd-ext-123",
    tracking_ref: "https://track.example.com/abc",
    dropoff: {
      line1: "9 Elm St",
      city: "Springfield",
      region: "NY",
      postal_code: "10001",
      country: "US",
    },
    driver_name: "Riley K.",
    driver_phone: "555-0100",
    simulated: false,
    dispatch_attempts: 2,
    dispatch_error: "upstream said: secret internal detail",
    dispatch_next_at: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...over,
  };
  await driver.upsertDelivery(rec);
  return { orderId, rec };
}

function get(orderId: string, ip = "1.2.3.4") {
  return trackGET(
    new Request(`http://localhost/api/shop/track?orderId=${orderId}`, {
      headers: { "x-forwarded-for": ip },
    }),
  );
}

describe("/api/shop/track public projection", () => {
  it("returns only customer-safe delivery fields", async () => {
    const { orderId } = await seed({ status: "delivered" });
    const res = await get(orderId);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body.delivery).sort()).toEqual([
      "currency",
      "driver_name",
      "eta_minutes",
      "fee_cents",
      "status",
      "tracking_url",
      "updated_at",
    ]);
    const text = JSON.stringify(body);
    for (const leaked of [
      "dispatch_error",
      "secret internal detail",
      "provider_delivery_id",
      "dd-ext-123",
      "tenant_id",
      DEMO_TENANT_ID,
      "driver_phone",
      "555-0100",
      "zone-1",
    ]) {
      expect(text).not.toContain(leaked);
    }
    expect(body.delivery).toMatchObject({
      status: "delivered",
      driver_name: "Riley K.",
      tracking_url: "https://track.example.com/abc",
    });
  });

  it("drops a non-https tracking ref (simulated sim:// refs)", async () => {
    const { rec } = await seed({
      tracking_ref: "sim://doordash_drive/track/x",
    });
    expect(toPublicDelivery(rec).tracking_url).toBeNull();
  });
});

describe("/api/shop/track provider refresh throttle", () => {
  it("makes one provider call for ten GETs within 30 s", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-03T16:00:00.000Z"));
    const { orderId } = await seed();
    const track = vi.spyOn(doorDashDriveProvider, "track");
    for (let i = 0; i < 10; i += 1) {
      expect((await get(orderId)).status).toBe(200);
      vi.setSystemTime(Date.now() + 2_900);
    }
    expect(track).toHaveBeenCalledTimes(1);

    // After the window the provider is pulled again.
    vi.setSystemTime(Date.now() + 30_000);
    await get(orderId);
    expect(track).toHaveBeenCalledTimes(2);
  });
});

describe("/api/shop/track rate limit", () => {
  it("limits one order's polling and answers 429", async () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "development");
    const { orderId } = await seed({ status: "delivered" });
    const statuses: number[] = [];
    // Rotating IPs does not dodge the per-order key.
    for (let i = 0; i < 121; i += 1) {
      statuses.push((await get(orderId, `10.0.${i >> 8}.${i & 255}`)).status);
    }
    expect(statuses.slice(0, 120).every((s) => s === 200)).toBe(true);
    expect(statuses[120]).toBe(429);
  });
});
