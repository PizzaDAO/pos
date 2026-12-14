/**
 * PosDriver — the DB-agnostic data-access contract the terminal depends on.
 *
 * Phase 1 ships a single in-memory implementation (`mock.ts`) seeded from the
 * sample pizzeria. A Supabase-backed implementation drops in later behind the
 * same interface WITHOUT touching any UI/call site. Selection happens in
 * `index.ts` via `getPosDriver()`.
 */
import type { OwnerReportBundle } from "@/lib/owner-reports";
import type { HistoryCursor, HistorySearch, OrderHistoryHead } from "@/lib/orders/history";
import type {
  AdjustmentPolicy,
  AdjustmentRecord,
  BeginRefundResult,
  OrderEditResult,
  OrderEditWrite,
} from "./adjustment-types";
import type {
  Printer,
  PrintJob,
  PrintLocationSettings,
} from "@/lib/printing/types";
import type {
  CreateOrderInput,
  Menu,
  LatePaymentMarker,
  Order,
  OrderChannel,
  OrderFulfillment,
  OrderStatus,
  OrderTotals,
  StoreSettings,
  MarketplaceSettings,
} from "./menu-types";
import type {
  ConnectAccount,
  ExternalTenderResult,
  ExternalTenderWrite,
  Payment,
  PaymentSessionRow,
  PaymentSettings,
  RefundReservation,
  StoredQuote,
  TerminalLocation,
  TerminalReader,
  TenderLinkResult,
  AllergenRow,
  AllergenPublicationRecord,
  AllergenPublishResult,
  AllergenDisplaySetting,
  AllergenDisplayChange,
  LatestAllergens,
  DeliveryPatch,
  DeliveryTransitionResult,
} from "./payment-types";
import type {
  Customer,
  CustomerIdentityWrite,
  DeliveryRecord,
  DriverDispatchResult,
  DriverDispatchUpdate,
  ManualSwitchExpect,
  MagicLinkToken,
} from "./customer-types";
import type {
  BusinessDayClose,
  CategoryInput,
  DateRange,
  DrawerReconciliation,
  InventoryItem,
  InventoryItemView,
  InventoryMovement,
  ItemInput,
  LocationMenuOverride,
  ModifierGroupInput,
  ModifierInput,
  MovementReason,
  OverrideInput,
  SalesReport,
  PinAttempt,
  Shift,
  ShiftCashEvent,
  Staff,
  StaffModuleRole,
  StaffSession,
  StaffPinRecord,
  StaffProfilePatch,
  SizeInput,
} from "./backoffice-types";
import type {
  MenuCategory,
  MenuItem,
  ItemSize,
  Modifier,
  ModifierGroup,
} from "./menu-types";
import type {
  Location,
  Membership,
  PlatformAdmin,
  Tenant,
  TenantSettings,
  User,
} from "./types";
import type {
  AuditLogEntry,
  CreateLocationInput,
  CreateTenantInput,
  OnboardingStep,
  PendingBillingCheckout,
  PlanTier,
  Subscription,
  TenantHealth,
  TenantOnboarding,
} from "./saas-types";

import type { MenuSnapshot } from "@/lib/menu-import/types";
import type { ImportChanges } from "@/lib/menu-import/apply";

/** Menu entity kinds addressable by the back-office menu editor. */
export type MenuEntityKind =
  | "category"
  | "item"
  | "size"
  | "modifierGroup"
  | "modifier";

/** Bounds for `listOrders` (newest first). Explicit so no default row cap applies. */
export interface OrderListOptions {
  /** Max rows (default and hard max 1000). */
  limit?: number;
  offset?: number;
  /** Inclusive ISO created_at range. */
  from?: string;
  to?: string;
}

/** Filters for {@link PosDriver.listKitchenOrders}. */
export interface KitchenOrderListOptions {
  statuses: readonly OrderStatus[];
  /** ISO: active orders UPDATED at/after this instant (a release or bump refreshes it). */
  activeSince: string;
  /** ISO: plus any order updated at/after this instant. */
  updatedSince: string;
  limit?: number;
}

/** The kitchen board's working set (see {@link PosDriver.listKitchenOrders}). */
export interface KitchenOrderList {
  orders: Order[];
  /** More active tickets exist than `limit`: the newest were left off. */
  overflow: boolean;
}

export interface OrderPageOptions {
  /** Exclusive keyset cursor. */
  after?: { created_at: string; id: string };
  /** Page size (1..500). */
  limit: number;
  /** Inclusive ISO created_at bounds. */
  createdFrom?: string;
  createdTo?: string;
  /** Only rows updated at/after this ISO instant. */
  updatedSince?: string;
}

/** Header-only order row (see {@link PosDriver.listOrderHeads}). */
export interface OrderHead {
  id: string;
  tenant_id: string;
  location_id: string;
  created_at: string;
  status: OrderStatus;
  hold: unknown | null;
  currency: string;
  staff_id: string | null;
  totals: OrderTotals;
}

export interface OrderHeadOptions {
  /** null / omitted = every location of the tenant. */
  locationIds?: string[] | null;
  /** Inclusive ISO created_at bounds. */
  createdFrom?: string;
  createdTo?: string;
  /** SQL status filter. */
  statuses?: OrderStatus[];
  /** Exclusive keyset cursor (ascending order only). */
  after?: { created_at: string; id: string };
  /** 1..500. */
  limit: number;
  /** Default oldest first. */
  newestFirst?: boolean;
}

/** Filters for {@link PosDriver.listOrderHistory} (all applied in SQL). */
export interface OrderHistoryOptions {
  /** Inclusive lower created_at bound (ISO). */
  from?: string;
  /** EXCLUSIVE upper created_at bound (ISO). */
  to?: string;
  /** Only these channels (omitted = all). */
  channels?: readonly OrderChannel[];
  /** Only these statuses (omitted = all but `excludeStatuses`). */
  statuses?: readonly OrderStatus[];
  /** Never these statuses. */
  excludeStatuses?: readonly OrderStatus[];
  /** Order number / contact name / call-out name / phone (see lib/orders/history). */
  search?: HistorySearch | null;
  /** Keyset: only rows strictly after this one, newest first. */
  before?: HistoryCursor | null;
  /** 1..200. */
  limit: number;
}

export interface PosDriver {
  /** Stable id of the active driver implementation (for diagnostics/UX). */
  readonly name: "mock" | "supabase";

  // --------------------------------------------------------------------------
  // Tenancy + self-serve SaaS (Phase 6)
  //
  // Signup creates a brand-new, isolated tenant (its own owner user, locations,
  // store/payment settings, and menu) through these methods. A future Supabase
  // driver implements them as RLS-scoped table writes; call sites are unchanged.
  // --------------------------------------------------------------------------

  /** All tenants (platform/super-admin scope — outside tenant RLS). */
  listTenants(): Promise<Tenant[]>;

  /** Fetch a single tenant by id, or null. */
  getTenant(tenantId: string): Promise<Tenant | null>;

  /**
   * Create a brand-new tenant + its owner user (modelled as a User + an owner
   * Membership). The tenant starts in `suspended` (pre-go-live) status with a
   * unique slug derived from the business name. Onboarding state is initialised.
   *
   * When `ownerEmail` already belongs to a user, that user is NEVER attached:
   * the tenant is created with no owner (pending a claim, see
   * src/lib/auth/owner-claim.ts) and `owner` is null (audit 2026-11-18 P1-10).
   */
  createTenant(
    input: CreateTenantInput,
  ): Promise<{ tenant: Tenant; owner: User | null }>;

  /**
   * Make `userId` the owner of a tenant that has NO owner yet (a pending
   * signup claim). "already_owned" when some owner exists (idempotent
   * "claimed" when it is this user); "not_found" for an unknown tenant.
   */
  claimTenantOwner(
    tenantId: string,
    userId: string,
  ): Promise<"claimed" | "already_owned" | "not_found">;

  /**
   * The email that may claim this ownerless tenant (set by createTenant for an
   * existing user's email, cleared by claimTenantOwner); null otherwise.
   */
  getPendingOwnerEmail(tenantId: string): Promise<string | null>;

  /** Tenants still waiting for `email` to claim them (newest first, max 10). */
  listPendingOwnerClaims(email: string): Promise<Tenant[]>;

  /**
   * Cancel ownerless (pending-claim) tenants created before `createdBefore`
   * that never went live. Returns the cancelled tenant ids.
   */
  cancelStaleOwnerlessTenants(createdBefore: string): Promise<string[]>;

  /**
   * Update a tenant's lifecycle status (active/suspended/cancelled). With
   * `byPlatform: true` the platform-suspension flag is written in the SAME
   * update (true when suspending, false otherwise).
   */
  setTenantStatus(
    tenantId: string,
    status: Tenant["status"],
    opts?: { byPlatform?: boolean },
  ): Promise<Tenant | null>;

  /** Add a location to a tenant during/after onboarding (own slug + settings). */
  createLocation(input: CreateLocationInput): Promise<Location>;

