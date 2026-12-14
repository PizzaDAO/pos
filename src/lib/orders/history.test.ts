/**
 * Pure rules of the order history search (pos.md P1-6): search sanitizing (the
 * term goes into a PostgREST or() filter), matching, business-day ranges across
 * DST and cutoffs, and the keyset cursor.
 */
import { describe, expect, it } from "vitest";
import {
  businessDayRange,
  decodeCursor,
  encodeCursor,
  ilikeMatch,
  matchesHistorySearch,
  parseHistorySearch,
  phonePattern,
  textPattern,
  todayAt,
  utcTimestamp,
} from "./history";

describe("parseHistorySearch", () => {
  it("keeps letters, digits, spaces, apostrophes and hyphens only", () => {
    expect(parseHistorySearch("  O'Brien-Smith ")).toEqual({
      text: "O'Brien-Smith",
      digits: null,
    });
    expect(parseHistorySearch("ada),id.neq.(x")?.text).toBe("ada id neq x");
    expect(parseHistorySearch('a*b%c_d"e\\f:g,h')?.text).toBe(
      "a b c d e f g h",
    );
    expect(parseHistorySearch("Zoë")?.text).toBe("Zoë");
    for (const raw of ["ada),id.neq.(x", "*", "%%", "a,b", 'x"y', "(z)"]) {
      expect(
        textPattern(parseHistorySearch(raw) ?? { text: "q", digits: null }),
      ).not.toMatch(/[,.:()"\\%]/);
    }
  });

  it("is null for nothing searchable, and caps the length", () => {
    expect(parseHistorySearch("")).toBeNull();
    expect(parseHistorySearch("  ,.() ")).toBeNull();
    expect(parseHistorySearch(null)).toBeNull();
    expect(parseHistorySearch("a".repeat(200))!.text).toHaveLength(64);
  });

  it("searches the phone only for a digits-only term of 4+ digits", () => {
    expect(parseHistorySearch("(555) 010-4242")).toEqual({
      text: "555 010-4242",
      digits: "5550104242",
    });
    expect(parseHistorySearch("12")?.digits).toBeNull();
    expect(parseHistorySearch("123")?.digits).toBeNull();
    expect(parseHistorySearch("1234")?.digits).toBe("1234");
    expect(parseHistorySearch("Bob 555")?.digits).toBeNull();
  });
});

describe("matching (the mock mirror of the SQL)", () => {
  it("ilike with * wildcards, case-insensitive, regex characters literal", () => {
    expect(ilikeMatch("Ada Lovelace", "*ada*love*")).toBe(true);
    expect(ilikeMatch("Ada Lovelace", "*love*ada*")).toBe(false);
    expect(ilikeMatch("a.b", "*a.b*")).toBe(true);
    expect(ilikeMatch("axb", "*a.b*")).toBe(false);
    expect(ilikeMatch(null, "*")).toBe(false);
    expect(phonePattern("4242")).toBe("*4242*");
  });

  it("matches number, contact name, call-out name and phone digits", () => {
    const order = {
      order_number: "1042",
      fulfillment: {
        contact: { name: "Grace Hopper", phone: "+1 (555) 222-9999" },
      },
      core_ext: { callout_name: "Amazing Grace" },
    } as unknown as Parameters<typeof matchesHistorySearch>[0];
    const m = (q: string) =>
      matchesHistorySearch(order, parseHistorySearch(q)!);
    expect(m("1042")).toBe(true);
    expect(m("hopper")).toBe(true);
    expect(m("amazing")).toBe(true);
    expect(m("2229999")).toBe(true);
    expect(m("555-222")).toBe(true);
    expect(m("ada")).toBe(false);
    expect(m("8888")).toBe(false);
    // One run of digits in the stripped phone, not digits scattered through it.
    expect(m("5299")).toBe(false);
    expect(m("2-2-2-9")).toBe(true);
    // Too few digits never search the phone.
    expect(m("999")).toBe(false);
  });
});

describe("business days", () => {
  it("is the local day as a half-open UTC range", () => {
    expect(businessDayRange("2026-12-03", "America/New_York")).toEqual({
      from: "2026-12-03T05:00:00.000Z",
      to: "2026-12-04T05:00:00.000Z",
    });
  });

  it("handles both DST changes (23 and 25 hour days)", () => {
    const spring = businessDayRange("2026-03-08", "America/New_York");
    expect(spring).toEqual({
      from: "2026-03-08T05:00:00.000Z",
      to: "2026-03-09T04:00:00.000Z",
    });
    const fall = businessDayRange("2026-11-01", "America/New_York");
    expect(fall).toEqual({
      from: "2026-11-01T04:00:00.000Z",
      to: "2026-11-02T05:00:00.000Z",
    });
  });

  it("applies the business-day cutoff and falls back to UTC on a bad zone", () => {
    expect(businessDayRange("2026-12-03", "America/New_York", 240)).toEqual({
      from: "2026-12-03T09:00:00.000Z",
      to: "2026-12-04T09:00:00.000Z",
    });
    expect(businessDayRange("2026-12-03", "Not/AZone")).toEqual({
      from: "2026-12-03T00:00:00.000Z",
      to: "2026-12-04T00:00:00.000Z",
    });
    expect(() => businessDayRange("2026-02-31", "UTC")).toThrow();
  });

  it("today is the store's date, not the server's", () => {
    const at = new Date("2026-12-04T03:00:00.000Z"); // 22:00 Dec 3 in New York
    expect(todayAt("America/New_York", 0, at)).toBe("2026-12-03");
    expect(todayAt("UTC", 0, at)).toBe("2026-12-04");
  });
});

describe("cursor", () => {
  const id = "a1b2c3d4-0000-4000-8000-000000000001";
  it("round-trips and keeps Postgres microseconds", () => {
    const c = { created_at: "2026-12-03T17:00:00.123456+00:00", id };
    expect(decodeCursor(encodeCursor(c))).toEqual({
      created_at: "2026-12-03T17:00:00.123456Z",
      id,
    });
    expect(utcTimestamp("2026-12-03T12:00:00-05:00")).toBe(
      "2026-12-03T17:00:00.000Z",
    );
  });

  it("refuses anything else", () => {
    expect(decodeCursor(null)).toBeNull();
    for (const bad of [
      "x",
      `2026-12-03_${id}`,
      "2026-12-03T17:00:00Z_not-a-uuid",
      `2026-12-03T17:00:00Z),or(_${id}`,
    ]) {
      expect(() => decodeCursor(bad)).toThrow();
    }
  });
});
