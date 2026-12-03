/**
 * DoorDash safety (audit 2026-11-18 pos):
 *   - P2-6: a DoorDash error body is logged, never returned to a customer;
 *   - P1-11: the TRAINING_MODE flag or the mock driver forces the simulated
 *     courier for NEW deliveries even with keys set (Stripe unset/test does
 *     not: crypto and cash can be real), while an existing delivery is tracked
 *     and cancelled by its own id, whatever the environment says now.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import {
  DEMO_LOCATION_DOWNTOWN_ID,
  DEMO_TENANT_ID,
  getPosDriver,
  type DeliveryAddress,
} from "@/lib/db";

const training = vi.hoisted(() => ({ on: true, mockDriver: false }));
vi.mock("@/lib/payments/env", async (orig) => ({
  ...(await orig<typeof import("@/lib/payments/env")>()),
  isTrainingFlagSet: () => training.on,
  usingMockDriver: () => training.mockDriver,
}));
const captureError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability", async (orig) => ({
  ...(await orig<typeof import("@/lib/observability")>()),
  captureError,
}));

import type { Address } from "@/lib/delivery/DeliveryProvider";
import { isDoorDashConfigured } from "@/lib/delivery/env";
import { isSimulatedDeliveryId } from "@/lib/delivery/simulate";
import {
  DoorDashApiError,
  doorDashDriveProvider,
} from "@/lib/delivery/providers/doordash-drive";
import { POST as quotePOST } from "@/app/api/delivery/quote/route";
import { POST as ordersPOST } from "@/app/api/shop/orders/route";

const SECRET_BODY =
  '{"code":"validation_error","message":"dropoff_phone_number +15550100 is invalid","field_errors":[{"field":"pickup_address"}]}';

const dropoff: DeliveryAddress = {
  line1: "9 Elm St",
  city: "Springfield",
  region: "NY",
  postal_code: "10001",
  country: "US",
};
const providerAddress: Address = {
  line1: "9 Elm St",
  city: "Springfield",
  region: "NY",
  postalCode: "10001",
  country: "US",
};

function stubDoorDashEnv() {
  vi.stubEnv("DOORDASH_DEVELOPER_ID", "dev");
  vi.stubEnv("DOORDASH_KEY_ID", "key");
  vi.stubEnv(
    "DOORDASH_SIGNING_SECRET",
    Buffer.from("s3cret").toString("base64"),
  );
  vi.stubEnv("DOORDASH_BASE_URL", "https://dd.invalid");
}

/** Make the downtown store prefer DoorDash for this test. */
function preferDoorDash() {
  const driver = getPosDriver();
  const original = driver.getStoreSettings.bind(driver);
  vi.spyOn(driver, "getStoreSettings").mockImplementation(async (t, l) => {
    const settings = await original(t, l);
    return {
      ...settings,
      fulfillment: {
        ...settings.fulfillment!,
        delivery_enabled: true,
        delivery_providers: ["doordash_drive"],
      },
    };
  });
}

