/**
 * The owner-claim email goes through the magic-link path production already
 * uses (Supabase Auth signInWithOtp, as /api/shop/auth/magic-link does), with
 * a redirect through /auth/callback to /signup/claim. D2, audit P1-10.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const signInWithOtp = vi.fn();
let configured = true;
vi.mock("./supabase-server", () => ({
  isSupabaseAuthConfigured: () => configured,
  getServerSupabase: async () => ({ auth: { signInWithOtp } }),
}));

const { ownerClaimMailer, verifyOwnerClaimToken } =
  await import("./owner-claim");

afterEach(() => {
  signInWithOtp.mockReset();
  configured = true;
  delete process.env.ONBOARDING_TOKEN_SECRET;
});

describe("ownerClaimMailer.send", () => {
  it("sends a Supabase magic link that returns to the claim page", async () => {
    process.env.ONBOARDING_TOKEN_SECRET = "test-secret";
    signInWithOtp.mockResolvedValue({ error: null });
    const out = await ownerClaimMailer.send({
      tenantId: "tenant-9",
      email: "owner@example.com",
      appUrl: "https://pos.example/",
    });
    expect(out).toEqual({ sent: true });
    expect(signInWithOtp).toHaveBeenCalledTimes(1);
    const arg = signInWithOtp.mock.calls[0]![0] as {
      email: string;
      options: { emailRedirectTo: string };
    };
    expect(arg.email).toBe("owner@example.com");
    const url = new URL(arg.options.emailRedirectTo);
    expect(url.origin + url.pathname).toBe("https://pos.example/auth/callback");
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

  it("never throws: a Supabase error is reported as not sent", async () => {
    process.env.ONBOARDING_TOKEN_SECRET = "test-secret";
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
