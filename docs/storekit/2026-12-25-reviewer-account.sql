-- RestPilot: the two accounts of Apple's App Review, emptied and filled with made-up shifts and sleep.
--
-- NOT APPLIED. Applying it is a production change that needs the owner's approval. It can be run more than once.
-- Apply it AFTER 2026-12-25-premium.sql, which holds the free access it resets.
-- Undo: drop function public.reviewer_account_reset(text);
--
-- Called only by the website's own /api/public/reviewer-account (docs/reviewer-account.md), when White Glove prepares a
-- review. It works for these two addresses and for nobody else, so it cannot give a customer a second free period.
--   app-review@amberoneai.com        the 24 hours are not started: the reviewer starts them with the button
--   app-review-after@amberoneai.com  the 24 hours are over
-- Neither has a subscription or a role. Everything happens in one transaction, or nothing does.

begin;
-- A busy table makes this stop cleanly instead of holding up customers; then simply run it again.
set local lock_timeout = '5s';

-- Returns the account's id, or null when there is no account with this address yet.
create or replace function public.reviewer_account_reset(_email text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  _id uuid;
  t text;
begin
  if _email is null or _email not in ('app-review@amberoneai.com', 'app-review-after@amberoneai.com') then
    raise exception 'not a review account' using errcode = '42501';
  end if;
  select u.id into _id from auth.users u where lower(u.email) = _email;
  if _id is null then return null; end if;
  perform pg_advisory_xact_lock(hashtextextended('reviewer-account:' || _email, 0));

  -- Who had the free hours before: forgotten for this address only.
  delete from public.free_access_claims c using public.free_access_hashes(_id) h where c.claim_hash = h.claim_hash;
  -- Everything the account holds, roles and test purchases included.
  for t in
    select c.table_name from information_schema.columns c
      join information_schema.tables b on b.table_schema = c.table_schema and b.table_name = c.table_name
     where c.table_schema = 'public' and c.column_name = 'user_id' and c.udt_name = 'uuid' and b.table_type = 'BASE TABLE'
  loop
    execute format('delete from public.%I where user_id = $1', t) using _id;
  end loop;
  delete from public.profiles p where p.id = _id;
  insert into public.profiles (id, email, display_name) values (_id, _email, 'App Review');

  -- Three night shifts and two day shifts a week, in New York. Not marked as introduced: the reviewer sees the
  -- introduction and gives the acknowledgements, as every new customer does.
  insert into public.user_prefs (user_id, lat, lon, location_label, preferred_name, sleep_hours, home_tz, current_tz)
  values (_id, 40.7128, -74.006, 'New York, New York', 'Alex', 8, 'America/New_York', 'America/New_York');
  insert into public.shifts (user_id, day, week_index, start_min, end_min, title) values
    (_id, 0, 0, 1140, 420, 'Night shift (sample)'), (_id, 1, 0, 1140, 420, 'Night shift (sample)'),
    (_id, 2, 0, 1140, 420, 'Night shift (sample)'), (_id, 5, 0, 420, 900, 'Day shift (sample)'),
    (_id, 6, 0, 420, 900, 'Day shift (sample)');
  -- Two weeks of made-up sleep, 6 to 8 hours. The table knows only the two wearables of earlier customers as a source.
  insert into public.wearable_readings (user_id, provider, date, sleep_duration_min, sleep_efficiency, resting_hr, hrv_ms, raw)
  select _id, 'oura', current_date - n, 360 + (n * 37) % 120, 84 + (n * 5) % 10, 54 + (n * 3) % 6, 48 + (n * 7) % 14,
         '{"sample": true}'::jsonb
    from generate_series(0, 13) as n;

  if _email = 'app-review-after@amberoneai.com' then
    insert into public.free_access_windows (user_id, decided_at, started_at, ends_at)
    values (_id, now() - interval '2 days', now() - interval '2 days', now() - interval '1 day');
  end if;
  return _id;
end $$;
revoke all on function public.reviewer_account_reset(text) from public, anon, authenticated;
grant execute on function public.reviewer_account_reset(text) to service_role;

commit;
notify pgrst, 'reload schema';
