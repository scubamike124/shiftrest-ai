import { createFileRoute, Link } from "@tanstack/react-router";
import { LegalLayout } from "@/components/legal/LegalLayout";
import { findLegalDoc } from "@/lib/legal/meta";

export const DOC = findLegalDoc("third-parties")!;

type Row = {
  name: string;
  purpose: string;
  shared: string;
  policy: string;
};

const ACTIVE: Row[] = [
  {
    name: "Lovable Cloud (managed Supabase)",
    purpose: "Hosting, authentication, database, file storage, visitor statistics",
    shared:
      "Account, profile, shifts, preferences, AI memory & logs; for the statistics: pages opened, time on page, loading speed, errors, device type and approximate country, not linked to your account",
    policy: "https://lovable.dev/privacy",
  },
  {
    name: "Stripe",
    purpose: "Subscription billing and payment processing",
    shared: "Email, billing details you enter at checkout",
    policy: "https://stripe.com/privacy",
  },
  {
    name: "Apple (Sign in with Apple, optional)",
    purpose: "Signing in with an Apple Account, if you choose it",
    shared:
      "We receive the identifier, name and email (or private relay email) you choose to share",
    policy: "https://www.apple.com/legal/privacy/",
  },
  {
    name: "Apple (App Store)",
    purpose: "Payment, renewal and refund of subscriptions bought in the iPhone app",
    shared:
      "The id of your RestPilot account with the purchase; Apple sends us signed records about the subscription",
    policy: "https://www.apple.com/legal/privacy/",
  },
  {
    name: "Lovable AI Gateway (Google Gemini)",
    purpose:
      "AI text generation for the coach, briefings, plans, insights and shift-swap advice; speech-to-text and text-to-speech. Only after you allow AI features.",
    shared:
      "Your coach messages and the context added to them: shifts and schedule, sleep and fatigue estimates, preferences, preferred name, AI memories (if on), wearable summaries (if connected); for speech your voice recordings, the text read aloud to you and your voice settings",
    policy: "https://lovable.dev/privacy",
  },
  {
    name: "OpenAI (directly and via the Lovable AI Gateway)",
    purpose:
      "Speech-to-text, text-to-speech, live voice conversations, and AI text generation when Google Gemini is not available. Only after you allow AI features.",
    shared:
      "Your voice recordings, the text read aloud to you, your preferred name, your voice settings; in a live voice conversation, and when Google Gemini is not available, also the same data as listed for Google Gemini",
    policy: "https://openai.com/policies/privacy-policy",
  },
  {
    name: "ElevenLabs",
    purpose: "Text-to-speech for companion replies. Only after you allow AI features.",
    shared: "The text of companion replies being read aloud",
    policy: "https://elevenlabs.io/privacy-policy",
  },
  {
    name: "Fitbit (existing connections only)",
    purpose:
      "Wearable sleep & activity sync for accounts connected earlier. New connections are not currently offered in the app.",
    shared:
      "OAuth tokens; sleep, readiness, activity, heart-rate readings shared by Fitbit",
    policy: "https://www.fitbit.com/global/us/legal/privacy-policy",
  },
  {
    name: "Oura (existing connections only)",
    purpose:
      "Wearable sleep & readiness sync for accounts connected earlier. New connections are not currently offered in the app.",
    shared:
      "OAuth tokens; sleep, readiness, HRV, activity readings shared by Oura",
    policy: "https://ouraring.com/privacy-policy",
  },
  {
    name: "MET Norway (Norwegian Meteorological Institute)",
    purpose: "Weather forecast",
    shared:
      "Your saved latitude/longitude rounded to two decimals (about 1 km), sent from our servers; no name or account details",
    policy: "https://api.met.no/doc/TermsOfService",
  },
  {
    name: "Web Push (Mozilla/Apple/Google push services)",
    purpose: "Delivering opt-in browser notifications",
    shared: "Browser-issued push subscription endpoint",
    policy: "https://www.w3.org/TR/push-api/",
  },
];

