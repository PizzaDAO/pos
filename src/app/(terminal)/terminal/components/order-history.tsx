/**
 * "Orders" search (pos.md P1-6), shared by the till's open-orders dialog and the
 * back office: one business day of a location's orders across every channel
 * (in store, online pickup, online delivery, marketplace), newest first, found
 * by order number, customer name or phone, with a date picker (default today at
 * the store). Each row opens the order (its payment screen at the till, the
 * refund screen in the back office). Read-only over GET /api/orders/history,
 * paged with its keyset cursor ("Load more"); no money logic here.
 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { OrderChannel } from "@/lib/db";
import type { OrderHistoryRow } from "@/lib/payments/open-orders";
import { Button } from "@/components/ui/button";
import { formatMoney } from "@/lib/pricing";

export const CHANNEL_LABELS: Record<OrderChannel, string> = {
  in_store: "In store",
  online_pickup: "Online pickup",
  online_delivery: "Online delivery",
  marketplace: "Marketplace",
};

export const MONEY_LABELS: Record<OrderHistoryRow["money"], string> = {
  paid: "Paid",
  partially_refunded: "Part refunded",
  refunded: "Refunded",
  voided: "Voided",
  unpaid: "Unpaid",
};

export type ChannelFilter = "all" | "in_store" | "online" | "marketplace";

interface HistoryResponse {
  orders: OrderHistoryRow[];
  nextCursor: string | null;
  date: string;
}

/** Query params for one page (exported for tests). */
export function historyUrl(input: {
  tenantId: string;
  locationId: string;
  date?: string;
  q?: string;
  channel?: ChannelFilter;
  cursor?: string | null;
}): string {
  const p = new URLSearchParams({
    tenantId: input.tenantId,
    locationId: input.locationId,
  });
  if (input.date) p.set("date", input.date);
  if (input.q?.trim()) p.set("q", input.q.trim());
  if (input.channel && input.channel !== "all") p.set("channel", input.channel);
  if (input.cursor) p.set("cursor", input.cursor);
  return `/api/orders/history?${p.toString()}`;
}

/** The search state + pages for one location. */
export function useOrderHistory(
  tenantId: string | undefined,
  locationId: string | undefined,
) {
  const [date, setDate] = useState(""); // "" = today at the store
  const [q, setQ] = useState("");
  const [channel, setChannel] = useState<ChannelFilter>("all");
  const [rows, setRows] = useState<OrderHistoryRow[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [shownDate, setShownDate] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback(
    async (cursor: string | null) => {
      if (!tenantId || !locationId) return;
      const mine = ++seq.current;
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(
          historyUrl({ tenantId, locationId, date, q, channel, cursor }),
          {
            cache: "no-store",
          },
        );
        if (mine !== seq.current) return;
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          setError(body.error ?? "Could not load orders.");
          if (!cursor) setRows([]);
          return;
        }
        const data = (await res.json()) as HistoryResponse;
        if (mine !== seq.current) return;
        setShownDate(data.date);
        setNextCursor(data.nextCursor);
        setRows((prev) => {
          if (!cursor || !prev) return data.orders;
          const seen = new Set(prev.map((r) => r.id));
          return [...prev, ...data.orders.filter((r) => !seen.has(r.id))];
        });
      } catch {
        if (mine === seq.current) setError("Could not reach the server.");
      } finally {
        if (mine === seq.current) setLoading(false);
      }
    },
    [tenantId, locationId, date, q, channel],
  );

  // New search / date / channel: first page, debounced while typing.
  useEffect(() => {
    const t = setTimeout(() => void load(null), q ? 300 : 0);
    return () => clearTimeout(t);
  }, [load, q]);

  return {
    date,
    setDate,
    q,
    setQ,
    channel,
    setChannel,
    rows,
    shownDate,
    loading,
    error,
    hasMore: !!nextCursor,
    loadMore: () => void load(nextCursor),
    refresh: () => void load(null),
  };
}

export type OrderHistoryState = ReturnType<typeof useOrderHistory>;

