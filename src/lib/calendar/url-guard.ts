// Calendar feeds are fetched by the server, so the address must be a public
// website: no localhost, no private or link-local network, no unusual port.

function isPrivateIPv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

/** Why a feed address is refused, or null when it may be fetched. */
export function feedUrlRefusal(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Invalid URL";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "URL must be http(s) or webcal";
  if (url.username || url.password) return "URL must not contain a username or password";
  if (url.port && url.port !== "80" && url.port !== "443") return "URL must use the standard web port";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return "Invalid URL";
  // Any IPv6 literal, and numeric forms such as 2130706433 or 0x7f.1.
  if (host.startsWith("[") || host.includes(":")) return "URL must be a public website";
  if (/^[0-9.]+$/.test(host) || /^0x/i.test(host)) {
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || isPrivateIPv4(host)) return "URL must be a public website";
    return null;
  }
  if (!host.includes(".")) return "URL must be a public website";
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home.arpa")
  ) {
    return "URL must be a public website";
  }
  return null;
}
