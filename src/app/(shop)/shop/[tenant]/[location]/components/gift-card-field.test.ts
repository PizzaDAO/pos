/**
 * Storefront gift card apply (audit 2026-11-18 pos P1-5 review): a `tip_due`
 * answer (only the tip, or a few cents plus the tip, are left) must not stop
 * checkout: the order is still unpaid, so the card form charges the rest.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyShopGiftCard } from "./gift-card-field";

afterEach(() => {
  vi.unstubAllGlobals();
});

function answer(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
}

describe("applyShopGiftCard", () => {
  it("tip_due continues to the card form (unpaid, no error)", async () => {
    answer(409, {
      error: "Pay the rest of this order, with the tip, by card.",
      code: "tip_due",
    });
    const applied = await applyShopGiftCard("o1", "CODE");
    expect(applied.orderStatus).toBe("awaiting_payment");
  });

  it("other refusals still throw the customer-safe message", async () => {
    answer(409, {
      error: "Not enough balance on this card.",
      code: "insufficient",
    });
    await expect(applyShopGiftCard("o1", "CODE")).rejects.toThrow(
      "Not enough balance on this card.",
    );
  });

  it("a card that pays the order reports paid", async () => {
    answer(200, { orderStatus: "paid", balanceCents: 0 });
    expect((await applyShopGiftCard("o1", "CODE")).orderStatus).toBe("paid");
  });
});
