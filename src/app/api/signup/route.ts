/**
 * Self-serve tenant signup + onboarding — /api/signup (Phase 6).
 *
 * Drives the onboarding wizard server-side through the DB abstraction so each
 * action creates ISOLATED tenant data (own owner user, locations, settings,
 * menu) and tracks onboarding progress. No env vars required; Connect + billing
 * fall back to their simulated paths.
 *
 * Actions (POST { action, ... }):
 *   create_business  { businessName, ownerEmail }  → new tenant + owner user,
 *                    plus an `onboardingToken` bound to the new tenant. When
 *                    the email already has a user, that user is NOT attached:
 *                    the tenant is created ownerless (pending) and a claim
 *                    link is emailed to it (D2; audit 2026-11-18 pos P1-10).
 *                    The response never includes the owner and is the same
 *                    shape either way (no account enumeration).
 *   claim_owner      { token }  → the signed-in user whose email the claim
 *                    token names becomes owner of that still-ownerless tenant
 *   resend_claim     { email }  → re-send the claim link(s) pending for that
 *                    email (always { ok: true }); go_live, Connect and billing
 *                    changes are refused until the owner claims
 *   add_location     { tenantId, name, address? }  → first location (own slug)
 *   import_menu      { tenantId }                   → starter template menu
 *   go_live          { tenantId }                   → activate + mark live
 *
 * GET ?tenantId=  → onboarding state + tenant + locations (resume the wizard).
 *
 * Auth: `create_business` is PUBLIC (rate-limited). Every tenant-scoped action
 * requires EITHER the `x-onboarding-token` minted for that tenant OR an
 * owner|manager session of it — never a bare tenantId. The wizard steps only
 * run while the tenant is still onboarding (409 after go-live), so they can't
 * be used to bypass plan gating (extra locations) or to re-activate a tenant
 * the platform suspended.
 */
import { canonicalTimezone } from "@/lib/owner-reports";
import { NextResponse } from "next/server";
import { getPosDriver } from "@/lib/db";
import { effectiveConnectAccount } from "@/lib/payments/connect";
import {
  requireTenantAdminOrOnboarding,
  signOnboardingToken,
} from "@/lib/auth/onboarding-token";
import { enforceSharedRateLimit, isEmail, recordAudit } from "@/lib/security";
import { canAddLocation, resolveEntitlements } from "@/lib/saas/entitlements";
import { signingSecret } from "@/lib/auth/signing-secret";
import { isPlatformBlocked } from "@/lib/saas/tenant-status";
import {
  requireOwnerClaimed,
  resendOwnerClaims,
  scheduleOwnerClaimEmail,
  verifyOwnerClaimToken,
} from "@/lib/auth/owner-claim";
import { getCurrentUser } from "@/lib/auth/session";

/**
 * Whether the platform suspended (or cancelled) this tenant — read from the
 * explicit `suspended_by_platform` flag written in the same update as the
 * platform's status change (never inferred from the audit log).
 */
async function isPlatformSuspended(tenantId: string): Promise<boolean> {
  return isPlatformBlocked(await getPosDriver().getTenant(tenantId));
}

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const auth = await requireTenantAdminOrOnboarding(
    request,
    searchParams.get("tenantId"),
  );
  if (!auth.ok) return auth.res;
  const tenantId = auth.tenantId;
  const driver = getPosDriver();
  const [tenant, onboarding, locations, subscription, connect] =
    await Promise.all([
      driver.getTenant(tenantId),
      driver.getOnboarding(tenantId),
      driver.listLocations(tenantId),
      driver.getSubscription(tenantId),
      driver.getConnectAccount(tenantId).then(effectiveConnectAccount),
    ]);
  if (!tenant) {
    return NextResponse.json({ error: "Tenant not found." }, { status: 404 });
  }
  return NextResponse.json({
    tenant,
    onboarding,
    locations,
    subscription,
    connect,
  });
}

interface SignupBody {
  action:
    | "create_business"
    | "claim_owner"
    | "resend_claim"
    | "add_location"
    | "import_menu"
    | "go_live";
  email?: unknown;
  token?: unknown;
  businessName?: string;
  ownerEmail?: string;
  tenantId?: string;
  name?: string;
  address?: string | null;
  timezone?: string;
}

