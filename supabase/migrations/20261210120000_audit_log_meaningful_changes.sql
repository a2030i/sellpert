-- Keep the security audit trail for meaningful changes only.
--
-- Production incident 2026-12-07: public.audit_log reached ~1 GB (508k rows),
-- two thirds of the database, and pushed the project into read-only mode.
-- Every automatic sync wrote full before/after snapshots of audited rows even
-- when nothing a person would review had changed: sync cursors and leases in
-- platform_credentials.extra, updated_at heartbeats, and no-op catalog upserts.
--
-- This migration changes only what new audit rows contain. It does not delete
-- or rewrite existing audit rows; any cleanup is a separate, approved action.
--
-- Rules for UPDATE events:
--   1. Compare redacted snapshots after removing operational fields (below).
--      Identical => no audit row.
--   2. Otherwise store only the keys that changed, in old_values/new_values.
-- INSERT and DELETE keep their full redacted snapshot, minus operational fields.

create or replace function security.audit_strip_operational(p_values jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  if p_values is null or jsonb_typeof(p_values) <> 'object' then
    return p_values;
  end if;

  -- Timestamps that move on every sync or heartbeat.
  v_result := p_values
    - 'updated_at' - 'last_sync_at' - 'last_synced_at' - 'last_seen_at'
    - 'last_tested_at' - 'last_activity_at' - 'synced_at' - 'heartbeat_at';

  -- Sync progress kept inside credential metadata: resumable cursors,
  -- leases and their last error. Connection identity and settings remain.
  if jsonb_typeof(v_result -> 'extra') = 'object' then
    v_result := jsonb_set(
      v_result, '{extra}',
      (v_result -> 'extra') - 'sync' - 'sync_lock' - 'sync_state' - 'sync_cursor' - 'last_sync_error'
    );
  end if;

  return v_result;
end
$$;

revoke all on function security.audit_strip_operational(jsonb) from public, anon, authenticated;
grant execute on function security.audit_strip_operational(jsonb) to service_role;

comment on function security.audit_strip_operational(jsonb) is
  'Removes sync heartbeats and progress fields so audit rows record only reviewable changes.';

create or replace function security.write_audit_log()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_old jsonb := case when TG_OP in ('UPDATE','DELETE') then to_jsonb(OLD) else null end;
  v_new jsonb := case when TG_OP in ('INSERT','UPDATE') then to_jsonb(NEW) else null end;
  v_row jsonb := coalesce(v_new, v_old, '{}'::jsonb);
  v_old_audit jsonb := security.audit_strip_operational(security.redact_audit_values(v_old));
  v_new_audit jsonb := security.audit_strip_operational(security.redact_audit_values(v_new));
  v_changed_old jsonb;
  v_changed_new jsonb;
  v_actor text;
  v_record_id text;
  v_merchant_code text;
begin
  if TG_OP = 'UPDATE' then
    if v_old_audit is not distinct from v_new_audit then
      return NEW;
    end if;

    select
      coalesce(jsonb_object_agg(k, v_old_audit -> k), '{}'::jsonb),
      coalesce(jsonb_object_agg(k, v_new_audit -> k), '{}'::jsonb)
    into v_changed_old, v_changed_new
    from (
      select key as k from jsonb_object_keys(v_old_audit) as key
      union
      select key from jsonb_object_keys(v_new_audit) as key
    ) as keys
    where (v_old_audit -> k) is distinct from (v_new_audit -> k);

    v_old_audit := v_changed_old;
    v_new_audit := v_changed_new;
  end if;

  v_actor := coalesce(
    (select auth.uid())::text,
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email',
    current_user
  );
  v_record_id := coalesce(v_row ->> 'id', v_row ->> 'merchant_code', v_row ->> 'key');
  v_merchant_code := coalesce(v_row ->> 'merchant_code', v_row ->> 'owner_merchant_code');

  insert into public.audit_log (
    merchant_code, action, table_name, record_id,
    old_values, new_values, performed_by, performed_at
  ) values (
    v_merchant_code, lower(TG_OP), TG_TABLE_NAME, v_record_id,
    v_old_audit, v_new_audit,
    v_actor, now()
  );

  return coalesce(NEW, OLD);
end
$function$;

revoke all on function security.write_audit_log() from public, anon, authenticated;
