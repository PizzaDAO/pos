/**
 * Supabase Realtime provider with a (fake) browser client — audit 2026-11-18
 * pos P1-2 and P1-3:
 *   - customer tracking (`track:`) is always polled, never a Realtime channel
 *     (a guest cannot pass RLS on `orders`, so a channel never delivers);
 *   - the KDS channel reports `live` only while SUBSCRIBED, keeps a safety poll,
 *     falls back to the normal poll on CHANNEL_ERROR / TIMED_OUT / CLOSED, and
 *     re-creates a CLOSED channel.
 * No network: the Supabase client is a stub that records channels.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RealtimeStatus } from "./provider";

interface FakeChannel {
  name: string;
  onChange: (() => void) | null;
  status: ((s: string) => void) | null;
  on: (...args: unknown[]) => FakeChannel;
  subscribe: (cb: (s: string) => void) => FakeChannel;
}

const fake = vi.hoisted(() => ({
  channels: [] as FakeChannel[],
  removed: [] as FakeChannel[],
}));

vi.mock("@/lib/auth/supabase-browser", () => ({
  getBrowserSupabase: () => ({
    channel: (name: string) => {
      const ch: FakeChannel = {
        name,
        onChange: null,
        status: null,
        on: (_event, _filter, handler) => {
          ch.onChange = handler as () => void;
          return ch;
        },
        subscribe: (cb) => {
          ch.status = cb;
          return ch;
        },
      };
      fake.channels.push(ch);
      return ch;
    },
    removeChannel: async (ch: FakeChannel) => {
      fake.removed.push(ch);
      return "ok";
    },
  }),
}));

import { createSupabaseRealtimeProvider, SAFETY_POLL_MS } from "./supabase";

beforeEach(() => {
  vi.useFakeTimers();
  fake.channels.length = 0;
  fake.removed.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

/** Let the fetcher's promise chain settle after timers fire. */
async function flush(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
}

describe("customer tracking (track:) is polled, never a Realtime channel (P1-2)", () => {
  it("keeps polling the track endpoint even with a browser client", async () => {
    const provider = createSupabaseRealtimeProvider();
    const fetcher = vi.fn(async () => ({ status: "paid" }));
    const statuses: RealtimeStatus[] = [];
    const stop = provider.subscribe("track:order-1", fetcher, () => undefined, {
      intervalMs: 4000,
      onStatus: (s) => statuses.push(s),
    });
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await flush(4000);
    await flush(4000);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fake.channels).toHaveLength(0);
    expect(statuses).toEqual(["polling"]);
    stop();
  });
});

describe("KDS channel health (P1-3)", () => {
  function subscribeKds(fetcher: () => Promise<unknown>) {
    const provider = createSupabaseRealtimeProvider();
    const statuses: RealtimeStatus[] = [];
    const sources: string[] = [];
    const stop = provider.subscribe(
      "kds:t1:loc1",
      fetcher,
      (snap) => sources.push(snap.source),
      { intervalMs: 4000, onStatus: (s) => statuses.push(s) },
    );
    return { stop, statuses, sources };
  }

  it("polls until SUBSCRIBED, is live only while subscribed, and keeps a safety poll", async () => {
    const fetcher = vi.fn(async () => ({ tickets: [] }));
    const { stop, statuses, sources } = subscribeKds(fetcher);
    await flush();
    expect(statuses).toEqual(["connecting"]);
    expect(fake.channels).toHaveLength(1);
    // Not subscribed yet: the normal poll keeps the board fresh.
    await flush(4000);
    expect(fetcher).toHaveBeenCalledTimes(2);

    fake.channels[0]!.status!("SUBSCRIBED");
    await flush();
    expect(statuses.at(-1)).toBe("live");
    expect(fetcher).toHaveBeenCalledTimes(3); // reconcile on subscribe
    expect(sources.at(-1)).toBe("realtime");

    // Live: no 4 s poll, but the safety poll still runs.
    await flush(4000);
    expect(fetcher).toHaveBeenCalledTimes(3);
    await flush(SAFETY_POLL_MS - 4000);
    expect(fetcher).toHaveBeenCalledTimes(4);

    // A row change re-fetches (debounced).
    fake.channels[0]!.onChange!();
    await flush(200);
    expect(fetcher).toHaveBeenCalledTimes(5);
    stop();
  });

  it("CHANNEL_ERROR / TIMED_OUT drop to the normal poll and report reconnecting", async () => {
    for (const state of ["CHANNEL_ERROR", "TIMED_OUT"]) {
      fake.channels.length = 0;
      const fetcher = vi.fn(async () => ({}));
      const { stop, statuses, sources } = subscribeKds(fetcher);
      await flush();
      fake.channels[0]!.status!("SUBSCRIBED");
      await flush();
      const before = fetcher.mock.calls.length;
      fake.channels[0]!.status!(state);
      await flush();
      expect(statuses.at(-1)).toBe("reconnecting");
      expect(sources.at(-1)).toBe("poll");
      await flush(4000);
      await flush(4000);
      expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(before + 2);
      // Recovers to live when it subscribes again.
      fake.channels[0]!.status!("SUBSCRIBED");
      await flush();
      expect(statuses.at(-1)).toBe("live");
      stop();
    }
  });

  it("re-creates a CLOSED channel with back-off", async () => {
    const fetcher = vi.fn(async () => ({}));
    const { stop, statuses } = subscribeKds(fetcher);
    await flush();
    fake.channels[0]!.status!("SUBSCRIBED");
    await flush();
    fake.channels[0]!.status!("CLOSED");
    await flush();
    expect(statuses.at(-1)).toBe("reconnecting");
    expect(fake.channels).toHaveLength(1);
    await flush(2000);
    expect(fake.channels).toHaveLength(2);
    expect(fake.removed).toContain(fake.channels[0]);
    // A late event from the old channel is ignored.
    fake.channels[0]!.status!("SUBSCRIBED");
    await flush();
    expect(statuses.at(-1)).toBe("reconnecting");
    fake.channels[1]!.status!("SUBSCRIBED");
    await flush();
    expect(statuses.at(-1)).toBe("live");
    stop();
    expect(fake.removed).toContain(fake.channels[1]);
  });

  it("reports offline after repeated failed fetches, and recovers", async () => {
    let fail = true;
    const fetcher = vi.fn(async () => {
      if (fail) throw new Error("network");
      return {};
    });
    const { stop, statuses } = subscribeKds(fetcher);
    await flush();
    await flush(4000);
    expect(statuses.at(-1)).toBe("offline");
    fail = false;
    await flush(4000);
    expect(statuses.at(-1)).toBe("connecting");
    stop();
  });

  it("stops everything on unsubscribe", async () => {
    const fetcher = vi.fn(async () => ({}));
    const { stop } = subscribeKds(fetcher);
    await flush();
    stop();
    const calls = fetcher.mock.calls.length;
    await flush(60_000);
    expect(fetcher.mock.calls.length).toBe(calls);
    expect(() => stop()).not.toThrow();
  });

  it("gives every channel a unique name (remount, re-created channel)", async () => {
    const fetcher = vi.fn(async () => ({}));
    const a = subscribeKds(fetcher);
    a.stop();
    const b = subscribeKds(fetcher);
    await flush();
    fake.channels[1]!.status!("CLOSED");
    await flush(2000);
    b.stop();
    const names = fake.channels.map((c) => c.name);
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
    for (const n of names)
      expect(n.startsWith("realtime:kds:t1:loc1:")).toBe(true);
  });
});
