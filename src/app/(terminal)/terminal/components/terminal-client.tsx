/**
 * Terminal client — orchestrates the whole Phase 1 order-taking experience:
 * menu browse → pizza builder → cart/totals → place order, plus the offline
 * queue/online status.
 *
 * Place-order flow (offline-first):
 *  1. Generate a client-side UUID (the idempotency key + order id).
 *  2. Assign a client-side order number so the cashier always sees a number.
 *  3. Enqueue the order durably in IndexedDB and attempt an immediate flush.
 *     The /api/orders endpoint upserts by UUID, so retries never duplicate.
 *  4. Clear the cart and show the confirmation.
 */
"use client";

import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { ShoppingCart } from "lucide-react";
import { buildLine } from "@/lib/build-line";
import { cn } from "@/lib/utils";
import {
  buildTillCoreExt,
  type TillOrderType,
} from "@/lib/till/order-meta";
import {
  FALLBACK_DEFAULT_SIZE,
  clearDefaultSizeName,
  defaultSizeFor,
  isKnownSizeName,
  readDefaultSizeName,
  writeDefaultSizeName,
} from "@/lib/till/default-size";
import { AlertTriangle } from "lucide-react";
import type { CreateOrderInput, MenuItemDetail, OrderItem } from "@/lib/db";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { useToast } from "@/components/ui/toast";
import { computeOrderTotals, formatMoney } from "@/lib/pricing";
import { useCartStore } from "@/lib/store/cart";
import { useMenu } from "@/lib/store/use-menu";
import { isItemSoldOut, soldOutSets } from "@/lib/menu-availability";
import { useActiveStaff } from "@/lib/store/use-active-staff";
import { useOfflineSync } from "@/lib/offline/use-offline-sync";
import type { QueuedStaff } from "@/lib/offline/queue";
import { syncedOrderMessage } from "@/lib/offline/sync";
import { OfflineQueuePanel } from "./offline-queue-panel";
import { MenuBrowse } from "./menu-browse";
import { CartPanel } from "./cart-panel";
import { PizzaBuilder } from "./pizza-builder";
import { StatusBar } from "./status-bar";
import {
  OrderConfirmation,
  type PlacedOrderSummary,
} from "./order-confirmation";
import { OpenOrdersPanel, useOpenOrders } from "./open-orders";
import { SmsOptInDialog } from "./sms-optin-dialog";

// Dialogs the till opens on demand load as their own chunks (audit P2-8), so
// they stay out of /terminal's first load. Each is prefetched once the till is
// idle (see the effect in TerminalClient), so opening one has no visible delay.
const loadPaymentScreen = () => import("./payment-screen").then((m) => m.PaymentScreen);
const loadGiftCardsDialog = () =>
  import("./gift-cards-dialog").then((m) => m.GiftCardsDialog);
const loadStaffSwitch = () => import("./staff-switch").then((m) => m.StaffSwitch);
// The payment screen loads this one on demand too (refund / void / comp);
// warming the same module here means the first Adjust tap doesn't flash.
const loadAdjustOrderDialog = () => import("./adjust-order-dialog");
const PaymentScreen = dynamic(loadPaymentScreen, { ssr: false });
const GiftCardsDialog = dynamic(loadGiftCardsDialog, { ssr: false });
const StaffSwitch = dynamic(loadStaffSwitch, { ssr: false });

/** Warm the dialog chunks after first paint, when the browser is idle. */
function prefetchDialogs(): () => void {
  const run = () => {
    void loadPaymentScreen().catch(() => {});
    void loadGiftCardsDialog().catch(() => {});
    void loadStaffSwitch().catch(() => {});
    void loadAdjustOrderDialog().catch(() => {});
  };
  if (typeof window.requestIdleCallback === "function") {
    const id = window.requestIdleCallback(run, { timeout: 3000 });
    return () => window.cancelIdleCallback(id);
  }
  const t = window.setTimeout(run, 1500);
  return () => window.clearTimeout(t);
}

