import type { PrismaClient } from "@/generated/prisma/client";
import { tradingDayOf } from "@/lib/dashboard/day-line";
import { isDemoDatabase } from "@/lib/env";
import type { OrderToSend } from "@/lib/execution/broker";
import type { Behaviour } from "@/lib/execution/pretend-broker";
import { FakeProvider } from "@/lib/ingest/fake-provider";
import { ingestDailyBars } from "@/lib/ingest/ingest";
import { scoreSuggestions } from "@/lib/agent/scoring";
import { etParts } from "@/lib/worker/schedule";

/**
 * Explicit fictional fixtures only. Never invokes the model or relaxes eligibility gates. The
 * two newer runs are labelled as research mode (failed the gate) so the label, the Agent page's
 * split and a recent 5-session score can be checked; they are still only fixtures.
 */
export async function seedAgentDemo(db: PrismaClient, now: Date) {
  const key = "demo:" + etParts(now).date;
  if (await db.agentRun.findUnique({ where: { scheduleKey: key } })) return;
  const benchmark = DEMO_BENCHMARK;
  await ingestDailyBars(db, { provider: new FakeProvider({ seed: 7 }), now, symbols: [benchmark],
    range: { from: new Date(now.getTime() - 80 * 86_400_000), to: now } });
  for (const { back, suffix, research } of [
    { back: 40, suffix: "", research: false },
    { back: 10, suffix: ":recent", research: true },
    { back: 1, suffix: ":pending", research: true },
  ]) {
    const at = new Date(now.getTime() - back * 86_400_000);
    const before = new Date(tradingDayOf(at) + "T00:00:00Z"); // after 8 PM, that day's close counts
    const bench = await db.bar.findFirst({ where: { symbol: benchmark, ts: { lt: before } }, orderBy: { ts: "desc" } });
    if (!bench) continue;
    const run = await db.agentRun.create({ data: {
      status: "demo", startedAt: at, finishedAt: at, promptVersion: "demo-fixture-v1",
      costUsd: 0, reservedCents: 0, ownerPid: 0, seed: 7, benchmark, benchmarkPrice: bench.close,
      scheduleKey: key + suffix, detail: "Fictional UI fixture; no model run and no gate override.",
      ...(research ? { candidatePolicy: "screen-only", context: { candidatePolicy: "screen-only", candidates: ["AURORA", "LANTRN", "ZENITH"].map((symbol) => ({ symbol, gateFailure: "in-sample:min-samples" })) } } : {}),
    } });
    for (const [i, source] of ["agent", "strongest_trend", "random"].entries()) {
      const symbol = ["AURORA", "LANTRN", "ZENITH"][i];
      const bar = await db.bar.findFirst({ where: { symbol, ts: { lt: before } }, orderBy: { ts: "desc" } });
      if (!bar) continue;
      // The quote the fixture "saw", a cent either side of the close, so the
      // inbox's checklist dry run has a bid and ask to check against.
      if (source === "agent") {
        const values = { last: bar.close, bid: bar.close - 0.01, ask: bar.close + 0.01, previousClose: bar.close, fetchedAt: at };
        await db.quote.upsert({ where: { symbol_ts: { symbol, ts: at } }, create: { symbol, ts: at, ...values }, update: values });
      }
      await db.suggestion.create({ data: { agentRunId: run.id, source, pairIndex: 0, symbol,
        thesis: source === "agent" ? "Demo research idea: generated trend and volume data illustrate how a thesis appears." : "Fictional comparison fixture from the same demo universe.",
        risks: ["Generated prices do not represent a real company.", "This fixture is not an agent decision or an executable order."],
        confidence: source === "agent" ? 0.55 : null, createdAt: at, sessionDate: etParts(at).date,
        priceAtSuggestion: bar.close, priceObservedAt: source === "agent" ? at : bar.ts, stop: bar.close * 0.96, target: bar.close * 1.06,
      } });
    }
  }
  const recent = await db.suggestion.findFirst({ where: { source: "agent", run: { scheduleKey: key + ":recent" } } });
  if (recent) await db.practiceAnswer.create({ data: { suggestionId: recent.id, yes: true, answeredAt: recent.createdAt } });
  await seedWaiting(db, now, key, benchmark);
  await seedMyPicks(db, now);
  await scoreSuggestions(db, now);
}

/** Stands in for SPY in the demo. */
export const DEMO_BENCHMARK = "BMARKX";

/** Made-up picks for the Picks page: scored, sold, waiting, just logged and withdrawn. */
async function seedMyPicks(db: PrismaClient, now: Date) {
  const symbols = (await db.symbol.findMany({ where: { onWatchlist: true }, select: { symbol: true }, orderBy: { symbol: "asc" } })).map((s) => s.symbol);
  const day = (back: number) => new Date(now.getTime() - back * 86_400_000);
  const picks = [
    { back: 48, reason: "news", bought: true, note: "Demo note: announced a large made-up supply deal. The risk is that it was already in the price.", soldBack: 12, saleReason: "trailing" },
    { back: 41, reason: "fell", bought: false, note: "Demo note: fell a lot on made-up news that looks temporary. The risk is a second bad report." },
    { back: 36, reason: "earnings", bought: true, note: "Demo note: a made-up report beat expectations and raised its forecast." },
    { back: 9, reason: "news", bought: false, note: "Demo note: a made-up product launch. A competitor could undercut it." },
    { back: 6, reason: "other", bought: false, note: "Demo note: logged by mistake.", withdrawn: true },
  ];
  for (const [i, p] of picks.entries()) {
    const symbol = symbols[i % symbols.length];
    const soldAt = p.soldBack === undefined ? null : day(p.soldBack), withdrawnAt = p.withdrawn ? day(p.back) : null;
    await db.myPick.create({ data: {
      symbol, reason: p.reason, note: p.note, bought: p.bought, createdAt: day(p.back), watched: symbols.filter((s) => s !== symbol),
      soldAt, saleReason: p.saleReason ?? null, withdrawnAt, openKey: soldAt || withdrawnAt ? null : symbol,
    } });
  }
}

