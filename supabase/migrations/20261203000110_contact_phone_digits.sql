-- ============================================================================
-- Migration: contact_phone_digits (audit 2026-11-18 pos P1-6)
--
-- The order history search matches a phone term against the order's contact
-- phone with every non-digit removed ("555-1234" finds "(555) 123-4567"). The
-- contact phone is free text in fulfillment.contact.phone, so the stripped form
-- is a PostgREST computed column: a function of the row that the API filters on
-- like a column (`contact_phone_digits.like.*1234*`).
--
-- It reads only its argument (immutable), so it never scans anything; the
-- search runs over one date-bounded page of one location's orders.
--
-- Execute is limited to service_role (the app's role): anon / authenticated
-- have no use for it.
--
-- Idempotent (create or replace). No table lock: the function is new and does
-- not change orders. Backward compatible: until it is applied, the driver
-- retries a phone search without the phone term (order number and names still
-- match), so it can be applied before or after the merge.
-- ============================================================================

do $$
begin
  set local lock_timeout = '5s';

  create or replace function public.contact_phone_digits(public.orders)
  returns text
  language sql
  immutable
  set search_path = ''
  as $fn$
    select regexp_replace(coalesce($1.fulfillment -> 'contact' ->> 'phone', ''), '[^0-9]', '', 'g')
  $fn$;

  revoke all on function public.contact_phone_digits(public.orders) from public, anon, authenticated;
  grant execute on function public.contact_phone_digits(public.orders) to service_role;
end
$$;

notify pgrst, 'reload schema';
