/**
 * Supabase Realtime provider — the LIVE realtime transport.
 *
 * Implements the EXACT same `RealtimeProvider.subscribe()` contract as the
 * polling provider (`polling.ts`), so the KDS board (`use-kitchen-board`), the
 * customer tracker (`use-order-tracking`), and any future consumer swap from
 * interval-polling to websocket-push with ZERO component changes. The selection
 * happens once in `index.ts` via `getRealtimeProvider()` (mirroring the
 * `getPosDriver()` env-guard): Supabase Realtime when the public Supabase env is
 * present, polling otherwise.
 *
 * Only the KDS (`kds:<tenant>:<location>`) uses the websocket. Customer
 * tracking (`track:<order>`) is ALWAYS polled against the token-scoped
 * `/api/shop/track`: a guest has no JWT, so RLS on `orders` hides the row from
 * Realtime and the tracker would never update (audit 2026-11-18 pos P1-2).
 * Widening RLS for anonymous Realtime would expose other orders, so it is not.
 *
 * How a KDS subscription works:
 *   1. INITIAL LOAD + FALLBACK POLL — the SAME `fetcher` the poller uses runs at
 *      once and then at the normal interval until the channel is SUBSCRIBED.
 *   2. LIVE UPDATES — a Supabase Realtime channel listens to Postgres changes
 *      (`postgres_changes`, `event: "*"`) on `orders`, filtered to the location.
 *      Each change re-runs `fetcher()` (debounced) and pushes a fresh snapshot,
 *      so the payload is the server-computed one either way. While SUBSCRIBED a
 *      slow SAFETY POLL keeps running, so a channel that silently stops
 *      delivering (publication missing, quota, a socket that never recovers)
 *      still refreshes the board.
 *   3. DEAD CHANNEL — CHANNEL_ERROR / TIMED_OUT / CLOSED switch back to the
 *      normal poll interval and report `reconnecting`; a CLOSED channel is
 *      re-created with back-off. The next SUBSCRIBED re-fetches (reconciles
 *      anything missed) and returns to the safety poll. `onStatus` reports
 *      `live` only while the channel is actually SUBSCRIBED (audit P1-3).
 *   4. CLEANUP — the returned unsubscribe stops the poll, removes the channel,
 *      cancels pending work and ignores late results. Idempotent.
 *
 * RLS / tenant scoping: the channel uses the browser Supabase client from the
 * auth work (`@supabase/ssr`), so the websocket authenticates as the signed-in
 * user. Supabase Realtime enforces the same RLS SELECT policies as PostgREST on
 * `postgres_changes`, so a user only ever receives rows for tenants/locations
 * they're a member of — the `filter` below narrows further but is NOT the
 * security boundary (RLS is). The `orders` table must be in the
 * `supabase_realtime` publication with `REPLICA IDENTITY FULL` for UPDATE/DELETE
 * filters to match on old rows — migration 20261203000000_orders_realtime.sql.
 */
import { getBrowserSupabase } from "@/lib/auth/supabase-browser";
import { createPollingProvider } from "./polling";
import { isPageHidden, startPolling, type PollHandle } from "./visibility";
import {
  OFFLINE_AFTER_FAILURES,
  type RealtimeListener,
  type RealtimeProvider,
  type RealtimeStatus,
  type RealtimeSubscribeOptions,
  type Unsubscribe,
} from "./provider";

/** Coalesce a burst of row events into a single re-fetch. */
const REFETCH_DEBOUNCE_MS = 150;
/** Fallback poll interval while the channel is not subscribed (default). */
const DEFAULT_INTERVAL_MS = 4000;
/** Safety poll while the channel is SUBSCRIBED (catches a silent channel). */
export const SAFETY_POLL_MS = 20_000;
/** Back-off before re-creating a CLOSED channel: doubles up to the max. */
const RESUBSCRIBE_MIN_MS = 2_000;
const RESUBSCRIBE_MAX_MS = 30_000;
/**
 * Suffix that makes every channel name unique. realtime-js hands back an
 * EXISTING channel for a repeated topic name, so a remount (or a re-created
 * CLOSED channel) could otherwise reuse a channel being torn down.
 */
let channelSeq = 0;

/**
 * The Realtime `orders` filter for a topic. Only the KDS topic
 * `kds:<tenantId>:<locationId>` maps to a channel; every other topic —
 * including `track:<orderId>` (guests cannot pass RLS, see the header) — returns
 * `null` and is served by the interval poller.
 */
export function parseOrdersFilter(topic: string): string | null {
  const kds = /^kds:([^:]+):([^:]+)$/.exec(topic);
  if (kds) {
    // location_id uniquely identifies the board feed; tenant scope is enforced
    // by RLS (a location belongs to exactly one tenant).
    return `location_id=eq.${kds[2]}`;
  }
  return null;
}

/**
 * Build the Supabase Realtime provider. Constructed lazily by
 * `getRealtimeProvider()` only when the Supabase env is present.
 */
