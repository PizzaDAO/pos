/**
 * UI states of the refund entry points (pos.md P1-6, P2-15): when Refund shows,
 * is usable or is hidden (money still owed), and the Orders list's rows, empty
 * states and paging. Rendered to static HTML (no DOM needed).
 */
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Order, Payment } from "@/lib/db";
import { refundAvailability } from "./refund-state";
import type { OrderHistoryRow } from "./open-orders";
import {
  OrderHistoryList,
  historyUrl,
} from "@/app/(terminal)/terminal/components/order-history";
import { RefundControls } from "@/app/(admin)/admin/components/orders-today";

const order = (status: Order["status"] = "paid") =>
  ({ id: "o1", status, currency: "USD", order_number: "1042" }) as Order;

function pay(over: Partial<Payment> = {}): Payment {
  return {
    id: "p1",
    order_id: "o1",
    rail: "stripe_online",
    status: "captured",
    amount_cents: 2000,
    tip_cents: 0,
    refunded_cents: 0,
    currency: "USD",
    ...over,
  } as Payment;
}

describe("refundAvailability", () => {
  it("hidden while money is owed (even with a part payment), or with no order", () => {
    expect(
      refundAvailability({
        order: order("placed"),
        payments: [],
        balanceCents: 2000,
      }),
    ).toBe("hidden");
    expect(
      refundAvailability({
        order: order("placed"),
        payments: [pay({ amount_cents: 500 })],
        balanceCents: 1500,
      }),
    ).toBe("hidden");
    expect(
      refundAvailability({ order: null, payments: [], balanceCents: 0 }),
    ).toBe("hidden");
  });

  it("enabled once paid in full with money held on a refundable tender", () => {
    expect(
      refundAvailability({
        order: order(),
        payments: [pay()],
        balanceCents: 0,
      }),
    ).toBe("enabled");
    expect(
      refundAvailability({
        order: order(),
        payments: [pay({ refunded_cents: 500 })],
        balanceCents: 0,
      }),
    ).toBe("enabled");
  });

  it("disabled when nothing is left: refunded, voided, external tender only, or $0", () => {
    expect(
      refundAvailability({
        order: order("refunded"),
        payments: [pay({ status: "refunded", refunded_cents: 2000 })],
        balanceCents: 0,
      }),
    ).toBe("disabled");
    expect(
      refundAvailability({
        order: order("voided"),
        payments: [],
        balanceCents: 0,
      }),
    ).toBe("disabled");
    expect(
      refundAvailability({
        order: order(),
        payments: [pay({ rail: "external" as Payment["rail"] })],
        balanceCents: 0,
      }),
    ).toBe("disabled");
    expect(
      refundAvailability({ order: order(), payments: [], balanceCents: 0 }),
    ).toBe("disabled");
  });
});

describe("RefundControls (back office order)", () => {
  const render = (
    o: Order | null,
    payments: Payment[],
    balanceCents: number,
    busy = false,
  ) =>
    renderToStaticMarkup(
      createElement(RefundControls, {
        order: o,
        payments,
        balanceCents,
        currency: "USD",
        busy,
        onRefund: () => {},
      }),
    );

  it("unpaid: no Refund button, says what is owed", () => {
    const html = render(order("placed"), [pay({ amount_cents: 500 })], 1500);
    expect(html).not.toContain("admin-refund");
    expect(html).toContain("refund-unpaid");
    expect(html).toContain("$15.00");
  });

  it("paid: an active Refund", () => {
    const html = render(order(), [pay()], 0);
    expect(html).toContain('data-testid="admin-refund"');
    expect(html).toContain(">Refund<");
    expect(html).not.toMatch(
      /admin-refund"[^>]*disabled|disabled=""[^>]*admin-refund/,
    );
  });

  it("busy or fully refunded: disabled", () => {
    expect(render(order(), [pay()], 0, true)).toMatch(/disabled=""/);
    const done = render(
      order("refunded"),
      [pay({ status: "refunded", refunded_cents: 2000 })],
      0,
    );
    expect(done).toMatch(/disabled=""/);
    expect(done).toContain("Nothing left to refund");
  });
});

describe("OrderHistoryList", () => {
  const row = (over: Partial<OrderHistoryRow> = {}): OrderHistoryRow => ({
    id: "o1",
    order_number: "1042",
    status: "paid",
    currency: "USD",
    totalCents: 2000,
    balanceCents: 0,
    refundedCents: 0,
    money: "paid",
    discountCents: 0,
    unfinishedRefunds: 0,
    created_at: "2026-12-03T17:00:00.000Z",
    channel: "online_delivery",
    fulfillmentType: "delivery",
    customerName: "Ada Lovelace",
    phoneLast4: "4242",
    refundable: true,
    ...over,
  });
  const render = (props: Partial<Parameters<typeof OrderHistoryList>[0]>) =>
    renderToStaticMarkup(
      createElement(OrderHistoryList, {
        rows: [],
        currency: "USD",
        onOpen: () => {},
        ...props,
      }),
    );

  it("loading, empty, and empty for a search", () => {
    expect(render({ rows: null })).toContain("Loading");
    expect(render({ rows: [] })).toContain("No orders on this day.");
    expect(render({ rows: [], query: "ada" })).toContain("No orders match");
  });

  it("rows show number, channel, customer, last 4 of the phone, money state and an Open button", () => {
    const html = render({
      rows: [
        row(),
        row({
          id: "o2",
          order_number: "1043",
          channel: "in_store",
          money: "unpaid",
          balanceCents: 500,
          customerName: null,
          phoneLast4: null,
          refundable: false,
        }),
        row({
          id: "o3",
          order_number: "1044",
          money: "partially_refunded",
          refundedCents: 700,
          unfinishedRefunds: 1,
        }),
      ],
    });
    expect(html).toContain("1042");
    expect(html).toContain("Online delivery");
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("…4242");
    expect(html).toContain("In store · Unpaid · $20.00 · due $5.00");
    expect(html).toContain("Part refunded");
    expect(html).toContain("refunded $7.00");
    expect(html).toContain("Unfinished refund");
    expect(html.match(/aria-label="Open order /g)).toHaveLength(3);
  });

  it("Load more only when there is another page", () => {
    expect(render({ rows: [row()], hasMore: true })).toContain("Load more");
    expect(render({ rows: [row()], hasMore: false })).not.toContain(
      "Load more",
    );
  });

  it("builds the request: only what is set", () => {
    expect(historyUrl({ tenantId: "t", locationId: "l" })).toBe(
      "/api/orders/history?tenantId=t&locationId=l",
    );
    expect(
      historyUrl({
        tenantId: "t",
        locationId: "l",
        date: "2026-12-03",
        q: " ada ",
        channel: "online",
        cursor: "c+1",
      }),
    ).toBe(
      "/api/orders/history?tenantId=t&locationId=l&date=2026-12-03&q=ada&channel=online&cursor=c%2B1",
    );
    expect(
      historyUrl({ tenantId: "t", locationId: "l", channel: "all" }),
    ).not.toContain("channel");
  });
});
