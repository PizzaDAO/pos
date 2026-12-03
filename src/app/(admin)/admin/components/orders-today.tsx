/**
 * Orders (/admin -> Orders), pos.md P1-6: the day's orders of every channel
 * (in store, online pickup, online delivery, marketplace), searchable by order
 * number, customer name or phone, with a date picker (default today at the
 * store). Opening one shows its tenders and refund history and lets an owner or
 * manager refund it — the whole order or part of it, by item or amount, to a
 * chosen tender — through the SAME refund service and dialog as the till
 * (`/api/orders/[id]/refund` with `via: "admin"`: the actor is the owner/manager
 * who unlocked the back office with their PIN). Card (in store or online)
 * refunds go back through Stripe, gift card tenders get their balance back, and
 * crypto refunds are recorded for staff to send by hand, exactly as at the till.
 * Refund is hidden on an order that still owes money.
 */
"use client";

import { useState } from "react";
import { ListOrdered, RotateCcw, X } from "lucide-react";
import type {
  AdjustmentKind,
  AdjustmentRecord,
  Order,
  Payment,
} from "@/lib/db";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { formatMoney } from "@/lib/pricing";
import { reasonLabel } from "@/lib/adjustments/reasons";
import { refundAvailability } from "@/lib/payments/refund-state";
import { tenderRailLabel } from "@/lib/payments/registry";
import { useCheckout } from "@/lib/store/use-checkout";
import {
  CHANNEL_LABELS,
  OrderHistoryPanel,
  useOrderHistory,
} from "@/app/(terminal)/terminal/components/order-history";
import { AdjustOrderDialog } from "@/app/(terminal)/terminal/components/adjust-order-dialog";

const KIND_LABELS: Record<AdjustmentKind, string> = {
  refund: "Refund",
  void_line: "Void item",
  void_order: "Void order",
  comp: "Comp",
  discount: "Discount",
};

export function OrdersToday({
  tenantId,
  locationId,
  currency = "USD",
}: {
  tenantId: string;
  locationId: string;
  currency?: string;
}) {
  const history = useOrderHistory(tenantId, locationId);
  const [openId, setOpenId] = useState<string | null>(null);
  return (
    <section className="space-y-4">
      <div className="flex items-center gap-2">
        <ListOrdered className="h-5 w-5" />
        <h2 className="text-lg font-semibold">Orders</h2>
      </div>
      <p className="text-sm text-muted-foreground">
        Every order of the day, in store and online. Search by order number,
        customer name or phone, then open an order to refund it.
      </p>
      <OrderHistoryPanel
        history={history}
        currency={currency}
        onOpen={(row) => setOpenId(row.id)}
      />
      {openId && (
        <AdminOrderDialog
          orderId={openId}
          tenantId={tenantId}
          locationId={locationId}
          currency={currency}
          onClose={() => {
            setOpenId(null);
            history.refresh();
          }}
        />
      )}
    </section>
  );
}

