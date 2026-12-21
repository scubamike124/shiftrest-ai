import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Moon } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import type { EmailOtpType } from "@supabase/supabase-js";
import {
  buildAppRecoveryUrl,
  continueRecovery,
  maskEmail,
  recoveryEntry,
} from "@/lib/native/app-return";
import { flushPendingAcceptance } from "@/lib/legal/pending-acceptance";
import { SpamNote } from "@/components/auth/SpamNote";
import { linkErrorAction, shouldPauseAfterSignupConfirm } from "@/lib/auth/signup-flow";

type VerifyType = "signup" | "invite" | "magiclink" | "recovery" | "email_change" | "email";

// A link carries either a `token_hash` or (older email templates) `token` + `email`.
type LinkCredential = { tokenHash: string | null; otpToken: string | null; email: string | null };

function readCredential(url: URL): LinkCredential {
  return {
    tokenHash: url.searchParams.get("token_hash"),
    otpToken: url.searchParams.get("token"),
    email: url.searchParams.get("email"),
  };
}

function hasCredential(c: LinkCredential): boolean {
  return !!c.tokenHash || !!(c.otpToken && c.email);
}

export const Route = createFileRoute("/auth/callback")({
  head: () => ({
    meta: [
      { title: "Verifying — RestPilot AI" },
      { name: "description", content: "Completing your RestPilot AI sign-in." },
      { name: "robots", content: "noindex,nofollow" },
    ],
  }),
  component: AuthCallbackPage,
});

