# Sign-up test plan (iPhone TestFlight build + website)

Run on a real iPhone with the TestFlight build **after the web change is published**
(the app is a shell around https://restpilotai.com, so it picks the fix up on next launch;
force-quit the app once to drop any cached shell). Use an email address you have never
used with RestPilot (a `+tag` alias is fine: `you+rp1@gmail.com`).

## A. New customer, in the app
1. Open the app and, on the sign-in screen, tap **New here? Create an account** (the website
   "Get started" buttons are not shown inside the app). Expect the **Create your account** form
   and **no** "Continue with Google" button. "Continue with Apple" is shown only on the shell
   build that keeps Apple sign-in in the web view (unchanged from before this change).
2. Enter email + a password (6+ characters). Tap **Create Account** *without* ticking the
   box. Expect a red inline message "Please tick the box…" and the box outlined red.
3. Tick the box (large target), tap **Create Account**. Expect the **Check your email** screen
   with the address you typed and a code field.
4. Open Mail. Expect "Confirm your email" from RestPilot AI with a **6-digit code** under
   "Signing up in the RestPilot iPhone app?". (Check spam if it is missing, then tap
   **Resend email** after the 60 s countdown.)
5. Back in the app, type the code, tap **Confirm email**. Expect to land on the dashboard,
   signed in.
6. Force-quit and reopen the app. Expect to still be signed in.

## B. Email link instead of the code
1. Repeat A1–A3 with a second new address, then tap **Verify Email** in the mail.
2. It opens Safari: expect an **Email confirmed** screen explaining to switch back to the app.
3. Switch to the app, tap **Already confirmed? Sign in**, enter email + password.
   Expect the dashboard.

## C. Edge cases
- Sign up again with an already-used email: expect the form to switch to **Sign In** with
  "An account with this email already exists".
- Sign in with a correct password before confirming: expect the **Check your email** screen.
- Wrong code: "That code isn't right". Old code: "expired… Tap Resend".
- Password under 6 characters / very weak: a readable message, not a stack trace.
- Airplane mode: "We couldn't reach RestPilot…".

## C2. Password reset returns to the app
Needs a shell build whose Info.plist registers the `com.restpilotai.app` URL scheme (native,
not part of this repository).
1. In the app, enter your email on **Sign In** and tap **Forgot Password?**.
2. Open the reset email in Mail and tap the button. It opens Safari on an **iPhone/iPad** and
   shows **Open in the RestPilot app** / **Continue in browser** (nothing is verified yet).
3. Tap **Open in the RestPilot app**. The app opens on **Reset your password** with
   **Continue** / **Cancel**. Cancel leaves the session untouched; Continue (signing out any
   other account on this device first) lands on **New password for n***@domain. Not me**.
4. Set a new password; sign in with it. Without the URL scheme in the build, tapping the button
   does nothing visible: use **Continue in browser** (works as before).

## D. Website (desktop or Safari)
Same as A with a third new address on https://restpilotai.com → **Get started**. Google
sign-in must still be present and working on the website.

## E. Evidence to send back if anything fails
The exact message shown on screen (now inline, in red/blue boxes) and the time. The server side
shows up in the `email_send_log` table (status pending/sent/failed) and the auth logs.

## Server-side settings that only the owner can verify (Lovable Cloud → Users → Auth settings)
Only if A4 never delivers an email: confirm **Email domain `notify.restpilotai.com` shows
Verified**, **Site URL = https://restpilotai.com**, and that `https://restpilotai.com` is in the
**Redirect URLs** list. These cannot be read or changed from this repository.
