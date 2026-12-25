// Server-side weather. Forecast: MET Norway (api.met.no, Locationforecast 2.0, CC BY 4.0, commercial use allowed). No key.
// Their terms ask for: a User-Agent that says who we are, at most four decimals, and no new request before the answer
// expires. They also have to be accepted by a person before the service is used (docs/data-sources.md).
// Every function returns `null` on any failure so callers can hide the card gracefully.

import { findPlace, placeAt } from "@/lib/places/places.server";
import type { WeatherIntelInput } from "@/lib/weather/intel";

export type CurrentWeather = {
  tempC: number;
  high: number;
  low: number;
  /** Coarse condition, from the WMO weather code. */
  condition: string;
  /** Lucide icon name suggestion */
  icon: "Sun" | "Cloud" | "CloudRain" | "CloudSnow" | "CloudLightning" | "CloudFog" | "CloudSun";
};

function describe(code: number): { condition: string; icon: CurrentWeather["icon"] } {
  if (code === 0) return { condition: "Clear", icon: "Sun" };
  if (code <= 2) return { condition: "Mostly clear", icon: "CloudSun" };
  if (code === 3) return { condition: "Overcast", icon: "Cloud" };
  if (code >= 45 && code <= 48) return { condition: "Fog", icon: "CloudFog" };
  if (code >= 51 && code <= 67) return { condition: "Rain", icon: "CloudRain" };
  if (code >= 71 && code <= 77) return { condition: "Snow", icon: "CloudSnow" };
  if (code >= 80 && code <= 82) return { condition: "Showers", icon: "CloudRain" };
  if (code >= 95) return { condition: "Thunderstorm", icon: "CloudLightning" };
  return { condition: "Cloudy", icon: "Cloud" };
}

type Period = {
  summary?: { symbol_code?: string };
  details?: {
    precipitation_amount?: number;
    probability_of_precipitation?: number;
    air_temperature_max?: number;
    air_temperature_min?: number;
  };
};
type Step = {
  time: string;
  data: {
    instant: {
      details: {
        air_temperature?: number;
        relative_humidity?: number;
        wind_speed?: number;
        cloud_area_fraction?: number;
        ultraviolet_index_clear_sky?: number;
      };
    };
    next_1_hours?: Period;
    next_6_hours?: Period;
  };
};
type Forecast = { steps: Step[]; timeZone: string };

const KEEP_SECONDS = 3 * 3600;
const kept = new Map<string, { until: number; steps: Step[] }>();

/** The forecast for a point: from memory until MET Norway's answer expires, then asked again. */
export async function fetchForecast(
  lat: number,
  lon: number,
  ms: number,
): Promise<Forecast | null> {
  try {
    // Two decimals (about 1 km) are enough for weather, and say less about where the customer is.
    const key = `lat=${lat.toFixed(2)}&lon=${lon.toFixed(2)}`;
    const timeZone = (await placeAt(lat, lon))?.timeZone ?? "UTC";
    const old = kept.get(key);
    if (old && old.until > Date.now()) return { steps: old.steps, timeZone };
    const res = await fetch(`https://api.met.no/weatherapi/locationforecast/2.0/complete?${key}`, {
      headers: { "User-Agent": "RestPilotAI/1.0 https://restpilotai.com support@restpilotai.com" },
      signal: AbortSignal.timeout(ms),
      // Cloudflare keeps the answer for all of our servers in a place; elsewhere this is ignored.
      cf: { cacheEverything: true, cacheTtl: KEEP_SECONDS },
    } as RequestInit);
    if (!res.ok) return null;
    const json = (await res.json()) as { properties?: { timeseries?: Step[] } };
    const steps = json.properties?.timeseries;
    if (!steps?.length) return null;
    // Not before the answer expires, and outside the Nordic countries not within three hours.
    const expires = Date.parse(res.headers.get("expires") ?? "");
    const until = Math.max(
      Number.isFinite(expires) ? expires : 0,
      Date.now() + KEEP_SECONDS * 1000,
    );
    if (kept.size >= 500) kept.delete(kept.keys().next().value!);
    kept.delete(key);
    kept.set(key, { until, steps });
    return { steps, timeZone };
  } catch {
    return null;
  }
}

