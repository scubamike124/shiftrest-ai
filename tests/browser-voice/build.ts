// Bundles the real Companion page for a plain browser run (no Vite, no server build).
//   bun tests/browser-voice/build.ts [srcRoot]      -> tests/browser-voice/out/bundle.js
// srcRoot defaults to this repository; pass another checkout (e.g. a worktree of main) to
// measure the same scenarios against older code.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const here = dirname(new URL(import.meta.url).pathname);
const srcRoot = resolve(process.argv[2] ?? join(here, "..", ".."));
const outDir = resolve(process.argv[3] ?? join(here, "out"));
const stub = (name: string) => join(here, "stubs", name);
const ownModules = join(here, "node_modules") + "/";
const OVERRIDES: Record<string, string> = {
  "@/integrations/supabase/client": stub("supabase-client.ts"),
  "@tanstack/react-router": stub("router.tsx"),
  "@/lib/live/live-access.functions": stub("customer.ts"),
  "@/lib/ai/allowance.functions": stub("customer.ts"),
};
const exts = ["", ".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx"];
function localFile(base: string): string | null {
  for (const e of exts) if (existsSync(base + e) && !existsSync(base + e + "/")) return base + e;
  return null;
}
const stubbed = new Set<string>();

// The stand-in for an uninstalled package must export every name the sources import from it
// (a bundler copies named exports; a catch-all Proxy is not enough). Scan the sources once.
const importedNames = new Map<string, Set<string>>();
{
  const glob = new Bun.Glob("**/*.{ts,tsx}");
  const re = /import\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;
  for (const dir of [join(srcRoot, "src"), here]) {
    for await (const rel of glob.scan({ cwd: dir })) {
      if (rel.includes("node_modules")) continue;
      const text = await Bun.file(join(dir, rel)).text();
      for (const m of text.matchAll(re)) {
        if (m[1]) continue; // import type
        const names = importedNames.get(m[3]) ?? new Set<string>();
        importedNames.set(m[3], names);
        const braces = /\{([^}]*)\}/.exec(m[2]);
        if (braces) {
          for (const part of braces[1].split(",")) {
            const name = part.trim().split(/\s+as\s+/)[0].trim();
            if (name && !name.startsWith("type ")) names.add(name);
          }
        }
      }
    }
  }
}
const stubFor = (spec: string) => {
  stubbed.add(spec);
  return { path: spec, namespace: "rp-stub" };
};
const result = await Bun.build({
  entrypoints: [join(here, "main.tsx")],
  outdir: outDir,
  naming: "bundle.js",
  target: "browser",
  format: "esm",
  sourcemap: "linked",
  minify: false,
  define: {
    "import.meta.env.DEV": "false",
    "import.meta.env.PROD": "true",
    "import.meta.env.SSR": "false",
    "import.meta.env.MODE": '"production"',
    "import.meta.env.VITE_SUPABASE_URL": '"http://127.0.0.1:9/supabase"',
    "import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY": '"test-key"',
    "import.meta.env.VITE_SUPABASE_PROJECT_ID": '"test"',
    "import.meta.env.VITE_REALTIME_VOICE_ENABLED": "undefined",
    "import.meta.env.VITE_ENABLE_REALTIME_PILOT": "undefined",
    "import.meta.env.VITE_PAYMENTS_CLIENT_TOKEN": "undefined",
    "import.meta.env.VITE_REVENUECAT_IOS_API_KEY": "undefined",
    "import.meta.env.VITE_WEB_CHECKOUT_ENABLED": "undefined",
    "import.meta.env.VITE_COMPANION_ELEVENLABS": "undefined",
    "process.env.NODE_ENV": '"production"',
  },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".svg": "dataurl" },
  plugins: [
    {
      name: "restpilot-harness",
      setup(build) {
        build.onResolve({ filter: /.*/ }, (args) => {
          const p = args.path;
          // Installed packages resolve their own imports the normal way.
          if (args.importer.includes("/node_modules/") || p.startsWith("#")) return undefined;
          if (OVERRIDES[p]) return { path: OVERRIDES[p] };
          // Styles are not needed to drive the page: the scenarios find controls by role and label.
          if (p.endsWith(".css")) return { path: stub("universal.js") };
          if (p.startsWith("@/")) {
            const f = localFile(join(srcRoot, "src", p.slice(2)));
            if (f) return { path: f };
            return stubFor(p);
          }
          if (p === "./Avatar3D" && args.importer.endsWith("/Avatar.tsx")) return { path: stub("avatar3d.tsx") };
          if (p.startsWith(".") || p.startsWith("/")) return undefined;
          if (p.startsWith("node:") || p.startsWith("cloudflare:") || p.startsWith("virtual:")) {
            return stubFor(p);
          }
          // A package: use the copy installed for the harness, else the universal stand-in. A copy
          // found higher up (the project's own node_modules) is NOT used: the page must be bundled
          // from the same small set of packages whatever else is installed around it.
          try {
            const found = Bun.resolveSync(p, here);
            return found.startsWith(ownModules) ? { path: found } : stubFor(p);
          } catch {
            return stubFor(p);
          }
        });
        build.onLoad({ filter: /.*/, namespace: "rp-stub" }, (args) => {
          const names = [...(importedNames.get(args.path) ?? [])].filter((n) => n !== "default");
          const lines = [
            `import proxy from ${JSON.stringify(stub("universal.js"))};`,
            "export default proxy;",
            ...names.map((n) => `export const ${n} = proxy;`),
          ];
          return { contents: lines.join("\n"), loader: "js" };
        });
      },
    },
  ],
});
if (!result.success) {
  for (const m of result.logs) console.error(String(m));
  process.exit(1);
}
console.log(`built ${join(outDir, "bundle.js")} from ${srcRoot}`);
console.log(`stand-ins for ${stubbed.size} uninstalled imports: ${[...stubbed].sort().join(", ")}`);
