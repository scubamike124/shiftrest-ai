// Regression for the production blocker of 15 Nov 2026 (restpilot-ai issue #2): Profile > Location said "City not found"
// because the site's own Content-Security-Policy blocked the outside hosts the page called. Since 25 Dec 2026 the page
// calls none: places are looked up inside our own server.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { loadTs } from "./_load-ts.mjs";

const read = (p) => fs.readFileSync(p, "utf8");

function connectSrc() {
  const src = read("src/start.ts");
  const block = src.slice(src.indexOf(`"connect-src 'self'"`), src.indexOf("frame-src"));
  return [...block.matchAll(/"((?:https|wss):\/\/[^"]+)"/g)].map((m) => m[1]);
}

function allowed(host, list) {
  return list.some((entry) => {
    const h = entry.replace(/^(https|wss):\/\//, "");
    return h.startsWith("*.") ? host.endsWith(h.slice(1)) : host === h;
  });
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

// Files that run only on the server may call any host: the browser's policy does not apply to them.
const serverOnly = (p) =>
  /\.server\.tsx?$/.test(p) ||
  /\.functions\.ts$/.test(p) ||
  p.includes(`${path.sep}routes${path.sep}api${path.sep}`) ||
  p.includes(`${path.sep}routes${path.sep}api.`) ||
  p.endsWith(`${path.sep}start.ts`) ||
  p.endsWith(`${path.sep}server.ts`);

test("every outside host that browser code fetches is allowed by connect-src", () => {
  const list = connectSrc();
  assert.ok(list.length > 5, "connect-src list was read");
  const offenders = [];
  for (const file of walk("src").filter((p) => !serverOnly(p))) {
    const text = read(file);
    for (const m of text.matchAll(/fetch\(\s*[`"'](https:\/\/[a-zA-Z0-9.-]+)/g)) {
      const host = new URL(m[1]).host;
      if (!allowed(host, list)) offenders.push(`${file}: ${host}`);
    }
  }
  assert.deepEqual(offenders, [], "browser code calls a host the site's own policy blocks");
});

test("Profile looks a typed city up on the server, not from the browser", () => {
  const profile = read("src/routes/profile.tsx");
  assert.match(profile, /useServerFn\(geocodeWeatherQuery\)/);
  assert.match(profile, /useServerFn\(namePlaceAt\)/, "Detect names the city on the server too");
  assert.ok(!/fetch\(\s*[`"']https?:/.test(profile), "the page asks no outside service");
});

test('Profile never says "City not found" when the lookup itself failed', () => {
  const profile = read("src/routes/profile.tsx");
  assert.match(profile, /hit\.status === "unavailable"/);
  assert.match(profile, /isn't responding right now/);
  assert.match(profile, /mutateAsync\(\{ lat: hit\.lat/, "success is announced only after the save resolved");
  assert.match(profile, /PERMISSION_DENIED/, "a denied permission gets its own message");
});

// The real lookup with the real data (GeoNames, US Census). No network.
const data = loadTs("src/lib/places/data.server.ts");
const lookup = (stub = data) => loadTs("src/lib/places/places.server.ts", { modules: { "./data.server": stub } });
const places = lookup();
const weather = (p) => loadTs("src/lib/weather.server.ts", { modules: { "@/lib/places/places.server": p }, globals: { fetch: () => assert.fail("no request") } });

test("a typed city, state or ZIP is found inside our own server", async () => {
  const find = async (q) => {
    const r = await weather(places).geocodeLocationDetailed(q);
    return r.status === "ok" ? r.label : r.status;
  };
  for (const [q, label] of [
    ["  Los Angeles ", "Los Angeles, California, US"],
    ["New York, NY", "New York City, New York, US"],
    ["new york ny", "New York City, New York, US"],
    ["Springfield, Illinois", "Springfield, Illinois, US"],
    ["Paris", "Paris, Île-de-France, FR"],
    ["Paris, TX, USA", "Paris, Texas, US"],
    ["London, Canada", "London, Ontario, CA"],
    ["saint louis", "St. Louis, Missouri, US"],
    ["münchen", "Munich, Bavaria, DE"],
    ["Sao Paulo", "São Paulo, São Paulo, BR"],
    ["Las Veg", "Las Vegas, Nevada, US"],
    ["90210", "90210, Los Angeles, California"],
    ["Zzzzqqq", "not_found"],
    ["99999", "not_found"],
    ["Paris, Zzz", "not_found"],
  ])
    assert.equal(await find(q), label, q);
  const la = await weather(places).geocodeLocation("Los Angeles");
  assert.ok(Math.abs(la.lat - 34.05) < 0.02 && Math.abs(la.lon + 118.24) < 0.02);
  assert.equal(await weather(places).geocodeLocation("Zzzzqqq"), null);
});

test("a lookup that fails is not told as 'not found'", async () => {
  const broken = { findPlace: async () => { throw new Error("no data"); }, placeAt: async () => null };
  assert.deepEqual(await weather(broken).geocodeLocationDetailed("Los Angeles"), { status: "unavailable" });
});

test("a point gets the name of its town, a suburb its own, the sea none", async () => {
  const at = async (lat, lon) => (await places.placeAt(lat, lon))?.name ?? null;
  assert.equal(await at(40.7128, -74.006), "New York City");
  assert.equal(await at(34.0522, -118.2437), "Los Angeles");
  assert.equal(await at(34.02, -118.49), "Santa Monica");
  assert.equal(await at(51.5, -0.12), "London");
  assert.equal(await at(0, -30), null);
  assert.equal((await places.placeAt(33.45, -112.07)).timeZone, "America/Phoenix");
});

test("the site's Permissions-Policy lets its own pages ask for location", () => {
  const src = read("src/start.ts");
  const line = src.split("\n").find((l) => /^\s*"camera=\(\)/.test(l)) ?? "";
  assert.match(line, /geolocation=\(self\)/, "geolocation=() makes the browser refuse Detect whatever the user allows");
  assert.ok(!/geolocation=\(\)/.test(line));
  assert.ok(!/geolocation=\*/.test(line), "own pages only, never every origin");
});

test('weather and traffic lookups never say "No match found" when the lookup itself failed', () => {
  for (const f of ["src/components/weather/WeatherLocationCard.tsx", "src/components/traffic/TrafficDestinationsCard.tsx"]) {
    assert.match(read(f), /hit\.reason === "unavailable"/, f);
  }
  const traffic = read("src/lib/traffic/traffic.functions.ts");
  assert.match(traffic, /reason: r\.status/);
  assert.ok(!/const hit = await geocodeLocation\(/.test(traffic));
});

test("Profile gives an over-long city its own message before any lookup", () => {
  const profile = read("src/routes/profile.tsx");
  const tooLong = profile.indexOf("q.length > 80");
  assert.ok(tooLong > 0 && tooLong < profile.indexOf("await geocodeCity(q)"));
});