export function createSupabaseRealtimeProvider(): RealtimeProvider {
  // Polling serves every subscription Supabase can't (no browser client — e.g.
  // SSR — or a topic without a channel, like customer tracking).
  const polling = createPollingProvider();

  return {
    name: "supabase",

    subscribe<T>(
      topic: string,
      fetcher: () => Promise<T>,
      listener: RealtimeListener<T>,
      options?: RealtimeSubscribeOptions<T>,
    ): Unsubscribe {
      const filter = parseOrdersFilter(topic);
      const client = filter ? getBrowserSupabase() : null;
      if (!client || !filter) {
        return polling.subscribe(topic, fetcher, listener, options);
      }

      const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS;
      const hiddenMs = options?.hiddenIntervalMs;
      let active = true;
      let subscribed = false;
      let everSubscribed = false;
      let failures = 0;
      let status: RealtimeStatus | null = null;
      let inFlight = false;
      let queued = false;
      let debounceHandle: ReturnType<typeof setTimeout> | null = null;
      let resubscribeHandle: ReturnType<typeof setTimeout> | null = null;
      let resubscribeDelay = RESUBSCRIBE_MIN_MS;
      let poll: PollHandle | null = null;

      const report = () => {
        if (!active) return;
        const next: RealtimeStatus =
          failures >= OFFLINE_AFTER_FAILURES
            ? "offline"
            : subscribed
              ? "live"
              : everSubscribed
                ? "reconnecting"
                : "connecting";
        if (next === status) return;
        status = next;
        options?.onStatus?.(next);
      };

      // Re-fetch the full payload and push a snapshot. A change that arrives
      // while a fetch runs re-runs it once afterwards (never misses the final
      // state); a poll tick during a fetch is simply skipped.
      const runFetch = async (fromPoll = false) => {
        if (!active) return;
        if (inFlight) {
          if (!fromPoll) queued = true;
          return;
        }
        inFlight = true;
        try {
          const data = await fetcher();
          if (!active) return;
          failures = 0;
          listener({
            data,
            source: subscribed ? "realtime" : "poll",
            at: new Date().toISOString(),
          });
        } catch {
          // Transient failure — keep the last good snapshot; the next poll,
          // change or resubscribe recovers.
          failures += 1;
        } finally {
          inFlight = false;
          report();
          if (active && queued) {
            queued = false;
            void runFetch();
          }
        }
      };

      // (Re)start the poll at `ms`. startPolling ticks at once, so each switch
      // also reconciles the board (e.g. right after SUBSCRIBED).
      const pollEvery = (ms: number, hidden?: number) => {
        poll?.stop();
        poll = startPolling(() => runFetch(true), ms, { hiddenMs: hidden });
      };

      // While the tab is hidden, changes only mark the board stale; it refetches
      // once when the tab is visible again (not on every write).
      let stale = false;
      const scheduleFetch = () => {
        if (!active) return;
        if (isPageHidden() && !hiddenMs) {
          stale = true;
          return;
        }
        if (debounceHandle) clearTimeout(debounceHandle);
        debounceHandle = setTimeout(() => {
          debounceHandle = null;
          void runFetch();
        }, REFETCH_DEBOUNCE_MS);
      };

      const onVisibility = () => {
        if (!active || isPageHidden() || !stale) return;
        stale = false;
        scheduleFetch();
      };
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibility);
      }

      // 1. Initial load + fallback poll until the channel is subscribed.
      pollEvery(intervalMs, hiddenMs);
      report();

      // 2. Live updates: Postgres changes on `orders`, scoped to this topic.
      type Channel = ReturnType<typeof client.channel>;
      let channel: Channel | null = null;

      const openChannel = () => {
        const ch: Channel = client
          .channel(`realtime:${topic}:${++channelSeq}`)
          .on(
            // postgres_changes payload typing varies across supabase-js minors;
            // the handler only needs the event to trigger a re-fetch.
            "postgres_changes" as never,
            {
              event: "*",
              schema: "public",
              table: "orders",
              filter,
            } as never,
            () => {
              if (ch === channel) scheduleFetch();
            },
          );
        channel = ch;
        ch.subscribe((state: string) => {
          // Events of a channel we already replaced or tore down are ignored.
          if (!active || ch !== channel) return;
          if (state === "SUBSCRIBED") {
            subscribed = true;
            everSubscribed = true;
            resubscribeDelay = RESUBSCRIBE_MIN_MS;
            // Reconcile anything missed, then only a slow safety poll.
            pollEvery(
              SAFETY_POLL_MS,
              hiddenMs ? Math.max(hiddenMs, SAFETY_POLL_MS) : undefined,
            );
            report();
            return;
          }
          if (
            state === "CHANNEL_ERROR" ||
            state === "TIMED_OUT" ||
            state === "CLOSED"
          ) {
            // 3. Dead channel: back to the normal poll until it subscribes again.
            const wasSubscribed = subscribed;
            subscribed = false;
            everSubscribed = true;
            if (wasSubscribed) pollEvery(intervalMs, hiddenMs);
            report();
            // supabase-js rejoins an errored / timed-out channel itself; a
            // CLOSED one is final, so make a new one (with back-off).
            if (state === "CLOSED" && !resubscribeHandle) {
              const delay = resubscribeDelay;
              resubscribeDelay = Math.min(
                resubscribeDelay * 2,
                RESUBSCRIBE_MAX_MS,
              );
              resubscribeHandle = setTimeout(() => {
                resubscribeHandle = null;
                if (!active) return;
                const old = channel;
                channel = null;
                if (old) void client.removeChannel(old);
                openChannel();
              }, delay);
            }
          }
        });
      };
      openChannel();

      // 4. Cleanup — idempotent: stop polling, cancel pending work, drop the
      //    channel, ignore any late fetch result.
      return () => {
        if (!active) return;
        active = false;
        poll?.stop();
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibility);
        }
        if (debounceHandle) {
          clearTimeout(debounceHandle);
          debounceHandle = null;
        }
        if (resubscribeHandle) {
          clearTimeout(resubscribeHandle);
          resubscribeHandle = null;
        }
        const old = channel;
        channel = null;
        if (old) void client.removeChannel(old);
      };
    },
  };
}
