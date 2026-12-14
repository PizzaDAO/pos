/**
 * Who is acting at the till, and manager PIN approval (server-only).
 *
 * The ACTOR of a refund / void / comp is the active (PIN-switched) staff member
 * (see `effectiveTerminalRole`), else the device login's role when the tenant
 * has no staff PINs. Above the location threshold a non-manager needs an
 * owner/manager to approve: the request carries `approval: { staffId, pin }`,
 * verified through `attemptStaffPin` with the same budgets as every staff PIN
 * (device, location and per-staff lockout, each counted before the check). The approval is per request:
 * it opens no session and changes nobody's active staff.
 */
import { NextResponse } from "next/server";
import { getPosDriver, type MembershipRole, type Staff } from "@/lib/db";
import type { SessionUser } from "@/lib/auth/session";
import { requireTenantRole } from "@/lib/auth/api";
import { effectiveTerminalRole, requiresPinStaff } from "@/lib/auth/active-staff";
import { sessionRoleIn } from "@/lib/auth/tenant-guard";
import { requireAdminRole } from "@/lib/auth/admin-gate";
import { isValidPinFormat } from "@/lib/auth/pin";
import { attemptStaffPin } from "@/lib/auth/pin-attempt";
import type { AdjustmentKind, AdjustmentPolicy } from "@/lib/db/adjustment-types";
import { isManagerRole, needsApproval, resolvePolicy, thresholdFor } from "./policy";

export interface TillActor {
  user: SessionUser;
  role: MembershipRole;
  /** The PIN-switched staff member, when there is one. */
  staff: Staff | null;
}

/**
 * Where an adjustment comes from: the till (the PIN-switched staff member acts)
 * or the back office's "Orders" view (pos.md P1-6), where the actor is the
 * owner/manager who unlocked /admin with their PIN (see admin-gate).
 */
export type ActorSource = "till" | "admin";

/** Resolve the acting till user (owner | manager | cashier) for a tenant. */
export async function resolveTillActor(
  request: Request,
  tenantId: string,
  source: ActorSource = "till",
): Promise<{ ok: true; actor: TillActor } | { ok: false; res: NextResponse }> {
  if (source === "admin") return resolveAdminActor(request, tenantId);
  const auth = await requireTenantRole(tenantId, ["owner", "manager", "cashier"]);
  if (!auth.ok) return auth;
  const active = await effectiveTerminalRole(request, {
    tenantId,
    role: sessionRoleIn(auth.user, tenantId) ?? "cashier",
    user: auth.user,
  });
  if (!active.role || active.role === "kitchen") {
    return {
      ok: false,
      res: NextResponse.json(
        { error: "Switch in with your staff PIN first.", code: "staff_required" },
        { status: 403 },
      ),
    };
  }
  return { ok: true, actor: { user: auth.user, role: active.role, staff: active.staff } };
}

/**
 * The back office's actor: an owner|manager device session of the tenant AND,
 * in real mode once PINs are in use, a live owner/manager PIN unlock
 * (`requireAdminRole`, the same gate as every /api/admin route). The unlocked
 * staff member acts; with no gate in force the device login's role does, and
 * only an owner or manager may — except when the tenant uses staff PINs at the
 * till (cashier PINs only, no owner/manager PIN yet): then the back-office gate
 * is off but a device session alone would be weaker than the till, so the
 * request is refused (refund at the till, or set an owner/manager PIN).
 */
async function resolveAdminActor(
  request: Request,
  tenantId: string,
): Promise<{ ok: true; actor: TillActor } | { ok: false; res: NextResponse }> {
  const auth = await requireAdminRole(request, tenantId, ["owner", "manager"]);
  if (!auth.ok) return auth;
  if (!auth.actor.gated && (await requiresPinStaff(tenantId))) {
    return {
      ok: false,
      res: NextResponse.json(
        {
          error:
            "Refund at the till with your staff PIN, or set an owner or manager PIN to refund from the back office.",
          code: "staff_pin_required",
        },
        { status: 403 },
      ),
    };
  }
  const role = auth.actor.role;
  if (role !== "owner" && role !== "manager") {
    return {
      ok: false,
      res: NextResponse.json(
        { error: "Only an owner or manager can refund from the back office.", code: "manager_required" },
        { status: 403 },
      ),
    };
  }
  return { ok: true, actor: { user: auth.user, role, staff: auth.actor.staff } };
}

