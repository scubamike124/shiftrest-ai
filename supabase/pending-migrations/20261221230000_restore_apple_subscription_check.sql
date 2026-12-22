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
    AND expires_at IS NOT NULL
    AND greatest(expires_at, coalesce(grace_expires_at, expires_at)) > now()
  );
$$;
