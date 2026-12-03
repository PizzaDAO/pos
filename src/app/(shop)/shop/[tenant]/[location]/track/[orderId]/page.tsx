/**
 * Customer order-tracking page (Phase 4). Live status via the realtime polling
 * seam, including delivery driver/ETA. Server component passes the order id, the
 * store's name and its time zone down to the polling client. No env vars required.
 */
import type { Metadata } from "next";
import { getStorefrontLocation } from "@/lib/shop/storefront-payload";
import { TrackClient } from "./track-client";

// The store's name and zone are read per request.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Track your order",
  description: "Live status of your pizza order.",
  robots: { index: false, follow: false },
};

export default async function TrackPage({
  params,
}: {
  params: Promise<{ tenant: string; location: string; orderId: string }>;
}) {
  const { tenant, location, orderId } = await params;
  const store = await getStorefrontLocation(tenant, location).catch(() => null);
  return (
    <TrackClient
      store={{ tenantSlug: tenant, locationSlug: location }}
      orderId={orderId}
      storeName={store?.name}
      storeTimeZone={store?.timezone}
    />
  );
}
