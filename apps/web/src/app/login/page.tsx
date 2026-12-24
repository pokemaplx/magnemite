import { redirect } from "next/navigation";
import { Activity, Bot, Layers, ShieldCheck } from "lucide-react";
import { ThemeToggle } from "@/components/theme-toggle";
import { getSession } from "@/lib/session";
import { WEB_VERSION } from "@/lib/version";
import { LoginForm } from "./login-form";

// This page reads the session cookie, so it can never be prerendered — and
// trying to would build the auth instance at image-build time, where
// AUTH_SECRET does not exist.
export const dynamic = "force-dynamic";

const HIGHLIGHTS = [
  {
    icon: Layers,
    title: "Canary OTA rollouts",
    description: "Cache builds once and ship across hardware boxes and Redroid containers.",
  },
  {
    icon: Activity,
    title: "Live health & automations",
    description: "Per-device telemetry, Rotom visibility, and self-healing monitoring rules.",
  },
  {
    icon: Bot,
    title: "Scoped MCP control",
    description: "Inspect and operate the fleet from AI clients behind audited guardrails.",
  },
];

/**
 * Subtle concentric magnetic field arcs behind the brand panel.
 * Pure SVG with theme tokens so both light and dark modes stay crisp without
 * introducing hard-coded colours or layout shift.
 */
function FieldBackdrop() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      {/* Fine architectural dot matrix fading out toward the edges. */}
      <div
        className="absolute inset-0 opacity-60 dark:opacity-35"
        style={{
          backgroundImage:
            "radial-gradient(color-mix(in oklab, var(--foreground) 14%, transparent) 1px, transparent 1px)",
          backgroundSize: "24px 24px",
          maskImage: "radial-gradient(ellipse 80% 70% at 30% 45%, black 25%, transparent 80%)",
          WebkitMaskImage:
            "radial-gradient(ellipse 80% 70% at 30% 45%, black 25%, transparent 80%)",
        }}
      />

      {/* Warm electric-yellow ambient glow anchored to the top-left. */}
      <div className="absolute -left-24 -top-24 h-112 w-112 rounded-full bg-primary/14 blur-3xl dark:bg-primary/10" />
      <div className="absolute -bottom-32 right-0 h-96 w-96 rounded-full bg-primary/8 blur-3xl dark:bg-primary/6" />

      {/* Concentric magnetic field rings. */}
      <svg
        viewBox="0 0 640 640"
        fill="none"
        className="absolute -right-28 top-1/2 h-[540px] w-[540px] -translate-y-1/2 text-foreground/[0.05] dark:text-foreground/[0.06]"
      >
        <circle cx="320" cy="320" r="110" stroke="currentColor" strokeWidth="1" />
        <circle
          cx="320"
          cy="320"
          r="180"
          stroke="currentColor"
          strokeWidth="1"
          strokeDasharray="6 6"
        />
        <circle cx="320" cy="320" r="250" stroke="currentColor" strokeWidth="1" />
        <circle
          cx="320"
          cy="320"
          r="315"
          stroke="currentColor"
          strokeWidth="1"
          strokeDasharray="3 9"
        />
      </svg>
    </div>
  );
}

export default async function LoginPage() {
  if (await getSession()) redirect("/");

  return (
    <main className="relative grid min-h-screen grid-cols-1 bg-background lg:grid-cols-[1.15fr_1fr]">
      {/* Theme switch floating cleanly in the top-right corner. */}
      <div className="fixed right-4 top-4 z-30 sm:right-6 sm:top-6">
        <ThemeToggle className="w-24 shadow-xs" />
      </div>

      {/* Left showcase panel (desktop): brand, editorial headline, and fleet highlights. */}
      <section className="relative hidden flex-col justify-between overflow-hidden border-r border-border bg-subtle/60 p-10 lg:flex xl:p-14">
        <FieldBackdrop />

        <div className="relative flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-card shadow-xs">
            <img
              src="/magnemite-256.png"
              alt=""
              width={28}
              height={28}
              className="h-7 w-7 rounded-md"
            />
          </div>
          <div className="flex items-center gap-2.5">
            <span className="font-display text-lg font-semibold tracking-tight">Magnemite</span>
            <span className="rounded-full border border-border bg-card px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
              {WEB_VERSION === "dev" ? "dev" : `v${WEB_VERSION}`}
            </span>
          </div>
        </div>

        <div className="relative my-auto max-w-lg py-10">
          <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-border bg-card/85 px-3 py-1 text-xs font-medium text-muted-foreground backdrop-blur-xs">
            <span className="h-1.5 w-1.5 rounded-full bg-primary" />
            Android &amp; Redroid fleet manager
          </div>

          <h1 className="font-display text-4xl font-semibold leading-[1.12] tracking-tight text-foreground xl:text-[2.75rem]">
            Update, deploy and monitor your entire fleet.
          </h1>
          <p className="mt-4 text-base leading-relaxed text-muted-foreground">
            One persistent socket per device, cached builds straight from the edge, and live
            visibility across every box and host.
          </p>

          <div className="mt-10 flex flex-col gap-3">
            {HIGHLIGHTS.map(({ icon: Icon, title, description }) => (
              <div
                key={title}
                className="flex items-start gap-3.5 rounded-xl border border-border/80 bg-card/75 p-3.5 backdrop-blur-xs"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-subtle text-foreground">
                  <Icon className="h-4 w-4" />
                </div>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-foreground">{title}</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                    {description}
                  </p>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="relative flex items-center justify-between gap-4 text-xs text-muted-foreground">
          <span>Gotta magnet ’em all.</span>
          <span className="inline-flex items-center gap-1.5 font-mono">
            <ShieldCheck className="h-3.5 w-3.5 text-muted-foreground/80" />
            Authenticated dashboard
          </span>
        </div>
      </section>

      {/* Right panel (and full viewport on mobile): focused sign-in card. */}
      <section className="relative flex flex-col items-center justify-center overflow-hidden px-5 py-16 sm:px-8">
        {/* Subtle ambient glow on mobile/tablet where the left panel is hidden. */}
        <div
          aria-hidden
          className="pointer-events-none absolute left-1/2 top-1/3 h-96 w-96 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary/10 blur-3xl lg:hidden"
        />

        <div className="relative w-full max-w-[400px]">
          {/* Compact brand mark shown when the split panel is collapsed. */}
          <div className="mb-8 flex flex-col items-center text-center lg:hidden">
            <div className="mb-3.5 flex h-16 w-16 items-center justify-center rounded-2xl border border-border bg-card shadow-md shadow-black/5 dark:shadow-black/30">
              <img
                src="/magnemite-256.png"
                alt=""
                width={48}
                height={48}
                className="h-12 w-12 rounded-xl"
              />
            </div>
            <div className="flex items-center gap-2">
              <h1 className="font-display text-2xl font-semibold tracking-tight">Magnemite</h1>
              <span className="rounded-full border border-border bg-subtle px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
                {WEB_VERSION === "dev" ? "dev" : `v${WEB_VERSION}`}
              </span>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">Gotta magnet ’em all.</p>
          </div>

          <div className="mb-6 hidden lg:block">
            <h2 className="font-display text-2xl font-semibold tracking-tight text-foreground">
              Welcome back
            </h2>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Sign in with your operator account to manage the fleet.
            </p>
          </div>

          <LoginForm />

          <p className="mt-6 text-center text-xs text-muted-foreground">
            Protected console · Access is restricted to authorised operators.
          </p>
        </div>
      </section>
    </main>
  );
}
