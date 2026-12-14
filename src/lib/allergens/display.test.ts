import { describe, expect, it } from "vitest";
import { ALLERGENS, EU_ALLERGENS, US_ALLERGENS } from "@openpizza/core";
import {
  ALLERGEN_DISCLAIMER,
  ALLERGEN_DISCLAIMER_VERSION,
  LABELS,
  allergenDisplayActive,
  allergenLabel,
  allergensForSelection,
  buildMenuAllergens,
  type MenuAllergens,
} from "./display";

const menu = {
  categories: [
    {
      items: [
        {
          id: "item-1",
          sizes: [{ id: "size-s" }, { id: "size-l" }],
          modifierGroups: [
            { modifiers: [{ id: "mod-pep" }, { id: "mod-mush" }] },
          ],
        },
        { id: "item-2", sizes: [], modifierGroups: [] },
      ],
    },
  ],
};

const pub = (location_ids: string[] | null = null) => ({
  version: "v2",
  published_at: "2026-12-01T10:00:00.000Z",
  location_ids,
});

const row = (
  target_type: "item" | "size" | "modifier",
  target_id: string,
  contains: string[],
  may_contain: string[] = [],
) => ({ target_type, target_id, contains, may_contain, tags: ["gluten_free"] });

describe("buildMenuAllergens", () => {
  it("null without a publication", () => {
    expect(buildMenuAllergens(menu, null, "loc-1")).toBeNull();
  });

  it("null when the publication is limited to other locations", () => {
    expect(
      buildMenuAllergens(
        menu,
        { publication: pub(["loc-2"]), rows: [] },
        "loc-1",
      ),
    ).toBeNull();
    expect(
      buildMenuAllergens(
        menu,
        { publication: pub(["loc-1"]), rows: [] },
        "loc-1",
      ),
    ).not.toBeNull();
  });

  it("keeps only rows for targets on this menu, and never the tags", () => {
    const out = buildMenuAllergens(
      menu,
      {
        publication: pub(),
        rows: [
          row("item", "item-1", ["wheat", "milk"]),
          row("size", "size-l", ["wheat", "milk", "eggs"]),
          row("modifier", "mod-pep", ["soy"]),
          row("item", "not-on-menu", ["fish"]),
          row("size", "item-1", ["fish"]), // wrong type for that id
        ],
      },
      "loc-1",
    )!;
    expect(Object.keys(out.items)).toEqual(["item-1"]);
    expect(Object.keys(out.sizes)).toEqual(["size-l"]);
    expect(Object.keys(out.modifiers)).toEqual(["mod-pep"]);
    expect(JSON.stringify(out)).not.toContain("gluten_free");
    expect(out.version).toBe("v2");
  });
});

describe("allergensForSelection", () => {
  const data: MenuAllergens = {
    version: "v2",
    published_at: "2026-12-01T10:00:00.000Z",
    items: {
      "item-1": { contains: ["wheat", "milk"], may_contain: ["sesame"] },
      "item-empty": { contains: [], may_contain: [] },
    },
    sizes: {
      "size-l": { contains: ["wheat", "milk", "eggs"], may_contain: [] },
    },
    modifiers: {
      "mod-pep": { contains: ["soy"], may_contain: ["milk", "peanuts"] },
    },
  };

  it("item row when the size has none", () => {
    expect(
      allergensForSelection(data, {
        itemId: "item-1",
        sizeId: "size-s",
        modifiers: [],
      }),
    ).toEqual({
      contains: ["Wheat", "Milk"],
      mayContain: ["Sesame"],
      unknownOptions: [],
    });
  });

  it("a size row beats the item row", () => {
    expect(
      allergensForSelection(data, {
        itemId: "item-1",
        sizeId: "size-l",
        modifiers: [],
      }),
    ).toEqual({
      contains: ["Wheat", "Milk", "Eggs"],
      mayContain: [],
      unknownOptions: [],
    });
  });

  it("a modifier adds its allergens; 'contains' wins over 'may contain'", () => {
    const s = allergensForSelection(data, {
      itemId: "item-1",
      sizeId: null,
      modifiers: [
        { id: "mod-pep", name: "Pepperoni" },
        { id: "mod-mush", name: "Mushrooms" },
      ],
    })!;
    expect(s.contains).toEqual(["Wheat", "Milk", "Soy"]);
    expect(s.mayContain).toEqual(["Sesame", "Peanuts"]);
    expect(s.unknownOptions).toEqual(["Mushrooms"]);
  });

  it("nothing for an item with no data, or with empty lists (never 'none')", () => {
    expect(
      allergensForSelection(data, {
        itemId: "item-2",
        sizeId: null,
        modifiers: [],
      }),
    ).toBeNull();
    expect(
      allergensForSelection(data, {
        itemId: "item-empty",
        sizeId: null,
        modifiers: [],
      }),
    ).toBeNull();
    expect(
      allergensForSelection(undefined, {
        itemId: "item-1",
        sizeId: null,
        modifiers: [],
      }),
    ).toBeNull();
  });

  it("a modifier row alone (no item or size data) shows nothing", () => {
    expect(
      allergensForSelection(data, {
        itemId: "item-2",
        sizeId: null,
        modifiers: [{ id: "mod-pep", name: "Pepperoni" }],
      }),
    ).toBeNull();
  });

  it("US and EU codes for one allergen show once", () => {
    const d: MenuAllergens = {
      ...data,
      items: {
        x: {
          contains: ["milk", "eu:milk", "eu:celery", "tree_nuts", "eu:nuts"],
          may_contain: [],
        },
      },
    };
    expect(
      allergensForSelection(d, { itemId: "x", sizeId: null, modifiers: [] })!
        .contains,
    ).toEqual(["Milk", "Celery", "Tree nuts"]);
  });
});

