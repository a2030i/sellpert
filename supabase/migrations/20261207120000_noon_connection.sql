-- Direct Noon connection (owner decision 2026-12-07: Rakan and Claude own the
-- Noon connector; see docs/NOON-CONNECTOR-KICKOFF.md).
--
-- This migration only allows storing an encrypted Noon service-account key for a
-- verified seller project. It does not add Noon to the automatic sync queue and
-- does not write orders or financial data; synchronization is a separate change.
-- It does not restore or reverse the 2026-08-10 retirement migration.

alter table public.platform_credentials
  drop constraint if exists platform_credentials_platform_check;
alter table public.platform_credentials
  add constraint platform_credentials_platform_check
  check (platform in ('trendyol', 'amazon', 'noon'));

-- One Noon project may be connected to only one workspace at a time. A lookup
-- before saving cannot stop concurrent claims; this index does. It fails closed
-- if duplicates already exist instead of rewriting merchant credentials.
create unique index if not exists platform_credentials_active_noon_project_uidx
  on public.platform_credentials (seller_id)
  where platform = 'noon' and is_active = true;
