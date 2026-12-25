// Three pages around the real pieces: Home with the note, the companion with an AI feature, and the plans.
import { createRoot } from "react-dom/client";
import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { Toaster } from "sonner";
import { AppSubscriptionScreen } from "@/components/subscription/AppSubscriptionScreen";
import { FreeAccessLine, FreeAccessNote } from "@/components/subscription/FreeAccess";
import { StoreEntitlementResync } from "@/components/subscription/StoreEntitlementResync";
import { TrafficDestinationsCard } from "@/components/traffic/TrafficDestinationsCard";
import { accessEndedBody } from "@/lib/entitlements/access-copy";
import { useAIAllowance } from "@/hooks/use-ai-allowance";
import { readAIRefusal, toastAIRefusal } from "@/lib/ai/refusal-client";

const root = createRootRoute({
  component: () => (
    <>
      <StoreEntitlementResync />
      <Outlet />
      <Toaster />
    </>
  ),
});
const home = createRoute({
  getParentRoute: () => root,
  path: "/dashboard",
  component: () => (
    <main className="flex flex-col gap-4 px-5 py-12">
      <h1 className="text-2xl font-bold">Home</h1>
      <FreeAccessNote />
      <FreeAccessLine />
      <Link to="/companion">Companion</Link>
    </main>
  ),
});
function Companion() {
  const [answer, setAnswer] = useState("");
  useAIAllowance((window as unknown as { world: { user: string } }).world.user);
  async function ask() {
    const access = (window as unknown as { world: { access: { state: string; reason?: "ended" } } })
      .world.access;
    if (access.state !== "none") return setAnswer("Here is your plan for tonight.");
    const refused = new Response(
      JSON.stringify(accessEndedBody({ reason: access.reason ?? "ended" })),
      { status: 403 },
    );
    toastAIRefusal(await readAIRefusal(refused), "x");
  }
  return (
    <main className="flex flex-col gap-4 px-5 py-12">
      <h1 className="text-2xl font-bold">Companion</h1>
      <p>Saved yesterday: slept 6 h 40 m</p>
      <button type="button" onClick={() => void ask()}>
        Ask the coach
      </button>
      <p>{answer}</p>
    </main>
  );
}
const companion = createRoute({
  getParentRoute: () => root,
  path: "/companion",
  component: Companion,
});
const paywall = createRoute({
  getParentRoute: () => root,
  path: "/paywall",
  validateSearch: (s: Record<string, unknown>) =>
    typeof s.from === "string" ? { from: s.from } : {},
  component: AppSubscriptionScreen,
});
const skills = createRoute({
  getParentRoute: () => root,
  path: "/skills",
  component: () => (
    <main>
      <h1>Skills</h1>
      <TrafficDestinationsCard flagOn={false} savedOnly />
    </main>
  ),
});
const page = (path: string) =>
  createRoute({ getParentRoute: () => root, path, component: () => <h1>{path}</h1> });
const router = createRouter({
  routeTree: root.addChildren([
    home,
    skills,
    companion,
    paywall,
    page("/auth"),
    page("/legal/terms"),
    page("/legal/privacy"),
  ]),
});
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={new QueryClient()}>
    <RouterProvider router={router as never} />
  </QueryClientProvider>,
);
