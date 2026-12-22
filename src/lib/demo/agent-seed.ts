import type { PrismaClient } from "@/generated/prisma/client";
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
  const benchmark = "BMARKX";
  await ingestDailyBars(db, { provider: new FakeProvider({ seed: 7 }), now, symbols: [benchmark],
    range: { from: new Date(now.getTime() - 80 * 86_400_000), to: now } });
  for (const { back, suffix, research } of [
    { back: 40, suffix: "", research: false },
    { back: 10, suffix: ":recent", research: true },
    { back: 1, suffix: ":pending", research: true },
  ]) {
    const at = new Date(now.getTime() - back * 86_400_000);
    const before = new Date(etParts(at).date + "T00:00:00Z");
    const bench = await db.bar.findFirst({ where: { symbol: benchmark, ts: { lt: before } }, orderBy: { ts: "desc" } });
    if (!bench) continue;
    const run = await db.agentRun.create({ data: {
      status: "demo", startedAt: at, finishedAt: at, promptVersion: "demo-fixture-v1",
      costUsd: 0, reservedCents: 0, ownerPid: 0, seed: 7, benchmark, benchmarkPrice: bench.close,
      scheduleKey: key + suffix, detail: "Fictional UI fixture; no model run and no gate override.",
      ...(research ? { candidatePolicy: "screen-only", context: { candidatePolicy: "screen-only", candidates: [{ symbol: "AURORA", gateFailure: "in-sample:min-samples" }] } } : {}),
    } });
    for (const [i, source] of ["agent", "top_score", "random"].entries()) {
      const symbol = ["AURORA", "LANTRN", "ZENITH"][i];
      const bar = await db.bar.findFirst({ where: { symbol, ts: { lt: before } }, orderBy: { ts: "desc" } });
      if (!bar) continue;
      // The quote the fixture "saw", a cent either side of the close, so the
      // inbox's checklist dry run has a bid and ask to check against.
      if (source === "agent") {
        await db.quote.create({ data: { symbol, ts: at, last: bar.close, bid: bar.close - 0.01, ask: bar.close + 0.01, previousClose: bar.close, fetchedAt: at } });
      }
      await db.suggestion.create({ data: { agentRunId: run.id, source, pairIndex: 0, symbol,
        thesis: source === "agent" ? "Demo research idea: generated trend and volume data illustrate how a thesis appears." : "Fictional comparison fixture from the same demo universe.",
        risks: ["Generated prices do not represent a real company.", "This fixture is not an agent decision or an executable order."],
        confidence: source === "agent" ? 0.55 : null, createdAt: at, sessionDate: etParts(at).date,
        priceAtSuggestion: bar.close, priceObservedAt: source === "agent" ? at : bar.ts, stop: bar.close * 0.96, target: bar.close * 1.06,
      } });
    }
  }
  await scoreSuggestions(db, now);
}
