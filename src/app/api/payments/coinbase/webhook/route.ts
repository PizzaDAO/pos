/**
 * Coinbase Commerce webhook handler (Phase 2).
 *
 * POST /api/payments/coinbase/webhook — receives charge lifecycle events
 * (charge:confirmed / charge:resolved / charge:failed) and updates the matching
 * tender's status via the DB abstraction, then marks the order paid if covered.
 * The raw body signature (`X-CC-Webhook-Signature`) is verified with
 * COINBASE_COMMERCE_WEBHOOK_SECRET (no secret or a bad signature: 400); with no
 * API key at all the handler is a no-op (200) so the route is harmless in the
 * preview.
 *
 * The event only says WHICH charge changed (audit P2-11 L6): its status is never
 * trusted. The charge is re-fetched from Coinbase and captured only if its price
 * and currency match the tender (`settleCoinbaseTender`), so a replayed or
 * stale event cannot settle anything Coinbase does not confirm now.
 */
import { NextResponse } from "next/server";
import { getPosDriver } from "@/lib/db";
import { verifyCoinbaseWebhook } from "@/lib/payments/providers/coinbase-client";
import { isCoinbaseConfigured } from "@/lib/payments/env";
import { settleCoinbaseTender } from "@/lib/payments/service";
import { LiveTenderConflictError } from "@/lib/db/payment-types";
import { captureError } from "@/lib/observability";

export const runtime = "nodejs";

export async function POST(request: Request) {
  const rawBody = await request.text();

  if (!isCoinbaseConfigured()) {
    return NextResponse.json({ received: true, simulated: true });
  }

  const signature = request.headers.get("x-cc-webhook-signature");
  if (!verifyCoinbaseWebhook(rawBody, signature)) {
    return NextResponse.json({ error: "Invalid signature." }, { status: 400 });
  }

  let event: { event?: { type?: string; data?: { id?: string } } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const chargeId = event.event?.data?.id;
  if (!chargeId) return NextResponse.json({ received: true });

  const driver = getPosDriver();
  const matched = await driver.getPaymentByChargeId(chargeId);
  if (matched && matched.rail === "crypto_coinbase" && !matched.simulated) {
    // Re-read the charge from Coinbase, compare it with the tender, persist
    // (never downgrading a captured tender) and re-evaluate the order.
    try {
      await settleCoinbaseTender(matched);
    } catch (err) {
      // `applyRailStatus` resolves the one-live-tender conflict itself; never
      // let it 500 (Coinbase would retry forever).
      if (!(err instanceof LiveTenderConflictError)) {
        // Coinbase unreachable (timeout) or refused: 503 so Coinbase retries.
        captureError(err, { scope: "coinbase-webhook", paymentId: matched.id });
        return NextResponse.json({ error: "Try again." }, { status: 503 });
      }
      captureError(err, { scope: "coinbase-webhook", paymentId: matched.id });
      return NextResponse.json({ received: true, flagged: "live_tender_conflict" });
    }
  }

  return NextResponse.json({ received: true });
}
