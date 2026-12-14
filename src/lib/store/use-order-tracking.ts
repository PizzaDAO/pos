/**
 * Customer order-tracking hook (Phase 4).
 *
 * Subscribes to an order's status + delivery state through the REALTIME seam
 * (`getRealtimeProvider()`). `track:` topics are always POLLED against
 * `/api/shop/track` (with back-off), whichever provider is active: a guest has
 * no JWT, so Supabase Realtime (RLS on `orders`) would never deliver an update,
 * and delivery progress lives in `deliveries` anyway (audit 2026-11-18 pos P1-2).
 */
"use client";

import { useEffect, useState } from "react";
import { getRealtimeProvider } from "@/lib/realtime";
import type { PublicDelivery } from "@/lib/delivery/public";
import type { OrderFulfillment, OrderStatus, OrderTotals } from "@/lib/db";

export interface TrackedOrder {
  id: string;
  order_number: string;
  status: OrderStatus;
  channel: string;
  currency: string;
  totals: OrderTotals;
  fulfillment: OrderFulfillment | null;
  /** Payment settled after the checkout expired (null when none). */
  late_payment:
    | "unresolved"
    | "accepted"
    | "refunded"
    | "refund_owed_manual"
    | null;
  created_at: string;
  updated_at: string;
}

export interface TrackResponse {
  order: TrackedOrder;
  /** Customer-safe projection; never the raw delivery record. */
  delivery: PublicDelivery | null;
  serverTime: string;
}

async function fetchTrack(orderId: string): Promise<TrackResponse> {
  const res = await fetch(
    `/api/shop/track?orderId=${encodeURIComponent(orderId)}`,
    { cache: "no-store" },
  );
  if (!res.ok) throw new Error(`Failed to load order (HTTP ${res.status})`);
  return (await res.json()) as TrackResponse;
}

/**
 * Customer tracking back-off, as multiples of the base interval: with the
 * default 4 s that is 4, 4, 8, 8, then every 15 s while nothing changes (any
 * change goes back to the base); paused while the tab is hidden.
 */
export function trackingBackoff(intervalMs: number): number[] {
  return [1, 1, 2, 2, 3.75].map((k) => Math.round(intervalMs * k));
}

/** Poll interval once the order (and its delivery) can no longer change much. */
export const TRACKING_FINISHED_INTERVAL_MS = 60_000;

const FINISHED_ORDER_STATUSES: readonly string[] = [
  "completed",
  "voided",
  "abandoned",
  "refunded",
];
const FINISHED_DELIVERY_STATUSES: readonly string[] = [
  "delivered",
  "canceled",
  "failed",
];

/**
 * True once tracking has nothing left to show: the order is terminal and its
 * delivery (if any) is too. The tracker then drops to a 60 s poll instead of
 * hitting /api/shop/track (and the delivery provider) every 15 s forever.
 */
export function isTrackingFinished(d: TrackResponse | null): boolean {
  if (!d) return false;
  if (!FINISHED_ORDER_STATUSES.includes(d.order.status)) return false;
  return !d.delivery || FINISHED_DELIVERY_STATUSES.includes(d.delivery.status);
}

export function useOrderTracking(orderId: string, intervalMs = 4000) {
  const [data, setData] = useState<TrackResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const finished = isTrackingFinished(data);

  useEffect(() => {
    const provider = getRealtimeProvider();
    const unsubscribe = provider.subscribe<TrackResponse>(
      `track:${orderId}`,
      () => fetchTrack(orderId),
      (snapshot) => {
        setData(snapshot.data);
        setLastUpdated(snapshot.at);
        setLoading(false);
      },
      finished
        ? { intervalMs: TRACKING_FINISHED_INTERVAL_MS }
        : {
            intervalMs,
            backoffMs: trackingBackoff(intervalMs),
            // serverTime changes on every response; the order + delivery do not.
            changeKey: (d) => JSON.stringify([d.order, d.delivery]),
          },
    );
    return unsubscribe;
  }, [orderId, intervalMs, finished]);

  return { data, loading, lastUpdated };
}
