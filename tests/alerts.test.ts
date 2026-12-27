// Windows alerts: which events alert, that each does so once, and that the
// text never carries data. Nothing here shows a real notification.

import { readFileSync } from "node:fs";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BLOCKED_DETAIL, STOPPED_DETAIL, STOPPED_MID_RUN_DETAIL } from "@/lib/agent/run";
import { dueAlerts, MAX_AGE_MS, STUCK_RUN_MS } from "@/lib/alerts/collect";
import { deliverAlerts, RETRY_MS, type SendAlert } from "@/lib/alerts/deliver";
import { ALERT_KINDS, ALERT_LABEL, ALERT_TEXT, OPTIONAL_KINDS, type OptionalKind } from "@/lib/alerts/kinds";
import { loadPreferences, savePreferences } from "@/lib/alerts/preferences";
import { DEMO_ERROR, NOT_SHOWN, OFF_IN_WINDOWS, senderFor, showToast } from "@/lib/alerts/toast";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, reset, type PickOptions } from "./helpers/picks";

const { db, close } = testDb();
afterAll(close);

const NOW = new Date("2026-12-22T15:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;
const CEILINGS = { maxOrderCents: 10_000, maxDailyOrderCents: 30_000 };
const shown: SendAlert = async () => ({ shown: true });
const allOn = Object.fromEntries(OPTIONAL_KINDS.map((k) => [k, true])) as Record<OptionalKind, boolean>;

let n = 0;
const order = (firstSeenAt = ago(MIN), over: object = {}) =>
  db.brokerOrder.create({ data: { brokerId: `made-up-${++n}`, symbol: "FICT", side: "buy", quantity: 1, state: "filled", createdAt: NOW, firstSeenAt, lastSeenAt: NOW, ...over } });
const run = (over: { status: string; detail?: string | null; scheduled?: boolean; finishedAt?: Date | null; startedAt?: Date; picks?: string[] }) => {
  const { scheduled = true, picks = [], finishedAt = ago(MIN), startedAt = ago(5 * MIN), ...rest } = over;
  return db.agentRun.create({ data: {
    startedAt, finishedAt, promptVersion: "test", ownerPid: 0, seed: 1, scheduleKey: scheduled ? `slot-${++n}` : null, ...rest,
    suggestions: { create: picks.map((source) => ({ source, pairIndex: 0, symbol: "FICT", thesis: "Made up", risks: [], createdAt: NOW, sessionDate: "2026-12-22", priceAtSuggestion: 1, priceObservedAt: NOW, stop: 1, target: 1 })) },
  } });
};
const refresh = (kind: string, status: string, startedAt = ago(MIN)) => db.ingestRun.create({ data: { kind, provider: "robinhood", status, startedAt } });
const backup = (kind: string, status: string, startedAt = ago(MIN)) => db.maintenanceRun.create({ data: { kind, status, startedAt } });
const kinds = async (now = NOW) => (await dueAlerts(db, now, CEILINGS)).map((e) => e.kind);

beforeEach(async () => {
  await reset(db);
  await db.alert.deleteMany(); await db.alertPreference.deleteMany(); await db.agentRun.deleteMany();
  await db.brokerOrder.deleteMany(); await db.ingestRun.deleteMany(); await db.maintenanceRun.deleteMany();
});

describe("which events alert", () => {
  it("none, on a quiet day", async () => {
    await run({ status: "ok", detail: "Agent abstained." });
    await run({ status: "skipped", detail: "No candidate passed." });
    await refresh("quotes", "ok"); await backup("backup", "ok"); await backup("backup", "skipped");
    expect(await kinds()).toEqual([]);
  });

  it("an order Dawn didn't place, once per refresh that found some", async () => {
    await order(ago(2 * MIN)); await order(ago(2 * MIN)); await order(ago(MIN));
    await order(ago(MIN), { acknowledgedAt: NOW }); await order(ago(3 * MIN), { placedByDawn: true });
    expect(await kinds()).toEqual(["unknown-order", "unknown-order"]);
  });

  it("scheduled runs that made picks, not manual ones and not baselines alone", async () => {
    const r = await run({ status: "ok", picks: ["agent", "random"] });
    await run({ status: "ok", picks: ["agent"], scheduled: false });
    await run({ status: "ok", picks: ["random"] });
    expect(await dueAlerts(db, NOW, CEILINGS)).toEqual([{ key: `suggestions:${r.id}`, kind: "suggestions" }]);
  });

  it("scheduled runs that failed or were blocked, but not ones the kill switch stopped or ordinary skips", async () => {
    const failed = await run({ status: "failed", detail: "The CLI stopped." });
    const noDetail = await run({ status: "failed", detail: null });
    const blocked = await run({ status: "skipped", detail: BLOCKED_DETAIL });
    await run({ status: "skipped", detail: STOPPED_DETAIL });
    await run({ status: "failed", detail: STOPPED_MID_RUN_DETAIL });
    await run({ status: "failed", detail: "Watched it fail.", scheduled: false });
    expect((await dueAlerts(db, NOW, CEILINGS)).map((e) => e.key)).toEqual([failed, noDetail, blocked].map((r) => `agent:${r.id}`));
  });

  it("any run cut off partway, since it blocks every later one", async () => {
    await run({ status: "running", finishedAt: null, scheduled: false, startedAt: ago(STUCK_RUN_MS - 1) });
    expect(await kinds()).toEqual([]);
    await run({ status: "running", finishedAt: null, scheduled: false, startedAt: ago(STUCK_RUN_MS) });
    expect(await kinds()).toEqual(["agent"]);
  });

  it("three refreshes failing in a row, once for the whole outage, and again for the next one", async () => {
    await refresh("quotes", "ok", ago(60 * MIN));
    await refresh("quotes", "failed"); await refresh("quotes", "failed");
    expect(await kinds()).toEqual([]);
    await refresh("quotes", "failed");
    for (let i = 0; i < 3; i++) await refresh("portfolio", "failed");
    const [first, ...rest] = await dueAlerts(db, NOW, CEILINGS);
    expect([first.kind, rest]).toEqual(["refresh", []]);
    await refresh("quotes", "failed");
    expect((await dueAlerts(db, NOW, CEILINGS))[0].key).toBe(first.key); // still the same outage
    await refresh("quotes", "partial"); await refresh("portfolio", "ok");
    expect(await kinds()).toEqual([]);
    for (let i = 0; i < 3; i++) await refresh("quotes", "failed");
    expect((await dueAlerts(db, NOW, CEILINGS))[0].key).not.toBe(first.key);
  });

  it("a portfolio that keeps failing while quotes work, and other fetches never", async () => {
    for (let i = 0; i < 3; i++) { await refresh("portfolio", "failed"); await refresh("quotes", "ok"); await refresh("research-bars", "failed"); }
    expect((await dueAlerts(db, NOW, CEILINGS)).map((e) => e.key)).toEqual(["refresh:portfolio:0"]);
  });

  it("a failed backup or restore check, once a day each however often it's retried", async () => {
    await backup("backup", "failed", ago(30 * MIN)); await backup("backup", "failed"); await backup("verify", "failed");
    expect((await dueAlerts(db, NOW, CEILINGS)).map((e) => e.key)).toEqual(["backup:backup:2026-12-22", "backup:verify:2026-12-22"]);
  });

  it("nothing over 12 hours old", async () => {
    const old = ago(MAX_AGE_MS + 1);
    await order(old); await run({ status: "failed", finishedAt: old }); await run({ status: "ok", picks: ["agent"], finishedAt: old });
    await run({ status: "running", finishedAt: null, startedAt: old });
    for (let i = 0; i < 3; i++) await refresh("quotes", "failed", old);
    await backup("backup", "failed", old);
    expect(await kinds()).toEqual([]);
    await order(ago(MAX_AGE_MS));
    expect(await kinds()).toEqual(["unknown-order"]);
  });
});

/** A gated pick that passes every check, from a scheduled run just now. */
const waiting = async (over: PickOptions = {}) => {
  if (!(await db.symbol.count())) { await addStock(db, "TEST", ago(MIN)); await addAccount(db, { ts: ago(MIN) }); await db.earningsCoverage.updateMany({ data: { fromDate: "2026-12-20", throughDate: "2027-01-15", fetchedAt: ago(MIN) } }); }
  return addPick(db, { createdAt: ago(MIN), scheduled: true, ...over });
};

describe("an order waiting for your approval", () => {
  it("alerts once, in place of the new-suggestions alert, even after you answer", async () => {
    const p = await waiting();
    expect(await dueAlerts(db, NOW, CEILINGS)).toEqual([{ key: `approval:${p.agentRunId}`, kind: "approval" }]);
    await deliverAlerts(db, NOW, shown, CEILINGS);
    await db.approval.create({ data: { suggestionId: p.id, decision: "rejected", decidedAt: NOW, expiresAt: NOW, symbol: "TEST" } });
    expect(await kinds()).toEqual([]);
    expect(await deliverAlerts(db, NOW, shown, CEILINGS)).toEqual([]);
  });

  it("isn't used for research picks, blocked ones, or without the .env ceilings", async () => {
    await waiting({ policy: "screen-only" });
    await waiting({ eligible: false });
    expect(new Set(await kinds())).toEqual(new Set(["suggestions"]));
    await waiting();
    expect((await dueAlerts(db, NOW, null)).map((e) => e.kind)).not.toContain("approval");
  });
});

/** One of Dawn's own orders, finished a minute ago unless told otherwise. */
const own = async (over: object = {}) => {
  const suggestion = (await run({ status: "ok", scheduled: false, picks: ["agent"] })).id;
  const { id } = await db.suggestion.findFirstOrThrow({ where: { agentRunId: suggestion } });
  return db.order.create({ data: { suggestionId: id, key: `k-${++n}`, symbol: "FICT", side: "buy", quantity: 1, limitCents: 100, stopCents: 90, targetCents: 120, switchId: 0, status: "filled", filledQty: 1, startedAt: ago(5 * MIN), cancelAfter: NOW, finishedAt: ago(MIN), ...over } });
};

/** Dawn's sale of one of those, filled a minute ago unless told otherwise. */
const sale = (entryId: number, over: object = {}) => db.order.create({ data: {
  entryId, attempt: 1, reason: "stop", key: `s-${++n}`, symbol: "FICT", side: "sell", quantity: 1, limitCents: 90, stopCents: 90, targetCents: 120, switchId: 0, status: "filled", filledQty: 1, startedAt: ago(2 * MIN), cancelAfter: NOW, finishedAt: ago(MIN), ...over,
} });
/** Every buy's price was compared with its levels a moment ago, and `dueSince` says since when it should be sold. */
const watched = async (dueSince: Date | null = null, checkedAt: Date | null = ago(MIN)) => {
  for (const o of await db.order.findMany({ where: { side: "buy" } })) await db.exitCheck.upsert({ where: { entryId: o.id }, create: { entryId: o.id, checkedAt, dueSince, updatedAt: NOW }, update: { checkedAt, dueSince } });
};

describe("a stock Dawn bought", () => {
  it("alerts once when a sale fills, even in part, and not as an order you approved", async () => {
    const whole = await sale((await own({ finishedAt: ago(13 * 60 * MIN) })).id);
    const part = await sale((await own({ finishedAt: ago(13 * 60 * MIN), quantity: 2, filledQty: 2 })).id, { status: "cancelled", quantity: 2 });
    await sale((await own({ finishedAt: ago(13 * 60 * MIN) })).id, { status: "cancelled", filledQty: 0 });
    await watched();
    expect(await dueAlerts(db, NOW, CEILINGS)).toEqual([whole, part].map((o) => ({ key: `exit:${o.id}`, kind: "exit" })));
  });

  it("alerts when a sale is 5 minutes late, once per time it falls due, and not after it's sold", async () => {
    const { id } = await own({ finishedAt: ago(13 * 60 * MIN) });
    await watched(ago(5 * MIN - 1)); expect(await kinds()).toEqual([]);
    await watched(ago(5 * MIN));
    expect(await dueAlerts(db, NOW, CEILINGS)).toEqual([{ key: `exit-late:${id}:${ago(5 * MIN).toISOString()}`, kind: "exit-problem" }]);
    expect(await deliverAlerts(db, NOW, shown, CEILINGS)).toHaveLength(1);
    expect(await deliverAlerts(db, new Date(NOW.getTime() + 60 * MIN), shown, CEILINGS).then((a) => a.filter((x) => JSON.stringify(x).includes("late")))).toEqual([]);
    await sale(id, { finishedAt: ago(13 * 60 * MIN) });
    expect(await kinds()).toEqual([]);
  });

  it("alerts when prices haven't been checked for 5 minutes, counted from the open, and only while the market is open", async () => {
    await own({ finishedAt: ago(20 * 60 * MIN) }); // bought the day before
    await watched(null, ago(17 * 60 * MIN));
    const at = async (time: string) => (await dueAlerts(db, new Date(`2026-12-22T${time}Z`), CEILINGS)).map((e) => e.key);
    expect(await at("14:29:00")).toEqual([]); // before the open
    expect(await at("14:34:59")).toEqual([]);
    expect(await at("14:35:00")).toEqual(["exit-unchecked:2026-12-22"]);
    expect(await at("21:00:00")).toEqual([]); // after the close
    await watched(null, new Date("2026-12-22T14:36:00Z"));
    expect(await at("14:40:59")).toEqual([]);
    expect(await at("14:41:00")).toEqual(["exit-unchecked:2026-12-22"]);
  });

  it("one just bought has 5 minutes to get its first check", async () => {
    await own({ finishedAt: ago(5 * MIN - 1) }); await savePreferences(db, { ...allOn, "order-update": false }, ago(60 * MIN));
    expect(await kinds()).toEqual([]);
    expect(await kinds(new Date(NOW.getTime() + 1))).toEqual(["exit-problem"]);
  });

  it("not while you've halted everything, but still with only the kill switch on", async () => {
    await own({ finishedAt: ago(13 * 60 * MIN) }); await watched(ago(6 * MIN));
    await db.killSwitchChange.create({ data: { at: NOW, on: true, source: "you", haltsExits: true } });
    expect(await kinds()).toEqual([]);
    await db.killSwitchChange.create({ data: { at: NOW, on: true, source: "you" } });
    expect(await kinds()).toEqual(["exit-problem"]);
    await db.killSwitchChange.deleteMany();
  });
});

describe("Dawn's own orders", () => {
  it("alert once each when finished or never sent, but not while open, when old, or when you settled it yourself", async () => {
    const done = [await own(), await own({ status: "cancelled" }), await own({ status: "rejected" }), await own({ status: "not-sent", looks: 0 })];
    await own({ status: "open", finishedAt: null }); await own({ status: "not-sent", looks: 3 }); await own({ finishedAt: ago(13 * 60 * MIN) });
    await watched();
    expect(await dueAlerts(db, NOW, CEILINGS)).toEqual(done.map((o) => ({ key: `order-update:${o.id}`, kind: "order-update" })));
  });
  it("a problem alerts even with order updates off, once per problem, and so does a preview that didn't match", async () => {
    await savePreferences(db, { ...allOn, "order-update": false }, ago(60 * MIN));
    const o = await own({ status: "open", finishedAt: null, problem: "Made up", problemAt: ago(MIN) });
    const { id } = await db.riskEvent.create({ data: { ts: ago(MIN), suggestionId: o.suggestionId, rule: "preview", detail: "Made up" } });
    await db.riskEvent.create({ data: { ts: ago(MIN), suggestionId: o.suggestionId, rule: "quote", detail: "Made up" } });
    await watched();
    expect((await dueAlerts(db, NOW, CEILINGS)).map((e) => e.key)).toEqual([`order-problem:${o.id}:${ago(MIN).toISOString()}`, `order-problem:preview:${id}`]);
    expect(await deliverAlerts(db, NOW, shown, CEILINGS)).toHaveLength(2);
    expect(await deliverAlerts(db, NOW, shown, CEILINGS)).toEqual([]);
  });
});

describe("turning alerts off", () => {
  const everything = async () => {
    await waiting();
    const { id } = await own({ problem: "Made up", problemAt: ago(MIN) });
    await sale(id, { filledQty: 0, status: "open", finishedAt: null }); await sale((await own({ finishedAt: ago(13 * 60 * MIN) })).id);
    await watched(ago(6 * MIN));
    await order(); await run({ status: "ok", picks: ["agent"] }); await run({ status: "failed" }); await backup("backup", "failed");
    for (let i = 0; i < 3; i++) await refresh("quotes", "failed");
    await db.symbol.create({ data: { symbol: "ONLIST" } }); await split("ONLIST");
  };
  const split = async (symbol: string, foundAt = ago(MIN)) => db.stockSplit.create({ data: { symbol, num: 2, den: 1, foundAt, proof: "prices" } });

  it("a stock split alerts once, for a stock on the watchlist or one Dawn holds, and not for a research download", async () => {
    await db.symbol.createMany({ data: [{ symbol: "ONLIST" }, { symbol: "OFFLIST", onWatchlist: false }, { symbol: "HELD", onWatchlist: false }] });
    const found = [await split("ONLIST"), await split("OFFLIST"), await split("ONLIST", ago(13 * 60 * MIN))];
    expect(await dueAlerts(db, NOW, CEILINGS)).toEqual([{ key: `split:${found[0].id}`, kind: "split" }]);
    await own({ symbol: "HELD", finishedAt: ago(13 * 60 * MIN) });
    const held = await split("HELD");
    expect((await dueAlerts(db, NOW, CEILINGS)).filter((e) => e.kind === "split").map((e) => e.key)).toEqual([`split:${found[0].id}`, `split:${held.id}`]);
  });

  it("silences only the ones turned off; an unknown order or an order problem always alerts", async () => {
    await everything();
    expect((await kinds()).sort()).toEqual([...ALERT_KINDS].sort());
    for (const off of OPTIONAL_KINDS) {
      await savePreferences(db, { ...allOn, [off]: false }, ago(60 * MIN));
      expect(await kinds()).not.toContain(off);
      // The run you'd have been asked to approve then counts as an ordinary new suggestion.
      expect(new Set(await kinds()).size).toBe(ALERT_KINDS.length - 1);
    }
    await savePreferences(db, { approval: false, "order-update": false, exit: false, split: false, suggestions: false, agent: false, refresh: false, backup: false }, NOW);
    expect(await kinds()).toEqual(["unknown-order", "order-problem", "exit-problem"]);
  });

  it("turned back on, it doesn't bring up what happened meanwhile", async () => {
    await savePreferences(db, { ...allOn, agent: false }, ago(60 * MIN));
    await run({ status: "failed", finishedAt: ago(30 * MIN) });
    await savePreferences(db, allOn, ago(10 * MIN));
    expect(await kinds()).toEqual([]);
    await run({ status: "failed", finishedAt: ago(MIN) });
    expect(await kinds()).toEqual(["agent"]);
  });

  it("counts what changed", async () => {
    expect(await savePreferences(db, allOn, NOW)).toBe(0);
    expect(await savePreferences(db, { ...allOn, backup: false, refresh: false }, NOW)).toBe(2);
    expect((await loadPreferences(db)).backup).toEqual({ on: false, changedAt: NOW });
  });
});

describe("sending", () => {
  it("shows each event once, even after a restart or from two workers at once", async () => {
    await order(); await run({ status: "failed" });
    const send = vi.fn(shown);
    const both = await Promise.all([deliverAlerts(db, NOW, send, CEILINGS), deliverAlerts(db, NOW, send, CEILINGS)]);
    expect(both.flat().map((d) => d.kind).sort()).toEqual(["agent", "unknown-order"]);
    expect(await deliverAlerts(db, new Date(NOW.getTime() + RETRY_MS), send, CEILINGS)).toEqual([]);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await db.alert.findMany()).every((a) => a.shownAt !== null && a.error === null)).toBe(true);
  });

  it("tries a failed one 3 times, 5 minutes apart, then stops", async () => {
    await order(ago(0));
    const send = vi.fn<SendAlert>(async () => ({ shown: false, error: NOT_SHOWN }));
    const at = (ms: number) => deliverAlerts(db, new Date(NOW.getTime() + ms), send, CEILINGS);
    expect(await at(0)).toEqual([{ kind: "unknown-order", shown: false, error: NOT_SHOWN }]);
    expect(await at(RETRY_MS - 1)).toEqual([]);
    await at(RETRY_MS); await at(2 * RETRY_MS); await at(3 * RETRY_MS); await at(9 * RETRY_MS);
    expect(send).toHaveBeenCalledTimes(3);
    expect(await db.alert.findFirst()).toMatchObject({ tries: 3, shownAt: null, error: NOT_SHOWN });
  });

  it("clears the error once a retry works", async () => {
    await order(ago(0));
    await deliverAlerts(db, NOW, async () => ({ shown: false, error: NOT_SHOWN }), CEILINGS);
    const later = new Date(NOW.getTime() + RETRY_MS);
    await deliverAlerts(db, later, shown, CEILINGS);
    expect(await db.alert.findFirst()).toMatchObject({ shownAt: later, error: null, tries: 2 });
  });

  it("carries on with the rest when one throws, and keeps the error message out of the record", async () => {
    await order(); await run({ status: "failed" });
    let first = true;
    const out = await deliverAlerts(db, NOW, async () => { if (first) { first = false; throw new Error("secret path"); } return { shown: true }; }, CEILINGS);
    expect(out).toEqual([{ kind: "unknown-order", shown: false, error: "The alert couldn't be sent." }, { kind: "agent", shown: true }]);
    expect(JSON.stringify(await db.alert.findMany())).not.toContain("secret");
  });

  it("records but never shows them in the demo, and doesn't retry", async () => {
    await order();
    const show = vi.fn(shown);
    const demo = senderFor("file:./data/demo.db", show);
    expect(await deliverAlerts(db, NOW, demo, CEILINGS)).toEqual([{ kind: "unknown-order", shown: false, error: DEMO_ERROR }]);
    expect(await deliverAlerts(db, new Date(NOW.getTime() + RETRY_MS), demo, CEILINGS)).toEqual([]);
    expect(show).not.toHaveBeenCalled();
    expect(senderFor("file:C:/somewhere/dawn.db", show)).toBe(show);
  });
});

