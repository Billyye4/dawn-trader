import { DatabaseSync } from "node:sqlite";
import path from "node:path";
export function openResearchStore(url, context) {
  if (!url?.startsWith("file:")) throw new Error("SQLite file URL required.");
  const db = new DatabaseSync(path.resolve(url.slice(5)), { readOnly: true });
  const symbols = new Set(context.candidates.map(c => c.symbol));
  return {
    close: () => db.close(),
    candidates: () => context,
    history(symbol, limit = 100) {
      if (!symbols.has(symbol) || !Number.isInteger(limit) || limit < 1 || limit > 250) throw new Error("Outside research scope.");
      return db.prepare('SELECT ts, open, high, low, close, volume FROM Bar WHERE symbol = ? AND interval = ? AND ts < ? ORDER BY ts DESC LIMIT ?')
        .all(symbol, "day", context.sessionDate, limit).reverse();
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
