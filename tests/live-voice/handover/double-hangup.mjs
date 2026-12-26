import { startCall, fakeDb } from "../../_live-harness.mjs";
let twice = 0,
  once = 0,
  never = 0;
const N = 40;
for (let i = 0; i < N; i++) {
  const A = crypto.randomUUID();
  const admin = fakeDb({ slow: 3 });
  const s = await startCall({ admin, call: A, hold: true, events: [{ type: "session.started" }] });
  await new Promise((r) => setTimeout(r, 30));
  const id = [...admin.provider.keys()].filter((k) => /^rtc/.test(k))[0];
  let n = 0;
  const old = admin.provider.stop[id];
  admin.provider.stop[id] = () => {
    n++;
    old();
  };
  // the page leaves: its stream closes, and its report arrives a moment later
  let gone;
  setTimeout(() => {
    gone = s.res.body.cancel();
  }, i * 5);
  await startCall({ admin, report: { call: A, engine: "direct", idle: true } });
  await new Promise((r) => setTimeout(r, 220));
  await gone;
  await new Promise((r) => setTimeout(r, 40));
  const over = admin.provider.get(id) === "ended";
  const open = admin.rows.filter((r) => r.status === "open").length;
  // n: hang-ups ordered by the page's report; the server's own close is the other one
  if (!over || open) never++;
  else if (n) twice++;
  else once++;
}
console.log({ N, reportAlsoHungUp: twice, onlyServer: once, leftOpen: never });
