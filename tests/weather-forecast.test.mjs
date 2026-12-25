// MET Norway's forecast as the app uses it. The answer below is made up in the documented format of Locationforecast 2.0
// ("complete"); no live answer could be fetched where this was written.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { loadTs } from "./_load-ts.mjs";

const START = Date.parse("2026-12-26T02:00:00Z"); // 18:00 on 25 December in Los Angeles
const placeAt = async () => ({ timeZone: "America/Los_Angeles" });
let now, asked, reply;
class FakeDate extends Date {
  constructor(...a) {
    a.length ? super(...a) : super(now);
  }
  static now() {
    return now;
  }
}
const intel = loadTs("src/lib/weather/intel.ts");
const load = () =>
  loadTs("src/lib/weather.server.ts", {
    modules: { "@/lib/places/places.server": { placeAt, findPlace: async () => null } },
    globals: { Date: FakeDate, fetch: async (url, init) => (asked.push([url, init]), reply()) },
  });
/** 48 hourly steps, then six-hourly ones. `at(i)` overrides an hour. */
const forecast =
  (at = () => ({}), headers = {}) =>
  () => {
    const series = [];
    for (let i = 0; i < 90; i += i < 48 ? 1 : 6) {
      const o = at(i);
      const period = {
        summary: { symbol_code: o.symbol ?? "partlycloudy_night" },
        details: {
          precipitation_amount: o.mm ?? 0,
          ...(o.pop != null ? { probability_of_precipitation: o.pop } : {}),
        },
      };
      series.push({
        time: new Date(START + i * 3_600_000).toISOString().replace(".000", ""),
        data: {
          instant: {
            details: {
              air_temperature: o.t ?? 10,
              relative_humidity: 50,
              wind_speed: o.wind ?? 2,
              cloud_area_fraction: o.clouds ?? 0,
              ultraviolet_index_clear_sky: o.uv ?? 0,
            },
          },
          ...(i < 48 ? { next_1_hours: period } : {}),
          next_6_hours: period,
        },
      });
    }
    return Response.json({ properties: { timeseries: series } }, { headers });
  };
const alerts = async (w) =>
  intel.deriveWeatherAlerts(await w.fetchWeatherIntel(34.05223, -118.24368)).map((a) => a.id);

beforeEach(() => {
  now = START + 60_000 * 0;
  asked = [];
  reply = forecast();
});

test("the request says who we are, sends two decimals, and is not repeated within three hours", async () => {
  const w = load();
  const got = await w.fetchCurrentWeather(34.05223, -118.24368);
  assert.deepEqual(got, {
    tempC: 10,
    high: 10,
    low: 10,
    condition: "Mostly clear",
    icon: "CloudSun",
  });
  const [[url, init]] = asked;
  assert.equal(
    url,
    "https://api.met.no/weatherapi/locationforecast/2.0/complete?lat=34.05&lon=-118.24",
  );
  assert.match(init.headers["User-Agent"], /^RestPilotAI\/1\.0 https:\/\/restpilotai\.com /);
  await w.fetchTomorrowWeather(34.0549, -118.2401);
  now += 2.9 * 3_600_000;
  await w.fetchWeatherIntel(34.05, -118.24);
  assert.equal(asked.length, 1);
  now += 0.2 * 3_600_000;
  await w.fetchCurrentWeather(34.05, -118.24);
  assert.equal(asked.length, 2);
});

test("days are the customer's own: today until local midnight, tomorrow with 8 AM", async () => {
  // 18:00 local is step 0, midnight step 6, 8 AM step 14.
  reply = forecast((i) => ({
    t: i < 6 ? 12 - i : i === 14 ? 5.4 : i === 20 ? 17 : i === 10 ? 3 : 9,
  }));
  const w = load();
  const today = await w.fetchCurrentWeather(1, 1);
  assert.deepEqual([today.tempC, today.high, today.low], [12, 12, 7]);
  const t = await w.fetchTomorrowWeather(1, 1);
  assert.deepEqual([t.morningTempC, t.high, t.low], [5.4, 17, 3]);
  // Two hours later the kept forecast starts at the hour it is now.
  now += 2 * 3_600_000;
  assert.equal((await w.fetchCurrentWeather(1, 1)).tempC, 10);
});

test("rain: a percentage is shown only where the forecast gives one; rain in the forecast still warns", async () => {
  reply = forecast((i) => (i >= 2 && i < 20 ? { symbol: "rain", mm: 1 } : {}));
  let w = load();
  let t = await w.fetchTomorrowWeather(1, 1);
  assert.deepEqual([t.precipProbabilityMax, t.rainPercent, t.condition], [60, null, "Rain"]);
  assert.ok((await alerts(w)).includes("rain_soon"));
  assert.equal((await w.fetchNextHours(1, 1)).hours[2].pop, 60);
  reply = forecast((i) => ({ pop: i > 6 && i < 20 ? 45 : 5, mm: 0.1 }));
  w = load();
  t = await w.fetchTomorrowWeather(1, 1);
  assert.deepEqual([t.precipProbabilityMax, t.rainPercent], [45, 45]);
  assert.ok(!(await alerts(w)).includes("rain_soon"));
});

test("every alert of the app still has its cause, except air quality", async () => {
  for (const [over, id] of [
    [{ symbol: "rainandthunder", mm: 9 }, "storm"],
    [{ symbol: "heavyrain", mm: 9 }, "heavy_rain"],
    [{ symbol: "heavysnow", mm: 1, t: -2 }, "snow"],
    [{ symbol: "fog" }, "fog"],
    [{ t: 33 }, "heat_warning"],
    [{ t: 39 }, "extreme_heat"],
    [{ t: 1 }, "cold_warning"],
    [{ t: -12 }, "extreme_cold"],
    [{ wind: 12 }, "high_wind"],
    [{ uv: 9 }, "high_uv"],
    [{ t: 25 }, "bedtime_comfort"],
  ]) {
    reply = forecast(() => over);
    assert.ok((await alerts(load())).includes(id), id);
  }
  reply = forecast(() => ({ uv: 9, clouds: 100 }));
  assert.ok(!(await alerts(load())).includes("high_uv"), "not under a closed cloud cover");
  assert.equal((await load().fetchWeatherIntel(1, 1)).airQuality, null);
});

test("symbols, and the felt temperature", () => {
  const w = load();
  for (const [s, code] of [
    ["clearsky_day", 0],
    ["fair_night", 1],
    ["cloudy", 3],
    ["fog", 45],
    ["lightrain", 61],
    ["heavyrainshowers_day", 82],
    ["lightssnowshowersandthunder_day", 95],
    ["snowshowers_polartwilight", 73],
    ["heavysleet", 67],
    [undefined, 3],
    ["something_new", 3],
  ])
    assert.equal(w.symbolToWmo(s), code, s);
  assert.ok(w.feelsLike(35, 70, 0.5) > 40 && w.feelsLike(0, 50, 10) < -9);
});

test("an error, an empty answer or a dead network hides the card", async () => {
  for (const r of [
    () => new Response("", { status: 403 }),
    () => Response.json({}),
    () => {
      throw new TypeError("network");
    },
  ]) {
    reply = r;
    const w = load();
    assert.deepEqual(
      [
        await w.fetchCurrentWeather(1, 1),
        await w.fetchTomorrowWeather(1, 1),
        await w.fetchNextHours(1, 1),
        await w.fetchWeatherIntel(1, 1),
      ],
      [null, null, null, null],
    );
  }
});
