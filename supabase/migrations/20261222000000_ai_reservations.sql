-- Keep provider usage intact even if a request costs more than the last
-- available units. Only the customer debit is bounded by the sliding cap.
CREATE TABLE IF NOT EXISTS public.ai_reservations (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  units integer NOT NULL CHECK (units > 0),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes')
);
CREATE INDEX IF NOT EXISTS ai_reservations_user ON public.ai_reservations(user_id);
ALTER TABLE public.ai_reservations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ai_reservations FROM PUBLIC, anon, authenticated;
ALTER TABLE public.ai_log ADD COLUMN IF NOT EXISTS reservation_id uuid,
  ADD COLUMN IF NOT EXISTS allowance_units integer CHECK (allowance_units >= 0);
CREATE UNIQUE INDEX IF NOT EXISTS ai_log_reservation ON public.ai_log(reservation_id)
  WHERE reservation_id IS NOT NULL;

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

CREATE OR REPLACE FUNCTION public.has_ai_budget(_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT public.ai_remaining(_user_id)>0
$$;

CREATE OR REPLACE FUNCTION public.reserve_ai_budget(_user_id uuid, _id uuid, _units integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF _units IS NULL OR _units <= 0 OR _id IS NULL OR _user_id IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('voice:' || _user_id::text, 0));
  DELETE FROM public.ai_reservations WHERE user_id=_user_id AND expires_at < now() - interval '24 hours';
  IF public.ai_remaining(_user_id) < _units THEN
    -- A temporary hold is not proof of settled exhaustion. NULL fails closed
    -- with the existing retryable response, never an upgrade prompt.
    IF EXISTS (SELECT FROM public.ai_reservations WHERE user_id=_user_id AND expires_at>now())
      THEN RETURN NULL; END IF;
    RETURN false;
  END IF;
  IF EXISTS (SELECT FROM public.ai_log WHERE reservation_id=_id) THEN RETURN false; END IF;
  INSERT INTO public.ai_reservations(id,user_id,units) VALUES (_id,_user_id,_units)
    ON CONFLICT DO NOTHING;
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION public.release_ai_budget(_user_id uuid, _id uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  DELETE FROM public.ai_reservations WHERE id=_id AND user_id=_user_id
$$;

CREATE OR REPLACE FUNCTION public.settle_ai_budget() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('voice:' || NEW.user_id::text, 0));
  DELETE FROM public.ai_reservations WHERE id=NEW.reservation_id AND user_id=NEW.user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing AI reservation'; END IF;
  NEW.allowance_units := CASE WHEN NEW.status IN ('ok','partial')
    THEN least(public.ai_remaining(NEW.user_id),NEW.prompt_tokens + NEW.completion_tokens)
    ELSE 0 END;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS settle_ai_budget ON public.ai_log;
CREATE TRIGGER settle_ai_budget BEFORE INSERT ON public.ai_log FOR EACH ROW
  WHEN (NEW.reservation_id IS NOT NULL) EXECUTE FUNCTION public.settle_ai_budget();
REVOKE ALL ON FUNCTION public.ai_remaining(uuid), public.has_ai_budget(uuid),
  public.reserve_ai_budget(uuid,uuid,integer), public.release_ai_budget(uuid,uuid),
  public.settle_ai_budget() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.has_ai_budget(uuid), public.reserve_ai_budget(uuid,uuid,integer),
  public.release_ai_budget(uuid,uuid) TO service_role;
NOTIFY pgrst, 'reload schema';
