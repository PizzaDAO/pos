/**
 * Realtime abstraction (Phase 3).
 *
 * The KDS needs a live stream of active orders, but Supabase Realtime is
 * deferred (no live backend). So components depend ONLY on this provider seam —
 * never on a transport directly — and we ship a **polling** implementation today
 * (`createPollingProvider`). A Supabase Realtime implementation drops in later
 * (`createSupabaseRealtimeProvider`, documented in `supabase.ts`) WITHOUT
 * touching any component: same `subscribe()` contract, just a websocket push
 * instead of an interval poll.
 *
 * Selection happens in `index.ts` via `getRealtimeProvider()`, mirroring the
 * `getPosDriver()` pattern in `@/lib/db`.
 */

/** A snapshot handed to subscribers on each tick / push. */
export interface RealtimeSnapshot<T> {
  /** The latest payload. */
  data: T;
  /** Monotonic source for the snapshot ("poll" today, "realtime" later). */
  source: "poll" | "realtime";
  /** When the snapshot was produced (ISO). */
  at: string;
}

/**
 * Health of a subscription, for a status badge (audit 2026-11-18 pos P1-3):
 *   - `connecting`   — no answer yet (first fetch / websocket handshake).
 *   - `live`         — a push channel is actually SUBSCRIBED (plus a slow safety poll).
 *   - `polling`      — fed by the interval poller (no push transport).
 *   - `reconnecting` — the push channel errored, timed out or closed: polling at
 *                      the normal interval until it subscribes again.
 *   - `offline`      — the last fetches failed: the data on screen may be stale.
 */
export type RealtimeStatus =
  | "connecting"
  | "live"
  | "polling"
  | "reconnecting"
  | "offline";

/** Consecutive failed fetches before a subscription reports `offline`. */
export const OFFLINE_AFTER_FAILURES = 2;

/** Called with each new snapshot; also called once immediately on subscribe. */
export type RealtimeListener<T> = (snapshot: RealtimeSnapshot<T>) => void;

/** Tear down a subscription. Safe to call more than once. */
export type Unsubscribe = () => void;

/** Polling cadence (ignored by a push transport except as its fallback). */
export interface RealtimeSubscribeOptions<T = unknown> {
  /** Fixed poll interval (default 4 s). */
  intervalMs?: number;
  /**
   * Back-off schedule instead of a fixed interval: the delays grow while the
   * payload is unchanged (the last entry repeats) and restart on any change.
   */
  backoffMs?: readonly number[];
  /**
   * Keep updating while the tab is hidden: the poller polls at this slower
   * interval (instead of pausing) and a push transport keeps refetching on
   * changes. For screens that must alert while minimised (the KDS chime).
   */
  hiddenIntervalMs?: number;
  /** What counts as "changed" for the back-off (default: the whole payload). */
  changeKey?: (data: T) => string;
  /** Told whenever the subscription's health changes (see RealtimeStatus). */
  onStatus?: (status: RealtimeStatus) => void;
}

/**
 * A channel keyed by an opaque `topic` (e.g. `kds:<tenant>:<location>`). The
 * provider decides how to source data for that topic (poll an API now, listen
 * to a Supabase channel later). Components don't care which.
 */
export interface RealtimeProvider {
  /** Stable id of the active implementation (diagnostics / status UI). */
  readonly name: "polling" | "supabase";

  /**
   * Subscribe to a topic. `fetcher` produces the current payload on demand —
   * the polling provider calls it on each interval; a realtime provider may use
   * it for the initial load and rely on pushes thereafter. The listener fires
   * once immediately, then on every subsequent change.
   */
  subscribe<T>(
    topic: string,
    fetcher: () => Promise<T>,
    listener: RealtimeListener<T>,
    options?: RealtimeSubscribeOptions<T>,
  ): Unsubscribe;
}