/** Tender lines (presentational; exported for tests). */
export function TenderList({
  payments,
  currency,
}: {
  payments: Payment[];
  currency: string;
}) {
  const live = payments.filter(
    (p) => p.status !== "failed" && p.status !== "canceled",
  );
  if (live.length === 0)
    return <p className="text-sm text-muted-foreground">No payments.</p>;
  return (
    <ul className="space-y-1 text-sm" aria-label="Payments">
      {live.map((p) => (
        <li key={p.id} className="flex justify-between gap-2">
          <span>
            {tenderRailLabel(p.rail)} · {p.status}
          </span>
          <span className="tabular-nums">
            {formatMoney(p.amount_cents + p.tip_cents, currency)}
            {p.refunded_cents > 0 && (
              <span className="ml-1 text-muted-foreground">
                (refunded {formatMoney(p.refunded_cents, currency)})
              </span>
            )}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The order's refund area: Refund button state + hint (exported for tests). */
export function RefundControls({
  order,
  payments,
  balanceCents,
  currency,
  busy,
  onRefund,
}: {
  order: Order | null;
  payments: Payment[];
  balanceCents: number;
  currency: string;
  busy: boolean;
  onRefund: () => void;
}) {
  const state = refundAvailability({ order, payments, balanceCents });
  if (!order) return null;
  if (state === "hidden") {
    return (
      <p className="text-sm text-muted-foreground" data-testid="refund-unpaid">
        {formatMoney(balanceCents, currency)} is still owed on this order, so it
        can&apos;t be refunded. Void it at the till to give back a part payment.
      </p>
    );
  }
  return (
    <Button
      variant="outline"
      className={
        state === "enabled"
          ? "h-11 border-destructive text-destructive"
          : "h-11"
      }
      disabled={busy || state !== "enabled"}
      onClick={onRefund}
      data-testid="admin-refund"
    >
      <RotateCcw className="mr-1 h-4 w-4" />
      {state === "enabled" ? "Refund" : "Nothing left to refund"}
    </Button>
  );
}

function AdminOrderDialog({
  orderId,
  tenantId,
  locationId,
  currency: fallbackCurrency,
  onClose,
}: {
  orderId: string;
  tenantId: string;
  locationId: string;
  currency: string;
  onClose: () => void;
}) {
  const checkout = useCheckout(orderId, tenantId, locationId, fallbackCurrency);
  const order = checkout.order;
  const currency = order?.currency ?? fallbackCurrency;
  const [refunding, setRefunding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Every request from here acts as the back office's unlocked owner/manager.
  const adjust: typeof checkout.adjust = (action, body) =>
    checkout.adjust(action, { ...body, via: "admin" });

  async function unfinished(a: AdjustmentRecord, action: "resume" | "cancel") {
    setError(null);
    const res = await adjust("refund", {
      requestId: a.id,
      reasonCode: a.reason_code,
      reasonText: a.reason_text ?? undefined,
      ...(action === "cancel" ? { cancel: true } : {}),
    });
    if (!res.ok) setError(res.error ?? "That didn't go through.");
  }

  const contact = order?.fulfillment?.contact;
  return (
    <Dialog onClose={onClose} labelledBy="admin-order-title">
      <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg border bg-background p-6 shadow-xl">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h3 id="admin-order-title" className="text-lg font-semibold">
              Order {order?.order_number ?? "…"}
            </h3>
            {order && (
              <p className="text-sm text-muted-foreground">
                {CHANNEL_LABELS[order.channel] ?? order.channel} ·{" "}
                {order.status} ·{" "}
                {formatMoney(order.totals.total_cents, currency)}
                {contact?.name ? ` · ${contact.name}` : ""}
                {contact?.phone ? ` · ${contact.phone}` : ""}
              </p>
            )}
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="h-11 w-11"
            aria-label="Close order"
            onClick={onClose}
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </Button>
        </div>
        {checkout.error && !order ? (
          <p role="alert" className="text-sm text-destructive">
            Could not load the order.
          </p>
        ) : !order ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : (
          <div className="space-y-4">
            {order.items.length > 0 && (
              <ul className="space-y-1 text-sm" aria-label="Items">
                {order.items.map((i) => (
                  <li key={i.id} className="flex justify-between gap-2">
                    <span className={i.voided ? "line-through" : undefined}>
                      {i.quantity}× {i.item_name}
                      {i.size_name ? ` (${i.size_name})` : ""}
                    </span>
                    <span className="tabular-nums">
                      {formatMoney(i.line_total_cents, currency)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <TenderList payments={checkout.payments} currency={currency} />
            <RefundControls
              order={order}
              payments={checkout.payments}
              balanceCents={checkout.balanceCents}
              currency={currency}
              busy={checkout.loading}
              onRefund={() => setRefunding(true)}
            />
            {checkout.notice && (
              <p className="rounded-md border border-amber-500/60 bg-amber-500/10 p-2 text-sm">
                {checkout.notice}
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            {checkout.adjustments.length > 0 && (
              <ul
                className="space-y-1 text-xs text-muted-foreground"
                aria-label="Adjustment history"
              >
                {checkout.adjustments.map((a) => (
                  <li key={a.id} className="flex justify-between gap-2">
                    <span>
                      {KIND_LABELS[a.kind]} ·{" "}
                      {reasonLabel(a.kind, a.reason_code)}
                      {a.status !== "completed" && (
                        <span className="ml-1 font-semibold text-destructive">
                          {a.status}
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-2 tabular-nums">
                      {formatMoney(a.amount_cents + a.tip_cents, currency)}
                      {a.kind === "refund" && a.status !== "completed" && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-8 px-2"
                            disabled={checkout.loading}
                            onClick={() => void unfinished(a, "resume")}
                          >
                            Resume
                          </Button>
                          {a.status !== "failed" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-8 px-2"
                              disabled={checkout.loading}
                              onClick={() => void unfinished(a, "cancel")}
                            >
                              Cancel
                            </Button>
                          )}
                        </>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
      {refunding && order && (
        <AdjustOrderDialog
          mode="refund"
          order={order}
          payments={checkout.payments}
          records={checkout.adjustments}
          policy={checkout.policy}
          currency={currency}
          busy={checkout.loading}
          onSubmit={adjust}
          onClose={() => setRefunding(false)}
        />
      )}
    </Dialog>
  );
}
