/**
 * Review P1-1 on #63: a magic link opened in another browser has no PKCE
 * verifier, so exchangeCodeForSession fails. The login redirect now keeps the
 * link's destination, so a fresh sign-in on that device lands on the claim.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/supabase-server", () => ({
  getServerSupabase: async () => ({
    auth: {
      exchangeCodeForSession: async () => ({
        error: { message: "code verifier missing" },
      }),
    },
  }),
  isSupabaseAuthConfigured: () => true,
}));

const { GET } = await import("./route");

describe("GET /auth/callback with an unusable code", () => {
  it("sends to /login with error=link_invalid AND the original redirect", async () => {
    const claim = "/signup/claim?token=abc.def";
    const res = await GET(
      new Request(
        `https://pos.example/auth/callback?code=x&redirect=${encodeURIComponent(claim)}`,
      ),
    );
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/login");
    expect(loc.searchParams.get("error")).toBe("link_invalid");
    expect(loc.searchParams.get("redirect")).toBe(claim);
  });

  it("drops an off-site redirect", async () => {
    const res = await GET(
      new Request(
        `https://pos.example/auth/callback?code=x&redirect=${encodeURIComponent("//evil.example/x")}`,
      ),
    );
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("redirect")).toBeNull();
  });
});
