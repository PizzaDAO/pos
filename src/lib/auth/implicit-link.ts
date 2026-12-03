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
 * Pure apart from the injected `setSession`; safe in the browser.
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

export async function completeImplicitSignIn(input: {
  hash: string;
  redirect: string | null;
  origin: string;
  setSession: (t: {
    access_token: string;
    refresh_token: string;
  }) => Promise<{ error: unknown }>;
}): Promise<{ ok: boolean; to: string }> {
  const dest = safeRedirectPath(input.redirect, "/admin", input.origin);
  const failed = () => {
    const url = new URLSearchParams({ error: "link_invalid", redirect: dest });
    return { ok: false, to: `/login?${url.toString()}` };
  };
  const frag = parseImplicitFragment(input.hash);
  if (frag.kind !== "tokens") return failed();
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