function rowDetail(order: OrderHistoryRow, currency: string): string {
  const cur = order.currency || currency;
  const parts = [
    CHANNEL_LABELS[order.channel] ?? order.channel,
    MONEY_LABELS[order.money],
    formatMoney(order.totalCents, cur),
  ];
  if (order.money === "unpaid")
    parts.push(`due ${formatMoney(order.balanceCents, cur)}`);
  if (order.refundedCents > 0)
    parts.push(`refunded ${formatMoney(order.refundedCents, cur)}`);
  return parts.join(" · ");
}

/** The result list (presentational; exported for tests). */
export function OrderHistoryList({
  rows,
  currency,
  query,
  onOpen,
  hasMore = false,
  loading = false,
  onLoadMore,
}: {
  rows: OrderHistoryRow[] | null;
  currency: string;
  /** The search typed, for the empty state. */
  query?: string;
  onOpen: (row: OrderHistoryRow) => void;
  hasMore?: boolean;
  loading?: boolean;
  onLoadMore?: () => void;
}) {
  if (rows === null)
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  if (rows.length === 0) {
    return (
      <p
        className="text-sm text-muted-foreground"
        data-testid="order-history-empty"
      >
        {query?.trim()
          ? `No orders match “${query.trim()}” on this day.`
          : "No orders on this day."}
      </p>
    );
  }
  return (
    <div className="space-y-2">
      <ul className="space-y-2" data-testid="order-history-list">
        {rows.map((order) => (
          <li
            key={order.id}
            className="flex items-center justify-between gap-3 rounded-lg border p-3"
            data-testid="order-history-row"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-semibold">{order.order_number}</span>
                {order.customerName && (
                  <span className="truncate text-sm">{order.customerName}</span>
                )}
                {order.phoneLast4 && (
                  <span className="text-xs text-muted-foreground">
                    …{order.phoneLast4}
                  </span>
                )}
              </div>
              <div className="text-xs text-muted-foreground">
                {new Date(order.created_at).toLocaleTimeString([], {
                  hour: "numeric",
                  minute: "2-digit",
                })}{" "}
                · {rowDetail(order, currency)}
              </div>
              {order.unfinishedRefunds > 0 && (
                <div className="text-xs font-semibold text-destructive">
                  Unfinished refund: open to resume or cancel
                </div>
              )}
            </div>
            <Button
              variant={order.refundable ? "outline" : "ghost"}
              className="h-11 shrink-0 px-4"
              onClick={() => onOpen(order)}
              aria-label={`Open order ${order.order_number}`}
            >
              Open
            </Button>
          </li>
        ))}
      </ul>
      {hasMore && (
        <Button
          variant="outline"
          className="h-11 w-full"
          disabled={loading}
          onClick={onLoadMore}
        >
          {loading ? "Loading…" : "Load more"}
        </Button>
      )}
    </div>
  );
}

/** Search controls + list. */
export function OrderHistoryPanel({
  history,
  currency,
  onOpen,
}: {
  history: OrderHistoryState;
  currency: string;
  onOpen: (row: OrderHistoryRow) => void;
}) {
  const h = history;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_auto]">
        <input
          type="search"
          inputMode="search"
          className="h-11 rounded-md border bg-background px-3 text-sm"
          placeholder="Order #, name or phone"
          aria-label="Search orders by number, name or phone"
          value={h.q}
          maxLength={64}
          onChange={(e) => h.setQ(e.target.value)}
        />
        <input
          type="date"
          className="h-11 rounded-md border bg-background px-3 text-sm"
          aria-label="Day"
          value={h.date || h.shownDate || ""}
          onChange={(e) => h.setDate(e.target.value)}
        />
      </div>
      <div className="flex flex-wrap gap-1" role="group" aria-label="Channel">
        {(
          [
            ["all", "All"],
            ["in_store", "In store"],
            ["online", "Online"],
            ["marketplace", "Marketplace"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={h.channel === value}
            onClick={() => h.setChannel(value)}
            className={`h-9 rounded-md border px-3 text-xs font-semibold ${h.channel === value ? "border-primary bg-primary/10" : ""}`}
          >
            {label}
          </button>
        ))}
      </div>
      {h.error && (
        <p role="alert" className="text-sm text-destructive">
          {h.error}
        </p>
      )}
      <OrderHistoryList
        rows={h.rows}
        currency={currency}
        query={h.q}
        onOpen={onOpen}
        hasMore={h.hasMore}
        loading={h.loading}
        onLoadMore={h.loadMore}
      />
    </div>
  );
}
