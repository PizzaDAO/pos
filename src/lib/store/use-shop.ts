/**
 * Storefront data hook (Phase 4). Loads the resolved location + menu + store
 * settings (incl. fulfillment) + payment settings from `/api/shop/location` via
 * TanStack Query, keyed by the storefront's (tenant slug, location slug) pair.
 *
 * The storefront page server-renders the same payload and passes it as
 * `initial` (audit P2-7), so the first paint has the menu and there is no
 * second request until the data goes stale.
 */
"use client";

import { useQuery } from "@tanstack/react-query";
import type { ShopResponse } from "@/lib/shop/storefront-payload";
import type { StorefrontRef } from "@/lib/shop/storefront";

export type { ShopResponse };

const STALE_MS = 60_000;

export function useShop(
  store: StorefrontRef,
  initial?: { data: ShopResponse; loadedAt: number },
) {
  return useQuery<ShopResponse>({
    queryKey: ["shop", store.tenantSlug, store.locationSlug],
    queryFn: async () => {
      const res = await fetch(
        `/api/shop/location?tenant=${encodeURIComponent(store.tenantSlug)}&location=${encodeURIComponent(store.locationSlug)}`,
        { cache: "no-store" },
      );
      if (!res.ok) throw new Error(`Failed to load shop (HTTP ${res.status})`);
      return (await res.json()) as ShopResponse;
    },
    initialData: initial?.data,
    initialDataUpdatedAt: initial?.loadedAt,
    staleTime: STALE_MS,
  });
}
