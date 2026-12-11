/**
 * /auth/confirm hardening: login CSRF (a fragment for another account must not
 * replace an existing session) and the already-signed-in fallback for a used
 * or expired link.
 */
import { describe, expect, it, vi } from "vitest";
import { completeImplicitSignIn, jwtSubject } from "./implicit-link";

const ORIGIN = "https://pos.example";
const CLAIM = "/signup/claim?token=abc";

function b64url(s: string) {
  return Buffer.from(s, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** An unsigned JWT-shaped token; only the payload matters (never trusted). */
function token(sub: string) {
  return `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url(
    JSON.stringify({ sub, role: "authenticated" }),
  )}.sig`;
}

function tokensHash(sub: string) {
  return `#access_token=${token(sub)}&refresh_token=rt-1&type=magiclink`;
}

function run(opts: {
  hash: string;
  currentUserId?: () => Promise<string | null>;
  setSession?: ReturnType<typeof vi.fn>;
}) {
  const setSession = opts.setSession ?? vi.fn(async () => ({ error: null }));
  return {
    setSession,
    result: completeImplicitSignIn({
      hash: opts.hash,
      redirect: CLAIM,
      origin: ORIGIN,
      setSession,
      getCurrentUserId: opts.currentUserId,
    }),
  };
}

describe("jwtSubject", () => {
  it("reads sub from the payload without verifying", () => {
    expect(jwtSubject(token("user-a"))).toBe("user-a");
  });
  it("returns null for anything that isn't a decodable JWT", () => {
    expect(jwtSubject("")).toBeNull();
    expect(jwtSubject("not-a-jwt")).toBeNull();
    expect(jwtSubject("a.%%%.c")).toBeNull();
    expect(jwtSubject(`x.${b64url('{"nosub":1}')}.y`)).toBeNull();
    expect(jwtSubject(`x.${b64url('{"sub":42}')}.y`)).toBeNull();
  });
});

describe("completeImplicitSignIn: login CSRF guard", () => {
  it("refuses to replace a session held by a different user", async () => {
    const { result, setSession } = run({
      hash: tokensHash("attacker"),
      currentUserId: async () => "victim",
    });
    const r = await result;
    expect(setSession).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    const to = new URL(r.to, ORIGIN);
    expect(to.pathname).toBe("/login");
    expect(to.searchParams.get("error")).toBe("link_other_account");
    expect(to.searchParams.get("redirect")).toBe(CLAIM);
  });

  it("same user already signed in: proceeds (setSession verifies)", async () => {
    const { result, setSession } = run({
      hash: tokensHash("user-a"),
      currentUserId: async () => "user-a",
    });
    const r = await result;
    expect(setSession).toHaveBeenCalledOnce();
    expect(r).toEqual({ ok: true, to: CLAIM });
  });

  it("no session: proceeds as before", async () => {
    const { result, setSession } = run({
      hash: tokensHash("user-a"),
      currentUserId: async () => null,
    });
    expect(await result).toEqual({ ok: true, to: CLAIM });
    expect(setSession).toHaveBeenCalledOnce();
  });

  it("signed in and the token has no readable sub: keeps the session, never replaces it", async () => {
    const { result, setSession } = run({
      hash: "#access_token=garbage&refresh_token=rt",
      currentUserId: async () => "victim",
    });
    const r = await result;
    expect(setSession).not.toHaveBeenCalled();
    expect(r).toEqual({ ok: true, to: CLAIM });
  });

  it("session lookup throws: fails closed without replacing anything", async () => {
    const { result, setSession } = run({
      hash: tokensHash("user-a"),
      currentUserId: async () => {
        throw new Error("network");
      },
    });
    const r = await result;
    expect(setSession).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(new URL(r.to, ORIGIN).searchParams.get("error")).toBe(
      "link_invalid",
    );
  });
});

describe("completeImplicitSignIn: already signed in, bad link", () => {
  it("an expired link continues to the destination when signed in", async () => {
    const { result, setSession } = run({
      hash: "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired",
      currentUserId: async () => "user-a",
    });
    expect(await result).toEqual({ ok: true, to: CLAIM });
    expect(setSession).not.toHaveBeenCalled();
  });

  it("no tokens at all continues to the destination when signed in", async () => {
    const { result } = run({ hash: "", currentUserId: async () => "user-a" });
    expect(await result).toEqual({ ok: true, to: CLAIM });
  });

  it("keeps safeRedirectPath: an offsite redirect falls back to /admin", async () => {
    const r = await completeImplicitSignIn({
      hash: "#error=access_denied",
      redirect: "//evil.example",
      origin: ORIGIN,
      setSession: vi.fn(),
      getCurrentUserId: async () => "user-a",
    });
    expect(r).toEqual({ ok: true, to: "/admin" });
  });

  it("not signed in: an expired link still goes to /login", async () => {
    const { result } = run({
      hash: "#error=access_denied&error_code=otp_expired",
      currentUserId: async () => null,
    });
    const r = await result;
    expect(r.ok).toBe(false);
    const to = new URL(r.to, ORIGIN);
    expect(to.pathname).toBe("/login");
    expect(to.searchParams.get("error")).toBe("link_invalid");
  });

  it("session lookup throws on a bad link: goes to /login", async () => {
    const { result } = run({
      hash: "#error=access_denied",
      currentUserId: async () => {
        throw new Error("network");
      },
    });
    expect((await result).ok).toBe(false);
  });
});