export async function POST(request: Request) {
  let body: SignupBody;
  try {
    body = (await request.json()) as SignupBody;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const driver = getPosDriver();

  if (body.action === "create_business") {
    // Public: creates a tenant row (and may send an email) per call —
    // rate-limit per IP and per target email, across instances.
    const limited = await enforceSharedRateLimit(request, "auth", {
      keys: [typeof body.ownerEmail === "string" ? body.ownerEmail.trim() : null],
    });
    if (limited) return limited;
    const businessName = body.businessName?.trim();
    const ownerEmail = body.ownerEmail?.trim();
    if (!businessName || !ownerEmail || !isEmail(ownerEmail)) {
      return NextResponse.json(
        { error: "businessName and a valid ownerEmail are required." },
        { status: 422 },
      );
    }
    if (businessName.length > 120) {
      return NextResponse.json(
        { error: "businessName is too long." },
        { status: 422 },
      );
    }
    // Fail closed BEFORE creating anything if tokens can't be signed (real
    // mode without ONBOARDING_TOKEN_SECRET / service key).
    if (!signingSecret()) {
      return NextResponse.json(
        { error: "Signup is temporarily unavailable." },
        { status: 503 },
      );
    }
    try {
      const { tenant, owner } = await driver.createTenant({
        businessName,
        ownerEmail,
      });
      if (!owner) {
        // The email already has a user: never attach it. Email that user a
        // sign-in link that lands on the claim page (D2). Sent after the
        // response so timing doesn't reveal the account (review P2-2).
        scheduleOwnerClaimEmail({
          tenantId: tenant.id,
          email: ownerEmail.toLowerCase(),
          appUrl: process.env.NEXT_PUBLIC_APP_URL ?? new URL(request.url).origin,
        });
      }
      const onboarding = await driver.getOnboarding(tenant.id);
      return NextResponse.json(
        {
          tenant,
          onboarding,
          onboardingToken: signOnboardingToken(tenant.id),
        },
        { status: 201 },
      );
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "Signup failed." },
        { status: 500 },
      );
    }
  }

  if (body.action === "claim_owner") {
    return claimOwner(request, body.token);
  }

  if (body.action === "resend_claim") {
    // Public: a lost or cross-device claim link (review P1-1). Rate-limited
    // per IP and per email; the answer is the same whether or not a claim was
    // pending (the email itself goes only to that address).
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const limited =
      (await enforceSharedRateLimit(request, "auth", {
        keys: [email ? `resend:${email}` : null],
      })) ??
      // Plus 3 resends an hour per target email, from any IP (review P2-b).
      (email
        ? await enforceSharedRateLimit(request, "claimResend", {
            keys: [email],
            perIp: false,
          })
        : null);
    if (limited) return limited;
    if (!isEmail(email)) {
      return NextResponse.json(
        { error: "Enter a valid email address." },
        { status: 422 },
      );
    }
    await resendOwnerClaims({
      email,
      appUrl: process.env.NEXT_PUBLIC_APP_URL ?? new URL(request.url).origin,
    });
    return NextResponse.json({ ok: true });
  }

  if (
    body.action !== "add_location" &&
    body.action !== "import_menu" &&
    body.action !== "go_live"
  ) {
    return NextResponse.json({ error: "Unknown action." }, { status: 422 });
  }
  if (!body.tenantId) {
    return NextResponse.json(
      { error: "tenantId is required." },
      { status: 422 },
    );
  }

  // Tenant-scoped wizard step: onboarding token for THIS tenant, or an
  // owner|manager session of it.
  const auth = await requireTenantAdminOrOnboarding(request, body.tenantId);
  if (!auth.ok) return auth.res;
  const tenantId = auth.tenantId;

  // Wizard steps only apply while onboarding (not after go-live).
  const current = await driver.getOnboarding(tenantId);
  if (!current) {
    return NextResponse.json({ error: "Tenant not found." }, { status: 404 });
  }
  if (current.live) {
    return NextResponse.json(
      { error: "Onboarding is already complete for this tenant." },
      { status: 409 },
    );
  }

  try {
    switch (body.action) {
      case "add_location": {
        if (!body.name?.trim()) {
          return NextResponse.json(
            { error: "tenantId and name are required." },
            { status: 422 },
          );
        }
        // Same plan gate as /api/admin/locations (no cap bypass via signup).
        const [existing, subscription] = await Promise.all([
          driver.listLocations(tenantId),
          driver.getSubscription(tenantId),
        ]);
        const entitlements = resolveEntitlements(subscription);
        const gate = canAddLocation(entitlements, existing.length);
        if (!gate.allowed) {
          return NextResponse.json(
            { error: gate.reason, code: "plan_limit", entitlements },
            { status: 402 },
          );
        }
        const timezone = typeof body.timezone === "string" && body.timezone ? canonicalTimezone(body.timezone) : null;
        if (body.timezone != null && body.timezone !== "" && !timezone) {
          return NextResponse.json(
            { error: "timezone must be an IANA zone like America/New_York (or UTC)." },
            { status: 422 },
          );
        }
        const location = await driver.createLocation({
          tenant_id: tenantId,
          name: body.name.trim().slice(0, 120),
          address: body.address ?? null,
          timezone: timezone ?? undefined,
        });
        const onboarding = await driver.completeOnboardingStep(
          tenantId,
          "location",
        );
        return NextResponse.json({ location, onboarding }, { status: 201 });
      }

      case "import_menu": {
        await driver.importStarterMenu(tenantId);
        const onboarding = await driver.completeOnboardingStep(
          tenantId,
          "menu",
        );
        return NextResponse.json({ ok: true, onboarding });
      }

      case "go_live": {
        // New tenants start `suspended` until go-live — but a tenant the
        // PLATFORM suspended (audited tenant_suspend not followed by a
        // reactivate) must not self-activate through the wizard.
        if (await isPlatformSuspended(tenantId)) {
          return NextResponse.json(
            { error: "This account is suspended. Contact support." },
            { status: 403 },
          );
        }
        // An unclaimed business can't go public (review P2-1).
        const pendingOwner = await requireOwnerClaimed(tenantId);
        if (pendingOwner) return pendingOwner;
        const onboarding = await driver.goLive(tenantId);
        const tenant = await driver.getTenant(tenantId);
        await recordAudit({
          actor: {
            id: auth.user?.id ?? "system",
            label: auth.user?.email ?? "self-serve onboarding",
          },
          action: "tenant_go_live",
          tenantId,
          detail: `Tenant "${tenant?.name ?? tenantId}" went live.`,
        });
        return NextResponse.json({ ok: true, onboarding, tenant });
      }
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Signup action failed." },
      { status: 500 },
    );
  }
}

