-- Undoes 2026-12-25-premium.sql. It can be run more than once.
--
-- No purchase record is deleted: apple_subscriptions stays, closed to everyone, so applying the change again continues
-- where it stopped. A live Apple subscriber keeps Premium until the period already recorded ends; after that, renewals
-- are no longer written. So do not run this while people pay through Apple unless a replacement is ready.
-- Free access: everyone goes back to the daily allowance of before. Who had a window stays on record, closed to
-- everyone, so applying the change again gives nobody a second one.
--
-- What still differs from the database of before, on purpose:
--   * the tables apple_subscriptions and free_access_settings, _windows, _claims, _secret and _openings stay, closed to
--     every API role, with their rows (and the small trigger function that keeps a window from being changed);
--   * store_entitlements.provider still allows 'storekit2', and rows written by a purchase stay until they expire.
-- Every function that existed before is word for word the old one, with the old rights.

begin;
-- A busy table makes this stop cleanly instead of holding up customers; then simply run it again.
set local lock_timeout = '5s';

drop function if exists public.apple_record(jsonb, jsonb, uuid);
drop function if exists public.apple_refresh_entitlement(uuid, text);
do $$ begin
  if to_regclass('public.apple_subscriptions') is not null then
    revoke all on public.apple_subscriptions from public, anon, authenticated, service_role;
  end if;
  if to_regprocedure('public.apply_store_entitlement(jsonb)') is not null then
    grant execute on function public.apply_store_entitlement(jsonb) to service_role;
  end if;
end $$;

-- As in drizzle/migrations/0007_store_server_sync.sql.
create or replace function public.has_active_subscription(user_uuid uuid, check_env text default 'live')
returns boolean language sql security definer set search_path = public as $$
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

-- As in supabase/migrations/20261222000000_ai_reservations.sql.
CREATE OR REPLACE FUNCTION public.ai_remaining(_user_id uuid) RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE cap bigint;
BEGIN
  IF public.has_role(_user_id,'admin') OR public.has_role(_user_id,'tester') THEN
    RETURN 9223372036854775807;
  END IF;
  IF public.has_active_subscription(_user_id,'live') OR public.has_active_subscription(_user_id,'sandbox') THEN
    cap := 500000;
  ELSE
    cap := coalesce((SELECT ai_daily_token_cap FROM public.user_prefs WHERE user_id=_user_id),15000);
  END IF;
  RETURN greatest(0, cap -
    (SELECT coalesce(sum(coalesce(allowance_units,total_tokens)),0) FROM public.ai_log
       WHERE user_id=_user_id AND created_at > now() - interval '24 hours') -
    (SELECT coalesce(sum(units),0) FROM public.ai_reservations
       WHERE user_id=_user_id AND expires_at > now()));
END $$;
revoke all on function public.ai_remaining(uuid) from public, anon, authenticated;
drop function if exists public.open_free_access(uuid, text);
drop function if exists public.free_access_remember(uuid);
drop function if exists public.free_access_alert();
drop function if exists public.app_access(uuid);
drop function if exists public.free_access_hashes(uuid);
drop function if exists public.free_access_normal_email(text);

commit;
notify pgrst, 'reload schema';
