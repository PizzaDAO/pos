/**
 * Storefront client (Phase 4) — mobile-first customer ordering.
 *
 * Orchestrates: menu browse + the SHARED pizza builder (reused verbatim from the
 * terminal, incl. half-and-half) → a customer cart (separate store) → checkout
 * (fulfillment, scheduling, identity, payment) → confirmation + tracking link.
 *
 * Heavy reuse: `MenuBrowse` and `PizzaBuilder` are the exact Phase 1 components;
 * pricing comes from `@/lib/pricing`; payment from the existing `stripe_online`/
 * crypto rails via `/api/payments`. Nothing is duplicated.
 *
 * The page passes the server-loaded payload (`initialShop`), so the menu is in
 * the first HTML, and the header says whether the store is open now and when
 * that changes, in store time (audit P2-7). `renderedAt` is the server's clock
 * at render: the first client render uses it so hydration matches, then the
 * status follows the browser clock, re-checked every minute.
 */
"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ShoppingBag } from "lucide-react";
import type { MenuItemDetail, OrderItem } from "@/lib/db";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { formatMoney } from "@/lib/pricing";
import { useShop } from "@/lib/store/use-shop";
import { useCustomerCart } from "@/lib/store/customer-cart";
import { MenuBrowse } from "@/app/(terminal)/terminal/components/menu-browse";
import { PizzaBuilder } from "@/app/(terminal)/terminal/components/pizza-builder";
import { CustomerCart } from "./customer-cart-panel";
import { CheckoutFlow } from "./checkout-flow";
import { storefrontKey, type StorefrontRef } from "@/lib/shop/storefront";
import { storeStatus } from "@/lib/shop/scheduling";
import type { ShopResponse } from "@/lib/store/use-shop";
import { cn } from "@/lib/utils";

