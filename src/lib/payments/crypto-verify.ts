/**
 * Settlement checks for the REAL crypto rails (audit 2026-11-18 pos P2-11,
 * security-pos L5/L6). A crypto tender is only captured once the money it
 * claims is proven from the source, never from a status alone:
 *
 *  - Onchain USDC (L5): the reported tx must be mined and successful, carry a
 *    USDC `Transfer` log (the configured token contract) to the tender's pay-to
 *    address for at least the tender's amount + tip, be mined after the tender
 *    was opened, and be final (at or below the `safe` block, or N confirmations
 *    when the RPC lacks the tag). An overpayment beyond max(1 cent, 1%) is
 *    refused. A tx hash pays one tender only
 *    (`payments_usdc_tx_hash_uq`; the mock driver enforces the same rule).
 *  - Coinbase Commerce (L6): the charge is re-fetched from Coinbase (the webhook
 *    payload's status is never trusted), and its fixed price and currency (and
 *    its server-written payment id) must match the tender.
 *
 * Pure verdicts: the caller (service.ts) persists the outcome.
 */
import type { Payment } from "@/lib/db/payment-types";
import type { ChargeStatus } from "./PaymentRail";
import { getOnchainConfig } from "./env";
import { getMinedReceipt } from "./providers/base-provider";
import {
  getCoinbaseCharge,
  mapCoinbaseStatus,
  type CoinbaseCharge,
} from "./providers/coinbase-client";

/** Confirmations before an onchain USDC payment is final. */
export const USDC_REQUIRED_CONFIRMATIONS = 3;

/** keccak256("Transfer(address,address,uint256)"), the ERC-20 Transfer topic. */
export const ERC20_TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Clock skew allowed between the POS and the chain's block timestamps. */
const BLOCK_TIME_SKEW_SEC = 120;

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export function isTxHash(v: unknown): v is string {
  return typeof v === "string" && TX_HASH_RE.test(v);
}

export function isEvmAddress(v: unknown): v is string {
  return typeof v === "string" && ADDRESS_RE.test(v);
}

/** USD cents → USDC base units (6 decimals, 1 USDC = 1 USD). */
export function centsToUsdcUnits(cents: number): bigint {
  return BigInt(cents) * 10_000n;
}

/** Why a reported USDC transfer cannot pay this tender. */
export type UsdcRejectReason =
  | "reverted"
  | "wrong_token"
  | "wrong_recipient"
  | "underpaid"
  | "overpaid"
  | "too_old"
  | "not_usd"
  | "not_configured";

export type UsdcVerdict =
  | {
      status: "captured";
      paidUnits: string;
      overpaid: boolean;
      confirmations: number;
    }
  | {
      status: "pending";
      paidUnits: string | null;
      confirmations: number;
      /** Why it cannot be judged yet (tx unmined, block not readable). */
      waiting?: "not_found" | "no_block" | "no_safe_block";
    }
  | { status: "rejected"; reason: UsdcRejectReason };

/**
 * Overpayment tolerated, in USDC base units: max(1 cent, 1%). Anything above is
 * refused, not captured (audit review P1-2): with one shared pay-to address a
 * large unrelated transfer must not be claimable by a small order.
 */
export function usdcOverpayTolerance(due: bigint): bigint {
  const pct = due / 100n;
  return pct > 10_000n ? pct : 10_000n;
}

/** A 32-byte topic holding an address → the lowercased 0x address. */
function topicAddress(topic: string | undefined): string | null {
  if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return `0x${topic.slice(26)}`.toLowerCase();
}

/**
 * Verify that `txHash` pays `payment` (amount + tip) in USDC to the tender's
 * pay-to address. Expected token and recipient come from what the SERVER wrote
 * on the tender at creation (`raw`), falling back to the current config; the
 * expected amount comes from the tender row, never from the client.
 */
