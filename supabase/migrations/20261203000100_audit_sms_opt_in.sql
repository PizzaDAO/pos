-- ============================================================================
-- Migration: audit_sms_opt_in  (till SMS opt-in, POS #57)
--
-- One new audit action the application writes: sms_opt_in, a customer opted in
-- to marketing texts in person at the till (staff id, phone last 4, disclosure
-- version in `detail`). Audit writes are fail-open, so until this value exists
-- the entries are dropped silently (the opt-in itself still works): DEPLOY ORDER
-- migration first, then code.
--
-- Additive and live-safe: an enum value only (ADD VALUE IF NOT EXISTS; nothing
-- in this file uses it). lock_timeout bounds the catalog lock.
-- ============================================================================

set local lock_timeout = '5s';

alter type public.audit_action add value if not exists 'sms_opt_in';

notify pgrst, 'reload schema';
