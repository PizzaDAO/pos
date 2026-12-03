/**
 * Audit 2026-11-18 pos P1-4: the till took cash (and USDC / Coinbase) on a
 * VOIDED in-store order — e.g. a second till still showing the payment screen
 * after the first voided it. Every in-store rail must refuse an order that is
 * voided, refunded or abandoned (409 `order_not_payable`), before any tender is
 * written.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getPosDriver,
  type CreateOrderInput,
  type OrderStatus,
} from "@/lib/db";
import { resetMockOrders, resetMockPayments } from "@/lib/db/mock";

vi.mock("@/lib/auth/api", () => ({
  requireTenantMember: async () => ({
    ok: true,
    user: { id: "u1", email: "s@x" },
  }),
  requireTenantRole: async () => ({
    ok: true,
    user: { id: "u1", email: "s@x" },
  }),
}));

import { POST as paymentsPOST } from "@/app/api/payments/route";
import { requirePaymentRail } from "@/lib/payments/registry";
import {
  getOrderBalance,
  OrderNotPayableError,
  takePayment,
} from "@/lib/payments/service";

const TENANT = "10000000-0000-0000-0000-000000000001";
const LOCATION = "10000000-0000-0000-0000-000000000101";

let seq = 0;

async function seedInStore(status: OrderStatus): Promise<string> {
  seq += 1;
  const id = `unpayable-${seq}`;
  const input: CreateOrderInput = {
    id,
    tenant_id: TENANT,
    location_id: LOCATION,
    channel: "in_store",
    currency: "USD",
    items: [
      {
        id: "l1",
        item_id: "i1",
        item_name: "Pizza",
        size_id: null,
        size_name: null,
        base_price_cents: 2056,
        quantity: 1,
        modifiers: [],
        notes: null,
        voided: false,
        unit_price_cents: 2056,
        line_total_cents: 2056,
      },
    ],
    discount_cents: 0,
    totals: {
      subtotal_cents: 2056,
      discount_cents: 0,
      taxable_cents: 2056,
      tax_cents: 0,
      tip_cents: 0,
      total_cents: 2056,
    },
    notes: null,
    status: "placed",
  };
  await getPosDriver().createOrder(input);
  if (status !== "placed") await getPosDriver().updateOrderStatus(id, status);
  return id;
}

function payReq(orderId: string, body: Record<string, unknown>) {
  return new Request("http://localhost/api/payments", {
    method: "POST",
    headers: { "x-forwarded-for": "5.5.5.5" },
    body: JSON.stringify({
      orderId,
      tenantId: TENANT,
      locationId: LOCATION,
      currency: "USD",
      amountCents: 2056,
      ...body,
    }),
  });
}

beforeEach(() => {
  resetMockOrders();
  resetMockPayments();
  vi.stubEnv("STRIPE_SECRET_KEY", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("in-store tenders on an order that can no longer be paid", () => {
  const rails = [
    "cash",
    "crypto_onchain_usdc",
    "crypto_coinbase",
    "stripe_terminal",
  ];
  for (const status of ["voided", "refunded", "abandoned"] as const) {
    for (const rail of rails) {
      it(`${rail} on a ${status} order -> 409 order_not_payable, nothing recorded`, async () => {
        const orderId = await seedInStore(status);
        const paymentId = `t-${status}-${rail}`;
        const res = await paymentsPOST(
          payReq(orderId, { paymentId, rail, cashTenderedCents: 5000 }),
        );
        expect(res.status).toBe(409);
        expect((await res.json()).code).toBe("order_not_payable");
        expect(await getPosDriver().getPayment(paymentId)).toBeNull();
        expect((await getPosDriver().getOrder(orderId))!.status).toBe(status);
      });
    }
  }

  it("an open order still takes cash", async () => {
    const orderId = await seedInStore("placed");
    const res = await paymentsPOST(
      payReq(orderId, {
        paymentId: "t-ok",
        rail: "cash",
        cashTenderedCents: 5000,
      }),
    );
    expect(res.status).toBe(201);
    expect((await res.json()).orderStatus).toBe("paid");
  });

  // The route checked the order, then another till voided it while the rail's
  // network call ran: the tender is still refused, on a fresh read before save.
  for (const rail of ["cash", "crypto_onchain_usdc", "crypto_coinbase"]) {
    it(`${rail}: voided between the route check and the save -> 409, nothing saved`, async () => {
      const orderId = await seedInStore("placed");
      const r = requirePaymentRail(
        rail as Parameters<typeof requirePaymentRail>[0],
      );
      const real = r.createCharge.bind(r);
      vi.spyOn(r, "createCharge").mockImplementation(async (req) => {
        await getPosDriver().updateOrderStatus(orderId, "voided");
        return real(req);
      });
      const paymentId = `race-${rail}`;
      const res = await paymentsPOST(
        payReq(orderId, { paymentId, rail, cashTenderedCents: 5000 }),
      );
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("order_not_payable");
      // Nothing live: cash is not written; an open crypto request is kept as
      // a canceled row.
      const saved = await getPosDriver().getPayment(paymentId);
      if (rail === "cash") expect(saved).toBeNull();
      else expect(saved?.status).toBe("canceled");
      expect(
        await getOrderBalance((await getPosDriver().getOrder(orderId))!),
      ).toBe(2056);
      expect((await getPosDriver().getOrder(orderId))!.status).toBe("voided");
    });
  }

  it("the service refuses a voided order for any caller", async () => {
    const orderId = await seedInStore("voided");
    await expect(
      takePayment({
        paymentId: "svc-voided",
        orderId,
        tenantId: TENANT,
        locationId: LOCATION,
        rail: "cash",
        amountCents: 2056,
        tipCents: 0,
        currency: "USD",
        cashTenderedCents: 2056,
      }),
    ).rejects.toBeInstanceOf(OrderNotPayableError);
    expect(await getPosDriver().getPayment("svc-voided")).toBeNull();
  });
});
