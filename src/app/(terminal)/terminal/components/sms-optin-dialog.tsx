/**
 * Text-offers sign-up at the till: the customer gives a mobile number and agrees,
 * in person, to the disclosure shown here. The switched-in staff member is
 * recorded as the person who took the opt-in (the server checks the PIN
 * session), so with no one switched in the dialog only offers the staff switch.
 */
"use client";

import { useState } from "react";
import { Loader2, MessageSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { TILL_SMS_DISCLOSURE } from "@/lib/till/sms-disclosure";

export function SmsOptInDialog({
  tenantId,
  activeStaffName,
  onSwitchStaff,
  onDone,
  onClose,
}: {
  tenantId: string;
  /** The PIN-switched staff member, or null when no one is switched in. */
  activeStaffName: string | null;
  onSwitchStaff: () => void;
  /** Called with the name of the staff member the server recorded. */
  onDone: (recordedBy: string) => void;
  onClose: () => void;
}) {
  const [phone, setPhone] = useState("");
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/terminal/sms-consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tenantId,
          phone,
          disclosureVersion: TILL_SMS_DISCLOSURE.version,
          agreed,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        recordedBy?: string;
      };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      onDone(data.recordedBy ?? activeStaffName ?? "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the opt-in.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog onClose={onClose} labelledBy="sms-optin-title">
      <div className="flex max-h-[92vh] w-full max-w-lg flex-col overflow-y-auto rounded-2xl bg-background p-4 shadow-xl">
        <h2
          id="sms-optin-title"
          className="mb-3 flex items-center gap-2 text-lg font-bold"
        >
          <MessageSquare className="h-5 w-5" aria-hidden="true" /> Text offers
          sign-up
        </h2>

        {!activeStaffName ? (
          <>
            <p className="mb-4 text-sm text-muted-foreground">
              A staff member must be switched in (PIN) to sign a customer up for
              texts: the opt-in is recorded under their name.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" className="h-12" onClick={onClose}>
                Close
              </Button>
              <Button className="h-12" onClick={onSwitchStaff}>
                Sign in staff
              </Button>
            </div>
          </>
        ) : (
          <>
            <label
              htmlFor="sms-optin-phone"
              className="mb-1 block text-sm font-medium"
            >
              Customer&apos;s mobile number
            </label>
            <input
              id="sms-optin-phone"
              type="tel"
              inputMode="tel"
              autoComplete="off"
              maxLength={32}
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              className="mb-4 h-12 w-full rounded-md border bg-background px-3 text-lg"
            />

            <p className="mb-1 text-sm font-medium">
              Show or read this to the customer:
            </p>
            <blockquote className="mb-4 rounded-md border bg-muted p-3 text-sm">
              {TILL_SMS_DISCLOSURE.text}
            </blockquote>

            <label className="mb-4 flex min-h-12 items-start gap-3 text-sm">
              <input
                type="checkbox"
                checked={agreed}
                onChange={(e) => setAgreed(e.target.checked)}
                className="mt-0.5 h-6 w-6 shrink-0"
              />
              <span>
                The customer agreed to the text above, in person. Recorded by{" "}
                <strong>{activeStaffName}</strong>.
              </span>
            </label>

            {error && (
              <p role="alert" className="mb-3 text-sm text-red-700">
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <Button variant="outline" className="h-12" onClick={onClose}>
                Cancel
              </Button>
              <Button
                className="h-12"
                disabled={!agreed || !phone.trim() || busy}
                onClick={() => void submit()}
              >
                {busy && (
                  <Loader2
                    className="mr-1 h-4 w-4 animate-spin"
                    aria-hidden="true"
                  />
                )}
                Sign up for texts
              </Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
