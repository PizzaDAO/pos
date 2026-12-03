-- ============================================================================
-- Checks for 20261204000000_rate_limits (run by scripts/pglite-migrate.mjs after
-- the migrations + seed): rate_limit_hit counts atomically per key, resets an
-- elapsed window, prunes, rejects bad input, and is service_role only.
-- Raises on the first failed expectation; rolled back at the end.
-- ============================================================================
begin;

do $$
declare
  r jsonb;
  first_reset timestamptz;
  n integer;
begin
  r := public.rate_limit_hit('k-a', 60000);
  if (r ->> 'count')::int <> 1 then raise exception 'first hit: %', r; end if;
  first_reset := (r ->> 'reset_at')::timestamptz;
  r := public.rate_limit_hit('k-a', 60000);
  r := public.rate_limit_hit('k-a', 60000);
  if (r ->> 'count')::int <> 3 then raise exception 'third hit: %', r; end if;
  if (r ->> 'reset_at')::timestamptz <> first_reset then
    raise exception 'window moved within the window: %', r;
  end if;

  -- another key is independent
  r := public.rate_limit_hit('k-b', 60000);
  if (r ->> 'count')::int <> 1 then raise exception 'other key: %', r; end if;

  -- an elapsed window starts again at 1
  update public.rate_limits set reset_at = now() - interval '1 second' where key = 'k-a';
  r := public.rate_limit_hit('k-a', 60000);
  if (r ->> 'count')::int <> 1 then raise exception 'reset window: %', r; end if;

  -- prune drops rows whose window ended over 10 minutes ago, keeps the rest
  update public.rate_limits set reset_at = now() - interval '11 minutes' where key = 'k-b';
  n := public.rate_limits_prune();
  if n <> 1 or exists (select 1 from public.rate_limits where key = 'k-b')
     or not exists (select 1 from public.rate_limits where key = 'k-a') then
    raise exception 'prune: deleted %', n;
  end if;

  -- invalid arguments are refused
  begin
    perform public.rate_limit_hit('k-c', 10);
    raise exception 'tiny window accepted';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.rate_limit_hit(repeat('x', 201), 60000);
    raise exception 'long key accepted';
  exception when sqlstate '22023' then null;
  end;

  -- service_role only
  if has_function_privilege('anon', 'public.rate_limit_hit(text, integer)', 'execute')
     or has_function_privilege('authenticated', 'public.rate_limit_hit(text, integer)', 'execute')
     or has_function_privilege('authenticated', 'public.rate_limits_prune()', 'execute') then
    raise exception 'rate_limit functions executable by anon/authenticated';
  end if;
  if not has_function_privilege('service_role', 'public.rate_limit_hit(text, integer)', 'execute') then
    raise exception 'service_role cannot execute rate_limit_hit';
  end if;
  if has_table_privilege('anon', 'public.rate_limits', 'select')
     or has_table_privilege('authenticated', 'public.rate_limits', 'insert') then
    raise exception 'rate_limits readable/writable by anon/authenticated';
  end if;
end;
$$;

rollback;
