/**
 * POST /api/terminal/sms-consent: only a PIN-switched staff member can record an
 * in-person SMS opt-in, and the customer event then names that staff member.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_TENANT_ID, getPosDriver } from "@/lib/db";
import { resetMockOnline } from "@/lib/db/mock";
import { staff as seedStaff } from "@/lib/db/seed-data";
import { hydrateEvent, memoryOutbox } from "@/lib/core/outbox";
import { ACTIVE_STAFF_COOKIE, openStaffSession } from "@/lib/auth/active-staff";
import { TILL_SMS_DISCLOSURE } from "@/lib/till/sms-consent";

const DEVICE_USER = "00000000-0000-4000-8000-0000000000aa";
vi.mock("@/lib/auth/tenant-guard", async (orig) => ({
  ...(await orig<typeof import("@/lib/auth/tenant-guard")>()),
  requireTenantAccess: async (tenantId: string | null) => ({
    ok: true,
    user: { id: DEVICE_USER, email: "till@example.com", memberships: [] },
    tenantId: tenantId ?? DEMO_TENANT_ID,
    locationId: null,
    role: "owner",
  }),
}));

import { POST } from "./route";

const CASHIER = seedStaff.find((s) => s.role === "cashier")!;

function req(body: unknown, cookie?: string): Request {
  return new Request("https://pos.test/api/terminal/sms-consent", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie
        ? { cookie: `${ACTIVE_STAFF_COOKIE}=${encodeURIComponent(cookie)}` }
        : {}),
    },
    body: JSON.stringify(body),
  });
}

const body = {
  tenantId: DEMO_TENANT_ID,
  phone: "415-555-0177",
  disclosureVersion: TILL_SMS_DISCLOSURE.version,
  agreed: true,
};

beforeEach(() => {
  resetMockOnline();
  memoryOutbox.clear();
});

describe("POST /api/terminal/sms-consent", () => {
  it("refuses with no staff switched in (no device-login fallback) and records nothing", async () => {
    const before = (await getPosDriver().listAuditLog(DEMO_TENANT_ID)).length;
    const res = await POST(req(body));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("STAFF_REQUIRED");
    expect(memoryOutbox.rows).toHaveLength(0);
    expect((await getPosDriver().listAuditLog(DEMO_TENANT_ID)).length).toBe(
      before,
    );
  });

  it("records the opt-in under the switched-in staff member", async () => {
    const session = await openStaffSession({
      userId: DEVICE_USER,
      tenantId: DEMO_TENANT_ID,
      staffId: CASHIER.id,
    });
    expect(session).not.toBeNull();
    const res = await POST(req(body, session!.cookie));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, recordedBy: CASHIER.name });
    // the till's audit trail: staff id, last 4 of the phone, disclosure version
    const audit = (await getPosDriver().listAuditLog(DEMO_TENANT_ID)).filter(
      (e) => e.action === "sms_opt_in",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(DEVICE_USER);
    expect(audit[0]!.detail).toContain(CASHIER.id);
    expect(audit[0]!.detail).toContain("0177");
    expect(audit[0]!.detail).not.toContain("555-0177");
    expect(audit[0]!.detail).toContain(TILL_SMS_DISCLOSURE.version);
    const row = memoryOutbox.rows.find(
      (r) => r.event_type === "customer.created",
    )!;
    const ev = (await hydrateEvent(row, getPosDriver()))!;
    const sms = (ev.data as { marketing: { sms: Record<string, unknown> } })
      .marketing.sms;
    expect(sms).toMatchObject({
      opt_in: true,
      source: "in_store",
      captured_by: CASHIER.id,
      disclosure_version: TILL_SMS_DISCLOSURE.version,
      disclosure_text: TILL_SMS_DISCLOSURE.text,
    });
  });

  it("refuses after the staff member switches out", async () => {
    const session = await openStaffSession({
      userId: DEVICE_USER,
      tenantId: DEMO_TENANT_ID,
      staffId: CASHIER.id,
    });
    await getPosDriver().revokeStaffSession(session!.sessionId);
    const res = await POST(req(body, session!.cookie));
    expect(res.status).toBe(403);
    expect(memoryOutbox.rows).toHaveLength(0);
  });

  it("requires the customer's agreement and a phone", async () => {
    for (const bad of [
      { ...body, agreed: false },
      { ...body, agreed: undefined },
      { ...body, phone: "" },
    ]) {
      expect((await POST(req(bad))).status).toBe(422);
    }
  });
});
