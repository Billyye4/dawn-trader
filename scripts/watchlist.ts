// Manage the watchlist from the terminal until the Markets screen exists.
//
//   npm run watchlist                    list symbols, with how much history each has
//   npm run watchlist -- add SPY QQQ     add symbols (a running worker fetches their history within a minute)
//   npm run watchlist -- remove QQQ      take a symbol off the list; its stored data stays

import "dotenv/config";
import { db } from "@/lib/db";
import { missingThemeText } from "@/lib/stock-themes/store";
import { addToWatchlist, heldBackText, listWatchlist, MAX_WATCHLIST, removeFromWatchlist, type WatchlistChange } from "@/lib/watchlist";

function report(verb: string, change: WatchlistChange) {
  if (change.changed.length) console.log(`${verb}: ${change.changed.join(", ")}`);
  if (change.unchanged.length) console.log(`Already ${verb === "Added" ? "on" : "off"} the list: ${change.unchanged.join(", ")}`);
  if (change.invalid.length) {
    console.log(`Not ticker symbols, skipped: ${change.invalid.join(", ")}`);
    process.exitCode = 1;
  }
}

async function main() {
  const [command = "list", ...symbols] = process.argv.slice(2);
  if (command === "add" || command === "remove") {
    if (symbols.length === 0) {
      console.log(`Usage: npm run watchlist -- ${command} SYMBOL [SYMBOL…]`);
      process.exitCode = 1;
      return;
    }
    if (command === "remove") {
      report("Removed", await removeFromWatchlist(db, symbols));
      return;
    }
    const change = await addToWatchlist(db, symbols);
    report("Added", change);
    if (change.heldBack.length) console.log(heldBackText(change.heldBack));
    if (change.full) console.log(`The watchlist holds up to ${MAX_WATCHLIST} symbols. Nothing was added.`);
    if (change.heldBack.length || change.full) process.exitCode = 1;
    if (change.changed.length) {
      console.log("A running worker fetches new symbols' history within a minute; a symbol Robinhood doesn't know shows up as rejected in its log.");
      const noTheme = await missingThemeText(db, change.changed, new Date());
      if (noTheme) console.log(noTheme);
    }
    return;
  }
  if (command !== "list") {
    console.log("Usage: npm run watchlist [-- add|remove SYMBOL…]");
    process.exitCode = 1;
    return;
  }
  const rows = await listWatchlist(db);
  if (rows.length === 0) {
    console.log("The watchlist is empty. Add symbols with: npm run watchlist -- add SPY QQQ");
    return;
  }
  for (const r of rows) {
    const last = r.lastBar ? `last bar ${r.lastBar.toISOString().slice(0, 10)}` : "no bars yet";
    console.log(`${r.symbol.padEnd(6)} ${String(r.bars).padStart(5)} bars  ${last}`);
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
