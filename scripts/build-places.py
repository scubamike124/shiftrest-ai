#!/usr/bin/env python3
"""Writes src/lib/places/data.server.ts: cities and US ZIP codes, so that a place is looked up inside our own server.

  python3 scripts/build-places.py <cities5000.json> <admin1.json> <countries.json> <us-zips key-value.js>

Sources (nothing here is fetched):
  cities5000.json, countries.json   PyPI geonamescache 3.0.2   data by GeoNames, CC BY 4.0
  admin1.json                       npm cities.json 1.1.67     data by GeoNames, CC BY 4.0
  key-value.js                      npm us-zips 2022.9.1       US Census Bureau ZIP Code Tabulation Areas, public domain
Changed: fewer fields, coordinates rounded to two decimals (about 1 km), other names only in Latin letters and only for
places of 250,000 people or more.
"""
import json, re, sys, unicodedata

def fold(s):
    s = unicodedata.normalize("NFD", s.replace("ß", "ss").replace("ø", "o").replace("Ø", "O").replace("ł", "l").replace("Ł", "L"))
    s = re.sub(r"[^a-z0-9]+", " ", "".join(c for c in s if not unicodedata.combining(c)).lower())
    return re.sub(r"\bsaint\b", "st", s).strip()

cities_file, admin_file, countries_file, zips_file = sys.argv[1:5]
latin = lambda s: all(ord(c) < 0x250 or 0x1E00 <= ord(c) < 0x1F00 for c in s)
clean = lambda s: re.sub(r"[|\n`\\$]", " ", s)
cities = sorted(json.load(open(cities_file)).values(), key=lambda c: (-c["population"], c["geonameid"]))
zones = sorted({c["timezone"] for c in cities})
rows = []
for c in cities:
    row = [clean(c["name"]), c["countrycode"], c["admin1code"], f'{c["latitude"]:.2f}', f'{c["longitude"]:.2f}', str(c["population"] // 100), str(zones.index(c["timezone"]))]
    if c["population"] >= 250_000:
        other = {fold(a) for a in c["alternatenames"] if latin(a) and "'" not in a}
        other = sorted(a for a in other if len(a) >= 4 and a != fold(c["name"]))
        if other: row.append(";".join(other))
    rows.append("|".join(row))
used = {f'{c["countrycode"]}.{c["admin1code"]}' for c in cities}
regions = "\n".join(f'{a["code"]}|{clean(a["name"])}' for a in json.load(open(admin_file)) if a["code"] in used)
countries = "\n".join(f'{k}|{clean(v["name"])}' for k, v in json.load(open(countries_file)).items())
zips = re.findall(r'"(\d{5})", \{latitude: (-?[\d.]+), longitude: (-?[\d.]+)\}', open(zips_file).read())
assert len(cities) > 60_000 and len(zips) > 30_000, (len(cities), len(zips))
out, last = [], 0
for z, a, o in sorted(zips):
    out.append(f"{int(z) - last:x} {round(float(a) * 100):d} {round(float(o) * 100):d}")
    last = int(z)
parts = {"ZONES": "\n".join(zones), "COUNTRIES": countries, "REGIONS": regions, "CITIES": "\n".join(rows), "US_ZIPS": "\n".join(out)}
with open("src/lib/places/data.server.ts", "w", encoding="utf-8") as f:
    f.write("// Written by scripts/build-places.py. Do not edit.\n// Places: GeoNames (https://www.geonames.org), CC BY 4.0, shortened. ZIP codes: US Census Bureau.\n/* eslint-disable */\n")
    for name, text in parts.items(): f.write(f"export const {name} = `{text}`;\n")
