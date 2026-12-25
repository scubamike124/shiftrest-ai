-- RestPilot: (A) Apple in-app subscriptions, recorded from what Apple signed (StoreKit 2, no third party), and
--            (B) 24 hours of free access, once per person.
--
-- NOT APPLIED. Applying it is a production change that needs the owner's approval. It can be run more than once.
-- Apply it BEFORE the new website is published: the website that is live today goes on exactly as it is, because
-- nothing below changes anyone's allowance until the new website has opened the first free window.
-- Undo: 2026-12-25-premium-rollback.sql in this folder.
--
-- (A) changes
--   new      public.apple_subscriptions        one row per Apple subscription: what Apple signed last, and whose it is
--   new      public.apple_record(...)          the only writer; called by the server after it checked Apple's signature
--   new      public.apple_refresh_entitlement  internal: keeps public.store_entitlements in step
--   widened  store_entitlements.provider       also allows 'storekit2'
--   closed   public.apply_store_entitlement    the writer for the RevenueCat plan that was never set up
--   changed  public.has_active_subscription    only its App Store part: a sandbox purchase now answers for 'sandbox'.
--                                              The Stripe part is word for word the one that is live today.
-- (B) changes
--   new      public.free_access_settings       the numbers, one row, in one place
--   new      public.free_access_windows        one row per account: its one window, or that it gets none
--   new      public.free_access_claims, free_access_secret, free_access_openings   who had a window, as one-way hashes
--   new      public.app_access(user)           THE rule: premium, free (24 hours running) or none
--   new      public.open_free_access(user, network), public.free_access_remember(user)
--   changed  public.ai_remaining(user)         follows app_access: Premium as today, the free window its own number, then 0
-- The Stripe table and every existing row stay as they are.

begin;
-- A busy table makes this stop cleanly instead of holding up customers; then simply run it again.
set local lock_timeout = '5s';

