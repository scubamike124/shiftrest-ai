# Verification email lands in Junk: what is known, what is owner-only (issue #107)

Observed (owner's iPhone, 2026-12-21): the six-digit sign-up email arrived, in Junk. No address,
code, header or log is recorded here or may be added to GitHub: write "redacted".

## What this repo can and cannot show

- Sender identity (in code): `RestPilot AI <noreply@notify.restpilotai.com>`, reply-to
  `support@restpilotai.com`, sent through the Lovable email API (`@lovable.dev/email-js`) from the
  queue dispatcher. The links in the message point at `https://restpilotai.com/auth/callback`
  (same registrable domain as the From domain).
- Message content (verified by rendering the template): multipart (HTML + plain text, both carry
  the code), no images or tracking pixel, three links (site, confirm button, a `mailto:` of the
  recipient), generic subject "Confirm your email", code placed below the button.
- The provider API accepts no custom headers (`EmailSendRequest` has `purpose`, `unsubscribe_token`,
  `reply_to`, `label`, no `headers`), so `List-Unsubscribe`/`Auto-Submitted` cannot be set from code
  and are not expected on transactional authentication mail anyway.
- SPF, DKIM, DMARC, NS delegation and reputation are DNS/provider state. They were NOT readable
  from the investigation sandbox (DNS-over-HTTPS and resolvers blocked), so nothing about them is
  verified. Do not guess record values: Lovable Cloud shows the exact records for the domain.

## Likely causes, most to least likely (inferred, not measured)

1. Brand-new sending subdomain with no reputation (`notify.restpilotai.com`, first volume) on a
   shared provider IP pool. Apple/iCloud and Gmail put unknown senders in Junk at first.
2. Authentication/alignment not fully in place or not yet propagated: SPF and DKIM must pass for
   the `notify.` From domain, and a DMARC record should exist (see Google's sender guidelines,
   https://support.google.com/mail/answer/81126).
3. Content patterns: generic subject, a link-first body with the code last, a `mailto:` link of the
   recipient. Minor next to 1 and 2.
4. Recipient-side: first-ever message from this sender to this address; no "Not Junk" signal yet.

## Fixable in code (not done in this PR: no evidence yet, and AGENTS.md says not to change working
## code without a measurable benefit; do after the controlled test below)

- Subject "Your RestPilot AI verification code" for sign-up; code first, button second.
- Drop the recipient `mailto:` link from `src/lib/email-templates/signup.tsx`.

## Owner-only (dashboards), in this order

1. Lovable Cloud -> Emails: confirm `notify.restpilotai.com` shows **Verified** and that every DNS
   record it lists exists at the DNS host for `restpilotai.com` exactly as shown (this is where
   the SPF/DKIM/NS values come from; do not edit them by hand).
2. At the DNS host: add a DMARC TXT record at `_dmarc.restpilotai.com` (start with `p=none` and a
   reporting address you control) if none exists; keep policy `none` until reports show alignment.
3. Send a message, open the Junk copy once, tap **Not Junk** / move to Inbox (trains the iPhone).
4. Optional: Google Postmaster Tools / Microsoft SNDS for `notify.restpilotai.com` reputation.

## Controlled inbox-vs-Junk test (owner's own inbox only)

1. Use an inbox you own, never a mailbox from the app's user table. Start a normal sign-up with a
   `+tag` alias of that inbox on the website.
2. Record only: time sent, **Inbox / Junk / missing**, and for Gmail "Show original" -> the three
   words after SPF, DKIM, DMARC (`PASS` / `FAIL`). Do not paste the header, address or code.
3. Repeat once per mailbox provider you care about (iCloud, Gmail, Outlook), spaced over days. No
   automated retries and no bulk sends.