/** MET Norway's symbol ("lightrainshowers_day") as the WMO code the app's texts are written for. */
export function symbolToWmo(symbol: string | undefined): number {
  const s = (symbol ?? "").replace(/_(day|night|polartwilight)$/, "");
  if (s.includes("thunder")) return 95;
  if (s.includes("snow")) return s.startsWith("heavy") ? 75 : s.startsWith("light") ? 71 : 73;
  if (s.includes("sleet")) return 67;
  if (s.includes("showers")) return s.startsWith("heavy") ? 82 : s.startsWith("light") ? 80 : 81;
  if (s.includes("rain")) return s.startsWith("heavy") ? 65 : s.startsWith("light") ? 61 : 63;
  return { clearsky: 0, fair: 1, partlycloudy: 2, cloudy: 3, fog: 45 }[s] ?? 3;
}

/** "2026-12-25T18:00", the local wall clock of a moment. */
function localTime(iso: string | number, timeZone: string): string {
  return new Date(iso).toLocaleString("sv-SE", { timeZone }).replace(" ", "T").slice(0, 16);
}

type Hour = { time: string; tempC: number; mm: number; code: number; windKph: number; pop: number };
/**
 * What the app calls the chance of rain, 0 to 100. MET Norway gives a percentage for part of the world only. Elsewhere
 * its forecast amount decides: rain in the forecast counts as 60, which is "likely" in every rule of the app, and is
 * never shown as a number (rainPercent below).
 */
const chance = (p: Period | undefined): number =>
  p?.details?.probability_of_precipitation ??
  ((p?.details?.precipitation_amount ?? 0) >= 0.2 ? 60 : 0);

/** The forecast as steps in local time: hourly for about two and a half days, then six-hourly. */
function hours(f: Forecast): Hour[] {
  return f.steps.flatMap((s) => {
    const now = s.data.instant.details;
    const next = s.data.next_1_hours ?? s.data.next_6_hours;
    if (now.air_temperature == null || !next) return [];
    return [
      {
        time: localTime(s.time, f.timeZone),
        tempC: now.air_temperature,
        mm: next.details?.precipitation_amount ?? 0,
        code: symbolToWmo(next.summary?.symbol_code),
        windKph: (now.wind_speed ?? 0) * 3.6,
        pop: chance(next),
      },
    ];
  });
}

type Day = { high: number; low: number; mm: number; code: number; windKph: number; pop: number };
/** One local day. Today counts from now on: the hours that are over are not in a forecast. */
function day(list: Hour[], date: string): Day | null {
  const of = list.filter((h) => h.time.startsWith(date));
  if (!of.length) return null;
  const max = (pick: (h: Hour) => number) => Math.max(...of.map(pick));
  return {
    high: max((h) => h.tempC),
    low: Math.min(...of.map((h) => h.tempC)),
    mm: of.reduce((n, h) => n + h.mm, 0),
    code: max((h) => h.code),
    windKph: max((h) => h.windKph),
    pop: max((h) => h.pop),
  };
}
const dateAt = (f: Forecast, addDays: number) => {
  const today = localTime(Date.now(), f.timeZone).slice(0, 10);
  return new Date(Date.parse(`${today}T00:00Z`) + addDays * 86_400_000).toISOString().slice(0, 10);
};
/** The steps from this hour on: a kept forecast begins in the past. */
const fromNow = (f: Forecast, list: Hour[]) => {
  const now = localTime(Date.now(), f.timeZone).slice(0, 13);
  const at = list.findIndex((h) => h.time.slice(0, 13) >= now);
  return at < 0 ? [] : list.slice(at);
};

export async function fetchCurrentWeather(
  lat: number,
  lon: number,
): Promise<CurrentWeather | null> {
  const f = await fetchForecast(lat, lon, 3500);
  if (!f) return null;
  const list = fromNow(f, hours(f));
  const today = day(list, dateAt(f, 0));
  if (!list.length || !today) return null;
  return { tempC: list[0].tempC, high: today.high, low: today.low, ...describe(list[0].code) };
}

export type TomorrowWeather = {
  high: number;
  low: number;
  morningTempC: number | null;
  /** 0..100 */
  precipProbabilityMax: number;
  /** The percentage to show, or null where the forecast gives none. */
  rainPercent: number | null;
  condition: string;
  icon: CurrentWeather["icon"];
};

/**
 * Slice 7 — Tomorrow's morning forecast for the Evening Brief.
 * Returns null on any failure so callers can hide the card.
 */
export async function fetchTomorrowWeather(
  lat: number,
  lon: number,
): Promise<TomorrowWeather | null> {
  const f = await fetchForecast(lat, lon, 3500);
  if (!f) return null;
  const list = hours(f);
  const date = dateAt(f, 1);
  const d = day(list, date);
  if (!d) return null;
  const given = f.steps.some(
    (s) =>
      s.data.next_1_hours?.details?.probability_of_precipitation != null &&
      localTime(s.time, f.timeZone).startsWith(date),
  );
  return {
    high: d.high,
    low: d.low,
    morningTempC: list.find((h) => h.time.startsWith(`${date}T08`))?.tempC ?? null,
    precipProbabilityMax: d.pop,
    rainPercent: given ? d.pop : null,
    ...describe(d.code),
  };
}

