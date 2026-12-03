/**
 * W6 storefront allergens: the owner-only switch with disclaimer acceptance,
 * and what /api/shop/location and the till's /api/menu carry with it off / on.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEMO_LOCATION_DOWNTOWN_ID as LOCATION,
  DEMO_LOCATION_UPTOWN_ID as UPTOWN,
  DEMO_TENANT_ID as TENANT,
  getPosDriver,
  type MenuItemDetail,
} from "@/lib/db";
import { resetMockAllergens } from "@/lib/db/mock";
import {
  ALLERGEN_DISCLAIMER,
  ALLERGEN_DISCLAIMER_VERSION,
  ALLERGEN_DISPLAY_NOT_AVAILABLE,
} from "@/lib/allergens/display";
import { loadMenuAllergens } from "@/lib/allergens/load";
import {
  getStorefrontLocation,
  loadStorefrontPayload,
} from "@/lib/shop/storefront-payload";

const gate = vi.hoisted(() => ({ role: "owner" as string | null, ok: true }));
vi.mock("@/lib/auth/admin-gate", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth/admin-gate")>()),
  requireAdminAccess: async (
    _req: Request,
    tenantId: string | null,
    opts?: { locationId?: string | null },
  ) => {
    if (!gate.ok) {
      const { NextResponse } = await import("next/server");
      return {
        ok: false,
        res: NextResponse.json(
          { error: "admin_pin_required" },
          { status: 401 },
        ),
      };
    }
    return {
      ok: true,
      tenantId,
      locationId: opts?.locationId ?? null,
      role: "owner",
      user: { id: "device-1", email: "till@example.com", memberships: [] },
      actor: {
        role: gate.role,
        staff: { id: "staff-owner", name: "Tony" },
        gated: true,
        expiresAt: null,
      },
    };
  },
}));

const recordAudit = vi.fn();
vi.mock("@/lib/security", async (orig) => ({
  ...(await orig<typeof import("@/lib/security")>()),
  recordAudit: (...a: unknown[]) => recordAudit(...a),
}));

import { GET, POST } from "./route";
import { GET as shopLocationGET } from "@/app/api/shop/location/route";
import { GET as menuGET } from "@/app/api/menu/route";

function post(body: Record<string, unknown>) {
  return POST(
    new Request("http://localhost/api/admin/allergen-display", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

const turnOn = () =>
  post({
    tenantId: TENANT,
    locationId: LOCATION,
    enabled: true,
    acceptDisclaimer: true,
    disclaimerVersion: ALLERGEN_DISCLAIMER_VERSION,
  });

async function shopJson(slug = "tonys-downtown") {
  const res = await shopLocationGET(
    new Request(
      `http://localhost/api/shop/location?tenant=tonys-pizza&location=${slug}`,
    ),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown> & {
    allergens?: {
      items: Record<string, unknown>;
      sizes: Record<string, unknown>;
      modifiers: Record<string, unknown>;
      version: string;
    };
  };
}

async function itemWithSizesAndMods(): Promise<MenuItemDetail> {
  const menu = await getPosDriver().getMenu(TENANT, LOCATION);
  const item = menu.categories
    .flatMap((c) => c.items)
    .find(
      (i) =>
        i.sizes.length > 1 &&
        i.modifierGroups.some((g) => g.modifiers.length > 0),
    );
  if (!item) throw new Error("seed has no item with sizes and modifiers");
  return item;
}

async function publish(
  version: string,
  item: MenuItemDetail,
  locationIds: string[] | null = null,
) {
  const mod = item.modifierGroups.find((g) => g.modifiers.length > 0)!
    .modifiers[0]!;
  const res = await getPosDriver().publishAllergens(TENANT, {
    version,
    payload_hash: `hash-${version}-aaaaaaaa`,
    location_ids: locationIds,
    published_by: "backofhouse",
    rows: [
      {
        target_type: "item",
        target_id: item.id,
        contains: ["wheat", version === "v1" ? "fish" : "milk"],
        may_contain: [],
        tags: ["vegetarian"],
      },
      {
        target_type: "size",
        target_id: item.sizes[1]!.id,
        contains: ["wheat", "milk", "eggs"],
        may_contain: [],
        tags: [],
      },
      {
        target_type: "modifier",
        target_id: mod.id,
        contains: ["soy"],
        may_contain: ["sesame"],
        tags: [],
      },
    ],
  });
  expect(res.outcome).toBe("ok");
  return mod;
}

beforeEach(() => {
  vi.unstubAllEnvs();
  // Most tests exercise the toggle as it will work once Snax approves the
  // disclaimer; the deployment switch itself is tested below.
  vi.stubEnv("ALLERGEN_DISPLAY_ENABLED", "1");
  resetMockAllergens();
  recordAudit.mockReset();
  gate.role = "owner";
  gate.ok = true;
});

describe("POST /api/admin/allergen-display", () => {
  it("is off by default, and GET returns the fixed disclaimer", async () => {
    const res = await GET(
      new Request(
        `http://localhost/api/admin/allergen-display?tenantId=${TENANT}&locationId=${LOCATION}`,
      ),
    );
    expect(await res.json()).toEqual({
      setting: null,
      active: false,
      available: true,
      canEdit: true,
      latestPublication: null,
      disclaimer: ALLERGEN_DISCLAIMER,
      disclaimerVersion: ALLERGEN_DISCLAIMER_VERSION,
    });
  });

  it("GET tells a manager they cannot edit, and reports the latest publication", async () => {
    await publish("v1", await itemWithSizesAndMods());
    gate.role = "manager";
    const body = await (
      await GET(
        new Request(
          `http://localhost/api/admin/allergen-display?tenantId=${TENANT}&locationId=${LOCATION}`,
        ),
      )
    ).json();
    expect(body.canEdit).toBe(false);
    expect(body.latestPublication).toMatchObject({ version: "v1" });
  });

  it("P1-1: without ALLERGEN_DISPLAY_ENABLED nobody can turn it on (403), but off always works", async () => {
    await publish("v1", await itemWithSizesAndMods());
    expect((await turnOn()).status).toBe(200); // an earlier "on" (flag was set)
    vi.stubEnv("ALLERGEN_DISPLAY_ENABLED", "");
    const res = await turnOn();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(ALLERGEN_DISPLAY_NOT_AVAILABLE);
    const get = await (
      await GET(
        new Request(
          `http://localhost/api/admin/allergen-display?tenantId=${TENANT}&locationId=${LOCATION}`,
        ),
      )
    ).json();
    expect(get).toMatchObject({ available: false, active: false });
    // The switch is also a kill switch: nothing reaches guests or the till.
    expect("allergens" in (await shopJson())).toBe(false);
    const off = await post({
      tenantId: TENANT,
      locationId: LOCATION,
      enabled: false,
    });
    expect(off.status).toBe(200);
    expect((await off.json()).setting.enabled).toBe(false);
  });

  it("a manager cannot turn it on", async () => {
    gate.role = "manager";
    expect((await turnOn()).status).toBe(403);
    expect(
      await getPosDriver().getAllergenDisplay(TENANT, LOCATION),
    ).toBeNull();
  });

  it("the back-office gate is enforced", async () => {
    gate.ok = false;
    expect((await turnOn()).status).toBe(401);
  });

  it("cannot be turned on without accepting the current disclaimer", async () => {
    const base = { tenantId: TENANT, locationId: LOCATION, enabled: true };
    expect((await post(base)).status).toBe(422);
    expect((await post({ ...base, acceptDisclaimer: true })).status).toBe(422);
    expect(
      (
        await post({
          ...base,
          acceptDisclaimer: true,
          disclaimerVersion: "d1-00000000",
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await post({
          ...base,
          acceptDisclaimer: "yes",
          disclaimerVersion: ALLERGEN_DISCLAIMER_VERSION,
        })
      ).status,
    ).toBe(422);
    expect(
      (await post({ tenantId: TENANT, locationId: LOCATION })).status,
    ).toBe(422);
    expect(
      await getPosDriver().getAllergenDisplay(TENANT, LOCATION),
    ).toBeNull();
  });

  it("an owner turns it on, recording who accepted which wording and when; off keeps the record", async () => {
    const res = await turnOn();
    expect(res.status).toBe(200);
    const on = await res.json();
    expect(on.active).toBe(true);
    expect(on.setting).toMatchObject({
      enabled: true,
      disclaimer_version: ALLERGEN_DISCLAIMER_VERSION,
      accepted_by_user_id: "device-1",
      accepted_by_staff_id: "staff-owner",
      accepted_by_label: "Tony (till@example.com)",
    });
    expect(Date.parse(on.setting.accepted_at)).not.toBeNaN();
    expect(recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "allergen_display_change",
        tenantId: TENANT,
      }),
    );

    const off = await (
      await post({ tenantId: TENANT, locationId: LOCATION, enabled: false })
    ).json();
    expect(off.active).toBe(false);
    expect(off.setting).toMatchObject({
      enabled: false,
      accepted_by_label: "Tony (till@example.com)",
      accepted_at: on.setting.accepted_at,
    });
  });
});

describe("menu payloads", () => {
  it("off: the storefront and till JSON have no allergen fields, even with a publication", async () => {
    await publish("v1", await itemWithSizesAndMods());
    const shop = await shopJson();
    expect("allergens" in shop).toBe(false);
    expect(JSON.stringify(shop)).not.toMatch(/may_contain|allergen/i);
    const till = await (
      await menuGET(
        new Request(
          `http://localhost/api/menu?tenantId=${TENANT}&locationId=${LOCATION}`,
        ),
      )
    ).json();
    expect("allergens" in till).toBe(false);
  });

  it("on: the latest publication only, size and modifier rows included, no tags", async () => {
    const item = await itemWithSizesAndMods();
    await publish("v1", item);
    const mod = await publish("v2", item);
    await turnOn();
    const shop = await shopJson();
    expect(shop.allergens!.version).toBe("v2");
    expect(shop.allergens!.items[item.id]).toEqual({
      contains: ["wheat", "milk"],
      may_contain: [],
    });
    expect(shop.allergens!.sizes[item.sizes[1]!.id]).toEqual({
      contains: ["wheat", "milk", "eggs"],
      may_contain: [],
    });
    expect(shop.allergens!.modifiers[mod.id]).toEqual({
      contains: ["soy"],
      may_contain: ["sesame"],
    });
    expect(JSON.stringify(shop.allergens)).not.toMatch(/fish|vegetarian/);
    const till = await (
      await menuGET(
        new Request(
          `http://localhost/api/menu?tenantId=${TENANT}&locationId=${LOCATION}`,
        ),
      )
    ).json();
    expect(till.allergens.version).toBe("v2");
  });

  it("the server-rendered storefront payload carries allergens when on (same as the API)", async () => {
    const item = await itemWithSizesAndMods();
    await publish("v1", item);
    const location = (await getStorefrontLocation(
      "tonys-pizza",
      "tonys-downtown",
    ))!;
    expect("allergens" in (await loadStorefrontPayload(location))).toBe(false);
    await turnOn();
    const ssr = await loadStorefrontPayload(location);
    expect(ssr.allergens!.version).toBe("v1");
    expect(ssr.allergens!.items[item.id]).toEqual({
      contains: ["wheat", "fish"],
      may_contain: [],
    });
    expect(await shopJson()).toEqual(JSON.parse(JSON.stringify(ssr)));
  });

  it("per location: another location of the tenant stays off", async () => {
    await publish("v1", await itemWithSizesAndMods());
    await turnOn();
    expect("allergens" in (await shopJson("tonys-uptown"))).toBe(false);
  });

  it("a publication limited to another location is not shown here", async () => {
    await publish("v1", await itemWithSizesAndMods(), [UPTOWN]);
    await turnOn();
    expect("allergens" in (await shopJson())).toBe(false);
  });

  it("a stale acceptance (wording changed since) counts as off", async () => {
    await publish("v1", await itemWithSizesAndMods());
    await getPosDriver().setAllergenDisplay(TENANT, LOCATION, {
      enabled: true,
      acceptance: {
        disclaimer_version: "d1-00000000",
        accepted_at: new Date().toISOString(),
        accepted_by_user_id: "u",
        accepted_by_staff_id: null,
        accepted_by_label: "old",
      },
    });
    expect("allergens" in (await shopJson())).toBe(false);
  });

  it("the loader never uses another tenant's publication and fails closed on errors", async () => {
    const menu = await getPosDriver().getMenu(TENANT, LOCATION);
    const on = {
      enabled: true,
      disclaimer_version: ALLERGEN_DISCLAIMER_VERSION,
    } as never;
    const foreign = {
      getAllergenDisplay: async () => on,
      getLatestAllergens: async () => ({
        publication: {
          id: "p",
          tenant_id: "someone-else",
          version: "x",
          payload_hash: "h",
          location_ids: null,
          row_count: 0,
          published_by: null,
          published_at: "2026-01-01T00:00:00Z",
        },
        rows: [],
      }),
    };
    expect(
      await loadMenuAllergens(foreign, TENANT, LOCATION, menu),
    ).toBeUndefined();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      getAllergenDisplay: async () => {
        throw new Error('relation "location_allergen_display" does not exist');
      },
      getLatestAllergens: async () => null,
    };
    expect(
      await loadMenuAllergens(broken, TENANT, LOCATION, menu),
    ).toBeUndefined();
    spy.mockRestore();
  });
});
