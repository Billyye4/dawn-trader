"use server";

import { refresh } from "next/cache";
import { z } from "zod";
import { db } from "@/lib/db";
import { assertSession, SessionError } from "@/lib/security/action-guard";
import { missingThemeText } from "@/lib/stock-themes/store";
import { addToWatchlist, heldBackText, MAX_WATCHLIST, normalizeSymbols, removeFromWatchlist } from "@/lib/watchlist";

// Watchlist changes from the Markets screen. Like every Server Action, each
// one checks the session and validates its own input before touching the
// database (src/lib/security/action-guard.ts).

export type WatchlistState = { ok: boolean; message: string } | null;

const addInput = z.object({ symbols: z.string().trim().min(1, "Enter a symbol.").max(200, "That's too long.") });
const removeInput = z.object({ symbol: z.string().trim().min(1).max(12) });

function sessionFailure(err: unknown): WatchlistState {
  if (err instanceof SessionError) return { ok: false, message: err.message };
  throw err;
}

export async function addSymbols(_prev: WatchlistState, formData: FormData): Promise<WatchlistState> {
  try {
    await assertSession();
  } catch (err) {
    return sessionFailure(err);
  }
  const parsed = addInput.safeParse({ symbols: formData.get("symbols") });
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0].message };

  const { valid, invalid } = normalizeSymbols([parsed.data.symbols]);
  if (valid.length === 0) {
    return { ok: false, message: `Not a symbol: ${invalid.join(", ")}. Use letters, digits, and dots, like BRK.B.` };
  }
  const result = await addToWatchlist(db, valid);
  if (result.full) return { ok: false, message: `The watchlist holds up to ${MAX_WATCHLIST} symbols. Nothing was added.` };
  refresh();
  const parts: string[] = [];
  if (result.changed.length) parts.push(`Added ${result.changed.join(", ")}. Prices arrive on the worker's next run.`);
  const noTheme = await missingThemeText(db, result.changed, new Date());
  if (noTheme) parts.push(noTheme);
  if (result.unchanged.length) parts.push(`Already watching ${result.unchanged.join(", ")}.`);
  if (result.heldBack.length) parts.push(heldBackText(result.heldBack));
  if (invalid.length) parts.push(`Skipped ${invalid.join(", ")}: not a symbol.`);
  return { ok: result.changed.length > 0, message: parts.join(" ") };
}

export async function removeSymbol(_prev: WatchlistState, formData: FormData): Promise<WatchlistState> {
  try {
    await assertSession();
  } catch (err) {
    return sessionFailure(err);
  }
  const parsed = removeInput.safeParse({ symbol: formData.get("symbol") });
  if (!parsed.success) return { ok: false, message: "Not a symbol." };
  const result = await removeFromWatchlist(db, [parsed.data.symbol]);
  if (result.invalid.length) return { ok: false, message: "Not a symbol." };
  refresh();
  return {
    ok: result.changed.length > 0,
    message: result.changed.length
      ? `Removed ${result.changed[0]}. Its stored prices are kept.`
      : `${parsed.data.symbol} wasn't on the watchlist.`,
  };
}
