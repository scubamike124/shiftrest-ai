import { createStart, createMiddleware } from "@tanstack/react-start";

import { renderErrorPage } from "./lib/error-page";
import { referrerPolicyFor } from "@/lib/auth/url-privacy";
import { appPageRedirect } from "@/lib/native-request";
// Use hardened attacher; the auto-generated one is single-shot and races
// session hydration on iOS Safari (see auth-attacher.custom.ts).
import { attachSupabaseAuth } from "@/integrations/supabase/auth-attacher.custom";

// Content-Security-Policy in ENFORCING mode. The allowlist below is the same
// one that ran in report-only mode; violations are still POSTed to
// /api/public/csp-report so we keep visibility after enforcement.
const CSP = [
  "default-src 'self'",
  // Stripe.js + Lovable preview loader + inline hydration scripts.
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://js.stripe.com https://cdn.jsdelivr.net https://*.lovable.dev https://*.lovable.app",
  // Tailwind emits inline <style> tags; keep 'unsafe-inline' for now.
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  // App renders user-attached images from arbitrary hosts (avatars, share previews).
  "img-src 'self' data: blob: https:",
  // TTS/STT audio + WebRTC media streams.
  "media-src 'self' blob: data: https:",
  [
    "connect-src 'self'",
    // Supabase Data API + Realtime (WSS)
    "https://czsgjqfcjiuqirvmdlps.supabase.co",
    "wss://czsgjqfcjiuqirvmdlps.supabase.co",
    // Stripe
    "https://api.stripe.com",
    "https://m.stripe.com",
    "https://m.stripe.network",
    // ElevenLabs TTS/STT
    "https://api.elevenlabs.io",
    "wss://api.elevenlabs.io",
    // Simli avatar streaming
    "https://api.simli.ai",
    "wss://api.simli.ai",
    // Lovable AI + connector gateways
    "https://ai.gateway.lovable.dev",
    "https://connector-gateway.lovable.dev",
    // Reverse geocoding for Profile > Location > Detect (a keyless browser API;
    // without this entry the browser blocks the call and Detect cannot name the city).
    "https://api.bigdatacloud.net",
    // OpenAI Realtime (WebRTC + WSS)
    "https://api.openai.com",
    "wss://api.openai.com",
    // Own domains + Lovable preview/publish domains
    "https://restpilotai.com",
    "https://www.restpilotai.com",
    "https://*.lovable.app",
    "https://*.lovable.dev",
  ].join(" "),
  "frame-src 'self' https://js.stripe.com https://hooks.stripe.com",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  // Allow iframing from the Lovable editor preview but nowhere else.
  "frame-ancestors 'self' https://*.lovable.dev https://*.lovable.app",
  "report-uri /api/public/csp-report",
].join("; ");

const errorMiddleware = createMiddleware().server(async ({ next, request }) => {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/lovable/") || url.pathname === "/email/unsubscribe") {
    return next();
  }
  try {
    return await next();
  } catch (error) {
    if (error != null && typeof error === "object" && "statusCode" in error) {
      throw error;
    }
    console.error(error);
    // Page the owner on genuine server exceptions (500s). Runs fire-and-forget
    // so the error page still renders instantly.
    try {
      const { notifyOwner } = await import("@/lib/ops/alert.server");
      void notifyOwner({
        severity: "critical",
        service: "server.unhandled",
        message: error instanceof Error ? error.message : String(error),
        meta: {
          path: url.pathname,
          method: request.method,
          stack: error instanceof Error ? error.stack?.slice(0, 2000) : undefined,
        },
      });
    } catch {
      /* noop */
    }
    return new Response(renderErrorPage(), {
      status: 500,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  }
});

// Some responses carry immutable headers: Response.redirect() (used by the
// Oura and Fitbit OAuth callbacks) and fetch() passthroughs. Setting a header
// on them throws "TypeError: immutable", which errorMiddleware turned into a
// 500 page, so every OAuth return failed. Swap in a copy with mutable headers
// (same status, headers and body) before adding ours.
function mutableHeaders(result: { response: Response }): Headers {
  try {
    result.response.headers.set("x-content-type-options", "nosniff");
  } catch {
    const r = result.response;
    result.response = new Response(r.body, {
      status: r.status,
      statusText: r.statusText,
      headers: new Headers(r.headers),
    });
  }
  return result.response.headers;
}

// Attach CSP to HTML responses only. JSON, images, and other asset responses
// don't need it — the browser only evaluates CSP for the document it loaded.
const cspMiddleware = createMiddleware().server(async ({ next }) => {
  const result = await next();
  const ct = result.response.headers.get("content-type") ?? "";
  if (ct.includes("text/html") && !result.response.headers.has("content-security-policy")) {
    mutableHeaders(result).set("content-security-policy", CSP);
  }
  return result;
});

// Baseline security headers on every response.
const securityHeadersMiddleware = createMiddleware().server(async ({ next, request }) => {
  const result = await next();
  const headers = mutableHeaders(result);
  headers.set("x-frame-options", "SAMEORIGIN");
  headers.set(
    "permissions-policy",
    // geolocation=(self): Profile > Detect, weather and traffic "use my location"
    // need it. With geolocation=() the browser refuses every request, whatever the user allows.
    "camera=(), geolocation=(self), payment=(self), microphone=(self), usb=()",
  );
  headers.set("cross-origin-opener-policy", "same-origin-allow-popups");
  headers.set("x-content-type-options", "nosniff");
  // Auth pages can carry secrets in the query string (token_hash, or credentials from a
  // pre-hydration native form GET); same-origin subrequests would otherwise send the full URL
  // as Referer to our own edge/server logs, so send no Referer at all from them.
  let referrerPolicy: string = referrerPolicyFor("/");
  try {
    const p = new URL(request.url).pathname;
    referrerPolicy = referrerPolicyFor(p);
  } catch {
    /* noop */
  }
  headers.set("referrer-policy", referrerPolicy);
  // HSTS only over real HTTPS (never localhost / plain HTTP dev).
  try {
    const url = new URL(request.url);
    if (url.protocol === "https:" && !url.hostname.includes("localhost")) {
      headers.set("strict-transport-security", "max-age=31536000; includeSubDomains; preload");
    }
  } catch {
    /* noop */
  }
  return result;
});

// The iPhone app never receives a website-only page. Not cached: the same address
// serves the page to browsers.
const appPageMiddleware = createMiddleware().server(async ({ next, request }) => {
  const to = appPageRedirect(request);
  if (!to) return next();
  return new Response(null, {
    status: 302,
    headers: { location: to, "cache-control": "private, no-store", vary: "user-agent" },
  });
});

export const startInstance = createStart(() => ({
  functionMiddleware: [attachSupabaseAuth],
  requestMiddleware: [
    errorMiddleware,
    cspMiddleware,
    securityHeadersMiddleware,
    appPageMiddleware,
  ],
}));