let fetchSpy: MockInstance<typeof fetch>;
beforeEach(() => {
  training.on = true;
  training.mockDriver = false;
  captureError.mockReset();
  fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(SECRET_BODY, { status: 400 }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("training mode forces the simulated courier (P1-11)", () => {
  it("reads DoorDash as unconfigured while training, configured otherwise", () => {
    stubDoorDashEnv();
    expect(isDoorDashConfigured()).toBe(false);
    training.on = false;
    expect(isDoorDashConfigured()).toBe(true);
    training.mockDriver = true;
    expect(isDoorDashConfigured()).toBe(false);
  });

  it("stays real when only Stripe is unset or a test key (crypto/cash can be real)", () => {
    stubDoorDashEnv();
    training.on = false;
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    expect(isDoorDashConfigured()).toBe(true);
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_123");
    expect(isDoorDashConfigured()).toBe(true);
  });

  it("quotes and dispatches simulated with DoorDash keys set", async () => {
    stubDoorDashEnv();
    const ctx = {
      tenantId: DEMO_TENANT_ID,
      locationId: DEMO_LOCATION_DOWNTOWN_ID,
      idempotencyKey: "k",
    };
    const quote = await doorDashDriveProvider.quote({
      context: ctx,
      pickup: providerAddress,
      dropoff: providerAddress,
      orderTotal: { amount: 2500, currency: "USD" },
    });
    expect(quote.quoteId).toMatch(/^sim_/);
    const delivery = await doorDashDriveProvider.dispatch({
      context: ctx,
      orderId: "o1",
      pickup: providerAddress,
      dropoff: providerAddress,
      quoteId: quote.quoteId,
    });
    expect(delivery.trackingRef).toMatch(/^sim:\/\//);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("DoorDash error bodies never reach customers (P2-6)", () => {
  it("keeps the body out of the error message", async () => {
    stubDoorDashEnv();
    training.on = false;
    const err = await doorDashDriveProvider
      .quote({
        context: {
          tenantId: DEMO_TENANT_ID,
          locationId: DEMO_LOCATION_DOWNTOWN_ID,
          idempotencyKey: "k",
        },
        pickup: providerAddress,
        dropoff: providerAddress,
        orderTotal: { amount: 2500, currency: "USD" },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DoorDashApiError);
    expect((err as Error).message).not.toContain("dropoff_phone_number");
    expect((err as DoorDashApiError).body).toContain("dropoff_phone_number");
    expect((err as DoorDashApiError).status).toBe(400);
  });

  it("POST /api/delivery/quote answers a friendly 502 and logs the detail", async () => {
    stubDoorDashEnv();
    training.on = false;
    preferDoorDash();
    const res = await quotePOST(
      new Request("http://localhost/api/delivery/quote", {
        method: "POST",
        body: JSON.stringify({
          tenantId: DEMO_TENANT_ID,
          locationId: DEMO_LOCATION_DOWNTOWN_ID,
          dropoff,
          subtotalCents: 2500,
          currency: "USD",
        }),
      }),
    );
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain("dropoff_phone_number");
    expect(text).not.toContain("DoorDash");
    expect(JSON.parse(text).error).toBe("Delivery is unavailable right now.");
    expect(captureError).toHaveBeenCalledWith(
      expect.any(DoorDashApiError),
      expect.objectContaining({
        providerStatus: 400,
        providerBody: expect.stringContaining("dropoff_phone_number"),
      }),
    );
  });

  it("POST /api/shop/orders answers a friendly 502 for a delivery order", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-03T16:00:00.000Z"));
    stubDoorDashEnv();
    training.on = false;
    preferDoorDash();
    const res = await ordersPOST(
      new Request("http://localhost/api/shop/orders", {
        method: "POST",
        headers: { "x-forwarded-for": "9.9.9.9" },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          locationSlug: "tonys-downtown",
          items: [
            {
              id: "line-1",
              // Caesar Salad, Regular (899); the server reprices it.
              item_id: "30000000-0000-0000-0000-000000000020",
              item_name: "Salad",
              size_id: "40000000-0000-0000-0000-000000000031",
              size_name: "Regular",
              base_price_cents: 1,
              quantity: 4,
              modifiers: [],
              notes: null,
              voided: false,
              unit_price_cents: 1,
              line_total_cents: 2,
            },
          ],
          fulfillmentType: "delivery",
          scheduledFor: "asap",
          address: dropoff,
          customer: { email: "dd-leak@example.com" },
        }),
      }),
    );
    const text = await res.text();
    expect(res.status, text).toBe(502);
    expect(text).not.toContain("dropoff_phone_number");
    expect(JSON.parse(text).error).toBe("Delivery is unavailable right now.");
  });
});

describe("simulation is decided per delivery, not by the environment now", () => {
  const ctx = {
    tenantId: DEMO_TENANT_ID,
    locationId: DEMO_LOCATION_DOWNTOWN_ID,
    idempotencyKey: "k",
  };

  it("a real quote's external id is never sim_-prefixed", async () => {
    stubDoorDashEnv();
    training.on = false;
    fetchSpy.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          external_delivery_id: body.external_delivery_id,
          fee: 975,
          currency: "USD",
        }),
        { status: 200 },
      );
    });
    const quote = await doorDashDriveProvider.quote({
      context: ctx,
      pickup: providerAddress,
      dropoff: providerAddress,
      orderTotal: { amount: 2500, currency: "USD" },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(isSimulatedDeliveryId(quote.quoteId)).toBe(false);
  });

  it("a simulated quote dispatches simulated even once DoorDash is live", async () => {
    stubDoorDashEnv();
    training.on = false;
    const delivery = await doorDashDriveProvider.dispatch({
      context: ctx,
      orderId: "o1",
      pickup: providerAddress,
      dropoff: providerAddress,
      quoteId: "sim_ddquote_abc",
    });
    expect(delivery.trackingRef).toMatch(/^sim:\/\//);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("training on later still tracks a REAL delivery at DoorDash", async () => {
    stubDoorDashEnv();
    training.on = true;
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          external_delivery_id: "opz_real1",
          delivery_status: "enroute_to_dropoff",
          dasher_name: "Pat Q.",
        }),
        { status: 200 },
      ),
    );
    const live = await doorDashDriveProvider.track(ctx, "opz_real1");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain(
      "/drive/v2/deliveries/opz_real1",
    );
    expect(live.driverName).toBe("Pat Q.");
    expect(live.trackingRef ?? "").not.toMatch(/^sim:/);
  });

  it("training on later cancels a REAL delivery at DoorDash, never locally only", async () => {
    stubDoorDashEnv();
    training.on = true;
    fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
    await doorDashDriveProvider.cancel(ctx, "opz_real1");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain(
      "/drive/v2/deliveries/opz_real1/cancel",
    );
  });

  it("with no keys a REAL delivery's cancel throws instead of a local cancel", async () => {
    training.on = true;
    await expect(
      doorDashDriveProvider.cancel(ctx, "opz_real1"),
    ).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a simulated delivery never calls DoorDash, even with keys and training off", async () => {
    stubDoorDashEnv();
    training.on = false;
    const live = await doorDashDriveProvider.track(ctx, "sim_dddelivery_x");
    expect(live.trackingRef).toMatch(/^sim:\/\//);
    const canceled = await doorDashDriveProvider.cancel(
      ctx,
      "sim_dddelivery_x",
    );
    expect(canceled.status).toBe("canceled");
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("POST /api/delivery/quote rate limit", () => {
  it("has its own bucket, apart from order intake", async () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "development");
    const quote = () =>
      quotePOST(
        new Request("http://localhost/api/delivery/quote", {
          method: "POST",
          headers: { "x-forwarded-for": "5.5.5.5" },
          body: "{}",
        }),
      );
    const statuses: number[] = [];
    for (let i = 0; i < 31; i += 1) statuses.push((await quote()).status);
    expect(statuses.slice(0, 30).every((s) => s === 422)).toBe(true);
    expect(statuses[30]).toBe(429);
    // Order intake from the same IP is not throttled by the quotes.
    const order = await ordersPOST(
      new Request("http://localhost/api/shop/orders", {
        method: "POST",
        headers: { "x-forwarded-for": "5.5.5.5" },
        body: "{}",
      }),
    );
    expect(order.status).not.toBe(429);
  });
});
