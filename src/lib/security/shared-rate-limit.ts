/**
 * Shared (cross-instance) fixed-window rate limiting — audit 2026-11-18 pos P1-9.
 *
 * The in-memory {@link RateLimiter} keeps one window per serverless instance, so
 * on Vercel the effective limit scaled with concurrency. For the
 * security-relevant buckets (signup, magic-link, PIN, public order intake and
 * tracking) the count lives in ONE store instead:
 *
 *   - **Postgres** in real mode: `public.rate_limit_hit(p_key, p_window_ms)`
 *     (migration 20261204000000_rate_limits.sql) does an atomic upsert of the
 *     key's counter and prunes expired rows. service_role only. No new service.
 *   - **Memory** otherwise (zero-env dev/CI): {@link MemoryRateLimitStore}, the
 *     same fixed-window semantics in-process.
 *
 * If the store errors or does not answer within {@link STORE_TIMEOUT_MS} (DB
 * brown-out, migration not applied yet), the check falls back to the
 * process-local limiter: degraded, never fail-open and never a 500.
 *
 * Identities (`<bucket>:ip:<ip>`, `<bucket>:key:<email>`) are HMAC'd with the
 * server signing secret before they reach the store, so the table never holds
 * raw IPs or emails and can't be reversed by hashing the IPv4 space.
 */
import { createHash, createHmac } from "node:crypto";
import { signingSecret } from "@/lib/auth/signing-secret";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  defaultLimiter,
  type RateLimiter,
  type RateLimitResult,
  type RateLimitRule,
} from "./rate-limit";

/** A store that atomically counts a hit in the key's current window. */
export interface SharedRateLimitStore {
  hit(
    key: string,
    windowMs: number,
  ): Promise<{ count: number; resetAt: number }>;
}

/** How long a guarded request waits for the shared store before falling back. */
export const STORE_TIMEOUT_MS = 1_500;

/**
 * The stored key: an HMAC of the identity under the server signing secret, so
 * a leaked table can't be brute-forced back to IPs or emails (IPv4 space is
 * small). Plain SHA-256 only in the zero-env demo / when no secret exists.
 */
export function hashRateLimitKey(identity: string): string {
  const secret = signingSecret();
  return secret
    ? createHmac("sha256", secret).update(`rl:v1:${identity}`).digest("hex")
    : createHash("sha256").update(`rl:v1:${identity}`).digest("hex");
}

/** In-process fixed-window store (zero-env default; also the test double). */
export class MemoryRateLimitStore implements SharedRateLimitStore {
  private readonly windows = new Map<
    string,
    { count: number; resetAt: number }
  >();
  private lastPrune = 0;

  constructor(private readonly now: () => number = Date.now) {}

  async hit(key: string, windowMs: number) {
    const t = this.now();
    if (t - this.lastPrune >= 30_000) {
      this.lastPrune = t;
      for (const [k, w] of this.windows)
        if (w.resetAt <= t) this.windows.delete(k);
    }
    let win = this.windows.get(key);
    if (!win || win.resetAt <= t) {
      win = { count: 0, resetAt: t + windowMs };
      this.windows.set(key, win);
    }
    win.count += 1;
    return { count: win.count, resetAt: win.resetAt };
  }
}

/** Postgres store through the service-role client (`rate_limit_hit` RPC). */
export function createSupabaseRateLimitStore(config: {
  url: string;
  key: string;
}): SharedRateLimitStore {
  const sb: SupabaseClient = createClient(config.url, config.key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return {
    async hit(key, windowMs) {
      const { data, error } = await sb.rpc("rate_limit_hit", {
        p_key: key,
        p_window_ms: windowMs,
      });
      if (error) throw new Error(`rate_limit_hit: ${error.message}`);
      const out = data as { count?: unknown; reset_at?: unknown } | null;
      const count = Number(out?.count);
      const resetAt = Date.parse(String(out?.reset_at));
      if (!Number.isFinite(count) || !Number.isFinite(resetAt)) {
        throw new Error("rate_limit_hit: malformed result");
      }
      return { count, resetAt };
    },
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("rate limit store timeout")),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** A limiter whose counts live in a shared store, with a local fallback. */
export class SharedRateLimiter {
  constructor(
    private readonly store: SharedRateLimitStore,
    private readonly fallback: RateLimiter,
    private readonly now: () => number = Date.now,
    private readonly timeoutMs: number = STORE_TIMEOUT_MS,
  ) {}

  async check(identity: string, rule: RateLimitRule): Promise<RateLimitResult> {
    let hit: { count: number; resetAt: number };
    try {
      hit = await withTimeout(
        this.store.hit(hashRateLimitKey(identity), rule.windowMs),
        this.timeoutMs,
      );
    } catch {
      // Store unreachable: degrade to the per-instance window.
      return this.fallback.check(identity, rule);
    }
    const t = this.now();
    const allowed = hit.count <= rule.limit;
    return {
      allowed,
      limit: rule.limit,
      remaining: Math.max(0, rule.limit - hit.count),
      resetAt: hit.resetAt,
      retryAfterSeconds: allowed
        ? 0
        : Math.max(1, Math.ceil((hit.resetAt - t) / 1000)),
    };
  }
}

let cached: SharedRateLimiter | null = null;

/**
 * The app's shared limiter: Postgres when the service-role key is configured
 * (the RPC is granted to service_role only), else the in-process store.
 * Env is read lazily, never at module load.
 */
export function sharedLimiter(): SharedRateLimiter {
  if (cached) return cached;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const store =
    url && serviceKey
      ? createSupabaseRateLimitStore({ url, key: serviceKey })
      : new MemoryRateLimitStore();
  cached = new SharedRateLimiter(store, defaultLimiter);
  return cached;
}

/** Test helper: drop the memoized limiter. */
export function resetSharedLimiter(): void {
  cached = null;
}
