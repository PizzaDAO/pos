/**
 * Counter SMS opt-in: the proof guests needs (guests PR #4, src/lib/crm/consent.ts
 * `isInPersonStaffEntry`). An opt-in a staff member records at the till must
 * reach guests (via the customer.created|updated event) with:
 *   - `captured_by` = the switched-in staff member's id (the hub staff id: POS
 *     publishes `staff.id` as `StaffMember.id`), a UUID;
 *   - `source` = an in-store value guests accepts ("in_store");
 *   - the disclosure text and version that were shown.
 * With no staff switched in, nothing is recorded.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { CustomerSchema } from "@openpizza/core";
import { DEMO_TENANT_ID, getPosDriver } from "@/lib/db";
import { resetMockOnline } from "@/lib/db/mock";
import { staff as seedStaff } from "@/lib/db/seed-data";
import { hydrateEvent, memoryOutbox } from "@/lib/core/outbox";
import {
  IN_STORE_SOURCE,
  TILL_SMS_DISCLOSURE,
  recordInPersonSmsOptIn,
} from "./sms-consent";

const CASHIER = seedStaff.find((s) => s.role === "cashier")!;
const T0 = new Date("2026-12-01T15:00:00.000Z");

/** guests' rule, copied from guests src/lib/crm/consent.ts (origin/main dfde16b). */
const STAFF_GUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GUESTS_IN_STORE = new Set(["in_store", "pos", "pos_terminal", "counter"]);

beforeEach(() => {
  resetMockOnline();
  memoryOutbox.clear();
});

describe("recordInPersonSmsOptIn", () => {
  it("emits the staff id, in-store source and disclosure shown on the customer event", async () => {
    const res = await recordInPersonSmsOptIn({
      tenantId: DEMO_TENANT_ID,
      staff: CASHIER,
      phone: "(415) 555-0142",
      disclosureVersion: TILL_SMS_DISCLOSURE.version,
      now: T0,
    });
    expect(res.ok).toBe(true);

    const rows = memoryOutbox.rows.filter((r) =>
      r.event_type.startsWith("customer."),
    );
    expect(rows).toHaveLength(1);
    const ev = (await hydrateEvent(rows[0]!, getPosDriver()))!;
    const customer = CustomerSchema.parse(ev.data);
    expect(customer.phone).toBe("+14155550142");
    const sms = customer.marketing.sms;
    expect(sms).toMatchObject({
      opt_in: true,
      at: T0.toISOString(),
      source: "in_store",
      captured_by: CASHIER.id,
      disclosure_version: TILL_SMS_DISCLOSURE.version,
      disclosure_text: TILL_SMS_DISCLOSURE.text,
    });
    // what guests' isInPersonStaffEntry checks
    expect(STAFF_GUID.test(sms.captured_by!)).toBe(true);
    expect(GUESTS_IN_STORE.has(IN_STORE_SOURCE)).toBe(true);
    // email consent is untouched
    expect(customer.marketing.email.opt_in).toBe(false);
  });

  it("records nothing without a switched-in staff member", async () => {
    const res = await recordInPersonSmsOptIn({
      tenantId: DEMO_TENANT_ID,
      staff: null,
      phone: "+14155550142",
      disclosureVersion: TILL_SMS_DISCLOSURE.version,
      now: T0,
    });
    expect(res).toEqual({ ok: false, code: "STAFF_REQUIRED" });
    expect(memoryOutbox.rows).toHaveLength(0);
  });

  it("refuses an inactive or other-tenant staff member", async () => {
    for (const staff of [
      { ...CASHIER, active: false },
      { ...CASHIER, tenant_id: "10000000-0000-0000-0000-0000000000ff" },
    ]) {
      const res = await recordInPersonSmsOptIn({
        tenantId: DEMO_TENANT_ID,
        staff,
        phone: "+14155550142",
        disclosureVersion: TILL_SMS_DISCLOSURE.version,
        now: T0,
      });
      expect(res).toEqual({ ok: false, code: "STAFF_REQUIRED" });
    }
    expect(memoryOutbox.rows).toHaveLength(0);
  });

  it("refuses a disclosure version the till did not show, and a bad phone", async () => {
    const stale = await recordInPersonSmsOptIn({
      tenantId: DEMO_TENANT_ID,
      staff: CASHIER,
      phone: "+14155550142",
      disclosureVersion: "sms-v0",
      now: T0,
    });
    expect(stale).toEqual({ ok: false, code: "DISCLOSURE_MISMATCH" });
    const bad = await recordInPersonSmsOptIn({
      tenantId: DEMO_TENANT_ID,
      staff: CASHIER,
      phone: "555-01",
      disclosureVersion: TILL_SMS_DISCLOSURE.version,
      now: T0,
    });
    expect(bad).toEqual({ ok: false, code: "INVALID_PHONE" });
    expect(memoryOutbox.rows).toHaveLength(0);
  });

  it("the disclosure says what the customer agrees to", () => {
    const t = TILL_SMS_DISCLOSURE.text;
    expect(t).toMatch(/marketing text messages/i);
    expect(t).toMatch(/STOP/);
    expect(t).toMatch(/not a condition of purchase/i);
  });
});
