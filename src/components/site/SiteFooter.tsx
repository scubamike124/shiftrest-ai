import { Link } from "@tanstack/react-router";
import { Moon } from "lucide-react";
import { iapAvailable } from "@/lib/entitlements/iap-bridge";
import { listedLegalDocs } from "@/lib/legal/meta";
import { useIsNativeApp } from "@/lib/native-app";

export function SiteFooter() {
  // No "Pricing", "Features" or "For sale" link inside the iPhone app.
  const inNativeApp = useIsNativeApp();
  const legalLinks = listedLegalDocs(inNativeApp, iapAvailable()).map((d) => ({
    to: d.path,
    label: d.title,
  }));

  return (
    <footer className="mt-24 border-t border-border/60 bg-background/40">
      <div className="mx-auto grid w-full max-w-7xl gap-12 px-5 py-16 lg:grid-cols-[1.4fr_1fr_1fr_1.4fr] lg:px-10">
        <div>
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-primary/30 bg-gradient-to-br from-indigo to-secondary">
              <Moon className="h-4 w-4 text-primary-foreground" />
            </span>
            <span className="text-base font-semibold tracking-tight">
              RestPilot <span className="text-indigo-glow">AI</span>
            </span>
          </div>
          <p className="mt-4 max-w-sm text-sm leading-relaxed text-muted-foreground">
            The AI rest platform for shift workers. Plan sleep, light, and
            recovery around a schedule that never stops moving.
          </p>
        </div>

        <FooterCol
          title="Product"
          links={[
            ...(inNativeApp ? [] : [{ to: "/features", label: "Features" }]),
            ...(inNativeApp ? [] : [{ to: "/pricing", label: "Pricing" }]),
            { to: "/science", label: "The Science" },
            { to: "/dashboard", label: "Dashboard" },
            { to: "/safety", label: "Safety Center" },
          ]}
        />
        <FooterCol
          title="Account"
          links={[
            { to: "/auth", label: "Sign in" },
            { to: "/auth", search: { mode: "signup" }, label: "Get started" },
            { to: "/profile", label: "Profile" },
          ]}
        />
        <FooterCol title="Legal" links={legalLinks} />

      </div>
      <div className="border-t border-border/60">
        <div className="mx-auto flex w-full max-w-7xl flex-col items-start justify-between gap-3 px-5 py-6 text-xs text-muted-foreground lg:flex-row lg:items-center lg:px-10">
          <p>© {new Date().getFullYear()} RestPilot AI. All rights reserved.</p>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 opacity-70">
            {!inNativeApp && (
              <>
                <Link to="/for-sale" className="underline hover:text-foreground">
                  For sale
                </Link>
                <span className="hidden sm:inline">·</span>
              </>
            )}
            <span className="hidden sm:inline">
              Designed for humans who work nights. See our{" "}
              <Link to="/legal" className="underline hover:text-foreground">
                legal documents
              </Link>
              .
            </span>
          </p>
        </div>
      </div>
    </footer>
  );
}

function FooterCol({
  title,
  links,
}: {
  title: string;
  links: { to: string; label: string; search?: { mode: "signup" } }[];
}) {
  return (
    <div>
      <p className="text-[11px] font-semibold uppercase tracking-[0.2em] text-indigo-glow">
        {title}
      </p>
      <ul className="mt-4 space-y-2.5">
        {links.map((l) => (
          <li key={l.to + l.label}>
            <Link
              to={l.to}
              search={l.search as never}
              className="text-sm text-muted-foreground transition hover:text-foreground"
            >
              {l.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
