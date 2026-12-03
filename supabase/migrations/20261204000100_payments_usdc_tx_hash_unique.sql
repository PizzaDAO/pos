-- ============================================================================
-- Migration: payments_usdc_tx_hash_unique (audit 2026-11-18 pos P2-11, L5)
--
-- One onchain USDC transfer pays ONE tender. Without this, a single confirmed
-- tx hash could be reported against any number of orders and settle each of
-- them. The app maps a violation to UsdcTxHashReusedError (HTTP 409); the mock
-- driver enforces the same rule.
--
-- Scope: REAL onchain USDC tenders only (simulated tenders carry random fake
-- hashes and are left alone). Case-insensitive: 0xAB.. and 0xab.. are the same
-- transaction.
--
-- Backward compatible: an index only. No real USDC tender has ever stored a
-- hash (the real path could not capture before this change), so it builds on
-- existing data. Apply before the merge (the code relies on it to refuse a
-- reused hash under concurrency).
-- ============================================================================

set local lock_timeout = '5s';

create unique index if not exists payments_usdc_tx_hash_uq
  on public.payments (lower(crypto_tx_hash))
  where rail = 'crypto_onchain_usdc'
    and simulated = false
    and crypto_tx_hash is not null;

notify pgrst, 'reload schema';
