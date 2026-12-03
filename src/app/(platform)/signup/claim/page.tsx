import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth/session";
import { ownerClaimPath, verifyOwnerClaimToken } from "@/lib/auth/owner-claim";
import { getPosDriver } from "@/lib/db";
import { isPlatformBlocked } from "@/lib/saas/tenant-status";
import { ClaimButton } from "./claim-button";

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
    return (
      <Shell title="This link has expired">
        Claim links work for 72 hours. Start the signup again with the same
        email to get a new one.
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

  return (
    <Shell title="Add this business to your account">
      <p className="mb-4">
        Someone started signing up <strong>{tenant.name}</strong> with your
        email. If that was you, add it to your account as its owner. If not,
        ignore this page and nothing changes.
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
