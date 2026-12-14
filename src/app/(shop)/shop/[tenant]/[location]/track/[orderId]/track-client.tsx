/**
 * Order-tracking client (Phase 4). Renders a live status timeline that advances
 * through the order lifecycle (placed/paid → in_kitchen → ready →
 * out_for_delivery → completed) via the realtime polling seam, plus delivery
 * driver/ETA when applicable.
 *
 * Online-checkout states: `awaiting_payment` shows "Waiting for payment" (with
 * Resume + Cancel, and the server re-checks the open tender while it is shown);
 * `abandoned` shows "Checkout expired". Neither is on the kitchen timeline.
 */
"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Circle, Loader2, Truck } from "lucide-react";
import type { OrderStatus } from "@/lib/db";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { formatMoney } from "@/lib/pricing";
import { useOrderTracking } from "@/lib/store/use-order-tracking";
import { formatStoreDateTime } from "@/lib/shop/scheduling";
import { storefrontPath, type StorefrontRef } from "@/lib/shop/storefront";
import { startPolling } from "@/lib/realtime/visibility";

/** Pickup vs delivery timelines (delivery adds out_for_delivery). */
function steps(isDelivery: boolean): { status: OrderStatus; label: string }[] {
  const base: { status: OrderStatus; label: string }[] = [
    { status: "placed", label: "Order received" },
    { status: "in_kitchen", label: "In the kitchen" },
    { status: "ready", label: isDelivery ? "Ready to dispatch" : "Ready for pickup" },
  ];
  if (isDelivery) {
    base.push({ status: "out_for_delivery", label: "Out for delivery" });
  }
  base.push({ status: "completed", label: "Completed" });
  return base;
}

/** Customer-facing delivery status copy (never the raw enum). */
const DELIVERY_STATUS_COPY: Record<string, string> = {
  pending_assignment: "Finding a driver",
  assigned: "Driver assigned",
  picked_up: "On the way",
  en_route: "On the way",
  out_for_delivery: "On the way",
  delivered: "Delivered",
  cancelled: "Cancelled",
  failed: "Delivery problem",
};
function deliveryStatusLabel(status: string): string {
  return (
    DELIVERY_STATUS_COPY[status] ??
    status.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())
  );
}

/** Index of the current status within the timeline (paid counts as placed). */
function currentIndex(
  status: OrderStatus,
  list: { status: OrderStatus }[],
): number {
  const normalized: OrderStatus =
    status === "paid" || status === "recall" ? "placed" : status;
  const idx = list.findIndex((s) => s.status === normalized);
  return idx === -1 ? 0 : idx;
}

