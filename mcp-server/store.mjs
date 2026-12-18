import { DatabaseSync } from "node:sqlite";
import path from "node:path";
export const HISTORY_DEFAULT = 60;
export const HISTORY_MAX = 250;
const cents = n => Math.round(n * 100) / 100;
// Daily bars are stored at 00:00 UTC of their ET trading date, so the UTC calendar date is the ET date.
const barDate = ts => new Date(typeof ts === "string" ? ts : Number(ts)).toISOString().slice(0, 10);
export function compactBars(symbol, rows) {
  return {
    symbol, dates: rows.map(r => barDate(r.ts)),
    open: rows.map(r => cents(r.open)), high: rows.map(r => cents(r.high)),
    low: rows.map(r => cents(r.low)), close: rows.map(r => cents(r.close)),
    volume: rows.map(r => Math.round(r.volume)),
  };
}
export function openResearchStore(url, context) {
  if (!url?.startsWith("file:")) throw new Error("SQLite file URL required.");
  const db = new DatabaseSync(path.resolve(url.slice(5)), { readOnly: true });
  const symbols = new Set(context.candidates.map(c => c.symbol));
  return {
    close: () => db.close(),
    candidates: () => context,
    // Columnar and rounded: the agent reads this on many turns, so each bar costs a few numbers
    // rather than six repeated keys, a full timestamp and float noise.
    history(symbol, limit = HISTORY_DEFAULT) {
      if (!symbols.has(symbol) || !Number.isInteger(limit) || limit < 1 || limit > HISTORY_MAX) throw new Error("Outside research scope.");
      const rows = db.prepare('SELECT ts, open, high, low, close, volume FROM Bar WHERE symbol = ? AND interval = ? AND ts < ? ORDER BY ts DESC LIMIT ?')
        .all(symbol, "day", context.sessionDate, limit).reverse();
      return compactBars(symbol, rows);
    },
    performance(symbol) {
      if (!symbols.has(symbol)) throw new Error("Outside research scope.");
      return db.prepare('SELECT s.source, sc.horizonDays, sc.returnPct, sc.benchmarkReturnPct, sc.excessReturnPct FROM Suggestion s JOIN SuggestionScore sc ON sc.suggestionId=s.id WHERE s.symbol=? ORDER BY s.id DESC LIMIT 60').all(symbol);
    },
    portfolio() {
      return db.prepare('SELECT symbol, quantity, avgCost, marketValue FROM Position WHERE snapshotId=(SELECT id FROM PortfolioSnapshot ORDER BY ts DESC LIMIT 1)').all();
    },
    // Exposed for tests only: readonly SQLite also refuses a write attempted below this API.
    assertReadOnly() { db.exec("CREATE TABLE forbidden_write (id INTEGER)"); },
  };
}
