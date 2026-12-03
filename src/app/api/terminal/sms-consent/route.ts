/**
 * In-person SMS marketing opt-in at the till — POST /api/terminal/sms-consent
 *
 * Body: `{ tenantId?, phone, disclosureVersion, agreed: true }`.
 *
 * The staff member who heard the customer agree is the PIN-switched ACTIVE
 * staff member (server-verified cookie + live session row, see
 * src/lib/auth/active-staff.ts). With no one switched in the request is refused
 * (403): unlike money actions there is NO fallback to the device login, since
 * guests only trusts an opt-in that names a staff member (TCPA proof). The
 * consent is stored on the customer and reaches guests on the customer event;
 * see src/lib/till/sms-consent.ts.
 */
import { NextResponse } from "next/server";
import { getActiveStaff } from "@/lib/auth/active-staff";
import { requireTenantAccess } from "@/lib/auth/tenant-guard";
import { enforceRateLimit, readJsonBody, recordAudit } from "@/lib/security";
import {
  TILL_SMS_DISCLOSURE,
  recordInPersonSmsOptIn,
} from "@/lib/till/sms-consent";

export const runtime = "nodejs";

const ERRORS = {
  STAFF_REQUIRED: {
    status: 403,
    error: "Switch in a staff member (PIN) to record a text opt-in.",
  },
  INVALID_PHONE: { status: 422, error: "Enter a valid mobile number." },
  NEWER_ON_FILE: {
    status: 409,
    error: "A newer text preference is already on file for this number.",
  },
  DISCLOSURE_MISMATCH: {
    status: 409,
    error: "The opt-in wording changed. Reload the till and read it again.",
  },
} as const;

export async function POST(request: Request) {
  const limited = enforceRateLimit(request, "orders");
  if (limited) return limited;
  const parsed = await readJsonBody(request);
  if (!parsed.ok) {
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status },
    );
  }
  const b = (parsed.body ?? {}) as Record<string, unknown>;
  if (
    typeof b.phone !== "string" ||
    !b.phone.trim() ||
    b.phone.length > 32 ||
    typeof b.disclosureVersion !== "string" ||
    b.agreed !== true ||
    (b.tenantId !== undefined && typeof b.tenantId !== "string")
  ) {
    return NextResponse.json(
      { error: "Malformed opt-in payload." },
      { status: 422 },
    );
  }

  const auth = await requireTenantAccess(
    (b.tenantId as string | undefined) ?? null,
    "terminal",
  );
  if (!auth.ok) return auth.res;

  const staff = await getActiveStaff(request, auth.tenantId, auth.user.id);
  const res = await recordInPersonSmsOptIn({
    tenantId: auth.tenantId,
    staff,
    phone: b.phone,
    disclosureVersion: b.disclosureVersion,
  });
  if (!res.ok) {
    const e = ERRORS[res.code];
    return NextResponse.json(
      { error: e.error, code: res.code },
      { status: e.status },
    );
  }
  // Who took it, the number's last 4 and the wording: the till's own trail
  // (the consent itself, with the full evidence, is on the customer row).
  await recordAudit({
    actor: { id: auth.user.id, label: auth.user.email },
    action: "sms_opt_in",
    tenantId: auth.tenantId,
    detail: `In-person SMS opt-in recorded by staff ${staff!.id} (${staff!.name}); phone ending ${res.phoneLast4}; disclosure ${TILL_SMS_DISCLOSURE.version}.`,
  });
  return NextResponse.json({ ok: true, recordedBy: staff!.name });
}
