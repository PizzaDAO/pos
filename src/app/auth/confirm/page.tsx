"use client";

/**
 * Landing page of implicit-flow magic links (the signup owner-claim email):
 * stores the session from the URL fragment, then continues to the link's
 * `redirect`. See src/lib/auth/implicit-link.ts.
 */
import { useEffect, useState } from "react";
import { getBrowserSupabase } from "@/lib/auth/supabase-browser";
import { completeImplicitSignIn } from "@/lib/auth/implicit-link";

export default function AuthConfirmPage() {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const supabase = getBrowserSupabase();
    const { hash, search, origin } = window.location;
    const redirect = new URLSearchParams(search).get("redirect");
    void completeImplicitSignIn({
      hash,
      redirect,
      origin,
      setSession: async (t) =>
        supabase ? supabase.auth.setSession(t) : { error: "not configured" },
      // Verified with the auth server, so a stale cookie isn't "signed in".
      getCurrentUserId: async () => {
        if (!supabase) return null;
        const { data } = await supabase.auth.getUser();
        return data.user?.id ?? null;
      },
    }).then((r) => {
      if (!r.ok) setFailed(true);
      // replace(): keep the tokens out of the back-button history.
      window.location.replace(r.to);
    });
  }, []);

  return (
    <main
      id="main-content"
      className="mx-auto mt-24 w-full max-w-sm rounded-lg border p-6 text-center"
    >
      <p className="text-sm text-muted-foreground" role="status">
        {failed
          ? "That link didn't work. Taking you to sign in…"
          : "Signing you in…"}
      </p>
    </main>
  );
}
