// Where Stripe may send someone after checkout or the billing portal.
// Only RestPilot's own addresses are accepted, so a crafted request cannot
// make Stripe redirect to an outside site.

const PROJECT_ID = "8243527a-2b83-4fe2-aa6d-60b0ae194313";
const OWN_HOSTS = new Set(["restpilotai.com", "www.restpilotai.com", "shift-rest-ai.lovable.app"]);

function isOwnHost(host: string): boolean {
  if (OWN_HOSTS.has(host)) return true;
  if (host === "localhost" || host === "127.0.0.1") return true;
  return (
    host.includes(PROJECT_ID) && (host.endsWith(".lovable.app") || host.endsWith(".lovableproject.com"))
  );
}

/**
 * True when `returnUrl` points at RestPilot itself: one of its known hosts, or
 * the same origin the request was made to.
 */
export function isAllowedReturnUrl(returnUrl: unknown, requestUrl?: string | null): boolean {
  if (typeof returnUrl !== "string" || returnUrl.length === 0 || returnUrl.length > 2000) return false;
  let target: URL;
  try {
    target = new URL(returnUrl);
  } catch {
    return false;
  }
  if (target.username || target.password) return false;
  if (target.protocol === "https:" && isOwnHost(target.hostname)) return true;
  if (target.protocol === "http:" && (target.hostname === "localhost" || target.hostname === "127.0.0.1")) {
    return true;
  }
  if (requestUrl) {
    try {
      return new URL(requestUrl).origin === target.origin;
    } catch {
      return false;
    }
  }
  return false;
}

export const RETURN_URL_REFUSED = "That return address is not part of RestPilot.";
