# Outside data and media in RestPilot AI, and whether a paid app may use them

Checked 25 December 2026. "Read" says how the terms were read: most of these websites could not be opened from where this was written.

| Source | Used for | Commercial use | Credit | Rests on |
| --- | --- | --- | --- | --- |
| Open-Meteo, free API | was: weather, air quality, city search | **No** | needed, was missing next to the data | "You may only use the free API services for non-commercial purposes." Non-commercial means apps "that do not have subscriptions or advertising". Source of open-meteo.com/en/terms, read in github.com/open-meteo/open-meteo-website |
| BigDataCloud, free reverse geocoding | was: city name for a position | Yes, but only for the device's position of that moment | none found | The app also sent saved positions, which the fair use policy excludes: "Pre-stored or externally-sourced coordinates are not permitted". bigdatacloud.com, read as search quotes only |
| OSRM demo server | was: drive times | **Not as used** | needed, was missing | "If the Demo Server is used in a commercial product, it needs to be publicly accessible and featuring proper attribution." Ours was behind a sign-in. github.com/Project-OSRM/osrm-backend/wiki/Api-usage-policy |
| MET Norway, Locationforecast 2.0 | weather now | Yes | given in /legal/third-parties | "Is this API free, even for commercial use? Yes!" docs.api.met.no/doc/FAQ, read as search quotes only |
| GeoNames | city search and city names now, as data in our server | Yes | given in /legal/third-parties | CC BY 4.0, commercial use allowed: geonames.org/export, read as a search summary only |
| US Census Bureau ZIP areas (npm us-zips, MIT) | US ZIP search now, as data in our server | Yes, a work of the US government | named | README of the package |
| Instrument Serif, Work Sans | fonts, served by us | Yes | licence is in the packages | SIL Open Font License 1.1, LICENSE of each @fontsource package |
| three.js decoder from cdn.jsdelivr.net | 3D companion | Yes (open source) | none | the package's licence |
| Sleep and alarm sounds | made by our own code | ours | none | src/lib/sounds/synth.ts, src/lib/alarm/sounds.ts |
| Portrait pictures | companion | made with OpenAI's image tool (marks in the files) | none | not checked: OpenAI's current terms |
| 3D companion model, companion-default.glb | companion | **unknown**: no source or licence is on record | unknown | src/assets/companion/companion-default.glb.asset.json |
| Links to PubMed, CDC, NIH and others | reading, opened by the customer | links only | not needed | |

OpenAI, ElevenLabs, Lovable, Stripe, Fitbit and Oura are services under the company's own accounts, not free data sources. Not checked here: that the ElevenLabs account is on a paid plan (its free plan has other terms).

## Before the first use of MET Norway

Its terms are "a legally binding agreement which must be read, understood and accepted by a human in authority before using our service", and the FAQ says that this cannot be left to an AI.
So a person of the company reads https://api.met.no/doc/TermsOfService before this version of the website goes live. No account and no payment.

## What differs from before

- Air quality alerts are gone: no free source for a paid app covers the world without an account. They were part of the experimental skills, which are off unless a customer switches them on.
- Drive times are off until a router is named in `ROUTING_BASE_URL` (OSRM interface); the tile is hidden like the other coming skills. Saved destinations stay stored. The old numbers held no live traffic either.
- The percentage for rain is shown only where MET Norway gives one. Elsewhere rain in the forecast still raises the same warnings.
- "High" and "low" of today count from now to midnight.
- City search knows places of 5,000 people or more and US ZIP codes, no villages and no foreign postal codes. A position is named after the town it belongs to.