function newUuid(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `ord-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Provisional LOCAL label for an order until the server numbers it. Never sent:
 * the server assigns every order number from the location's atomic counter
 * (offline-queued orders get theirs when they sync).
 */
function provisionalOrderLabel(): string {
  const t = new Date();
  const hhmm = `${String(t.getHours()).padStart(2, "0")}${String(
    t.getMinutes(),
  ).padStart(2, "0")}`;
  const rand = Math.floor(Math.random() * 900 + 100);
  return `${hhmm}-${rand}`;
}

/**
 * `initialTenantId`/`initialLocationId` are resolved + authorized by the server
 * guard (src/lib/auth/guard.ts#requireLocationSurface) from the device user's
 * session, replacing the old hardcoded demo context. They default to the demo
 * context for the simulated/zero-env path.
 */
export function TerminalClient({
  initialTenantId,
  initialLocationId,
  cardReady = true,
  deviceRole,
  requireActiveStaff = false,
  locationName = "Register",
  giftCards = false,
  usdcReady = true,
}: {
  /** Server-computed: false hides the USDC tender (real USDC not ready). */
  usdcReady?: boolean;
  /** Display name of the active location (server-resolved). */
  locationName?: string;
  initialTenantId?: string;
  initialLocationId?: string;
  /** Server-computed: false hides card tenders (see isCardReady). */
  cardReady?: boolean;
  /** The device login's role in this tenant (server-resolved). */
  deviceRole?: string;
  /**
   * Real mode: money-sensitive actions are authorized by the PIN-switched
   * active staff member only (the server enforces this; the UI mirrors it).
   */
  requireActiveStaff?: boolean;
  /** Server-computed: gift cards / store credit are enabled (see giftCardsEnabled). */
  giftCards?: boolean;
} = {}) {
  const { data, isLoading, isError, refetch } = useMenu(
    initialTenantId,
    initialLocationId,
  );
  const toast = useToast();
  // A queued order synced in the background: announce the number the server
  // gave it (the cashier only saw its provisional label).
  const sync = useOfflineSync((numbered) => {
    for (const n of numbered) {
      toast({ ...syncedOrderMessage(n), variant: "success" });
    }
  });
  const { activeStaff, signOut: signOutStaff, verifyPin } = useActiveStaff();
  const [showStaffSwitch, setShowStaffSwitch] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [showOpenOrders, setShowOpenOrders] = useState(false);
  const [showGiftCards, setShowGiftCards] = useState(false);
  const [showSmsOptIn, setShowSmsOptIn] = useState(false);
  useEffect(() => prefetchDialogs(), []);
  const queuedStaff: QueuedStaff | null = activeStaff
    ? {
        id: activeStaff.id,
        role: activeStaff.role,
        sessionId: activeStaff.session_id,
      }
    : null;

  const items = useCartStore((s) => s.items);
  const discountCents = useCartStore((s) => s.discountCents);
  const setDiscount = useCartStore((s) => s.setDiscount);
  const notes = useCartStore((s) => s.notes);
  const addLine = useCartStore((s) => s.addLine);
  const updateLine = useCartStore((s) => s.updateLine);
  const clear = useCartStore((s) => s.clear);

  // Who may discount: the active staff member's role (or, when the tenant has
  // not set up staff PINs / the zero-env demo, the device login's role) must
  // be owner|manager. The server enforces the same rule.
  const effectiveRole =
    activeStaff?.role ?? (requireActiveStaff ? null : (deviceRole ?? null));
  const canDiscount = effectiveRole === "owner" || effectiveRole === "manager";
  // 86 from the till: the person at the till must be a manager+, and so must the
  // device login (the overrides API authorizes the signed-in session).
  const canEightySix =
    canDiscount && (deviceRole === "owner" || deviceRole === "manager");
  const [eightySixBusy, setEightySixBusy] = useState(false);
  const soldOut = useMemo(() => soldOutSets(data?.unavailable), [data?.unavailable]);
  useEffect(() => {
    if (!canDiscount && discountCents > 0) setDiscount(0);
  }, [canDiscount, discountCents, setDiscount]);

  // Order type + call-out name for the order being rung (reset after each order).
  const [orderType, setOrderType] = useState<TillOrderType | null>(null);
  const [customerName, setCustomerName] = useState("");
  // Default pizza size (device-local, per location). Large unless changed.
  const [defaultSizeName, setDefaultSizeName] = useState(FALLBACK_DEFAULT_SIZE);
  const locationKey = data?.menu.locationId;
  const menuData = data?.menu;
  useEffect(() => {
    if (!locationKey || !menuData) return;
    const saved = readDefaultSizeName(locationKey);
    const known =
      saved && isKnownSizeName(menuData.categories.flatMap((c) => c.items), saved);
    // A saved size the menu no longer has is dropped (items fall back to their first size).
    if (saved && !known) clearDefaultSizeName(locationKey);
    setDefaultSizeName(known && saved ? saved : FALLBACK_DEFAULT_SIZE);
  }, [locationKey, menuData]);
  // Below `lg` the cart is a sticky bar that expands on demand.
  const [cartOpen, setCartOpen] = useState(false);

  const [builderItem, setBuilderItem] = useState<MenuItemDetail | null>(null);
  const [editingLine, setEditingLine] = useState<OrderItem | null>(null);
  const [placing, setPlacing] = useState(false);
  const [placed, setPlaced] = useState<PlacedOrderSummary | null>(null);
  /** Order awaiting payment (opens the checkout screen). */
  const [payOrderId, setPayOrderId] = useState<string | null>(null);
  const openOrders = useOpenOrders(data?.menu.tenantId, data?.menu.locationId);

  if (isLoading) {
    return (
      <div className="flex h-full flex-col" aria-busy="true" aria-label="Loading terminal">
      <div className="h-[61px] shrink-0 border-b px-4 py-3">
        <Skeleton className="h-5 w-40" />
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)_minmax(0,1.2fr)] lg:grid-cols-[1fr_400px] lg:grid-rows-1">
        <div className="space-y-3 border-r p-4">
          <div className="flex gap-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-9 w-24 rounded-full" />
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
            {Array.from({ length: 9 }).map((_, i) => (
              <Skeleton key={i} className="h-24 rounded-xl" />
            ))}
          </div>
        </div>
        <div className="hidden p-4 lg:block">
          <Skeleton className="h-full w-full rounded-lg" />
        </div>
      </div>
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="flex h-full flex-col items-center justify-center">
        <EmptyState
          icon={AlertTriangle}
          title="Could not load the menu"
          description="Check your connection and try again."
          action={
            <Button variant="outline" onClick={() => refetch()}>
              Retry
            </Button>
          }
        />
      </div>
    );
  }

  const { menu, settings, paymentSettings } = data;
  const location = menu.locationId;
  const cartSummary = {
    count: items.filter((i) => !i.voided).reduce((n, i) => n + i.quantity, 0),
    totalCents: computeOrderTotals({
      items,
      discountCents,
      taxRateBps: settings.tax_rate_bps,
      tipCents: 0,
    }).total_cents,
  };

  function openBuilderForItem(item: MenuItemDetail) {
    setEditingLine(null);
    setBuilderItem(item);
  }

  /** One-tap add for items with nothing to choose (a soda). */
  function quickAddItem(item: MenuItemDetail) {
    const size = defaultSizeFor(item, soldOut.sizes, defaultSizeName);
    addLine(
      buildLine({ item, size, selections: [], quantity: 1, notes: "" }),
    );
  }

  function changeDefaultSize(name: string) {
    setDefaultSizeName(name);
    writeDefaultSizeName(menu.locationId, name);
  }

  function openBuilderForLine(line: OrderItem) {
    const item = menu.categories
      .flatMap((c) => c.items)
      .find((i) => i.id === line.item_id);
    if (!item) return;
    setEditingLine(line);
    setBuilderItem(item);
  }

  async function setItem86(item: MenuItemDetail, eightySix: boolean) {
    setEightySixBusy(true);
    try {
      const res = eightySix
        ? await fetch("/api/admin/overrides", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tenant_id: menu.tenantId,
              location_id: location,
              target_type: "item",
              target_id: item.id,
              available: false,
            }),
          })
        : await fetch(
            `/api/admin/overrides?tenantId=${encodeURIComponent(menu.tenantId)}&locationId=${encodeURIComponent(location)}&targetType=item&targetId=${encodeURIComponent(item.id)}`,
            { method: "DELETE" },
          );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      toast({
        title: eightySix ? `${item.name} 86'd` : `${item.name} is back on`,
        variant: "success",
      });
    } catch {
      toast({
        title: eightySix ? `Couldn't 86 ${item.name}` : `Couldn't un-86 ${item.name}`,
        description: "Only a manager signed in on this device can change this. Try Admin → Menu.",
        variant: "error",
      });
    } finally {
      await refetch();
      setEightySixBusy(false);
    }
  }

  function handleBuilderConfirm(line: OrderItem) {
    if (editingLine) updateLine(editingLine.id, line);
    else addLine(line);
    setBuilderItem(null);
    setEditingLine(null);
  }

  async function handlePlaceOrder() {
    const active = items.filter((i) => !i.voided);
    if (active.length === 0) return;
    // Catch a line 86'd since it was rung up before sending it (the server
    // would refuse the whole order); name it so the cashier can fix the cart.
    const soldOutLine = active.find((line) => {
      const item = menu.categories
        .flatMap((c) => c.items)
        .find((i) => i.id === line.item_id);
      return (
        (item && isItemSoldOut(item, soldOut)) ||
        (line.size_id !== null && soldOut.sizes.has(line.size_id)) ||
        line.modifiers.some((m) => soldOut.modifiers.has(m.modifier_id))
      );
    });
    if (soldOutLine) {
      toast({
        title: "Sold out item in the order",
        description: `${soldOutLine.item_name} (or one of its options) is sold out. Edit or remove it, then place the order.`,
        variant: "error",
      });
      return;
    }

    setPlacing(true);
    try {
      const totals = computeOrderTotals({
        items,
        discountCents,
        taxRateBps: settings.tax_rate_bps,
        tipCents: 0,
      });

      const provisional = provisionalOrderLabel();
      const orderId = newUuid();
      const payload: CreateOrderInput = {
        id: orderId,
        tenant_id: menu.tenantId,
        location_id: location,
        channel: "in_store",
        currency: settings.currency,
        items, // includes voided lines for audit; totals exclude them
        discount_cents: totals.discount_cents,
        totals,
        notes: notes.trim() ? notes.trim() : null,
        status: "placed",
        // Attribute to the PIN-switched active staff (if any) so orders/shifts
        // tie to the person at the till.
        staff_id: activeStaff?.id ?? null,
        // Order type + call-out name: the server keeps only these two fields.
        // + the provisional label shown until the server numbers the order.
        core_ext: {
          ...(buildTillCoreExt(orderType, customerName) ?? {}),
          provisional_label: provisional,
        },
      };

      // Record who was at the till (and their staff session) with the queued
      // order: a later flush sends it, so a discount they authorized can still
      // be honoured while their session is live.
      const outcome = await sync.placeOrderOffline(payload, queuedStaff);

      if (outcome.status === "rejected") {
        // The server REFUSED the order (e.g. forbidden discount, 86'd item):
        // it was not placed. Keep the cart so the cashier can fix it, and
        // never open payment.
        toast({
          title: "Order not placed",
          description: outcome.error,
          variant: "error",
        });
        return;
      }

      clear();
      setCustomerName("");
      setOrderType(null);
      setCartOpen(false);
      if (outcome.status === "synced") {
        // Order reached the server → go straight to taking payment.
        toast({
          title: outcome.orderNumber ? `Order ${outcome.orderNumber} placed` : "Order placed",
          variant: "success",
        });
        setPayOrderId(orderId);
      } else {
        // Offline: payment needs connectivity (beyond reader store-and-forward),
        // so confirm the queued order; the cashier pays once back online.
        toast({
          title: `Order ${provisional} (provisional) saved offline`,
          description: "It will sync automatically when back online.",
          variant: "info",
        });
        setPlaced({
          orderNumber: `${provisional} (provisional)`,
          totalCents: totals.total_cents,
          currency: settings.currency,
          synced: false,
        });
      }
    } catch {
      toast({
        title: "Couldn't place the order",
        description: "Please try again.",
        variant: "error",
      });
    } finally {
      setPlacing(false);
    }
  }

  return (
    <main id="main-content" className="flex h-full flex-col">
      <h1 className="sr-only">Register</h1>
      <StatusBar
        locationName={locationName}
        openOrdersCount={openOrders.open.length}
        onOpenOrders={() => setShowOpenOrders(true)}
        online={sync.online}
        pendingCount={sync.pendingCount}
        attentionCount={sync.attentionCount}
        onOpenQueue={() => setShowQueue(true)}
        driverName={data.driver}
        onFlush={() => void sync.flushNow()}
        activeStaffName={activeStaff?.name ?? null}
        onSwitchStaff={() => setShowStaffSwitch(true)}
        readerScope={{ tenantId: menu.tenantId, locationId: location }}
        onGiftCards={giftCards && sync.online ? () => setShowGiftCards(true) : undefined}
        onSmsOptIn={sync.online ? () => setShowSmsOptIn(true) : undefined}
      />

      <div
        className={cn(
          "grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[1fr_400px] lg:grid-rows-1",
          cartOpen
            ? "grid-rows-[minmax(0,1fr)_minmax(0,60%)]"
            : "grid-rows-[minmax(0,1fr)_auto]",
        )}
      >
        {/* Menu */}
        <div className="min-h-0 border-r">
          <MenuBrowse
            menu={menu}
            currency={settings.currency}
            onSelectItem={openBuilderForItem}
            onQuickAdd={quickAddItem}
            defaultSizeName={defaultSizeName}
            onDefaultSizeChange={changeDefaultSize}
            soldOut={soldOut}
            canEightySix={canEightySix}
            onSetItem86={(item, on) => void setItem86(item, on)}
            eightySixBusy={eightySixBusy}
          />
        </div>

        {/* Cart */}
        <div className="flex min-h-0 flex-col border-t lg:border-t-0">
          {/* Portrait tablet / phone: a sticky summary bar instead of a full cart. */}
          <div className="flex items-center gap-2 p-2 lg:hidden">
            <button
              type="button"
              aria-expanded={cartOpen}
              onClick={() => setCartOpen((o) => !o)}
              className="flex min-h-12 flex-1 items-center gap-2 rounded-lg border px-3 text-left touch-manipulation"
            >
              <ShoppingCart className="h-5 w-5" aria-hidden="true" />
              <span className="font-medium">
                {cartSummary.count} item{cartSummary.count === 1 ? "" : "s"} ·{" "}
                {formatMoney(cartSummary.totalCents, settings.currency)}
              </span>
              <span className="ml-auto text-sm text-muted-foreground">
                {cartOpen ? "Hide order" : "View order"}
              </span>
            </button>
            <Button
              className="h-12 px-5 text-base"
              disabled={cartSummary.count === 0 || placing}
              onClick={handlePlaceOrder}
            >
              {placing ? "Placing…" : "Place order"}
            </Button>
          </div>
          <div className={cn("min-h-0 flex-1", cartOpen ? "block" : "hidden", "lg:block")}>
          <CartPanel
            settings={settings}
            onEditLine={openBuilderForLine}
            onPlaceOrder={handlePlaceOrder}
            placing={placing}
            canDiscount={canDiscount}
            orderType={orderType}
            onOrderType={setOrderType}
            customerName={customerName}
            onCustomerName={setCustomerName}
          />
          </div>
        </div>
      </div>

      {builderItem && (
        <PizzaBuilder
          item={builderItem}
          currency={settings.currency}
          editing={editingLine ?? undefined}
          soldOut={soldOut}
          defaultSizeName={defaultSizeName}
          allergens={data?.allergens}
          onCancel={() => {
            setBuilderItem(null);
            setEditingLine(null);
          }}
          onConfirm={handleBuilderConfirm}
        />
      )}

      {placed && (
        <OrderConfirmation order={placed} onNewOrder={() => setPlaced(null)} />
      )}

      {payOrderId && (
        <PaymentScreen
          orderId={payOrderId}
          tenantId={menu.tenantId}
          locationId={location}
          paymentSettings={paymentSettings}
          cardReady={cardReady}
          usdcReady={usdcReady}
          giftCards={giftCards}
          locationName={locationName}
          onClose={() => {
            setPayOrderId(null);
            void openOrders.refresh();
          }}
          onPaid={() => {
            setPayOrderId(null);
            void openOrders.refresh();
          }}
        />
      )}

      {showGiftCards && (
        <GiftCardsDialog
          tenantId={menu.tenantId}
          locationId={location}
          currency={settings.currency}
          onTakePayment={(id) => {
            setShowGiftCards(false);
            setPayOrderId(id);
          }}
          onClose={() => setShowGiftCards(false)}
        />
      )}

      {showSmsOptIn && (
        <SmsOptInDialog
          tenantId={menu.tenantId}
          activeStaffName={activeStaff?.name ?? null}
          onSwitchStaff={() => {
            setShowSmsOptIn(false);
            setShowStaffSwitch(true);
          }}
          onDone={(recordedBy) => {
            setShowSmsOptIn(false);
            toast({
              title: `Signed up for texts, recorded by ${recordedBy}`,
              variant: "success",
            });
          }}
          onClose={() => setShowSmsOptIn(false)}
        />
      )}

      {showOpenOrders && (
        <OpenOrdersPanel
          orders={openOrders.open}
          currency={settings.currency}
          tenantId={data?.menu.tenantId}
          locationId={data?.menu.locationId}
          onPay={(id) => {
            setShowOpenOrders(false);
            setPayOrderId(id);
          }}
          onClose={() => setShowOpenOrders(false)}
          onMarketplaceChanged={() => void openOrders.refresh()}
        />
      )}

      {showQueue && (
        <OfflineQueuePanel
          entries={sync.attention}
          activeStaff={queuedStaff}
          onRetry={sync.retryOrder}
          onRetryWithoutDiscount={sync.retryWithoutDiscount}
          onDiscard={sync.discard}
          onSwitchStaff={() => setShowStaffSwitch(true)}
          onClose={() => setShowQueue(false)}
        />
      )}

      {showStaffSwitch && (
        <StaffSwitch
          tenantId={menu.tenantId}
          current={activeStaff}
          onVerify={(staffId, pin) => verifyPin(staffId, pin, location)}
          onSignOut={signOutStaff}
          onClose={() => setShowStaffSwitch(false)}
        />
      )}
    </main>
  );
}
