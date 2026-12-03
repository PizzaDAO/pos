-- ============================================================================
-- RLS isolation test — tenant A cannot read tenant B's rows.
--
-- Demonstrates the core security guarantee: a user with a membership in tenant A
-- sees ONLY tenant A's tenants/locations/memberships, never tenant B's; and a
-- platform admin sees everything.
--
-- HOW TO RUN (once a live Supabase DB exists — see supabase/README.md):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_isolation.sql
--
-- Assertions are FIXTURE-SCOPED (the two fixture tenants aaaaaaaa-… and
-- bbbbbbbb-…), so this file is valid against a live, non-empty database as well
-- as a fresh one; it runs in a transaction and rolls back. (The harness script
-- run-rls-isolation.sh also applies migrations, so that script needs a fresh DB.)
--
-- This script simulates the authenticated user by setting `request.jwt.claims`
-- (which Supabase's `auth.uid()` reads) and switching to the `authenticated`
-- role so RLS is enforced. It rolls everything back at the end — it does not
-- mutate persistent state.
-- ============================================================================

begin;

-- Make the helper assertions readable.
set client_min_messages = warning;

-- ---- Fixtures ---------------------------------------------------------------
-- Two tenants, two users (one member each), plus a platform admin.
-- We insert as the table owner with RLS forced off for setup via a temporary
-- superuser-style path: here we disable the policies by inserting before any
-- auth context is set AND temporarily bypassing with session_replication_role.
set session_replication_role = replica; -- bypass triggers; RLS still applies to non-owners

-- Insert fixtures directly (this script is intended to be run as a privileged
-- migration/test role that owns the tables; FORCE RLS means we still scope reads
-- below by switching roles).
insert into public.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'alice@tenant-a.example'),
  ('22222222-2222-2222-2222-222222222222', 'bob@tenant-b.example'),
  ('33333333-3333-3333-3333-333333333333', 'admin@platform.example');

insert into public.tenants (id, name, slug) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Tenant A', 'tenant-a'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Tenant B', 'tenant-b');

insert into public.locations (id, tenant_id, name, slug) values
  ('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'A Downtown', 'a-downtown'),
  ('b1b1b1b1-b1b1-b1b1-b1b1-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'B Downtown', 'b-downtown');

insert into public.memberships (user_id, tenant_id, role) values
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'owner'),
  ('22222222-2222-2222-2222-222222222222', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'owner');

insert into public.platform_admins (user_id) values
  ('33333333-3333-3333-3333-333333333333');

-- ---- Domain fixtures (menu, orders, payments) for both tenants -------------
-- A menu category + item per tenant (public-readable), an order per tenant
-- (tenant-scoped), and a payment per order (tenant-scoped). These let us assert
-- isolation on the operational tables, not just the tenancy core.
insert into public.menu_categories (id, tenant_id, name, sort_order) values
  ('caca0001-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'A Pizzas', 1),
  ('cbcb0001-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'B Pizzas', 1);

insert into public.menu_items (id, tenant_id, category_id, name) values
  ('11aa0001-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'caca0001-0000-0000-0000-000000000001', 'A Margherita'),
  ('11bb0001-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
   'cbcb0001-0000-0000-0000-000000000001', 'B Margherita');

insert into public.orders
  (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number)
values
  ('0ada0001-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'paid', 'in_store', 'USD', 0,
   '{"total_cents":1099}'::jsonb, 'A-0001'),
  ('0bdb0001-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
   'b1b1b1b1-b1b1-b1b1-b1b1-b1b1b1b1b1b1', 'paid', 'in_store', 'USD', 0,
   '{"total_cents":1299}'::jsonb, 'A-0001');

insert into public.payments
  (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
values
  ('0aea0001-0000-0000-0000-000000000001', '0ada0001-0000-0000-0000-000000000001',
   'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
   'cash', 'captured', 1099, 'USD'),
  ('0beb0001-0000-0000-0000-000000000001', '0bdb0001-0000-0000-0000-000000000001',
   'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1b1b1b1-b1b1-b1b1-b1b1-b1b1b1b1b1b1',
   'cash', 'captured', 1299, 'USD');

-- A customer + a staff row per tenant, so the anon-cannot-read assertions below
-- exercise tables that actually hold rows (a 0-row read must be a DENIAL, not an
-- empty table).
insert into public.customers (id, tenant_id, email, name, verified) values
  ('c0a00001-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'cust-a@example.com', 'Cust A', true),
  ('c0b00001-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
   'cust-b@example.com', 'Cust B', true);

insert into public.staff (id, tenant_id, name, role, active) values
  ('57a00001-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'Staff A', 'cashier', true),
  ('57b00001-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
   'Staff B', 'cashier', true);

-- A connect_accounts row per tenant (server/service path writes these).
insert into public.connect_accounts (tenant_id, account_id, status, simulated) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'acct_fixture_a', 'connected', false),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'acct_fixture_b', 'connected', false);

-- A store_settings row per location so anon's public-surface read returns rows.
insert into public.store_settings (tenant_id, location_id, currency, tax_rate_bps) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'USD', 825),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1b1b1b1-b1b1-b1b1-b1b1-b1b1b1b1b1b1', 'USD', 825);

set session_replication_role = origin;

-- ---- Helper to impersonate a user --------------------------------------------
-- Supabase derives auth.uid() from request.jwt.claims->>'sub'.
create or replace function pg_temp.act_as(uid text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', uid)::text, true);
  execute 'set local role authenticated';
end;
$$;

-- ============================================================================
-- ASSERTIONS
-- ============================================================================

-- 1) Alice (tenant A member) sees exactly 1 tenant: tenant A.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare n int;
begin
  select count(*) into n from public.tenants;
  assert n = 1, format('Alice should see 1 tenant, saw %s', n);
  perform 1 from public.tenants where slug = 'tenant-b';
  assert not found, 'Alice must NOT see tenant B';
  select count(*) into n from public.locations;
  assert n = 1, format('Alice should see 1 location, saw %s', n);
end $$;
reset role;

-- 2) Bob (tenant B member) sees exactly 1 tenant: tenant B; never tenant A.
select pg_temp.act_as('22222222-2222-2222-2222-222222222222');
do $$
declare n int;
begin
  select count(*) into n from public.tenants;
  assert n = 1, format('Bob should see 1 tenant, saw %s', n);
  perform 1 from public.tenants where slug = 'tenant-a';
  assert not found, 'Bob must NOT see tenant A';
end $$;
reset role;

-- 3) Cross-tenant WRITE is blocked: Alice cannot insert a location into tenant B.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare blocked boolean := false;
begin
  begin
    insert into public.locations (tenant_id, name, slug)
    values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Hacked', 'hacked');
  exception when others then
    blocked := true;
  end;
  assert blocked, 'Alice must NOT be able to write into tenant B';
end $$;
reset role;

-- 4) The blocked cross-tenant write (assertion 3) left NO row behind. Check as
--    the table owner (RLS reset) so we see the true persisted state.
do $$
declare n int;
begin
  select count(*) into n from public.locations where slug = 'hacked';
  assert n = 0, format('Blocked cross-tenant insert must leave no row, found %s', n);
end $$;

-- 5) memberships are tenant-scoped: Alice sees only tenant A's membership rows,
--    never Bob's (no cross-tenant staff visibility).
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare n int;
begin
  select count(*) into n from public.memberships;
  assert n = 1, format('Alice should see 1 membership (her own tenant), saw %s', n);
  perform 1 from public.memberships
    where tenant_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  assert not found, 'Alice must NOT see tenant B memberships';
