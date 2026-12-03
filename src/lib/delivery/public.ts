/**
 * The customer-safe view of a delivery (audit 2026-11-18 pos P2-5), returned by
 * the public `/api/shop/track`. The order UUID is the only capability a guest
 * holds, so this carries just what the tracker shows: no tenant/location ids,
 * no provider or provider delivery id, no dispatch bookkeeping
 * (`dispatch_error`, attempts) and no driver phone (couriers are reached
 * through the provider's own tracking page, never a number we hand out).
 *
 * Pure and type-only imports: safe in client bundles.
 */
import type { DeliveryRecord } from "@/lib/db";

export interface PublicDelivery {
  status: DeliveryRecord["status"];
  eta_minutes: number | null;
  /** Courier display name, when one is assigned. */
  driver_name: string | null;
  fee_cents: number;
  currency: string;
  /** The provider's customer tracking page; only ever an https URL. */
  tracking_url: string | null;
  updated_at: string;
}

function httpsUrl(ref: string | null): string | null {
  if (!ref) return null;
  try {
    return new URL(ref).protocol === "https:" ? ref : null;
  } catch {
    return null;
  }
}

export function toPublicDelivery(record: DeliveryRecord): PublicDelivery {
  return {
    status: record.status,
    eta_minutes: record.eta_minutes,
    driver_name: record.driver_name,
    fee_cents: record.fee_cents,
    currency: record.currency,
    tracking_url: httpsUrl(record.tracking_ref),
    updated_at: record.updated_at,
  };
}
