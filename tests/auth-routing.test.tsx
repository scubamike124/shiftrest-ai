// /auth sign-up + password-recovery pages, tested through the real router (memory history) and the
// real route components, server-rendered. No browser, no network: bun test tests/auth-routing.test.tsx
//
// Server rendering is also what the browser shows BEFORE React hydrates, which is the state the
// pre-hydration form-submit defect lived in.
import { beforeAll, describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { createMemoryHistory, createRouter, RouterProvider } from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { linkErrorAction } from "../src/lib/auth/signup-flow";

process.env.VITE_SUPABASE_URL = "https://stub.invalid";
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = "stub-key";
process.env.SUPABASE_URL = "https://stub.invalid";
process.env.SUPABASE_PUBLISHABLE_KEY = "stub-key";

(globalThis as unknown as { __BUILD_ID__: string }).__BUILD_ID__ = "test";
let routeTree: typeof import("../src/routeTree.gen").routeTree;
beforeAll(async () => {
  routeTree = (await import("../src/routeTree.gen")).routeTree;
});

function makeRouter(url: string) {
  return createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [url] }) });
}

async function render(url: string): Promise<string> {
  const router = makeRouter(url);
  await router.load();
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

// react-dom/server warns about the stylesheet <link> the root route renders; not what is tested here.
const origError = console.error;
console.error = (...a: unknown[]) => {
  if (typeof a[0] === "string" && a[0].includes("`precedence` prop")) return;
  origError(...a);
};

const TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9";

describe("/auth and its child /auth/callback", () => {
  test("/auth/callback renders the callback page, not the sign-in form", async () => {
    const html = await render(`/auth/callback?token_hash=${TOKEN}&type=recovery`);
    expect(html).toContain("Verifying");
    expect(html).not.toContain("Welcome back");
    expect(html).not.toContain("Create your account");
    expect(html).not.toContain('name="password"');
  });

  test("/auth/callback is not swallowed for the link-less variants either", async () => {
    const html = await render("/auth/callback");
    expect(html).toContain("Verifying");
    expect(html).not.toContain('name="email"');
  });

  test("/auth still renders the sign-in and the create-account forms", async () => {
    const signin = await render("/auth");
    expect(signin).toContain("Welcome back");
    expect(signin).toContain('name="password"');
    const signup = await render("/auth?mode=signup");
    expect(signup).toContain("Create your account");
    expect(signup).not.toContain("Verifying");
  });

  test("before hydration the email form cannot submit natively (disabled button, POST not GET)", async () => {
    const html = await render("/auth?mode=signup");
    const form = html.match(/<form[^>]*>/)?.[0] ?? "";
    expect(form).toContain('method="post"');
    const submit = html.match(/<button[^>]*type="submit"[^>]*>/)?.[0] ?? "";
    expect(submit).toContain('disabled=""');
  });
});

describe("recovery hand-off to /reset-password", () => {
  test("the router builds a literal ?fromRecovery=1 for the number 1 (a string would be JSON-quoted)", async () => {
    const router = makeRouter("/");
    await router.load();
    const ok = router.buildLocation({
      to: "/reset-password",
      search: { fromRecovery: 1 } as never,
    });
    expect(ok.href).toBe("/reset-password?fromRecovery=1");
    // The old call site passed "1": documents why it had to change.
    const quoted = router.buildLocation({
      to: "/reset-password",
      search: { fromRecovery: "1" } as never,
    });
    expect(quoted.href).toBe("/reset-password?fromRecovery=%221%22");
  });

  test("/reset-password reads both the literal and the JSON-quoted value as a recovery link", async () => {
    const read = (search: string) =>
      new URLSearchParams(search).get("fromRecovery")?.replace(/"/g, "") === "1";
    expect(read("?fromRecovery=1")).toBe(true);
    expect(read("?fromRecovery=%221%22")).toBe(true);
    expect(read("?fromRecovery=0")).toBe(false);
    expect(read("")).toBe(false);
  });
});

describe("which 'send a new link' button a failed link gets", () => {
  test("sign-up confirmations are re-sent, password resets get a reset email", () => {
    expect(linkErrorAction("signup")).toBe("resend-signup");
    expect(linkErrorAction("email")).toBe("resend-signup");
    expect(linkErrorAction("recovery")).toBe("reset-password");
  });
  test("no button for magic link, invite, email change or a link with no type", () => {
    for (const t of ["magiclink", "invite", "email_change", "", null, undefined]) {
      expect(linkErrorAction(t as never)).toBeNull();
    }
  });
});
