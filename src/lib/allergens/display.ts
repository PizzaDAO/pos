/**
 * Allergen display (storefront + till), shared by server and client.
 *
 * Backofhouse publishes an allergen matrix into `menu_allergen_rows` (latest
 * publication only): an `item` row is the item as a whole, a `size` row is the
 * full item at that size, and a `modifier` row is what that modifier ADDS.
 * Rows exist only where backofhouse knows the recipe: a missing row means
 * "unknown", never "allergen free".
 *
 * Display rules (Snax, D1, 2026-12-03):
 *   - Off by default, per location; only an owner can turn it on, and only after
 *     accepting ALLERGEN_DISCLAIMER (who and when are recorded). Changing the
 *     wording changes ALLERGEN_DISCLAIMER_VERSION, which turns display off again
 *     until an owner re-accepts.
 *   - Only positive lists: "Contains" and "May contain". Never a free-from claim
 *     (dietary `tags` such as gluten_free are deliberately NOT shown), and
 *     nothing at all for an item with no data or with empty lists (no "none").
 *   - The disclaimer always renders with the data.
 */

/**
 * DRAFT wording: needs Snax's approval before any owner turns the toggle on.
 * Any edit here changes ALLERGEN_DISCLAIMER_VERSION and so requires every owner
 * to accept again.
 */
export const ALLERGEN_DISCLAIMER =
  "Allergen info is provided by the restaurant and may change. Kitchens handle common allergens, so cross-contact is possible. Ask staff before ordering if you have a severe allergy.";

/** Shown when the deployment switch (ALLERGEN_DISPLAY_ENABLED) is off. */
export const ALLERGEN_DISPLAY_NOT_AVAILABLE =
  "Allergen display is not available yet: the customer disclaimer is waiting for final approval. You can turn it on here once it is.";

/** FNV-1a (32-bit, hex) of a string: stable on server and client. */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Identifies the exact disclaimer text an owner accepted. */
export const ALLERGEN_DISCLAIMER_VERSION = `d1-${fnv1a(ALLERGEN_DISCLAIMER)}`;

/** One target's published lists (raw codes, e.g. "milk", "eu:celery"). */
export interface AllergenEntry {
  contains: string[];
  may_contain: string[];
}

/**
 * What a menu payload carries when display is on: the latest publication's
 * rows, limited to targets on this location's menu. Absent when display is off.
 */
export interface MenuAllergens {
  version: string;
  published_at: string;
  items: Record<string, AllergenEntry>;
  sizes: Record<string, AllergenEntry>;
  modifiers: Record<string, AllergenEntry>;
}

/**
 * Every code that may be shown. Keep in step with core's ALLERGENS and
 * EU_ALLERGENS (display.test.ts checks it).
 */
export const LABELS: Readonly<Record<string, string>> = {
  milk: "Milk",
  eggs: "Eggs",
  fish: "Fish",
  shellfish: "Shellfish",
  tree_nuts: "Tree nuts",
  peanuts: "Peanuts",
  wheat: "Wheat",
  gluten: "Gluten",
  soy: "Soy",
  sesame: "Sesame",
  "eu:cereals_gluten": "Gluten (cereals)",
  "eu:crustaceans": "Crustaceans",
  "eu:eggs": "Eggs",
  "eu:fish": "Fish",
  "eu:peanuts": "Peanuts",
  "eu:soybeans": "Soy",
  "eu:milk": "Milk",
  "eu:nuts": "Tree nuts",
  "eu:celery": "Celery",
  "eu:mustard": "Mustard",
  "eu:sesame": "Sesame",
  "eu:sulphites": "Sulphites",
  "eu:lupin": "Lupin",
  "eu:molluscs": "Molluscs",
};

/**
 * Human label for a KNOWN allergen code ("tree_nuts" -> "Tree nuts"), else
 * null. Only codes in LABELS (core's ALLERGENS plus the EU 14, "eu:"-prefixed)
 * are ever shown: anything else ("none", "gluten_free", "", a typo) is dropped,
 * so no free-from or "none" text can reach a guest.
 */
export function allergenLabel(code: string): string | null {
  return Object.prototype.hasOwnProperty.call(LABELS, code)
    ? LABELS[code]!
    : null;
}

