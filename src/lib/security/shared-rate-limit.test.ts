/**
 * Shared (cross-instance) rate limiting — audit 2026-11-18 pos P1-9.
 *
 * The per-instance in-memory limiter let the effective limit scale with Vercel
 * concurrency. The shared limiter counts in ONE store (Postgres in prod) so two
 * serverless instances trip at the combined limit, and falls back to the
 * in-memory limiter only when the store is unreachable.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimiter } from "./rate-limit";
import {
  MemoryRateLimitStore,
  SharedRateLimiter,
  hashRateLimitKey,
  type SharedRateLimitStore,
} from "./shared-rate-limit";
import { enforceSharedRateLimit } from "./http";

const RULE = { limit: 3, windowMs: 60_000 };

describe("SharedRateLimiter", () => {
  it("two instances sharing one store trip at the COMBINED limit", async () => {
    let t = 1_000_000;
    const now = () => t;
    const store = new MemoryRateLimitStore(now);
    const a = new SharedRateLimiter(store, new RateLimiter(now), now);
    const b = new SharedRateLimiter(store, new RateLimiter(now), now);

    expect((await a.check("orders:ip:1.1.1.1", RULE)).allowed).toBe(true);
    expect((await b.check("orders:ip:1.1.1.1", RULE)).allowed).toBe(true);
    expect((await a.check("orders:ip:1.1.1.1", RULE)).allowed).toBe(true);
    // 4th hit overall — each instance alone has seen only 2.
    const blocked = await b.check("orders:ip:1.1.1.1", RULE);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    // Other keys are independent.
    expect((await a.check("orders:ip:2.2.2.2", RULE)).allowed).toBe(true);

    // The window resets.
    t += RULE.windowMs;
    expect((await b.check("orders:ip:1.1.1.1", RULE)).allowed).toBe(true);
  });

  it("separate in-memory limiters alone would NOT have tripped (the old bug)", () => {
    const a = new RateLimiter();
    const b = new RateLimiter();
    for (let i = 0; i < 3; i++) {
      expect(a.check("k", RULE).allowed).toBe(true);
      expect(b.check("k", RULE).allowed).toBe(true);
    }
  });

  it("falls back to the in-memory limiter when the store throws", async () => {
    const broken: SharedRateLimitStore = {
      hit: vi.fn(async () => {
        throw new Error("db down");
      }),
    };
    const fallback = new RateLimiter();
    const limiter = new SharedRateLimiter(broken, fallback);
    for (let i = 0; i < 3; i++) {
      expect((await limiter.check("pin:ip:x", RULE)).allowed).toBe(true);
    }
    expect((await limiter.check("pin:ip:x", RULE)).allowed).toBe(false);
    expect(broken.hit).toHaveBeenCalled();
  });

  it("falls back when the store hangs past the timeout", async () => {
    const hanging: SharedRateLimitStore = {
      hit: () => new Promise(() => {}),
    };
    const limiter = new SharedRateLimiter(
      hanging,
      new RateLimiter(),
      Date.now,
      20,
    );
    const res = await limiter.check("auth:ip:y", RULE);
    expect(res.allowed).toBe(true);
    expect(res.limit).toBe(3);
  });

  it("never stores the raw identity (IPs and emails are hashed)", async () => {
    const seen: string[] = [];
    const store: SharedRateLimitStore = {
      async hit(key, windowMs) {
        seen.push(key);
        return { count: 1, resetAt: Date.now() + windowMs };
      },
    };
    await new SharedRateLimiter(store, new RateLimiter()).check(
      "auth:key:owner@example.com",
      RULE,
    );
    expect(seen).toEqual([hashRateLimitKey("auth:key:owner@example.com")]);
    expect(seen[0]).not.toContain("example.com");
    expect(seen[0]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("enforceSharedRateLimit", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is a no-op under tests (zero-env suite never throttles)", async () => {
    for (let i = 0; i < 50; i++) {
      expect(
        await enforceSharedRateLimit(
          new Request("http://x/api", {
            headers: { "x-forwarded-for": "9.9.9.9" },
          }),
          "pin",
        ),
      ).toBe(null);
    }
  });

  it("returns a 429 with Retry-After once the shared count is over the limit", async () => {
    const store = new MemoryRateLimitStore();
    const limiter = new SharedRateLimiter(store, new RateLimiter());
    const mk = () =>
      new Request("http://x/api", {
        headers: { "x-forwarded-for": "8.8.8.8" },
      });
    const opts = { limiter, force: true };
    for (let i = 0; i < 8; i++) {
      expect(await enforceSharedRateLimit(mk(), "pin", opts)).toBe(null);
    }
    const res = await enforceSharedRateLimit(mk(), "pin", opts);
    expect(res?.status).toBe(429);
    expect(Number(res?.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  });

  it("limits on the extra identity keys too (per account across IPs)", async () => {
    const limiter = new SharedRateLimiter(
      new MemoryRateLimitStore(),
      new RateLimiter(),
    );
    const opts = { limiter, force: true, keys: ["Owner@Example.com"] };
    let last: Response | null = null;
    for (let i = 0; i < 11; i++) {
      last = await enforceSharedRateLimit(
        new Request("http://x/api", {
          headers: { "x-forwarded-for": `10.0.0.${i}` },
        }),
        "auth",
        opts,
      );
    }
    expect(last?.status).toBe(429);
  });
});

describe("review fixes", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("P2-6: keys are an HMAC under the signing secret, not a plain hash", () => {
    vi.stubEnv("ONBOARDING_TOKEN_SECRET", "secret-a");
    const a = hashRateLimitKey("pin:ip:1.2.3.4");
    vi.stubEnv("ONBOARDING_TOKEN_SECRET", "secret-b");
    const b = hashRateLimitKey("pin:ip:1.2.3.4");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("P2-5: with ipScope, two tills behind one IP get separate pin budgets", async () => {
    const limiter = new SharedRateLimiter(
      new MemoryRateLimitStore(),
      new RateLimiter(),
    );
    const mk = () =>
      new Request("http://x/api", {
        headers: { "x-forwarded-for": "7.7.7.7" },
      });
    for (let i = 0; i < 8; i++) {
      expect(
        await enforceSharedRateLimit(mk(), "pin", {
          limiter,
          force: true,
          ipScope: "till-a",
        }),
      ).toBe(null);
    }
    // Till A is now out of budget; till B behind the same router is not.
    expect(
      (
        await enforceSharedRateLimit(mk(), "pin", {
          limiter,
          force: true,
          ipScope: "till-a",
        })
      )?.status,
    ).toBe(429);
    expect(
      await enforceSharedRateLimit(mk(), "pin", {
        limiter,
        force: true,
        ipScope: "till-b",
      }),
    ).toBe(null);
  });
});
