import { describe, it, expect } from "vitest";
import type { Order, Payment } from "@/lib/db";
import { refundAvailability, refundDisabledReason } from "./refund-state";

const pay = (o: Partial<Payment> = {}): Payment =>
  ({
    id: "p",
    order_id: "o1",
    rail: "cash",
    status: "captured",
    amount_cents: 1000,
    tip_cents: 0,
    refunded_cents: 0,
    ...o,
  }) as Payment;
const order = (status: Order["status"]) => ({ status }) as Pick<Order, "status">;

describe("Refund button state (pos.md P2-15)", () => {
  it("is disabled with a reason while money is still due", () => {
    const state = refundAvailability({ order: order("placed"), payments: [], balanceCents: 1000 });
    expect(state).not.toBe("enabled");
    const reason = refundDisabledReason(state, false);
    expect(reason).toMatch(/paid in full/i);
  });

  it("is disabled with the void hint on a part payment", () => {
    const state = refundAvailability({
      order: order("placed"),
      payments: [pay({ amount_cents: 400 })],
      balanceCents: 600,
    });
    expect(state).not.toBe("enabled");
    expect(refundDisabledReason(state, true)).toMatch(/void/i);
  });

  it("is enabled, with no reason, once paid in full", () => {
    const state = refundAvailability({ order: order("paid"), payments: [pay()], balanceCents: 0 });
    expect(state).toBe("enabled");
    expect(refundDisabledReason(state, true)).toBeNull();
  });

  it("explains an order paid in full on an external tender", () => {
    const payments = [pay({ rail: "external" })];
    const state = refundAvailability({ order: order("paid"), payments, balanceCents: 0 });
    expect(state).toBe("disabled");
    expect(refundDisabledReason(state, true, payments)).toMatch(/outside POS/i);
  });

  it("is disabled when nothing is left to refund", () => {
    const state = refundAvailability({ order: order("voided"), payments: [pay()], balanceCents: 0 });
    expect(refundDisabledReason(state, false)).toMatch(/nothing left/i);
  });
});
