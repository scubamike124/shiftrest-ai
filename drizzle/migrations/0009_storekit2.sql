-- Drizzle supplies the transaction. Stop on any pre-existing live entitlement.
lock table public.store_entitlements, public.store_webhook_events in access exclusive mode;
do $precondition$
begin
  if exists (select 1 from public.store_entitlements where environment = 'live') then
    raise exception 'Review existing live Apple ownership before switching writers';
  end if;
end $precondition$;
alter table public.store_entitlements
  drop constraint store_entitlements_provider_check,
  add constraint store_entitlements_provider_check check (provider in ('revenuecat','storekit2')),
  add column apple_original text,
  add constraint apple_chain_owner unique(environment,apple_original),
  add constraint apple_chain_valid check ((provider='storekit2')=(apple_original is not null));
alter table public.store_webhook_events
  drop constraint store_webhook_events_provider_check,
  add constraint store_webhook_events_provider_check check (provider in ('revenuecat','storekit2'));

-- This cutover is mutually exclusive. A stale RevenueCat worker must not
-- overwrite a direct Apple snapshot. Reenable the old writer only on rollback.
revoke execute on function public.apply_store_entitlement(jsonb) from service_role;
create function public.apply_verified_apple_status(
  _uid uuid, _original text, _state jsonb, _event uuid
) returns boolean language plpgsql security definer set search_path='' as $$
declare
  prior public.store_entitlements%rowtype;
  moment timestamptz := (_state->>'snapshot_at')::timestamptz;
  active boolean := (_state->>'active')::boolean;
  expiry timestamptz := (_state->>'expires_at')::timestamptz;
  grace timestamptz := (_state->>'grace_expires_at')::timestamptz;
  product text := _state->>'product_id';
begin
  if _uid is null or _original is null or _original !~ '^[0-9]{1,32}$'
    or moment is null or moment > now()+interval '1 minute' or moment < now()-interval '10 minutes'
    or active is null or product is null or product not in ('restpilot_monthly','restpilot_annual')
    or (active and (expiry is null or greatest(expiry,grace)<=now())) then
    raise exception 'Invalid Apple status';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('storekit:'||_uid::text,0));
  if _event is not null then
    insert into public.store_webhook_events(event_id,provider,event_type)
      values('apple:'||_event::text,'storekit2','V2') on conflict do nothing;
    if not found then return false; end if;
  end if;
  select * into prior from public.store_entitlements where user_id=_uid and environment='live' for update;
  if found then
    if prior.provider <> 'storekit2' or prior.apple_original is distinct from _original then
      raise exception 'Subscription ownership review required';
    end if;
    if prior.snapshot_at >= moment then return false; end if;
  end if;
  insert into public.store_entitlements as cur
    (user_id,environment,provider,apple_original,store,product_id,plan,period_type,
     expires_at,grace_expires_at,will_renew,billing_issue,management_url,snapshot_at)
    values (_uid,'live','storekit2',_original,'app_store',product,
      case when product='restpilot_monthly' then 'monthly' else 'annual' end,
      _state->>'period_type',case when active then expiry end,case when active then grace end,
      active and coalesce((_state->>'will_renew')::boolean,false),
      coalesce((_state->>'billing_issue')::boolean,false),
      'https://apps.apple.com/account/subscriptions',moment)
    on conflict(user_id,environment) do update set
      product_id=excluded.product_id,plan=excluded.plan,period_type=excluded.period_type,
      expires_at=excluded.expires_at,grace_expires_at=excluded.grace_expires_at,
      will_renew=excluded.will_renew,billing_issue=excluded.billing_issue,
      snapshot_at=excluded.snapshot_at,updated_at=now()
    where cur.provider='storekit2' and cur.apple_original=_original and cur.snapshot_at<moment;
  return found;
end $$;
revoke all on function public.apply_verified_apple_status(uuid,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.apply_verified_apple_status(uuid,text,jsonb,uuid) to service_role;

notify pgrst, 'reload schema';
