/**
 * Supabase driver side of W2 (audit 2026-11-18 pos P1-8, P1-10) against a
 * tiny in-memory fake of the supabase-js builder:
 *   - createTenant never attaches an existing `users` row (no membership, owner
 *     null) and still creates owner + membership for a new email;
 *   - claimTenantOwner adds the owner only to an ownerless tenant;
 *   - storefront slug lookups skip platform-suspended / cancelled tenants.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};
const inserts: { table: string; row: Row }[] = [];

function fakeClient() {
  return {
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      let insertRows: Row[] | null = null;
      let single = false;
      let lim = Infinity;
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.insert = (rows: Row | Row[]) => (
        (insertRows = Array.isArray(rows) ? rows : [rows]),
        q
      );
      q.eq = (c: string, v: unknown) => (filters.push((r) => r[c] === v), q);
      q.in = (c: string, v: unknown[]) => (
        filters.push((r) => v.includes(r[c])),
        q
      );
      q.order = () => q;
      q.limit = (n: number) => ((lim = n), q);
      q.maybeSingle = () => ((single = true), q);
      q.single = () => ((single = true), q);
      q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
        const t = (tables[table] ??= []);
        let data: unknown;
        if (insertRows) {
          for (const row of insertRows) {
            t.push({ ...row });
            inserts.push({ table, row });
          }
          data = single ? insertRows[0] : insertRows;
        } else {
          const rows = t
            .filter((r) => filters.every((f) => f(r)))
            .slice(0, lim);
          data = single ? (rows[0] ?? null) : rows;
        }
        return Promise.resolve({ data, error: null }).then(res, rej);
      };
      return q;
    },
    rpc: () => Promise.resolve({ data: null, error: null }),
  };
}

vi.mock("@supabase/supabase-js", () => ({ createClient: () => fakeClient() }));

import { createSupabaseDriver } from "@/lib/db/supabase";

const EXISTING = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k];
  inserts.length = 0;
  tables.users = [
    { id: EXISTING, email: "owner@example.com", created_at: "2026-01-01" },
  ];
  tables.tenants = [];
  tables.memberships = [];
  tables.locations = [];
});

describe("supabase createTenant (P1-10)", () => {
  it("does not attach an existing user and returns owner null", async () => {
    const driver = createSupabaseDriver({ url: "http://x", key: "k" });
    const { tenant, owner } = await driver.createTenant({
      businessName: "Squat Pizza",
      ownerEmail: " Owner@Example.com ",
    });
    expect(owner).toBeNull();
    expect(tenant.status).toBe("suspended");
    expect(inserts.filter((i) => i.table === "memberships")).toEqual([]);
    expect(inserts.filter((i) => i.table === "users")).toEqual([]);
  });

  it("creates the owner user + membership for a new email", async () => {
    const driver = createSupabaseDriver({ url: "http://x", key: "k" });
    const { tenant, owner } = await driver.createTenant({
      businessName: "Fresh Pizza",
      ownerEmail: "new@example.com",
    });
    expect(owner?.email).toBe("new@example.com");
    expect(tables.memberships).toEqual([
      expect.objectContaining({
        user_id: owner!.id,
        tenant_id: tenant.id,
        role: "owner",
      }),
    ]);
  });

  it("claimTenantOwner: ownerless → claimed; owned by another → already_owned", async () => {
    const driver = createSupabaseDriver({ url: "http://x", key: "k" });
    const { tenant } = await driver.createTenant({
      businessName: "Claim Pizza",
      ownerEmail: "owner@example.com",
    });
    expect(await driver.claimTenantOwner(tenant.id, EXISTING)).toBe("claimed");
    expect(tables.memberships).toEqual([
      expect.objectContaining({
        user_id: EXISTING,
        tenant_id: tenant.id,
        role: "owner",
      }),
    ]);
    expect(await driver.claimTenantOwner(tenant.id, EXISTING)).toBe("claimed");
    expect(await driver.claimTenantOwner(tenant.id, "someone-else")).toBe(
      "already_owned",
    );
    expect(tables.memberships).toHaveLength(1);
    expect(await driver.claimTenantOwner("nope", EXISTING)).toBe("not_found");
  });
});

describe("supabase storefront lookups skip blocked tenants (P1-8)", () => {
  it("getLocationBySlugs and listLocationsBySlug", async () => {
    tables.tenants = [
      {
        id: "t-ok",
        slug: "ok",
        name: "OK",
        status: "active",
        suspended_by_platform: false,
      },
      {
        id: "t-sus",
        slug: "sus",
        name: "Sus",
        status: "suspended",
        suspended_by_platform: true,
      },
      {
        id: "t-onb",
        slug: "onb",
        name: "Onb",
        status: "suspended",
        suspended_by_platform: false,
      },
      {
        id: "t-can",
        slug: "can",
        name: "Can",
        status: "cancelled",
        suspended_by_platform: false,
      },
    ];
    tables.locations = ["t-ok", "t-sus", "t-onb", "t-can"].map((t) => ({
      id: `loc-${t}`,
      tenant_id: t,
      name: "Main",
      slug: "main",
    }));
    const driver = createSupabaseDriver({ url: "http://x", key: "k" });
    expect((await driver.getLocationBySlugs("ok", "main"))?.id).toBe(
      "loc-t-ok",
    );
    expect(await driver.getLocationBySlugs("sus", "main")).toBeNull();
    expect(await driver.getLocationBySlugs("can", "main")).toBeNull();
    expect((await driver.getLocationBySlugs("onb", "main"))?.id).toBe(
      "loc-t-onb",
    );
    const ids = (await driver.listLocationsBySlug("main"))
      .map((l) => l.id)
      .sort();
    expect(ids).toEqual(["loc-t-ok", "loc-t-onb"]);
  });
});