end $$;
reset role;

-- 6) Alice cannot read Bob's user row (no shared tenant); she can read her own.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare n int;
begin
  perform 1 from public.users where email = 'bob@tenant-b.example';
  assert not found, 'Alice must NOT see Bob''s user row';
  select count(*) into n from public.users where id = '11111111-1111-1111-1111-111111111111';
  assert n = 1, 'Alice must be able to read her own user row';
end $$;
reset role;

-- 7) Platform admin sees BOTH tenants.
select pg_temp.act_as('33333333-3333-3333-3333-333333333333');
do $$
declare n int;
begin
  -- Scoped to the two fixture tenants so this holds on a non-empty database.
  select count(*) into n from public.tenants
    where id in ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  assert n = 2, format('Platform admin should see 2 tenants, saw %s', n);
end $$;
reset role;

-- ============================================================================
-- DOMAIN-TABLE ISOLATION — orders, payments, and (public) menu.
-- ============================================================================

-- 8) ORDERS are tenant-scoped: Alice sees only tenant A's order, never B's.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare n int;
begin
  select count(*) into n from public.orders;
  assert n = 1, format('Alice should see 1 order (tenant A), saw %s', n);
  perform 1 from public.orders where tenant_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  assert not found, 'Alice must NOT see tenant B orders';
end $$;
reset role;

-- 9) PAYMENTS are tenant-scoped: Bob sees only tenant B's payment, never A's.
select pg_temp.act_as('22222222-2222-2222-2222-222222222222');
do $$
declare n int;
begin
  select count(*) into n from public.payments;
  assert n = 1, format('Bob should see 1 payment (tenant B), saw %s', n);
  perform 1 from public.payments where tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  assert not found, 'Bob must NOT see tenant A payments';
end $$;
reset role;

-- 10) Cross-tenant ORDER WRITE is blocked: Alice cannot insert an order into B.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare blocked boolean := false;
begin
  begin
    insert into public.orders
      (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number)
    values
      ('0ada9999-0000-0000-0000-000000000099', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
       'b1b1b1b1-b1b1-b1b1-b1b1-b1b1b1b1b1b1', 'paid', 'in_store', 'USD', 0,
       '{"total_cents":1}'::jsonb, 'HACK');
  exception when others then
    blocked := true;
  end;
  assert blocked, 'Alice must NOT be able to write an order into tenant B';
end $$;
reset role;

-- 11) The blocked cross-tenant order write left NO row (checked as table owner).
do $$
declare n int;
begin
  select count(*) into n from public.orders where order_number = 'HACK';
  assert n = 0, format('Blocked cross-tenant order insert must leave no row, found %s', n);
end $$;

-- Clear any impersonation so the anon blocks below run as a TRUE anonymous
-- visitor (auth.uid() = null), not a leftover authenticated subject.
--
-- Reset to an EMPTY JSON OBJECT, not an empty string: a SELECT as anon still
-- triggers the *_write policies' USING (FOR ALL policies apply to SELECT too),
-- which call is_platform_admin() -> auth.uid() -> (claims)::json. The auth shim
-- casts the GUC to json before extracting 'sub', and ''::json is INVALID json
-- (would error), whereas '{}'::json ->> 'sub' is NULL → auth.uid() = NULL.
select set_config('request.jwt.claims', '{}', true);

-- NOTE: every count over a whole table above/below is scoped to the two fixture
-- tenants (or to RLS-restricted fixture users), so the file is valid against a
-- non-empty database, not just a fresh one.
-- 12) MENU is intentionally PUBLIC-READABLE (storefront). The `anon` role sees
--     BOTH tenants' menu items (public reads), but writes stay tenant-scoped.
--     This is the storefront-public surface anon retains SELECT on after the
--     least-privilege migration (20260605000200).
set local role anon;
do $$
declare n int;
begin
  select count(*) into n from public.menu_items
    where tenant_id in ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  assert n = 2, format('anon (storefront) should read both menus (2 items), saw %s', n);
  select count(*) into n from public.menu_categories
    where tenant_id in ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  assert n = 2, format('anon should read both menu categories, saw %s', n);
  -- store_settings is part of the public surface (currency/tax/hours).
  select count(*) into n from public.store_settings
    where tenant_id in ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  assert n = 2, format('anon should read both stores'' settings, saw %s', n);
  -- A storefront resolves a LOCATION by slug; anon can read the location row
  -- (active tenant) so the slug lookup works.
  select count(*) into n from public.locations where slug = 'a-downtown';
  assert n = 1, format('anon should resolve a public location by slug, saw %s', n);
end $$;
reset role;

-- 13) anon CANNOT read the tenant REGISTRY or any operational/PII table. After
--     the least-privilege migration, anon has NO table grant on these (the
--     blanket grant was revoked) AND no anon SELECT policy, so each read must be
--     DENIED — a hard permission error (insufficient_privilege) or, if a grant
--     somehow lingered, 0 rows. Either way: NEVER any data. This is the core
--     regression guard for finding #1 (over-broad anon grants) and finding #2
--     (tenant/location registry enumeration via tenants_public_select).
set local role anon;
do $$
declare n int; tbl text;
begin
  foreach tbl in array array[
    'tenants', 'orders', 'payments', 'customers', 'staff', 'memberships'
  ]
  loop
    begin
      execute format('select count(*) from public.%I', tbl) into n;
      -- If the grant/policy ever leaks, at least prove no ROW is visible.
      assert n = 0,
        format('anon must NOT read any %s rows, saw %s', tbl, n);
    exception when insufficient_privilege then
      -- permission denied at the grant layer is the strongest "no access".
      null;
    end;
  end loop;
end $$;
reset role;

-- 14) anon CANNOT write the public menu (read-only storefront surface).
set local role anon;
do $$
declare blocked boolean := false;
begin
  begin
    insert into public.menu_items (id, tenant_id, category_id, name)
    values ('11cc9999-0000-0000-0000-000000000099',
            'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
            'caca0001-0000-0000-0000-000000000001', 'anon hack');
  exception when others then
    blocked := true;
  end;
  assert blocked, 'anon must NOT be able to write menu items';
end $$;
reset role;

-- 15) Every public table with RLS enabled must also have it FORCED (incl.
--     users + platform_admins, forced by 20260607000000).
do $$
declare unforced text;
begin
  select string_agg(c.relname, ', ') into unforced
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r'
    and c.relrowsecurity and not c.relforcerowsecurity;
  assert unforced is null,
    format('RLS enabled but not FORCED on: %s', unforced);
end $$;

