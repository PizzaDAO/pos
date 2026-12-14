/**
 * Per-location storefront (Phase 4). Server component: resolves the public
 * `/shop/{tenantSlug}/{locationSlug}` pair via the DB abstraction, loads the
 * menu + settings payload, and renders the mobile-first customer-facing client
 * with it, so the menu is in the first HTML (audit P2-7). The slug lookup is
 * `react.cache`d, so metadata and the page share one query. Location slugs are only unique
 * within a tenant, so the tenant slug is part of every storefront URL. A bad
 * location redirects to the tenant's store chooser. No env vars required.
 */
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { storefrontPath } from "@/lib/shop/storefront";
import {
  getStorefrontLocation,
  loadStorefrontPayload,
  type ShopResponse,
} from "@/lib/shop/storefront-payload";
import { ShopClient } from "./components/shop-client";

type Params = Promise<{ tenant: string; location: string }>;

// Menu, prices and open/closed state are per request, never a build snapshot.
export const dynamic = "force-dynamic";

/**
 * Per-storefront metadata (indexable). Resolves the location name for the title
 * + OG/Twitter cards. A bad slug yields generic "not found" metadata; the page
 * itself 404s. No env vars required.
 */
export async function generateMetadata({
  params,
}: {
  params: Params;
}): Promise<Metadata> {
  const { tenant: tenantSlug, location: locationSlug } = await params;
  const location = await getStorefrontLocation(tenantSlug, locationSlug);
  if (!location) {
    return { title: "Store not found", robots: { index: false } };
  }
  // NB: keep the literal phrase "Order online" out of the <title> — the
  // storefront body renders that exact text and the e2e suite asserts it via a
  // strict getByText, which would otherwise match both the title and the body.
  const title = `${location.name} — Pizza pickup & delivery`;
  const description = `Order pizza from ${location.name} for pickup or delivery. Build your own, half-and-half, and more.`;
  const url = storefrontPath({ tenantSlug, locationSlug });
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      type: "website",
      title,
      description,
      url,
      images: [{ url: "/og.png", width: 1200, height: 630, alt: location.name }],
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
      images: ["/og.png"],
    },
  };
}

export default async function ShopPage({ params }: { params: Params }) {
  const { tenant: tenantSlug, location: locationSlug } = await params;
  const location = await getStorefrontLocation(tenantSlug, locationSlug);
  // A bad location under a real tenant lands on that tenant's store chooser
  // (which 404s itself if the tenant is unknown), not the SaaS home page.
  if (!location) redirect(`/shop/${tenantSlug}`);

  // A failed load still renders: the client fetches (with its Retry state).
  let initialShop: ShopResponse | undefined;
  try {
    initialShop = await loadStorefrontPayload(location);
  } catch (err) {
    console.error("[shop] storefront payload failed; client will retry", err);
  }

  return (
    <ShopClient
      store={{ tenantSlug, locationSlug }}
      locationName={location.name}
      initialShop={initialShop}
      renderedAt={Date.now()}
    />
  );
}
