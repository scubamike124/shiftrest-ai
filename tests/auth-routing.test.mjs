// Regression tests for the /auth sign-up and password-recovery pages (found by driving the pages in a
// real browser with stubbed backends). Offline: node --test tests/auth-routing.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const root = new URL("../", import.meta.url);
const text = (p) => fs.readFileSync(new URL(p, root), "utf8");

test("/auth/callback is a child of /auth, so /auth must render an <Outlet />", () => {
  // auth.callback.tsx nests under auth.tsx (generated route tree). Without an Outlet in the parent
  // the sign-in form replaced the callback page and no email link was ever verified.
  const tree = text("src/routeTree.gen.ts");
  assert.match(tree, /AuthCallbackRoute = AuthCallbackRouteImport\.update\(\{[^}]*getParentRoute: \(\) => AuthRoute/s);
  const auth = text("src/routes/auth.tsx");
  assert.match(auth, /component: AuthLayout/);
  assert.match(auth, /useChildMatches\(/);
  const layout = auth.slice(auth.indexOf("function AuthLayout"), auth.indexOf("function AuthPage"));
  assert.match(layout, /hasChild \? <Outlet \/> : <AuthPage \/>/);
});

test("the email form cannot be submitted natively before React has hydrated", () => {
  // A pre-hydration submit is a plain GET to /auth?email=...&password=... (password in the URL).
  const auth = text("src/routes/auth.tsx");
  assert.match(auth, /const \[hydrated, setHydrated\] = useState\(false\)/);
  assert.match(auth, /setHydrated\(true\)/);
  assert.match(auth, /type="submit"\s+disabled=\{loading \|\| !hydrated\}/);
});

test("after a recovery link verifies, /reset-password is opened with a literal ?fromRecovery=1", () => {
  // The router JSON-encodes string search values: "1" became ?fromRecovery=%221%22 and the page
  // reported a valid, just-verified link as invalid or expired.
  const cb = text("src/routes/auth.callback.tsx");
  assert.match(cb, /search: \{ fromRecovery: 1 \} as never/);
  assert.doesNotMatch(cb, /fromRecovery: "1"/);
  const rp = text("src/routes/reset-password.tsx");
  assert.match(rp, /get\("fromRecovery"\)\?\.replace\(\/"\/g, ""\) === "1"/);
});

test("a failed recovery link offers a new reset email, not a sign-up confirmation", () => {
  const cb = text("src/routes/auth.callback.tsx");
  assert.match(cb, /setLinkType\(rawType\)/);
  assert.match(cb, /recovery\s*\?\s*await supabase\.auth\.resetPasswordForEmail\(/);
  assert.match(cb, /redirectTo: `\$\{window\.location\.origin\}\/reset-password`/);
  assert.match(cb, /Send a new reset link/);
  assert.match(cb, /Resend verification email/);
});
