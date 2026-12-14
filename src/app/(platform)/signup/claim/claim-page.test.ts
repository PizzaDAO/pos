/**
 * /signup/claim (review P1-1, P2-1 on #63): shows the payout (Connect) status
 * before the user claims, and offers "email me a new link" for an expired or
 * missing token.
 */
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DEMO_OWNER_EMAIL, getPosDriver } from "@/lib/db";
import {
  CLAIM_TTL_MS,
  ownerClaimMailer,
  signOwnerClaimToken,
} from "@/lib/auth/owner-claim";
import ClaimOwnerPage from "./page";

async function render(token?: string) {
  const el = await ClaimOwnerPage({ searchParams: Promise.resolve({ token }) });
  return renderToStaticMarkup(el);
}

async function pendingTenant() {
  vi.spyOn(ownerClaimMailer, "send").mockResolvedValue({ sent: true });
  const { tenant } = await getPosDriver().createTenant({
    businessName: `Claim Page ${Math.random()}`,
    ownerEmail: DEMO_OWNER_EMAIL,
  });
  return tenant;
}

describe("claim page", () => {
  it("shows that no payout account is connected", async () => {
    const tenant = await pendingTenant();
    const html = await render(signOwnerClaimToken(tenant.id, DEMO_OWNER_EMAIL));
    expect(html).toContain(tenant.name);
    expect(html).toContain("no payout account is connected yet");
  });

  it("names an attached Stripe account so the claimant can check it", async () => {
    const tenant = await pendingTenant();
    const now = new Date().toISOString();
    await getPosDriver().upsertConnectAccount({
      tenant_id: tenant.id,
      account_id: "acct_attacker9876",
      status: "active",
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
      simulated: true,
      created_at: now,
      updated_at: now,
    } as never);
    const html = await render(signOwnerClaimToken(tenant.id, DEMO_OWNER_EMAIL));
    expect(html).toContain("ending 9876");
  });

  it("offers a resend form, prefilled, for an expired link and for no link", async () => {
    const tenant = await pendingTenant();
    const expired = signOwnerClaimToken(
      tenant.id,
      DEMO_OWNER_EMAIL,
      Date.now() - CLAIM_TTL_MS - 1000,
    );
    const html = await render(expired);
    expect(html).toContain("This link has expired");
    expect(html).toContain("Email me a new link");
    expect(html).toContain(`value="${DEMO_OWNER_EMAIL}"`);
    expect(await render()).toContain("Email me a new link");
  });
});