/** The next hours for the Afternoon Brief, in local time, and the temperature now. */
export async function fetchNextHours(
  lat: number,
  lon: number,
): Promise<{ nowC: number; hours: Hour[] } | null> {
  const f = await fetchForecast(lat, lon, 3500);
  const list = f ? fromNow(f, hours(f)) : [];
  return list.length ? { nowC: list[0].tempC, hours: list } : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Slice 12 — Step 2: Weather Intelligence.
// Richer fetch for the dedicated Weather Intelligence skill.
// Returns a raw, app-shape payload that `deriveWeatherAlerts` turns into
// semantic alerts. Returns null on any failure so callers hide the card.
// ─────────────────────────────────────────────────────────────────────────────

export type WeatherIntel = WeatherIntelInput & {
  /** ISO when this snapshot was produced (server clock). */
  generatedAtISO: string;
};

/** Apparent temperature of the Australian Bureau of Meteorology (Steadman 1994), in the shade. */
export function feelsLike(tempC: number, humidity: number, windMs: number): number {
  const vapour = (humidity / 100) * 6.105 * Math.exp((17.27 * tempC) / (237.7 + tempC));
  return tempC + 0.33 * vapour - 0.7 * windMs - 4;
}

export async function fetchWeatherIntel(lat: number, lon: number): Promise<WeatherIntel | null> {
  const f = await fetchForecast(lat, lon, 4500);
  if (!f) return null;
  const list = fromNow(f, hours(f));
  const today = day(list, dateAt(f, 0));
  const tomorrow = day(list, dateAt(f, 1));
  const step = f.steps.find((s) => localTime(s.time, f.timeZone) === list[0]?.time)?.data.instant
    .details;
  if (!today || !step) return null;
  const next = list.slice(0, 24);
  const clouds = (step.cloud_area_fraction ?? 0) / 100;
  const uv = step.ultraviolet_index_clear_sky;
  return {
    generatedAtISO: new Date().toISOString(),
    nowTempC: list[0].tempC,
    feelsLikeC:
      step.relative_humidity != null
        ? feelsLike(list[0].tempC, step.relative_humidity, step.wind_speed ?? 0)
        : null,
    windKph: list[0].windKph,
    // The forecast gives the index for a clear sky; clouds take off up to three quarters (Kasten and Czeplak 1980).
    uvIndex: uv != null ? uv * (1 - 0.75 * clouds ** 3.4) : null,
    weatherCode: list[0].code,
    hourly: {
      times: next.map((h) => h.time),
      tempC: next.map((h) => h.tempC),
      precipProb: next.map((h) => h.pop),
      precipMm: next.map((h) => h.mm),
      windKph: next.map((h) => h.windKph),
      weatherCode: next.map((h) => h.code),
    },
    daily: {
      maxTempC: today.high,
      minTempC: today.low,
      precipProbMax: today.pop,
      precipSumMm: today.mm,
      weatherCodeMax: today.code,
      windMaxKph: today.windKph,
    },
    // No free source with commercial use covers the world (docs/data-sources.md).
    airQuality: null,
    tonightLowC: tomorrow?.low ?? today.low,
  };
}

/**
 * Resolves a city / "City, State" / US ZIP into lat/lon inside our own server
 * (lib/places), and says WHY when it cannot: "not_found" versus "unavailable".
 * Callers must not tell a user "city not found" when the lookup never ran.
 */
export type GeocodeResult =
  | { status: "ok"; lat: number; lon: number; label: string }
  | { status: "not_found" }
  | { status: "unavailable" };

export async function geocodeLocationDetailed(query: string): Promise<GeocodeResult> {
  try {
    const p = await findPlace(query);
    if (!p) return { status: "not_found" };
    const label = [p.zip ?? p.name, p.zip ? p.name : p.region, p.zip ? p.region : p.countryCode];
    return { status: "ok", lat: p.lat, lon: p.lon, label: label.filter(Boolean).join(", ") };
  } catch {
    return { status: "unavailable" };
  }
}

/** Resolves to null when there is no match OR the lookup failed. Used by /settings/skills manual entry. */
export async function geocodeLocation(query: string): Promise<{
  lat: number;
  lon: number;
  label: string;
} | null> {
  const r = await geocodeLocationDetailed(query);
  return r.status === "ok" ? { lat: r.lat, lon: r.lon, label: r.label } : null;
}
