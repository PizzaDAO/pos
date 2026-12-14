/**
 * Audit 2026-11-18 pos P1-7: DoorDash, Coinbase Commerce and the Base RPC
 * were called with no timeout, inline in checkout and the payment webhooks.
 * Every such call now carries an AbortSignal, and an abort becomes an
 * UpstreamTimeoutError (which the delivery routes answer with a clean 503).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout, UpstreamTimeoutError } from "./timeout";
import { quoteDelivery } from "@/lib/delivery/service";
import {
  cancelCoinbaseCharge,
  createCoinbaseCharge,
  getCoinbaseCharge,
} from "@/lib/payments/providers/coinbase-client";
import { getBlockNumber } from "@/lib/payments/providers/base-provider";
import { DEMO_LOCATION_DOWNTOWN_ID, DEMO_TENANT_ID } from "@/lib/db";
import { doorDashDriveProvider } from "@/lib/delivery/providers/doordash-drive";
import { requirePaymentRail } from "@/lib/payments/registry";
import "@/lib/payments/rails";

// New real DoorDash quotes/dispatches run only without the training flag or the
// mock driver (audit P1-11); the test suite runs on the mock driver.
vi.mock("@/lib/payments/env", async (orig) => ({
  ...(await orig<typeof import("@/lib/payments/env")>()),
  isTrainingFlagSet: () => false,
  usingMockDriver: () => false,
}));

const captureError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability", async (orig) => ({
  ...(await orig<typeof import("@/lib/observability")>()),
  captureError,
}));

afterEach(() => {
  captureError.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** A fetch that never answers until its signal aborts (a provider brown-out). */
function hangingFetch() {
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return; // no timeout: would hang forever
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  );
}

describe("fetchWithTimeout", () => {
  it("aborts a call that does not answer and names the upstream", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const err = await fetchWithTimeout(
      "Example",
      "https://x.test",
      {},
      (r) => r.json(),
      20,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamTimeoutError);
    expect((err as UpstreamTimeoutError).upstream).toBe("Example");
  });

  it("passes other errors through and returns the read result", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
      ),
    );
    expect(
      await fetchWithTimeout("Example", "https://x.test", {}, (r) => r.json()),
    ).toEqual({
      ok: 1,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    await expect(
      fetchWithTimeout("Example", "https://x.test", {}, (r) => r.json()),
    ).rejects.toThrow("ECONNREFUSED");
  });
});

