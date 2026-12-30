import { nextRegularOpen } from "@/lib/checklist/limit-edits";
import { isStockTheme, STARTING_THEMES, STOCK_THEMES, type StockThemeId } from "./list";

// Correcting a stock's theme. Pure functions; store.ts reads and writes the
// change log.
//
// Moving a stock to another theme can make room for a buy the limit would
// refuse, so it follows the rule for riskier limits: the PIN, and only from the
// next regular-session open. A stock's first theme applies at once with no PIN,
// like adding a stock to the watchlist. A theme can't be taken away, or
// removing and setting it again would get around the PIN.

export interface ThemeChangeRow {
  id: number;
  symbol: string;
  oldTheme: string | null;
  newTheme: string;
  requestedAt: Date;
  effectiveAt: Date;
  cancelledAt: Date | null;
}

/** Each stock's theme. A stock that isn't in it has none. */
export type ThemeMap = ReadonlyMap<string, StockThemeId>;

const latestFirst = (a: ThemeChangeRow, b: ThemeChangeRow) => b.effectiveAt.getTime() - a.effectiveAt.getTime() || b.id - a.id;

/**
 * The themes in force at `now`: the starting list with each stock's latest
 * correction. A stored theme this version doesn't know leaves the stock with
 * none, which blocks buying it, rather than going back to the starting list.
 */
export function themesAt(rows: readonly ThemeChangeRow[], now: Date): ThemeMap {
  const out = new Map(STARTING_THEMES);
  const seen = new Set<string>();
  for (const r of [...rows].sort(latestFirst)) {
    if (r.cancelledAt || r.effectiveAt.getTime() > now.getTime() || seen.has(r.symbol)) continue;
    seen.add(r.symbol);
    if (isStockTheme(r.newTheme)) out.set(r.symbol, r.newTheme);
    else out.delete(r.symbol);
  }
  return out;
}

/** Changes waiting for the next open, by stock. */
export function pendingThemes(rows: readonly ThemeChangeRow[], now: Date): Map<string, ThemeChangeRow> {
  const out = new Map<string, ThemeChangeRow>();
  for (const r of [...rows].sort(latestFirst)) {
    if (!r.cancelledAt && r.effectiveAt.getTime() > now.getTime() && !out.has(r.symbol)) out.set(r.symbol, r);
  }
  return out;
}

export interface ThemePlan {
  changes: { symbol: string; oldTheme: StockThemeId | null; newTheme: StockThemeId; effectiveAt: Date }[];
  /** Waiting changes these replace. */
  cancel: number[];
  needsPin: boolean;
  opensAt: Date;
}

/** A theme equal to the one in force is left alone, so a waiting change to it stays; cancel that with its own button. */
export function planThemes(rows: readonly ThemeChangeRow[], submitted: ThemeMap, now: Date): ThemePlan {
  const current = themesAt(rows, now);
  const pending = pendingThemes(rows, now);
  const opensAt = nextRegularOpen(now);
  const plan: ThemePlan = { changes: [], cancel: [], needsPin: false, opensAt };
  for (const [symbol, newTheme] of submitted) {
    const oldTheme = current.get(symbol) ?? null;
    if (oldTheme === newTheme) continue;
    plan.changes.push({ symbol, oldTheme, newTheme, effectiveAt: oldTheme === null ? now : opensAt });
    if (oldTheme !== null) plan.needsPin = true;
    const replaced = pending.get(symbol);
    if (replaced) plan.cancel.push(replaced.id);
  }
  return plan;
}

// ---- How much is in each theme ----

export interface ThemeShare {
  id: StockThemeId;
  name: string;
  /** Share of the account in stocks of this theme, in basis points, rounded up. */
  bps: number;
}

export interface ThemeShares {
  themes: ThemeShare[];
  /** Held stocks with no theme. The checklist counts them toward every theme. */
  unknown: { symbols: string[]; bps: number };
}

export function themeShares(positions: readonly { symbol: string; quantity: number; marketValue: number }[], accountValue: number, themes: ThemeMap): ThemeShares {
  const held = positions.filter((p) => p.quantity > 0);
  const bps = (rows: typeof held) => (accountValue > 0 ? Math.ceil((rows.reduce((n, p) => n + Math.round(p.marketValue * 100), 0) * 10_000) / Math.round(accountValue * 100)) : 0);
  const unknown = held.filter((p) => !themes.has(p.symbol));
  return {
    themes: STOCK_THEMES.map(({ id, name }) => ({ id, name, bps: bps(held.filter((p) => themes.get(p.symbol) === id)) })),
    unknown: { symbols: [...new Set(unknown.map((p) => p.symbol))].sort(), bps: bps(unknown) },
  };
}
