/**
 * `listOrderHistory` on the Supabase driver builds ONE PostgREST request with
 * every filter in SQL (pos.md P1-6, P2-4): tenant + location first, the date
 * range, channels / statuses, the search as an or() tree (sanitized terms
 * only), and the keyset with the search nested inside it. The real supabase-js
 * builder runs; only `fetch` is stubbed to capture the URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSupabaseDriver } from "./supabase";
import { parseHistorySearch } from "@/lib/orders/history";

const T = "10000000-0000-0000-0000-000000000001";
const L = "10000000-0000-0000-0000-000000000101";
const ID = "a1b2c3d4-0000-4000-8000-000000000001";

let urls: URL[] = [];
let rows: unknown[] = [];
/** Answer requests whose URL contains this with a PostgREST error. */
let failWhen: string | null = null;

beforeEach(() => {
  urls = [];
  rows = [];
  failWhen = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      urls.push(
        new URL(
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        ),
      );
      const last = urls[urls.length - 1]!;
      if (failWhen && decodeURIComponent(last.search).includes(failWhen)) {
        return new Response(
          JSON.stringify({
            code: "42703",
            message: "column orders.contact_phone_digits does not exist",
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const driver = () => createSupabaseDriver({ url: "http://pg.test", key: "k" });

describe("Supabase listOrderHistory", () => {
  it("filters tenant, location, range, channels and statuses in SQL, newest first, header columns", async () => {
    await driver().listOrderHistory(T, L, {
      from: "2026-12-03T05:00:00.000Z",
      to: "2026-12-04T05:00:00.000Z",
      channels: ["in_store"],
      statuses: ["placed", "paid"],
      excludeStatuses: ["draft", "abandoned"],
      limit: 26,
    });
    expect(urls).toHaveLength(1);
    const u = urls[0]!;
    expect(u.pathname).toBe("/rest/v1/orders");
    const p = u.searchParams;
    expect(p.get("tenant_id")).toBe(`eq.${T}`);
    expect(p.get("location_id")).toBe(`eq.${L}`);
    expect(p.getAll("created_at")).toEqual([
      "gte.2026-12-03T05:00:00.000Z",
      "lt.2026-12-04T05:00:00.000Z",
    ]);
    expect(p.get("channel")).toBe("in.(in_store)");
    expect(p.getAll("status")).toEqual([
      "in.(placed,paid)",
      "not.in.(draft,abandoned)",
    ]);
    expect(p.get("order")).toBe("created_at.desc,id.desc");
    expect(p.get("limit")).toBe("26");
    // Header columns only: no item graph is read for a history page.
    expect(p.get("select")).not.toContain("*");
    expect(p.get("select")).toContain("fulfillment");
  });

  it("searches number, contact name, call-out name and phone in one or()", async () => {
    await driver().listOrderHistory(T, L, {
      search: parseHistorySearch("555-0104"),
      limit: 5,
    });
    expect(urls[0]!.searchParams.get("or")).toBe(
      "(order_number.ilike.*555-0104*,fulfillment->contact->>name.ilike.*555-0104*," +
        "core_ext->>callout_name.ilike.*555-0104*,contact_phone_digits.like.*5550104*)",
    );
    urls = [];
    await driver().listOrderHistory(T, L, {
      search: parseHistorySearch("ada),id.neq.(x"),
      limit: 5,
    });
    const or = urls[0]!.searchParams.get("or")!;
    expect(or).toContain("name.ilike.*ada*id*neq*x*");
    expect(or).not.toContain("phone");
  });

  it("searches the phone only with 4+ digits", async () => {
    await driver().listOrderHistory(T, L, {
      search: parseHistorySearch("555"),
      limit: 5,
    });
    expect(urls[0]!.searchParams.get("or")).not.toContain(
      "contact_phone_digits",
    );
  });

  it("before the contact_phone_digits migration, retries the search without the phone term", async () => {
    failWhen = "contact_phone_digits";
    rows = [];
    await expect(
      driver().listOrderHistory(T, L, {
        search: parseHistorySearch("0104-4242"),
        limit: 5,
      }),
    ).resolves.toEqual([]);
    expect(urls).toHaveLength(2);
    expect(urls[1]!.searchParams.get("or")).not.toContain("phone");
    expect(urls[1]!.searchParams.get("or")).toContain(
      "order_number.ilike.*0104-4242*",
    );
    // A failure of a search with no phone term is not swallowed.
    urls = [];
    failWhen = "ilike";
    await expect(
      driver().listOrderHistory(T, L, {
        search: parseHistorySearch("ada"),
        limit: 5,
      }),
    ).rejects.toThrow();
    expect(urls).toHaveLength(1);
  });

  it("nests the search inside the keyset so both apply", async () => {
    await driver().listOrderHistory(T, L, {
      search: parseHistorySearch("ada"),
      before: { created_at: "2026-12-03T17:00:00.123456+00:00", id: ID },
      limit: 5,
    });
    const c = "2026-12-03T17:00:00.123456Z";
    const s =
      "or(order_number.ilike.*ada*,fulfillment->contact->>name.ilike.*ada*,core_ext->>callout_name.ilike.*ada*)";
    expect(urls[0]!.searchParams.getAll("or")).toEqual([
      `(and(created_at.lt.${c},${s}),and(created_at.eq.${c},id.lt.${ID},${s}))`,
    ]);
  });

  it("refuses a malformed cursor or an unsanitized term before any request", async () => {
    await expect(
      driver().listOrderHistory(T, L, {
        before: { created_at: "x),or(", id: ID },
        limit: 5,
      }),
    ).rejects.toThrow();
    await expect(
      driver().listOrderHistory(T, L, {
        search: { text: "a,b", digits: null },
        limit: 5,
      }),
    ).rejects.toThrow();
    expect(urls).toHaveLength(0);
  });

  it("maps rows to history heads", async () => {
    rows = [
      {
        id: ID,
        tenant_id: T,
        location_id: L,
        status: "paid",
        channel: "online_pickup",
        currency: "USD",
        order_number: "1042",
        totals: { total_cents: 1000 },
        discount_cents: 0,
        fulfillment: { type: "pickup", contact: { name: "Ada", phone: null } },
        core_ext: null,
        created_at: "2026-12-03T17:00:00.123456+00:00",
      },
    ];
    const [h] = await driver().listOrderHistory(T, L, { limit: 5 });
    expect(h).toMatchObject({
      id: ID,
      channel: "online_pickup",
      order_number: "1042",
      core_ext: null,
    });
    expect(h!.created_at).toBe("2026-12-03T17:00:00.123456+00:00");
  });
});
