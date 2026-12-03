/**
 * Online-ordering scheduling + store-hours gate (Phase 4). PURE functions over
 * `FulfillmentSettings` so the storefront, checkout, and order-intake validation
 * all agree on whether a requested fulfillment time is acceptable.
 *
 * Model:
 *  - ASAP is allowed only when the store is OPEN now AND the promised-ready time
 *    (now + prep) still falls inside today's window.
 *  - A SCHEDULED time must be (a) within the booking horizon, (b) at least
 *    prep + lead minutes in the future, and (c) inside an open window for its
 *    weekday.
 *
 * Time zones: settings hold local "HH:MM" in the LOCATION's IANA zone
 * (`locations.timezone`). Every function takes that zone and reads the weekday
 * and minute of an instant in it (Intl, so DST is handled by the tz database),
 * never the runtime's clock: the server (UTC on Vercel), the customer's browser
 * and a till in another zone all get the same answer. Windows that close after
 * midnight (11:00-02:00) belong to the day they open on.
 *
 * Fail-safe: a missing or unknown zone means we cannot tell local time, so the
 * store reads as CLOSED (no ASAP, no slots, every scheduled time refused, with
 * `TIMEZONE_UNSET_REASON`). Taking orders at the wrong hours is worse than
 * pausing online ordering until the location's zone is fixed.
 */
import type { DayHours, FulfillmentSettings } from "@/lib/db";

/** Shown when pickup and delivery are both switched off for the location. */
export const ORDERING_OFF_REASON =
  "This store isn't taking online orders right now.";

/** Shown when the location has no usable IANA time zone (see the header). */
export const TIMEZONE_UNSET_REASON =
  "Online ordering is paused: this store's time zone is not set.";

const DAY_MS = 24 * 60 * 60 * 1000;

function parseHm(hm: string): number {
  const [h, m] = hm.split(":").map((x) => Number.parseInt(x, 10));
  return (h ?? 0) * 60 + (m ?? 0);
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const clockFormatters = new Map<string, Intl.DateTimeFormat | null>();

function clockFormatter(timeZone: string): Intl.DateTimeFormat | null {
  let f = clockFormatters.get(timeZone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      f = null; // unknown zone
    }
    clockFormatters.set(timeZone, f);
  }
  return f;
}

/** The zone if this runtime knows it, else null (missing / blank / unknown). */
export function usableTimeZone(
  timeZone: string | null | undefined,
): string | null {
  const tz = timeZone?.trim();
  if (!tz) return null;
  return clockFormatter(tz) ? tz : null;
}

/**
 * Weekday (0 = Sunday) and minutes past local midnight of `at` in `timeZone`.
 * Null when the zone is unusable.
 */
export function localWeekdayMinutes(
  at: Date,
  timeZone: string | null | undefined,
): { weekday: number; minutes: number } | null {
  const tz = usableTimeZone(timeZone);
  if (!tz || Number.isNaN(at.getTime())) return null;
  const parts: Record<string, string> = {};
  for (const p of clockFormatter(tz)!.formatToParts(at))
    parts[p.type] = p.value;
  const weekday = WEEKDAYS[parts.weekday ?? ""];
  if (weekday === undefined) return null;
  const minutes = (Number(parts.hour) % 24) * 60 + Number(parts.minute);
  return { weekday, minutes };
}

function dayHoursFor(hours: DayHours[], weekday: number): DayHours | undefined {
  return hours.find((h) => h.weekday === weekday);
}

/**
 * Is the store open at `at`, read in the location's `timeZone`? Handles windows
 * that wrap past midnight (open > close means it closes the next morning).
 * False when the zone is unusable (fail-safe, see the header).
 */
export function isOpenAt(
  hours: DayHours[],
  at: Date,
  timeZone: string | null | undefined,
): boolean {
  const local = localWeekdayMinutes(at, timeZone);
  if (!local) return false;
  const today = dayHoursFor(hours, local.weekday);
  const mins = local.minutes;
  if (today && !today.closed) {
    const open = parseHm(today.open);
    const close = parseHm(today.close);
    if (open <= close) {
      if (mins >= open && mins < close) return true;
    } else {
      // Wraps midnight: open in the evening portion of today.
      if (mins >= open) return true;
    }
  }
  // Spillover from YESTERDAY's wrapping window into the early morning.
  const yesterday = dayHoursFor(hours, (local.weekday + 6) % 7);
  if (yesterday && !yesterday.closed) {
    const open = parseHm(yesterday.open);
    const close = parseHm(yesterday.close);
    if (open > close && mins < close) return true;
  }
  return false;
}

