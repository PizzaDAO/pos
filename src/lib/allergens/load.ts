/**
 * Server side of the allergen display: the `allergens` field of a menu payload
 * (the storefront and the till's /api/menu). Undefined, so the JSON has no
 * allergen field at all, unless ALL of:
 *   - the deployment allows it (ALLERGEN_DISPLAY_ENABLED=1: a kill switch, off
 *     until Snax approves the disclaimer wording);
 *   - the location's display is on with the current disclaimer accepted;
 *   - a publication of this tenant applies to the location.
 * Any read failure also yields undefined: fail closed, never a broken menu.
 *
 * Two steps so callers can start the setting read alongside the menu read:
 *   readAllergenDisplay(...) inside their Promise.all, then menuAllergens(...).
 */
import type { AllergenDisplaySetting, Menu, PosDriver } from "@/lib/db";
import {
  allergenDisplayActive,
  buildMenuAllergens,
  type MenuAllergens,
} from "./display";

/**
 * Deployment switch for turning allergen display ON (and for showing it at
 * all). Off by default: the disclaimer is draft wording awaiting approval.
 * Turning a location OFF always works.
 */
export function allergenDisplayAvailable(): boolean {
  return process.env.ALLERGEN_DISPLAY_ENABLED === "1";
}

/** The location's setting, or null when unavailable / unset / unreadable. */
export async function readAllergenDisplay(
  driver: Pick<PosDriver, "getAllergenDisplay">,
  tenantId: string,
  locationId: string,
): Promise<AllergenDisplaySetting | null> {
  if (!allergenDisplayAvailable()) return null;
  try {
    return await driver.getAllergenDisplay(tenantId, locationId);
  } catch (err) {
    console.error("[allergens] display setting read failed; showing none", err);
    return null;
  }
}

/** The payload field for a location whose setting was read with readAllergenDisplay. */
export async function menuAllergens(
  driver: Pick<PosDriver, "getLatestAllergens">,
  tenantId: string,
  locationId: string,
  menu: Menu,
  setting: AllergenDisplaySetting | null,
): Promise<MenuAllergens | undefined> {
  if (!allergenDisplayAvailable() || !allergenDisplayActive(setting))
    return undefined;
  if (setting!.tenant_id !== tenantId || setting!.location_id !== locationId)
    return undefined;
  try {
    const latest = await driver.getLatestAllergens(tenantId);
    if (latest && latest.publication.tenant_id !== tenantId) return undefined;
    return buildMenuAllergens(menu, latest, locationId) ?? undefined;
  } catch (err) {
    console.error("[allergens] publication read failed; showing none", err);
    return undefined;
  }
}

/** Both steps at once (when there is nothing to run alongside). */
export async function loadMenuAllergens(
  driver: Pick<PosDriver, "getAllergenDisplay" | "getLatestAllergens">,
  tenantId: string,
  locationId: string,
  menu: Menu,
): Promise<MenuAllergens | undefined> {
  const setting = await readAllergenDisplay(driver, tenantId, locationId);
  return menuAllergens(driver, tenantId, locationId, menu, setting);
}
