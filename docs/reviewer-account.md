# App Review sign-in for RestPilot AI, prepared by White Glove (contract version 1)

White Glove (Amber HQ) asks this site for a fresh review sign-in and enters it at Apple. The owner sets no secret and never sees it.
Same contract as Valora Style; `tests/reviewer-account.test.mjs` and `tests/reviewer-account-sql.test.mjs` hold the site to it.

1. HQ stores a new random `requestId` and sends `POST /api/public/reviewer-account` with
   `{"v":1,"bundleId":"com.restpilotai.app","requestId":"…","at":"<ISO time>"}`. No secret, no redirect.
2. This site asks HQ's fixed address whether HQ sent it. Only HTTP 200 with `{"ok":true}` is a yes.
3. This site prepares the accounts and answers once: `{"v":1,"ok":true,"email":"app-review@amberoneai.com","password":"…","items":5}`.

Needs `docs/storekit/2026-12-25-premium.sql` and then `docs/storekit/2026-12-25-reviewer-account.sql` in the database. Until then the answer is `account_failed` and nothing changes.

## Two accounts, one password

Apple has one sign-in field and the 24 free hours run once, so one account cannot show both sides of them. Both accounts get the same new password.

| User name | What the reviewer sees |
| --- | --- |
| `app-review@amberoneai.com` (entered at Apple) | The 24 hours are not started: the note with "Start my 24 hours", then the AI companion. Both plans can be bought at any time. |
| `app-review-after@amberoneai.com` (named in the review notes) | The 24 hours are over: the AI companion is closed, the rest is free, and the plan screen offers both plans. |

Both have a confirmed address, five sample shifts, two weeks of made-up sleep, no subscription and no role. The introduction and the acknowledgements are not skipped or made up.
A purchase in Apple's sandbox runs out by itself; the plan screen is then back. Nobody has to reset anything during a review. A new set-up run resets both.

If a reviewer deletes one of the accounts or changes its password, the next set-up run makes it good again; the other account keeps working.

## Limits

5 calls per 10 minutes from one address and 25 a minute in all, counted before HQ is asked; one run per minute; `at` at most 5 minutes off. A limit that cannot be checked refuses.

## The addresses

The site sends them no email: no reset or sign-in link, no confirmation of a new address (`src/lib/review-address.ts`). The database function works for these two addresses and no other.

## After a failure

| Code | Is the earlier password still good? |
| --- | --- |
| `account_failed`, `too_slow` | Yes. |
| `password_failed` | Unknown: treat it as replaced. |
| `sign_in_failed` | No. Ask again with a new request. |
| any other | Yes. Nothing was changed. |

After any failure use a new `requestId`, and wait a minute after `busy` or a failure in the work itself. The password is never logged and never stored in readable form.
