/**
 * Timeouts for outbound calls made inline in checkout and webhook paths
 * (audit 2026-11-18 pos P1-7): DoorDash Drive, Coinbase Commerce and the Base
 * RPC. Without one, a provider brown-out held every checkout (and the Stripe /
 * Coinbase webhooks that dispatch delivery) open until the function's max
 * duration. Stripe has its own (stripe-client.ts, STRIPE_TIMEOUT_MS).
 */

/** What a customer sees when the delivery provider timed out. */
export const DELIVERY_UNAVAILABLE_MESSAGE =
  "Delivery is unavailable right now.";

/** Default budget for one upstream call: connect, headers and body. */
export const UPSTREAM_TIMEOUT_MS = 8_000;

/**
 * An upstream call did not answer in time. For a write (create a delivery, a
 * charge) the OUTCOME IS UNKNOWN: callers rely on the provider's idempotency
 * key / external id when they retry.
 */
export class UpstreamTimeoutError extends Error {
  constructor(
    readonly upstream: string,
    readonly timeoutMs: number,
  ) {
    super(
      `${upstream} did not answer within ${Math.round(timeoutMs / 1000)}s.`,
    );
    this.name = "UpstreamTimeoutError";
  }
}

function isAbort(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

/**
 * `fetch` plus reading the answer (`read`) under ONE timeout; an abort anywhere
 * becomes an UpstreamTimeoutError naming `upstream`. Other errors pass through.
 */
export async function fetchWithTimeout<T>(
  upstream: string,
  url: string,
  init: RequestInit,
  read: (res: Response) => Promise<T>,
  timeoutMs: number = UPSTREAM_TIMEOUT_MS,
): Promise<T> {
  try {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return await read(res);
  } catch (err) {
    if (isAbort(err)) throw new UpstreamTimeoutError(upstream, timeoutMs);
    throw err;
  }
}
