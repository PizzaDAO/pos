-- ============================================================================
-- Migration: location_allergen_display (next wave W6, Snax decision D1)
--
-- Storefront allergen display, per location, OFF by default. Only an owner can
-- turn it on, and only after accepting the fixed disclaimer: the row records
-- which disclaimer version was accepted, by whom (device user + PIN staff +
-- label) and when. The app treats a row whose disclaimer_version is not the
-- current wording as off, so a wording change needs a fresh acceptance.
--
-- Its own table, not a store_settings column: store_settings is readable by
-- anon (the storefront reads it), and the acceptance names a person. This table
-- has NO anon / authenticated grant (RLS forced, no policy): only the service
-- key reads or writes it, through the owner-only /api/admin/allergen-display
-- route and the storefront loader.
--
-- Additive and live-safe: one new table, nothing else touched. The code
-- treats a missing table as "off", so it may be applied before or after the
-- merge. No backfill.
-- ============================================================================

begin;
set local lock_timeout = '5s';

create table if not exists public.location_allergen_display (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  location_id uuid not null references public.locations(id) on delete cascade,
  enabled boolean not null default false,
  disclaimer_version text,
  accepted_at timestamptz,
  accepted_by_user_id text,
  accepted_by_staff_id text,
  accepted_by_label text,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, location_id),
  -- On requires a recorded acceptance.
  constraint location_allergen_display_accepted check (
    not enabled
    or (disclaimer_version is not null and accepted_at is not null and accepted_by_label is not null)
  )
);

alter table public.location_allergen_display enable row level security;
alter table public.location_allergen_display force row level security;
revoke all on public.location_allergen_display from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.location_allergen_display from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on public.location_allergen_display from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.location_allergen_display to service_role;
  end if;
end
$$;

commit;

notify pgrst, 'reload schema';
