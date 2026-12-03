import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/session";
import { ownerClaimPath, verifyOwnerClaimToken } from "@/lib/auth/owner-claim";
import { getPosDriver } from "@/lib/db";
import { isPlatformBlocked } from "@/lib/saas/tenant-status";
import { effectiveConnectAccount } from "@/lib/payments/connect";
import { ClaimButton, ResendClaimForm } from "./claim-button";

export const metadata: Metadata = {
  title: "Add this business to your account",
};
export const dynamic = "force-dynamic";

/**
 * Landing page of the owner-claim email (D2; audit 2026-11-18 pos P1-10).
 * Signup with an email that already has an account creates the business with
 * no owner; that account's sign-in link comes back here. The signed-in user
 * sees the business name and confirms; nothing is claimed on a bare GET.
 */
export default async function ClaimOwnerPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;
  const claim = verifyOwnerClaimToken(token);
  if (!token || !claim) {
    // An expired (but genuine) link still tells us which email to prefill.
    const stale = token ? verifyOwnerClaimToken(token, 0) : null;
    return (
      <Shell title={token ? "This link has expired" : "Claim your business"}>
        <p className="mb-4">
          {token
            ? "Claim links work for 72 hours. "
            : "Signed up a business with an email that already has an account? "}
          We can email a new link to the address you signed up with.
        </p>
        <ResendClaimForm defaultEmail={stale?.email ?? ""} />
      </Shell>
    );
  }

  const user = await getCurrentUser();
  if (!user)
    redirect(`/login?redirect=${encodeURIComponent(ownerClaimPath(token))}`);

  const tenant = await getPosDriver().getTenant(claim.tenantId);
  if (!tenant || isPlatformBlocked(tenant)) {
    return (
      <Shell title="Business not found">
        This business is no longer available.
      </Shell>
    );
  }
  if (user.email.trim().toLowerCase() !== claim.email) {
    return (
      <Shell title="Wrong account">
        You are signed in as {user.email}. Sign in with the email this link was
        sent to, then open the link again.
      </Shell>
    );
  }

  const connect = effectiveConnectAccount(
    await getPosDriver().getConnectAccount(tenant.id),
  );
  return (
    <Shell title="Add this business to your account">
      <p className="mb-4">
        Someone started signing up <strong>{tenant.name}</strong> with your
        email. If that was you, add it to your account as its owner. If not,
        ignore this page and nothing changes.
      </p>
      <p className="mb-4" data-testid="claim-connect-status">
        Payouts:{" "}
        {connect
          ? `a Stripe account ending ${connect.account_id.slice(-4)} is attached (${connect.status}). Check it is yours before you continue.`
          : "no payout account is connected yet. You connect one after you add the business."}
      </p>
      <ClaimButton token={token} />
    </Shell>
  );
}

function Shell({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <main className="mx-auto max-w-md px-4 py-12">
      <h1 className="mb-3 text-xl font-semibold">{title}</h1>
      <div className="text-sm text-muted-foreground">{children}</div>
    </main>
  );
}
