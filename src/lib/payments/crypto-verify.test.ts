/**
 * Audit 2026-11-18 pos P2-11 (security-pos L5/L6): real crypto tenders were
 * captured on a bare status. USDC took any confirmed tx hash (no token,
 * recipient, amount or reuse check); the Coinbase webhook trusted the payload's
 * status and never compared the charge with the tender; and the storefront
 * offered Coinbase with only an API key (no webhook secret).
 *
 * No chain or Coinbase calls: `fetch` is a fake JSON-RPC / Commerce API.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import {
  getPosDriver,
  UsdcTxHashReusedError,
  type CreateOrderInput,
  type Payment,
} from "@/lib/db";
import { resetMockOrders, resetMockPayments } from "@/lib/db/mock";
import {
  refreshPaymentStatus,
  submitUsdcTxHash,
  UsdcTransferRejectedError,
} from "./service";
import { ERC20_TRANSFER_TOPIC, decimalToCents } from "./crypto-verify";
import { onlineRailAvailable } from "./online-rails";
import { requirePaymentRail } from "./registry";
import { POST as coinbaseWebhookPOST } from "@/app/api/payments/coinbase/webhook/route";
import "./rails";

const captureError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability", async (orig) => ({
  ...(await orig<typeof import("@/lib/observability")>()),
  captureError,
}));

const TENANT = "10000000-0000-0000-0000-000000000001";
const LOCATION = "10000000-0000-0000-0000-000000000101";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const OTHER_TOKEN = "0x50c5725949a6f0c72e6c4a641f24049a917db0cb"; // e.g. DAI
const PAY_TO = "0x1111111111111111111111111111111111111111";
const ATTACKER = "0x2222222222222222222222222222222222222222";
const PAYER = "0x3333333333333333333333333333333333333333";
const CB_SECRET = "cb_whsec_test";

let seq = 0;

function hash(n: number): string {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

function topic(addr: string): string {
  return `0x${addr.slice(2).toLowerCase().padStart(64, "0")}`;
}

/** A Transfer log: `units` of `token` from PAYER to `to`. */
function transferLog(token: string, to: string, units: bigint) {
  return {
    address: token,
    topics: [ERC20_TRANSFER_TOPIC, topic(PAYER), topic(to)],
    data: `0x${units.toString(16).padStart(64, "0")}`,
  };
}

interface FakeTx {
  block: number;
  status?: "0x1" | "0x0";
  logs: ReturnType<typeof transferLog>[];
  /** Block timestamp (s); defaults to now. */
  time?: number;
}

/** Fake Base JSON-RPC + Coinbase Commerce API behind `fetch`. */
const chain = { head: 100, txs: new Map<string, FakeTx>() };
const coinbaseCharges = new Map<string, Record<string, unknown>>();

function fakeFetch() {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("https://api.commerce.coinbase.com/charges/")) {
      const id = String(url).split("/").pop()!;
      const data = coinbaseCharges.get(id);
      return new Response(
        JSON.stringify(data ? { data } : { error: { message: "nf" } }),
        {
          status: data ? 200 : 404,
        },
      );
    }
    const { method, params } = JSON.parse(String(init?.body)) as {
      method: string;
      params: unknown[];
    };
    let result: unknown = null;
    if (method === "eth_blockNumber") result = `0x${chain.head.toString(16)}`;
    if (method === "eth_getTransactionReceipt") {
      const tx = chain.txs.get(String(params[0]).toLowerCase());
      result = tx
        ? {
            blockNumber: `0x${tx.block.toString(16)}`,
            status: tx.status ?? "0x1",
            logs: tx.logs,
          }
        : null;
    }
    if (method === "eth_getBlockByNumber") {
      const block = Number.parseInt(String(params[0]), 16);
      const tx = [...chain.txs.values()].find((t) => t.block === block);
      const time = tx?.time ?? Math.floor(Date.now() / 1000);
      result = { timestamp: `0x${time.toString(16)}` };
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  });
}

