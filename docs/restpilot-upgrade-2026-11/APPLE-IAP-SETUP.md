# Apple subscriptions and the free 24 hours: set-up

Apple's StoreKit 2 directly, no third party. No secret and no key is needed: the server checks Apple's signature against
Apple's public root certificate, which is pinned in `src/lib/entitlements/apple-jws.ts`.

## 1. Order

1. Apply `docs/storekit/2026-12-25-premium.sql` to the live database (whole file, one transaction, may be repeated).
   The website that is live goes on as it is: allowances change only when the new website opens the first free window.
2. Publish the website.
3. App Store Connect, app 6849996668: subscription group "RestPilot Premium" with `restpilot_monthly` (USD 7.99, 1 month)
   and `restpilot_annual` (USD 49.99, 1 year). No introductory offer, no family sharing.
4. App Store Connect, App Information, App Store Server Notifications: version 2, production and sandbox both
   `https://restpilotai.com/api/public/app-store/notifications`. Then "Send test notification": the answer is 200.
5. A TestFlight or App Review purchase opens Premium for the account that bought it.

If the website is published before step 1, purchases stay hidden, nobody can start the free 24 hours, and the daily
allowance of before goes on.

## 2. Production and sandbox

Apple writes the environment inside the signed text; nobody else can choose it. A sandbox purchase can only be made in
TestFlight, by App Review or by a sandbox tester of our own team. The App Store version always buys in production. Sandbox
purchases are stored as `sandbox`, count for a week at most, never change a `live` record and never stop a website checkout.

## 3. Switches (optional server settings; nothing has to be set)

- `IAP_HONOR_SANDBOX=false`: sandbox purchases no longer count on the screens or when reported. App Review then cannot buy.
- `IAP_ENABLED=false`: the app offers no purchases, new ones are not recorded. **Not while people pay through Apple**: their
  renewals would not be recorded, and Premium would end with the period already on record.

## 4. The numbers of the free 24 hours

One row in the database; a change counts at once:

```sql
select * from public.free_access_settings;
update public.free_access_settings set ai_units = 30000, openings_per_network = 100, openings_per_day = 500;
```

The rule itself (who is premium, free or none) is one function, `public.app_access`.

## 5. Way back

Publish the previous website first, then run `docs/storekit/2026-12-25-premium-rollback.sql`. No purchase record and no
"had the free 24 hours" record is deleted. While Apple subscribers exist, their Premium lasts to the end of the period on
record and renewals are no longer written, so have a replacement ready.