const PLANNED = ["Google Health Connect", "Garmin", "WHOOP"];

export const Route = createFileRoute("/legal/third-parties")({
  head: () => ({
    meta: [
      { title: `${DOC.title} — RestPilot AI` },
      { name: "description", content: DOC.summary },
      { property: "og:title", content: `${DOC.title} — RestPilot AI` },
      { property: "og:description", content: DOC.summary },
      { property: "og:url", content: DOC.path },
    ],
    links: [{ rel: "canonical", href: DOC.path }],
  }),
  component: () => (
    <LegalLayout doc={DOC}>
      <p>
        We share data with the third parties listed below to operate the
        Service. We do not sell your personal information. For broader
        context, see our <Link to="/legal/privacy">Privacy Policy</Link>.
      </p>

      <h2>Active subprocessors &amp; integrations</h2>
      <div className="not-prose overflow-x-auto">
        <table className="w-full min-w-[640px] border-separate border-spacing-0 text-left text-xs">
          <thead className="text-foreground">
            <tr>
              <th className="border-b border-border/60 py-2 pr-3">Provider</th>
              <th className="border-b border-border/60 py-2 pr-3">Purpose</th>
              <th className="border-b border-border/60 py-2 pr-3">
                Data shared
              </th>
              <th className="border-b border-border/60 py-2">Policy</th>
            </tr>
          </thead>
          <tbody className="align-top">
            {ACTIVE.map((r) => (
              <tr key={r.name}>
                <td className="border-b border-border/40 py-3 pr-3 font-medium text-foreground">
                  {r.name}
                </td>
                <td className="border-b border-border/40 py-3 pr-3">
                  {r.purpose}
                </td>
                <td className="border-b border-border/40 py-3 pr-3">
                  {r.shared}
                </td>
                <td className="border-b border-border/40 py-3">
                  <a
                    href={r.policy}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="text-primary underline"
                  >
                    Link
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Data we use</h2>
      <p>
        Weather forecast: based on data from{" "}
        <a href="https://www.met.no/en" target="_blank" rel="noreferrer noopener">
          MET Norway
        </a>
        , shortened and converted. Names and positions of cities: based on data
        from{" "}
        <a href="https://www.geonames.org" target="_blank" rel="noreferrer noopener">
          GeoNames
        </a>
        , shortened. Both are used under{" "}
        <a
          href="https://creativecommons.org/licenses/by/4.0/"
          target="_blank"
          rel="noreferrer noopener"
        >
          CC BY 4.0
        </a>
        . US ZIP code areas: US Census Bureau. City names and ZIP codes are
        looked up on our own servers, so your location is not sent to GeoNames
        or the Census Bureau.
      </p>

      <h2>Apple Health (on your iPhone only)</h2>
      <p>
        If you connect Apple Health in the iPhone app, RestPilot reads sleep
        analysis, heart rate variability and resting heart rate on your device.
        This data stays on your iPhone: it is not sent to RestPilot's servers,
        to any provider listed above, or to AI providers, and it is not used
        for advertising or sold. Details are in the{" "}
        <Link to="/legal/privacy" hash="apple-health">
          Privacy Policy
        </Link>
        .
      </p>

      <h2>Calendar feeds</h2>
      <p>
        If you add a calendar (.ics) link, our servers fetch it from the host
        that link points to, so that host (for example your calendar provider)
        sees the request. Only the link you provide is requested.
      </p>

      <h2>Planned integrations (not yet active)</h2>
      <p>
        The following integrations are on our roadmap but are not enabled
        today. We will update this page and request the appropriate
        permissions before any of them collect or share data.
      </p>
      <ul>
        {PLANNED.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>

      <h2>Changes</h2>
      <p>
        We will update this page when we add or remove a subprocessor. Email{" "}
        <a href="mailto:support@restpilotai.com">support@restpilotai.com</a> to
        receive notice of new subprocessors.
      </p>
    </LegalLayout>
  ),
});
