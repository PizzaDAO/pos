/**
 * W6 P2-4: before migration 20261204000600 is applied, the Supabase driver reads
 * a missing location_allergen_display as "off" (null), logging once; any other
 * error still throws.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const next = vi.hoisted(() => ({
  error: null as { message: string; code?: string } | null,
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    from: () => {
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = () => q;
      q.maybeSingle = async () => ({ data: null, error: next.error });
      return q;
    },
  }),
}));

import { createSupabaseDriver, isMissingRelation } from "./supabase";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getAllergenDisplay with the table missing", () => {
  it("is silent 'off' for PGRST205 / 42P01, warning once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const driver = createSupabaseDriver({ url: "http://x", key: "k" });
    next.error = { message: "Could not find the table", code: "PGRST205" };
    expect(await driver.getAllergenDisplay("t", "l")).toBeNull();
    next.error = {
      message: 'relation "location_allergen_display" does not exist',
      code: "42P01",
    };
    expect(await driver.getAllergenDisplay("t", "l")).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("any other error still throws", async () => {
    const driver = createSupabaseDriver({ url: "http://x", key: "k" });
    next.error = { message: "boom", code: "57014" };
    await expect(driver.getAllergenDisplay("t", "l")).rejects.toThrow(/boom/);
  });

  it("isMissingRelation", () => {
    expect(isMissingRelation({ code: "PGRST205" })).toBe(true);
    expect(isMissingRelation({ code: "42P01" })).toBe(true);
    expect(isMissingRelation({ code: "PGRST116" })).toBe(false);
  });
});