async function seedOrder(totalCents = 2500): Promise<string> {
  seq += 1;
  const id = `crypto-order-${seq}`;
  const input: CreateOrderInput = {
    id,
    tenant_id: TENANT,
    location_id: LOCATION,
    channel: "online_pickup",
    currency: "USD",
    items: [],
    discount_cents: 0,
    totals: {
      subtotal_cents: totalCents,
      discount_cents: 0,
      taxable_cents: totalCents,
      tax_cents: 0,
      tip_cents: 0,
      total_cents: totalCents,
    },
    notes: null,
    status: "placed",
  };
  await getPosDriver().createOrder(input);
  return id;
}

async function seedTender(
  orderId: string,
  over: Partial<Payment> = {},
): Promise<Payment> {
  seq += 1;
  return getPosDriver().upsertPayment({
    id: `crypto-tender-${seq}`,
    order_id: orderId,
    tenant_id: TENANT,
    location_id: LOCATION,
    rail: "crypto_onchain_usdc",
    status: "pending",
    amount_cents: 2500,
    tip_cents: 0,
    application_fee_cents: 0,
    currency: "USD",
    charge_id: `usdc_intent_${seq}`,
    connect_account_id: null,
    crypto_tx_hash: null,
    crypto_chain: "base",
    cash_tendered_cents: null,
    cash_change_cents: null,
    refunded_cents: 0,
    simulated: false,
    raw: {
      token: "USDC",
      usdcContract: USDC,
      payToAddress: PAY_TO,
      usdcUnits: "25000000",
    },
    created_at: new Date(Date.now() - 60_000).toISOString(),
    updated_at: new Date().toISOString(),
    ...over,
  });
}

