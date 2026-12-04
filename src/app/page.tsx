import { DawnLogo } from "@/components/DawnLogo";
import { ThemeSwitcher } from "@/components/ThemeSwitcher";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { THEMES } from "@/lib/themes";

// Phase 0 home page: brand and theme preview. Real data arrives in phases 1 and 2.

const SAMPLE_ROWS = [
  { symbol: "NVDA", change: 2.4 },
  { symbol: "TSLA", change: -1.1 },
  { symbol: "MSFT", change: 0.6 },
];

function formatChange(change: number) {
  const sign = change > 0 ? "+" : change < 0 ? "−" : "";
  return `${sign}${Math.abs(change).toFixed(1)}%`;
}

function SampleCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Watchlist</CardTitle>
        <CardDescription>Sample data</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="space-y-2">
          {SAMPLE_ROWS.map((row) => (
            <li key={row.symbol} className="flex justify-between text-sm">
              <span className="font-medium">{row.symbol}</span>
              <span className={row.change >= 0 ? "text-gain" : "text-loss"}>
                {formatChange(row.change)}
              </span>
            </li>
          ))}
        </ul>
      </CardContent>
      <CardFooter className="gap-2">
        <Button className="flex-1" disabled>
          Approve
        </Button>
        <Button variant="outline" className="flex-1" disabled>
          Reject
        </Button>
      </CardFooter>
    </Card>
  );
}

export default function Home() {
  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-10 px-4 py-10">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <DawnLogo size={40} />
        <ThemeSwitcher />
      </header>

      <section className="grid gap-6 md:grid-cols-[1fr_280px]">
        <div className="space-y-3">
          <h1 className="text-2xl font-medium">Proposals at dawn, decisions in code.</h1>
          <p className="text-muted-foreground">
            Phase 0 scaffold. The watchlist, charts, and portfolio arrive in phases 1 and 2.
            The card shows how the active theme handles gains, losses, and actions. Approvals
            are disabled until phase 5.
          </p>
        </div>
        <SampleCard />
      </section>

      <section aria-labelledby="themes-heading" className="space-y-4">
        <h2 id="themes-heading" className="text-lg font-medium">
          Themes
        </h2>
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {THEMES.map((t) => (
            <li
              key={t.id}
              data-theme={t.id}
              className="flex flex-col gap-3 rounded-xl border bg-background p-4 text-foreground"
            >
              <DawnLogo size={32} />
              <span className="text-sm text-muted-foreground">{t.name}</span>
              <div className="flex gap-1.5" aria-hidden="true">
                {["sun", "glow", "ink", "surface"].map((token) => (
                  <span
                    key={token}
                    className="h-5 w-5 rounded-full border"
                    style={{ background: `var(--dawn-${token})` }}
                  />
                ))}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