/** The promised-ready time for an ASAP order = now + prep minutes. */
export function asapPromisedAt(settings: FulfillmentSettings, now: Date): Date {
  return new Date(now.getTime() + settings.prep_minutes * 60_000);
}

export interface AsapAvailability {
  available: boolean;
  promisedAt?: string;
  reason?: string;
}

/** Whether ASAP ordering is currently possible (open now + ready before close). */
export function asapAvailability(
  settings: FulfillmentSettings,
  now: Date,
  timeZone: string | null | undefined,
): AsapAvailability {
  if (!usableTimeZone(timeZone)) {
    return { available: false, reason: TIMEZONE_UNSET_REASON };
  }
  if (!isOpenAt(settings.hours, now, timeZone)) {
    return { available: false, reason: "The store is currently closed." };
  }
  const ready = asapPromisedAt(settings, now);
  if (!isOpenAt(settings.hours, ready, timeZone)) {
    return {
      available: false,
      reason: "Too close to closing for an ASAP order.",
    };
  }
  return { available: true, promisedAt: ready.toISOString() };
}

export interface ScheduleCheck {
  ok: boolean;
  promisedAt?: string;
  reason?: string;
}

/**
 * Validate a requested scheduled time against horizon, lead time, and hours.
 * Returns the promised-ready ISO time (the scheduled time itself) on success.
 */
export function checkScheduledTime(
  settings: FulfillmentSettings,
  now: Date,
  scheduledFor: Date,
  timeZone: string | null | undefined,
): ScheduleCheck {
  if (Number.isNaN(scheduledFor.getTime())) {
    return { ok: false, reason: "Invalid time." };
  }
  if (!usableTimeZone(timeZone)) {
    return { ok: false, reason: TIMEZONE_UNSET_REASON };
  }
  const leadMs =
    (settings.prep_minutes + settings.scheduling_lead_minutes) * 60_000;
  if (scheduledFor.getTime() < now.getTime() + leadMs) {
    return {
      ok: false,
      reason: `Choose a time at least ${
        settings.prep_minutes + settings.scheduling_lead_minutes
      } minutes from now.`,
    };
  }
  const horizonMs = settings.scheduling_horizon_days * DAY_MS;
  if (scheduledFor.getTime() > now.getTime() + horizonMs) {
    return {
      ok: false,
      reason: `Schedule within ${settings.scheduling_horizon_days} days.`,
    };
  }
  if (!isOpenAt(settings.hours, scheduledFor, timeZone)) {
    return { ok: false, reason: "The store is closed at that time." };
  }
  return { ok: true, promisedAt: scheduledFor.toISOString() };
}

/**
 * Generate selectable scheduled slots (every `stepMinutes`) within the horizon
 * that pass `checkScheduledTime`. Covers the WHOLE horizon by default (audit
 * P2-1: a 64-slot cap showed ~1.5 days of a 5-day horizon); the checkout groups
 * them by day with `generateSlotDays`. Labels are in the STORE's zone (with its
 * abbreviation), whatever zone the customer is in.
 */
