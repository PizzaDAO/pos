/**
 * Signup with an email that already has a user — audit 2026-11-18 pos P1-10
 * (security-pos.md M5), Snax's decision D2.
 *
 * Before: create_business attached the existing `users` row as OWNER of the new
 * tenant and returned it (`owner`), so anyone could map emails to user ids and
 * push tenants into a real owner's account. Now the tenant is created with no
 * owner (pending), a claim link goes to that email, and only a signed-in user
 * with that email can claim it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEMO_OWNER_EMAIL, getPosDriver } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/session";
import {
  ownerClaimMailer,
  signOwnerClaimToken,
  verifyOwnerClaimToken,
  CLAIM_TTL_MS,
} from "@/lib/auth/owner-claim";
import { POST } from "./route";

const driver = getPosDriver();

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/signup", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

async function demoOwnerId() {
  return (await driver.getUserByEmail(DEMO_OWNER_EMAIL))!.id;
}

afterEach(() => vi.restoreAllMocks());

describe("create_business with an existing user's email", () => {
  it("creates no membership for that user, returns no owner row, and emails a claim link", async () => {
    const send = vi
      .spyOn(ownerClaimMailer, "send")
      .mockResolvedValue({ sent: true });
    const ownerId = await demoOwnerId();
    const before = await driver.listMembershipsForUser(ownerId);

    const res = await post({
      action: "create_business",
      businessName: "Squatter Slice",
      ownerEmail: DEMO_OWNER_EMAIL.toUpperCase(),
    });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json).not.toHaveProperty("owner");
    expect(JSON.stringify(json)).not.toContain(ownerId);

    const after = await driver.listMembershipsForUser(ownerId);
    expect(after).toHaveLength(before.length);
    expect(after.some((m) => m.tenant_id === json.tenant.id)).toBe(false);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0]).toMatchObject({
      tenantId: json.tenant.id,
      email: DEMO_OWNER_EMAIL,
    });
  });

  it("answers a new email with the same response shape (no enumeration), and sends nothing", async () => {
    const send = vi
      .spyOn(ownerClaimMailer, "send")
      .mockResolvedValue({ sent: true });
    const fresh = await post({
      action: "create_business",
      businessName: "Fresh Slice",
      ownerEmail: `fresh-${Date.now()}@example.com`,
    });
    const existing = await post({
      action: "create_business",
      businessName: "Other Slice",
      ownerEmail: DEMO_OWNER_EMAIL,
    });
    expect(fresh.status).toBe(existing.status);
    const a = await fresh.json();
    const b = await existing.json();
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a brand-new email still gets its own owner membership", async () => {
    const email = `brand-new-${Date.now()}@example.com`;
    const { tenant, owner } = await driver.createTenant({
      businessName: "Brand New Pizza",
      ownerEmail: email,
    });
    expect(owner?.email).toBe(email);
    const ms = await driver.listMembershipsForUser(owner!.id);
    expect(ms).toEqual([
      expect.objectContaining({ tenant_id: tenant.id, role: "owner" }),
    ]);
  });

  it("the driver never reuses an existing user as owner", async () => {
    const { owner } = await driver.createTenant({
      businessName: "Driver Check",
      ownerEmail: DEMO_OWNER_EMAIL,
    });
    expect(owner).toBeNull();
  });
});

describe("claim_owner", () => {
  async function pendingTenant() {
    vi.spyOn(ownerClaimMailer, "send").mockResolvedValue({ sent: true });
    const res = await post({
      action: "create_business",
      businessName: `Claimable ${Math.random()}`,
      ownerEmail: DEMO_OWNER_EMAIL,
    });
    return (await res.json()).tenant.id as string;
  }

  it("the signed-in user with the token's email becomes owner, once", async () => {
    const tenantId = await pendingTenant();
    const token = signOwnerClaimToken(tenantId, DEMO_OWNER_EMAIL);

    const res = await post({ action: "claim_owner", token });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, tenantId });
    const user = await getCurrentUser();
    expect(user?.memberships.find((m) => m.tenant_id === tenantId)?.role).toBe(
      "owner",
    );

    // Idempotent for the same user.
    expect((await post({ action: "claim_owner", token })).status).toBe(200);
  });

  it("refuses a token for another email (403) and a forged or expired one (400)", async () => {
    const tenantId = await pendingTenant();
    const other = signOwnerClaimToken(tenantId, "someone-else@example.com");
    expect((await post({ action: "claim_owner", token: other })).status).toBe(
      403,
    );

    const good = signOwnerClaimToken(tenantId, DEMO_OWNER_EMAIL);
    const forged = good.slice(0, -2) + (good.endsWith("aa") ? "bb" : "aa");
    expect((await post({ action: "claim_owner", token: forged })).status).toBe(
      400,
    );

    const expired = signOwnerClaimToken(
      tenantId,
      DEMO_OWNER_EMAIL,
      Date.now() - CLAIM_TTL_MS - 1000,
    );
    expect((await post({ action: "claim_owner", token: expired })).status).toBe(
      400,
    );
    expect((await post({ action: "claim_owner", token: 5 })).status).toBe(400);
  });

  it("refuses a tenant that already has an owner (409)", async () => {
    const email = `has-owner-${Date.now()}@example.com`;
    const { tenant } = await driver.createTenant({
      businessName: "Owned Already",
      ownerEmail: email,
    });
    // Even a token minted for the demo owner cannot take over an owned tenant.
    const token = signOwnerClaimToken(tenant.id, DEMO_OWNER_EMAIL);
    expect((await post({ action: "claim_owner", token })).status).toBe(409);
  });
});

describe("owner claim token", () => {
  it("binds tenant and email and round-trips", () => {
    const t = signOwnerClaimToken("tenant-1", " Mixed@Example.com ");
    expect(verifyOwnerClaimToken(t)).toEqual({
      tenantId: "tenant-1",
      email: "mixed@example.com",
    });
    expect(verifyOwnerClaimToken("garbage")).toBeNull();
  });
});
