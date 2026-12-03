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

afterEach(() => {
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
