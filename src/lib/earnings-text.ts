import type { CheckRow, WindowResult } from "./earnings-history";

// What `npm run earnings` prints: what ran and how it went, never a result.

export const USAGE = [
  "Usage:",
  "  npm run earnings -- --backfill   fetch the watchlist's reports from the last 4 months",
  "  npm run earnings -- --check      see how far back Robinhood's earnings history goes",
].join("\n");

const cost = (usd: number | null | undefined) => (typeof usd === "number" ? ` ($${usd.toFixed(4)})` : "");

export function formatWindow({ window, result }: WindowResult): string {
  const label = `${window.from} to ${window.through}`;
  if (!result) return `${label}: skipped, Robinhood isn't connected`;
  const extra = result.error ? `, ${result.error}` : result.rejected.length ? `, ${result.rejected.length} rejected` : "";
  return `${label}: ${result.status}, ${result.written} report${result.written === 1 ? "" : "s"} saved${extra}${cost(result.costUsd)}`;
}

export function formatCheckRow(r: CheckRow): string {
  const label = `${r.label} (${r.window.from} to ${r.window.through})`;
  if (r.error) return `${label}: failed, ${r.error}${cost(r.costUsd)}`;
  return `${label}: ${r.symbols} of ${r.asked} stocks reported, ${r.reports} report${r.reports === 1 ? "" : "s"}, ` +
    `${r.withBoth} with expected and actual, ${r.withTiming} with a time of day${r.cutShort ? ", cut short" : ""}${cost(r.costUsd)}`;
}
