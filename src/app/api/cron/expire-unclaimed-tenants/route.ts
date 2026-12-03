/**
 * Unclaimed-signup sweep -- GET /api/cron/expire-unclaimed-tenants
 *
 * Vercel Cron (daily, see vercel.json) calls this with
 * `Authorization: Bearer $CRON_SECRET`. A signup made with an email that
 * already has an account creates the business with NO owner until that person
 * claims it from the emailed link (D2; audit 2026-11-18 pos P1-10). Businesses
 * still unclaimed 7 days later that never went live are CANCELLED (their
 * storefront and every surface refuse them; nothing is deleted).
 *
 * Auth: `CRON_SECRET` is REQUIRED, except on the in-memory mock driver (zero-env
 * dev/CI), same as the other crons.
 */
import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { getPosDriver } from "@/lib/db";
import { usingMockDriver } from "@/lib/payments/env";
import { RESEND_WINDOW_MS } from "@/lib/auth/owner-claim";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return usingMockDriver();
  const given = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  const before = new Date(Date.now() - RESEND_WINDOW_MS).toISOString();
  const cancelled = await getPosDriver().cancelStaleOwnerlessTenants(before);
  return NextResponse.json(
    { cancelled: cancelled.length },
    { headers: { "Cache-Control": "no-store" } },
  );
}
