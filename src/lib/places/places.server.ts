// Finds a place by its name and names a place from its coordinates, inside our own server: no other service is asked and
// no location leaves it. Data: GeoNames, CC BY 4.0, and the US Census Bureau's ZIP areas (scripts/build-places.py).

export type Place = {
  name: string;
  region: string;
  countryCode: string;
  country: string;
  lat: number;
  lon: number;
  population: number;
  timeZone: string;
};
type Entry = Place & { key: string; regionCode: string };
type Index = {
  /** Largest first. */
  places: Entry[];
  /** Folded name (or other name) to places, largest first. */
  names: Map<string, Entry[]>;
  zips: Map<string, [number, number]>;
};

/** Lower case, no accents, no punctuation: "Saint-Étienne" and "st. etienne" are the same. Same rule as the script. */
export function fold(text: string): string {
  return text
    .replace(/ß/g, "ss")
    .replace(/ø/gi, "o")
    .replace(/ł/gi, "l")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\bsaint\b/g, "st")
    .trim();
}

let index: Promise<Index> | undefined;
async function load(): Promise<Index> {
  const data = await import("./data.server");
  const pairs = (text: string) =>
    new Map(text.split("\n").map((l) => l.split("|") as [string, string]));
  const zones = data.ZONES.split("\n");
  const countries = pairs(data.COUNTRIES);
  const regions = pairs(data.REGIONS);
  const names: Index["names"] = new Map();
  const add = (name: string, place: Entry) => {
    const list = names.get(name);
    if (list) list.push(place);
    else names.set(name, [place]);
  };
  const places = data.CITIES.split("\n").map((line) => {
    const [name, countryCode, regionCode, lat, lon, hundreds, zone, other] = line.split("|");
    const place: Entry = {
      name,
      key: fold(name),
      countryCode,
      country: countries.get(countryCode) ?? "",
      regionCode,
      region: regions.get(`${countryCode}.${regionCode}`) ?? "",
      lat: Number(lat),
      lon: Number(lon),
      population: Number(hundreds) * 100,
      timeZone: zones[Number(zone)],
    };
    add(place.key, place);
    for (const o of other ? other.split(";") : []) add(o, place);
    return place;
  });
  const zips: Index["zips"] = new Map();
  let zip = 0;
  for (const line of data.US_ZIPS.split("\n")) {
    const [step, lat, lon] = line.split(" ");
    zip += parseInt(step, 16);
    zips.set(String(zip).padStart(5, "0"), [Number(lat) / 100, Number(lon) / 100]);
  }
  return { places, names, zips };
}
function places(): Promise<Index> {
  index ??= load().catch((e) => {
    index = undefined;
    throw e;
  });
  return index;
}

const RAD = Math.PI / 180;
function km(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const h =
    Math.sin(((bLat - aLat) * RAD) / 2) ** 2 +
    Math.cos(aLat * RAD) * Math.cos(bLat * RAD) * Math.sin(((bLon - aLon) * RAD) / 2) ** 2;
  return 12_742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * The town or city a point belongs to, or null when none is within 150 km. A large city reaches further than a village
 * next to it: the distance counts in proportion to the square root of the population.
 */
export async function placeAt(lat: number, lon: number): Promise<Place | null> {
  let best: Entry | null = null;
  let bestScore = Infinity;
  for (const p of (await places()).places) {
    if (Math.abs(p.lat - lat) > 1.4) continue;
    const d = km(lat, lon, p.lat, p.lon);
    const score = (d + 0.5) / Math.sqrt(Math.max(p.population, 1000));
    if (d <= 150 && score < bestScore) [best, bestScore] = [p, score];
  }
  return best;
}

/** "City", "City, State", "City, Country" or a US ZIP code. The largest place that fits, or null. */
export async function findPlace(query: string): Promise<(Place & { zip?: string }) | null> {
  const { places: all, names, zips } = await places();
  const zip = /^\s*(\d{5})(?:-\d{4})?\s*(?:,?\s*(?:US|USA))?\s*$/i.exec(query)?.[1];
  if (zip) {
    const at = zips.get(zip);
    const near = at ? await placeAt(at[0], at[1]) : null;
    return at && near ? { ...near, lat: at[0], lon: at[1], zip } : null;
  }
  const [first, ...rest] = query.split(",").map(fold).filter(Boolean);
  if (!first) return null;
  const fits = (p: Entry) =>
    rest.every(
      (r) =>
        [p.regionCode, p.region, p.countryCode, p.country].some((v) => fold(v) === r) ||
        (r === "usa" && p.countryCode === "US") ||
        (r === "uk" && p.countryCode === "GB"),
    );
  const exact = names.get(first)?.filter(fits) ?? [];
  // A place that really has this name comes before one that has it as another name, unless that one is far larger.
  const weight = (p: Entry) => p.population * (p.key === first ? 10 : 1);
  if (exact.length) return exact.reduce((a, b) => (weight(b) > weight(a) ? b : a));
  // "New York NY": the last word as the state.
  const words = first.split(" ");
  if (!rest.length && words.length > 1) {
    const [name, state] = [words.slice(0, -1).join(" "), words[words.length - 1]];
    const hit = names
      .get(name)
      ?.find((p) => fold(p.regionCode) === state || fold(p.countryCode) === state);
    if (hit) return hit;
  }
  if (first.length < 3) return null;
  return all.find((p) => p.key.startsWith(first) && fits(p)) ?? null;
}
