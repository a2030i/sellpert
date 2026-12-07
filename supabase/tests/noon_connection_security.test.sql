-- Isolated database regression test. Never run against production.
begin;

do $$
declare
  browser_role text;
  check_definition text;
begin
  select pg_get_constraintdef(oid) into check_definition
  from pg_constraint
  where conrelid = 'public.platform_credentials'::regclass
    and conname = 'platform_credentials_platform_check';
  if check_definition is null
     or check_definition not like '%noon%'
     or check_definition not like '%amazon%'
     or check_definition not like '%trendyol%' then
    raise exception 'platform_credentials must allow exactly the connected providers, got %', check_definition;
  end if;

  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public'
      and indexname = 'platform_credentials_active_noon_project_uidx'
      and indexdef like 'CREATE UNIQUE INDEX%'
      and indexdef like '%(seller_id)%'
      and indexdef like '%noon%'
  ) then
    raise exception 'one active workspace per Noon project is not enforced';
  end if;

  foreach browser_role in array array['anon', 'authenticated'] loop
    if has_function_privilege(browser_role, 'public.save_marketplace_credential(uuid,text,text,text,jsonb)', 'EXECUTE')
       or has_function_privilege(browser_role, 'public.disconnect_marketplace_account(uuid,text)', 'EXECUTE') then
      raise exception 'browser role % can change marketplace credentials directly', browser_role;
    end if;
  end loop;
end
$$;

rollback;