-- 16) connect_accounts is READ-ONLY to tenant staff: an owner can read their own
--     tenant's row (not Bob's) but CANNOT insert, update or delete it (money-
--     routing config is written only by the service-role server path), and
--     account_id is unique.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare n int; blocked boolean;
begin
  select count(*) into n from public.connect_accounts
    where tenant_id in ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
  assert n = 1, format('owner should read only own connect account, saw %s', n);

  blocked := false;
  begin
    insert into public.connect_accounts (tenant_id, account_id)
    values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'acct_owner_insert');
  exception when others then blocked := true; end;
  assert blocked, 'owner must NOT be able to insert connect_accounts';

  blocked := false;
  begin
    update public.connect_accounts set account_id = 'acct_owner_hijack'
      where tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  exception when others then blocked := true; end;
  assert blocked, 'owner must NOT be able to update connect_accounts';

  blocked := false;
  begin
    delete from public.connect_accounts
      where tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  exception when others then blocked := true; end;
  assert blocked, 'owner must NOT be able to delete connect_accounts';
end $$;
reset role;

do $$
declare dup boolean := false; id text;
begin
  select account_id into id from public.connect_accounts
    where tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  assert id = 'acct_fixture_a', format('owner update must have left account_id untouched, saw %s', id);
  begin
    update public.connect_accounts set account_id = 'acct_fixture_b'
      where tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  exception when unique_violation then dup := true; end;
  assert dup, 'connect_accounts.account_id must be unique';
end $$;

-- 17) A signed-in CUSTOMER cannot insert an order (even their own, in a tenant
--     where they are a customer): online orders are written server-side after
--     repricing (by the service role).
select pg_temp.act_as('c0a00001-0000-0000-0000-000000000001');
do $$
declare blocked boolean := false;
begin
  begin
    insert into public.orders
      (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number, customer_id)
    values
      ('0ada7777-0000-0000-0000-000000000077', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'placed', 'online_pickup', 'USD', 0,
       '{"total_cents":1}'::jsonb, 'CUSTHACK', 'c0a00001-0000-0000-0000-000000000001');
  exception when others then
    blocked := true;
  end;
  assert blocked, 'a signed-in customer must NOT be able to insert an order';
end $$;
reset role;

do $$
declare n int;
begin
  select count(*) into n from public.orders where order_number = 'CUSTHACK';
  assert n = 0, format('Blocked customer order insert must leave no row, found %s', n);
end $$;

-- A tenant member cannot insert one either (20261112000000, audit H1): every
-- order write goes through the service-role driver.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare blocked boolean := false;
begin
  begin
    insert into public.orders
      (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number)
    values
      ('0ada7777-0000-0000-0000-000000000078', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
       'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'placed', 'in_store', 'USD', 0,
       '{"total_cents":1}'::jsonb, 'MEMBERHACK');
  exception when insufficient_privilege then
    blocked := true;
  end;
  assert blocked, 'a tenant member must NOT be able to insert an order directly';
end $$;
reset role;

-- 18) Atomic refund RPCs (20261030000100): increment + id append + cap in one
--     UPDATE. Fixture payment 0aea0001 is captured, 1099 cents.
do $$
declare out jsonb; pay public.payments;
begin
  out := public.reserve_payment_refund('0aea0001-0000-0000-0000-000000000001', 500, 'r1');
  assert out->>'outcome' = 'ok', 'first refund must reserve';
  out := public.reserve_payment_refund('0aea0001-0000-0000-0000-000000000001', 500, 'r1');
  assert out->>'outcome' = 'duplicate', 'a replayed refund id must be a duplicate, not applied twice';
  out := public.reserve_payment_refund('0aea0001-0000-0000-0000-000000000001', 600, 'r2');
  assert out->>'outcome' = 'exceeds', 'an over-refund must be refused';
  out := public.reserve_payment_refund('0aea0001-0000-0000-0000-000000000001', 599, 'r3');
  assert out->>'outcome' = 'ok', 'the exact remainder must reserve';
  select * into pay from public.payments where id = '0aea0001-0000-0000-0000-000000000001';
  assert pay.refunded_cents = 1099, format('refunded_cents should be 1099, saw %s', pay.refunded_cents);
  assert pay.status = 'refunded', 'a fully refunded tender must flip to refunded';
  assert pay.refund_ids = array['r1', 'r3'], 'both applied refund ids are kept';
  perform public.release_payment_refund('0aea0001-0000-0000-0000-000000000001', 599, 'r3');
  select * into pay from public.payments where id = '0aea0001-0000-0000-0000-000000000001';
  assert pay.refunded_cents = 500 and pay.status = 'captured' and pay.refund_ids = array['r1'],
    'release must undo the reservation';
end $$;

-- ...and the RPCs are server-only: neither anon nor a signed-in user may call them.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare blocked boolean := false;
begin
  begin
    perform public.reserve_payment_refund('0aea0001-0000-0000-0000-000000000001', 1, 'hack');
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'authenticated users must NOT be able to call reserve_payment_refund';
end $$;
reset role;

