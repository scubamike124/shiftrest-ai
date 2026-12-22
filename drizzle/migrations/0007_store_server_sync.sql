-- Restore backend reconciliation on the existing, retired 0002 tables.
-- No browser grants, product activation, backfill or checkout changes.
REVOKE ALL ON public.store_entitlements, public.store_webhook_events
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.store_entitlements TO service_role;
GRANT SELECT, INSERT ON public.store_webhook_events TO service_role;
COMMENT ON TABLE public.store_entitlements IS 'Verified server-side App Store snapshots. No client access.';
COMMENT ON TABLE public.store_webhook_events IS 'Backend webhook deduplication. No client access.';

create or replace function public.apply_store_entitlement(_snapshot jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  uid uuid;
  env text := _snapshot->>'environment';
  written integer;
begin
  if _snapshot is null or jsonb_typeof(_snapshot) <> 'object'
     or env is null or env not in ('live','sandbox')
     or nullif(_snapshot->>'snapshot_at','') is null
     or (_snapshot->>'user_id') is null
     or (_snapshot->>'user_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception 'invalid store entitlement snapshot';
  end if;
  uid := (_snapshot->>'user_id')::uuid;
  -- RevenueCat aliases can name an account that has since been deleted.
  -- Nothing to grant; acknowledge instead of failing every retry.
  if not exists (select 1 from auth.users where id = uid) then
    return false;
  end if;
  insert into public.store_entitlements as cur (user_id, environment, store, product_id, plan,
    period_type, expires_at, grace_expires_at, will_renew, billing_issue, management_url, snapshot_at)
  values (uid, env, _snapshot->>'store', _snapshot->>'product_id', _snapshot->>'plan',
    _snapshot->>'period_type', (_snapshot->>'expires_at')::timestamptz,
    (_snapshot->>'grace_expires_at')::timestamptz,
    coalesce((_snapshot->>'will_renew')::boolean, false),
    coalesce((_snapshot->>'billing_issue')::boolean, false),
    _snapshot->>'management_url', (_snapshot->>'snapshot_at')::timestamptz)
  on conflict (user_id, environment) do update set
    store = excluded.store, product_id = excluded.product_id, plan = excluded.plan,
    period_type = excluded.period_type, expires_at = excluded.expires_at,
    grace_expires_at = excluded.grace_expires_at, will_renew = excluded.will_renew,
    billing_issue = excluded.billing_issue, management_url = excluded.management_url,
    snapshot_at = excluded.snapshot_at, updated_at = now()
  where cur.snapshot_at <= excluded.snapshot_at;
  get diagnostics written = row_count;
  return written > 0;
end; $$;
revoke all on function public.apply_store_entitlement(jsonb) from public, anon, authenticated;
grant execute on function public.apply_store_entitlement(jsonb) to service_role;
-- For installations with public.store_entitlements already installed and a
-- Stripe-only subscription check. Preserve the existing signature and grants.
CREATE OR REPLACE FUNCTION public.has_active_subscription(
  user_uuid uuid,
  check_env text DEFAULT 'live'
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.subscriptions
    WHERE user_id = user_uuid
    AND environment = check_env
    AND (
      (status IN ('active', 'trialing') AND (current_period_end IS NULL OR current_period_end > now()))
      OR (status = 'canceled' AND current_period_end IS NOT NULL AND current_period_end > now())
      OR (status = 'lifetime')
    )
  ) OR EXISTS (
    SELECT 1 FROM public.store_entitlements
    WHERE user_id = user_uuid
    AND environment = check_env
    -- Only verified live App Store products affect production allowance.
    -- A TestFlight sandbox snapshot must never raise the customer cap.
    AND check_env = 'live' AND store = 'app_store' AND product_id IS NOT NULL
    AND expires_at IS NOT NULL
    AND greatest(expires_at, coalesce(grace_expires_at, expires_at)) > now()
  );
$$;
NOTIFY pgrst, 'reload schema';
