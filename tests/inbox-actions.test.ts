// The inbox's Server Actions against a real test database. The session check
// and page refresh are mocked; everything else is made up.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), refresh: vi.fn(), holder: { db: null as unknown }, env: { DATABASE_URL: "file:C:/somewhere/dawn.db", DAWN_MAX_ORDER_USD: 100 as number | undefined, DAWN_MAX_DAILY_ORDER_USD: 300 } };
});
vi.mock("@/lib/db", () => ({ get db() { return mocks.holder.db; } }));
vi.mock("@/lib/env", async (original) => ({ ...(await original<typeof import("@/lib/env")>()), env: mocks.env }));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
import { approvePick, practisePick, rejectPick, withdrawPick } from "@/app/inbox/actions";
import { setFirstPin } from "@/lib/security/pin";
import { testDb } from "./helpers/db";
import { addAccount, addPick, addStock, NOW, PIN, reset } from "./helpers/picks";

const { db, close } = testDb();
mocks.holder.db = db;
afterAll(close);
const form = (values: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const good = (id: number, over: Record<string, string> = {}) => form({ id: String(id), quantity: "4", limitCents: "2001", pin: PIN, ...over });

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.assertSession.mockResolvedValue(undefined);
  mocks.env.DAWN_MAX_ORDER_USD = 100;
  await reset(db);
  await addStock(db, "TEST"); await addAccount(db); await setFirstPin(db, PIN, NOW);
});
afterEach(() => { vi.useRealTimers(); });

const nothing = async () => [await db.approval.count(), await db.practiceAnswer.count(), await db.riskEvent.count()];

describe("inbox actions", () => {
  it("approve, withdraw, reject and practise", async () => {
    const [a, b, c] = [await addPick(db), await addPick(db), await addPick(db, { policy: "screen-only" })];
    expect(await approvePick(null, good(a.id))).toMatchObject({ ok: true });
    expect(await withdrawPick(null, form({ id: String(a.id) }))).toMatchObject({ ok: true });
    expect(await rejectPick(null, form({ id: String(b.id), note: "" }))).toMatchObject({ ok: true });
    expect(await practisePick(null, form({ id: String(c.id), answer: "no" }))).toMatchObject({ ok: true });
    expect(mocks.refresh).toHaveBeenCalledTimes(4);
    expect(await db.approval.findUnique({ where: { suggestionId: b.id } })).toMatchObject({ decision: "rejected", note: null });
  });

  it("every one refuses without a session, before touching the database", async () => {
    const { id } = await addPick(db);
    mocks.assertSession.mockRejectedValue(new mocks.SessionError("Your session has expired."));
    for (const act of [approvePick, rejectPick, withdrawPick, practisePick]) {
      expect(await act(null, good(id, { answer: "yes", note: "" }))).toEqual({ ok: false, message: "Your session has expired." });
    }
    expect(await nothing()).toEqual([0, 0, 0]);
    expect(mocks.refresh).not.toHaveBeenCalled();
    mocks.assertSession.mockRejectedValue(new Error("boom"));
    await expect(approvePick(null, good(id))).rejects.toThrow("boom");
  });

  it.each([["no id", { id: "" }], ["a made-up id", { id: "abc" }], ["a negative id", { id: "-1" }], ["a fraction of a share", { quantity: "1.5" }], ["zero shares", { quantity: "0" }], ["a huge price", { limitCents: "1e99" }]])(
    "approving refuses %s", async (_name, over) => {
      const { id } = await addPick(db);
      expect(await approvePick(null, good(id, over))).toMatchObject({ ok: false });
      expect(await nothing()).toEqual([0, 0, 0]);
    });

  it("refuses a practice answer that isn't yes or no, and a note that's too long", async () => {
    const [r, g] = [await addPick(db, { policy: "screen-only" }), await addPick(db)];
    for (const answer of ["", "maybe", "true"]) expect(await practisePick(null, form({ id: String(r.id), answer }))).toMatchObject({ ok: false });
    expect(await rejectPick(null, form({ id: String(g.id), note: "x".repeat(501) }))).toEqual({ ok: false, message: "Keep the note under 500 characters." });
    expect(await nothing()).toEqual([0, 0, 0]);
  });

  it("uses the real .env ceilings, so without them nothing is approved", async () => {
    const { id } = await addPick(db);
    mocks.env.DAWN_MAX_ORDER_USD = undefined;
    expect(await approvePick(null, good(id))).toMatchObject({ ok: false, message: expect.stringMatching(/DAWN_MAX_ORDER_USD/) });
    expect(await db.approval.count()).toBe(0);
  });
});
