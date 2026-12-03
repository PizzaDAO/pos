/**
 * Polling realtime provider (Phase 3 default).
 *
 * Implements the `RealtimeProvider` seam by polling the supplied `fetcher` on a
 * fixed interval and pushing each result to the listener. This is what powers
 * the KDS board today: it re-fetches `/api/kitchen/orders` every few seconds so
 * new/placed/bumped orders appear without a websocket. Because everything flows
 * through `subscribe()`, swapping in Supabase Realtime later (see `supabase.ts`)
 * requires no component changes.
 *
 * Design notes:
 *  - The listener fires once immediately on subscribe (no wait for first tick).
 *  - In-flight ticks are de-duped: if a fetch is still running when the next
 *    interval fires, that tick is skipped (avoids pile-up on a slow network).
 *  - Paused while the tab is hidden (src/lib/realtime/visibility.ts); ticks
 *    again as soon as it is visible. `backoffMs` stretches the interval while
 *    the payload is unchanged (customer tracking).
 *  - Errors are swallowed per-tick (a transient fetch failure shouldn't kill the
 *    subscription); the previous snapshot simply persists until the next success.
 */
import {
  OFFLINE_AFTER_FAILURES,
  type RealtimeListener,
  type RealtimeProvider,
  type RealtimeStatus,
  type RealtimeSubscribeOptions,
  type Unsubscribe,
} from "./provider";
import { startPolling } from "./visibility";

const DEFAULT_INTERVAL_MS = 4000;

export function createPollingProvider(): RealtimeProvider {
  return {
    name: "polling",

    subscribe<T>(
      _topic: string,
      fetcher: () => Promise<T>,
      listener: RealtimeListener<T>,
      options?: RealtimeSubscribeOptions<T>,
    ): Unsubscribe {
      const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS;
      let active = true;
      let inFlight = false;
      let last: string | null = null;
      let failures = 0;
      let status: RealtimeStatus | null = null;
      const report = (next: RealtimeStatus) => {
        if (!active || next === status) return;
        status = next;
        options?.onStatus?.(next);
      };

      const tick = async () => {
        if (!active || inFlight) return;
        inFlight = true;
        try {
          const data = await fetcher();
          if (!active) return;
          if (options?.backoffMs) {
            // Back off while nothing changes; any change resets the schedule.
            const key = options.changeKey ? options.changeKey(data) : JSON.stringify(data);
            if (key !== last) handle.reset();
            last = key;
          }
          failures = 0;
          listener({ data, source: "poll", at: new Date().toISOString() });
          report("polling");
        } catch {
          // Transient failure — keep the last good snapshot, retry next tick.
          // Repeated failures are reported, so a screen can say it is offline.
          failures += 1;
          if (failures >= OFFLINE_AFTER_FAILURES) report("offline");
        } finally {
          inFlight = false;
        }
      };

      // Fire immediately, then on the interval (or back-off schedule), only
      // while the page is visible.
      const handle = startPolling(tick, options?.backoffMs ?? intervalMs, {
        hiddenMs: options?.hiddenIntervalMs,
      });

      return () => {
        active = false;
        handle.stop();
      };
    },
  };
}
