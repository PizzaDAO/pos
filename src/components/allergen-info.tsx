/**
 * Allergen block of the item sheet (storefront + till, read-only). Renders only
 * for a summary with data (see allergensForSelection): "Contains" / "May
 * contain" lists, any picked option without data, and ALWAYS the fixed
 * disclaimer. Never a free-from claim, never "none".
 */
"use client";

import { useId } from "react";
import {
  ALLERGEN_DISCLAIMER,
  type AllergenSummary,
} from "@/lib/allergens/display";

export function AllergenInfo({ summary }: { summary: AllergenSummary }) {
  const titleId = useId();
  return (
    <section
      aria-labelledby={titleId}
      className="rounded-lg border bg-muted/40 p-3 text-sm"
      data-testid="allergen-info"
    >
      <h3
        id={titleId}
        className="mb-1 text-sm font-semibold uppercase tracking-wide text-muted-foreground"
      >
        Allergens
      </h3>
      <dl className="space-y-1">
        {summary.contains.length > 0 && (
          <div>
            <dt className="inline font-semibold">Contains: </dt>
            <dd className="inline">{summary.contains.join(", ")}</dd>
          </div>
        )}
        {summary.mayContain.length > 0 && (
          <div>
            <dt className="inline font-semibold">May contain: </dt>
            <dd className="inline">{summary.mayContain.join(", ")}</dd>
          </div>
        )}
      </dl>
      {summary.unknownOptions.length > 0 && (
        <p className="mt-1">
          No allergen info for: {summary.unknownOptions.join(", ")}.
        </p>
      )}
      <p className="mt-2 text-muted-foreground">{ALLERGEN_DISCLAIMER}</p>
    </section>
  );
}