/**
 * A staff member scoped to some locations (`location_ids` non-empty) may only
 * act on orders of those locations; empty = every location. Null when allowed.
 */
export function actorLocationDenied(actor: TillActor, locationId: string): NextResponse | null {
  const ids = actor.staff?.location_ids;
  if (!ids?.length || ids.includes(locationId)) return null;
  return NextResponse.json(
    { error: "You don't work at this order's location.", code: "location_forbidden" },
    { status: 403 },
  );
}

/** `approval` as sent by the till (validated here). */
export interface ApprovalInput {
  staffId: string;
  pin: string;
}

export function parseApproval(raw: unknown): ApprovalInput | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.staffId !== "string" || !r.staffId || r.staffId.length > 64) return null;
  if (!isValidPinFormat(r.pin)) return null;
  return { staffId: r.staffId, pin: r.pin as string };
}

export async function loadPolicy(tenantId: string, locationId: string): Promise<AdjustmentPolicy> {
  const settings = await getPosDriver().getStoreSettings(tenantId, locationId);
  return resolvePolicy(settings.adjustment_policy);
}

export type ApprovalOutcome =
  | { ok: true; approver: Staff | null }
  | { ok: false; res: NextResponse };

/**
 * Enforce the policy for one action. Returns the approving manager (null when
 * none was needed), or the response to send: 403 `approval_required` (the till
 * asks for a manager PIN and resends), 401 `approval_pin_incorrect`, 423 locked.
 */
export async function authorizeAdjustment(input: {
  request: Request;
  tenantId: string;
  /** The order's location: the approving manager must work there. */
  locationId: string;
  actor: TillActor;
  policy: AdjustmentPolicy;
  kind: AdjustmentKind;
  amountCents: number;
  fired?: boolean;
  approval: ApprovalInput | null;
}): Promise<ApprovalOutcome> {
  const required = needsApproval({
    policy: input.policy,
    kind: input.kind,
    amountCents: input.amountCents,
    role: input.actor.role,
    fired: input.fired,
  });
  if (!required) return { ok: true, approver: null };
  const threshold = thresholdFor(input.policy, input.kind);
  if (!input.approval) {
    return {
      ok: false,
      res: NextResponse.json(
        {
          error: "A manager must approve this.",
          code: "approval_required",
          amountCents: input.amountCents,
          thresholdCents: threshold,
        },
        { status: 403 },
      ),
    };
  }
  const incorrect = () =>
    NextResponse.json(
      { error: "Manager PIN incorrect.", code: "approval_pin_incorrect" },
      { status: 401 },
    );
  // The same brute-force budgets as every staff PIN (device, location, staff).
  const attempt = await attemptStaffPin({
    request: input.request,
    user: input.actor.user,
    tenantIds: [input.tenantId],
    staffId: input.approval.staffId,
    pin: input.approval.pin,
    locationId: input.locationId,
    roles: ["owner", "manager"],
    context: "Refund / void / comp approval",
  });
  if (!attempt.ok) {
    if (attempt.res.status === 423) {
      const body = (await attempt.res.json().catch(() => ({}))) as { lockedUntil?: string };
      return {
        ok: false,
        res: NextResponse.json(
          {
            error: "Too many incorrect PINs. Try again later.",
            code: "approval_locked",
            lockedUntil: body.lockedUntil ?? null,
          },
          { status: 423 },
        ),
      };
    }
    return { ok: false, res: incorrect() };
  }
  const staff = attempt.staff;
  if (!isManagerRole(staff.role)) return { ok: false, res: incorrect() };
  // A manager scoped to other locations cannot approve here (empty = all).
  if (staff.location_ids?.length && !staff.location_ids.includes(input.locationId)) {
    return { ok: false, res: incorrect() };
  }
  return { ok: true, approver: { ...staff, pin_hash: undefined } };
}
