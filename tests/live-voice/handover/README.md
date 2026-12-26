# To repeat the runs of the live voice

- `run.sh <n>`: the whole conversation run (`../companion.e2e.mjs`) with n conversations for each mode.
- `START=1 run.sh 20`: the start with all its scenes (`../start.mjs`). `SCENE=site` only the 20 talks and their times,
  `DB=50|100|300` how long the stand-in database takes for one answer. `SCENE="left and"`, `"far too"`, `"no sound"`,
  `"short word"`, `"ten rounds"`, `"failure"`, `"impatient"`, `"delay"` one scene.
- `VOICE_PORT=5400 run.sh pass tests/live-voice/check.e2e.mjs`: the voice check page (lab).
- `cold-server.patch`: a scene for a server that has just been started; `NOWARM=1 START=1 SCENE=cold`. Never run so far.
- `double-hangup.mjs`: shows that the page's report and the server can both hang up the same call, and none stays open.
- `full.sh`: types, node tests, bun tests, build.
- `engine-table.sql`: reads the numbers of the test calls; it changes nothing.

The database stand-in knows `/__delay?ms=`, `/__tester?v=0|1`, `/__access?v=<json>`, `/__state`, `/__reset`.
The times are those of stand-ins and a desktop Chromium: no iPhone, no real network, no real voice service.
