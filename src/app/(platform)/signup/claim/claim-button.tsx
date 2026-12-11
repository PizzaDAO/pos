"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";

/** Confirms an owner claim (POST /api/signup { action: "claim_owner" }). */
export function ClaimButton({ token }: { token: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function claim() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "claim_owner", token }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        error?: string;
        tenantId?: string;
      };
      if (!res.ok || !data.tenantId) {
        setError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      window.location.assign(
        `/admin?tenant=${encodeURIComponent(data.tenantId)}`,
      );
    } catch {
      setError("Could not add the business. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      <Button className="h-11" onClick={claim} disabled={busy}>
        {busy ? "Adding…" : "Add it to my account"}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

/** Re-sends the claim link(s) to an email (POST /api/signup resend_claim). */
export function ResendClaimForm({
  defaultEmail = "",
}: {
  defaultEmail?: string;
}) {
  const [email, setEmail] = useState(defaultEmail);
  const [state, setState] = useState<"idle" | "sending" | "sent" | "error">(
    "idle",
  );
  const [error, setError] = useState<string | null>(null);

  async function resend(e: React.FormEvent) {
    e.preventDefault();
    setState("sending");
    setError(null);
    try {
      const res = await fetch("/api/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resend_claim", email }),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setError(data.error ?? `HTTP ${res.status}`);
        setState("error");
        return;
      }
      setState("sent");
    } catch {
      setError("Could not send. Try again.");
      setState("error");
    }
  }

  if (state === "sent") {
    return (
      <p role="status">
        If a business is waiting for {email}, a new link is on its way. It works
        on any device; it signs you in and brings you back here.
      </p>
    );
  }
  return (
    <form onSubmit={resend} className="space-y-2">
      <label className="block">
        <span className="mb-1 block font-medium text-foreground">Email</span>
        <input
          type="email"
          required
          className="h-11 w-full rounded-md border bg-background px-3"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <Button className="h-11" type="submit" disabled={state === "sending"}>
        {state === "sending" ? "Sending…" : "Email me a new link"}
      </Button>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}