describe("the text", () => {
  it("is fixed, short and free of data", () => {
    for (const { title, body } of Object.values(ALERT_TEXT)) {
      expect(title).toMatch(/^Dawn/);
      expect(title.length).toBeLessThanOrEqual(40);
      expect(body.length).toBeLessThanOrEqual(120);
      expect(title + body).not.toMatch(/[$%\d{}<>]/);
    }
    expect(Object.keys(ALERT_LABEL)).toEqual([...ALERT_KINDS]);
  });

  it("is all the sender ever gets, whatever the event says", async () => {
    await order(ago(MIN), { symbol: "SECRETSYM", state: "leak" });
    await run({ status: "failed", detail: "leak: account 12345" });
    const send = vi.fn(shown);
    await deliverAlerts(db, NOW, send, CEILINGS);
    expect(send.mock.calls.map(([t]) => t)).toEqual([ALERT_TEXT["unknown-order"], ALERT_TEXT.agent]);
    expect(JSON.stringify(await db.alert.findMany())).not.toMatch(/SECRETSYM|leak|12345/);
  });
});

describe("handing it to Windows", () => {
  const node = (code: string, timeoutMs?: number) => showToast({ title: "T \"q\" & <b> $(x)", body: "B ; `y`" }, { command: process.execPath, args: ["-e", code], platform: "win32", timeoutMs });

  it("passes the text as data, exactly as written", async () => {
    expect(await node('process.exit(process.env.DAWN_NOTIFY_TITLE === "T \\"q\\" & <b> $(x)" && process.env.DAWN_NOTIFY_BODY === "B ; `y`" ? 0 : 1)')).toEqual({ shown: true });
  });
  it("tells turned off in Windows from other failures", async () => {
    expect(await node("process.exit(3)")).toEqual({ shown: false, error: OFF_IN_WINDOWS });
    expect(await node("process.exit(1)")).toEqual({ shown: false, error: NOT_SHOWN });
    expect(await showToast(ALERT_TEXT.test, { command: "no-such-program-here", platform: "win32" })).toEqual({ shown: false, error: NOT_SHOWN });
    expect(await showToast(ALERT_TEXT.test, { platform: "linux" })).toMatchObject({ shown: false, error: "Alerts need Windows." });
  });
  it("gives up on one that hangs", async () => {
    expect(await node("setTimeout(() => {}, 60000)", 300)).toEqual({ shown: false, error: NOT_SHOWN });
  });
  it("the script reads the text only from the environment, as text nodes", () => {
    const script = readFileSync("scripts/notify.ps1", "utf8");
    expect(script).toContain("CreateTextNode($title)");
    expect(script).toContain("CreateTextNode($body)");
    expect(script).not.toMatch(/Invoke-Expression|\biex\b|LoadXml|param\s*\(/i);
  });
});
