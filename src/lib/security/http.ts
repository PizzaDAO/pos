/**
 * HTTP glue for rate limiting (Phase 7 hardening).
 *
 * Turns the pure {@link RateLimiter} into a drop-in route-handler guard:
 *   - derives a best-effort client IP from proxy headers (Vercel sets
 *     `x-forwarded-for` / `x-real-ip`);
 *   - applies the named rule to one or more identity keys (per-IP and, where
 *     sensible, per-account) — the strictest result wins;
 *   - returns a ready `429` `NextResponse` with `Retry-After` + `RateLimit-*`
 *     headers when blocked, or `null` to proceed.
 *
 * No-op when {@link rateLimitEnabled} is false (tests / disabled), so the
 * zero-env build + Vitest suite are never throttled.
 */
import { NextResponse } from "next/server";
import {
  defaultLimiter,
  rateLimitEnabled,
  RATE_LIMIT_RULES,
  type RateLimitBucket,
  type RateLimitResult,
} from "./rate-limit";
import { sharedLimiter, type SharedRateLimiter } from "./shared-rate-limit";

/** Best-effort client IP from proxy headers; falls back to a constant. */
export function clientIp(headers: Headers): string {
  const fwd = headers.get("x-forwarded-for");
  if (fwd) {
    // First hop is the original client; the rest are proxies.
    const first = fwd.split(",")[0]?.trim();
    if (first) return first;
  }
  return headers.get("x-real-ip")?.trim() || "unknown";
}

/** Attach `RateLimit-*` headers (draft IETF naming) to a response/headers bag. */
function applyHeaders(headers: Headers, r: RateLimitResult): void {
  headers.set("RateLimit-Limit", String(r.limit));
  headers.set("RateLimit-Remaining", String(r.remaining));
  headers.set(
    "RateLimit-Reset",
    String(Math.ceil((r.resetAt - Date.now()) / 1000)),
  );
}

export interface RateLimitOptions {
  /** Extra identity keys to limit on (e.g. an email/account/staff id). */
  keys?: Array<string | null | undefined>;
  /**
   * Narrow the per-IP identity to IP + this scope (e.g. the till's device id),
   * so several tills behind one router don't share one budget. Absent/null
   * keeps the plain per-IP key.
   */
  ipScope?: string | null;
  /** false: limit only on `keys`, not per IP (a per-target budget). */
  perIp?: boolean;
}

/**
 * Enforce the `bucket` rule for `request`. Returns a `429` response to return
 * as-is when any identity key is over the limit, else `null` (proceed).
 *
 * Always limits per-IP; additional `keys` (e.g. the login email) are limited
 * under the same rule so an attacker can't dodge the IP limit by rotating IPs
 * against one account, nor pivot across accounts from one IP.
 */
export function enforceRateLimit(
  request: Request,
  bucket: RateLimitBucket,
  options: RateLimitOptions = {},
): NextResponse | null {
  if (!rateLimitEnabled()) return null;
  const rule = RATE_LIMIT_RULES[bucket];
  const results = identitiesFor(request, bucket, options).map((id) =>
    defaultLimiter.check(id, rule),
  );
  return tooManyRequests(results);
}

/** Per-IP identity plus any extra (lower-cased) account keys. */
function identitiesFor(
  request: Request,
  bucket: RateLimitBucket,
  options: RateLimitOptions,
): string[] {
  const ip = clientIp(request.headers);
  return [
    ...(options.perIp === false
      ? []
      : [
          options.ipScope
            ? `${bucket}:ip:${ip}:scope:${options.ipScope}`
            : `${bucket}:ip:${ip}`,
        ]),
    ...(options.keys ?? [])
      .filter((k): k is string => typeof k === "string" && k.length > 0)
      .map((k) => `${bucket}:key:${k.toLowerCase()}`),
  ];
}

/** A 429 for the first blocked result, else null (proceed). */
function tooManyRequests(results: RateLimitResult[]): NextResponse | null {
  const blocked = results.find((r) => !r.allowed);
  if (!blocked) return null;
  const res = NextResponse.json(
    { error: "Too many requests. Please slow down and try again shortly." },
    { status: 429 },
  );
  res.headers.set("Retry-After", String(blocked.retryAfterSeconds));
  applyHeaders(res.headers, blocked);
  return res;
}

/**
 * {@link enforceRateLimit} counted in the SHARED store (Postgres in real mode),
 * so the limit holds across serverless instances (audit 2026-11-18 pos P1-9).
 * Use it for the security-relevant public surfaces: signup, magic-link, PIN,
 * order intake and tracking. Falls back to the per-instance window when the
 * store is unreachable. `limiter`/`force` are test seams.
 */
export async function enforceSharedRateLimit(
  request: Request,
  bucket: RateLimitBucket,
  options: RateLimitOptions & {
    limiter?: SharedRateLimiter;
    force?: boolean;
  } = {},
): Promise<NextResponse | null> {
  if (!options.force && !rateLimitEnabled()) return null;
  const rule = RATE_LIMIT_RULES[bucket];
  const limiter = options.limiter ?? sharedLimiter();
  const results = await Promise.all(
    identitiesFor(request, bucket, options).map((id) =>
      limiter.check(id, rule),
    ),
  );
  return tooManyRequests(results);
}
