/**
 * Delivery environment configuration + guards (Phase 4).
 *
 * Mirrors the payments env-guard design (`src/lib/payments/env.ts`): the REAL
 * DoorDash Drive code path is implemented, but only activates when its
 * credentials are present. With NO keys (the default, incl. the Vercel preview)
 * the provider falls back to a deterministic SIMULATED quote/dispatch/track so
 * the whole delivery flow works end-to-end without secrets.
 *
 * The in-house provider needs NO env — it computes zone/fee/ETA from store
 * config and is always "real". Nothing here reads env vars at module load; every
 * read happens lazily inside a function so the bundle evaluates with no env set.
 *
 * TRAINING MODE (audit 2026-11-18 pos P1-11): while the `TRAINING_MODE` flag
 * is set or the mock driver is active (the same test as `cardRailsSimulated()`
 * uses, minus the Stripe-key part: crypto and cash can be real while Stripe is
 * unset or in test mode), NEW DoorDash quotes and dispatches run on the
 * SIMULATED courier even with real keys set. A free training order can never
 * dispatch a real courier.
 *
 * Tracking and cancelling an EXISTING delivery are decided per record by its
 * provider delivery id (`isSimulatedDeliveryId`), not by this flag: a real
 * delivery keeps calling DoorDash with the raw keys after training is turned on.
 */
import { isTrainingFlagSet, usingMockDriver } from "@/lib/payments/env";

export interface DoorDashKeys {
  developerId: string;
  keyId: string;
  signingSecret: string;
  baseUrl: string;
}

/** The raw DoorDash credentials, whatever the training state. */
export function getDoorDashKeys(): DoorDashKeys | null {
  const developerId = process.env.DOORDASH_DEVELOPER_ID;
  const keyId = process.env.DOORDASH_KEY_ID;
  const signingSecret = process.env.DOORDASH_SIGNING_SECRET;
  if (!developerId || !keyId || !signingSecret) return null;
  return {
    developerId,
    keyId,
    signingSecret,
    baseUrl: process.env.DOORDASH_BASE_URL ?? "https://openapi.doordash.com",
  };
}

/** Training flag or mock driver: new deliveries must stay simulated. */
export function deliveriesForcedSimulated(): boolean {
  return isTrainingFlagSet() || usingMockDriver();
}

/**
 * Credentials for NEW real quotes/dispatches: present AND not forced simulated.
 */
export function getDoorDashConfig(): DoorDashKeys | null {
  if (deliveriesForcedSimulated()) return null;
  return getDoorDashKeys();
}

/** Whether new DoorDash quotes/dispatches go to the real API. */
export function isDoorDashConfigured(): boolean {
  return getDoorDashConfig() !== null;
}
