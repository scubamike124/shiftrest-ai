-- Retires 0002_store_entitlements at the owner's request (17 Dec 2026).
-- Both tables were empty when this ran. Restores has_active_subscription to
-- its previous definition (Stripe conditions only), removes the writer
-- function and closes the two tables to every app role.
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
  );
$$;

DROP FUNCTION IF EXISTS public.apply_store_entitlement(jsonb);

DROP POLICY IF EXISTS "Users can read their own store entitlements" ON public.store_entitlements;
REVOKE ALL ON public.store_entitlements FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.store_webhook_events FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.store_entitlements IS 'DEPRECATED: retired 17 Dec 2026 at the owner''s request; empty and closed to all app roles. Safe to drop.';
COMMENT ON TABLE public.store_webhook_events IS 'DEPRECATED: retired 17 Dec 2026 at the owner''s request; empty and closed to all app roles. Safe to drop.';