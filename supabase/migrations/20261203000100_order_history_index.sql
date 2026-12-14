-- ============================================================================
-- Migration: order_history_index (audit 2026-11-18 pos P1-6, P2-4)
--
-- One composite index for the till's order history (`listOrderHistory`): the
-- "Orders" search across channels (pos P1-6) and the "Open orders" list, which
-- now asks SQL for in-store orders only instead of re-reading the newest 300
-- orders of every channel (pos P2-4). Both read
--   where tenant_id = $1 and location_id = $2 [and channel in (...)]
--     and created_at >= $from [and created_at < $to]
--   order by created_at desc, id desc  (keyset on (created_at, id))
-- The search filters (order number, contact name / phone) run over that small,
-- date-bounded range, so they need no index of their own.
--
-- Idempotent (`if not exists`). Plain, not CONCURRENTLY: it runs inside one DO
-- block, so the transaction-local lock_timeout applies whether the runner wraps
-- the file in a transaction or (apply.sh, psql -f) runs it in autocommit. The
-- build takes a SHARE lock on orders (writes wait while it builds); with the
-- timeout it gives up rather than queue behind a long write (just re-run it).
--
-- Backward compatible: an index only. The code works without it (the queries
-- fall back to orders_created_at_idx), so it can be applied before or after the
-- merge.
-- ============================================================================

do $$
begin
  set local lock_timeout = '5s';
  create index if not exists orders_history_channel_idx
    on public.orders (tenant_id, location_id, channel, created_at desc, id desc);
end
$$;

notify pgrst, 'reload schema';
