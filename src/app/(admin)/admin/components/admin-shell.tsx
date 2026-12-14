/**
 * Back-office shell (Phase 5 + Phase 6, /admin).
 *
 * Top-level client surface for the tenant back office. Phase 6 makes it
 * TENANT-AWARE: the active tenant is resolved from `?tenant=` (defaulting to the
 * demo tenant) so a newly self-served tenant's back office works in isolation,
 * and an `?impersonate=1` flag shows a clear "viewing as tenant" banner (the
 * audited platform impersonation lands here). Locations + entitlements are
 * fetched live, so plan gating (location cap, online-ordering/advanced-reports
 * features) reflects the tenant's subscription. All data flows through the
 * /api/admin/* + /api/entitlements + /api/billing routes (mock driver, no env).
 */
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import {
  AlertTriangle,
  BarChart3,
  Boxes,
  ClipboardList,
  CreditCard,
  Eye,
  Gift,
  LayoutGrid,
  ListOrdered,
  MapPin,
  Printer,
  Receipt,
  Truck,
  Users,
  Wallet,
} from "lucide-react";
import { DEMO_TENANT_ID, type Location } from "@/lib/db";
import { useEntitlements } from "@/lib/saas/use-entitlements";
import { SignOutButton } from "@/components/auth/sign-out-button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * Tab panels are lazy-loaded: only one tab is visible at a time, so code-split
 * each heavy manager and load it on demand. This trims the back-office initial
 * JS substantially with no behaviour change (each module is the same component,
 * just fetched when its tab opens). `ssr: false` is safe — these are
 * client-only, data-fetching panels behind an authenticated shell.
 */
const PanelFallback = () => (
  <div className="space-y-3" aria-busy="true" aria-label="Loading section">
    <Skeleton className="h-8 w-48" />
    <Skeleton className="h-40 w-full" />
    <Skeleton className="h-40 w-full" />
  </div>
);
const MenuManager = dynamic(
  () => import("./menu-manager").then((m) => m.MenuManager),
  { loading: PanelFallback },
);
const AllergenDisplay = dynamic(
  () => import("./allergen-display").then((m) => m.AllergenDisplay),
  { loading: PanelFallback },
);
const InventoryManager = dynamic(
  () => import("./inventory-manager").then((m) => m.InventoryManager),
  { loading: PanelFallback },
);
const OwnerReports = dynamic(
  () => import("./owner-reports").then((m) => m.OwnerReports),
  { loading: PanelFallback },
);
const StaffShifts = dynamic(
  () => import("./staff-shifts").then((m) => m.StaffShifts),
  { loading: PanelFallback },
);
const StaffManager = dynamic(
  () => import("./staff-manager").then((m) => m.StaffManager),
  { loading: PanelFallback },
);
const EndOfDay = dynamic(() => import("./end-of-day").then((m) => m.EndOfDay), {
  loading: PanelFallback,
});
const LocationsManager = dynamic(
  () => import("./locations-manager").then((m) => m.LocationsManager),
  { loading: PanelFallback },
);
const LatePayments = dynamic(
  () => import("./late-payments").then((m) => m.LatePayments),
  { loading: PanelFallback },
);
const OrdersToday = dynamic(
  () => import("./orders-today").then((m) => m.OrdersToday),
  { loading: PanelFallback },
);
const StuckRefunds = dynamic(
  () => import("./stuck-refunds").then((m) => m.StuckRefunds),
  { loading: PanelFallback },
);
const GiftCardsManager = dynamic(
  () => import("./gift-cards-manager").then((m) => m.GiftCardsManager),
  { loading: PanelFallback },
);
const PlanBilling = dynamic(
  () => import("./plan-billing").then((m) => m.PlanBilling),
  { loading: PanelFallback },
);
const ConnectOnboarding = dynamic(
  () => import("../connect-onboarding").then((m) => m.ConnectOnboarding),
  { loading: PanelFallback },
);
const CardReaders = dynamic(
  () => import("./card-readers").then((m) => m.CardReaders),
  { loading: PanelFallback },
);
const Printers = dynamic(() => import("./printers").then((m) => m.Printers), {
  loading: PanelFallback,
});
const DeliveryDispatch = dynamic(
  () => import("../delivery-dispatch").then((m) => m.DeliveryDispatch),
  { loading: PanelFallback },
);

type Tab =
  | "menu"
  | "inventory"
  | "reports"
  | "staff"
  | "eod"
  | "locations"
  | "plan"
  | "payments"
  | "orders"
  | "late"
  | "printers"
  | "giftcards"
  | "delivery";

