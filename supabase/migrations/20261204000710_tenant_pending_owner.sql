-- ============================================================================
-- Migration: tenant_pending_owner (audit 2026-11-18 pos P1-10, review of #63)
--
-- Signup with an email that already has a user creates the tenant with NO
-- owner and emails that user a claim link (decision D2). This column records
-- which email may claim it, so:
--   * a lost or cross-device link can be re-sent ("resend claim email");
--   * Connect, billing changes and go-live are refused while it is set;
--   * the stale-claim cron can cancel ownerless tenants that never went live.
-- It is cleared when the owner claims the tenant. NULL for every other tenant.
--
-- Written only by the server (service role). Members can read their own tenant
-- row, but a tenant with a pending owner has no members.
--
-- Idempotent. ADD COLUMN with no default is metadata-only, but it needs a brief
-- ACCESS EXCLUSIVE lock on tenants: lock_timeout makes it give up instead of
-- queueing behind a long transaction (just re-run it).
-- ============================================================================

set local lock_timeout = '5s';

alter table public.tenants
  add column if not exists pending_owner_email text;

create index if not exists tenants_pending_owner_email_idx
  on public.tenants (lower(pending_owner_email))
  where pending_owner_email is not null;
