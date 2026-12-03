-- ============================================================================
-- Migration: orders_realtime (audit 2026-11-18 pos P1-3)
--
-- The KDS listens to Supabase Realtime `postgres_changes` on public.orders,
-- filtered by location_id. Until now the two steps that make Realtime stream
-- those changes lived only as hand-run SQL in supabase/README.md:
--   1. REPLICA IDENTITY FULL, so UPDATE/DELETE events carry the old row the
--      location_id filter matches on;
--   2. public.orders in the `supabase_realtime` publication.
-- A fresh environment (or one where the README step was skipped) got a KDS that
-- only refreshed on a tap. This file does both, idempotently: re-running it, or
-- running it where the README step was already done, changes nothing.
--
-- No RLS change: Realtime applies the existing orders SELECT policies (staff of
-- the tenant). Customer tracking does not use Realtime any more (P1-2); it polls
-- the token-scoped /api/shop/track.
--
-- One DO block, so it is atomic and the transaction-local lock_timeout applies
-- whether the runner wraps the file in a transaction or (apply.sh, psql -f)
-- runs it in autocommit. ALTER TABLE ... REPLICA IDENTITY takes a brief ACCESS
-- EXCLUSIVE lock on orders: with the timeout it gives up instead of queueing
-- behind a long write (just re-run it). It is skipped when already FULL.
--
-- Backward compatible: the code works without it (the KDS falls back to its
-- poll), so it can be applied before or after the merge.
-- ============================================================================

do $$
begin
  set local lock_timeout = '5s';

  if (select relreplident from pg_class where oid = 'public.orders'::regclass) <> 'f' then
    alter table public.orders replica identity full;
  end if;

  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;

  if not exists (
    select 1 from pg_publication_tables
     where pubname = 'supabase_realtime'
       and schemaname = 'public'
       and tablename = 'orders'
  ) then
    alter publication supabase_realtime add table public.orders;
  end if;
end
$$;
