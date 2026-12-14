/**
 * The item-sheet allergen block: positive lists only, the disclaimer always
 * rendered with the data, labelled for assistive tech.
 */
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AllergenInfo } from "@/components/allergen-info";
import { ALLERGEN_DISCLAIMER } from "./display";

const html = (summary: Parameters<typeof AllergenInfo>[0]["summary"]) =>
  renderToStaticMarkup(createElement(AllergenInfo, { summary }));

describe("AllergenInfo", () => {
  it("shows Contains / May contain with the disclaimer, in a labelled section", () => {
    const out = html({
      contains: ["Wheat", "Milk"],
      mayContain: ["Sesame"],
      unknownOptions: [],
    });
    expect(out).toContain('Contains: </dt><dd class="inline">Wheat, Milk</dd>');
    expect(out).toContain('May contain: </dt><dd class="inline">Sesame</dd>');
    expect(out).toContain(ALLERGEN_DISCLAIMER);
    expect(out).toMatch(
      /<section aria-labelledby="([^"]+)"[^>]*>.*<h3 id="\1"/,
    );
    expect(out).not.toMatch(/free|none/i);
  });

  it("omits an empty list and names options without data", () => {
    const out = html({
      contains: ["Soy"],
      mayContain: [],
      unknownOptions: ["Mushrooms"],
    });
    expect(out).not.toContain("May contain");
    expect(out).toContain("No allergen info for: Mushrooms.");
    expect(out).toContain(ALLERGEN_DISCLAIMER);
  });
});
