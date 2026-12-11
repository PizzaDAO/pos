/**
 * Completing an implicit-flow (non-PKCE) magic link — /auth/confirm.
 *
 * The owner-claim email (src/lib/auth/owner-claim.ts) is an implicit-flow
 * link, so it works on any device: Supabase's /verify redirects to
 * /auth/confirm?redirect=… with the session in the URL FRAGMENT
 * (#access_token=…&refresh_token=…), which only the browser can read. This
 * stores that session (cookies, via the SSR browser client) and picks where to
 * go next: the safe `redirect`, or /login keeping it when the link is bad.
 *
 * Login CSRF: a fragment is attacker-controllable (anyone can send a victim
 * a link carrying the attacker's own session). So when this browser is already
 * signed in, the fragment's user (its access token's `sub`, read but NOT
 * trusted) must match the current user, or we refuse to replace the session
 * (/login?error=link_other_account). A signed-in browser never calls
 * setSession at all (see completeImplicitSignIn); only with no session does
 * setSession run and verify the tokens.
 *
 * Already signed in and the link is used/expired (or carries no tokens): just
 * continue to the safe `redirect`, mirroring /auth/callback.
 *
 * Pure apart from the injected `setSession` / `getCurrentUserId`; safe in the
 * browser.
 */
import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import { safeRedirectPath } from "./safe-redirect";

export type ImplicitFragment =
  | { kind: "tokens"; accessToken: string; refreshToken: string }
  | { kind: "error"; message: string }
  | { kind: "none" };

export function parseImplicitFragment(hash: string): ImplicitFragment {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const err = params.get("error_description") ?? params.get("error");
  if (err) return { kind: "error", message: err };
  const accessToken = params.get("access_token");
  const refreshToken = params.get("refresh_token");
  if (accessToken && refreshToken)
    return { kind: "tokens", accessToken, refreshToken };
  return { kind: "none" };
}

/**
 * The `sub` claim of a JWT, decoded WITHOUT verifying the signature. Only for
 * comparing against an already-verified user id; never trust it on its own.
 */
export function jwtSubject(token: string): string | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload: unknown = JSON.parse(atob(padded));
    if (payload && typeof payload === "object" && "sub" in payload) {
      const sub = (payload as { sub: unknown }).sub;
      return typeof sub === "string" && sub ? sub : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The current user's id from a `supabase.auth.getUser()` result. getUser()
 * reports failures as `{ error }` instead of throwing. Only a retryable error
 * (network or 5xx: the session's state is unknown) throws, so
 * completeImplicitSignIn fails closed. Anything else (no session, or a dead
 * one: a 4xx like refresh_token_not_found, after which auth-js has already
 * dropped the local session) means signed out, so a valid link still works.
 */
export function currentUserIdFromGetUser(res: {
  data: { user: { id: string } | null };
  error: unknown;
}): string | null {
  if (isAuthRetryableFetchError(res.error)) throw res.error;
  if (res.error) return null;
  return res.data.user?.id ?? null;
}

export async function completeImplicitSignIn(input: {
  hash: string;
  redirect: string | null;
  origin: string;
  setSession: (t: {
    access_token: string;
    refresh_token: string;
  }) => Promise<{ error: unknown }>;
  /** The verified current user's id (getUser()), or null when signed out. */
  getCurrentUserId?: () => Promise<string | null>;
}): Promise<{ ok: boolean; to: string }> {
  const dest = safeRedirectPath(input.redirect, "/admin", input.origin);
  const failed = (error = "link_invalid") => {
    const url = new URLSearchParams({ error, redirect: dest });
    return { ok: false, to: `/login?${url.toString()}` };
  };
  const frag = parseImplicitFragment(input.hash);

  // Who is signed in here already? A lookup that throws is "unknown": fail
  // closed rather than risk replacing someone's session.
  let currentUserId: string | null;
  try {
    currentUserId = input.getCurrentUserId
      ? await input.getCurrentUserId()
      : null;
  } catch {
    return failed();
  }

  if (frag.kind !== "tokens") {
    // A used/expired link while signed in: carry on (as /auth/callback does).
    return currentUserId ? { ok: true, to: dest } : failed();
  }

  if (currentUserId) {
    // Signed in already: NEVER call setSession. The fragment's sub is
    // unverified, and auth-js refreshes an exp-less (forged) access token with
    // the fragment's refresh_token without checking the sub, which would save
    // an attacker's session over this one. A matching sub just means the
    // user is already where the link would put them.
    const linkUser = jwtSubject(frag.accessToken);
    if (linkUser && linkUser !== currentUserId) {
      return failed("link_other_account");
    }
    return { ok: true, to: dest };
  }

  // Nobody is signed in: setSession verifies the tokens.
  try {
    const { error } = await input.setSession({
      access_token: frag.accessToken,
      refresh_token: frag.refreshToken,
    });
    return error ? failed() : { ok: true, to: dest };
  } catch {
    return failed();
  }
}
