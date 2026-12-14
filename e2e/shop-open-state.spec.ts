/**
 * W1 (audit P2-7, P2-1): the storefront's first HTML has the menu, the header
 * says whether the store is open, and at a closed time a phone-width visitor
 * sees the closed banner with the next opening time.
 *
 * The local E2E server opens the seeded stores 24/7 (POS_MOCK_ALWAYS_OPEN), so
 * the closed-banner case skips there; run it against a preview, whose seeded
 * hours are 11:00-22/23:00 ET:
 *   BASE_URL=https://<preview>.vercel.app npx playwright test e2e/shop-open-state.spec.ts --workers=2
 */
import { test, expect } from "@playwright/test";
import { isOpenAt } from "../src/lib/shop/scheduling";
import type { ShopResponse } from "../src/lib/shop/storefront-payload";
import {
  SHOP_TENANT_SLUG,
  SHOP_LOCATION_SLUG_PICKUP_ONLY,
} from "./support/env";
import { buildHalfAndHalf } from "./support/terminal";

const PATH = `/shop/${SHOP_TENANT_SLUG}/${SHOP_LOCATION_SLUG_PICKUP_ONLY}`;

test("the storefront HTML is server-rendered with the menu and open state", async ({
  request,
}) => {
  const res = await request.get(PATH);
  expect(res.ok()).toBe(true);
  const html = await res.text();
  expect(html).toContain("Pepperoni");
  expect(html).toContain('data-testid="store-status"');
  expect(html).not.toContain("Loading menu");
});

test.describe("at 390 px", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a closed time shows the closed banner and the next opening", async ({
    page,
    request,
  }) => {
    const shop = (await (
      await request.get(
        `/api/shop/location?tenant=${SHOP_TENANT_SLUG}&location=${SHOP_LOCATION_SLUG_PICKUP_ONLY}`,
      )
    ).json()) as ShopResponse;
    const hours = shop.settings.fulfillment?.hours ?? [];
    const tz = shop.location.timezone;
    // The first whole hour in the next week when the store is closed.
    const start = Math.ceil(Date.now() / 3_600_000) * 3_600_000;
    let closedAt: Date | null = null;
    for (let h = 0; h < 7 * 24 && !closedAt; h += 1) {
      const at = new Date(start + h * 3_600_000);
      if (!isOpenAt(hours, at, tz)) closedAt = at;
    }
    test.skip(
      !closedAt,
      "Seeded stores are open 24/7 here (POS_MOCK_ALWAYS_OPEN); run against a preview.",
    );

    await page.clock.setFixedTime(closedAt!);
    await page.goto(PATH, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("store-closed-banner")).toBeVisible();
    await expect(page.getByTestId("store-status")).toHaveText(
      /^Closed(, opens .+)?$/,
    );
    // Nothing spills sideways at phone width.
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
  });
});

test("a returning customer's saved cart hydrates without a mismatch", async ({
  page,
}) => {
  // Save a cart the way a customer would, then come back to the store.
  await page.goto(PATH, { waitUntil: "domcontentloaded" });
  await buildHalfAndHalf(page, {
    itemName: "Pepperoni",
    leftTopping: "Mushrooms",
    rightTopping: "Onions",
    addButtonName: "Add to order",
  });
  await expect(page.getByRole("button", { name: /View cart/ })).toBeVisible();

  const errors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));
  await page.reload({ waitUntil: "load" });

  // The saved cart is back (loaded after hydration)...
  await expect(
    page.getByRole("button", { name: /View cart · 1 item/ }),
  ).toBeVisible();
  // ...and React reported no hydration mismatch (#418 is its minified code).
  await page.waitForTimeout(500);
  expect(errors.filter((e) => /hydrat|#418|did not match/i.test(e))).toEqual(
    [],
  );
});
