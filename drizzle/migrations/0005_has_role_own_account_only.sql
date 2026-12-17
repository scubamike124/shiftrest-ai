-- A signed-in or signed-out caller may only ask about their own account.
-- The backend (service role) and the database itself are unaffected, so the
-- ops_alert policy (has_role(auth.uid(), 'admin')) and has_ai_budget keep working.
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role)
    AND (
      coalesce((SELECT auth.role()), '') NOT IN ('authenticated', 'anon')
      OR _user_id = (SELECT auth.uid())
    );
$$;