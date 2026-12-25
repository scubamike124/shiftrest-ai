// Password-recovery return into the iOS app: URL allow-list, handler behaviour and web wiring.
// No device, network or Xcode needed: node --test tests/app-return.test.mjs
// (The URL scheme registration in Info.plist is native and lives with ios-app/, not in this repo.)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadTs } from "./_load-ts.mjs";

const {
  APP_URL_SCHEME,
  buildAppRecoveryUrl,
  installAppUrlListener,
  continueRecovery,
  isIosBrowser,
  maskEmail,
  recoveryEntry,
  isRestPilotShell,
  parseAppRecoveryUrl,
  recoveryLandingPath,
} = loadTs("src/lib/native/app-return.ts");

const root = new URL("../", import.meta.url);
const text = (p) => fs.readFileSync(new URL(p, root), "utf8");
const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9"; // fake, 64 hex
const GOOD = `${APP_URL_SCHEME}://auth/recovery?token_hash=${TOKEN}&type=recovery`;

test("builds and parses the exact recovery URL", () => {
  assert.equal(buildAppRecoveryUrl(TOKEN), GOOD);
  assert.deepEqual(parseAppRecoveryUrl(GOOD), { tokenHash: TOKEN });
  assert.deepEqual(
    parseAppRecoveryUrl(`${APP_URL_SCHEME}://auth/recovery?type=recovery&token_hash=${TOKEN}`),
    {
      tokenHash: TOKEN,
    },
  );
  assert.equal(buildAppRecoveryUrl("short"), null);
  assert.equal(buildAppRecoveryUrl(`${TOKEN}&next=//evil.example`), null);
});

test("the handler rejects foreign schemes, hosts, paths, parameters and malformed tokens", () => {
  const q = `token_hash=${TOKEN}&type=recovery`;
  const rejected = [
    `https://restpilotai.com/auth/recovery?${q}`, // universal-link style is not accepted by this build
    `https://evil.example/auth/recovery?${q}`,
    `restpilotai://auth/recovery?${q}`, // other scheme
    `com.restpilotai.app.evil://auth/recovery?${q}`,
    `COM.RESTPILOTAI.APP://auth/recovery?${q}`,
    `${APP_URL_SCHEME}://evil/recovery?${q}`, // host
    `${APP_URL_SCHEME}://auth.evil.example/recovery?${q}`,
    `${APP_URL_SCHEME}://user@auth/recovery?${q}`,
    `${APP_URL_SCHEME}://auth:80/recovery?${q}`,
    `${APP_URL_SCHEME}://auth/recovery/extra?${q}`, // path
    `${APP_URL_SCHEME}://auth/other?${q}`,
    `${APP_URL_SCHEME}://auth/recovery/../x?${q}`,
    `${APP_URL_SCHEME}://auth/recovery?${q}&next=https://evil.example`, // extra params
    `${APP_URL_SCHEME}://auth/recovery?${q}&redirect_to=/dashboard`,
    `${APP_URL_SCHEME}://auth/recovery?${q}&token_hash=${TOKEN}`, // repeated
    `${APP_URL_SCHEME}://auth/recovery?token_hash=${TOKEN}`, // no type
    `${APP_URL_SCHEME}://auth/recovery?token_hash=${TOKEN}&type=signup`, // wrong type
    `${APP_URL_SCHEME}://auth/recovery?token_hash=${TOKEN}&type=magiclink`,
    `${APP_URL_SCHEME}://auth/recovery?token_hash=&type=recovery`,
    `${APP_URL_SCHEME}://auth/recovery?token_hash=abc&type=recovery`, // too short
    `${APP_URL_SCHEME}://auth/recovery?token_hash=${TOKEN}%2F..%2F&type=recovery`, // encoded junk
    `${APP_URL_SCHEME}://auth/recovery?token_hash=${TOKEN}'"<x>&type=recovery`,
    `${APP_URL_SCHEME}://auth/recovery?${q}#frag`,
    `${APP_URL_SCHEME}://auth/recovery?${q}\n`,
    ` ${GOOD}`,
    `${APP_URL_SCHEME}://auth/recovery?token_hash=${"a".repeat(5000)}&type=recovery`,
    `${APP_URL_SCHEME}://auth/recovery`,
    "",
    null,
    undefined,
    42,
    { url: GOOD },
  ];
  for (const url of rejected)
    assert.equal(parseAppRecoveryUrl(url), null, String(url).slice(0, 80));
});

test("the in-app destination is a fixed same-origin path built only from the token", () => {
  const path = recoveryLandingPath(TOKEN);
  assert.equal(
    path,
    `/auth/callback?token_hash=${TOKEN}&type=recovery&next=%2Freset-password%3FfromRecovery%3D1`,
  );
  assert.ok(path.startsWith("/auth/callback?") && !path.startsWith("//"));
  assert.throws(() => recoveryLandingPath("x"));
  assert.throws(() => recoveryLandingPath("//evil.example"));
});

