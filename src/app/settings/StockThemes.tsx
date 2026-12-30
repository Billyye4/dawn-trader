import { connection } from "next/server";
import { formatEt } from "@/lib/checklist/limit-edits";
import { loadLimits } from "@/lib/checklist/limit-store";
import { db } from "@/lib/db";
import { etWhen } from "@/lib/format";
import { pinStatus } from "@/lib/security/pin";
import { pendingThemes, themeShares, themesAt } from "@/lib/stock-themes/changes";
import { isStockTheme, STOCK_THEMES, stockThemeName } from "@/lib/stock-themes/list";
import { loadThemeChanges, themedSymbols } from "@/lib/stock-themes/store";
import { StockThemesForm, type ThemeGroup } from "./StockThemesForm";

const nameOf = (id: string | null) => (id === null ? "no theme" : isStockTheme(id) ? stockThemeName(id) : id);

/** The Stock themes panel: every watched or held stock by theme, with how much of the account each theme is. */
export async function StockThemes() {
  await connection();
  const now = new Date();
  const [changes, symbols, limits, pin, snapshot] = await Promise.all([
    loadThemeChanges(db),
    themedSymbols(db),
    loadLimits(db, now),
    pinStatus(db, now),
    db.portfolioSnapshot.findFirst({ orderBy: { ts: "desc" }, include: { positions: true } }),
  ]);
  if (symbols.length === 0) return <p className="text-sm text-muted-foreground">No watched or held stocks yet. Add some on Markets.</p>;
  const themes = themesAt(changes, now);
  const pending = pendingThemes(changes, now);
  const shares = themeShares(snapshot?.positions ?? [], snapshot?.accountValue ?? 0, themes);
  const max = limits.ok ? limits.limits.maxThemeBps : null;
  const stocks = (id: string) => symbols.filter((s) => (themes.get(s) ?? "") === id).map((symbol) => {
    const p = pending.get(symbol);
    return { symbol, theme: id, pending: p ? { id: p.id, text: `${nameOf(p.newTheme)} from ${formatEt(p.effectiveAt)}` } : null };
  });
  const percent = (bps: number) => (snapshot ? `${bps / 100}% of the account` : "No account reading yet");
  const groups: ThemeGroup[] = [
    { id: "", name: "No theme yet", share: shares.unknown.bps > 0 ? `${percent(shares.unknown.bps)}, counted toward every theme` : "Dawn can't buy these until you set one", over: true, stocks: stocks("") },
    ...shares.themes.map((t) => ({ id: t.id, name: t.name, share: percent(t.bps), over: max !== null && t.bps + shares.unknown.bps > max, stocks: stocks(t.id) })),
  ].filter((g) => g.stocks.length > 0);
  const recent = [...changes].sort((a, b) => b.id - a.id).slice(0, 10);

  return (
    <div className="flex flex-col gap-6">
      <StockThemesForm
        groups={groups}
        options={STOCK_THEMES.map(({ id, name }) => ({ id, name }))}
        pinSet={pin.set}
        pinLocked={pin.set && pin.lockedUntil ? `Locked after too many wrong PINs, until ${formatEt(pin.lockedUntil)}.` : null}
      />
      <div className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Recent changes</h3>
        {recent.length === 0 ? (
          <p className="text-sm text-muted-foreground">No changes yet: every stock is where Dawn&apos;s starting list puts it.</p>
        ) : (
          <ul className="flex flex-col gap-1 text-sm">
            {recent.map((c) => (
              <li key={c.id} className="flex flex-wrap gap-x-2">
                <span className="text-muted-foreground">{etWhen(c.requestedAt, now)}</span>
                <span>{c.symbol}: {nameOf(c.oldTheme)} → {nameOf(c.newTheme)}</span>
                <span className="text-muted-foreground">({c.cancelledAt ? "cancelled" : c.effectiveAt > now ? `pending until ${formatEt(c.effectiveAt)}` : "in effect"})</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