export function generateSlots(
  settings: FulfillmentSettings,
  now: Date,
  timeZone: string | null | undefined,
  stepMinutes = 15,
  max = Number.POSITIVE_INFINITY,
): { iso: string; label: string }[] {
  const slots: { iso: string; label: string }[] = [];
  const tz = usableTimeZone(timeZone);
  if (!tz) return slots;
  const label = new Intl.DateTimeFormat(undefined, {
    timeZone: tz,
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const stepMs = stepMinutes * 60_000;
  const leadMs =
    (settings.prep_minutes + settings.scheduling_lead_minutes) * 60_000;
  // Start at the next step boundary after the lead time.
  let t = Math.ceil((now.getTime() + leadMs) / stepMs) * stepMs;
  const end = now.getTime() + settings.scheduling_horizon_days * DAY_MS;
  while (t <= end && slots.length < max) {
    const d = new Date(t);
    if (isOpenAt(settings.hours, d, tz)) {
      slots.push({ iso: d.toISOString(), label: label.format(d) });
    }
    t += stepMs;
  }
  return slots;
}

// ---------------------------------------------------------------------------
// Storefront open/closed state, slot days, and store-zone date-times (W1).
// Every formatter pins the "en-US" locale and the store's zone, so the server
// render and the browser's hydration produce the same text.
// ---------------------------------------------------------------------------

const MINUTE_MS = 60_000;
/** Coarse step when scanning for the next open/close change. */
const SCAN_STEP_MS = 15 * MINUTE_MS;
/** How far ahead to look for the next change (a week plus a wrapping night). */
const SCAN_LIMIT_MS = 8 * DAY_MS;

const formatters = new Map<string, Intl.DateTimeFormat>();
function fmt(
  timeZone: string | undefined,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const key = `${timeZone ?? ""}|${JSON.stringify(options)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
    formatters.set(key, f);
  }
  return f;
}

/** The store-local calendar date of `at` as "YYYY-MM-DD". */
function localDateKey(at: Date, tz: string): string {
  const parts: Record<string, string> = {};
  for (const p of fmt(tz, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(at))
    parts[p.type] = p.value;
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Whole store-local days from `from` to `to` (0 = same local date). */
function localDayDiff(from: Date, to: Date, tz: string): number {
  const day = (k: string) => {
    const [y, m, d] = k.split("-").map(Number);
    return Date.UTC(y!, m! - 1, d!) / DAY_MS;
  };
  return day(localDateKey(to, tz)) - day(localDateKey(from, tz));
}

/** "10 pm", "9:50 pm" in the store's zone. */
function shortTime(at: Date, tz: string): string {
  return fmt(tz, { hour: "numeric", minute: "2-digit" })
    .format(at)
    .replace(":00", "")
    .replace(/\s?([AP])M$/, (_, ap: string) => ` ${ap.toLowerCase()}m`);
}

/**
 * The first whole minute after `from` at which `isOpenAt` differs from its
 * value at `from`, or null if nothing changes within `SCAN_LIMIT_MS`. Scans in
 * 15-minute steps, then bisects to the minute (store hours are "HH:MM", and
 * every zone's offset is whole minutes). Steps are absolute time, so DST
 * nights just read a different local clock (the tz database does the maths).
 */
function nextChange(hours: DayHours[], from: Date, tz: string): Date | null {
  const state = isOpenAt(hours, from, tz);
  const base = Math.floor(from.getTime() / MINUTE_MS) * MINUTE_MS;
  let prev = base;
  for (
    let t = base + SCAN_STEP_MS;
    t <= base + SCAN_LIMIT_MS;
    t += SCAN_STEP_MS
  ) {
    if (isOpenAt(hours, new Date(t), tz) !== state) {
      let lo = prev; // has `state` (or is `from` itself)
      let hi = t; // has !state
      while (hi - lo > MINUTE_MS) {
        const mid = lo + Math.floor((hi - lo) / 2 / MINUTE_MS) * MINUTE_MS;
        if (isOpenAt(hours, new Date(mid), tz) === state) lo = mid;
        else hi = mid;
      }
      return new Date(hi);
    }
    prev = t;
  }
  return null;
}

export interface StoreStatus {
  open: boolean;
  /** While open: when it next closes (null when it stays open all week). */
  closesAt: string | null;
  /** While closed: when it next opens (null when it does not open this week). */
  opensAt: string | null;
  /** Header copy in store time: "Open until 10 pm", "Closed, opens Fri 11 am". */
  label: string;
  /** Set when online ordering is paused (unusable zone, or ordering off). */
  reason?: string;
  /**
   * While closed: a customer can schedule for when it reopens, i.e. ordering is
   * on and the next opening falls inside `scheduling_horizon_days`.
   */
  canOrderAhead: boolean;
}

/**
 * Whether the store is open at `now` (in the location's zone) and when that
 * changes, for the storefront header (audit P2-7). Fail-safe like the rest of
 * this module: an unusable zone reads as closed with `TIMEZONE_UNSET_REASON`.
 */
export function storeStatus(
  settings: Pick<FulfillmentSettings, "hours"> &
    Partial<
      Pick<
        FulfillmentSettings,
        "pickup_enabled" | "delivery_enabled" | "scheduling_horizon_days"
      >
    >,
  now: Date,
  timeZone: string | null | undefined,
): StoreStatus {
  const tz = usableTimeZone(timeZone);
  if (!tz || Number.isNaN(now.getTime())) {
    return {
      open: false,
      closesAt: null,
      opensAt: null,
      label: "Online ordering paused",
      reason: TIMEZONE_UNSET_REASON,
      canOrderAhead: false,
    };
  }
  // Same defaults as the checkout: pickup on unless switched off.
  const pickup = settings.pickup_enabled ?? true;
  const delivery = settings.delivery_enabled ?? false;
  if (!pickup && !delivery) {
    return {
      open: false,
      closesAt: null,
      opensAt: null,
      label: "Not taking online orders",
      reason: ORDERING_OFF_REASON,
      canOrderAhead: false,
    };
  }
  const open = isOpenAt(settings.hours, now, tz);
  const change = nextChange(settings.hours, now, tz);
  if (open) {
    return {
      open,
      closesAt: change?.toISOString() ?? null,
      opensAt: null,
      label: change ? `Open until ${shortTime(change, tz)}` : "Open now",
      canOrderAhead: true,
    };
  }
  if (!change) {
    return {
      open,
      closesAt: null,
      opensAt: null,
      label: "Closed",
      canOrderAhead: false,
    };
  }
  const horizonDays = settings.scheduling_horizon_days ?? 0;
  const days = localDayDiff(now, change, tz);
  const day =
    days === 0
      ? ""
      : days < 6
        ? `${fmt(tz, { weekday: "short" }).format(change)} `
        : `${fmt(tz, { weekday: "short", month: "short", day: "numeric" }).format(change)}, `;
  return {
    open,
    closesAt: null,
    opensAt: change.toISOString(),
    label: `Closed, opens ${day}${shortTime(change, tz)}`,
    canOrderAhead: change.getTime() <= now.getTime() + horizonDays * DAY_MS,
  };
}

export interface SlotDay {
  /** Store-local date, "YYYY-MM-DD". */
  key: string;
  /** "Today", "Tomorrow", or "Fri, Dec 5" (store-local). */
  label: string;
  /** Slot labels are the time only, with the store zone: "1:00 PM EST". */
  slots: { iso: string; label: string }[];
}

/**
 * Every bookable slot of the scheduling horizon, grouped by store-local day, for
 * the checkout's day + time picker (audit P2-1).
 */
export function generateSlotDays(
  settings: FulfillmentSettings,
  now: Date,
  timeZone: string | null | undefined,
  stepMinutes = 15,
): SlotDay[] {
  const tz = usableTimeZone(timeZone);
  if (!tz) return [];
  const time = fmt(tz, {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  const days: SlotDay[] = [];
  for (const slot of generateSlots(settings, now, tz, stepMinutes)) {
    const at = new Date(slot.iso);
    const key = localDateKey(at, tz);
    let day = days[days.length - 1];
    if (!day || day.key !== key) {
      const diff = localDayDiff(now, at, tz);
      day = {
        key,
        label:
          diff === 0
            ? "Today"
            : diff === 1
              ? "Tomorrow"
              : fmt(tz, {
                  weekday: "short",
                  month: "short",
                  day: "numeric",
                }).format(at),
        slots: [],
      };
      days.push(day);
    }
    day.slots.push({ iso: slot.iso, label: time.format(at) });
  }
  return days;
}

/**
 * A promised time with its date and zone, "Fri, Dec 5 · 1:00 PM EST", in the
 * store's zone (audit P2-15: the tracker showed a bare time in the viewer's
 * zone). Falls back to the viewer's zone, still dated and zoned, when the
 * store's zone is unusable.
 */
export function formatStoreDateTime(
  iso: string,
  timeZone: string | null | undefined,
): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const tz = usableTimeZone(timeZone) ?? undefined;
  const date = fmt(tz, {
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(at);
  const time = fmt(tz, {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(at);
  return `${date} · ${time}`;
}
