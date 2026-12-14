/**
 * Automatic delivery quote (audit 2026-11-18 pos P2-12): the checkout quotes
 * on its own once the street and ZIP are complete, debounced, and never on a
 * partial ZIP.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliveryAddress } from "@/lib/db";
import {
  AUTO_QUOTE_DEBOUNCE_MS,
  autoQuoteKey,
  createAutoQuoter,
  isQuotableAddress,
} from "./use-auto-delivery-quote";
import { createLatestQuoteRequester } from "./use-shop-checkout";

const blank: DeliveryAddress = {
  line1: "",
  line2: "",
  city: "",
  region: "",
  postal_code: "",
  country: "US",
};

function key(a: Partial<DeliveryAddress>, enabled = true) {
  return autoQuoteKey({
    enabled,
    address: { ...blank, ...a },
    subtotalCents: 2500,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("isQuotableAddress / autoQuoteKey", () => {
  it("needs a street and a complete ZIP", () => {
    expect(isQuotableAddress({ ...blank, postal_code: "10001" })).toBe(false);
    expect(isQuotableAddress({ ...blank, line1: "9 Elm St" })).toBe(false);
    for (const zip of ["1", "10", "100", "1000", "100011", "1000a"]) {
      expect(
        isQuotableAddress({ ...blank, line1: "9 Elm St", postal_code: zip }),
      ).toBe(false);
    }
    expect(
      isQuotableAddress({ ...blank, line1: "9 Elm St", postal_code: "10001" }),
    ).toBe(true);
    expect(
      isQuotableAddress({
        ...blank,
        line1: "9 Elm St",
        postal_code: "10001-1234",
      }),
    ).toBe(true);
  });

  it("is null when delivery is not chosen", () => {
    expect(key({ line1: "9 Elm St", postal_code: "10001" }, false)).toBeNull();
  });

  it("ignores the apt line and whitespace/case", () => {
    expect(key({ line1: "9 Elm St", postal_code: "10001", line2: "4B" })).toBe(
      key({ line1: " 9 elm st ", postal_code: "10001" }),
    );
  });
});

describe("createAutoQuoter", () => {
  it("fires once after valid input and never on a partial ZIP", async () => {
    const fetchQuote = vi.fn(async () => ({ feeCents: 399 }));
    const onResult = vi.fn();
    const quoter = createAutoQuoter({
      delayMs: AUTO_QUOTE_DEBOUNCE_MS,
      fetchQuote,
      onResult,
    });

    // The customer types the street, then the ZIP one digit at a time.
    let line1 = "";
    for (const ch of "9 Elm St") {
      line1 += ch;
      quoter.update(key({ line1 }));
      await vi.advanceTimersByTimeAsync(100);
    }
    let zip = "";
    for (const ch of "10001") {
      zip += ch;
      quoter.update(key({ line1, postal_code: zip }));
      await vi.advanceTimersByTimeAsync(100);
      // A partial ZIP never quotes, however long the customer pauses.
      if (zip.length < 5) {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(fetchQuote).not.toHaveBeenCalled();
      }
    }
    // Typing the apt line does not re-quote.
    quoter.update(key({ line1, postal_code: zip, line2: "4B" }));

    expect(fetchQuote).not.toHaveBeenCalled(); // still debouncing
    await vi.advanceTimersByTimeAsync(AUTO_QUOTE_DEBOUNCE_MS);
    expect(fetchQuote).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith({ feeCents: 399 });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchQuote).toHaveBeenCalledTimes(1);
  });

  it("debounces rapid edits into one request", async () => {
    const fetchQuote = vi.fn(async () => "q");
    const quoter = createAutoQuoter({
      delayMs: AUTO_QUOTE_DEBOUNCE_MS,
      fetchQuote,
      onResult: () => undefined,
    });
    quoter.update(key({ line1: "9 Elm St", postal_code: "10001" }));
    await vi.advanceTimersByTimeAsync(AUTO_QUOTE_DEBOUNCE_MS - 1);
    quoter.update(key({ line1: "9 Elm Street", postal_code: "10001" }));
    await vi.advanceTimersByTimeAsync(AUTO_QUOTE_DEBOUNCE_MS - 1);
    expect(fetchQuote).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchQuote).toHaveBeenCalledTimes(1);
  });

  it("drops a stale answer for an address the customer has since changed", async () => {
    let resolve: (v: string) => void = () => undefined;
    const fetchQuote = vi.fn(() => new Promise<string>((r) => (resolve = r)));
    const onResult = vi.fn();
    const quoter = createAutoQuoter({
      delayMs: AUTO_QUOTE_DEBOUNCE_MS,
      fetchQuote,
      onResult,
    });
    quoter.update(key({ line1: "9 Elm St", postal_code: "10001" }));
    await vi.advanceTimersByTimeAsync(AUTO_QUOTE_DEBOUNCE_MS);
    expect(fetchQuote).toHaveBeenCalledTimes(1);
    // The ZIP is edited while the first quote is in flight.
    quoter.update(key({ line1: "9 Elm St", postal_code: "1000" }));
    resolve("stale");
    await vi.advanceTimersByTimeAsync(0);
    expect(onResult).not.toHaveBeenCalled();
  });
});

describe("createLatestQuoteRequester", () => {
  const input = {
    tenantId: "t",
    locationId: "l",
    dropoff: { ...blank, line1: "9 Elm St", postal_code: "10001" },
    subtotalCents: 2500,
    currency: "USD",
  };

  it("a late failure from an older request never overwrites a newer quote", async () => {
    const answers: Array<(r: Response) => void> = [];
    const doFetch = vi.fn(
      () => new Promise<Response>((r) => answers.push(r)),
    ) as unknown as typeof fetch;
    const errors: Array<string | null> = [];
    const request = createLatestQuoteRequester((e) => errors.push(e), doFetch);

    const older = request(input);
    const newer = request({ ...input, subtotalCents: 2600 });
    // The newer request succeeds first, then the older one fails.
    answers[1]!(
      new Response(JSON.stringify({ feeCents: 399, provider: "x" }), {
        status: 200,
      }),
    );
    expect(await newer).toMatchObject({ feeCents: 399 });
    answers[0]!(
      new Response(JSON.stringify({ error: "Out of area" }), { status: 422 }),
    );
    expect(await older).toBeNull();
    expect(errors.filter((e) => e !== null)).toEqual([]);
  });

  it("a late network error from an older request is ignored too", async () => {
    const answers: Array<{
      ok: (r: Response) => void;
      fail: (e: Error) => void;
    }> = [];
    const doFetch = vi.fn(
      () => new Promise<Response>((ok, fail) => answers.push({ ok, fail })),
    ) as unknown as typeof fetch;
    const errors: Array<string | null> = [];
    const request = createLatestQuoteRequester((e) => errors.push(e), doFetch);
    const older = request(input);
    const newer = request(input);
    answers[1]!.ok(
      new Response(JSON.stringify({ feeCents: 1 }), { status: 200 }),
    );
    await newer;
    answers[0]!.fail(new Error("network down"));
    expect(await older).toBeNull();
    expect(errors.filter((e) => e !== null)).toEqual([]);
  });

  it("the latest request's failure is reported", async () => {
    const doFetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "Out of area" }), { status: 422 }),
    ) as unknown as typeof fetch;
    const errors: Array<string | null> = [];
    const request = createLatestQuoteRequester((e) => errors.push(e), doFetch);
    expect(await request(input)).toBeNull();
    expect(errors.at(-1)).toBe("Out of area");
  });
});