/** Marks the pick whose order the pretend broker never fills. */
const NEVER_FILLS = ":never-fills";

/**
 * Three picks waiting for an answer: two that passed the gate, so approving and sending can be seen, and a
 * research pick. The pretend broker fills the first one's order and never the second's. Each gated one gets
 * its own made-up screen snapshot marked as passing. It is never the live screen, and the real gate isn't touched.
 */
async function seedWaiting(db: PrismaClient, now: Date, key: string, benchmark: string) {
  const at = new Date(now.getTime() - 5 * 60_000);
  const bench = await db.bar.findFirst({ where: { symbol: benchmark }, orderBy: { ts: "desc" } });
  const held = await db.position.findMany({ select: { symbol: true }, distinct: ["symbol"] });
  const taken = new Set([...held.map((h) => h.symbol), ...(await db.brokerOrder.findMany({ select: { symbol: true } })).map((o) => o.symbol)]);
  const watched = await db.symbol.findMany({ where: { onWatchlist: true }, orderBy: { symbol: "asc" } });
  for (const { suffix, gated } of [{ suffix: ":approval", gated: true }, { suffix: NEVER_FILLS, gated: true }, { suffix: ":practice", gated: false }]) {
    // The approval samples each need a stock you don't hold that fits the $100 order limit.
    let quote = null;
    for (const { symbol } of watched) {
      if (gated && taken.has(symbol)) continue;
      const q = await db.quote.findFirst({ where: { symbol, ts: { lte: now } }, orderBy: { ts: "desc" } });
      if (q && (!gated || q.last < 95)) { quote = q; break; }
    }
    if (!quote || !bench) continue;
    const { symbol, last } = quote;
    if (gated) taken.add(symbol);
    const [stop, target] = [last * 0.96, last * 1.06];
    const screen = gated ? await db.screenRun.create({ data: {
      ts: at, asOf: at, kind: "demo", ruleSetVersion: "demo", validationVersion: "demo", config: {}, cacheKey: key + suffix, watchlistKey: "demo",
      results: { create: { symbol, score: 80, indicators: {}, rules: [], passed: true, stop, target, eligible: true } },
    } }) : null;
    const candidates = [{ symbol, gateFailure: gated ? null : "in-sample:min-samples" }];
    await db.agentRun.create({ data: {
      status: "demo", startedAt: at, finishedAt: at, promptVersion: "demo-fixture-v1", costUsd: 0, reservedCents: 0, ownerPid: 0, seed: 7,
      benchmark, benchmarkPrice: bench.close, scheduleKey: key + suffix, screenRunId: screen?.id, candidatePolicy: gated ? "gated" : "screen-only",
      detail: "Fictional UI fixture; no model run and no gate override.", context: { candidatePolicy: gated ? "gated" : "screen-only", candidates },
      suggestions: { create: {
        source: "agent", pairIndex: 0, symbol, confidence: 0.55, createdAt: at, sessionDate: etParts(at).date,
        thesis: suffix === NEVER_FILLS ? "Demo idea marked as having passed the backtest gate. The pretend broker never fills its order, to show how one is cancelled."
          : gated ? "Demo idea marked as having passed the backtest gate, to show how approving and sending work." : "Demo research idea, to show how practice answers work.",
        risks: ["Generated prices do not represent a real company.", "This fixture is not an agent decision, and nothing real can be bought."],
        priceAtSuggestion: last, priceObservedAt: at, stop, target,
      } },
    } });
  }
}

/**
 * How the pretend broker treats the demo's orders: filled in two steps, except for the pick that never fills. The half
 * lasts two readings, because a sale going on at the same time makes Dawn read the account twice as often. The
 * first try at each sale doesn't fill either, so it's cancelled after a minute and sent again at the new price. A
 * stop at the broker sells everything as soon as its price is reached.
 */
export async function demoBehaviour(db: PrismaClient, env: { DATABASE_URL: string }): Promise<((order: OrderToSend) => Behaviour) | undefined> {
  if (!isDemoDatabase(env.DATABASE_URL)) return undefined;
  const picks = await db.suggestion.findMany({ where: { run: { scheduleKey: { endsWith: NEVER_FILLS } } }, select: { symbol: true } });
  const never = new Set(picks.map((p) => p.symbol));
  const first = new Map<string, string>(); // each stock's first sale, by its key
  return ({ symbol, quantity, side, type, key }) => {
    if (type === "stop") return {};
    if (side === "sell" && !first.has(symbol)) first.set(symbol, key);
    return { fills: (side === "buy" ? never.has(symbol) : first.get(symbol) === key) ? [0] : [0, Math.ceil(quantity / 2), Math.ceil(quantity / 2), quantity] };
  };
}
