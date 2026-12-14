/**
 * W1 (audit P2-7): the storefront's first HTML already has the menu and the
 * open/closed line, from the server-loaded payload, so there is no client
 * waterfall through GET /api/shop/location before anything shows.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getPosDriver } from "@/lib/db";
import {
  getStorefrontLocation,
  loadStorefrontPayload,
} from "@/lib/shop/storefront-payload";
import { GET as shopLocationGET } from "@/app/api/shop/location/route";
import { ShopClient } from "./components/shop-client";

const store = { tenantSlug: "tonys-pizza", locationSlug: "tonys-uptown" };

async function render(at: Date) {
  const location = await getStorefrontLocation(
    store.tenantSlug,
    store.locationSlug,
  );
  expect(location).not.toBeNull();
  const initialShop = await loadStorefrontPayload(location!);
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const html = renderToString(
    createElement(
      QueryClientProvider,
      { client: new QueryClient() },
      createElement(ShopClient, {
        store,
        locationName: location!.name,
        initialShop,
        renderedAt: at.getTime(),
      }),
    ),
  );
  expect(fetchSpy).not.toHaveBeenCalled();
  return { html, initialShop };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("storefront server render", () => {
  it("contains the menu (category tabs and the first category's items) and no skeleton", async () => {
    // Wed 2026-06-03 12:00 EDT: the seeded store (11:00-22:00 ET) is open.
    const { html, initialShop } = await render(
      new Date("2026-06-03T16:00:00Z"),
    );
    // The menu shows one category at a time (tabs); the first is open.
    const [first, ...rest] = initialShop.menu.categories;
    const names = [
      ...first!.items.map((i) => i.name),
      ...rest.map((c) => c.name),
    ];
    expect(first!.items.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(html).toContain(name.replace(/'/g, "&#x27;"));
    }
    expect(html).not.toContain("Loading menu");
    expect(html).toContain("Open until 10 pm");
    expect(html).not.toContain('data-testid="store-closed-banner"');
  });

  it("shows the closed state and the next opening at a closed time", async () => {
    // Wed 2026-06-03 08:00 EDT: closed, opens 11 am.
    const { html } = await render(new Date("2026-06-03T12:00:00Z"));
    expect(html).toContain("Closed, opens 11 am");
    expect(html).toContain('data-testid="store-closed-banner"');
  });

  it("the API route serves the same payload as the page", async () => {
    const location = await getPosDriver().getLocationBySlugs(
      store.tenantSlug,
      store.locationSlug,
    );
    const res = await shopLocationGET(
      new Request(
        "http://localhost/api/shop/location?tenant=tonys-pizza&location=tonys-uptown",
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual(
      JSON.parse(JSON.stringify(await loadStorefrontPayload(location!))),
    );
  });
});

describe("checkout schedule picker (audit P2-1)", () => {
  it("offers every day of a 5-day horizon and that day's times", async () => {
    const { SchedulePicker } = await import("./components/schedule-picker");
    const { generateSlotDays } = await import("@/lib/shop/scheduling");
    const location = await getStorefrontLocation(
      store.tenantSlug,
      store.locationSlug,
    );
    const { settings } = await loadStorefrontPayload(location!);
    // Wed 2026-06-03 09:00 EDT.
    const days = generateSlotDays(
      settings.fulfillment!,
      new Date("2026-06-03T13:00:00Z"),
      location!.timezone,
    );
    expect(settings.fulfillment!.scheduling_horizon_days).toBe(5);
    expect(days).toHaveLength(5);
    const last = days[4]!;
    const html = renderToString(
      createElement(SchedulePicker, {
        days,
        value: last.slots[3]!.iso,
        onChange: () => {},
      }),
    );
    for (const d of days) expect(html).toContain(`>${d.label}</option>`);
    // The chosen slot's day is selected, and its times are listed.
    expect(html).toContain(`value="${last.key}" selected=""`);
    expect(html).toContain(`value="${last.slots[3]!.iso}" selected=""`);
  });
});