describe("every inline upstream call carries a timeout signal", () => {
  /** A fetch that records the signal and answers as if it timed out. */
  function timingOutFetch() {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fn = vi.fn(async (_url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    return { fn, signals };
  }

  it("Coinbase Commerce: create, fetch and cancel", async () => {
    vi.stubEnv("COINBASE_COMMERCE_API_KEY", "test-key");
    const { fn, signals } = timingOutFetch();
    vi.stubGlobal("fetch", fn);
    await expect(
      createCoinbaseCharge({
        name: "Order",
        description: "x",
        amount: "1.00",
        currency: "USD",
        metadata: {},
        idempotencyKey: "k",
      }),
    ).rejects.toBeInstanceOf(UpstreamTimeoutError);
    await expect(getCoinbaseCharge("c1")).rejects.toBeInstanceOf(
      UpstreamTimeoutError,
    );
    await expect(cancelCoinbaseCharge("c1")).rejects.toBeInstanceOf(
      UpstreamTimeoutError,
    );
    expect(signals).toHaveLength(3);
    for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
  });

  it("Base RPC", async () => {
    vi.stubEnv("BASE_RPC_URL", "https://rpc.test");
    const { fn, signals } = timingOutFetch();
    vi.stubGlobal("fetch", fn);
    await expect(getBlockNumber()).rejects.toBeInstanceOf(UpstreamTimeoutError);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("DoorDash Drive quote", async () => {
    vi.stubEnv("DOORDASH_DEVELOPER_ID", "dev");
    vi.stubEnv("DOORDASH_KEY_ID", "key");
    vi.stubEnv(
      "DOORDASH_SIGNING_SECRET",
      Buffer.from("secret").toString("base64"),
    );
    const { fn, signals } = timingOutFetch();
    vi.stubGlobal("fetch", fn);
    const address = {
      line1: "9 Elm St",
      city: "Springfield",
      region: "NY",
      postal_code: "10001",
      country: "US",
    };
    await expect(
      quoteDelivery({
        tenantId: DEMO_TENANT_ID,
        locationId: DEMO_LOCATION_DOWNTOWN_ID,
        provider: "doordash_drive",
        pickup: address,
        dropoff: address,
        subtotalCents: 2500,
        currency: "USD",
      }),
    ).rejects.toBeInstanceOf(UpstreamTimeoutError);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });
});

describe("recovering / logging after a timeout", () => {
  const addr = {
    line1: "9 Elm St",
    city: "Springfield",
    region: "NY",
    postalCode: "10001",
    country: "US",
  };
  const ctx = {
    tenantId: DEMO_TENANT_ID,
    locationId: DEMO_LOCATION_DOWNTOWN_ID,
    idempotencyKey: "k",
  };
  function doordashEnv() {
    vi.stubEnv("DOORDASH_DEVELOPER_ID", "dev");
    vi.stubEnv("DOORDASH_KEY_ID", "key");
    vi.stubEnv(
      "DOORDASH_SIGNING_SECRET",
      Buffer.from("secret").toString("base64"),
    );
  }
  const timeout = () => {
    throw new DOMException("The operation timed out.", "TimeoutError");
  };

  it("DoorDash: an accept that timed out is recovered by looking the delivery up", async () => {
    doordashEnv();
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.includes("/accept")) timeout();
        return new Response(
          JSON.stringify({
            external_delivery_id: "q-1",
            delivery_status: "enroute_to_pickup",
            tracking_url: "https://track.test/q-1",
          }),
          { status: 200 },
        );
      }),
    );
    const d = await doorDashDriveProvider.dispatch({
      context: ctx,
      orderId: "o-1",
      pickup: addr,
      dropoff: addr,
      quoteId: "q-1",
    });
    expect(d.deliveryId).toBe("q-1");
    expect(d.trackingRef).toBe("https://track.test/q-1");
    expect(urls[1]).toContain("/drive/v2/deliveries/q-1");
    expect(captureError).toHaveBeenCalledWith(
      expect.any(UpstreamTimeoutError),
      expect.objectContaining({ scope: "doordash-accept-recovered" }),
    );
  });

  it("DoorDash: when the lookup fails too, the accept error is logged and thrown", async () => {
    doordashEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/accept")) timeout();
        return new Response("not found", { status: 404 });
      }),
    );
    await expect(
      doorDashDriveProvider.dispatch({
        context: ctx,
        orderId: "o-2",
        pickup: addr,
        dropoff: addr,
        quoteId: "q-2",
      }),
    ).rejects.toBeInstanceOf(UpstreamTimeoutError);
    expect(captureError).toHaveBeenCalledWith(
      expect.any(UpstreamTimeoutError),
      expect.objectContaining({
        scope: "doordash-accept-unrecovered",
        quoteId: "q-2",
        timedOut: true,
      }),
    );
  });

  it("Coinbase: a charge-create timeout is logged (ids only) and rethrown", async () => {
    vi.stubEnv("COINBASE_COMMERCE_API_KEY", "secret-api-key");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => timeout()),
    );
    await expect(
      requirePaymentRail("crypto_coinbase").createCharge({
        context: { ...ctx, connectAccountId: null, idempotencyKey: "pay-1" },
        amount: { amount: 1000, currency: "USD" },
        capture: true,
        metadata: { order_id: "o-3" },
      }),
    ).rejects.toBeInstanceOf(UpstreamTimeoutError);
    expect(captureError).toHaveBeenCalledWith(
      expect.any(UpstreamTimeoutError),
      expect.objectContaining({
        scope: "coinbase-create-timeout",
        orderId: "o-3",
        paymentId: "pay-1",
      }),
    );
    expect(JSON.stringify(captureError.mock.calls)).not.toContain(
      "secret-api-key",
    );
  });
});