function AuthCallbackPage() {
  const [status, setStatus] = useState<"working" | "choose" | "confirm" | "confirmed" | "error">(
    "working",
  );
  const [continueTo, setContinueTo] = useState("/companion");
  const [message, setMessage] = useState("Verifying your link…");
  const [appUrl, setAppUrl] = useState<string | null>(null);
  const [signedInAs, setSignedInAs] = useState<string | null>(null);
  // Which kind of link failed, so the error screen offers the matching "send a new one" action.
  const [linkType, setLinkType] = useState<string | null>(null);
  // Set once a replacement email was requested from the error screen: the Spam/Junk note shows.
  const [newEmailRequested, setNewEmailRequested] = useState(false);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  useEffect(() => {
    const url = new URL(window.location.href);
    const credential = readCredential(url);
    const { tokenHash, otpToken } = credential;
    const rawType = url.searchParams.get("type") as VerifyType | null;
    const next = url.searchParams.get("next") || "/companion";
    setLinkType(rawType);

    // Supabase may redirect here with a session in the URL hash after /auth/v1/verify.
    if (!tokenHash && !otpToken && !rawType) {
      (async () => {
        try {
          const { data, error } = await supabase.auth.getSession();
          if (error) throw error;
          if (data.session) {
            await flushPendingAcceptance(data.session.user?.email);
            toast.success("You're signed in.");
            navigate({
              to: (next.startsWith("/") && !next.startsWith("//") ? next : "/companion") as never,
              replace: true,
            });
            return;
          }
        } catch {
          /* fall through to missing-info error */
        }
        setStatus("error");
        setMessage("This link is missing required information.");
      })();
      return;
    }

    if (!rawType || !hasCredential(credential)) {
      setStatus("error");
      setMessage("This link is missing required information.");
      return;
    }

    const isRecovery = rawType === "recovery";

    // Recovery links get an explicit step before anything is verified (see recoveryEntry):
    // inside the app a link can arrive from any page or app, so verifying it silently would sign
    // the person in as whoever owns the token; on an iPhone/iPad browser they choose app or web.
    // Other browsers verify immediately, as before.
    const entry = isRecovery ? recoveryEntry(window.navigator) : "verify";
    if (entry === "confirm") {
      setStatus("confirm");
      setMessage(
        "You opened a password reset link. Continue to set a new password for the account that requested it. If you did not request this, cancel.",
      );
      void supabase.auth.getSession().then(({ data }) => {
        setSignedInAs(
          data.session ? (maskEmail(data.session.user?.email) ?? "your account") : null,
        );
      });
      return;
    }
    // The app hand-off link carries a token_hash only; the legacy token+email form is verified here.
    const handoff = entry === "open-app" && tokenHash ? buildAppRecoveryUrl(tokenHash) : null;
    if (handoff) {
      setAppUrl(handoff);
      setStatus("choose");
      setMessage("Reset your password in the RestPilot app, or continue here in your browser.");
      return;
    }

    void verify(credential, rawType, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function verify(credential: LinkCredential, rawType: VerifyType, next: string) {
    const isRecovery = rawType === "recovery";
    try {
      const { error } = await supabase.auth.verifyOtp(
        credential.tokenHash
          ? { token_hash: credential.tokenHash, type: rawType as EmailOtpType }
          : {
              email: credential.email!,
              token: credential.otpToken!,
              type: rawType as EmailOtpType,
            },
      );
      if (error) {
        setStatus("error");
        setMessage(
          error.message.includes("expired") || error.message.includes("invalid")
            ? "This link has expired or was already used. Request a new one."
            : error.message,
        );
        return;
      }

      // Force the SDK to re-fetch the confirmed user + refresh the access
      // token BEFORE we hand off to the destination route. Without this the
      // dashboard can boot with a pre-verify session on iOS PWAs and keep
      // showing "please verify" chrome until the next hard reload.
      let confirmedEmail: string | null = null;
      try {
        const { data } = await supabase.auth.getUser();
        confirmedEmail = data.user?.email ?? null;
        await supabase.auth.refreshSession();
      } catch {
        /* non-fatal — auth event listener will still fire */
      }

      // Record the Terms acceptance ticked at sign-up (no session existed then).
      await flushPendingAcceptance(confirmedEmail);

      // Drop cached "trial / please verify" reads so every screen picks up
      // the freshly-confirmed profile on first paint.
      queryClient.invalidateQueries({ queryKey: ["subscription-state"] });
      queryClient.invalidateQueries({ queryKey: ["prefs"] });
      queryClient.invalidateQueries({ queryKey: ["employers"] });

      toast.success(isRecovery ? "Verified — set a new password." : "You're signed in.");

      // A signup confirmation link tapped in iOS Mail opens in Safari, not in the RestPilot app,
      // and the app has its own (still signed-out) session. Say so instead of silently landing on
      // a dashboard the customer did not mean to use. (Recovery links never reach this branch:
      // they get the app/browser choice above, before the token is consumed.)
      if (shouldPauseAfterSignupConfirm(rawType, window.navigator.userAgent)) {
        setContinueTo(next.startsWith("/") && !next.startsWith("//") ? next : "/companion");
        setStatus("confirmed");
        return;
      }

      if (isRecovery) {
        navigate({
          to: "/reset-password",
          // A number, not "1": the router JSON-encodes string search values, so "1" became
          // ?fromRecovery=%221%22 and /reset-password rejected the freshly verified link.
          search: { fromRecovery: 1 } as never,
          replace: true,
        });
      } else if (next.startsWith("/") && !next.startsWith("//")) {
        // `next` is a runtime path validated above; it is not a statically known route.
        navigate({ to: next as never, replace: true });
      } else {
        navigate({ to: "/companion", replace: true });
      }
    } catch (err) {
      setStatus("error");
      setMessage(err instanceof Error ? err.message : "Verification failed.");
    }
  }

  // Runs only from a button tap. In the app an existing session is signed out first, never replaced silently.
  function proceed() {
    const url = new URL(window.location.href);
    const credential = readCredential(url);
    const rawType = url.searchParams.get("type") as VerifyType | null;
    if (!rawType || !hasCredential(credential)) return;
    const inApp = status === "confirm";
    setStatus("working");
    setMessage("Verifying your link…");
    void continueRecovery({
      hasSession: async () => inApp && !!(await supabase.auth.getSession()).data.session,
      signOutLocal: () => supabase.auth.signOut({ scope: "local" }),
      verify: () => verify(credential, rawType, url.searchParams.get("next") || "/companion"),
    });
  }

  function cancel() {
    navigate({ to: "/", replace: true }); // drops the token from the URL; no session change
  }

  const errorAction = linkErrorAction(linkType);

  return (
    <main className="flex min-h-[100dvh] flex-col items-center justify-center px-6 text-center">
      <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/15 text-primary shadow-[var(--shadow-glow)]">
        <Moon className="h-7 w-7" />
      </div>
      <h1 className="mt-5 font-serif text-2xl italic">
        {status === "working"
          ? "Verifying"
          : status === "choose" || status === "confirm"
            ? "Reset your password"
            : status === "confirmed"
              ? "Email confirmed"
              : "Link problem"}
      </h1>
      <p className="mt-3 max-w-sm text-sm text-muted-foreground">
        {status === "confirmed"
          ? "Your account is ready. If you signed up in the RestPilot app, switch back to it and sign in with your email and password."
          : message}
      </p>
      {status === "confirmed" ? (
        <div className="mt-6 flex flex-col items-center gap-3">
          <button
            type="button"
            onClick={() => navigate({ to: continueTo as never, replace: true })}
            className="h-11 rounded-2xl bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground shadow-[var(--shadow-glow)]"
          >
            Continue on the web
          </button>
        </div>
      ) : null}
      {status === "confirm" ? (
        <div className="mt-6 flex flex-col items-center gap-3">
          {signedInAs ? (
            <p className="max-w-sm text-sm text-muted-foreground">
              You're signed in as {signedInAs}. Continuing signs you out of that account on this
              iPhone.
            </p>
          ) : null}
          <button
            type="button"
            onClick={proceed}
            className="h-11 rounded-2xl bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground shadow-[var(--shadow-glow)]"
          >
            Continue
          </button>
          <button
            type="button"
            onClick={cancel}
            className="text-sm text-muted-foreground underline underline-offset-4"
          >
            Cancel
          </button>
        </div>
      ) : null}
      {status === "choose" && appUrl ? (
        <div className="mt-6 flex flex-col items-center gap-3">
          <a
            href={appUrl}
            className="h-11 rounded-2xl bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground shadow-[var(--shadow-glow)]"
          >
            Open in the RestPilot app
          </a>
          <button
            type="button"
            onClick={proceed}
            className="text-sm text-muted-foreground underline underline-offset-4"
          >
            Continue in browser
          </button>
        </div>
      ) : null}
      {status === "error" ? (
        <div className="mt-6 flex flex-col items-center gap-3">
          {errorAction ? (
            <button
              type="button"
              onClick={async () => {
                const recovery = errorAction === "reset-password";
                const email = window.prompt(
                  recovery
                    ? "Enter your email to receive a new password reset link:"
                    : "Enter your email to receive a new verification link:",
                );
                if (!email) return;
                // A failed password-reset link must get a new reset email, not a sign-up confirmation.
                const { error } = recovery
                  ? await supabase.auth.resetPasswordForEmail(email.trim().toLowerCase(), {
                      redirectTo: `${window.location.origin}/reset-password`,
                    })
                  : await supabase.auth.resend({
                      type: "signup",
                      email: email.trim(),
                      options: { emailRedirectTo: `${window.location.origin}/auth/callback` },
                    });
                if (error) toast.error(error.message);
                else {
                  setNewEmailRequested(true);
                  toast.success(
                    recovery
                      ? "If that email exists, a new reset link is on the way."
                      : "New link sent — check your inbox.",
                  );
                }
              }}
              className="h-11 rounded-2xl bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground shadow-[var(--shadow-glow)]"
            >
              {errorAction === "reset-password"
                ? "Send a new reset link"
                : "Resend verification email"}
            </button>
          ) : null}
          {newEmailRequested ? (
            <div className="max-w-sm text-left">
              <SpamNote />
            </div>
          ) : null}
          <a href="/auth" className="text-sm text-muted-foreground underline underline-offset-4">
            Back to sign in
          </a>
        </div>
      ) : null}
    </main>
  );
}
