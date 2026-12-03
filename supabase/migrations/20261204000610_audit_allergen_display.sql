-- ============================================================================
-- Migration: audit_allergen_display  (W6)
--
-- New audit_action value 'allergen_display_change': who turned a location's
-- storefront allergen display on (accepting the disclaimer) or off.
--
-- A new enum value cannot be used in the transaction that adds it, so this is
-- its own migration. Additive and live-safe (ADD VALUE IF NOT EXISTS; nothing in
-- this transaction uses it). Audit writes are fail-open, so the code works
-- before this is applied (the entry is dropped); the acceptance itself is always
-- stored on location_allergen_display.
-- ============================================================================

begin;
set local lock_timeout = '3s';

alter type public.audit_action add value if not exists 'allergen_display_change';

commit;

notify pgrst, 'reload schema';