  /**
   * Set (or clear, with null) an existing location's ISO country. One conditional
   * update scoped to `tenantId` (the service key bypasses RLS); null when the
   * location is not this tenant's.
   */
  setLocationCountry(
    tenantId: string,
    locationId: string,
    country: string | null,
  ): Promise<Location | null>;

  /** Replace a new tenant's menu with the starter template (onboarding import). */
  importStarterMenu(tenantId: string): Promise<void>;

  // -- Onboarding state ------------------------------------------------------

  /** Current onboarding state for a tenant, or null. */
  getOnboarding(tenantId: string): Promise<TenantOnboarding | null>;

  /** Mark a wizard step complete + advance current_step. */
  completeOnboardingStep(
    tenantId: string,
    step: OnboardingStep,
  ): Promise<TenantOnboarding>;

  /** Finalize onboarding: flip the tenant to active + mark live. */
  goLive(tenantId: string): Promise<TenantOnboarding>;

  // -- Subscriptions (Stripe Billing — our revenue) --------------------------

  /** A tenant's subscription, or null if never subscribed. */
  getSubscription(tenantId: string): Promise<Subscription | null>;

  /** Upsert (persist) a tenant's subscription row. */
  upsertSubscription(sub: Subscription): Promise<Subscription>;

  /**
   * Advance a SIMULATED subscription's lifecycle for the demo: trialing→active,
   * active→past_due, past_due→active|canceled. No-op on real subscriptions.
   */
  advanceSubscriptionStatus(
    tenantId: string,
    status: Subscription["status"],
  ): Promise<Subscription | null>;

  /** Switch a tenant's plan tier (keeps the same subscription row). */
  changeSubscriptionTier(
    tenantId: string,
    tier: PlanTier,
  ): Promise<Subscription | null>;

  /** The tenant's recorded open billing Checkout Session (any expiry), or null. */
  getPendingBillingCheckout(
    tenantId: string,
  ): Promise<PendingBillingCheckout | null>;
  /**
   * Record `rec` as the tenant's open session ATOMICALLY — only if none is
   * recorded or the recorded one has expired. `claimed` false = another open
   * session won (returned as `current`).
   */
  claimPendingBillingCheckout(
    rec: PendingBillingCheckout,
  ): Promise<{ claimed: boolean; current: PendingBillingCheckout }>;
  /** Forget the recorded session — only if it is still `sessionId`. */
  clearPendingBillingCheckout(tenantId: string, sessionId: string): Promise<void>;

  // -- Platform admin + health ------------------------------------------------

  /** Whether a user id is a platform (super) admin. */
  isPlatformAdmin(userId: string): Promise<boolean>;

  /** The platform-admin roster. */
  listPlatformAdmins(): Promise<PlatformAdmin[]>;

  /** Resolve a user id → email label (for audit display); null if unknown. */
  getUser(userId: string): Promise<User | null>;

  /** Resolve a user by email (real-auth bridges auth.users → this row). */
  getUserByEmail(email: string): Promise<User | null>;

  /**
   * All tenant memberships for a user (user ↔ tenant ↔ role). Drives route/role
   * gating for the session — never a hardcoded role. Empty for a user with no
   * tenant access.
   */
  listMembershipsForUser(userId: string): Promise<Membership[]>;

  /** Aggregated per-tenant health for the super-admin tenant list. */
  listTenantHealth(): Promise<TenantHealth[]>;

  // -- Audit log (impersonation + sensitive actions) -------------------------

  /** Append an audit entry (impersonation start/end, suspend, etc.). */
  appendAuditLog(
    entry: Omit<AuditLogEntry, "id" | "created_at">,
  ): Promise<AuditLogEntry>;

  /** Read the audit log (newest first), optionally scoped to a tenant. */
  listAuditLog(tenantId?: string): Promise<AuditLogEntry[]>;

  // --------------------------------------------------------------------------
  // Locations (Phase 4 storefront resolves a location by its public slug)
  // --------------------------------------------------------------------------

  /** All locations for a tenant. */
  listLocations(tenantId: string): Promise<Location[]>;

  /** Resolve a tenant by its (globally unique) public slug, or null. */
  getTenantBySlug(slug: string): Promise<Tenant | null>;

  /**
   * Resolve a storefront location by `/shop/{tenantSlug}/{locationSlug}`.
   * `locations.slug` is only unique WITHIN a tenant (unique (tenant_id, slug)),
   * so a location must always be resolved together with its tenant's slug.
   */
  getLocationBySlugs(
    tenantSlug: string,
    locationSlug: string,
  ): Promise<Location | null>;

  /**
   * Every location (across tenants) with this slug — used ONLY by the legacy
   * `/shop/{locationSlug}` redirect, which redirects when exactly one matches
   * and shows a chooser when several tenants share the slug.
   */
  listLocationsBySlug(slug: string): Promise<Location[]>;

  /**
   * Fully-assembled menu graph for a location (categories → items →
   * sizes/modifiers), with per-location price + availability (86) overrides
   * folded in.
   *
   * By default items/modifiers 86'd at the location are EXCLUDED (the
   * customer-facing read for terminal/shop). Pass `includeUnavailable: true`
   * for the BACK-OFFICE menu manager, which must still list 86'd items (flagged
   * via the override) so an owner can see and un-86 them — otherwise an 86'd
   * item vanishes from the editor with no way to re-enable it.
   */
  getMenu(
    tenantId: string,
    locationId: string,
    opts?: { includeUnavailable?: boolean },
  ): Promise<Menu>;

  /** Per-location store settings (tax rate, currency, tip presets). */
  getStoreSettings(
    tenantId: string,
    locationId: string,
  ): Promise<StoreSettings>;

  /** Set a location's refund / comp / void approval thresholds. */
  setAdjustmentPolicy(
    tenantId: string,
    locationId: string,
    policy: AdjustmentPolicy,
  ): Promise<StoreSettings>;

  // -- Refunds / voids / comps (order_adjustments ledger) --------------------

  /** Every adjustment record of an order, oldest first. */
  listOrderAdjustments(orderId: string): Promise<AdjustmentRecord[]>;

  /** Batch read: adjustment records of several orders (one query). */
  listOrderAdjustmentsForOrders(orderIds: string[]): Promise<AdjustmentRecord[]>;

  /**
   * ATOMICALLY open a refund record (status `pending`): under the order row
   * lock, refuse when any selected line is voided/unknown or would be refunded
   * past its quantity (Σ units of the line's non-failed refund records + the new
   * ones), else insert. Idempotent on (order, record id): a retry returns the
   * stored record as `duplicate`. Two tills refunding the same pizza at once:
   * exactly one gets it.
   */
  beginOrderRefund(record: AdjustmentRecord): Promise<BeginRefundResult>;

  /**
   * Resume a FAILED item refund under its own id: under the order row lock,
   * take its units again (refused with `exceeds` when another refund took them
   * meanwhile) and set it back to `pending`. A row that is not `failed` is
   * returned as `duplicate`.
   */
  reopenOrderRefund(orderId: string, id: string): Promise<BeginRefundResult>;

  /**
   * Claim a request for one execution until `untilIso` (a doubled request must
   * not run its refunds twice in parallel). False while another unexpired claim
   * holds it. `finishOrderAdjustment` releases the claim.
   */
  claimOrderAdjustment(orderId: string, id: string, untilIso: string): Promise<boolean>;

  /** Refund records still `pending` since before `beforeIso` (oldest first), any tenant. */
  listStalePendingRefunds(beforeIso: string, limit: number): Promise<AdjustmentRecord[]>;

  /**
   * Record what a refund actually moved (status, allocations, meta). Releases
   * the execution claim, unless `keepClaim` (a writer that does not own it,
   * e.g. the Stripe webhook, must not free a live claim).
   */
  finishOrderAdjustment(
    orderId: string,
    id: string,
    patch: Pick<AdjustmentRecord, "status" | "allocations"> & {
      meta?: Record<string, unknown> | null;
      keepClaim?: boolean;
    },
  ): Promise<AdjustmentRecord | null>;

  /**
   * ATOMICALLY apply a void / comp / discount computed from the order at
   * `expectVersion` (compare-and-set: a concurrent change makes it `stale`, the
   * caller re-reads and recomputes). Under the order row lock it also re-checks
   * the money: the tenders must still fit the new amount due (else
   * `invalid_state`, the caller refunds instead), and a whole-order void is
   * refused while a tender is in flight or money is still captured. The ledger
   * row is inserted in the same transaction.
   */
  applyOrderEdit(write: OrderEditWrite): Promise<OrderEditResult>;

  /**
  /**
   * Idempotent upsert-by-UUID. Creating with an id that already exists returns
   * the existing order unchanged (so offline retries never duplicate). Assigns
   * an order number + timestamps on first write.
   */
  createOrder(input: CreateOrderInput): Promise<Order>;