/**
 * claim_owner: the signed-in user named by a valid claim token becomes owner
 * of the still-ownerless tenant (D2; audit 2026-11-18 pos P1-10).
 */
async function claimOwner(request: Request, token: unknown) {
  const limited = await enforceSharedRateLimit(request, "auth");
  if (limited) return limited;
  const claim = verifyOwnerClaimToken(token);
  if (!claim) {
    return NextResponse.json(
      { error: "This link is invalid or has expired." },
      { status: 400 },
    );
  }
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "Not signed in." }, { status: 401 });
  }
  if (user.email.trim().toLowerCase() !== claim.email) {
    return NextResponse.json(
      { error: "Sign in with the email this link was sent to." },
      { status: 403 },
    );
  }
  const driver = getPosDriver();
  const tenant = await driver.getTenant(claim.tenantId);
  if (!tenant || isPlatformBlocked(tenant)) {
    return NextResponse.json({ error: "Business not found." }, { status: 404 });
  }
  const outcome = await driver.claimTenantOwner(claim.tenantId, user.id);
  if (outcome === "not_found") {
    return NextResponse.json({ error: "Business not found." }, { status: 404 });
  }
  if (outcome === "already_owned") {
    return NextResponse.json(
      { error: "This business already has an owner." },
      { status: 409 },
    );
  }
  await recordAudit({
    actor: { id: user.id, label: user.email },
    action: "membership_change",
    tenantId: claim.tenantId,
    detail: `Claimed ownership of "${tenant.name}" from the signup email link.`,
  });
  return NextResponse.json({ ok: true, tenantId: claim.tenantId });
}