export function TrackClient({
  store,
  orderId,
  storeName = "the menu",
  storeTimeZone,
}: {
  store: StorefrontRef;
  orderId: string;
  /** Resolved on the server (no client fetch of the whole storefront). */
  storeName?: string;
  /** The location's IANA zone: promised times show in store time. */
  storeTimeZone?: string | null;
}) {
  const { data, loading } = useOrderTracking(orderId);
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const awaiting = data?.order.status === "awaiting_payment";

  // While the order waits for payment, have the server re-check its open tenders
  // (a crypto payment confirming); the tracking poll then picks up `paid`.
  useEffect(() => {
    if (!awaiting) return;
    const sync = () =>
      void fetch(`/api/shop/orders/${orderId}/pay/sync`, {
        method: "POST",
      }).catch(() => undefined);
    // Paused while the tab is hidden.
    const poll = startPolling(sync, 4000);
    return () => poll.stop();
  }, [awaiting, orderId]);

  async function cancelCheckout() {
    setCancelling(true);
    setCancelError(null);
    try {
      const res = await fetch("/api/shop/orders/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setCancelError(body.error ?? "Could not cancel the order.");
      }
    } catch {
      setCancelError("Could not cancel the order.");
    } finally {
      setCancelling(false);
    }
  }

  if (loading && !data) {
    return (
      <div className="flex min-h-screen items-center justify-center text-muted-foreground">
        <Loader2 className="mr-2 h-5 w-5 animate-spin" /> Loading your order…
      </div>
    );
  }
  if (!data) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3">
        <p className="text-muted-foreground">We couldn’t find that order.</p>
        <Link href={storefrontPath(store)}>
          <Button variant="outline">Back to menu</Button>
        </Link>
      </div>
    );
  }

  const { order, delivery } = data;
  const isDelivery = order.channel === "online_delivery";
  const timeline = steps(isDelivery);
  const cur = currentIndex(order.status, timeline);
  const promised = order.fulfillment?.promised_at;

  if (order.status === "awaiting_payment" || order.status === "abandoned") {
    const expired = order.status === "abandoned";
    return (
      <main id="main-content" className="mx-auto min-h-screen max-w-md p-4">
        <header className="mb-6 text-center">
          <p className="text-xs font-medium uppercase tracking-wide text-primary">
            {isDelivery ? "Delivery" : "Pickup"}
          </p>
          <h1 className="text-2xl font-bold">Order {order.order_number}</h1>
        </header>
        <div
          className="space-y-4 rounded-xl border p-6 text-center"
          data-testid={expired ? "checkout-expired" : "awaiting-payment"}
        >
          {expired ? (
            <>
              <h2 className="text-lg font-semibold">Checkout expired</h2>
              {order.late_payment === null ? (
                <p className="text-sm text-muted-foreground">
                  This order was not paid in time, so it was never sent to the
                  kitchen. Nothing was charged.
                </p>
              ) : order.late_payment === "refund_owed_manual" ? (
                <p className="text-sm text-muted-foreground" data-testid="late-refund-processing">
                  This order was not paid in time, so it was never sent to the
                  kitchen. Your refund is being processed.
                </p>
              ) : order.late_payment === "refunded" ? (
                <p className="text-sm text-muted-foreground" data-testid="late-refunded">
                  This order was not paid in time, so it was never sent to the
                  kitchen. Your late payment has been refunded.
                </p>
              ) : (
                <p className="text-sm text-muted-foreground" data-testid="late-payment-notice">
                  We received your payment after this checkout expired. The
                  restaurant has been alerted and will either make your order or
                  refund you in full.
                </p>
              )}
              <Link href={storefrontPath(store)}>
                <Button className="w-full">Start a new order</Button>
              </Link>
            </>
          ) : (
            <>
              <Loader2 className="mx-auto h-8 w-8 animate-spin text-primary" />
              <h2 className="text-lg font-semibold">Waiting for payment</h2>
              <p className="text-sm text-muted-foreground">
                We will send your order to the kitchen as soon as your payment
                is confirmed.
              </p>
              <Link href={storefrontPath(store)}>
                <Button className="w-full">Resume checkout</Button>
              </Link>
              <Button
                variant="outline"
                className="w-full"
                disabled={cancelling}
                onClick={() => void cancelCheckout()}
              >
                Cancel order
              </Button>
              {cancelError && (
                <p role="alert" className="text-sm text-destructive">
                  {cancelError}
                </p>
              )}
            </>
          )}
          <div className="text-sm text-muted-foreground">
            Total {formatMoney(order.totals.total_cents, order.currency)}
          </div>
        </div>
      </main>
    );
  }

  return (
    <main id="main-content" className="mx-auto min-h-screen max-w-md p-4">
      <header className="mb-6 text-center">
        <p className="text-xs font-medium uppercase tracking-wide text-primary">
          {isDelivery ? "Delivery" : "Pickup"}
        </p>
        <h1 className="text-2xl font-bold">Order {order.order_number}</h1>
        {promised && (
          <p className="mt-1 text-sm text-muted-foreground">
            {/* Dated and in store time (audit P2-15): a scheduled order can
                be days out, and the customer may be in another zone. */}
            {isDelivery ? "Arriving" : "Ready"} around{" "}
            {formatStoreDateTime(promised, storeTimeZone)}
          </p>
        )}
      </header>

      {/* Status timeline */}
      <ol className="space-y-4">
        {timeline.map((s, idx) => {
          const done = idx < cur;
          const active = idx === cur;
          return (
            <li key={s.status} className="flex items-center gap-3">
              {done || active ? (
                active ? (
                  <Loader2 className="h-6 w-6 animate-spin text-primary" />
                ) : (
                  <CheckCircle2 className="h-6 w-6 text-emerald-600" />
                )
              ) : (
                <Circle className="h-6 w-6 text-muted-foreground/40" />
              )}
              <span
                className={cn(
                  "text-sm",
                  active && "font-semibold",
                  !done && !active && "text-muted-foreground",
                )}
              >
                {s.label}
              </span>
            </li>
          );
        })}
      </ol>

      {/* Delivery detail */}
      {isDelivery && delivery && (
        <div className="mt-6 rounded-xl border p-4">
          <div className="flex items-center gap-2 font-medium">
            <Truck className="h-4 w-4" /> Delivery
          </div>
          {order.fulfillment?.address && (
            <p className="mt-2 text-sm text-muted-foreground">
              {[
                order.fulfillment.address.line1,
                order.fulfillment.address.line2,
                order.fulfillment.address.city,
              ]
                .filter(Boolean)
                .join(", ")}
            </p>
          )}
          <dl className="mt-2 space-y-1 text-sm">
            <Row label="Status" value={deliveryStatusLabel(delivery.status)} />
            {delivery.eta_minutes != null && (
              <Row label="ETA" value={`~${delivery.eta_minutes} min`} />
            )}
            {delivery.driver_name && (
              <Row label="Driver" value={delivery.driver_name} />
            )}
            {delivery.fee_cents > 0 && (
              <Row
                label="Delivery fee"
                value={formatMoney(delivery.fee_cents, delivery.currency)}
              />
            )}
          </dl>
        </div>
      )}

      {/* Total */}
      <div className="mt-6 rounded-xl border p-4 text-sm">
        <dl>
          <Row
            label="Order total"
            value={formatMoney(order.totals.total_cents, order.currency)}
          />
        </dl>
      </div>

      <div className="mt-6 text-center">
        <Link
          href={storefrontPath(store)}
          className="inline-flex min-h-11 items-center text-sm underline"
        >
          ← Back to {storeName}
        </Link>
      </div>
    </main>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium">{value}</dd>
    </div>
  );
}
