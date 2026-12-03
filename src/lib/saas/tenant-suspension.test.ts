/**
 * Platform suspension stops a tenant's storefront and till — audit 2026-11-18
 * pos P1-8 (security-pos.md M4).
 *
 * Suspending a tenant from /platform used to change nothing a customer or a
 * cashier could see: the storefront kept taking orders and the till kept
 * selling. Now:
 *   - storefront resolution (by slug pair, legacy slug, and the storefront
 *     page's driver lookup) 404s for a platform-suspended or cancelled tenant;
 *   - order intake refuses it;
 *   - the session drops memberships of a blocked tenant, so every tenant guard
 *     (till, KDS, admin) refuses.
 * A tenant still in self-serve onboarding (suspended, not by the platform) is
 * not blocked by this.
 */
import { afterEach, describe, expect, it } from "vitest";
import { DEMO_TENANT_ID, getPosDriver, type Tenant } from "@/lib/db";
import {
  resolveLegacyShopSlug,
  resolveStorefrontLocation,
} from "@/lib/shop/resolve-location";
import { getCurrentUser } from "@/lib/auth/session";
import { requireTenantRole } from "@/lib/auth/api";
import { POST as shopOrder } from "@/app/api/shop/orders/route";
import { isPlatformBlocked } from "./tenant-status";

const driver = getPosDriver();

afterEach(async () => {
  await driver.setTenantStatus(DEMO_TENANT_ID, "active", { byPlatform: true });
});

describe("isPlatformBlocked", () => {
  const t = (status: Tenant["status"], byPlatform?: boolean) =>
    ({ status, suspended_by_platform: byPlatform }) as Tenant;
  it("blocks a platform suspension and a cancellation, not onboarding", () => {
    expect(isPlatformBlocked(t("active"))).toBe(false);
    expect(isPlatformBlocked(t("suspended", false))).toBe(false);
    expect(isPlatformBlocked(t("suspended", true))).toBe(true);
    expect(isPlatformBlocked(t("cancelled"))).toBe(true);
    expect(isPlatformBlocked(null)).toBe(true);
  });
});

describe("storefront refuses a platform-suspended tenant", () => {
  it("resolves while active, 404s once suspended (slug pair + legacy slug)", async () => {
    const tenant = (await driver.getTenant(DEMO_TENANT_ID))!;
    const pair = { tenantSlug: tenant.slug, locationSlug: "tonys-uptown" };
    expect((await resolveStorefrontLocation(pair)).ok).toBe(true);
    expect(
      (await resolveStorefrontLocation({ locationSlug: "tonys-uptown" })).ok,
    ).toBe(true);
    expect((await resolveLegacyShopSlug(tenant.slug)).kind).not.toBe("none");

    await driver.setTenantStatus(DEMO_TENANT_ID, "suspended", {
      byPlatform: true,
    });

    const res = await resolveStorefrontLocation(pair);
    expect(res).toMatchObject({ ok: false, status: 404 });
    expect(
      await resolveStorefrontLocation({ locationSlug: "tonys-uptown" }),
    ).toMatchObject({ ok: false, status: 404 });
    // The storefront page's own lookup.
    expect(
      await driver.getLocationBySlugs(tenant.slug, "tonys-uptown"),
    ).toBeNull();
    expect(await driver.listLocationsBySlug("tonys-uptown")).toEqual([]);
    expect((await resolveLegacyShopSlug(tenant.slug)).kind).toBe("none");
  });

  it("order intake 404s for a suspended tenant", async () => {
    const tenant = (await driver.getTenant(DEMO_TENANT_ID))!;
    await driver.setTenantStatus(DEMO_TENANT_ID, "suspended", {
      byPlatform: true,
    });
    const res = await shopOrder(
      new Request("http://localhost/api/shop/orders", {
        method: "POST",
        body: JSON.stringify({
          id: "7b0d7a52-6a43-4c55-8f0e-3f7c2b9d8a11",
          tenantSlug: tenant.slug,
          locationSlug: "tonys-uptown",
          items: [],
          fulfillmentType: "pickup",
          scheduledFor: "asap",
          customer: { email: "x@example.com" },
        }),
      }),
    );
    expect(res.status).toBe(404);
  });

  it("a cancelled tenant is refused too", async () => {
    const tenant = (await driver.getTenant(DEMO_TENANT_ID))!;
    await driver.setTenantStatus(DEMO_TENANT_ID, "cancelled");
    expect(
      await resolveStorefrontLocation({
        tenantSlug: tenant.slug,
        locationSlug: "tonys-uptown",
      }),
    ).toMatchObject({ ok: false, status: 404 });
  });
});

describe("till and back office refuse a platform-suspended tenant", () => {
  it("the session drops the suspended tenant's membership; guards 403", async () => {
    const before = await getCurrentUser();
    expect(
      before?.memberships.some((m) => m.tenant_id === DEMO_TENANT_ID),
    ).toBe(true);
    expect(
      (await requireTenantRole(DEMO_TENANT_ID, ["owner", "cashier"])).ok,
    ).toBe(true);

    await driver.setTenantStatus(DEMO_TENANT_ID, "suspended", {
      byPlatform: true,
    });

    const after = await getCurrentUser();
    expect(after?.memberships.some((m) => m.tenant_id === DEMO_TENANT_ID)).toBe(
      false,
    );
    const denied = await requireTenantRole(DEMO_TENANT_ID, [
      "owner",
      "cashier",
    ]);
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.res.status).toBe(403);
  });

  it("an onboarding tenant (suspended, not by the platform) keeps its access", async () => {
    await driver.setTenantStatus(DEMO_TENANT_ID, "suspended");
    const user = await getCurrentUser();
    expect(user?.memberships.some((m) => m.tenant_id === DEMO_TENANT_ID)).toBe(
      true,
    );
  });
});
