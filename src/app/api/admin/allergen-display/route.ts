/**
 * Storefront allergen display per location -- /api/admin/allergen-display (W6).
 *
 * GET  ?tenantId=&locationId= -> { setting, active, disclaimer, disclaimerVersion }
 * POST { tenantId, locationId, enabled: false } -> turn off.
 * POST { tenantId, locationId, enabled: true, acceptDisclaimer: true,
 *        disclaimerVersion } -> turn on, recording who accepted which wording
 *        and when. Refused (422) without the acceptance, or when the accepted
 *        version is not the current ALLERGEN_DISCLAIMER_VERSION.
 *
 * OWNER only: the back-office PIN gate's unlocked staff role
 * (requireAdminAccess), not the device login. Off by default. Turning ON is
 * also refused (403) unless ALLERGEN_DISPLAY_ENABLED=1: the disclaimer is
 * draft wording awaiting Snax's approval. Turning OFF always works.
 */
import { NextResponse } from "next/server";
import { getPosDriver, type PosDriver } from "@/lib/db";
import { requireAdminAccess } from "@/lib/auth/admin-gate";
import {
  ALLERGEN_DISCLAIMER,
  ALLERGEN_DISCLAIMER_VERSION,
  ALLERGEN_DISPLAY_NOT_AVAILABLE,
  allergenDisplayActive,
} from "@/lib/allergens/display";
import { allergenDisplayAvailable } from "@/lib/allergens/load";
import { readJsonBody, recordAudit } from "@/lib/security";
import type { AllergenDisplaySetting } from "@/lib/db";

export const runtime = "nodejs";

async function view(
  driver: PosDriver,
  tenantId: string,
  setting: AllergenDisplaySetting | null,
  canEdit: boolean,
) {
  let latest: { version: string; published_at: string } | null = null;
  try {
    const l = await driver.getLatestAllergens(tenantId);
    latest = l
      ? {
          version: l.publication.version,
          published_at: l.publication.published_at,
        }
      : null;
  } catch {
    latest = null;
  }
  const available = allergenDisplayAvailable();
  return {
    setting,
    /** Guests see allergens: switch on, location on, current wording accepted. */
    active: available && allergenDisplayActive(setting),
    /** The deployment allows turning it on (ALLERGEN_DISPLAY_ENABLED). */
    available,
    /** Only the owner (PIN-gate actor) may change it. */
    canEdit,
    /** The tenant's latest allergen publication, or null when it never published. */
    latestPublication: latest,
    disclaimer: ALLERGEN_DISCLAIMER,
    disclaimerVersion: ALLERGEN_DISCLAIMER_VERSION,
  };
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const auth = await requireAdminAccess(request, searchParams.get("tenantId"), {
    locationId: searchParams.get("locationId"),
    requireLocation: true,
  });
  if (!auth.ok) return auth.res;
  const driver = getPosDriver();
  const setting = await driver.getAllergenDisplay(
    auth.tenantId,
    auth.locationId as string,
  );
  return NextResponse.json(
    await view(driver, auth.tenantId, setting, auth.actor.role === "owner"),
  );
}

export async function POST(request: Request) {
  const parsed = await readJsonBody(request);
  if (!parsed.ok)
    return NextResponse.json(
      { error: parsed.error },
      { status: parsed.status },
    );
  const body = (parsed.body ?? {}) as Record<string, unknown>;
  const auth = await requireAdminAccess(
    request,
    typeof body.tenantId === "string" ? body.tenantId : null,
    {
      locationId: typeof body.locationId === "string" ? body.locationId : null,
      requireLocation: true,
    },
  );
  if (!auth.ok) return auth.res;
  // The UNLOCKED staff member's role (PIN gate), not the device login's.
  if (auth.actor.role !== "owner") {
    return NextResponse.json(
      { error: "Only the owner can change allergen display." },
      { status: 403 },
    );
  }
  if (typeof body.enabled !== "boolean") {
    return NextResponse.json(
      { error: "enabled must be true or false." },
      { status: 422 },
    );
  }
  const locationId = auth.locationId as string;
  const driver = getPosDriver();
  const label = auth.actor.staff
    ? `${auth.actor.staff.name} (${auth.user.email})`
    : auth.user.email;

  if (body.enabled) {
    // P1-1: the disclaimer is draft wording; nobody turns display on until the
    // deployment allows it. Turning OFF always works.
    if (!allergenDisplayAvailable()) {
      return NextResponse.json(
        {
          error: ALLERGEN_DISPLAY_NOT_AVAILABLE,
          code: "allergen_display_unavailable",
        },
        { status: 403 },
      );
    }
    if (body.acceptDisclaimer !== true) {
      return NextResponse.json(
        { error: "Accept the allergen disclaimer to turn this on." },
        { status: 422 },
      );
    }
    if (body.disclaimerVersion !== ALLERGEN_DISCLAIMER_VERSION) {
      return NextResponse.json(
        {
          error:
            "The disclaimer wording changed. Reload and accept the current wording.",
        },
        { status: 422 },
      );
    }
  }

  const setting = await driver.setAllergenDisplay(
    auth.tenantId,
    locationId,
    body.enabled
      ? {
          enabled: true,
          acceptance: {
            disclaimer_version: ALLERGEN_DISCLAIMER_VERSION,
            accepted_at: new Date().toISOString(),
            accepted_by_user_id: auth.user.id,
            accepted_by_staff_id: auth.actor.staff?.id ?? null,
            accepted_by_label: label,
          },
        }
      : { enabled: false },
  );
  await recordAudit({
    actor: { id: auth.user.id, label },
    action: "allergen_display_change",
    tenantId: auth.tenantId,
    detail: body.enabled
      ? `Allergen display ON for location ${locationId}; disclaimer ${ALLERGEN_DISCLAIMER_VERSION} accepted.`
      : `Allergen display OFF for location ${locationId}.`,
  });
  return NextResponse.json(await view(driver, auth.tenantId, setting, true));
}