/** Only the known codes of `codes`. */
function knownCodes(codes: readonly string[]): string[] {
  return codes.filter((c) => allergenLabel(c) !== null);
}

/** Labels of the known `codes`, de-duplicated (US + EU codes show once). */
function labels(codes: Iterable<string>): string[] {
  const out: string[] = [];
  for (const c of codes) {
    const l = allergenLabel(c);
    if (l !== null && !out.includes(l)) out.push(l);
  }
  return out;
}

interface RowLike {
  target_type: "item" | "size" | "modifier";
  target_id: string;
  contains: string[];
  may_contain: string[];
}

interface MenuLike {
  categories: {
    items: {
      id: string;
      sizes: { id: string }[];
      modifierGroups: { modifiers: { id: string }[] }[];
    }[];
  }[];
}

/**
 * The payload for one location's menu, or null when nothing applies: no
 * publication, or a publication limited to other locations. Rows for targets
 * not on this menu are dropped (smaller payload, nothing foreign).
 */
export function buildMenuAllergens(
  menu: MenuLike,
  latest: {
    publication: {
      version: string;
      published_at: string;
      location_ids: string[] | null;
    };
    rows: RowLike[];
  } | null,
  locationId: string,
): MenuAllergens | null {
  if (!latest) return null;
  const { publication, rows } = latest;
  if (
    publication.location_ids &&
    !publication.location_ids.includes(locationId)
  ) {
    return null;
  }
  const ids = {
    item: new Set<string>(),
    size: new Set<string>(),
    modifier: new Set<string>(),
  };
  for (const c of menu.categories) {
    for (const i of c.items) {
      ids.item.add(i.id);
      for (const s of i.sizes) ids.size.add(s.id);
      for (const g of i.modifierGroups)
        for (const m of g.modifiers) ids.modifier.add(m.id);
    }
  }
  const out: MenuAllergens = {
    version: publication.version,
    published_at: publication.published_at,
    items: {},
    sizes: {},
    modifiers: {},
  };
  const bucket = { item: out.items, size: out.sizes, modifier: out.modifiers };
  for (const r of rows) {
    if (!ids[r.target_type]?.has(r.target_id)) continue;
    bucket[r.target_type][r.target_id] = {
      contains: knownCodes(r.contains),
      may_contain: knownCodes(r.may_contain),
    };
  }
  return out;
}

/** What to show for one configured line. */
export interface AllergenSummary {
  contains: string[];
  mayContain: string[];
  /** Picked options with no published data (their allergens are unknown). */
  unknownOptions: string[];
}

/**
 * Allergens of an item as configured: the size row replaces the item row (it is
 * the full item at that size), and each picked modifier adds its row. Null when
 * the item has no data at this size, or when every list is empty: the UI then
 * shows nothing (never "none", never "free from").
 */
export function allergensForSelection(
  data: MenuAllergens | null | undefined,
  input: {
    itemId: string;
    sizeId: string | null;
    modifiers: { id: string; name: string }[];
  },
): AllergenSummary | null {
  if (!data) return null;
  const base =
    (input.sizeId ? data.sizes[input.sizeId] : undefined) ??
    data.items[input.itemId];
  if (!base) return null;
  const contains: string[] = [...base.contains];
  const may: string[] = [...base.may_contain];
  const unknownOptions: string[] = [];
  for (const m of input.modifiers) {
    const row = data.modifiers[m.id];
    if (!row) {
      if (!unknownOptions.includes(m.name)) unknownOptions.push(m.name);
      continue;
    }
    contains.push(...row.contains);
    may.push(...row.may_contain);
  }
  const c = labels(contains);
  const mc = labels(may).filter((l) => !c.includes(l));
  if (c.length === 0 && mc.length === 0) return null;
  return { contains: c, mayContain: mc, unknownOptions };
}

/** The stored per-location display setting is in force (on + current wording). */
export function allergenDisplayActive(
  setting:
    | { enabled: boolean; disclaimer_version: string | null }
    | null
    | undefined,
): boolean {
  return (
    !!setting?.enabled &&
    setting.disclaimer_version === ALLERGEN_DISCLAIMER_VERSION
  );
}