  /** Fetch a single order by its client UUID, or null. */
  getOrder(id: string): Promise<Order | null>;

  /** List recent orders for a location (newest first). */
  listOrders(
    tenantId: string,
    locationId: string,
    opts?: OrderListOptions,
  ): Promise<Order[]>;

  /**
   * The kitchen board's working set, filtered in SQL: orders in one of
   * `statuses` updated at/after `activeSince`, plus ANY order updated at/after
   * `updatedSince` (recent voids for the STOP banner). De-duplicated, newest
   * first, at most `limit` (default and max 500) of each kind. Past the limit
   * the OLDEST active tickets are kept (they have waited longest) and
   * `overflow` is set.
   */
  listKitchenOrders(
    tenantId: string,
    locationId: string,
    opts: KitchenOrderListOptions,
  ): Promise<KitchenOrderList>;

  /**
   * Keyset page of a location's orders, OLDEST first by (created_at, id), with
   * the order graph batch-loaded (no per-order queries). The core `/v1` feed.
   */
  listOrdersPage(
    tenantId: string,
    locationId: string,
    opts: OrderPageOptions,
  ): Promise<Order[]>;

  /**
   * Light order rows (no item graph) for read models that only need header
   * fields: one query per page. Filters are SQL, not post-filters.
   */
  listOrderHeads(tenantId: string, opts: OrderHeadOptions): Promise<OrderHead[]>;

  /**
   * One keyset page of a location's order history, NEWEST first by
   * (created_at, id), header fields only (no item graph). Every filter is SQL
   * (indexed on tenant, location, channel, created_at): the till's "Orders"
   * search and its open-orders list (pos.md P1-6, P2-4).
   */
  listOrderHistory(
    tenantId: string,
    locationId: string,
    opts: OrderHistoryOptions,
  ): Promise<OrderHistoryHead[]>;

  /** Full order graphs for known ids OF THIS TENANT (filtered in SQL), batch-loaded (order not guaranteed). */
  getOrdersByIds(tenantId: string, ids: string[]): Promise<Order[]>;

  /**
   * Payments of a tenant that have been refunded and last changed at/after
   * `since` (a refund bumps `updated_at`), oldest change first, capped.
   */
  listRefundedPayments(
    tenantId: string,
    opts: { locationIds?: string[] | null; since: string; limit: number },
  ): Promise<Payment[]>;

  /**
   * Atomic compare-and-set status transition: moves the order to `to` only if
   * its CURRENT status is in `from`. `transitioned` is true for exactly one
   * concurrent caller; side effects (inventory depletion on release) run only
   * then. Never throws for a lost race: `{ok:false, reason:"conflict"}`.
   */
  casOrderStatus(
    id: string,
    from: OrderStatus[],
    to: OrderStatus,
  ): Promise<
    | { ok: true; order: Order }
    | { ok: false; reason: "not_found" }
    | { ok: false; reason: "conflict"; order: Order }
  >;

  /**
   * Compare-and-set a held order's hold: writes `next` only while the order is
   * still `draft` and its hold still expires at `expect.expires_at` (what the
   * caller computed the extension from). A concurrent release / cancel /
   * expiry / other extension makes it `conflict` (nothing written); the caller
   * re-reads and decides. `next` may carry bookkeeping beyond reason/expiry.
   */
  extendOrderHold(
    id: string,
    tenantId: string,
    expect: { expires_at: string | null },
    next: NonNullable<Order["hold"]>,
  ): Promise<
    | { ok: true; order: Order }
    | { ok: false; reason: "not_found" }
    | { ok: false; reason: "conflict"; order: Order }
  >;

  /**
   * Atomically cancel an order: lock the order row, refuse while a tender is in
   * flight (abandoned unsettled tenders past the stale TTL are voided) or money
   * is still captured, then transition to `voided`. Idempotent for voided.
   */
  cancelOrder(
    id: string,
    tenantId: string,
    opts?: { nowMs?: number },
  ): Promise<
    | { ok: true; order: Order }
    | { ok: false; reason: "not_found" }
    | { ok: false; reason: "not_cancelable" | "in_flight" | "captured"; order: Order }
  >;

  /** Batch read: tenders for several orders (one query), grouped by order id. */
  listPaymentsForOrders(orderIds: string[]): Promise<Map<string, Payment[]>>;

  /** Batch read: customers by id (one query). */
  getCustomers(ids: string[]): Promise<Customer[]>;

  /** Aggregate order stats for the given customers (bounded; no full scans). */
  customerOrderStats(
    tenantId: string,
    customerIds: string[],
  ): Promise<
    Map<
      string,
      { order_count: number; last_order_at: string | null; lifetime_spend_cents: number }
    >
  >;

  /** Ids of staff that have a quick-switch PIN set (hashes never leave the driver). */
  listStaffWithPin(tenantId: string): Promise<Set<string>>;

  /** Update an order's status (e.g. → `paid`/`refunded`/`voided`). */
  updateOrderStatus(id: string, status: OrderStatus): Promise<Order | null>;

  /**
   * Replace a location's marketplace inbox settings (off by default; absent =
   * off). Creates the store settings row from defaults if it does not exist.
   */
  setMarketplaceSettings(
    tenantId: string,
    locationId: string,
    marketplace: MarketplaceSettings,
  ): Promise<StoreSettings>;

  /**
   * Locations whose marketplace settings register `storeId` for `provider`
   * (webhook routing: the provider's store id is the only thing a signed payload
   * can be trusted to name). More than one hit is a misconfiguration.
   */
  findMarketplaceLocations(
    provider: string,
    storeId: string,
  ): Promise<{ tenant_id: string; location_id: string }[]>;

  /**
   * Platform-admin assignment of a provider store id to a location (null
   * clears it). One (provider, store id) belongs to one location, enforced by a
   * unique key: throws `MarketplaceStoreTakenError` when another location holds it.
   */
  assignMarketplaceStore(input: {
    provider: string;
    tenantId: string;
    locationId: string;
    storeId: string | null;
    assignedBy?: string | null;
  }): Promise<void>;

  /** Existing marketplace orders for (provider, provider order id), any location. */
  findMarketplaceOrdersByRef(
    provider: string,
    externalId: string,
  ): Promise<Order[]>;

  /**
   * [SHARED: online checkout + terminal card reader] Compare-and-set status
   * transition: `UPDATE ... WHERE id = ? AND status IN (from) RETURNING`. Returns
   * the updated order, or null when the order is missing or no longer in one of
   * the `from` statuses (someone else won the race). Only the winner of a
   * transition may run its side effects. An optional `patch.fulfillment`
   * replaces the order's fulfillment in the SAME atomic update.
   */
  transitionOrderStatus(
    id: string,
    from: OrderStatus[],
    to: OrderStatus,
    patch?: { fulfillment?: OrderFulfillment },
  ): Promise<Order | null>;

  /**
   * Deplete linked inventory for an order. `createOrder` calls this itself for
   * orders created live; an `awaiting_payment` online order skips it and the
   * finalize step (`finalizeOnlinePayment`) calls it once payment settles.
   * IDEMPOTENT: an order that already has `depletion` movements is not depleted
   * again, so the crash-recovery sweep can safely re-run the post-payment steps.
   */
  depleteInventoryForOrder(orderId: string): Promise<void>;

  /**
   * `awaiting_payment` orders created before `createdBefore` (ISO), oldest first
   * (all tenants), ordered by (created_at, id). Input to the abandonment sweeper.
   * Keyset-paged: `after` is the (created_at, id) of the last order already seen,
   * `limit` the page size. `checkoutMode` keeps
   * only orders created by that deployment kind (plus legacy orders with no
   * marker), so a prod sweeper never scans staging/test-mode orders that share
   * the database.
   */
  listAwaitingPaymentOrders(
    createdBefore: string,
    opts?: {
      limit?: number;
      after?: { created_at: string; id: string };
      checkoutMode?: "live" | "test" | "sim";
      /**
       * Instead: orders stamped with a mode OTHER than this one that have not been
       * alerted on yet (`foreign_alerted_at` unset). For the long-grace pass that
       * keeps a mode flip from stranding orders.
       */
      foreignOf?: "live" | "test" | "sim";
    },
  ): Promise<Order[]>;

  /**
   * Online orders promoted to paid (`fulfillment.paid_at` set) before `paidBefore`
   * whose post-payment steps never completed (`fulfillment.finalized_at` unset),
   * oldest first. Input to the crash-recovery sweep.
   */
  listUnfinalizedPaidOrders(
    paidBefore: string,
    limit?: number,
    /** Orders whose `recovery_next_at` is later than this are backing off and skipped. */
    nowIso?: string,
  ): Promise<Order[]>;

  /**
   * Paid scheduled online orders whose kitchen fire time
   * (`fulfillment.kitchen_fire_at`) is at/before `dueBy` and that the fire sweep
   * has not released yet (`fulfillment.kitchen_released_at` unset), earliest
   * fire first. `checkoutMode` keeps this deployment's orders (plus legacy
   * unmarked ones), like the other sweeps. Input to `releaseDueScheduledOrders`.
   */
  listDueScheduledOrders(
    dueBy: string,
    opts?: { limit?: number; checkoutMode?: "live" | "test" | "sim" },
  ): Promise<Order[]>;

