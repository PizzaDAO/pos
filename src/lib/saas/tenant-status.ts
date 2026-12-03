/**
 * Platform suspension (audit 2026-11-18 pos P1-8, security-pos.md M4).
 *
 * A tenant is BLOCKED when the platform suspended it (`suspended` with the
 * explicit `suspended_by_platform` flag) or it was cancelled. A blocked tenant's
 * storefront does not resolve and its memberships do not count in a session,
 * so the till, KDS and back office refuse it too.
 *
 * Self-serve tenants are also `suspended` until go-live, but with the flag
 * false: those are NOT blocked here (the signup wizard and the owner still need
 * them while onboarding).
 *
 * Pure except {@link withoutBlockedTenants}; no env.
 */
import type { Membership, PosDriver, Tenant } from "@/lib/db";

export function isPlatformBlocked(
  tenant: Pick<Tenant, "status" | "suspended_by_platform"> | null | undefined,
): boolean {
  if (!tenant) return true;
  if (tenant.status === "cancelled") return true;
  return tenant.status === "suspended" && tenant.suspended_by_platform === true;
}

/** Drop memberships whose tenant is platform-blocked (or no longer exists). */
export async function withoutBlockedTenants(
  driver: Pick<PosDriver, "getTenant">,
  memberships: Membership[],
): Promise<Membership[]> {
  if (memberships.length === 0) return memberships;
  const ids = [...new Set(memberships.map((m) => m.tenant_id))];
  const tenants = await Promise.all(ids.map((id) => driver.getTenant(id)));
  const blocked = new Set(ids.filter((_, i) => isPlatformBlocked(tenants[i])));
  return blocked.size === 0
    ? memberships
    : memberships.filter((m) => !blocked.has(m.tenant_id));
}
