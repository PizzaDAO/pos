/**
 * Customer tracking (audit 2026-11-18 pos P1-2 review follow-ups):
 *   - once the order and its delivery are terminal, the tracker drops to a slow
 *     poll (isTrackingFinished);
 *   - /api/shop/track falls back to the stored delivery when the provider
 *     refresh fails or times out, instead of a 500.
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
import { UpstreamTimeoutError } from "@/lib/net/timeout";

const refreshDelivery = vi.fn();
vi.mock("@/lib/delivery/service", () => ({
  TRACK_REFRESH_MIN_INTERVAL_MS: 30_000,
  refreshDelivery: (...a: unknown[]) => refreshDelivery(...a),
}));

import { GET as trackGET } from "@/app/api/shop/track/route";
import { isTrackingFinished, type TrackResponse } from "./use-order-tracking";

beforeEach(() => {
  resetMockOrders();
  refreshDelivery.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

function track(status: string, delivery: string | null): TrackResponse {
  return {
    order: { status } as TrackResponse["order"],
    delivery: delivery
      ? ({ status: delivery } as TrackResponse["delivery"])
      : null,
    serverTime: "",
  };
}

describe("isTrackingFinished", () => {
  it("is false while the order or its delivery can still change", () => {
    expect(isTrackingFinished(null)).toBe(false);
    expect(isTrackingFinished(track("paid", null))).toBe(false);
    expect(isTrackingFinished(track("in_kitchen", null))).toBe(false);
    expect(isTrackingFinished(track("out_for_delivery", "picked_up"))).toBe(
      false,
    );
    expect(isTrackingFinished(track("completed", "delivering"))).toBe(false);
  });

  it("is true once the order is terminal and the delivery is done", () => {
    for (const s of ["completed", "voided", "abandoned", "refunded"]) {
      expect(isTrackingFinished(track(s, null))).toBe(true);
    }
    expect(isTrackingFinished(track("completed", "delivered"))).toBe(true);
    expect(isTrackingFinished(track("voided", "canceled"))).toBe(true);
  });
});

describe("/api/shop/track when the delivery provider fails", () => {
  async function seed(): Promise<{ orderId: string; rec: DeliveryRecord }> {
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
      zone_id: null,
      fee_cents: 300,
      currency: "USD",
      eta_minutes: 40,
      provider_delivery_id: "dd-1",
      tracking_ref: null,
      dropoff: {
        line1: "1 Main",
        city: "Town",
        region: "NY",
        postal_code: "10001",
        country: "US",
      },
      driver_name: null,
      driver_phone: null,
      simulated: false,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await driver.upsertDelivery(rec);
    return { orderId, rec };
  }

  for (const err of [
    new UpstreamTimeoutError("DoorDash", 8000),
    new Error("DoorDash GET failed: 500"),
  ]) {
    it(`${err.name}: answers 200 with the stored delivery`, async () => {
      const { orderId, rec } = await seed();
      refreshDelivery.mockRejectedValue(err);
      const res = await trackGET(
        new Request(`http://localhost/api/shop/track?orderId=${orderId}`),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.delivery.status).toBe("dispatched");
      expect(body.delivery.eta_minutes).toBe(rec.eta_minutes);
      expect(refreshDelivery).toHaveBeenCalledWith(rec.id, {
        minIntervalMs: 30_000,
      });
    });
  }
});