  /**
   * Atomically claim an unresolved (or refund-owed) late-payment marker for one
   * actor: sets `late_payment.claim` only if no live claim exists (a claim older
   * than `staleBeforeIso` is treated as abandoned). Returns the order, or null if
   * someone else holds it / there is nothing to claim.
   */
  claimLatePayment(
    orderId: string,
    claim: "accepting" | "refunding" | "marking_refunded" | "canceling",
    staleBeforeIso: string,
  ): Promise<Order | null>;

  /**
   * Atomic nested merge into `fulfillment.late_payment` (null removes a key).
   * Returns null when the order has no marker.
   */
  updateLatePayment(
    orderId: string,
    patch: Partial<Record<keyof LatePaymentMarker, unknown>>,
  ): Promise<Order | null>;

  /**
   * Orders at a location whose late-payment marker is still open (unresolved or
   * refund owed), newest first, capped by `limit`. A dedicated query, not a scan
   * of every order.
   */
  listOpenLatePayments(
    tenantId: string,
    locationId: string,
    limit?: number,
  ): Promise<Order[]>;

  /**
   * Shallow-merge keys into an order's `fulfillment` WITHOUT touching its status
   * (lifecycle markers: finalized_at, late_payment). Returns null if the order
   * does not exist or has no fulfillment (not an online order).
   */
  mergeOrderFulfillment(
    id: string,
    patch: Partial<OrderFulfillment>,
  ): Promise<Order | null>;

  // --------------------------------------------------------------------------
  // Payments (Phase 2)
  // --------------------------------------------------------------------------

  /** Per-tenant/location platform-fee + tip config (mock store settings). */
  getPaymentSettings(
    tenantId: string,
    locationId: string,
  ): Promise<PaymentSettings>;

  /**
   * Idempotent upsert-by-UUID of a payment tender. Re-submitting the same
   * payment id returns the stored tender unchanged so retries never
   * double-charge. Updating an existing tender (status/refund) merges fields.
   */
  upsertPayment(payment: Payment): Promise<Payment>;

  /**
   * Link an onchain USDC tx hash to a tender, CONDITIONALLY (audit P2-11 L5):
   * only while the tender is still `pending` with no hash. Returns the updated
   * tender, or null when it no longer qualifies (settled, canceled, or already
   * linked). A hash already used by another tender throws
   * `UsdcTxHashReusedError` (`payments_usdc_tx_hash_uq`).
   */
  claimUsdcTxHash(paymentId: string, txHash: string): Promise<Payment | null>;

  /**
   * Record an `external`-rail tender ATOMICALLY (one transaction, the order row
   * locked): refuse a voided/abandoned order, report a replay (`exists`), refuse
   * when the order's live tenders no longer match `expect` (`stale`: the caller
   * re-validates the amounts), refuse a second CAPTURED tender with the same
   * processor + ref (`duplicate_ref`), insert, and cancel a pending tender with
   * the same processor + ref (superseded). Insert-if-absent: never a whole-row
   * upsert, so a stale snapshot cannot overwrite a tender that changed meanwhile.
   */
  recordExternalTender(input: ExternalTenderWrite): Promise<ExternalTenderResult>;

  /**
   * ATOMICALLY reserve a refund on a tender, all in one step, refused when it
   * would exceed what is left (base and tip capped separately, pending
   * reservations included), the tender isn't refundable (captured/authorized
   * only), or `refundId` was already used (`duplicate`). A plain reservation
   * increments `refunded_cents` (+ `tip_refunded_cents`) and flips the status to
   * `refunded` when fully refunded. A `pending` one (card / stored value: the
   * provider is called after) only HOLDS the room in `refund_reserved_cents`:
   * status, `refunded_cents` and every report move at `confirmPaymentRefund`.
   * `upsertPayment` never touches these fields on an existing tender.
   */
  reservePaymentRefund(
    paymentId: string,
    amountCents: number,
    refundId: string | null,
    /**
     * Recorded on the new `payment.refunds[]` entry (which gets a server-minted
     * stable id, returned as `refundEntryId`): the rail's refund id and the
     * staff-given reason. `tipCents` is the GRATUITY part of `amountCents`
     * (capped separately: base part <= base left, tip part <= tip left); when
     * omitted the refund comes off the tip first (legacy rule).
     */
    meta?: {
      processorRef?: string | null;
      reason?: string | null;
      tipCents?: number | null;
      /** Card refunds: reserve as `pending` before the provider is called. */
      pending?: boolean;
      /** The order was paid in full when the refund was made (refunds[].covering). */
      covering?: boolean | null;
    },
  ): Promise<RefundReservation>;

  /**
   * The provider accepted a `pending` refund (reserved under `refundId`): move
   * it from `refund_reserved_cents` into `refunded_cents` / `tip_refunded_cents`,
   * flip the status to `refunded` once fully refunded, and record the provider
   * id. Idempotent; null when no such entry.
   */
  confirmPaymentRefund(
    paymentId: string,
    refundId: string,
    processorRef: string | null,
  ): Promise<Payment | null>;

  /**
   * Undo a reservation (the rail call failed, or the provider later failed the
   * refund): drops its `refunds[]` entry and gives its room back (a pending one
   * from `refund_reserved_cents`, a confirmed one from `refunded_cents` + the
   * tip part, restoring the status the tender had before). `tombstone` keeps `refundId` in
   * `refund_ids`, so a provider refund that FAILED can never be "replayed" under
   * the same idempotency key (a retry must mint the next id).
   */
  releasePaymentRefund(
    paymentId: string,
    amountCents: number,
    refundId: string,
    opts?: { tombstone?: boolean },
  ): Promise<void>;

  /**
   * Compare-and-set release: undo the reservation under `refundId` ONLY while
   * it is still `pending` (as `releasePaymentRefund`). False when the entry is
   * gone or was confirmed meanwhile: nothing changes, a refund that went
   * through is never undone.
   */
  releasePendingPaymentRefund(
    paymentId: string,
    refundId: string,
    opts?: { tombstone?: boolean },
  ): Promise<boolean>;

  /**
   * A short per-tender lock between the stuck-refund resolver and any replay of
   * a pending card refund (they must never talk to Stripe about the same tender
   * at once). True when `owner` holds it until `untilIso` (re-entrant for the
   * same owner); false while another owner's lock is live.
   */
  takePaymentRefundLock(paymentId: string, owner: string, untilIso: string): Promise<boolean>;
  /** Drop the lock if `owner` still holds it. */
  releasePaymentRefundLock(paymentId: string, owner: string): Promise<void>;

  /**
   * Live card tenders of the tenant (optionally one location) with a refund
   * still pending, or one recorded without a provider id: candidates for the
   * back office's stuck-refund list (the caller picks the entries). Newest
   * first, capped at `limit`.
   */
  listCardTendersWithOpenRefunds(
    tenantId: string,
    locationId: string | null,
    limit: number,
  ): Promise<Payment[]>;

  /**
   * Fill in the provider refund id on the refunds[] entry recorded under
   * `requestId` that has none yet (a replayed card refund). Atomic; returns
   * whether an entry was updated. Optional so test doubles need not implement it.
   */
  setRefundProcessorRef?(
    paymentId: string,
    requestId: string,
    processorRef: string,
  ): Promise<boolean>;

  /**
   * TRUE compare-and-set: record a Checkout session id on a tender
   * (`raw.checkout_session_id`) only while the tender is still `requires_action`
   * and belongs to `tenantId`. One conditional UPDATE (Supabase:
   * `core_link_tender_session`), never a whole-row write from a stale read, so a
   * tender closed meanwhile (cash settled the order, a cancel, a supersede, a
   * webhook) is left exactly as it is: `not_open`.
   */
  linkTenderSession(
    tenantId: string,
    paymentId: string,
    sessionId: string,
  ): Promise<TenderLinkResult>;

  /** Fetch a single payment tender by id, or null. */
  getPayment(id: string): Promise<Payment | null>;

  /** Fetch a tender by its rail-native charge id (for webhook reconciliation). */
  getPaymentByChargeId(chargeId: string): Promise<Payment | null>;

  /** All tenders recorded against an order (oldest first). */
  listPaymentsForOrder(orderId: string): Promise<Payment[]>;

  // --------------------------------------------------------------------------
  // /v1 payment sessions (hosted pay links) + stored quotes
  // --------------------------------------------------------------------------