export async function verifyUsdcTransfer(
  payment: Pick<
    Payment,
    "amount_cents" | "tip_cents" | "currency" | "raw" | "created_at"
  >,
  txHash: string,
): Promise<UsdcVerdict> {
  const config = getOnchainConfig();
  const raw = (payment.raw ?? {}) as Record<string, unknown>;
  const token = String(
    raw.usdcContract ?? config?.usdcAddress ?? "",
  ).toLowerCase();
  const recipient = String(
    raw.payToAddress ?? config?.payToAddress ?? "",
  ).toLowerCase();
  if (!config || !isEvmAddress(token) || !isEvmAddress(recipient)) {
    return { status: "rejected", reason: "not_configured" };
  }
  if (payment.currency.toUpperCase() !== "USD") {
    return { status: "rejected", reason: "not_usd" };
  }

  const receipt = await getMinedReceipt(txHash);
  // Not mined yet (or the node has not seen it): still pending, never failed.
  if (!receipt) {
    return {
      status: "pending",
      paidUnits: null,
      confirmations: 0,
      waiting: "not_found",
    };
  }
  if (receipt.status !== "success")
    return { status: "rejected", reason: "reverted" };

  const transfers = receipt.logs.filter(
    (l) => l.topics?.[0]?.toLowerCase() === ERC20_TRANSFER_TOPIC,
  );
  const usdc = transfers.filter((l) => l.address?.toLowerCase() === token);
  if (usdc.length === 0) return { status: "rejected", reason: "wrong_token" };
  const toUs = usdc.filter((l) => topicAddress(l.topics[2]) === recipient);
  if (toUs.length === 0)
    return { status: "rejected", reason: "wrong_recipient" };

  let paid = 0n;
  for (const l of toUs) {
    try {
      paid += BigInt(l.data && l.data !== "0x" ? l.data : "0x0");
    } catch {
      // A malformed amount counts as nothing.
    }
  }
  const due = centsToUsdcUnits(payment.amount_cents + payment.tip_cents);
  if (paid < due) return { status: "rejected", reason: "underpaid" };
  if (paid > due + usdcOverpayTolerance(due)) {
    return { status: "rejected", reason: "overpaid" };
  }

  const paidUnits = paid.toString();
  const confirmations = Math.max(
    0,
    receipt.headBlock - receipt.blockNumber + 1,
  );
  // The block's time is unreadable for now: judge it later, never fail it.
  if (receipt.blockTimestamp === null) {
    return { status: "pending", paidUnits, confirmations, waiting: "no_block" };
  }
  // An old transfer to the shared pay-to address cannot pay a newer tender.
  const openedSec = Math.floor(Date.parse(payment.created_at) / 1000);
  if (
    Number.isFinite(openedSec) &&
    receipt.blockTimestamp < openedSec - BLOCK_TIME_SKEW_SEC
  ) {
    return { status: "rejected", reason: "too_old" };
  }

  // Final once the tx is at or below the chain's `safe` block. Only a node that
  // does not know the tag falls back to N confirmations on latest; any other
  // failure to read the safe block leaves the tx pending (judged later).
  if (receipt.safeBlock === "unavailable") {
    return { status: "pending", paidUnits, confirmations, waiting: "no_safe_block" };
  }
  const final =
    receipt.safeBlock === "unsupported"
      ? confirmations >= USDC_REQUIRED_CONFIRMATIONS
      : receipt.blockNumber <= receipt.safeBlock;
  if (!final) return { status: "pending", paidUnits, confirmations };
  return { status: "captured", paidUnits, overpaid: paid > due, confirmations };
}

/** "12.34" → 1234 (exact, no float rounding); null when not a money string. */
export function decimalToCents(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(v.trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}

export type CoinbaseVerdict =
  | { status: ChargeStatus; mismatch?: undefined }
  | { status: "pending"; mismatch: "amount" | "currency" | "payment_id" };

/** Compare a fetched Coinbase charge with the tender it should pay. */
export function checkCoinbaseCharge(
  payment: Pick<Payment, "id" | "amount_cents" | "tip_cents" | "currency">,
  charge: CoinbaseCharge,
): CoinbaseVerdict {
  const price = charge.pricing?.local ?? charge.local_price;
  if (
    !price ||
    price.currency?.toUpperCase() !== payment.currency.toUpperCase()
  ) {
    return { status: "pending", mismatch: "currency" };
  }
  if (
    decimalToCents(price.amount) !==
    payment.amount_cents + payment.tip_cents
  ) {
    return { status: "pending", mismatch: "amount" };
  }
  // The charge must name THIS tender (createTender writes payment_id into its
  // metadata); a missing id is not a match.
  if (charge.metadata?.payment_id !== payment.id) {
    return { status: "pending", mismatch: "payment_id" };
  }
  return { status: mapCoinbaseStatus(charge.timeline?.at(-1)?.status) };
}

/** Re-fetch a real Coinbase tender's charge and check it (never the webhook body). */
export async function verifyCoinbaseTender(
  payment: Pick<
    Payment,
    "id" | "amount_cents" | "tip_cents" | "currency" | "charge_id"
  >,
): Promise<CoinbaseVerdict> {
  if (!payment.charge_id) return { status: "pending" };
  const charge = await getCoinbaseCharge(payment.charge_id);
  return checkCoinbaseCharge(payment, charge);
}