-- 19) Online checkout lifecycle (20261101000000/100): the new statuses are valid,
--     and a second LIVE card tender on one order is refused by the partial unique
--     index while a canceled one frees the slot. (No new tables, so no new RLS.)
do $$
declare blocked boolean := false; n int;
begin
  insert into public.orders
    (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number)
  values
    ('0ada0002-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
     'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'awaiting_payment', 'online_pickup', 'USD', 0,
     '{"total_cents":1099}'::jsonb, 'A-0002');
  update public.orders set status = 'abandoned' where id = '0ada0002-0000-0000-0000-000000000001';
  update public.orders set status = 'awaiting_payment' where id = '0ada0002-0000-0000-0000-000000000001';

  insert into public.payments
    (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
  values
    ('0aea0002-0000-0000-0000-000000000001', '0ada0002-0000-0000-0000-000000000001',
     'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
     'stripe_online', 'requires_action', 1099, 'USD');
  begin
    insert into public.payments
      (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
    values
      ('0aea0002-0000-0000-0000-000000000002', '0ada0002-0000-0000-0000-000000000001',
       'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
       'stripe_online', 'requires_action', 1099, 'USD');
  exception when unique_violation then blocked := true; end;
  assert blocked, 'a second live stripe_online tender on one order must be refused';

  -- A different rail on the same order is fine.
  insert into public.payments
    (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
  values
    ('0aea0002-0000-0000-0000-000000000003', '0ada0002-0000-0000-0000-000000000001',
     'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
     'crypto_onchain_usdc', 'pending', 1099, 'USD');

  -- Canceling the first frees the slot for a new one.
  update public.payments set status = 'canceled' where id = '0aea0002-0000-0000-0000-000000000001';
  insert into public.payments
    (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
  values
    ('0aea0002-0000-0000-0000-000000000002', '0ada0002-0000-0000-0000-000000000001',
     'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
     'stripe_online', 'requires_action', 1099, 'USD');
  select count(*) into n from public.payments
    where order_id = '0ada0002-0000-0000-0000-000000000001' and rail = 'stripe_online';
  assert n = 2, 'one canceled + one live stripe_online tender expected';
end $$;

-- 20) Audit actions (20261101000200): the late-payment actions and the Phase 7
--     values the app already writes are valid enum members.
insert into public.audit_log (actor_user_id, actor_label, action, tenant_id, detail) values
  ('00000000-0000-0000-0000-000000000000', 'system', 'late_payment_flagged', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 't'),
  ('00000000-0000-0000-0000-000000000000', 'system', 'late_payment_accepted', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 't'),
  ('00000000-0000-0000-0000-000000000000', 'system', 'late_payment_refunded', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 't'),
  ('00000000-0000-0000-0000-000000000000', 'system', 'payment_refund', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 't'),
  ('00000000-0000-0000-0000-000000000000', 'system', 'payment_void', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 't');

-- 21) Late-payment / idempotency migration (20261101000300): settled tenders do not
--     hold the open-tender slot, one delivery per order, and the atomic
--     fulfillment RPCs (claim is exclusive).
do $$
declare blocked boolean := false; n int; claimed int;
begin
  -- captured + a new open card tender is allowed; two OPEN ones are not.
  insert into public.payments
    (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
  values
    ('0aea0099-0000-0000-0000-000000000001', '0ada0002-0000-0000-0000-000000000001',
     'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
     'crypto_coinbase', 'captured', 1099, 'USD'),
    ('0aea0099-0000-0000-0000-000000000002', '0ada0002-0000-0000-0000-000000000001',
     'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
     'crypto_coinbase', 'pending', 1099, 'USD');
  begin
    insert into public.payments
      (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
    values
      ('0aea0099-0000-0000-0000-000000000003', '0ada0002-0000-0000-0000-000000000001',
       'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
       'crypto_coinbase', 'pending', 1099, 'USD');
  exception when unique_violation then blocked := true; end;
  assert blocked, 'two OPEN coinbase tenders on one order must be refused';

  select count(*) into n from pg_indexes
   where indexname = 'deliveries_order_id_uidx';
  assert n = 1, 'one delivery per order index must exist';

  -- Atomic fulfillment helpers.
  update public.orders
     set fulfillment = '{"type":"pickup","late_payment":{"payment_id":"p","amount_cents":5,"flagged_at":"x"}}'::jsonb
   where id = '0ada0002-0000-0000-0000-000000000001';
  select count(*) into claimed from public.claim_late_payment(
    '0ada0002-0000-0000-0000-000000000001', 'refunding', now() - interval '10 minutes');
  assert claimed = 1, 'first claim must win';
  select count(*) into claimed from public.claim_late_payment(
    '0ada0002-0000-0000-0000-000000000001', 'accepting', now() - interval '10 minutes');
  assert claimed = 0, 'a second concurrent claim must lose';
  perform public.update_late_payment('0ada0002-0000-0000-0000-000000000001',
    '{"resolved":"refund_owed_manual","claim":null,"claim_at":null}'::jsonb);
  assert (select fulfillment -> 'late_payment' ->> 'claim' from public.orders
           where id = '0ada0002-0000-0000-0000-000000000001') is null,
    'releasing the claim removes it';
  select count(*) into claimed from public.claim_late_payment(
    '0ada0002-0000-0000-0000-000000000001', 'marking_refunded', now() - interval '10 minutes');
  assert claimed = 1, 'a refund-owed item can be claimed again (mark refunded)';
  perform public.merge_order_fulfillment('0ada0002-0000-0000-0000-000000000001',
    '{"finalized_at":"t"}'::jsonb);
  assert (select fulfillment ->> 'finalized_at' from public.orders
           where id = '0ada0002-0000-0000-0000-000000000001') = 't', 'merge sets a key';
  assert (select fulfillment -> 'late_payment' ->> 'amount_cents' from public.orders
           where id = '0ada0002-0000-0000-0000-000000000001') = '5', 'merge keeps other keys';
end $$;

-- ...and they are server-only.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare blocked boolean := false;
begin
  begin
    perform public.claim_late_payment('0ada0002-0000-0000-0000-000000000001', 'accepting', now());
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'authenticated users must NOT be able to call claim_late_payment';
end $$;
reset role;

-- 22) Terminal readers/locations (20261103000000): a tenant member reads ONLY their
--     own tenant's rows; nobody on the user path (owner included) can write them
--     (they route card-present money; the service-role server writes them); both
--     tables are FORCE RLS; and only ONE open card-present tender may exist per
--     order (a settled/canceled one frees the slot).
set session_replication_role = replica;
insert into public.terminal_locations (location_id, tenant_id, connect_account_id, stripe_location_id, livemode)
values
  ('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'acct_fixture_a', 'tml_a', false),
  ('b1b1b1b1-b1b1-b1b1-b1b1-b1b1b1b1b1b1', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'acct_fixture_b', 'tml_b', false);
insert into public.terminal_readers (id, tenant_id, location_id, connect_account_id, label)
values
  ('tmr_a', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'acct_fixture_a', 'A reader'),
  ('tmr_b', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1b1b1b1-b1b1-b1b1-b1b1-b1b1b1b1b1b1', 'acct_fixture_b', 'B reader');
set session_replication_role = origin;

select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare n int; m int; blocked boolean;
begin
  select count(*) into n from public.terminal_readers;
  select count(*) into m from public.terminal_locations;
  assert n = 1, format('owner A must see only tenant A readers, saw %s', n);
  assert m = 1, format('owner A must see only tenant A terminal locations, saw %s', m);

  blocked := false;
  begin
    insert into public.terminal_readers (id, tenant_id, location_id, connect_account_id)
    values ('tmr_evil', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'acct_evil');
  exception when others then blocked := true; end;
  assert blocked, 'owner must NOT insert terminal_readers (service-role only)';

  blocked := false;
  begin
    update public.terminal_locations set connect_account_id = 'acct_evil';
  exception when others then blocked := true; end;
  assert blocked, 'owner must NOT update terminal_locations (service-role only)';

  blocked := false;
  begin
    delete from public.terminal_readers;
  exception when others then blocked := true; end;
  assert blocked, 'owner must NOT delete terminal_readers (service-role only)';
end $$;
reset role;

select pg_temp.act_as('22222222-2222-2222-2222-222222222222');
do $$
declare n int;
begin
  select count(*) into n from public.terminal_readers where id = 'tmr_a';
  assert n = 0, 'a user of tenant B must not see tenant A readers';
end $$;
reset role;

do $$
declare blocked boolean := false; n int;
begin
  assert (select count(*) from public.terminal_readers) = 2, 'service path still holds both readers';
  assert (select c.relforcerowsecurity from pg_class c where c.oid = 'public.terminal_readers'::regclass),
    'terminal_readers must be FORCE RLS';
  assert (select c.relforcerowsecurity from pg_class c where c.oid = 'public.terminal_locations'::regclass),
    'terminal_locations must be FORCE RLS';

  -- One open card-present tender per order (order from fixture 19).
  insert into public.payments
    (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
  values
    ('0aea0077-0000-0000-0000-000000000001', '0ada0002-0000-0000-0000-000000000001',
     'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
     'stripe_terminal', 'requires_action', 500, 'USD');
  begin
    insert into public.payments
      (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
    values
      ('0aea0077-0000-0000-0000-000000000002', '0ada0002-0000-0000-0000-000000000001',
       'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
       'stripe_terminal', 'pending', 500, 'USD');
  exception when unique_violation then blocked := true; end;
  assert blocked, 'a second open stripe_terminal tender on one order must be refused';

  -- A settled terminal tender does not hold the slot.
  update public.payments set status = 'captured' where id = '0aea0077-0000-0000-0000-000000000001';
  insert into public.payments
    (id, order_id, tenant_id, location_id, rail, status, amount_cents, currency)
  values
    ('0aea0077-0000-0000-0000-000000000002', '0ada0002-0000-0000-0000-000000000001',
     'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1',
     'stripe_terminal', 'requires_action', 500, 'USD');
  select count(*) into n from public.payments
    where order_id = '0ada0002-0000-0000-0000-000000000001' and rail = 'stripe_terminal';
  assert n = 2, 'one captured + one open stripe_terminal tender expected';
end $$;

-- 23) merge_order_fulfillment (20261103000100) also works on an IN-STORE order
--     with no fulfillment blob (a duplicate-payment flag creates it).
do $$
begin
  insert into public.orders
    (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number)
  values
    ('0ada0077-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
     'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'paid', 'in_store', 'USD', 0,
     '{"total_cents":1000}'::jsonb, 'A-0077');
  assert (select fulfillment from public.orders where id = '0ada0077-0000-0000-0000-000000000001') is null,
    'an in-store order starts with no fulfillment';
  perform public.merge_order_fulfillment('0ada0077-0000-0000-0000-000000000001',
    '{"late_payment":{"kind":"duplicate","payment_id":"p","amount_cents":1000,"flagged_at":"t"}}'::jsonb);
  assert (select fulfillment -> 'late_payment' ->> 'kind' from public.orders
           where id = '0ada0077-0000-0000-0000-000000000001') = 'duplicate',
    'merge creates the blob on an in-store order';
  perform public.update_late_payment('0ada0077-0000-0000-0000-000000000001', '{"amount_cents":500}'::jsonb);
  assert (select fulfillment -> 'late_payment' ->> 'amount_cents' from public.orders
           where id = '0ada0077-0000-0000-0000-000000000001') = '500',
    'update_late_payment works on the created marker';
end $$;
reset role;

-- PR #20 (20261102000100/000200): subscriptions, tenant status and the
-- platform-suspension flag are server-write-only; terminal staff sessions and
-- the PIN-lockout function are service_role only.
select pg_temp.act_as('11111111-1111-1111-1111-111111111111');
do $$
declare blocked boolean;
begin
  blocked := false;
  begin
    insert into public.subscriptions (tenant_id, tier, status)
    values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'pro', 'active');
  exception when others then blocked := true; end;
  assert blocked, 'owner must NOT be able to insert subscriptions';

  blocked := false;
  begin
    update public.subscriptions set tier = 'multi'
      where tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'owner must NOT be able to update subscriptions (tier bypass)';

  blocked := false;
  begin
    update public.tenants set status = 'active'
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'owner must NOT be able to change tenants.status';

  blocked := false;
  begin
    update public.tenants set suspended_by_platform = false
      where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'owner must NOT be able to clear tenants.suspended_by_platform';

  -- The display name stays owner-editable.
  update public.tenants set name = name
    where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

  blocked := false;
  begin
    perform count(*) from public.terminal_staff_sessions;
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'authenticated users must NOT read terminal_staff_sessions';

  blocked := false;
  begin
    perform count(*) from public.billing_checkout_sessions;
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'authenticated users must NOT read billing_checkout_sessions';

  blocked := false;
  begin
    insert into public.billing_checkout_sessions (tenant_id, session_id, tier, url, expires_at)
    values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'cs_forged', 'pro', 'https://x', now() + interval '1 hour');
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'an owner must NOT record a billing checkout session (webhook gate)';

  blocked := false;
  begin
    perform public.begin_pin_attempt('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
      '57a00001-0000-0000-0000-000000000001');
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'authenticated users must NOT call begin_pin_attempt';

  -- staff: the PIN hash and lockout state are not readable with a user JWT,
  -- every other column still is (the staff picker / admin lists).
  perform id, tenant_id, name, role, active, created_at from public.staff
    where id = '57a00001-0000-0000-0000-000000000001';
  assert found, 'a member can still read the non-secret staff columns';
  perform 1 from public.staff where id = '57b00001-0000-0000-0000-000000000001';
  assert not found, 'a member must NOT see another tenant''s staff';

  blocked := false;
  begin
    perform pin_hash from public.staff;
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'authenticated users must NOT read staff.pin_hash';

  blocked := false;
  begin
    perform pin_failed_attempts from public.staff;
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'authenticated users must NOT read staff.pin_failed_attempts';

  blocked := false;
  begin
    perform pin_locked_until from public.staff;
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'authenticated users must NOT read staff.pin_locked_until';

  blocked := false;
  begin
    perform * from public.staff;
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'select * on staff must be denied (it would include pin_hash)';

  -- tenant_onboarding: members read their row; writes are server-only.
  perform 1 from public.tenant_onboarding;  -- SELECT still granted

  blocked := false;
  begin
    insert into public.tenant_onboarding (tenant_id, live)
    values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', true);
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'owner must NOT insert tenant_onboarding';

  blocked := false;
  begin
    update public.tenant_onboarding set live = true
      where tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'owner must NOT update tenant_onboarding (go-live bypass)';

  blocked := false;
  begin
    delete from public.tenant_onboarding
      where tenant_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  exception when insufficient_privilege then blocked := true; end;
  assert blocked, 'owner must NOT delete tenant_onboarding';
end $$;
reset role;

do $$
begin
  assert not exists (
    select 1 from pg_policies
     where schemaname = 'public' and tablename = 'tenant_onboarding'
       and policyname = 'tenant_onboarding_write'
  ), 'tenant_onboarding_write policy must be dropped';
end $$;

-- begin_pin_attempt: atomic attempt budget (server path, service role).
do $$
declare r jsonb; i int;
  t uuid := 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  st uuid := '57a00001-0000-0000-0000-000000000001';
begin
  update public.staff set pin_failed_attempts = 0, pin_locked_until = null where id = st;
  for i in 1..5 loop
    r := public.begin_pin_attempt(t, st);
    assert (r ->> 'allowed')::boolean, format('attempt %s is allowed', i);
    assert (r ->> 'attempts')::int = i, format('attempt %s is counted up front', i);
  end loop;
  -- Budget spent (no success reset it): the next attempt locks + is refused.
  r := public.begin_pin_attempt(t, st);
  assert not (r ->> 'allowed')::boolean, 'the 6th attempt is refused';
  assert (r ->> 'just_locked')::boolean, 'the 6th attempt sets the lock';
  assert (r ->> 'locked_until') is not null, 'lock time returned';
  r := public.begin_pin_attempt(t, st);
  assert not (r ->> 'allowed')::boolean and not (r ->> 'just_locked')::boolean,
    'refused while locked';

  -- The app's success reset is conditional: it never clears a lock.
  update public.staff set pin_failed_attempts = 0
   where id = st and tenant_id = t and pin_locked_until is null;
  assert (select pin_locked_until from public.staff where id = st) is not null,
    'a success must not clear a lock set meanwhile';

  -- An expired lock gives a fresh budget.
  update public.staff set pin_locked_until = now() - interval '1 minute' where id = st;
  r := public.begin_pin_attempt(t, st);
  assert (r ->> 'allowed')::boolean and (r ->> 'attempts')::int = 1,
    'an expired lock resets the budget';

  -- Wrong tenant: refused, nothing counted.
  r := public.begin_pin_attempt('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', st);
  assert not (r ->> 'allowed')::boolean, 'a staff id outside the tenant is refused';
end $$;

do $$
begin
  assert to_regprocedure('public.record_pin_failure(uuid,uuid,integer,integer)') is null,
    'the racy record_pin_failure() draft must be gone';
end $$;

-- Backfill of tenants.suspended_by_platform (re-applies 20261102000200 over
-- fixtures; also proves the migration is idempotent).
set session_replication_role = replica;
insert into public.tenants (id, name, slug, status) values
  ('cccccccc-0000-0000-0000-000000000001', 'Susp by audit', 'susp-audit', 'suspended'),
  ('cccccccc-0000-0000-0000-000000000002', 'Mid signup', 'mid-signup', 'suspended'),
  ('cccccccc-0000-0000-0000-000000000003', 'Signup, re-activated audit', 'signup-react', 'suspended'),
  ('cccccccc-0000-0000-0000-000000000004', 'Ambiguous', 'ambiguous', 'suspended'),
  ('cccccccc-0000-0000-0000-000000000005', 'Active', 'active-one', 'active'),
  ('cccccccc-0000-0000-0000-000000000006', 'Live then suspended', 'live-susp', 'suspended');
insert into public.tenant_onboarding (tenant_id, live) values
  ('cccccccc-0000-0000-0000-000000000001', false),
  ('cccccccc-0000-0000-0000-000000000002', false),
  ('cccccccc-0000-0000-0000-000000000003', false),
  ('cccccccc-0000-0000-0000-000000000006', true);
insert into public.audit_log (actor_user_id, actor_label, action, tenant_id, detail, created_at) values
  ('33333333-3333-3333-3333-333333333333', 'admin', 'tenant_suspend',
   'cccccccc-0000-0000-0000-000000000001', 'suspend', now() - interval '2 days'),
  ('33333333-3333-3333-3333-333333333333', 'admin', 'tenant_reactivate',
   'cccccccc-0000-0000-0000-000000000001', 'reactivate', now() - interval '3 days'),
  ('33333333-3333-3333-3333-333333333333', 'admin', 'tenant_suspend',
   'cccccccc-0000-0000-0000-000000000003', 'suspend', now() - interval '3 days'),
  ('33333333-3333-3333-3333-333333333333', 'admin', 'tenant_reactivate',
   'cccccccc-0000-0000-0000-000000000003', 'reactivate', now() - interval '2 days');
set session_replication_role = origin;

\ir ../migrations/20261102000200_staff_sessions_pin_lockout.sql

do $$
declare
  f boolean;
begin
  select suspended_by_platform into f from public.tenants where id = 'cccccccc-0000-0000-0000-000000000001';
  assert f, 'suspended with an un-reversed tenant_suspend audit → platform-suspended';
  select suspended_by_platform into f from public.tenants where id = 'cccccccc-0000-0000-0000-000000000002';
  assert not f, 'a mid-signup tenant (no suspend audit) can still go live';
  select suspended_by_platform into f from public.tenants where id = 'cccccccc-0000-0000-0000-000000000003';
  assert not f, 'a suspend followed by a reactivate (still in signup) is not platform-suspended';
  select suspended_by_platform into f from public.tenants where id = 'cccccccc-0000-0000-0000-000000000004';
  assert f, 'ambiguous (suspended, no audit, not in signup) → platform-suspended';
  select suspended_by_platform into f from public.tenants where id = 'cccccccc-0000-0000-0000-000000000005';
  assert not f, 'an active tenant is untouched';
  select suspended_by_platform into f from public.tenants where id = 'cccccccc-0000-0000-0000-000000000006';
  assert f, 'a live tenant that is now suspended → platform-suspended';
end $$;

-- PR #21 (20261102000300/000400): the core outbox does not announce an online
-- order while it is awaiting_payment; paying it emits one order.placed, and an
-- abandoned checkout emits nothing. (Runs only once the core migrations exist.)
do $$
declare n int;
begin
  if to_regclass('public.core_outbox') is null then
    return;
  end if;
  perform public.core_set_outbox_enabled(true);
  insert into public.orders
    (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number)
  values
    ('0adac001-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
     'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'awaiting_payment', 'online_pickup', 'USD', 0,
     '{"total_cents":1099}'::jsonb, 'A-C001'),
    ('0adac002-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
     'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'awaiting_payment', 'online_pickup', 'USD', 0,
     '{"total_cents":1099}'::jsonb, 'A-C002');
  select count(*) into n from public.core_outbox
   where subject_id in ('0adac001-0000-0000-0000-000000000001', '0adac002-0000-0000-0000-000000000001');
  assert n = 0, format('awaiting_payment inserts must not be announced, saw %s rows', n);

  update public.orders set fulfillment = '{"checkout_mode":"test"}'::jsonb
   where id = '0adac001-0000-0000-0000-000000000001';
  update public.orders set status = 'paid'
   where id = '0adac001-0000-0000-0000-000000000001';
  update public.orders set status = 'abandoned'
   where id = '0adac002-0000-0000-0000-000000000001';

  select count(*) into n from public.core_outbox
   where subject_id = '0adac001-0000-0000-0000-000000000001';
  assert n = 1, format('paying a checkout emits exactly one event, saw %s', n);
  assert (select event_type from public.core_outbox
           where subject_id = '0adac001-0000-0000-0000-000000000001') = 'order.placed',
    'paying a checkout announces it as order.placed';
  select count(*) into n from public.core_outbox
   where subject_id = '0adac002-0000-0000-0000-000000000001';
  assert n = 0, format('an abandoned checkout emits nothing, saw %s', n);
end $$;

-- Core review round (20261102000300/000400): announcement (orders.core_announced),
-- payment suppression, refund release, order.updated bookkeeping.
do $$
declare
  n int;
  t text[];
  v_t uuid := 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  v_l uuid := 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1';
  o_late uuid := '0adac101-0000-0000-0000-000000000001';
  o_ckout uuid := '0adac102-0000-0000-0000-000000000001';
  o_draft_ref uuid := '0adac103-0000-0000-0000-000000000001';
  o_live uuid := '0adac104-0000-0000-0000-000000000001';
  o_held uuid := '0adac105-0000-0000-0000-000000000001';
  o_void uuid := '0adac106-0000-0000-0000-000000000001';
  p_ckout uuid := '0adac202-0000-0000-0000-000000000001';
  p_live uuid := '0adac204-0000-0000-0000-000000000001';
  p_live2 uuid := '0adac204-0000-0000-0000-000000000002';
  p_held uuid := '0adac205-0000-0000-0000-000000000001';
  p_void uuid := '0adac206-0000-0000-0000-000000000001';
  r jsonb;
begin
  if to_regclass('public.core_outbox') is null then
    return;
  end if;
  perform public.core_set_outbox_enabled(true);

  insert into public.orders
    (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number, fulfillment)
  values
    (o_late, v_t, v_l, 'awaiting_payment', 'online_pickup', 'USD', 0, '{"total_cents":1000}', 'A-R101',
     '{"type":"pickup","checkout_mode":"test"}'),
    (o_ckout, v_t, v_l, 'awaiting_payment', 'online_pickup', 'USD', 0, '{"total_cents":1000}', 'A-R102',
     '{"type":"pickup","checkout_mode":"test"}'),
    (o_draft_ref, v_t, v_l, 'draft', 'in_store', 'USD', 0, '{"total_cents":1000}', 'A-R103', null),
    (o_live, v_t, v_l, 'placed', 'in_store', 'USD', 0, '{"total_cents":1000}', 'A-R104',
     '{"type":"pickup"}'),
    (o_held, v_t, v_l, 'draft', 'in_store', 'USD', 0, '{"total_cents":1000}', 'A-R105', null),
    (o_void, v_t, v_l, 'draft', 'in_store', 'USD', 0, '{"total_cents":1000}', 'A-R106',
     '{"type":"pickup"}');

  -- (1) late-payment Accept: awaiting_payment -> abandoned -> paid = ONE order.placed.
  update public.orders set status = 'abandoned' where id = o_late;
  update public.orders set status = 'paid' where id = o_late;
  select array_agg(event_type order by sequence) into t from public.core_outbox where subject_id = o_late;
  assert t = array['order.placed'], format('abandoned -> paid must emit only order.placed, saw %s', t);
  assert (select changes from public.core_outbox where subject_id = o_late)
         = '{"status":["abandoned","paid"]}'::jsonb, 'order.placed records abandoned -> paid';
  update public.orders set status = 'in_kitchen' where id = o_late;
  select array_agg(event_type order by sequence) into t from public.core_outbox where subject_id = o_late;
  assert t = array['order.placed', 'order.status_changed'],
    format('once announced, moves are status_changed, saw %s', t);

  -- (2) payments for a checkout are silent until the order is announced.
  insert into public.payments (id, order_id, tenant_id, location_id, rail, status, amount_cents)
  values (p_ckout, o_ckout, v_t, v_l, 'stripe_online', 'requires_action', 1000);
  update public.payments set status = 'captured' where id = p_ckout;
  select count(*) into n from public.core_outbox where subject_id = p_ckout;
  assert n = 0, format('payments on an awaiting_payment order are suppressed, saw %s', n);
  update public.orders set status = 'paid' where id = o_ckout;
  select count(*) into n from public.core_outbox where subject_id = o_ckout and event_type = 'order.placed';
  assert n = 1, 'the checkout is announced once when paid';
  select count(*) into n from public.core_outbox where subject_id = p_ckout;
  assert n = 0, 'the captured payment rides on order.placed (hydrated), not its own event';

  -- (2) held draft / never-announced void: no payment events either.
  insert into public.payments (id, order_id, tenant_id, location_id, rail, status, amount_cents)
  values (p_held, o_held, v_t, v_l, 'cash', 'captured', 1000);
  update public.orders set status = 'voided' where id = o_void;
  insert into public.payments (id, order_id, tenant_id, location_id, rail, status, amount_cents)
  values (p_void, o_void, v_t, v_l, 'cash', 'captured', 1000);
  update public.payments set refunded_cents = 1000, status = 'refunded' where id = p_void;
  select count(*) into n from public.core_outbox where subject_id in (p_held, p_void, o_void);
  assert n = 0, format('a held / never-announced voided order emits nothing, saw %s', n);
  -- (7) ...not even order.updated for a fulfillment change on that void.
  update public.orders set fulfillment = fulfillment || '{"eta_minutes":5}' where id = o_void;
  select count(*) into n from public.core_outbox where subject_id = o_void;
  assert n = 0, format('a never-announced void gets no order.updated, saw %s', n);

  -- (3) draft -> refunded emits nothing.
  update public.orders set status = 'refunded' where id = o_draft_ref;
  select count(*) into n from public.core_outbox where subject_id = o_draft_ref;
  assert n = 0, format('draft -> refunded must not emit order.placed, saw %s', n);
  assert not (select core_announced from public.orders where id = o_draft_ref),
    'a refunded hold is not announced';

  -- (6) refund reserved, rail failed, reservation released: the payment.refunded
  -- row is retracted and no payment.captured goes out.
  insert into public.payments (id, order_id, tenant_id, location_id, rail, status, amount_cents)
  values (p_live, o_live, v_t, v_l, 'cash', 'captured', 1000);
  r := public.reserve_payment_refund(p_live, 1000, 'rf-1');
  assert r ->> 'outcome' = 'ok', format('reserve ok, got %s', r);
  perform public.release_payment_refund(p_live, 1000, 'rf-1');
  assert (select status from public.payments where id = p_live) = 'captured', 'release restores captured';
  select array_agg(event_type order by sequence) into t from public.core_outbox where subject_id = p_live;
  assert t = array['payment.captured', 'payment.refunded'],
    format('release must not emit payment.captured again, saw %s', t);
  assert (select status from public.core_outbox where subject_id = p_live and event_type = 'payment.refunded') = 'dead',
    'the released refund event is retracted (dead)';
  assert (select last_error from public.core_outbox where subject_id = p_live and event_type = 'payment.refunded')
         = 'retracted: refund released', 'retracted rows say why';
  -- (6) ...but once a worker claimed the refund row, the release emits a correction.
  insert into public.payments (id, order_id, tenant_id, location_id, rail, status, amount_cents)
  values (p_live2, o_live, v_t, v_l, 'cash', 'captured', 1000);
  r := public.reserve_payment_refund(p_live2, 400, 'rf-2');
  update public.core_outbox set attempts = 1
   where subject_id = p_live2 and event_type = 'payment.refunded';
  perform public.release_payment_refund(p_live2, 400, 'rf-2');
  select array_agg(event_type order by sequence) into t from public.core_outbox where subject_id = p_live2;
  assert t = array['payment.captured', 'payment.refunded', 'payment.captured'],
    format('a claimed refund row gets a corrective event, saw %s', t);
  assert (select changes from public.core_outbox where subject_id = p_live2 order by sequence desc limit 1)
         = '{"refunded_cents":[400,0]}'::jsonb, 'the correction records the restored refunded_cents';
  -- (6) two OVERLAPPING reservations: a release retracts the row recording
  -- THAT reservation (refunded_cents moved by the released amount), never the
  -- newest or an unrelated pending one.
  insert into public.payments (id, order_id, tenant_id, location_id, rail, status, amount_cents)
  values ('0aea0f01-0000-0000-0000-000000000001', o_live, v_t, v_l, 'cash', 'captured', 1000),
         ('0aea0f01-0000-0000-0000-000000000002', o_live, v_t, v_l, 'cash', 'captured', 1000);
  r := public.reserve_payment_refund('0aea0f01-0000-0000-0000-000000000001', 300, 'ov-a');
  r := public.reserve_payment_refund('0aea0f01-0000-0000-0000-000000000001', 400, 'ov-b');
  assert (select array_agg(changes order by sequence) from public.core_outbox
           where subject_id = '0aea0f01-0000-0000-0000-000000000001' and event_type = 'payment.refunded')
         = array['{"refunded_cents":[0,300]}'::jsonb, '{"refunded_cents":[300,700]}'::jsonb],
    'each reservation has its own payment.refunded row';
  perform public.release_payment_refund('0aea0f01-0000-0000-0000-000000000001', 300, 'ov-a');
  assert (select array_agg(status::text order by sequence) from public.core_outbox
           where subject_id = '0aea0f01-0000-0000-0000-000000000001' and event_type = 'payment.refunded')
         = array['dead', 'pending'],
    'releasing the OLDER reservation retracts its row (0->300), not the newest (300->700)';
  select array_agg(event_type order by sequence) into t from public.core_outbox
   where subject_id = '0aea0f01-0000-0000-0000-000000000001';
  assert t = array['payment.captured', 'payment.refunded', 'payment.refunded'],
    format('a retracted overlapping release emits nothing new, saw %s', t);
  -- ...and when the released reservation's row was already claimed, the other
  -- (still pending) reservation's row survives and a correction goes out.
  r := public.reserve_payment_refund('0aea0f01-0000-0000-0000-000000000002', 300, 'ov-c');
  r := public.reserve_payment_refund('0aea0f01-0000-0000-0000-000000000002', 400, 'ov-d');
  update public.core_outbox set attempts = 1
   where subject_id = '0aea0f01-0000-0000-0000-000000000002' and event_type = 'payment.refunded'
     and changes = '{"refunded_cents":[300,700]}'::jsonb;
  perform public.release_payment_refund('0aea0f01-0000-0000-0000-000000000002', 400, 'ov-d');
  assert (select status::text from public.core_outbox
           where subject_id = '0aea0f01-0000-0000-0000-000000000002'
             and changes = '{"refunded_cents":[0,300]}'::jsonb) = 'pending',
    'an unrelated pending refund row is never retracted';
  assert (select changes from public.core_outbox
           where subject_id = '0aea0f01-0000-0000-0000-000000000002' order by sequence desc limit 1)
         = '{"refunded_cents":[700,300]}'::jsonb,
    'a claimed overlapping reservation gets a corrective event';

  -- (7) order.updated ignores checkout bookkeeping inside fulfillment.
  delete from public.core_outbox where subject_id = o_live;
  update public.orders set fulfillment = fulfillment || '{"finalized_at":"2026-06-04T00:00:00Z"}' where id = o_live;
  update public.orders set fulfillment = fulfillment || '{"paid_at":"2026-06-04T00:00:00Z","recovery_attempts":1,"recovery_next_at":"x","foreign_alerted_at":"x"}' where id = o_live;
  update public.orders set fulfillment = fulfillment || '{"late_payment":{"kind":"duplicate","amount_cents":1}}' where id = o_live;
  select count(*) into n from public.core_outbox where subject_id = o_live;
  assert n = 0, format('bookkeeping-only fulfillment changes emit nothing, saw %s', n);
  update public.orders set fulfillment = fulfillment || '{"eta_minutes":25}' where id = o_live;
  update public.orders set notes = 'extra napkins' where id = o_live;
  select array_agg(event_type order by sequence) into t from public.core_outbox where subject_id = o_live;
  assert t = array['order.updated', 'order.updated'],
    format('content changes emit order.updated, saw %s', t);
  -- an abandoned checkout flagged with a late payment: nothing at all.
  insert into public.orders
    (id, tenant_id, location_id, status, channel, currency, discount_cents, totals, order_number, fulfillment)
  values ('0adac107-0000-0000-0000-000000000001', v_t, v_l, 'awaiting_payment', 'online_pickup', 'USD', 0,
          '{"total_cents":1000}', 'A-R107', '{"type":"pickup"}');
  update public.orders set status = 'abandoned' where id = '0adac107-0000-0000-0000-000000000001';
  update public.orders set fulfillment = fulfillment || '{"late_payment":{"kind":"late"},"eta_minutes":3}'
   where id = '0adac107-0000-0000-0000-000000000001';
  select count(*) into n from public.core_outbox where subject_id = '0adac107-0000-0000-0000-000000000001';
  assert n = 0, format('an abandoned checkout emits nothing, saw %s', n);
end $$;

-- W6) Storefront allergens: the publication rows and the per-location display
--     switch (with the acceptance, which names a person) are service-key only.
--     Neither anon nor a member of ANY tenant (even the owning one) reads them
--     through PostgREST; the server filters by tenant (driver tests).
insert into public.menu_allergen_publications (id, tenant_id, version, payload_hash, row_count)
values ('a11e0000-0000-0000-0000-0000000000b1', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'w6', 'hash-w6', 0);
insert into public.location_allergen_display
  (tenant_id, location_id, enabled, disclaimer_version, accepted_at, accepted_by_label)
values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'b1b1b1b1-b1b1-b1b1-b1b1-b1b1b1b1b1b1', true,
        'd1-test', now(), 'bob@tenant-b.example');
do $$
begin
  insert into public.location_allergen_display (tenant_id, location_id, enabled)
  values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', true);
  raise exception 'allergen display must not turn on without an acceptance';
exception when check_violation then
  null;
end $$;

-- Bob owns tenant B, the rows' tenant: still nothing through PostgREST.
select pg_temp.act_as('22222222-2222-2222-2222-222222222222');
do $$
declare n int; tbl text;
begin
  foreach tbl in array array['menu_allergen_publications', 'menu_allergen_rows', 'location_allergen_display']
  loop
    begin
      execute format('select count(*) from public.%I', tbl) into n;
      assert n = 0, format('an authenticated member must NOT read %s rows, saw %s', tbl, n);
    exception when insufficient_privilege then
      null;
    end;
  end loop;
end $$;
reset role;

select pg_temp.act_as('22222222-2222-2222-2222-222222222222');
do $$
declare blocked boolean := false;
begin
  begin
    update public.location_allergen_display set enabled = true;
  exception when insufficient_privilege then
    blocked := true;
  end;
  assert blocked, 'an authenticated member must NOT write location_allergen_display';
end $$;
reset role;

set local role anon;
do $$
declare n int; tbl text;
begin
  foreach tbl in array array['menu_allergen_publications', 'menu_allergen_rows', 'location_allergen_display']
  loop
    begin
      execute format('select count(*) from public.%I', tbl) into n;
      assert n = 0, format('anon must NOT read %s rows, saw %s', tbl, n);
    exception when insufficient_privilege then
      null;
    end;
  end loop;
end $$;
reset role;

select 'RLS isolation test PASSED' as result;

rollback;