create table if not exists public.apple_subscriptions (
  -- 'live' is Apple's Production; 'sandbox' is TestFlight, App Review and Apple's sandbox testers. Both words come from
  -- inside the text Apple signed, never from the caller.
  environment text not null check (environment in ('live', 'sandbox')),
  original_transaction_id text not null check (original_transaction_id ~ '^[0-9]{1,32}$'),
  -- The one RestPilot account this subscription opens Premium for. When that account is deleted the purchase stays on
  -- record without an owner, so its buyer can link it to a new account.
  user_id uuid references auth.users (id) on delete set null,
  -- The account the app named to Apple with the newest purchase (Apple's appAccountToken); empty when it is gone.
  account_token uuid references auth.users (id) on delete set null,
  product_id text not null check (product_id in ('restpilot_monthly', 'restpilot_annual')),
  transaction_id text not null,
  purchased_at timestamptz not null,
  expires_at timestamptz not null,
  -- Refunded, or taken back by Apple.
  revoked_at timestamptz,
  transaction_signed_at timestamptz not null,
  -- From Apple's signed renewal information; null until Apple sent one.
  auto_renew boolean,
  grace_until timestamptz,
  billing_retry boolean not null default false,
  renewal_signed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (environment, original_transaction_id)
);
create index if not exists apple_subscriptions_user on public.apple_subscriptions (user_id) where user_id is not null;

-- The server reads; nobody writes except the function below. Browsers reach nothing.
alter table public.apple_subscriptions enable row level security;
revoke all on public.apple_subscriptions from public, anon, authenticated, service_role;
grant select on public.apple_subscriptions to service_role;
comment on table public.apple_subscriptions is 'Apple subscriptions as Apple signed them, and the account each belongs to. Server only.';

alter table public.store_entitlements drop constraint if exists store_entitlements_provider_check;
alter table public.store_entitlements add constraint store_entitlements_provider_check
  check (provider in ('revenuecat', 'storekit2'));

-- Writes the one row the rest of the app reads: the best of this account's Apple subscriptions, or none.
create or replace function public.apple_refresh_entitlement(_user uuid, _environment text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  best public.apple_subscriptions%rowtype;
  ends timestamptz;
  grace timestamptz;
begin
  if _user is null then return; end if;
  perform pg_advisory_xact_lock(hashtextextended('apple-account:' || _environment || ':' || _user::text, 0));
  select * into best from public.apple_subscriptions s
   where s.user_id = _user and s.environment = _environment
   order by (s.revoked_at is null) desc, greatest(s.expires_at, s.grace_until) desc, s.original_transaction_id
   limit 1;
  if not found then
    delete from public.store_entitlements e
     where e.user_id = _user and e.environment = _environment and e.provider = 'storekit2';
    return;
  end if;
  if best.revoked_at is null then
    ends := best.expires_at;
    grace := case when best.grace_until > best.expires_at then best.grace_until end;
    if _environment = 'sandbox' then
      -- Apple's test subscriptions last minutes, or a day in TestFlight. Whatever a test purchase says, it never
      -- counts for more than a week.
      ends := least(ends, best.purchased_at + interval '7 days');
      grace := case when grace is not null then least(grace, best.purchased_at + interval '7 days') end;
    end if;
  end if;
  insert into public.store_entitlements as e (user_id, environment, provider, store, product_id, plan, period_type,
    expires_at, grace_expires_at, will_renew, billing_issue, management_url, snapshot_at, updated_at)
  values (_user, _environment, 'storekit2', 'app_store', best.product_id,
    case best.product_id when 'restpilot_annual' then 'annual' else 'monthly' end, 'normal',
    ends, grace, best.revoked_at is null and coalesce(best.auto_renew, true),
    best.revoked_at is null and best.billing_retry, 'https://apps.apple.com/account/subscriptions', now(), now())
  on conflict (user_id, environment) do update set
    provider = excluded.provider, store = excluded.store, product_id = excluded.product_id, plan = excluded.plan,
    period_type = excluded.period_type, expires_at = excluded.expires_at, grace_expires_at = excluded.grace_expires_at,
    will_renew = excluded.will_renew, billing_issue = excluded.billing_issue,
    management_url = excluded.management_url, snapshot_at = excluded.snapshot_at, updated_at = excluded.updated_at;
end $$;
revoke all on function public.apple_refresh_entitlement(uuid, text) from public, anon, authenticated, service_role;

-- Records one signed transaction, with the signed renewal information if there is any. Safe to repeat and in any order:
--   * the billing period bought later wins; for the same period the text signed later wins (a refund, a reversed refund);
--   * renewal information is ordered by its own signing time.
-- Whose it is:
--   1. the account the app named to Apple with the newest purchase, if that account exists;
--   2. otherwise the account it already belongs to;
--   3. otherwise the signed-in account that presents it (_claimant).
-- So one subscription never opens two accounts, and presenting it from another account moves nothing.
-- Returns 'mine' or 'other' for the claimant, 'none' when nobody owns it or nobody asked.
create or replace function public.apple_record(_transaction jsonb, _renewal jsonb default null, _claimant uuid default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  env text := _transaction->>'environment';
  original text := _transaction->>'original_transaction_id';
  current_row public.apple_subscriptions%rowtype;
  before uuid;
  owner uuid;
  account uuid;
begin
  if env is null or env not in ('live', 'sandbox') or original is null
     or (_transaction->>'signed_at') is null or (_transaction->>'purchased_at') is null
     or (_transaction->>'expires_at') is null then
    raise exception 'invalid apple transaction';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('apple:' || env || ':' || original, 0));
  select s.user_id into before from public.apple_subscriptions s
   where s.environment = env and s.original_transaction_id = original;

  insert into public.apple_subscriptions as s (environment, original_transaction_id, account_token, product_id,
    transaction_id, purchased_at, expires_at, revoked_at, transaction_signed_at)
  values (env, original, (select u.id from auth.users u where u.id = nullif(_transaction->>'account_token', '')::uuid), _transaction->>'product_id',
    _transaction->>'transaction_id',
    (_transaction->>'purchased_at')::timestamptz, (_transaction->>'expires_at')::timestamptz,
    (_transaction->>'revoked_at')::timestamptz, (_transaction->>'signed_at')::timestamptz)
  on conflict (environment, original_transaction_id) do update set
    account_token = excluded.account_token, product_id = excluded.product_id,
    transaction_id = excluded.transaction_id, purchased_at = excluded.purchased_at, expires_at = excluded.expires_at,
    revoked_at = excluded.revoked_at, transaction_signed_at = excluded.transaction_signed_at, updated_at = now()
  where (s.purchased_at, s.transaction_signed_at) <= (excluded.purchased_at, excluded.transaction_signed_at);

  if _renewal is not null and _renewal->>'original_transaction_id' = original and _renewal->>'environment' = env then
    update public.apple_subscriptions s set
      auto_renew = (_renewal->>'auto_renew')::boolean, grace_until = (_renewal->>'grace_until')::timestamptz,
      billing_retry = coalesce((_renewal->>'billing_retry')::boolean, false),
      renewal_signed_at = (_renewal->>'signed_at')::timestamptz, updated_at = now()
    where s.environment = env and s.original_transaction_id = original
      and (s.renewal_signed_at is null or s.renewal_signed_at <= (_renewal->>'signed_at')::timestamptz);
  end if;

  select * into current_row from public.apple_subscriptions s
   where s.environment = env and s.original_transaction_id = original;
  owner := coalesce(current_row.account_token, current_row.user_id);
  if owner is null then select u.id into owner from auth.users u where u.id = _claimant; end if;
  if owner is distinct from current_row.user_id then
    update public.apple_subscriptions s set user_id = owner, updated_at = now()
     where s.environment = env and s.original_transaction_id = original;
  end if;

  -- The account that had it and the one that has it, always in the same order, so two calls cannot wait for each other.
  for account in select distinct a.id from unnest(array[before, owner]) as a (id) where a.id is not null order by a.id loop
    perform public.apple_refresh_entitlement(account, env);
  end loop;
  return case when _claimant is null or owner is null then 'none' when owner = _claimant then 'mine' else 'other' end;
end $$;
revoke all on function public.apple_record(jsonb, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.apple_record(jsonb, jsonb, uuid) to service_role;

-- One writer only. This one belonged to RevenueCat, which is not used.
do $$ begin
  if to_regprocedure('public.apply_store_entitlement(jsonb)') is not null then
    revoke execute on function public.apply_store_entitlement(jsonb) from service_role;
  end if;
end $$;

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
    -- 'live' is answered by real purchases only. 'sandbox' is answered by purchases Apple signed in its sandbox, which
    -- only TestFlight, App Review and Apple's sandbox testers can make; an App Store customer never has one.
    SELECT 1 FROM public.store_entitlements
    WHERE user_id = user_uuid
    AND environment = check_env
    AND store = 'app_store' AND product_id IS NOT NULL
    AND expires_at IS NOT NULL
    AND greatest(expires_at, coalesce(grace_expires_at, expires_at)) > now()
  );
$$;

-- =====================================================================================================================
-- (B) 24 hours of free access, once per person. No payment details, no purchase, nothing renews.

-- The numbers. To change one:  update public.free_access_settings set ai_units = 40000;
create table if not exists public.free_access_settings (
  only_row boolean primary key default true check (only_row),
  -- AI allowance for the whole 24 hours, in the units ai_log counts (1 million units are valued at 20 USD).
  ai_units integer not null default 30000 check (ai_units >= 0),
  -- How many windows may open in one day: from one network, and for everyone together. The second number times the cost
  -- of one free customer is the most the free access can cost in a day.
  openings_per_network integer not null default 25 check (openings_per_network >= 0),
  openings_per_day integer not null default 100 check (openings_per_day >= 0)
);
insert into public.free_access_settings (only_row) values (true) on conflict (only_row) do nothing;

-- One row per account, written once. started_at empty: decided, and this account gets none (the same person had one).
create table if not exists public.free_access_windows (
  user_id uuid primary key references auth.users (id) on delete cascade,
  decided_at timestamptz not null default now(),
  started_at timestamptz,
  ends_at timestamptz,
  constraint free_access_windows_24_hours check (
    (started_at is null and ends_at is null)
    or (started_at is not null and ends_at is not null and ends_at = started_at + interval '24 hours'))
);

-- Who has had a window: salted one-way hashes of the address and of the Google or Apple identity. No address, no
-- account id, so a row leads back to nobody. It stays when an account is deleted, for 24 months.
create table if not exists public.free_access_claims (
  claim_hash text primary key,
  kind text not null check (kind in ('email', 'provider')),
  claimed_on date not null default current_date
);
-- The salt is made here, from the database's cryptographic random source. No function returns it, no API role reads it.
create table if not exists public.free_access_secret (
  only_row boolean primary key default true check (only_row),
  salt bytea not null
);
insert into public.free_access_secret (only_row, salt)
values (true, sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')))
on conflict (only_row) do nothing;
-- How many windows opened on a day, per network ('' is everyone; '80%' and '100%' mark
-- that the owner was told on that day). The network is a hash that changes daily; two days are kept.
create table if not exists public.free_access_openings (
  day date not null,
  network text not null,
  opened integer not null default 0,
  primary key (day, network)
);

do $$ declare t text; begin
  foreach t in array array['free_access_settings', 'free_access_windows', 'free_access_claims', 'free_access_secret',
                           'free_access_openings'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end $$;
-- Only for the customer's data export and for support.
grant select on public.free_access_windows to service_role;

-- Written once, for every role: not even the server can restart, move or extend a window.
create or replace function public.free_access_write_once() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'the free access of an account is decided once' using errcode = '42501';
end $$;
revoke all on function public.free_access_write_once() from public, anon, authenticated;
drop trigger if exists free_access_write_once on public.free_access_windows;
create trigger free_access_write_once before update on public.free_access_windows
  for each row execute function public.free_access_write_once();

-- One address per person as far as an address can tell: lower case, the "+tag" removed, and for Gmail the dots removed.
create or replace function public.free_access_normal_email(_email text) returns text
language sql immutable set search_path = '' as $$
  select case
    when y.e !~ '^[^@]+@[^@]+$' then y.e
    else (case when y.d in ('gmail.com', 'googlemail.com')
               then coalesce(nullif(replace(split_part(y.l, '+', 1), '.', ''), ''), y.l)
               else coalesce(nullif(split_part(y.l, '+', 1), ''), y.l) end)
         || '@' || (case when y.d = 'googlemail.com' then 'gmail.com' else y.d end)
  end
  from (select x.e, split_part(x.e, '@', 1) as l, split_part(x.e, '@', 2) as d
          from (select lower(btrim(coalesce(_email, ''))) as e) as x) as y;
$$;
revoke execute on function public.free_access_normal_email(text) from public, anon, authenticated, service_role;

-- The hashes that stand for one account: its address, and what Google or Apple call the person (their "subject").
create or replace function public.free_access_hashes(_user_id uuid)
returns table (claim_hash text, kind text)
language plpgsql security definer set search_path = '' as $$
declare
  _salt bytea;
  _email text;
  _row jsonb;
  _provider text;
  _subject text;
  _values text[] := '{}';
  _kinds text[] := '{}';
  _i int;
begin
  select s.salt into _salt from public.free_access_secret as s limit 1;
  if _salt is null then raise exception 'free access salt is missing'; end if;

  select u.email::text into _email from auth.users as u where u.id = _user_id;
  if coalesce(btrim(_email), '') <> '' then
    _values := _values || public.free_access_normal_email(_email);
    _kinds := _kinds || 'email'::text;
  end if;

  -- Read as JSON so that a column Supabase renames or adds cannot break this. If the table cannot be read at all, the address still counts.
  begin
    for _row in select to_jsonb(i) from auth.identities as i where i.user_id = _user_id loop
      _provider := lower(coalesce(_row ->> 'provider', ''));
      if _provider not in ('', 'email', 'phone') then
        _subject := coalesce(nullif(_row ->> 'provider_id', ''), nullif(_row -> 'identity_data' ->> 'sub', ''));
        if _subject is not null then
          _values := _values || (_provider || ':' || _subject);
          _kinds := _kinds || 'provider'::text;
        end if;
      end if;
      if coalesce(btrim(_row -> 'identity_data' ->> 'email'), '') <> '' then
        _values := _values || public.free_access_normal_email(_row -> 'identity_data' ->> 'email');
        _kinds := _kinds || 'email'::text;
      end if;
    end loop;
  exception when undefined_table or undefined_column or insufficient_privilege then
    raise warning '[free-access] sign-in identities could not be read (%), only the address is checked', sqlerrm;
  end;

  for _i in 1 .. coalesce(array_length(_values, 1), 0) loop
    claim_hash := encode(sha256(_salt || convert_to(_kinds[_i] || ':' || _values[_i], 'UTF8')), 'hex');
    kind := _kinds[_i];
    return next;
  end loop;
end;
$$;
revoke execute on function public.free_access_hashes(uuid) from public, anon, authenticated, service_role;

-- THE rule: what this account may use now. Every reader asks here; change it here.
--   premium            a paid subscription (Stripe or Apple), or the admin or tester role
--   premium/personal   a daily allowance the owner raised by hand for this account (user_prefs.ai_daily_token_cap above
--                      15000). 60000 is not one: it was the column's default until June 2026, for everyone.
--   free               the one 24-hour window is running
--   none/not_started   it has not been opened yet
--   none/ended         it is over
--   none/used_before   the same person had one with another account
create or replace function public.app_access(_user_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  w public.free_access_windows%rowtype;
begin
  if public.has_role(_user_id, 'admin') or public.has_role(_user_id, 'tester')
     or public.has_active_subscription(_user_id, 'live') or public.has_active_subscription(_user_id, 'sandbox') then
    return jsonb_build_object('state', 'premium', 'server_now', now());
  end if;
  if exists (select 1 from public.user_prefs p
              where p.user_id = _user_id and p.ai_daily_token_cap > 15000 and p.ai_daily_token_cap <> 60000) then
    return jsonb_build_object('state', 'premium', 'reason', 'personal', 'server_now', now());
  end if;
  select * into w from public.free_access_windows f where f.user_id = _user_id;
  return jsonb_build_object(
    'state', case when w.ends_at > now() then 'free' else 'none' end,
    'reason', case when w.user_id is null then 'not_started' when w.started_at is null then 'used_before'
                   when w.ends_at <= now() then 'ended' end,
    'started_at', w.started_at, 'ends_at', w.ends_at, 'server_now', now());
end $$;
revoke all on function public.app_access(uuid) from public, anon, authenticated;
grant execute on function public.app_access(uuid) to service_role;

-- 80 or 100 when that share of today's windows is used and the owner has not been told today; otherwise null.
create or replace function public.free_access_alert() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  share integer;
begin
  select case when o.opened >= s.openings_per_day then 100 when o.opened >= 0.8 * s.openings_per_day then 80 end into share
    from public.free_access_settings s, public.free_access_openings o where o.day = current_date and o.network = '';
  if share is null then return null; end if;
  insert into public.free_access_openings (day, network) values (current_date, share || '%') on conflict do nothing;
  return case when found then share end;
end $$;
revoke all on function public.free_access_alert() from public, anon, authenticated, service_role;

-- Opens the account's one window and answers as app_access does. Called only when the customer has read the welcome note
-- and starts it. The start is this database's clock. A second or parallel call finds the decision made.
-- Extra answers: 'unconfirmed' (address not confirmed yet) and 'paused' (a daily ceiling is reached); neither decides
-- anything, so the customer can start later. 'alert' (80 or 100) asks the server to tell the owner.
create or replace function public.open_free_access(_user_id uuid, _network text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  answer jsonb;
  numbers public.free_access_settings%rowtype;
  net text;
  confirmed boolean;
  h record;
  added integer;
  seen integer := 0;
  known integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('free-access:' || _user_id::text, 0));
  answer := public.app_access(_user_id);
  if answer->>'state' <> 'none' or answer->>'reason' <> 'not_started' then return answer; end if;
  select u.email_confirmed_at is not null into confirmed from auth.users u where u.id = _user_id;
  if confirmed is distinct from true then return answer || '{"reason":"unconfirmed"}'; end if;

  -- Everyone who opens a window waits here for each other: the ceilings stay exact, and it takes milliseconds.
  perform pg_advisory_xact_lock(hashtextextended('free-access-openings', 0));
  delete from public.free_access_openings o where o.day < current_date - 1;
  select * into numbers from public.free_access_settings;
  if coalesce(btrim(_network), '') <> '' then
    net := btrim(_network);
    begin -- One IPv6 customer holds a whole /64.
      if family(net::inet) = 6 then net := network(set_masklen(net::inet, 64))::text; end if;
    exception when others then null; end;
    select encode(sha256(s.salt || convert_to('network:' || current_date || ':' || net, 'UTF8')), 'hex')
      into net from public.free_access_secret s;
  end if;
  if coalesce((select o.opened from public.free_access_openings o where o.day = current_date and o.network = ''), 0)
       >= coalesce(numbers.openings_per_day, 0)
     or (net is not null and coalesce((select o.opened from public.free_access_openings o
           where o.day = current_date and o.network = net), 0) >= numbers.openings_per_network) then
    return answer || jsonb_build_object('reason', 'paused', 'alert', public.free_access_alert());
  end if;

  delete from public.free_access_claims c where c.claimed_on < current_date - interval '24 months';
  for h in select distinct x.claim_hash, x.kind from public.free_access_hashes(_user_id) x order by x.claim_hash loop
    insert into public.free_access_claims (claim_hash, kind) values (h.claim_hash, h.kind) on conflict (claim_hash) do nothing;
    get diagnostics added = row_count;
    seen := seen + 1;
    if added = 0 then known := known + 1; end if;
  end loop;
  -- Known by nothing at all: cannot be told apart from anyone, so nothing is decided.
  if seen = 0 then return answer || '{"reason":"unconfirmed"}'; end if;

  if known > 0 then
    insert into public.free_access_windows (user_id) values (_user_id);
  else
    insert into public.free_access_windows (user_id, started_at, ends_at)
    values (_user_id, now(), now() + interval '24 hours');
    insert into public.free_access_openings as o (day, network, opened)
      select current_date, n.network, 1 from unnest(array['', net]) as n (network) where n.network is not null
      on conflict (day, network) do update set opened = o.opened + 1;
  end if;
  return public.app_access(_user_id) || jsonb_build_object('alert', public.free_access_alert());
end $$;
revoke all on function public.open_free_access(uuid, text) from public, anon, authenticated;
grant execute on function public.open_free_access(uuid, text) to service_role;

-- Just before an account is deleted: remembers what it is known by today (the address may have changed since the window
-- began), so deleting the account and registering again brings no second window. Nothing for an account without one.
create or replace function public.free_access_remember(_user_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.free_access_windows w where w.user_id = _user_id) then
    insert into public.free_access_claims (claim_hash, kind)
      select distinct x.claim_hash, x.kind from public.free_access_hashes(_user_id) x order by x.claim_hash
      on conflict (claim_hash) do nothing;
  end if;
end $$;
revoke all on function public.free_access_remember(uuid) from public, anon, authenticated;
grant execute on function public.free_access_remember(uuid) to service_role;

-- As it is today, except for accounts that are not Premium: the window's own allowance, counted from its start, and
-- nothing before or after it. Until the new website has opened the first window of all, everyone keeps the daily
-- allowance of today, so applying this file changes nothing for the website that is live.
create or replace function public.ai_remaining(_user_id uuid) returns bigint
language plpgsql stable security definer set search_path = '' as $$
declare
  cap bigint;
  since timestamptz := now() - interval '24 hours';
  access jsonb;
begin
  if public.has_role(_user_id,'admin') or public.has_role(_user_id,'tester') then
    return 9223372036854775807;
  end if;
  access := public.app_access(_user_id);
  if access->>'state' = 'premium' and access->>'reason' is null then
    cap := 500000;
  elsif access->>'reason' = 'personal' or not exists (select 1 from public.free_access_windows) then
    cap := coalesce((select ai_daily_token_cap from public.user_prefs where user_id=_user_id),15000);
  elsif access->>'state' = 'free' then
    cap := (select ai_units from public.free_access_settings);
    since := (access->>'started_at')::timestamptz;
  else
    return 0;
  end if;
  return greatest(0, coalesce(cap, 0) -
    (select coalesce(sum(coalesce(allowance_units,total_tokens)),0) from public.ai_log
       where user_id=_user_id and created_at > since) -
    (select coalesce(sum(units),0) from public.ai_reservations
       where user_id=_user_id and expires_at > now()));
end $$;
revoke all on function public.ai_remaining(uuid) from public, anon, authenticated;

commit;
notify pgrst, 'reload schema';