  /**
   * Insert a payment session. Throws `PaymentSessionConflictError` when the
   * (tenant, idempotency key) pair or the order's single OPEN slot is taken.
   */
  insertPaymentSession(row: PaymentSessionRow): Promise<PaymentSessionRow>;
  getPaymentSession(id: string): Promise<PaymentSessionRow | null>;
  getPaymentSessionByKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PaymentSessionRow | null>;
  getPaymentSessionByStripeId(
    stripeSessionId: string,
  ): Promise<PaymentSessionRow | null>;
  getOpenPaymentSessionForOrder(
    orderId: string,
  ): Promise<PaymentSessionRow | null>;
  /**
   * Merge `patch` into a session. A session that already left `open` keeps its
   * terminal status (a late `canceled` never overwrites `completed`).
   */
  updatePaymentSession(
    id: string,
    patch: Partial<
      Pick<PaymentSessionRow, "status" | "payment_id" | "stripe_session_id" | "url" | "expires_at">
    >,
  ): Promise<PaymentSessionRow | null>;

  /**
   * Store a published allergen matrix and announce `menu.allergens.published`
   * ATOMICALLY (Supabase: `core_publish_allergens`). Same version + hash is a
   * `replay`; same version, other hash a `conflict`; every target and location
   * must belong to `tenantId` (`unknown_*`, nothing written); a repeated target is
   * a `duplicate`. A new version replaces the stored matrix.
   */
  publishAllergens(
    tenantId: string,
    input: {
      version: string;
      payload_hash: string;
      location_ids: string[] | null;
      published_by: string | null;
      rows: AllergenRow[];
    },
  ): Promise<AllergenPublishResult>;
  getAllergenPublication(
    tenantId: string,
    id: string,
  ): Promise<AllergenPublicationRecord | null>;
  /**
   * The tenant's most recent allergen publication and its rows (the stored
   * matrix), or null when it never published. Always filtered by `tenantId`
   * (the service key bypasses RLS).
   */
  getLatestAllergens(tenantId: string): Promise<LatestAllergens | null>;
  /** A location's storefront allergen display setting, or null (never set = off). */
  getAllergenDisplay(
    tenantId: string,
    locationId: string,
  ): Promise<AllergenDisplaySetting | null>;
  /**
   * Turn a location's allergen display on (with the owner's acceptance of the
   * disclaimer) or off. Turning off keeps the last acceptance on record.
   */
  setAllergenDisplay(
    tenantId: string,
    locationId: string,
    change: AllergenDisplayChange,
  ): Promise<AllergenDisplaySetting>;

  /** Persist a validated quote request (idempotent on id). */
  saveQuote(quote: StoredQuote): Promise<void>;
  /** A stored quote of this tenant, or null. */
  getQuote(tenantId: string, id: string): Promise<StoredQuote | null>;
  /** Delete quotes that expired before `before` (ISO). Returns how many. */
  pruneExpiredQuotes(before: string): Promise<number>;

  /**
   * Held (`draft`) orders whose `awaiting_payment` hold expired before `now`,
   * oldest first, keyset-paged. `checkoutMode` keeps this deployment's orders
   * (plus legacy orders with no marker). Parked in-store drafts (no hold) and
   * holds with another reason (`scheduled`, `manual`) are never returned.
   */
  listExpiredHolds(
    now: string,
    opts?: {
      limit?: number;
      after?: { created_at: string; id: string };
      checkoutMode?: "live" | "test" | "sim";
      /**
       * Instead: holds stamped with a mode OTHER than this one that have not been
       * alerted on yet (`foreign_alerted_at` unset), for the long-grace pass.
       */
      foreignOf?: "live" | "test" | "sim";
    },
  ): Promise<Order[]>;

  // --------------------------------------------------------------------------
  // Stripe Connect (Phase 2)
  // --------------------------------------------------------------------------

  /** Current Connect onboarding status for a tenant, or null if not started. */
  getConnectAccount(tenantId: string): Promise<ConnectAccount | null>;

  /** Find the Connect row for a Stripe account id (webhook routing). */
  getConnectAccountByAccountId(accountId: string): Promise<ConnectAccount | null>;

  /** Upsert (persist) a tenant's Connect account status. */
  upsertConnectAccount(account: ConnectAccount): Promise<ConnectAccount>;

  // --------------------------------------------------------------------------
  // Stripe Terminal (server-driven card readers). Written by the server only.
  // --------------------------------------------------------------------------

  /** The Terminal Location + tip mode for a POS location, or null. */
  getTerminalLocation(locationId: string): Promise<TerminalLocation | null>;

  /** Upsert a location's Terminal Location row (keeps `created_at`). */
  upsertTerminalLocation(row: TerminalLocation): Promise<TerminalLocation>;

  /** Registered readers at a location (any account/mode; callers filter). */
  listTerminalReaders(
    tenantId: string,
    locationId: string,
  ): Promise<TerminalReader[]>;

  /** One registered reader by Stripe id (`tmr_`), or null. */
  getTerminalReader(id: string): Promise<TerminalReader | null>;

  /** Upsert a registered reader (keeps `created_at`). */
  upsertTerminalReader(row: TerminalReader): Promise<TerminalReader>;

  /** Remove a registered reader row. */
  deleteTerminalReader(id: string): Promise<void>;

  /**
   * Card-present tenders still open (`requires_action`/`pending`) and last
   * touched before `olderThan` (ISO), oldest first, for the reconcile sweep.
   */
  listStaleTerminalTenders(olderThan: string, limit: number): Promise<Payment[]>;

  // --------------------------------------------------------------------------
  // Network kitchen printing (Star CloudPRNT / Epson SDP). Server-only: the
  // tables hold printer credentials (hashed), so no client role can read them.
  // --------------------------------------------------------------------------

  listPrinters(tenantId: string, locationId: string): Promise<Printer[]>;
  getPrinter(id: string): Promise<Printer | null>;
  /** Insert a printer (id/created_at assigned by the driver). */
  createPrinter(
    row: Omit<Printer, "id" | "created_at" | "last_seen_at">,
  ): Promise<Printer>;
  /** Delete a printer (its jobs go with it). Tenant-scoped; false if not found. */
  deletePrinter(tenantId: string, id: string): Promise<boolean>;
  /** Replace a printer's token hash (rotate). Tenant-scoped; null if not found. */
  setPrinterTokenHash(tenantId: string, id: string, tokenHash: string): Promise<Printer | null>;
  /** Stamp `last_seen_at` (every poll). */
  touchPrinter(id: string, at: string): Promise<void>;

  getPrintSettings(locationId: string): Promise<PrintLocationSettings | null>;
  setPrintAutoPrint(
    tenantId: string,
    locationId: string,
    autoPrint: boolean,
  ): Promise<PrintLocationSettings>;

  /**
   * Queue a job. With a `dedupe_key` already used for the same printer, returns
   * the existing job instead (idempotent auto-print).
   */
  enqueuePrintJob(
    job: Omit<
      PrintJob,
      "id" | "status" | "attempts" | "error" | "created_at" | "claimed_at" | "done_at" | "retry_after"
    >,
  ): Promise<PrintJob>;
  /** Mark this printer's overdue queued/sent jobs `expired`; returns how many. */
  expirePrintJobs(printerId: string, nowIso: string): Promise<number>;
  /**
   * Atomically claim an unresolved (or refund-owed) late-payment marker for one
   * actor: sets `late_payment.claim` only if no live claim exists (a claim older
   * than `staleBeforeIso` is treated as abandoned). Returns the order, or null if
   * someone else holds it / there is nothing to claim.
   */
  claimLatePayment(
    orderId: string,
    claim: "accepting" | "refunding" | "marking_refunded" | "canceling",
    staleBeforeIso: string,
  ): Promise<Order | null>;

  /**
   * Atomic nested merge into `fulfillment.late_payment` (null removes a key).
   * Returns null when the order has no marker.
   */
  updateLatePayment(
    orderId: string,
    patch: Partial<Record<keyof LatePaymentMarker, unknown>>,
  ): Promise<Order | null>;

  /**
   * Orders at a location whose late-payment marker is still open (unresolved or
   * refund owed), newest first, capped by `limit`. A dedicated query, not a scan
   * of every order.
   */
  listOpenLatePayments(
    tenantId: string,
    locationId: string,
    limit?: number,
  ): Promise<Order[]>;

  /**
   * Shallow-merge keys into an order's `fulfillment` WITHOUT touching its status
   * (lifecycle markers: finalized_at, late_payment). Returns null if the order
   * does not exist or has no fulfillment (not an online order).
   */
  mergeOrderFulfillment(
    id: string,
    patch: Partial<OrderFulfillment>,
  ): Promise<Order | null>;

  // --------------------------------------------------------------------------
  // Payments (Phase 2)
  // --------------------------------------------------------------------------

  /** Per-tenant/location platform-fee + tip config (mock store settings). */
  getPaymentSettings(
    tenantId: string,
    locationId: string,
  ): Promise<PaymentSettings>;

  /**
   * Idempotent upsert-by-UUID of a payment tender. Re-submitting the same
   * payment id returns the stored tender unchanged so retries never
   * double-charge. Updating an existing tender (status/refund) merges fields.
   */
  upsertPayment(payment: Payment): Promise<Payment>;