test("shell and iOS browser detection", () => {
  const shell =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 RestPilotWebOAuth/1 RestPilotApp/1.0.0";
  const safari =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
  const ipadDesktop =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15";
  const mac = ipadDesktop;
  const android =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36";
  assert.equal(isRestPilotShell(shell), true);
  assert.equal(isRestPilotShell(safari), false);
  assert.equal(isRestPilotShell("RestPilotApp"), false);
  assert.equal(isRestPilotShell(undefined), false);
  assert.equal(isIosBrowser(safari, "iPhone", 5), true);
  assert.equal(isIosBrowser(ipadDesktop, "MacIntel", 5), true);
  assert.equal(isIosBrowser(mac, "MacIntel", 0), false);
  assert.equal(isIosBrowser(android, "Linux armv8l", 5), false);
  assert.equal(isIosBrowser(undefined), false);
});

function fakeWindow(userAgent, withPlugin = true) {
  const assigned = [];
  const listeners = [];
  const removed = [];
  const App = {
    addListener(event, cb) {
      assert.equal(event, "appUrlOpen");
      listeners.push(cb);
      return Promise.resolve({ remove: () => removed.push(cb) });
    },
  };
  const win = {
    navigator: { userAgent },
    location: { assign: (u) => assigned.push(u) },
    Capacitor: withPlugin ? { Plugins: { App } } : {},
  };
  return { win, assigned, listeners, removed };
}
const SHELL_UA = "Mozilla/5.0 (iPhone) RestPilotWebOAuth/1 RestPilotApp/1.0.0";
const tick = () => new Promise((r) => setImmediate(r));

test("the listener is inert on the website and without the native plugin", async () => {
  const web = fakeWindow("Mozilla/5.0 (iPhone) Safari/604.1");
  installAppUrlListener(web.win)();
  assert.equal(web.listeners.length, 0);
  const noPlugin = fakeWindow(SHELL_UA, false);
  installAppUrlListener(noPlugin.win)();
  assert.equal(noPlugin.listeners.length, 0);
});

test("the listener navigates the web view only for the allow-listed URL, once per token", async () => {
  const { win, assigned, listeners, removed } = fakeWindow(SHELL_UA);
  const dispose = installAppUrlListener(win);
  await tick();
  assert.equal(listeners.length, 1);
  const fire = (url) => listeners[0]({ url });
  fire("https://evil.example/auth/recovery?token_hash=" + TOKEN + "&type=recovery");
  fire(`${APP_URL_SCHEME}://evil/recovery?token_hash=${TOKEN}&type=recovery`);
  fire(`${GOOD}&next=https://evil.example`);
  fire(undefined);
  assert.deepEqual(assigned, []);
  fire(GOOD);
  fire(GOOD); // duplicate delivery
  assert.deepEqual(assigned, [recoveryLandingPath(TOKEN)]);
  const second = "f".repeat(64);
  fire(`${APP_URL_SCHEME}://auth/recovery?token_hash=${second}&type=recovery`);
  assert.equal(assigned.length, 2);
  dispose();
  await tick();
  assert.equal(removed.length, 1);
});

test("a cold-launch URL delivered during addListener is handled", async () => {
  const assigned = [];
  const win = {
    navigator: { userAgent: SHELL_UA },
    location: { assign: (u) => assigned.push(u) },
    Capacitor: {
      Plugins: {
        App: {
          addListener(_e, cb) {
            cb({ url: GOOD }); // Capacitor replays a retained launch URL on the first listener
            return Promise.resolve({ remove() {} });
          },
        },
      },
    },
  };
  installAppUrlListener(win);
  await tick();
  assert.deepEqual(assigned, [recoveryLandingPath(TOKEN)]);
});

// ---- native configuration and wiring --------------------------------------------------------

test("the shell user-agent token is the one the rest of the app already uses", () => {
  // src/lib/native-request.ts is the single definition of the shell UA token (appendUserAgent in
  // ios-app/capacitor.config.json). app-return.ts must key off the same token.
  const nativeApp = text("src/lib/native-request.ts");
  assert.match(nativeApp, /NATIVE_APP_UA_TOKEN = "RestPilotApp\/"/);
  assert.equal(isRestPilotShell("Mozilla/5.0 (iPhone) RestPilotWebOAuth/1 RestPilotApp/1.0.0"), true);
  assert.equal(isRestPilotShell("Mozilla/5.0 (iPhone) Safari/604.1"), false);
});

