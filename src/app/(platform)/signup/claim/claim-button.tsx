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
