/**
 * Storefront location resolver — GET /api/shop/location?tenant=&location=
 * (legacy: ?slug=, accepted only when no two tenants share that location slug)
 *
 * Resolves a public storefront (tenant slug + location slug) to its
 * tenant/location ids + the assembled
 * menu, store settings (incl. fulfillment: hours, prep, zones), and payment
 * settings, via the DB abstraction (mock driver). The storefront page renders
 * the same payload on the server (`loadStorefrontPayload`); the client uses
 * this route to refresh it. No env vars required.
 */
import { NextResponse } from "next/server";
import { resolveStorefrontLocation } from "@/lib/shop/resolve-location";
import { loadStorefrontPayload } from "@/lib/shop/storefront-payload";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const resolved = await resolveStorefrontLocation({
    tenantSlug: searchParams.get("tenant"),
    locationSlug: searchParams.get("location") ?? searchParams.get("slug"),
  });
  if (!resolved.ok) {
    return NextResponse.json(
      { error: resolved.error },
      { status: resolved.status },
    );
  }
  return NextResponse.json(await loadStorefrontPayload(resolved.location), {
    headers: { "Cache-Control": "no-store" },
  });
}