test("website recovery is untouched: the email link is still https and the root installs the handler", () => {
  const webhook = text("src/routes/lovable/email/auth/webhook.ts");
  assert.match(
    webhook,
    /return `https:\/\/\$\{ROOT_DOMAIN\}\/auth\/callback\?\$\{params\.toString\(\)\}`/,
  );
  assert.doesNotMatch(webhook, new RegExp(APP_URL_SCHEME.replace(/\./g, "\\.")));
  assert.match(text("src/routes/__root.tsx"), /installAppUrlListener\(window/);
  const callback = text("src/routes/auth.callback.tsx");
  assert.match(callback, /recoveryEntry\(/);
  assert.match(callback, /Continue in browser/);
});

// ---- login-CSRF guard: a hostile link must not create or replace a session ----------------------

test("inside the app a recovery link always needs a tap; browsers keep their behaviour", () => {
  const shell = "Mozilla/5.0 (iPhone) RestPilotWebOAuth/1 RestPilotApp/1.0.0";
  const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1";
  const chrome = "Mozilla/5.0 (X11; Linux x86_64) Chrome/120 Safari/537.36";
  assert.equal(
    recoveryEntry({ userAgent: shell, platform: "iPhone", maxTouchPoints: 5 }),
    "confirm",
  );
  assert.equal(
    recoveryEntry({ userAgent: safari, platform: "iPhone", maxTouchPoints: 5 }),
    "open-app",
  );
  assert.equal(
    recoveryEntry({ userAgent: chrome, platform: "Linux x86_64", maxTouchPoints: 0 }),
    "verify",
  );
  assert.equal(recoveryEntry({}), "verify");
});

test("a hostile URL opened while signed in only navigates; it never touches the session", async () => {
  const calls = [];
  const assigned = [];
  const win = {
    navigator: { userAgent: "Mozilla/5.0 RestPilotApp/1.0.0" },
    location: { assign: (u) => assigned.push(u) },
    // Any auth call would be recorded here. The listener module has no access to one.
    supabase: new Proxy({}, { get: (_t, k) => () => calls.push(String(k)) }),
    Capacitor: {
      Plugins: {
        App: {
          addListener: (_e, cb) => {
            setImmediate(() =>
              cb({
                url: `${APP_URL_SCHEME}://auth/recovery?token_hash=${"b".repeat(64)}&type=recovery`,
              }),
            );
            return Promise.resolve({ remove() {} });
          },
        },
      },
    },
  };
  installAppUrlListener(win);
  // Wait for the navigation itself, not a fixed time: 10 ms was too short on a busy machine.
  for (let i = 0; i < 200 && !assigned.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, []);
  // The destination is the callback route, which in the shell is "confirm" (nothing verified yet).
  assert.match(assigned[0], /^\/auth\/callback\?/);
  assert.equal(recoveryEntry({ userAgent: win.navigator.userAgent }), "confirm");
});

test("Continue drops an existing session before verifying; without one it only verifies", async () => {
  const run = async (signedIn) => {
    const order = [];
    const out = await continueRecovery({
      hasSession: async () => (order.push("hasSession"), signedIn),
      signOutLocal: async () => order.push("signOutLocal"),
      verify: async () => (order.push("verify"), "ok"),
    });
    assert.equal(out, "ok");
    return order;
  };
  assert.deepEqual(await run(true), ["hasSession", "signOutLocal", "verify"]);
  assert.deepEqual(await run(false), ["hasSession", "verify"]);
});

test("the callback route verifies only from the effect for non-app browsers or from a button tap", () => {
  const src = text("src/routes/auth.callback.tsx");
  const effect = src.slice(src.indexOf("useEffect(() => {"), src.indexOf("async function verify"));
  // Both the app ("confirm") and the iOS browser ("open-app") branches return before verify().
  assert.match(effect, /entry === "confirm"[\s\S]*?return;/);
  assert.match(effect, /if \(handoff\) \{[\s\S]*?return;/);
  assert.equal((src.match(/\bverify\(/g) || []).length, 3); // definition, effect, proceed()
  assert.match(src, /onClick=\{cancel\}/);
  assert.match(src, /navigate\(\{ to: "\/", replace: true \}\)/);
  const cancelBody = src.slice(src.indexOf("function cancel"), src.indexOf("return (\n    <main"));
  assert.doesNotMatch(cancelBody, /signOut|verifyOtp|setSession/);
  assert.match(text("src/routes/reset-password.tsx"), /Not me/);
  assert.match(text("src/routes/reset-password.tsx"), /signOut\(\{ scope: "local" \}\)/);
});

test("maskEmail", () => {
  assert.equal(maskEmail("nick@example.com"), "n***@example.com");
  assert.equal(maskEmail(undefined), null);
  assert.equal(maskEmail("nodomain"), null);
});
