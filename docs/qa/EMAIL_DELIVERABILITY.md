# Verification email lands in Junk: what is known, what is owner-only (issue #107)

Observed (owner's iPhone, 2026-12-21): the six-digit sign-up email arrived, in Junk. No address,
code, header or log is recorded here or may be added to GitHub: write "redacted".

## What this repo can and cannot show

- Sender identity (in code): `RestPilot AI <noreply@notify.restpilotai.com>`, reply-to
  `support@restpilotai.com`, sent through the Lovable email API (`@lovable.dev/email-js`) from the
  queue dispatcher. The links in the message point at `https://restpilotai.com/auth/callback`
  (same registrable domain as the From domain).
- The sign-up subject is "Verify your email for RestPilot AI". Both HTML and plain text put the
  usable code before the single confirmation link. Neither contains the recipient address. A
  link-only message still works when the provider supplies no usable code.
- The sign-up hook uses transactional mail with no marketing or tracking content in the template.
  Provider-side link rewriting and tracking must be checked on a received message.

## Public DNS checked on 2026-12-21

Google Public DNS returned the following records. These describe configuration only. They do
not establish the identity that signed a particular message or its inbox placement.

| Name | Type | Result |
| --- | --- | --- |
| `restpilotai.com` | NS | ns41 and ns42.domaincontrol.com |
| `notify.restpilotai.com` | NS | ns3 and ns4.lovable.cloud |
| `notify.restpilotai.com` | TXT | `v=spf1 include:mailgun.org ~all` |
| `notify.restpilotai.com` | MX | mxa.eu.mailgun.org and mxb.eu.mailgun.org |
| `_dmarc.notify.restpilotai.com` | TXT | NXDOMAIN, so the parent policy applies |
| `_dmarc.restpilotai.com` | TXT | `p=quarantine`, relaxed SPF and DKIM alignment |

Keep the existing DMARC policy. Do not add a duplicate SPF record. Mail that fails both aligned
SPF and aligned DKIM can be quarantined. A message that passes DMARC may still land in Junk.
Sender reputation, DKIM selector and actual authentication results remain unknown.

## Provider checks

1. In Lovable Cloud Emails, check that the sending domain shows **Verified**. Compare the listed
   records with the delegated zone. Verify the DKIM public key using the actual selector and signing
   domain shown there or on the received message.
2. Privately inspect the receiving provider’s authentication summary, including whether the SPF
   envelope domain or the DKIM signing domain aligns with the From domain. If neither aligns,
   correct the provider configuration before retesting. Leave the quarantine policy in place.
3. If authentication passes and mail still lands in Junk, check provider reputation, bounces,
   suppressions and any tracking redirects. Record placement before marking the message as
   **Not Junk**. See [Google sender guidelines](https://support.google.com/mail/answer/81126).

## Controlled inbox-vs-Junk test (owner's own inbox only)

1. Use an inbox you own, never a mailbox from the app's user table. Start a normal sign-up with a
   `+tag` alias of that inbox on the website.
2. Record only: time sent, **Inbox / Junk / missing**, and for Gmail "Show original" -> the three
   words after SPF, DKIM, DMARC (`PASS` / `FAIL`). Do not paste the header, address or code.
3. Repeat once per mailbox provider you care about (iCloud, Gmail, Outlook), spaced over days. No
   automated retries and no bulk sends.
