-- ============================================================================
-- Migration: rate_limits (audit 2026-11-18 pos P1-9)
--
-- Shared fixed-window rate-limit counters. The app's limiter was per serverless
-- instance (in memory), so signup, magic-link, PIN, order intake and tracking
-- limits scaled with Vercel concurrency. src/lib/security/shared-rate-limit.ts
-- now counts these buckets here, through rate_limit_hit(), and falls back to the
-- in-memory window only when this RPC is unreachable (so the code is safe to
-- deploy before or after this migration).
--
--   * public.rate_limits: one row per (hashed) identity key. Keys are SHA-256
--     hex digests computed in the app; no raw IP or email is stored.
--   * public.rate_limit_hit(p_key, p_window_ms): ONE atomic upsert. A new key,
--     or one whose window has elapsed, starts a fresh window at count 1;
--     otherwise the count is incremented under the row lock, so concurrent hits
--     from many instances never lose an increment. Returns
--     {"count": n, "reset_at": ts}. About 1 call in 100 also prunes expired rows.
--   * public.rate_limits_prune(): deletes rows whose window ended over 10
--     minutes ago (bounded batch). Callable by hand or from a cron.
--
-- service_role only: RLS is on and forced with no policies, the table and both functions
-- are revoked from public/anon/authenticated, and execute is granted to
-- service_role. Both functions are SECURITY DEFINER with a pinned search_path.
--
-- Idempotent (if not exists / create or replace / re-grant). Creates a new table
-- only, so it waits on no existing locks; lock_timeout is set anyway.
-- ============================================================================

set local lock_timeout = '5s';

create table if not exists public.rate_limits (
  key text primary key,
  count integer not null default 0,
  reset_at timestamptz not null
);

create index if not exists rate_limits_reset_at_idx
  on public.rate_limits (reset_at);

alter table public.rate_limits enable row level security;
-- Forced like every server-only table (rls_isolation.sql requires it). The
-- SECURITY DEFINER functions run as postgres (BYPASSRLS), so this changes
-- nothing for them.
alter table public.rate_limits force row level security;

revoke all on table public.rate_limits from public;
revoke all on table public.rate_limits from anon, authenticated;
grant select, insert, update, delete on table public.rate_limits to service_role;

create or replace function public.rate_limits_prune()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer;
begin
  delete from public.rate_limits
   where key in (
     select r.key from public.rate_limits r
      where r.reset_at < now() - interval '10 minutes'
      limit 5000
   );
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

create or replace function public.rate_limit_hit(p_key text, p_window_ms integer)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_now timestamptz := now();
  v_count integer;
  v_reset timestamptz;
begin
  if p_key is null or length(p_key) = 0 or length(p_key) > 200
     or p_window_ms is null or p_window_ms < 1000 or p_window_ms > 86400000 then
    raise exception 'rate_limit_hit: invalid arguments' using errcode = '22023';
  end if;

  insert into public.rate_limits as r (key, count, reset_at)
  values (p_key, 1, v_now + p_window_ms * interval '1 millisecond')
  on conflict (key) do update
     set count = case when r.reset_at <= v_now then 1 else r.count + 1 end,
         reset_at = case when r.reset_at <= v_now then excluded.reset_at else r.reset_at end
  returning r.count, r.reset_at into v_count, v_reset;

  if random() < 0.01 then
    perform public.rate_limits_prune();
  end if;

  return jsonb_build_object('count', v_count, 'reset_at', v_reset);
end;
$$;

revoke all on function public.rate_limit_hit(text, integer) from public;
revoke all on function public.rate_limit_hit(text, integer) from anon, authenticated;
grant execute on function public.rate_limit_hit(text, integer) to service_role;

revoke all on function public.rate_limits_prune() from public;
revoke all on function public.rate_limits_prune() from anon, authenticated;
grant execute on function public.rate_limits_prune() to service_role;