  /**
   * Record an `external`-rail tender ATOMICALLY (one transaction, the order row
   * locked): refuse a voided/abandoned order, report a replay (`exists`), refuse
   * when the order's live tenders no longer match `expect` (`stale`: the caller
   * re-validates the amounts), refuse a second CAPTURED tender with the same
   * processor + ref (`duplicate_ref`), insert, and cancel a pending tender with
   * the same processor + ref (superseded). Insert-if-absent: never a whole-row
   * upsert, so a stale snapshot cannot overwrite a tender that changed meanwhile.
   */
  recordExternalTender(input: ExternalTenderWrite): Promise<ExternalTenderResult>;

  /**
   * TRUE compare-and-set: record a Checkout session id on a tender
   * (`raw.checkout_session_id`) only while the tender is still `requires_action`
   * and belongs to `tenantId`. One conditional UPDATE (Supabase:
   * `core_link_tender_session`), never a whole-row write from a stale read, so a
   * tender closed meanwhile (cash settled the order, a cancel, a supersede, a
   * webhook) is left exactly as it is: `not_open`.
   */
  linkTenderSession(
    tenantId: string,
    paymentId: string,
    sessionId: string,
  ): Promise<TenderLinkResult>;

  /** Fetch a single payment tender by id, or null. */
  getPayment(id: string): Promise<Payment | null>;

  /** Fetch a tender by its rail-native charge id (for webhook reconciliation). */
  getPaymentByChargeId(chargeId: string): Promise<Payment | null>;

  /** All tenders recorded against an order (oldest first). */
  listPaymentsForOrder(orderId: string): Promise<Payment[]>;

  // --------------------------------------------------------------------------
  // /v1 payment sessions (hosted pay links) + stored quotes
  // --------------------------------------------------------------------------

  /**
   * Insert a payment session. Throws `PaymentSessionConflictError` when the
   * (tenant, idempotency key) pair or the order's single OPEN slot is taken.
   */
  insertPaymentSession(row: PaymentSessionRow): Promise<PaymentSessionRow>;
  getPaymentSession(id: string): Promise<PaymentSessionRow | null>;
  getPaymentSessionByKey(
    tenantId: string,
    idempotencyKey: string,
  ): Promise<PaymentSessionRow | null>;
  getPaymentSessionByStripeId(
    stripeSessionId: string,
  ): Promise<PaymentSessionRow | null>;
  getOpenPaymentSessionForOrder(
    orderId: string,
  ): Promise<PaymentSessionRow | null>;
  /**
   * Merge `patch` into a session. A session that already left `open` keeps its
   * terminal status (a late `canceled` never overwrites `completed`).
   */
  updatePaymentSession(
    id: string,
    patch: Partial<
      Pick<PaymentSessionRow, "status" | "payment_id" | "stripe_session_id" | "url" | "expires_at">
    >,
  ): Promise<PaymentSessionRow | null>;

  /**
   * Store a published allergen matrix and announce `menu.allergens.published`
   * ATOMICALLY (Supabase: `core_publish_allergens`). Same version + hash is a
   * `replay`; same version, other hash a `conflict`; every target and location
   * must belong to `tenantId` (`unknown_*`, nothing written); a repeated target is
   * a `duplicate`. A new version replaces the stored matrix.
   */
  publishAllergens(
    tenantId: string,
    input: {
      version: string;
      payload_hash: string;
      location_ids: string[] | null;
      published_by: string | null;
      rows: AllergenRow[];
    },
  ): Promise<AllergenPublishResult>;
  getAllergenPublication(
    tenantId: string,
    id: string,
  ): Promise<AllergenPublicationRecord | null>;

  /** Persist a validated quote request (idempotent on id). */
  saveQuote(quote: StoredQuote): Promise<void>;
  /** A stored quote of this tenant, or null. */
  getQuote(tenantId: string, id: string): Promise<StoredQuote | null>;
  /** Delete quotes that expired before `before` (ISO). Returns how many. */
  pruneExpiredQuotes(before: string): Promise<number>;

  /**
   * Held (`draft`) orders whose `awaiting_payment` hold expired before `now`,
   * oldest first, keyset-paged. `checkoutMode` keeps this deployment's orders
   * (plus legacy orders with no marker). Parked in-store drafts (no hold) and
   * holds with another reason (`scheduled`, `manual`) are never returned.
   */
  listExpiredHolds(
    now: string,
    opts?: {
      limit?: number;
      after?: { created_at: string; id: string };
      checkoutMode?: "live" | "test" | "sim";
      /**
       * Instead: holds stamped with a mode OTHER than this one that have not been
       * alerted on yet (`foreign_alerted_at` unset), for the long-grace pass.
       */
      foreignOf?: "live" | "test" | "sim";
    },
  ): Promise<Order[]>;

  // --------------------------------------------------------------------------
  // Stripe Connect (Phase 2)
  // --------------------------------------------------------------------------

  /** Current Connect onboarding status for a tenant, or null if not started. */
  getConnectAccount(tenantId: string): Promise<ConnectAccount | null>;

  /** Find the Connect row for a Stripe account id (webhook routing). */
  getConnectAccountByAccountId(accountId: string): Promise<ConnectAccount | null>;

  /** Upsert (persist) a tenant's Connect account status. */
  upsertConnectAccount(account: ConnectAccount): Promise<ConnectAccount>;

  // --------------------------------------------------------------------------
  // Stripe Terminal (server-driven card readers). Written by the server only.
  // --------------------------------------------------------------------------

  /** The Terminal Location + tip mode for a POS location, or null. */
  getTerminalLocation(locationId: string): Promise<TerminalLocation | null>;

  /** Upsert a location's Terminal Location row (keeps `created_at`). */
  upsertTerminalLocation(row: TerminalLocation): Promise<TerminalLocation>;

  /** Registered readers at a location (any account/mode; callers filter). */
  listTerminalReaders(
    tenantId: string,
    locationId: string,
  ): Promise<TerminalReader[]>;

  /** One registered reader by Stripe id (`tmr_`), or null. */
  getTerminalReader(id: string): Promise<TerminalReader | null>;

  /** Upsert a registered reader (keeps `created_at`). */
  upsertTerminalReader(row: TerminalReader): Promise<TerminalReader>;

  /** Remove a registered reader row. */
  deleteTerminalReader(id: string): Promise<void>;

  /**
   * Card-present tenders still open (`requires_action`/`pending`) and last
   * touched before `olderThan` (ISO), oldest first, for the reconcile sweep.
   */
  listStaleTerminalTenders(olderThan: string, limit: number): Promise<Payment[]>;

  // --------------------------------------------------------------------------
  // Network kitchen printing (Star CloudPRNT / Epson SDP). Server-only: the
  // tables hold printer credentials (hashed), so no client role can read them.
  // --------------------------------------------------------------------------

  listPrinters(tenantId: string, locationId: string): Promise<Printer[]>;
  getPrinter(id: string): Promise<Printer | null>;
  /** Insert a printer (id/created_at assigned by the driver). */
  createPrinter(
    row: Omit<Printer, "id" | "created_at" | "last_seen_at">,
  ): Promise<Printer>;
  /** Delete a printer (its jobs go with it). Tenant-scoped; false if not found. */
  deletePrinter(tenantId: string, id: string): Promise<boolean>;
  /** Stamp `last_seen_at` (every poll). */
  touchPrinter(id: string, at: string): Promise<void>;

  getPrintSettings(locationId: string): Promise<PrintLocationSettings | null>;
  setPrintAutoPrint(
    tenantId: string,
    locationId: string,
    autoPrint: boolean,
  ): Promise<PrintLocationSettings>;

  /**
   * Queue a job. With a `dedupe_key` already used for the same printer, returns
   * the existing job instead (idempotent auto-print).
   */
  enqueuePrintJob(
    job: Omit<
      PrintJob,
      "id" | "status" | "attempts" | "error" | "created_at" | "claimed_at" | "done_at"
    >,
  ): Promise<PrintJob>;
  /** Mark this printer's overdue queued/sent jobs `expired`; returns how many. */
  expirePrintJobs(printerId: string, nowIso: string): Promise<number>;
  /**
   * Atomically claim the oldest claimable job for THIS printer (queued, or sent
   * but unconfirmed since before `reclaimBeforeIso`): status -> sent, attempts+1.
   */
  claimPrintJob(
    printerId: string,
    nowIso: string,
    reclaimBeforeIso: string,
  ): Promise<PrintJob | null>;
  /** Has any job (any status) ever been queued for this order on this printer? */
  hasPrintJobForOrder(printerId: string, orderId: string): Promise<boolean>;
  /** Failed jobs of a location that have not expired go back to `queued` (attempts reset). */
  retryFailedPrintJobs(tenantId: string, locationId: string, nowIso: string): Promise<number>;
  /** Retention: delete done/failed/expired jobs created before `beforeIso`. */
  pruneFinishedPrintJobs(beforeIso: string): Promise<number>;
  /** One job, scoped to a printer (a printer can never read another's job). */
  getPrintJobForPrinter(printerId: string, jobId: string): Promise<PrintJob | null>;
  /**
   * Printer's answer for a job: done or failed. Idempotent: only a sent/queued
   * job changes; an already-done/failed/expired job is returned untouched. A
   * failure with `retryAt` goes back to `queued` (not claimable before then);
   * without it the job is final (`failed`).
   */
  completePrintJob(
    printerId: string,
    jobId: string,
    outcome: { ok: true } | { ok: false; error: string; retryAt?: string | null },
    nowIso: string,
  ): Promise<PrintJob | null>;
  /** Recent jobs for a location (admin UI), newest first. */
  listPrintJobs(
    tenantId: string,
    locationId: string,
    limit: number,
  ): Promise<PrintJob[]>;

