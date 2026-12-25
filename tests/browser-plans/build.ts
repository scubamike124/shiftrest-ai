// Bundles main.tsx with the app's real components; only the sign-in and the server functions are stand-ins.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const here = dirname(new URL(import.meta.url).pathname);
const root = resolve(here, "..", "..");
const fake = join(here, "fakes.ts");
const FAKES = new Set([
  "@/integrations/supabase/client",
  "@/lib/entitlements/entitlement.functions",
  "@/lib/entitlements/app-access.functions",
  "@/lib/ai/allowance.functions",
  "@/lib/traffic/traffic.functions",
]);
const result = await Bun.build({
  entrypoints: [join(here, "main.tsx")],
  outdir: join(here, "out"),
  naming: "bundle.js",
  target: "browser",
  define: { "import.meta.env": "({})", "process.env.NODE_ENV": '"production"' },
  plugins: [
    {
      name: "fakes",
      setup(build) {
        build.onResolve({ filter: /^@\// }, ({ path }) => {
          if (FAKES.has(path)) return { path: fake };
          const base = join(root, "src", path.slice(2));
          for (const end of [".ts", ".tsx", "/index.ts"])
            if (existsSync(base + end)) return { path: base + end };
          return undefined;
        });
      },
    },
  ],
});
if (!result.success) {
  for (const m of result.logs) console.error(String(m));
  process.exit(1);
}