function readTenantParam(fallbackTenantId: string): {
  tenantId: string;
  impersonate: boolean;
} {
  if (typeof window === "undefined") {
    return { tenantId: fallbackTenantId, impersonate: false };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    tenantId: params.get("tenant") ?? fallbackTenantId,
    impersonate: params.get("impersonate") === "1",
  };
}

/**
 * `initialTenantId` is the SESSION-DERIVED active tenant resolved + authorized
 * by the server guard (src/lib/auth/guard.ts#requireAdmin). It defaults to the
 * demo tenant for the simulated/zero-env path. An explicit `?tenant=` (platform
 * impersonation) still wins so the audited "view as tenant" flow is unchanged.
 */
export function AdminShell({
  initialTenantId = DEMO_TENANT_ID,
}: {
  initialTenantId?: string;
}) {
  const [{ tenantId, impersonate }] = useState(() =>
    readTenantParam(initialTenantId),
  );
  const [tenantName, setTenantName] = useState("Back office");
  const [locations, setLocations] = useState<Location[]>([]);
  const [locationId, setLocationId] = useState<string>("");
  // Bumped after a roster change so the drawer list below reloads.
  const [rosterVersion, setRosterVersion] = useState(0);
  // Returning from Stripe onboarding (?connect=return|refresh) lands on the
  // Payments tab, whose mount triggers the GET refresh of the account status.
  const [tab, setTab] = useState<Tab>("menu");
  useEffect(() => {
    const c = new URLSearchParams(window.location.search).get("connect");
    if (c === "return" || c === "refresh") setTab("payments");
  }, []);

  const { entitlements, refresh: refreshEntitlements } =
    useEntitlements(tenantId);

  const loadLocations = useCallback(async () => {
    const res = await fetch(`/api/admin/locations?tenantId=${tenantId}`, {
      cache: "no-store",
    });
    if (res.ok) {
      const data = (await res.json()) as { locations: Location[] };
      setLocations(data.locations);
      setLocationId((cur) => cur || data.locations[0]?.id || "");
    }
    const t = await fetch(`/api/signup?tenantId=${tenantId}`);
    if (t.ok) {
      const td = (await t.json()) as { tenant?: { name: string } };
      if (td.tenant?.name) setTenantName(td.tenant.name);
    }
  }, [tenantId]);

  useEffect(() => {
    void loadLocations();
  }, [loadLocations]);

  const advancedReportsAllowed =
    entitlements?.entitlements.advanced_reports ?? false;
  const deliveryAllowed = entitlements?.entitlements.delivery ?? false;

  const tabs = useMemo(() => {
    const base: { id: Tab; label: string; icon: typeof LayoutGrid }[] = [
      { id: "menu", label: "Menu", icon: LayoutGrid },
      { id: "inventory", label: "Inventory", icon: Boxes },
      { id: "reports", label: "Reports", icon: BarChart3 },
      { id: "staff", label: "Staff & drawer", icon: Users },
      { id: "eod", label: "End of day", icon: Receipt },
      { id: "locations", label: "Locations", icon: MapPin },
      { id: "plan", label: "Plan", icon: Wallet },
      { id: "payments", label: "Payments", icon: CreditCard },
      { id: "orders", label: "Orders", icon: ListOrdered },
      { id: "late", label: "Late payments", icon: AlertTriangle },
      { id: "printers", label: "Printers", icon: Printer },
      { id: "giftcards", label: "Gift cards", icon: Gift },
      { id: "delivery", label: "Delivery", icon: Truck },
    ];
    return base;
  }, []);

  return (
    <div className="min-h-screen">
      {impersonate && (
        <div className="flex items-center justify-center gap-2 bg-amber-500 px-4 py-1.5 text-center text-xs font-semibold text-amber-950">
          <Eye className="h-3.5 w-3.5" /> Platform support session — viewing as{" "}
          {tenantName}. This view is audited.
        </div>
      )}
      <header className="sticky top-0 z-10 border-b bg-background/95 backdrop-blur">
        <div className="mx-auto max-w-6xl px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <ClipboardList className="h-5 w-5" />
              <h1 className="text-lg font-bold">{tenantName} — Back office</h1>
              {entitlements && (
                <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  {entitlements.plan_name}
                </span>
              )}
            </div>
            <div className="flex items-center gap-3">
              {locations.length > 0 && (
                <label className="flex items-center gap-2 text-sm">
                  <span className="text-muted-foreground">Location</span>
                  <select
                    className="rounded-md border bg-background px-2 py-1.5 text-sm"
                    value={locationId}
                    onChange={(e) => setLocationId(e.target.value)}
                  >
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <SignOutButton redirect="/login" />
            </div>
          </div>

          {entitlements?.past_due && (
            <div className="mt-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800">
              Your subscription is past due. Update billing on the Plan tab to
              keep premium features.
            </div>
          )}

          <nav
            aria-label="Back office sections"
            className="-mx-4 mt-3 flex gap-1 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:overflow-visible sm:px-0"
          >
            {tabs.map((t) => {
              const Icon = t.icon;
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  onClick={() => setTab(t.id)}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                    active
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-accent-foreground",
                  )}
                >
                  <Icon className="h-4 w-4" aria-hidden="true" />
                  {t.label}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      <main id="main-content" className="mx-auto max-w-6xl px-4 py-6">
        {tab === "menu" && locationId && (
          <div className="space-y-6">
            <MenuManager tenantId={tenantId} locationId={locationId} />
            <AllergenDisplay tenantId={tenantId} locationId={locationId} />
          </div>
        )}
        {tab === "inventory" && locationId && (
          <InventoryManager tenantId={tenantId} locationId={locationId} />
        )}
        {tab === "reports" &&
          (advancedReportsAllowed ? (
            <OwnerReports tenantId={tenantId} locations={locations} />
          ) : (
            <FeatureLocked
              feature="Advanced reports"
              detail="Sales rollups, payment-mix, and exports require the Pro plan or higher."
            />
          ))}
        {tab === "staff" && locationId && (
          <div className="space-y-10">
            <StaffManager
              tenantId={tenantId}
              locationId={locationId}
              locations={locations}
              onChanged={() => setRosterVersion((v) => v + 1)}
            />
            <StaffShifts
              key={rosterVersion}
              tenantId={tenantId}
              locationId={locationId}
            />
          </div>
        )}
        {tab === "eod" && locationId && (
          <EndOfDay
            tenantId={tenantId}
            locationId={locationId}
            locationName={
              locations.find((l) => l.id === locationId)?.name ?? locationId
            }
            tenantName={tenantName === "Back office" ? undefined : tenantName}
            timezone={locations.find((l) => l.id === locationId)?.timezone}
            cutoffMinutes={
              locations.find((l) => l.id === locationId)
                ?.business_day_cutoff_minutes ?? 0
            }
          />
        )}
        {tab === "orders" && locationId && (
          <OrdersToday
            key={locationId}
            tenantId={tenantId}
            locationId={locationId}
          />
        )}
        {tab === "late" && locationId && (
          <div className="space-y-10">
            <LatePayments tenantId={tenantId} locationId={locationId} />
            <StuckRefunds tenantId={tenantId} locationId={locationId} />
          </div>
        )}
        {tab === "giftcards" && <GiftCardsManager tenantId={tenantId} />}
        {tab === "locations" && (
          <LocationsManager
            tenantId={tenantId}
            onLocationsChanged={() => {
              void loadLocations();
              void refreshEntitlements();
            }}
          />
        )}
        {tab === "plan" && (
          <PlanBilling
            tenantId={tenantId}
            onChanged={() => void refreshEntitlements()}
          />
        )}
        {tab === "payments" && (
          <>
            <ConnectOnboarding tenantId={tenantId} />
            {locationId && (
              <CardReaders tenantId={tenantId} locationId={locationId} />
            )}
          </>
        )}
        {tab === "printers" && locationId && (
          <Printers tenantId={tenantId} locationId={locationId} />
        )}
        {tab === "delivery" &&
          (deliveryAllowed ? (
            <DeliveryDispatch tenantId={tenantId} locationId={locationId} />
          ) : (
            <FeatureLocked
              feature="Delivery"
              detail="Delivery dispatch requires the Pro plan or higher."
            />
          ))}
      </main>
    </div>
  );
}

function FeatureLocked({
  feature,
  detail,
}: {
  feature: string;
  detail: string;
}) {
  return (
    <div className="mx-auto max-w-md rounded-lg border border-amber-500/50 bg-amber-500/10 p-6 text-center">
      <div className="text-lg font-semibold text-amber-800">
        {feature} is locked
      </div>
      <p className="mt-1 text-sm text-amber-800">{detail}</p>
      <p className="mt-2 text-xs text-muted-foreground">
        Upgrade on the Plan tab to unlock it.
      </p>
    </div>
  );
}