describe("labels and the switch", () => {
  it("labels known codes only; anything else is dropped", () => {
    expect(allergenLabel("tree_nuts")).toBe("Tree nuts");
    expect(allergenLabel("gluten")).toBe("Gluten");
    expect(allergenLabel("eu:cereals_gluten")).toBe("Gluten (cereals)");
    for (const bad of [
      "none",
      "gluten_free",
      "",
      "eu:new_thing",
      "toString",
      "__proto__",
    ]) {
      expect(allergenLabel(bad)).toBeNull();
    }
  });

  it("covers every core allergen code (US list, ALLERGENS, EU 14)", () => {
    for (const c of [...ALLERGENS, ...US_ALLERGENS])
      expect(LABELS[c]).toBeTruthy();
    for (const c of EU_ALLERGENS) expect(LABELS[`eu:${c}`]).toBeTruthy();
  });

  it("'none', 'gluten_free' and empty strings never render or ship", () => {
    const junk = ["none", "gluten_free", "", "dairy_free"];
    const out = buildMenuAllergens(
      menu,
      {
        publication: pub(),
        rows: [
          row("item", "item-1", [...junk, "milk"], junk),
          row("item", "item-2", junk, junk),
        ],
      },
      "loc-1",
    )!;
    expect(out.items["item-1"]).toEqual({
      contains: ["milk"],
      may_contain: [],
    });
    expect(out.items["item-2"]).toEqual({ contains: [], may_contain: [] });
    expect(
      allergensForSelection(out, {
        itemId: "item-2",
        sizeId: null,
        modifiers: [],
      }),
    ).toBeNull();
    const direct: MenuAllergens = {
      version: "x",
      published_at: "x",
      items: { a: { contains: junk, may_contain: ["none"] } },
      sizes: {},
      modifiers: {},
    };
    expect(
      allergensForSelection(direct, {
        itemId: "a",
        sizeId: null,
        modifiers: [],
      }),
    ).toBeNull();
  });

  it("the disclaimer is short, plain and versioned by its text", () => {
    expect(ALLERGEN_DISCLAIMER).toMatch(/cross-contact/);
    expect(ALLERGEN_DISCLAIMER).not.toMatch(/free/i);
    expect(ALLERGEN_DISCLAIMER_VERSION).toMatch(/^d1-[0-9a-f]{8}$/);
  });

  it("active only when on AND the accepted wording is current", () => {
    expect(allergenDisplayActive(null)).toBe(false);
    expect(
      allergenDisplayActive({
        enabled: false,
        disclaimer_version: ALLERGEN_DISCLAIMER_VERSION,
      }),
    ).toBe(false);
    expect(
      allergenDisplayActive({
        enabled: true,
        disclaimer_version: "d1-00000000",
      }),
    ).toBe(false);
    expect(
      allergenDisplayActive({
        enabled: true,
        disclaimer_version: ALLERGEN_DISCLAIMER_VERSION,
      }),
    ).toBe(true);
  });
});
