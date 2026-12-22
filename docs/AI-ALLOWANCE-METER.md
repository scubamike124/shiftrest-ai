# AI allowance meter, saved dashboard cards, cache isolation

## Source of truth
`public.ai_remaining(user)` (migration `20261222000000_ai_reservations.sql`): rolling 24 h sum of
`coalesce(ai_log.allowance_units, total_tokens)` plus unexpired `ai_reservations` holds, against the cap
(admin/tester unlimited, active subscription 500,000, else `user_prefs.ai_daily_token_cap`, default 15,000).
The meter and the refusal time are read-only views of that. No limit, role, charge or migration changed.

## Server
- `src/lib/ai/allowance.ts` pure maths and wording. `allowance.server.ts` reads roles, subscription, cap,
  the 24 h `ai_log` rows and live holds with the service client, for the verified user only, and asks
  `ai_remaining` for the number shown. If `ai_remaining` cannot be called the same arithmetic is done from
  the tables; if the subscription lookup is locked down the cap is derived from `ai_remaining` itself.
- `getAIAllowanceFn` (POST, auth middleware, no caller-supplied user id).
- `nextFreeAt` = oldest still-counted usage row's `created_at` + 24 h; `nextFreeUnits` = what that row (and any
  row written in the same instant) frees. Holds are ignored for it: they are not rows, last at most 10 minutes
  and never mean "exhausted".
- The 429 `daily_limit` body adds `next_free_at`, `resets_at` (alias) and `next_free_units` when the lookup
  succeeds (1.5 s budget). Older clients ignore them; without them the old text is shown.

## Client
- Meter on Companion (re-read every 60 s while visible) and on Settings > Daily Companion.
- Re-reads after every `aiFetch` response (paid or refused; again at 6 s and 15 s for streamed replies),
  on app foreground (`visibilitychange`, `focus`), and on `online`. While a re-read is pending it says
  "checking" and shows no number.

## Saved dashboard cards (default: no automatic paid generation)
Each card keeps its last result per account in the per-user offline cache and shows it at once with
"Updated 3 h ago". Only Refresh requests a new one. A result is kept for up to 7 days; if the schedule
changed since, the card says so. **Optional once-a-day automatic generation was deliberately not built.**

## Cache isolation
Keys are `rpai:offline:v1:<scope>:<userId>`; each value also records its `uid` and is dropped if it does not
match. Sign-out purges every signed-in user's entries; sign-in (and app start with a known session) purges
every entry that is not the current user's. Malformed entries are ignored and removed.
