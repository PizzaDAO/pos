/**
 * Storefront allergen display for one location (GET/POST
 * /api/admin/allergen-display). Off by default. Turning it on needs the owner
 * to tick the disclaimer box first; the API enforces the owner role, the
 * acceptance (recording who and when) and the deployment switch
 * (ALLERGEN_DISPLAY_ENABLED, off while the disclaimer wording awaits approval).
 * Non-owners see the status only.
 */
"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Wheat } from "lucide-react";
import type { AllergenDisplaySetting } from "@/lib/db";
import { ALLERGEN_DISPLAY_NOT_AVAILABLE } from "@/lib/allergens/display";
import { Button } from "@/components/ui/button";

interface View {
  setting: AllergenDisplaySetting | null;
  active: boolean;
  available: boolean;
  canEdit: boolean;
  latestPublication: { version: string; published_at: string } | null;
  disclaimer: string;
  disclaimerVersion: string;
}

const NETWORK_ERROR =
  "Could not reach the server. Check the connection and try again.";

export function AllergenDisplay({
  tenantId,
  locationId,
}: {
  tenantId: string;
  locationId: string;
}) {
  const [view, setView] = useState<View | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const titleId = useId();
  const acceptId = useId();

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await fetch(
        `/api/admin/allergen-display?tenantId=${encodeURIComponent(tenantId)}&locationId=${encodeURIComponent(locationId)}`,
      );
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setLoadError(data.error ?? "Could not load allergen display settings.");
        return;
      }
      setView((await res.json()) as View);
      setAccepted(false);
    } catch {
      setLoadError(NETWORK_ERROR);
    }
  }, [tenantId, locationId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(enabled: boolean) {
    if (!view) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/admin/allergen-display", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          enabled
            ? {
                tenantId,
                locationId,
                enabled,
                acceptDisclaimer: accepted,
                disclaimerVersion: view.disclaimerVersion,
              }
            : { tenantId, locationId, enabled },
        ),
      });
      const data = (await res.json().catch(() => ({}))) as View & {
        error?: string;
      };
      if (res.ok) {
        setView(data);
        setAccepted(false);
        setMsg({
          text: enabled
            ? "Allergens now show on the storefront."
            : "Allergens are hidden.",
          error: false,
        });
      } else {
        setMsg({ text: data.error ?? "Could not save.", error: true });
      }
    } catch {
      setMsg({ text: NETWORK_ERROR, error: true });
    } finally {
      setBusy(false);
    }
  }

  const header = (
    <div className="mb-1 flex items-center gap-2">
      <Wheat className="h-4 w-4" aria-hidden="true" />
      <h3 id={titleId} className="text-sm font-semibold">
        Allergens on the storefront (this location)
      </h3>
    </div>
  );

  if (loadError) {
    return (
      <section className="rounded-xl border p-4" aria-labelledby={titleId}>
        {header}
        <p role="alert" className="mb-2 text-sm text-destructive">
          {loadError}
        </p>
        <Button size="sm" variant="outline" onClick={() => void load()}>
          Retry
        </Button>
      </section>
    );
  }
  if (!view) return null;

  const s = view.setting;
  const stale = view.available && !!s?.enabled && !view.active;
  // Off always works, even with the deployment switch off.
  const showOff = view.canEdit && !!s?.enabled;
  const showOn = view.canEdit && !view.active && view.available;
  return (
    <section className="rounded-xl border p-4" aria-labelledby={titleId}>
      {header}
      <p className="mb-3 text-xs text-muted-foreground">
        Shows the allergen info published from the back of house on each item,
        with the disclaimer below. Items without published info show nothing.
        Only the owner can change this.
      </p>
      <p className="mb-2 text-sm">
        Status: <strong>{view.active ? "On" : "Off"}</strong>
        {stale &&
          " (the disclaimer wording changed; accept it again to turn this back on)"}
      </p>
      {!view.latestPublication && (
        <p className="mb-2 text-sm">
          No allergen info has been published for this business yet, so nothing
          would show. Publish it from the back of house first.
        </p>
      )}
      {!view.available && (
        <p className="mb-2 text-sm" data-testid="allergen-unavailable">
          {ALLERGEN_DISPLAY_NOT_AVAILABLE}
        </p>
      )}
      {s?.accepted_at && (
        <p className="mb-3 text-xs text-muted-foreground">
          Disclaimer last accepted by {s.accepted_by_label ?? "unknown"} on{" "}
          {new Date(s.accepted_at).toLocaleString()}.
        </p>
      )}
      {showOff && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void save(false)}
        >
          Turn off
        </Button>
      )}
      {showOn && (
        <>
          <blockquote className="mb-3 rounded-md border-l-4 bg-muted/40 p-3 text-sm">
            {view.disclaimer}
          </blockquote>
          <div className="mb-3 flex items-start gap-2 text-sm">
            <input
              id={acceptId}
              type="checkbox"
              className="mt-0.5 h-5 w-5"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            <label htmlFor={acceptId}>
              I have read and accept this disclaimer for this location.
            </label>
          </div>
          <Button
            size="sm"
            disabled={busy || !accepted}
            onClick={() => void save(true)}
          >
            Turn on
          </Button>
        </>
      )}
      {msg && (
        <p
          role={msg.error ? "alert" : "status"}
          className={
            msg.error
              ? "mt-2 text-xs text-destructive"
              : "mt-2 text-xs text-muted-foreground"
          }
        >
          {msg.text}
        </p>
      )}
    </section>
  );
}
