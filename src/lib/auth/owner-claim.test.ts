/**
 * The owner-claim email (D2, audit P1-10; review P1-a on #63).
 *
 * It goes through Supabase Auth signInWithOtp (the same email path production
 * uses) but as an IMPLICIT-flow link from a cookie-less client: a PKCE link
 * only signs in where the verifier cookie was set, and the claim mail is sent
 * from after() to someone who may open it on any device. The link lands on
 * /auth/confirm, which stores the session from the fragment and continues to
 * /signup/claim?token=… — tested end to end below.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const signInWithOtp = vi.fn();
const clientOptions: unknown[] = [];
let configured = true;
vi.mock("./supabase-server", () => ({
  isSupabaseAuthConfigured: () => configured,
  getServerSupabase: async () => {
    throw new Error("the claim mailer must not use the cookie (PKCE) client");
  },
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: (_url: string, _key: string, opts: unknown) => {
    clientOptions.push(opts);
    return { auth: { signInWithOtp } };
  },
}));

const { ownerClaimMailer, verifyOwnerClaimToken } =
  await import("./owner-claim");
const { completeImplicitSignIn, parseImplicitFragment } =
  await import("./implicit-link");

afterEach(() => {
  signInWithOtp.mockReset();
  clientOptions.length = 0;
  configured = true;
  vi.unstubAllEnvs();
});

function env() {
  vi.stubEnv("ONBOARDING_TOKEN_SECRET", "test-secret");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://proj.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
}

async function sendAndGetRedirect() {
  signInWithOtp.mockResolvedValue({ error: null });
  const out = await ownerClaimMailer.send({
    tenantId: "tenant-9",
    email: "owner@example.com",
    appUrl: "https://pos.example/",
  });
  expect(out).toEqual({ sent: true });
  const arg = signInWithOtp.mock.calls[0]![0] as {
    email: string;
    options: { emailRedirectTo: string };
  };
  return { arg, url: new URL(arg.options.emailRedirectTo) };
}

describe("ownerClaimMailer.send", () => {
  it("sends an implicit-flow (non-PKCE) link from a cookie-less client", async () => {
    env();
    const { arg, url } = await sendAndGetRedirect();
    expect(arg.email).toBe("owner@example.com");
    expect(clientOptions[0]).toMatchObject({
      auth: { flowType: "implicit", persistSession: false },
    });
    expect(url.origin + url.pathname).toBe("https://pos.example/auth/confirm");
    const back = new URL(
      url.searchParams.get("redirect")!,
      "https://pos.example",
    );
    expect(back.pathname).toBe("/signup/claim");
    expect(verifyOwnerClaimToken(back.searchParams.get("token"))).toEqual({
      tenantId: "tenant-9",
      email: "owner@example.com",
    });
  });

  it("the emailed link signs in on a fresh device and lands on the claim page", async () => {
    env();
    const { url } = await sendAndGetRedirect();
    // What Supabase /verify redirects a fresh browser to: the redirect_to URL
    // with the session in the fragment. No cookie from the signup browser.
    const landing = new URL(url.toString());
    landing.hash =
      "access_token=at-1&refresh_token=rt-1&expires_in=3600&token_type=bearer&type=magiclink";
    const setSession = vi.fn(async () => ({ error: null }));
    const r = await completeImplicitSignIn({
      hash: landing.hash,
      redirect: landing.searchParams.get("redirect"),
      origin: landing.origin,
      setSession,
    });
    expect(setSession).toHaveBeenCalledWith({
      access_token: "at-1",
      refresh_token: "rt-1",
    });
    expect(r.ok).toBe(true);
    const dest = new URL(r.to, landing.origin);
    expect(dest.pathname).toBe("/signup/claim");
    expect(
      verifyOwnerClaimToken(dest.searchParams.get("token"))?.tenantId,
    ).toBe("tenant-9");
  });

  it("a bad or expired link goes to /login and keeps the claim destination", async () => {
    const claim = "/signup/claim?token=abc";
    const r = await completeImplicitSignIn({
      hash: "#error=access_denied&error_description=Email+link+is+invalid+or+has+expired",
      redirect: claim,
      origin: "https://pos.example",
      setSession: vi.fn(),
    });
    expect(r.ok).toBe(false);
    const to = new URL(r.to, "https://pos.example");
    expect(to.pathname).toBe("/login");
    expect(to.searchParams.get("redirect")).toBe(claim);
    expect(parseImplicitFragment("")).toEqual({ kind: "none" });

    const offsite = await completeImplicitSignIn({
      hash: "#access_token=a&refresh_token=b",
      redirect: "//evil.example",
      origin: "https://pos.example",
      setSession: async () => ({ error: null }),
    });
    expect(offsite.to).toBe("/admin");
  });

  it("never throws: a Supabase error is reported as not sent", async () => {
    env();
    signInWithOtp.mockResolvedValue({ error: { message: "rate limited" } });
    await expect(
      ownerClaimMailer.send({
        tenantId: "t",
        email: "a@b.co",
        appUrl: "https://x",
      }),
    ).resolves.toEqual({ sent: false });
  });

  it("sends nothing without Supabase auth (zero-env demo)", async () => {
    configured = false;
    await expect(
      ownerClaimMailer.send({
        tenantId: "t",
        email: "a@b.co",
        appUrl: "https://x",
      }),
    ).resolves.toEqual({ sent: false });
    expect(signInWithOtp).not.toHaveBeenCalled();
  });
});
