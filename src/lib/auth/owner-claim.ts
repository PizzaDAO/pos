/**
 * Pending owner claims for self-serve signup (audit 2026-11-18 pos P1-10,
 * security-pos.md M5; Snax's decision D2, 2026-12-03).
 *
 * Public signup used to look up an existing `users` row by the typed email,
 * make that user OWNER of the new tenant and return the row: anyone could map
 * emails to user ids and push junk tenants into a real owner's account. Now,
 * when the email already belongs to a user, the tenant is created with NO
 * owner (pending) and the claim goes to that email:
 *
 *   1. `signOwnerClaimToken(tenantId, email)`: an HMAC capability bound to
 *      the tenant AND the email, valid {@link CLAIM_TTL_MS}.
 *   2. `ownerClaimMailer.send(...)` emails a sign-in magic link through the
 *      SAME path production already uses for magic links (Supabase Auth
 *      `signInWithOtp`, as /api/shop/auth/magic-link does). The link returns
 *      through /auth/callback to /signup/claim?token=…
 *   3. /signup/claim shows the business name; the signed-in user confirms, and
 *      POST /api/signup { action: "claim_owner", token } creates the owner
 *      membership only if the session's email is the token's email and the
 *      tenant has no owner yet.
 *
 * Without Supabase auth (zero-env demo) nothing is sent.
 * Secret: ./signing-secret (fail closed in real mode). Server-only.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { signingSecret } from "./signing-secret";
import { getServerSupabase, isSupabaseAuthConfigured } from "./supabase-server";
import { captureError } from "@/lib/observability";

/** How long the emailed claim link works. */
export const CLAIM_TTL_MS = 72 * 60 * 60 * 1000;

export const OWNER_CLAIM_PATH = "/signup/claim";

function mac(payload: string): string | null {
  const key = signingSecret();
  if (!key) return null;
  return createHmac("sha256", key)
    .update(`owner-claim:v1:${payload}`)
    .digest("hex");
}

/** Mint a claim token for (tenant, email). Throws without a secret. */
export function signOwnerClaimToken(
  tenantId: string,
  email: string,
  now = Date.now(),
): string {
  const payload = Buffer.from(
    JSON.stringify({
      t: tenantId,
      e: email.trim().toLowerCase(),
      x: now + CLAIM_TTL_MS,
    }),
    "utf8",
  ).toString("base64url");
  const sig = mac(payload);
  if (!sig) throw new Error("Server signing secret is not configured.");
  return `${payload}.${sig}`;
}

/** The (tenant, email) a valid, unexpired token binds; null otherwise. Pure. */
export function verifyOwnerClaimToken(
  token: unknown,
  now = Date.now(),
): { tenantId: string; email: string } | null {
  if (typeof token !== "string" || token.length > 2048) return null;
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedHex = mac(payload);
  if (!expectedHex || !/^[0-9a-f]{64}$/.test(sig)) return null;
  const expected = Buffer.from(expectedHex, "hex");
  const given = Buffer.from(sig, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return null;
  }
  try {
    const p = JSON.parse(
      Buffer.from(payload, "base64url").toString("utf8"),
    ) as {
      t?: unknown;
      e?: unknown;
      x?: unknown;
    };
    if (typeof p.t !== "string" || typeof p.e !== "string") return null;
    if (typeof p.x !== "number" || !Number.isFinite(p.x) || p.x < now)
      return null;
    return { tenantId: p.t, email: p.e };
  } catch {
    return null;
  }
}

/** The in-app path the claim link lands on. */
export function ownerClaimPath(token: string): string {
  return `${OWNER_CLAIM_PATH}?token=${encodeURIComponent(token)}`;
}

/**
 * Sends the claim link. An object (not a bare function) so tests can spy on it.
 * Never throws: a failed send is captured and reported as `sent: false`, and
 * the signup response is the same either way (no account enumeration).
 */
export const ownerClaimMailer = {
  async send(input: {
    tenantId: string;
    email: string;
    appUrl: string;
  }): Promise<{ sent: boolean }> {
    if (!isSupabaseAuthConfigured()) return { sent: false };
    try {
      const supabase = await getServerSupabase();
      if (!supabase) return { sent: false };
      const token = signOwnerClaimToken(input.tenantId, input.email);
      const origin = input.appUrl.replace(/\/$/, "");
      const redirectTo = `${origin}/auth/callback?redirect=${encodeURIComponent(ownerClaimPath(token))}`;
      const { error } = await supabase.auth.signInWithOtp({
        email: input.email.trim(),
        options: { emailRedirectTo: redirectTo },
      });
      if (error) throw new Error(error.message);
      return { sent: true };
    } catch (err) {
      captureError(err, {
        scope: "signup.owner-claim.send",
        tenantId: input.tenantId,
      });
      return { sent: false };
    }
  },
};
