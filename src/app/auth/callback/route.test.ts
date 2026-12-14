/**
 * Review P1-1 on #63: a magic link opened in another browser has no PKCE
 * verifier, so exchangeCodeForSession fails. The login redirect now keeps the
 * link's destination, so a fresh sign-in on that device lands on the claim.
 */
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock("@/lib/auth/supabase-server", () => ({
  getServerSupabase: async () => ({
    auth: {
      exchangeCodeForSession: async () => ({
        error: { message: "code verifier missing" },
      }),
      getUser: async () => ({ data: { user: state.user } }),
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

describe("GET /auth/callback when already signed in (review P1-a)", () => {
  it("goes straight to the safe destination instead of /login", async () => {
    state.user = { id: "u1" };
    const claim = "/signup/claim?token=abc.def";
    const res = await GET(
      new Request(
        `https://pos.example/auth/callback?code=x&redirect=${encodeURIComponent(claim)}`,
      ),
    );
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname + loc.search).toBe(claim);
    state.user = null;
  });
});
