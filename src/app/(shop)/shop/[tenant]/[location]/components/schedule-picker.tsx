/**
 * Checkout "schedule for later" picker (audit P2-1): a store-day select plus a
 * time select, covering the whole `scheduling_horizon_days` (the old single
 * dropdown stopped at 64 slots, about 1.5 days of a 5-day horizon). Days and
 * times are in the store's zone, labelled with its abbreviation.
 *
 * `value` is "asap" or a slot's ISO instant; choosing the empty time option
 * goes back to ASAP. Changing the day while a time is chosen moves to that
 * day's first slot.
 */
"use client";

import { useState } from "react";
import type { SlotDay } from "@/lib/shop/scheduling";

export function SchedulePicker({
  days,
  value,
  onChange,
}: {
  days: SlotDay[];
  value: "asap" | string;
  onChange: (value: "asap" | string) => void;
}) {
  const chosenDay =
    value === "asap"
      ? undefined
      : days.find((d) => d.slots.some((s) => s.iso === value));
  const [browseKey, setBrowseKey] = useState<string | undefined>(undefined);
  const day = chosenDay ?? days.find((d) => d.key === browseKey) ?? days[0];

  if (!day) {
    return (
      <p className="min-h-11 flex-1 rounded-lg border p-3 text-sm text-muted-foreground">
        No times to schedule
      </p>
    );
  }

  return (
    <div className="flex flex-1 gap-2">
      <select
        aria-label="Schedule day"
        value={day.key}
        onChange={(e) => {
          const next = days.find((d) => d.key === e.target.value);
          setBrowseKey(next?.key);
          if (value !== "asap" && next?.slots[0]) onChange(next.slots[0].iso);
        }}
        className="min-h-11 min-w-0 flex-1 rounded-lg border bg-background px-2 text-base sm:text-sm"
      >
        {days.map((d) => (
          <option key={d.key} value={d.key}>
            {d.label}
          </option>
        ))}
      </select>
      <select
        aria-label="Schedule time"
        value={value === "asap" ? "" : value}
        onChange={(e) => onChange(e.target.value || "asap")}
        className="min-h-11 min-w-0 flex-1 rounded-lg border bg-background px-2 text-base sm:text-sm"
      >
        <option value="">Later…</option>
        {day.slots.map((s) => (
          <option key={s.iso} value={s.iso}>
            {s.label}
          </option>
        ))}
      </select>
    </div>
  );
}
