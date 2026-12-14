/**
 * SMS marketing opt-in taken IN PERSON at the till, with the proof guests needs
 * to text an unverified phone (TCPA; guests src/lib/crm/consent.ts
 * `isInPersonStaffEntry`):
 *   - `captured_by`: the PIN-switched staff member's id. POS is the staff system
 *     of record and publishes `staff.id` as the contract `StaffMember.id`, so this
 *     is the hub staff id (a UUID), never a device login or a system name;
 *   - `source`: "in_store" (guests accepts in_store | pos | pos_terminal | counter);
 *   - `disclosure_text` + `disclosure_version`: exactly what the till showed.
 *
 * It rides the existing customer path: `upsertCustomerIdentity` stores the
 * consent on the customer row and the outbox announces `customer.created|updated`,
 * whose `marketing.sms` guests ingests with this evidence. No new event type and
 * no migration.
 */
import { getPosDriver, type PosDriver, type Staff } from "@/lib/db";
import { cleanPhone } from "@/lib/core/mappers";
import { tenantCountry } from "@/lib/core/loaders";
import { IN_STORE_SOURCE, TILL_SMS_DISCLOSURE } from "./sms-disclosure";

export { IN_STORE_SOURCE, TILL_SMS_DISCLOSURE };

export type SmsOptInResult =
  | { ok: true; customerId: string; phoneLast4: string }
  | {
      ok: false;
      code:
        | "STAFF_REQUIRED"
        | "INVALID_PHONE"
        | "DISCLOSURE_MISMATCH"
        | "NEWER_ON_FILE";
    };

/**
 * Record an in-person SMS opt-in for `phone`. `staff` must be the verified,
 * switched-in staff member of `tenantId` (see `getActiveStaff`); with none,
 * nothing is recorded: a device login is not a person who heard the customer
 * agree.
 */
export async function recordInPersonSmsOptIn(input: {
  tenantId: string;
  staff: Pick<Staff, "id" | "tenant_id" | "active"> | null;
  phone: string;
  /** The disclosure version the till showed (must be the current one). */
  disclosureVersion: string;
  now?: Date;
  driver?: PosDriver;
}): Promise<SmsOptInResult> {
  const { staff, tenantId } = input;
  if (!staff || !staff.active || staff.tenant_id !== tenantId || !staff.id) {
    return { ok: false, code: "STAFF_REQUIRED" };
  }
  if (input.disclosureVersion !== TILL_SMS_DISCLOSURE.version) {
    return { ok: false, code: "DISCLOSURE_MISMATCH" };
  }
  const driver = input.driver ?? getPosDriver();
  const country = await tenantCountry(tenantId, driver);
  const phone = cleanPhone(input.phone.trim(), country);
  if (!phone) return { ok: false, code: "INVALID_PHONE" };
  const at = (input.now ?? new Date()).toISOString();
  const { customer } = await driver.upsertCustomerIdentity(tenantId, {
    newId: globalThis.crypto.randomUUID(),
    email: null,
    phone,
    name: null,
    marketing: {
      sms: {
        opt_in: true,
        at,
        source: IN_STORE_SOURCE,
        disclosure_version: TILL_SMS_DISCLOSURE.version,
        disclosure_text: TILL_SMS_DISCLOSURE.text,
        captured_by: staff.id,
      },
    },
    tags: [],
    externalIds: {},
    country,
  });
  // The customer row keeps the newer of two consents (an `at` ahead of this
  // one, e.g. clock skew): then this opt-in was not stored, and the till must
  // not say it was.
  const sms = customer.marketing?.sms;
  if (
    !sms?.opt_in ||
    sms.captured_by !== staff.id ||
    sms.source !== IN_STORE_SOURCE ||
    sms.disclosure_version !== TILL_SMS_DISCLOSURE.version
  ) {
    return { ok: false, code: "NEWER_ON_FILE" };
  }
  return { ok: true, customerId: customer.id, phoneLast4: phone.slice(-4) };
}