export function ShopClient({
  store,
  locationName,
  initialShop,
  renderedAt,
}: {
  store: StorefrontRef;
  locationName: string;
  initialShop?: ShopResponse;
  renderedAt?: number;
}) {
  const { data, isLoading, isError, refetch } = useShop(
    store,
    initialShop && renderedAt
      ? { data: initialShop, loadedAt: renderedAt }
      : undefined,
  );

  // Server clock for the first render (hydration), then the browser's.
  const [nowMs, setNowMs] = useState(() => renderedAt ?? Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);
  const fulfillment = data?.settings.fulfillment;
  const timeZone = data?.location.timezone;
  const status = useMemo(
    () =>
      fulfillment
        ? storeStatus(fulfillment, new Date(nowMs), timeZone)
        : null,
    [fulfillment, nowMs, timeZone],
  );
  const cartKey = storefrontKey(store);

  const setLocation = useCustomerCart((s) => s.setLocation);
  const items = useCustomerCart((s) => s.items);
  const addLine = useCustomerCart((s) => s.addLine);
  const updateLine = useCustomerCart((s) => s.updateLine);
  const itemCount = useCustomerCart((s) => s.itemCount());
  const subtotalCents = useCustomerCart((s) => s.subtotalCents());

  const [builderItem, setBuilderItem] = useState<MenuItemDetail | null>(null);
  const [editingLine, setEditingLine] = useState<OrderItem | null>(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [lastOrder, setLastOrder] = useState<{
    id: string;
    number: string | null;
  } | null>(null);

  // The persisted cart is loaded only after mount (`skipHydration` in
  // customer-cart.ts): the server renders an empty cart, so the first client
  // render must too, or a returning customer's saved cart breaks hydration.
  // Then bind the cart to this location (clears if switching shops).
  useEffect(() => {
    if (!useCustomerCart.persist.hasHydrated()) {
      void useCustomerCart.persist.rehydrate();
    }
    setLocation(cartKey);
  }, [cartKey, setLocation]);

  if (isLoading) {
    return (
      <div
        className="mx-auto min-h-screen w-full max-w-5xl p-4"
        aria-busy="true"
        aria-label="Loading menu"
      >
        <Skeleton className="mb-4 h-10 w-48" />
        <div className="mb-4 flex gap-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-9 w-24 rounded-full" />
          ))}
        </div>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-24 rounded-xl" />
          ))}
        </div>
      </div>
    );
  }
  if (isError || !data) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center">
        <EmptyState
          icon={AlertTriangle}
          title="Could not load this store"
          description="The store may be temporarily unavailable. Please try again."
          action={
            <Button variant="outline" onClick={() => refetch()}>
              Retry
            </Button>
          }
        />
      </div>
    );
  }

  const { menu, settings } = data;
  const currency = settings.currency;

  function openBuilder(item: MenuItemDetail) {
    setEditingLine(null);
    setBuilderItem(item);
  }
  function openBuilderForLine(line: OrderItem) {
    const item = menu.categories
      .flatMap((c) => c.items)
      .find((i) => i.id === line.item_id);
    if (!item) return;
    setEditingLine(line);
    setBuilderItem(item);
  }
  function handleConfirm(line: OrderItem) {
    if (editingLine) updateLine(editingLine.id, line);
    else addLine(line);
    setBuilderItem(null);
    setEditingLine(null);
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      {/* Customer-facing branding header */}
      <header className="sticky top-0 z-20 border-b bg-background/95 backdrop-blur">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3">
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide text-primary">
              Order online
            </p>
            <h1 className="truncate text-lg font-bold">{locationName}</h1>
            {data.location.address && (
              <p className="truncate text-sm text-muted-foreground">
                {data.location.address}
              </p>
            )}
            {status && (
              <p
                className="flex items-center gap-1.5 text-sm font-medium"
                data-testid="store-status"
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "inline-block h-2 w-2 shrink-0 rounded-full",
                    status.open ? "bg-green-600" : "bg-red-600",
                  )}
                />
                <span className="truncate">{status.label}</span>
              </p>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {data.giftCards && (
              <Link
                href={`/shop/${store.tenantSlug}/${store.locationSlug}/gift-cards`}
                className="inline-flex min-h-11 items-center px-2 text-sm font-medium underline"
              >
                Gift cards
              </Link>
            )}
            <Button
              variant="outline"
              className="relative h-11"
              aria-label={`Open cart, ${itemCount} item${itemCount === 1 ? "" : "s"}, ${formatMoney(subtotalCents, currency)}`}
              onClick={() => setCartOpen(true)}
            >
              <ShoppingBag className="mr-2 h-4 w-4" aria-hidden="true" />
              {formatMoney(subtotalCents, currency)}
              {itemCount > 0 && (
                <span className="ml-2 rounded-full bg-primary px-2 py-0.5 text-xs font-bold text-primary-foreground">
                  {itemCount}
                </span>
              )}
            </Button>
          </div>
        </div>
      </header>

      {status && !status.open && (
        <div
          className="border-b bg-amber-50 text-amber-950 dark:bg-amber-950 dark:text-amber-50"
          role="status"
          data-testid="store-closed-banner"
        >
          <p className="mx-auto max-w-5xl px-4 py-2 text-sm">
            {status.reason ??
              (status.canOrderAhead
                ? "We're closed right now. You can still order ahead for a later time."
                : "We're closed right now.")}
          </p>
        </div>
      )}

      {lastOrder && (
        <div className="border-b bg-muted">
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-2 text-sm">
            <span>Order {lastOrder.number ?? ""} placed.</span>
            <Link
              href={`/shop/${store.tenantSlug}/${store.locationSlug}/track/${lastOrder.id}`}
              className="inline-flex min-h-11 items-center font-medium underline"
            >
              Track your order
            </Link>
          </div>
        </div>
      )}

      {/* Menu */}
      <main id="main-content" className="mx-auto w-full max-w-5xl flex-1">
        <MenuBrowse menu={menu} currency={currency} onSelectItem={openBuilder} />
      </main>

      {/* Sticky checkout bar (mobile) */}
      {itemCount > 0 && (
        <div className="sticky bottom-0 z-20 border-t bg-background p-3">
          <div className="mx-auto max-w-5xl">
            <Button
              className="h-12 w-full text-base"
              onClick={() => setCartOpen(true)}
            >
              <span>
                View cart · {itemCount} item{itemCount === 1 ? "" : "s"}
              </span>
              <span className="ml-auto font-bold">
                {formatMoney(subtotalCents, currency)}
              </span>
            </Button>
          </div>
        </div>
      )}

      {builderItem && (
        <PizzaBuilder
          item={builderItem}
          currency={currency}
          editing={editingLine ?? undefined}
          allergens={data.allergens}
          onCancel={() => {
            setBuilderItem(null);
            setEditingLine(null);
          }}
          onConfirm={handleConfirm}
        />
      )}

      {cartOpen && (
        <CustomerCart
          currency={currency}
          onClose={() => setCartOpen(false)}
          onEditLine={(line) => {
            setCartOpen(false);
            openBuilderForLine(line);
          }}
          onCheckout={() => {
            setCartOpen(false);
            setCheckoutOpen(true);
          }}
          empty={items.length === 0}
        />
      )}

      {checkoutOpen && (
        <CheckoutFlow
          tenantSlug={store.tenantSlug}
          slug={store.locationSlug}
          shop={data}
          onClose={(placed) => {
            if (placed) setLastOrder(placed);
            setCheckoutOpen(false);
          }}
        />
      )}
    </div>
  );
}
