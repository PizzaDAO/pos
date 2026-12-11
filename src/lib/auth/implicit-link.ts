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
 * (/login?error=link_other_account). Same user, or no session: setSession
 * verifies the tokens as before.
 *
 * Already signed in and the link is used/expired (or carries no tokens): just
 * continue to the safe `redirect`, mirroring /auth/callback.
 *
 * Pure apart from the injected `setSession` / `getCurrentUserId`; safe in the
 * browser.
 */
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
    const linkUser = jwtSubject(frag.accessToken);
    // Unreadable token: it's a bad link, so keep the current session as-is.
    if (!linkUser) return { ok: true, to: dest };
    if (linkUser !== currentUserId) return failed("link_other_account");
  }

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