  // --------------------------------------------------------------------------
  // Customers (Phase 4 — guest checkout + magic-link account stub)
  // --------------------------------------------------------------------------

  /** Find a tenant's customer by email (per-tenant uniqueness), or null. */
  getCustomerByEmail(tenantId: string, email: string): Promise<Customer | null>;

  /** Fetch a single customer by id, or null. */
  getCustomer(id: string): Promise<Customer | null>;

  /** All of a tenant's customers (newest first) — the core `/v1/customers` feed. */
  listCustomers(
    tenantId: string,
    opts?: { after?: { created_at: string; id: string }; limit?: number },
  ): Promise<Customer[]>;

  // -- Per-tenant POS settings (core v1) ---------------------------------------

  /** Tenant POS settings (defaults when no row: inventory_owner = pos_basic). */
  getTenantSettings(tenantId: string): Promise<TenantSettings>;

  /** Upsert tenant POS settings (e.g. hand inventory to backofhouse). */
  setTenantSettings(
    tenantId: string,
    patch: Partial<Pick<TenantSettings, "inventory_owner">>,
  ): Promise<TenantSettings>;

  /**
   * Upsert a customer. Re-using an id merges mutable fields; a new id with an
   * email that already exists for the tenant returns the existing row (so guest
   * checkout is idempotent on email) and only FILLS BLANK name/phone — an
   * email match never overwrites stored contact details (anyone can type an
   * email at checkout). Per-order contact lives on the order's fulfillment.
   */
  upsertCustomer(customer: Customer): Promise<Customer>;

  /**
   * `customers.upsert` (core v1): match within the tenant by email, else by
   * normalised phone, in ONE atomic step (no read-then-whole-row-write, so two
   * concurrent upserts cannot lose each other's fields or create duplicates).
   * Never merges two customers, only fills blanks, never touches `verified`,
   * applies consent only with an `at`. See `./customer-identity`.
   */
  upsertCustomerIdentity(
    tenantId: string,
    input: CustomerIdentityWrite,
  ): Promise<{ customer: Customer; created: boolean; changed: boolean }>;

  /** Persist a (stubbed, never-emailed) magic-link token. */
  createMagicLinkToken(token: MagicLinkToken): Promise<MagicLinkToken>;

  /** Consume a magic-link token: marks it used + verifies the customer. */
  consumeMagicLinkToken(token: string): Promise<Customer | null>;

  // --------------------------------------------------------------------------
  // Deliveries (Phase 4 — DeliveryProvider quote/dispatch/track persistence)
  // --------------------------------------------------------------------------

  /** Upsert-by-id of a delivery record (idempotent dispatch). */
  upsertDelivery(delivery: DeliveryRecord): Promise<DeliveryRecord>;

  /**
   * Compare-and-set a delivery's status/fields: written only while the delivery
   * (of `tenantId`) is NOT terminal (delivered, canceled, failed). A late update
   * can never move a finished delivery: `terminal` carries the stored row.
   */
  transitionDelivery(
    id: string,
    tenantId: string,
    patch: DeliveryPatch,
  ): Promise<DeliveryTransitionResult>;

  /**
   * Compare-and-set the outbound dispatch of an `openpizza_driver` delivery:
   * applied only while the record is that provider's AND still
   * `update.expect_status` (so a manager's manual switch, or a driver push that
   * already moved it on, is never overwritten). `ok:false` carries the stored row.
   */
  updateDriverDispatch(
    id: string,
    tenantId: string,
    update: DriverDispatchUpdate,
  ): Promise<DriverDispatchResult>;

  /**
   * Compare-and-set a driver delivery over to manual (in-house) dispatch:
   * provider `in_house_manual`, status `pending_assignment`, driver fields and
   * dispatch bookkeeping cleared. Applied only while the record is still the
   * driver's AND matches `expect` exactly. `null` when it no longer matches.
   */
  switchDeliveryToManual(
    id: string,
    tenantId: string,
    expect: ManualSwitchExpect,
  ): Promise<DeliveryRecord | null>;

  /**
   * `openpizza_driver` deliveries still `quoted` (dispatch not confirmed) whose
   * retry time has come (`dispatch_next_at` null or <= `nowIso`), oldest first.
   */
  listDriverDispatchRetries(
    nowIso: string,
    limit: number,
  ): Promise<DeliveryRecord[]>;

  /** Fetch the delivery for an order, or null. */
  getDeliveryForOrder(orderId: string): Promise<DeliveryRecord | null>;

  /**
   * The deliveries for many orders in one read (the KDS board), in no
   * particular order, scoped to `tenantId`. Orders with no delivery (or
   * another tenant's) are absent.
   */
  listDeliveriesForOrders(
    tenantId: string,
    orderIds: readonly string[],
  ): Promise<DeliveryRecord[]>;

  /** Fetch a single delivery by id, or null. */
  getDelivery(id: string): Promise<DeliveryRecord | null>;

  /** List a location's deliveries (newest first) — the /admin dispatch view. */
  listDeliveries(
    tenantId: string,
    locationId: string,
  ): Promise<DeliveryRecord[]>;

  // --------------------------------------------------------------------------
  // Menu management (Phase 5) — CRUD on the tenant menu definition.
  //
  // `getMenu(...)` already folds per-location overrides into its reads, so the
  // terminal/shop reflect edits with NO call-site changes. Mutations here change
  // the tenant-level menu (categories/items/sizes/modifier groups/modifiers);
  // per-location price/availability + 86 live in the override methods below.
  // --------------------------------------------------------------------------

  /**
   * The tenant that owns a menu entity (category/item/size/modifier group/
   * modifier), or null if it doesn't exist. Lets API routes verify that a
   * client-supplied id belongs to the authorized tenant before mutating it
   * (the server driver bypasses RLS, so this check is the tenant boundary).
   */
  getMenuEntityTenant(
    entity: MenuEntityKind,
    id: string,
  ): Promise<string | null>;

  /**
   * Raw (override-free) names + ids of the tenant's whole menu, for the menu
   * importer's add-mode matching.
   */
  getMenuSnapshot(tenantId: string): Promise<MenuSnapshot>;

  /**
   * Menu import apply. ATOMIC: the whole change set (in-place updates of
   * matched rows, inserts, and deletes of rows absent from a replace file, plus
   * the recipe / allergen / override rows of deleted targets) runs in ONE
   * transaction; any failure rolls everything back. Matched rows keep their ids
   * so carts, queued orders and recipes keep working; historical orders are
   * untouched (order lines snapshot name/size/price; item ids have no FK).
   * Every id and row must belong to `tenantId`, and inserts must not collide
   * with names already present (a concurrent change): either throws.
   */
  applyMenuImport(tenantId: string, changes: ImportChanges): Promise<void>;

  listCategories(tenantId: string): Promise<MenuCategory[]>;
  upsertCategory(input: CategoryInput): Promise<MenuCategory>;
  deleteCategory(id: string): Promise<void>;

  upsertItem(input: ItemInput): Promise<MenuItem>;
  deleteItem(id: string): Promise<void>;

  upsertSize(input: SizeInput): Promise<ItemSize>;
  deleteSize(id: string): Promise<void>;

  listModifierGroups(tenantId: string): Promise<ModifierGroup[]>;
  upsertModifierGroup(input: ModifierGroupInput): Promise<ModifierGroup>;
  deleteModifierGroup(id: string): Promise<void>;

  upsertModifier(input: ModifierInput): Promise<Modifier>;
  deleteModifier(id: string): Promise<void>;

  // --------------------------------------------------------------------------
  // Per-location menu overrides (price / availability — incl. "86 an item").
  // --------------------------------------------------------------------------

  /** All overrides for a location (admin editor). */
  listOverrides(
    tenantId: string,
    locationId: string,
  ): Promise<LocationMenuOverride[]>;

  /** Upsert (by tenant+location+target) a price/availability override. */
  upsertOverride(input: OverrideInput): Promise<LocationMenuOverride>;

  /** Clear an override entirely (revert to the tenant definition). */
  clearOverride(
    tenantId: string,
    locationId: string,
    targetType: LocationMenuOverride["target_type"],
    targetId: string,
  ): Promise<void>;

