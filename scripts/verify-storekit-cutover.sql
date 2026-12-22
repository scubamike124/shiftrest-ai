with methods as (
 select to_regprocedure('public.apply_verified_apple_status(uuid,text,jsonb,uuid)') as apple,
        to_regprocedure('public.apply_store_entitlement(jsonb)') as legacy
)
select (select hash from drizzle.__drizzle_migrations order by created_at desc limit 1) as latest_hash,
 (select count(*) from public.store_entitlements where environment='live') as live_rows,
 (select count(*) from pg_constraint where conname in ('store_entitlements_provider_check','store_webhook_events_provider_check') and conrelid in ('public.store_entitlements'::regclass,'public.store_webhook_events'::regclass) and pg_get_constraintdef(oid) like '%storekit2%') as apple_provider_checks,
 has_function_privilege('service_role',legacy,'EXECUTE') as legacy_writer,
 has_function_privilege('service_role',apple,'EXECUTE') as apple_writer,
 has_function_privilege('anon',apple,'EXECUTE') as anonymous_writer,
 has_function_privilege('authenticated',apple,'EXECUTE') as customer_writer,
 not exists (select 1 from (values ('anon'),('authenticated')) as roles(r)
 cross join (values ('public.store_entitlements'),('public.store_webhook_events')) as tables(t)
 where has_table_privilege(r,t,'SELECT,INSERT,UPDATE,DELETE')) as isolated
from methods