beforeEach(() => {
  resetMockOrders();
  resetMockPayments();
  captureError.mockReset();
  chain.head = 100;
  chain.txs.clear();
  coinbaseCharges.clear();
  vi.unstubAllEnvs();
  vi.stubEnv("BASE_RPC_URL", "http://rpc.test");
  vi.stubEnv("CRYPTO_PAY_TO_ADDRESS", PAY_TO);
  vi.stubGlobal("fetch", fakeFetch());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("L5: USDC capture verifies the on-chain transfer", () => {
  it("an exact transfer to the pay-to address with 3 confirmations captures and pays the order", async () => {
    const orderId = await seedOrder();
    const t = await seedTender(orderId);
    chain.txs.set(hash(1), {
      block: 98,
      logs: [transferLog(USDC, PAY_TO, 25_000_000n)],
    });

    const saved = await submitUsdcTxHash(t.id, hash(1));
    expect(saved?.status).toBe("captured");
    expect(saved?.crypto_tx_hash).toBe(hash(1));
    expect(saved?.raw?.usdc_overpaid).toBe(false);
    expect((await getPosDriver().getOrder(orderId))?.status).toBe("paid");
  });

  it("an overpayment captures and is flagged", async () => {
    const t = await seedTender(await seedOrder());
    chain.txs.set(hash(2), {
      block: 90,
      logs: [transferLog(USDC, PAY_TO, 30_000_000n)],
    });
    const saved = await submitUsdcTxHash(t.id, hash(2));
    expect(saved?.status).toBe("captured");
    expect(saved?.raw?.usdc_overpaid).toBe(true);
    expect(saved?.raw?.usdc_paid_units).toBe("30000000");
  });

  it("the tip counts toward what is due", async () => {
    const t = await seedTender(await seedOrder(), { tip_cents: 500 });
    chain.txs.set(hash(3), {
      block: 90,
      logs: [transferLog(USDC, PAY_TO, 25_000_000n)],
    });
    await expect(submitUsdcTxHash(t.id, hash(3))).rejects.toMatchObject({
      reason: "underpaid",
    });
  });

  const rejects: [string, FakeTx, string][] = [
    [
      "an underpayment",
      { block: 90, logs: [transferLog(USDC, PAY_TO, 24_990_000n)] },
      "underpaid",
    ],
    [
      "the wrong recipient",
      { block: 90, logs: [transferLog(USDC, ATTACKER, 25_000_000n)] },
      "wrong_recipient",
    ],
    [
      "the wrong token",
      { block: 90, logs: [transferLog(OTHER_TOKEN, PAY_TO, 25_000_000n)] },
      "wrong_token",
    ],
    ["a tx with no transfer at all", { block: 90, logs: [] }, "wrong_token"],
    [
      "a reverted tx",
      {
        block: 90,
        status: "0x0",
        logs: [transferLog(USDC, PAY_TO, 25_000_000n)],
      },
      "reverted",
    ],
    [
      "a transfer mined long before the tender was opened",
      {
        block: 90,
        time: Math.floor(Date.now() / 1000) - 86_400,
        logs: [transferLog(USDC, PAY_TO, 25_000_000n)],
      },
      "too_old",
    ],
  ];
  for (const [name, tx, reason] of rejects) {
    it(`refuses ${name} (${reason}), stores nothing, stays pending`, async () => {
      const orderId = await seedOrder();
      const t = await seedTender(orderId);
      chain.txs.set(hash(10), tx);
      const err = await submitUsdcTxHash(t.id, hash(10)).catch((e) => e);
      expect(err).toBeInstanceOf(UsdcTransferRejectedError);
      expect(err.reason).toBe(reason);
      const after = await getPosDriver().getPayment(t.id);
      expect(after?.status).toBe("pending");
      expect(after?.crypto_tx_hash).toBeNull();
      expect((await getPosDriver().getOrder(orderId))?.status).toBe("placed");
    });
  }

  it("an unknown (unmined) tx hash is refused", async () => {
    const t = await seedTender(await seedOrder());
    await expect(submitUsdcTxHash(t.id, hash(404))).rejects.toMatchObject({
      reason: "not_found",
    });
  });

  it("a malformed hash is refused before any RPC call", async () => {
    const t = await seedTender(await seedOrder());
    await expect(submitUsdcTxHash(t.id, "0xdeadbeef")).rejects.toMatchObject({
      reason: "bad_hash",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a replayed tx hash cannot pay a second tender (any case)", async () => {
    const a = await seedTender(await seedOrder());
    const orderB = await seedOrder();
    const b = await seedTender(orderB);
    chain.txs.set(hash(0xabcdef), {
      block: 90,
      logs: [transferLog(USDC, PAY_TO, 25_000_000n)],
    });
    expect((await submitUsdcTxHash(a.id, hash(0xabcdef)))?.status).toBe(
      "captured",
    );

    await expect(submitUsdcTxHash(b.id, hash(0xabcdef))).rejects.toBeInstanceOf(
      UsdcTxHashReusedError,
    );
    await expect(
      submitUsdcTxHash(b.id, hash(0xabcdef).toUpperCase().replace("0X", "0x")),
    ).rejects.toBeInstanceOf(UsdcTxHashReusedError);
    expect((await getPosDriver().getPayment(b.id))?.status).toBe("pending");
    expect((await getPosDriver().getOrder(orderB))?.status).toBe("placed");
  });

  it("too few confirmations stays pending; the watcher captures once confirmed", async () => {
    const t = await seedTender(await seedOrder());
    chain.txs.set(hash(6), {
      block: 100,
      logs: [transferLog(USDC, PAY_TO, 25_000_000n)],
    });
    const first = await submitUsdcTxHash(t.id, hash(6));
    expect(first?.status).toBe("pending");
    expect(first?.crypto_tx_hash).toBe(hash(6));

    chain.head = 102; // 3 confirmations
    expect((await refreshPaymentStatus(t.id))?.status).toBe("captured");
  });

  it("the rail no longer captures a bare 0x charge id (the old L5 path)", async () => {
    chain.txs.set(hash(7), { block: 1, logs: [] });
    const status = await requirePaymentRail("crypto_onchain_usdc").status(
      {
        tenantId: TENANT,
        locationId: LOCATION,
        connectAccountId: null,
        idempotencyKey: "x",
      },
      hash(7),
    );
    expect(status).toBe("pending");
  });

  it("a real tender with no reported hash stays pending on refresh", async () => {
    const t = await seedTender(await seedOrder());
    expect((await refreshPaymentStatus(t.id))?.status).toBe("pending");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses when no valid pay-to address is configured", async () => {
    const t = await seedTender(await seedOrder(), {
      raw: { usdcContract: USDC, payToAddress: "" },
    });
    vi.stubEnv("CRYPTO_PAY_TO_ADDRESS", "");
    chain.txs.set(hash(8), {
      block: 90,
      logs: [transferLog(USDC, PAY_TO, 25_000_000n)],
    });
    await expect(submitUsdcTxHash(t.id, hash(8))).rejects.toMatchObject({
      reason: "not_configured",
    });
  });
});

// --- Coinbase Commerce -------------------------------------------------------

function signed(body: string, secret = CB_SECRET): Request {
  const sig = createHmac("sha256", secret).update(body).digest("hex");
  return new Request("http://localhost/api/payments/coinbase/webhook", {
    method: "POST",
    headers: { "x-cc-webhook-signature": sig },
    body,
  });
}

function eventBody(chargeId: string, claimed = "COMPLETED"): string {
  return JSON.stringify({
    event: {
      type: "charge:confirmed",
      data: { id: chargeId, timeline: [{ status: claimed }] },
    },
  });
}

async function seedCoinbase(chargeId: string, over: Partial<Payment> = {}) {
  const orderId = await seedOrder();
  const t = await seedTender(orderId, {
    rail: "crypto_coinbase",
    charge_id: chargeId,
    crypto_chain: null,
    raw: {
      code: "ABC",
      hostedUrl: "https://commerce.coinbase.com/charges/ABC",
    },
    ...over,
  });
  return { orderId, t };
}

function charge(id: string, over: Record<string, unknown> = {}) {
  coinbaseCharges.set(id, {
    id,
    code: "ABC",
    hosted_url: "x",
    timeline: [{ status: "NEW" }, { status: "COMPLETED" }],
    pricing: { local: { amount: "25.00", currency: "USD" } },
    ...over,
  });
}

describe("L6: the Coinbase webhook is signed, re-fetches the charge and compares it", () => {
  beforeEach(() => {
    vi.stubEnv("COINBASE_COMMERCE_API_KEY", "cb_key");
    vi.stubEnv("COINBASE_COMMERCE_WEBHOOK_SECRET", CB_SECRET);
  });

  it("an unsigned webhook is refused and changes nothing", async () => {
    const { t } = await seedCoinbase("cb-unsigned");
    charge("cb-unsigned");
    const res = await coinbaseWebhookPOST(
      new Request("http://localhost/api/payments/coinbase/webhook", {
        method: "POST",
        body: eventBody("cb-unsigned"),
      }),
    );
    expect(res.status).toBe(400);
    expect((await getPosDriver().getPayment(t.id))?.status).toBe("pending");
  });

  it("a webhook signed with the wrong secret is refused", async () => {
    const { t } = await seedCoinbase("cb-badsig");
    charge("cb-badsig");
    const res = await coinbaseWebhookPOST(
      signed(eventBody("cb-badsig"), "not-the-secret"),
    );
    expect(res.status).toBe(400);
    expect((await getPosDriver().getPayment(t.id))?.status).toBe("pending");
  });

  it("a key with no webhook secret refuses every webhook", async () => {
    vi.stubEnv("COINBASE_COMMERCE_WEBHOOK_SECRET", "");
    const { t } = await seedCoinbase("cb-nosecret");
    charge("cb-nosecret");
    const res = await coinbaseWebhookPOST(signed(eventBody("cb-nosecret")));
    expect(res.status).toBe(400);
    expect((await getPosDriver().getPayment(t.id))?.status).toBe("pending");
  });

  it("a signed, matching, completed charge captures and pays the order", async () => {
    const { orderId, t } = await seedCoinbase("cb-ok");
    charge("cb-ok");
    const res = await coinbaseWebhookPOST(signed(eventBody("cb-ok")));
    expect(res.status).toBe(200);
    expect((await getPosDriver().getPayment(t.id))?.status).toBe("captured");
    expect((await getPosDriver().getOrder(orderId))?.status).toBe("paid");
  });

  it("the payload's status is not trusted: Coinbase still says NEW, so nothing settles (replay)", async () => {
    const { t } = await seedCoinbase("cb-replay");
    charge("cb-replay", { timeline: [{ status: "NEW" }] });
    const res = await coinbaseWebhookPOST(
      signed(eventBody("cb-replay", "COMPLETED")),
    );
    expect(res.status).toBe(200);
    expect((await getPosDriver().getPayment(t.id))?.status).toBe("pending");
  });

  it("a charge for a different amount is never captured", async () => {
    const { orderId, t } = await seedCoinbase("cb-under");
    charge("cb-under", {
      pricing: { local: { amount: "1.00", currency: "USD" } },
    });
    await coinbaseWebhookPOST(signed(eventBody("cb-under")));
    const after = await getPosDriver().getPayment(t.id);
    expect(after?.status).toBe("pending");
    expect(after?.raw?.coinbase_mismatch).toBe("amount");
    expect((await getPosDriver().getOrder(orderId))?.status).toBe("placed");
    expect(captureError).toHaveBeenCalled();
  });

  it("a charge in another currency is never captured", async () => {
    const { t } = await seedCoinbase("cb-eur");
    charge("cb-eur", {
      pricing: { local: { amount: "25.00", currency: "EUR" } },
    });
    await coinbaseWebhookPOST(signed(eventBody("cb-eur")));
    expect(
      (await getPosDriver().getPayment(t.id))?.raw?.coinbase_mismatch,
    ).toBe("currency");
    expect((await getPosDriver().getPayment(t.id))?.status).toBe("pending");
  });

  it("a charge made for another payment is never captured", async () => {
    const { t } = await seedCoinbase("cb-other");
    charge("cb-other", { metadata: { payment_id: "someone-else" } });
    await coinbaseWebhookPOST(signed(eventBody("cb-other")));
    expect((await getPosDriver().getPayment(t.id))?.status).toBe("pending");
  });

  it("the polling path (refreshPaymentStatus) applies the same check", async () => {
    const { t } = await seedCoinbase("cb-poll");
    charge("cb-poll", {
      pricing: { local: { amount: "2.50", currency: "USD" } },
    });
    expect((await refreshPaymentStatus(t.id))?.status).toBe("pending");
    charge("cb-poll");
    expect((await refreshPaymentStatus(t.id))?.status).toBe("captured");
  });

  it("decimalToCents is exact", () => {
    expect(decimalToCents("25.00")).toBe(2500);
    expect(decimalToCents("0.1")).toBe(10);
    expect(decimalToCents("19.99")).toBe(1999);
    expect(decimalToCents("1e3")).toBeNull();
    expect(decimalToCents("-1.00")).toBeNull();
  });
});

describe("readiness reflects real configuration", () => {
  beforeEach(() => {
    // A real environment: live driver, Stripe key, no training flag.
    getPosDriver();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://localhost:54321");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-key");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
    vi.stubEnv("TRAINING_MODE", "");
  });

  it("Coinbase with an API key but no webhook secret is not ready", () => {
    vi.stubEnv("COINBASE_COMMERCE_API_KEY", "cb_key");
    vi.stubEnv("COINBASE_COMMERCE_WEBHOOK_SECRET", "");
    expect(onlineRailAvailable("crypto_coinbase")).toBe(false);
    vi.stubEnv("COINBASE_COMMERCE_WEBHOOK_SECRET", CB_SECRET);
    expect(onlineRailAvailable("crypto_coinbase")).toBe(true);
  });

  it("Coinbase with no key at all is not ready outside a simulation", () => {
    vi.stubEnv("COINBASE_COMMERCE_API_KEY", "");
    expect(onlineRailAvailable("crypto_coinbase")).toBe(false);
  });

  it("USDC with an RPC URL but no valid pay-to address is not ready", () => {
    vi.stubEnv("CRYPTO_PAY_TO_ADDRESS", "");
    expect(onlineRailAvailable("crypto_onchain_usdc")).toBe(false);
    vi.stubEnv("CRYPTO_PAY_TO_ADDRESS", "not-an-address");
    expect(onlineRailAvailable("crypto_onchain_usdc")).toBe(false);
    vi.stubEnv("CRYPTO_PAY_TO_ADDRESS", PAY_TO);
    expect(onlineRailAvailable("crypto_onchain_usdc")).toBe(true);
  });
});