  // --------------------------------------------------------------------------
  // Inventory (per location) — items, movements, depletion, low-stock.
  // --------------------------------------------------------------------------

  /** Location inventory with a derived `low` flag. */
  listInventory(
    tenantId: string,
    locationId: string,
  ): Promise<InventoryItemView[]>;

  /** Fetch a single inventory item by id (any tenant), or null. */
  getInventoryItem(id: string): Promise<InventoryItem | null>;

  upsertInventoryItem(item: InventoryItem): Promise<InventoryItem>;

  /**
   * Apply a signed movement to an inventory item (restock/adjustment/waste/
   * depletion), persist the ledger entry, and return the new level.
   */
  applyInventoryMovement(input: {
    inventoryItemId: string;
    reason: MovementReason;
    delta: number;
    orderId?: string | null;
    note?: string | null;
  }): Promise<{ item: InventoryItem; movement: InventoryMovement }>;

  /** Movement ledger for a location (newest first). */
  listInventoryMovements(
    tenantId: string,
    locationId: string,
  ): Promise<InventoryMovement[]>;

  // --------------------------------------------------------------------------
  // Reports + end-of-day (derive from orders/payments via the abstraction).
  // --------------------------------------------------------------------------

  /**
   * Compute a sales report. `locationId === null` produces a TENANT ROLLUP
   * across all the tenant's locations; a concrete id scopes to one location.
   */
  getSalesReport(
    tenantId: string,
    locationId: string | null,
    range: DateRange,
  ): Promise<SalesReport>;

  /** Existing close for a (location, business day), or null. */
  /**
   * Owner reports for inclusive BUSINESS dates `from..to` (see
   * `src/lib/owner-reports.ts` for the definitions). Supabase runs
   * `report_sales_bundle` in SQL; the mock aggregates in memory. Tenant-scoped.
   */
  getOwnerReportBundle(
    tenantId: string,
    locationId: string | null,
    from: string,
    to: string,
    topN?: number,
  ): Promise<OwnerReportBundle>;

  getBusinessDayClose(
    tenantId: string,
    locationId: string,
    businessDate: string,
  ): Promise<BusinessDayClose | null>;

  /**
   * Idempotently close a business day for a location (the Z-report). Re-closing
   * the same day returns the already-frozen snapshot. `opts.drawer` (computed
   * by the caller with lib/eod-drawer, incl. a count taken at close) replaces
   * the driver's own shift-based drawer summary.
   */
  closeBusinessDay(
    tenantId: string,
    locationId: string,
    businessDate: string,
    opts?: { drawer?: BusinessDayClose["drawer"] },
  ): Promise<BusinessDayClose>;

  // --------------------------------------------------------------------------
  // Staff & cash-drawer sessions (open/close drawer + reconciliation; the
  // time clock belongs to workforce).
  // --------------------------------------------------------------------------

  listStaff(tenantId: string): Promise<Staff[]>;
  /** Emails of the given auth users (one query), keyed by user id. Unknown ids are absent. */
  getUserEmails(userIds: string[]): Promise<Map<string, string>>;
  upsertStaff(staff: Staff): Promise<Staff>;
  /**
   * Set ONLY a staff member's module roles (targeted update scoped by tenant and
   * id; no other column is written). null when no such staff in that tenant.
   */
  setStaffModuleRoles(
    tenantId: string,
    staffId: string,
    roles: StaffModuleRole[],
  ): Promise<Staff | null>;

  /**
   * Resolve a single active staff member for a tenant (incl. `pin_hash`) for
   * server-side PIN quick-switch verification. Used ONLY by the trusted server
   * PIN route — the hash never leaves the server. Returns null if unknown.
   */
  getStaffById(tenantId: string, staffId: string): Promise<Staff | null>;

  // -- PIN lockout (per staff member, persisted) -----------------------------
  /**
   * ATOMICALLY start a PIN attempt BEFORE verifying it (row lock): refuses
   * while locked; otherwise counts the attempt. Once 5 attempts are spent
   * without a success, the next one sets a 15-minute lock and is refused — so
   * concurrent guesses can never exceed the budget.
   */
  beginPinAttempt(tenantId: string, staffId: string): Promise<PinAttempt>;
  /**
   * A verified PIN: reset the attempt count — only if no lock was set in the
   * meantime (a concurrent burst that tripped the lock keeps it).
   */
  clearPinAttempts(tenantId: string, staffId: string): Promise<void>;
  /**
   * Set (a scrypt hash) or clear (null) a staff member's PIN: one targeted
   * update of `pin_hash` (+ the lockout state, so a reset PIN is usable at once),
   * never a whole-row write. False when the staff member is not in the tenant.
   */
  setStaffPinHash(
    tenantId: string,
    staffId: string,
    pinHash: string | null,
  ): Promise<boolean>;
  /**
   * Replace a PIN but keep the OLD one valid until `graceUntil` (or until the
   * new one is first used, see clearPreviousPin). If an earlier replacement's
   * old PIN is still in grace it is kept (with its own deadline), so a retry
   * after a lost response still accepts the PIN the person actually knows.
   * Resets the lockout. False when the staff member is not in the tenant.
   */
  rotateStaffPin(
    tenantId: string,
    staffId: string,
    pinHash: string,
    graceUntil: string,
  ): Promise<boolean>;
  /** Drop a replaced PIN's grace (the new PIN was used). */
  clearPreviousPin(tenantId: string, staffId: string): Promise<void>;
  /** Does the tenant have any ACTIVE staff member with a PIN set? */
  tenantHasStaffPins(tenantId: string): Promise<boolean>;
  /**
   * Every staff member's PIN hash + locations (server-only: the PIN uniqueness
   * check when issuing a PIN). Never returned to a client.
   */
  listStaffPinRecords(tenantId: string): Promise<StaffPinRecord[]>;
  /**
   * Targeted update of the editable profile fields that are PRESENT in `patch`
   * (scoped by tenant AND id; pin_hash / user_id never move). null when no such
   * staff in that tenant.
   */
  updateStaffProfile(
    tenantId: string,
    staffId: string,
    patch: StaffProfilePatch,
  ): Promise<Staff | null>;
  /** Newest PIN sign-in (staff session opened, any kind) per staff member. */
  lastStaffSignIns(tenantId: string): Promise<Map<string, string>>;

  // -- PIN attempt budgets per device / per location (persisted) --------------
  /**
   * ATOMICALLY count a PIN attempt against a (scope, key) budget BEFORE the PIN
   * is checked: refused while locked; once `max` unproven attempts are spent
   * inside `windowMinutes`, the next sets a `lockMinutes` lock and is refused.
   */
  beginPinLimitAttempt(
    scope: "device" | "location",
    key: string,
    limits: { max: number; windowMinutes: number; lockMinutes: number },
  ): Promise<PinAttempt>;
  /** A verified PIN un-counts its own attempt (never clears a lock). */
  releasePinLimitAttempt(scope: "device" | "location", key: string): Promise<void>;

  // -- Terminal staff sessions (server-side revocation of PIN switch-ins) ----
  createStaffSession(session: StaffSession): Promise<StaffSession>;
  getStaffSession(id: string): Promise<StaffSession | null>;
  revokeStaffSession(id: string): Promise<void>;
  /** Revoke every live staff session opened by this device user. */
  revokeStaffSessionsForUser(userId: string): Promise<void>;
  /** Revoke every live session (any device) of one staff member (PIN reset, role change). */
  revokeStaffSessionsForStaff(tenantId: string, staffId: string): Promise<void>;

  /** Fetch a single shift by id (any tenant), or null. */
  getShift(id: string): Promise<Shift | null>;

  /** List shifts for a location (newest first). */
  listShifts(tenantId: string, locationId: string): Promise<Shift[]>;

  /** The open shift for a staff member at a location, or null. */
  getOpenShift(
    tenantId: string,
    locationId: string,
    staffId: string,
  ): Promise<Shift | null>;

  /** Open a drawer: start a cash session with an opening float. */
  openShift(input: {
    tenantId: string;
    locationId: string;
    staffId: string;
    openingFloatCents: number;
  }): Promise<Shift>;

  /** Record a cash event (sale/payout/paid_in/drop) against an open shift. */
  addShiftCashEvent(event: ShiftCashEvent): Promise<ShiftCashEvent>;

  /** Cash events for a shift (oldest first). */
  listShiftCashEvents(shiftId: string): Promise<ShiftCashEvent[]>;

  /** Reconciliation summary (expected vs counted) for a shift. */
  getDrawerReconciliation(shiftId: string): Promise<DrawerReconciliation>;

  /**
   * Close the drawer + reconcile: closes the session, records the counted drawer, and
   * computes over/short. Returns the closed shift.
   */
  closeShift(input: {
    shiftId: string;
    countedCents: number;
    note?: string | null;
  }): Promise<Shift | null>;
}
