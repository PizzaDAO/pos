/**
 * Server-side storefront payload (audit P2-7). One loader feeds BOTH the
 * storefront page (server-rendered, so the first paint already has the menu)
 * and `GET /api/shop/location` (client refetches), so the two never drift.
 *
 * `getStorefrontLocation` is wrapped in `react.cache`, so `generateMetadata`
 * and the page share a single slug lookup per request.
 */
import { cache } from "react";
import {
  getPosDriver,
  type Location,
  type Menu,
  type PaymentSettings,
  type StoreSettings,
} from "@/lib/db";
import { demoModeInfo } from "@/lib/demo/mode";
import { isCardReady } from "@/lib/payments/connect";
import { onlineRailAvailable } from "@/lib/payments/online-rails";
import { onlinePaymentAllowed } from "@/lib/shop/training-online";
import { giftCardsEnabled } from "@/lib/giftcards/limits";

export interface ShopResponse {
  location: Location;
  menu: Menu;
  settings: StoreSettings;
  paymentSettings: PaymentSettings;
  /** False when card tender would be refused (tenant not Stripe-onboarded). */
  cardReady?: boolean;
  /** Per-rail availability of crypto tender (false when not configured). */
  cryptoReady?: Partial<
    Record<"crypto_onchain_usdc" | "crypto_coinbase", boolean>
  >;
  driver: string;
  /** Gift cards / store credit are enabled for the storefront. */
  giftCards?: boolean;
  /** Training/demo banner copy; null/absent on a live store (display only). */
  demo?: string | null;
}

/** The storefront's location by (tenant slug, location slug), once per request. */
export const getStorefrontLocation = cache(
  (tenantSlug: string, locationSlug: string): Promise<Location | null> =>
    getPosDriver().getLocationBySlugs(tenantSlug, locationSlug),
);

/**
 * Menu, settings and payment readiness for a resolved location. The tenant is
 * the location row's, never a client-supplied id.
 */
export async function loadStorefrontPayload(
  location: Location,
): Promise<ShopResponse> {
  const driver = getPosDriver();

  const [menu, settings, paymentSettings, cardReady] = await Promise.all([
    driver.getMenu(location.tenant_id, location.id),
    driver.getStoreSettings(location.tenant_id, location.id),
    driver.getPaymentSettings(location.tenant_id, location.id),
    // Server-computed card-readiness only (never the account id): lets the
    // storefront hide Card when it would be refused. Always true when simulated.
    isCardReady(location.tenant_id),
  ]);

  return {
    location,
    menu,
    settings,
    paymentSettings,
    // A rail the training gate refuses (simulated on a live database, audit
    // H3) is reported not ready, so the storefront hides it.
    cardReady:
      cardReady && onlinePaymentAllowed(location.tenant_id, "stripe_online"),
    // Unconfigured crypto rails are hidden (they would simulate; the payments
    // route refuses them unless the whole environment is a simulation).
    cryptoReady: {
      crypto_onchain_usdc:
        onlineRailAvailable("crypto_onchain_usdc") &&
        onlinePaymentAllowed(location.tenant_id, "crypto_onchain_usdc"),
      crypto_coinbase:
        onlineRailAvailable("crypto_coinbase") &&
        onlinePaymentAllowed(location.tenant_id, "crypto_coinbase"),
    },
    driver: driver.name,
    // Gift cards / store credit can be bought and applied at checkout.
    giftCards: giftCardsEnabled(),
    // Display only: the "payments are simulated" note shows just in training.
    demo: demoModeInfo().banner,
  };
}
