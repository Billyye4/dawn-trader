// The Settings actions for risk limits and the PIN, against a real test
// database. The session check and page refresh are mocked. Every PIN and
// value is made up.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), refresh: vi.fn(), holder: { db: null as unknown } };
});
vi.mock("@/lib/db", () => ({
  get db() {
    return mocks.holder.db;
  },
}));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
import { cancelPendingLimit, saveLimits, savePin } from "@/app/settings/actions";
import { loadLimitChanges, loadLimits } from "@/lib/checklist/limit-store";
import { checkPin, setFirstPin } from "@/lib/security/pin";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
mocks.holder.db = db;
afterAll(close);

const NOW = new Date("2027-01-05T17:30:00Z"); // Tue 12:30 PM ET
const OPEN = new Date("2027-01-06T14:30:00Z"); // Wed 9:30 AM ET
const PIN = "482916";

function form(values: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mocks.assertSession.mockResolvedValue(undefined);
  await db.riskLimitChange.deleteMany();
  await db.pinCredential.deleteMany();
  await db.securityEvent.deleteMany();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("saving limits", () => {
  it("applies a lowering at once with no PIN", async () => {
    expect(await saveLimits(null, form({ maxOrderCents: "50" }))).toEqual({ ok: true, message: "Saved. In effect now: Largest order $50." });
    expect(await loadLimits(db, NOW)).toMatchObject({ limits: { maxOrderCents: 5_000 } });
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("says so when nothing changed", async () => {
    expect(await saveLimits(null, form({ maxOrderCents: "100", collarBps: "1" }))).toEqual({ ok: true, message: "No change." });
    expect(await loadLimitChanges(db)).toEqual([]);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("refuses a raise until a PIN is set", async () => {
    expect(await saveLimits(null, form({ maxOrderCents: "150", pin: PIN }))).toEqual({
      ok: false, message: "Nothing saved. Set a PIN first, in the PIN section below.",
    });
    expect(await loadLimitChanges(db)).toEqual([]);
  });

  it("refuses a raise with no PIN or the wrong one, counting the wrong one", async () => {
    await setFirstPin(db, PIN, NOW);
    expect(await saveLimits(null, form({ maxOrderCents: "150" }))).toEqual({ ok: false, message: "Nothing saved. The PIN is 6 to 12 digits." });
    expect(await saveLimits(null, form({ maxOrderCents: "150", pin: "999999" }))).toEqual({
      ok: false, message: "Nothing saved. Wrong PIN. 4 tries left before a 15-minute lock.",
    });
    expect(await loadLimitChanges(db)).toEqual([]);
    expect((await db.pinCredential.findUnique({ where: { id: 1 } }))?.failedAttempts).toBe(1);
  });

  it("saves a raise with the right PIN, pending until the next open", async () => {
    await setFirstPin(db, PIN, NOW);
    expect(await saveLimits(null, form({ maxOrderCents: "150", pin: PIN }))).toEqual({
      ok: true, message: "Saved. From Wed, Jan 6, 9:30 AM ET: Largest order $150.",
    });
    expect(await loadLimits(db, NOW)).toMatchObject({ limits: { maxOrderCents: 10_000 } });
    expect(await loadLimits(db, OPEN)).toMatchObject({ limits: { maxOrderCents: 15_000 } });
  });

  it("needs the PIN for a save that mixes safer and riskier changes, and saves neither without it", async () => {
    await setFirstPin(db, PIN, NOW);
    expect(await saveLimits(null, form({ collarBps: "0.5", maxSymbolsHeld: "4" }))).toMatchObject({ ok: false });
    expect(await loadLimitChanges(db)).toEqual([]);
    expect(await saveLimits(null, form({ collarBps: "0.5", maxSymbolsHeld: "4", pin: PIN }))).toEqual({
      ok: true, message: "Saved. In effect now: Price collar 0.5%. From Wed, Jan 6, 9:30 AM ET: Stocks held at once 4.",
    });
  });

  it("refuses while the PIN is locked", async () => {
    await setFirstPin(db, PIN, NOW);
    for (let i = 0; i < 5; i++) await checkPin(db, "999999", NOW);
    expect(await saveLimits(null, form({ maxOrderCents: "150", pin: PIN }))).toEqual({
      ok: false, message: "Nothing saved. Too many wrong PINs. Try again in 15 minutes.",
    });
  });

  it.each([
    [{ maxOrderCents: "abc" }, "Largest order: enter a number with up to 2 decimals."],
    [{ maxOrderCents: "1.234" }, "Largest order: enter a number with up to 2 decimals."],
    [{ maxSymbolsHeld: "2.5" }, "Stocks held at once: enter a number as a whole number."],
    [{ maxDayTrades: "4" }, "Day-trade budget must be from 1 to 3."],
    [{ maxOrderCents: "10" }, "Auto-trading's order maximum can't be above the normal one."],
  ])("rejects %j without saving", async (values, message) => {
    expect(await saveLimits(null, form(values))).toEqual({ ok: false, message });
    expect(await loadLimitChanges(db)).toEqual([]);
  });

  it("ignores fields that aren't limits", async () => {
    expect(await saveLimits(null, form({ notALimit: "5", maxOrderCents: "90" }))).toMatchObject({ ok: true });
    expect((await loadLimitChanges(db)).map((r) => r.key)).toEqual(["maxOrderCents"]);
  });

  it("refuses without a valid session, before touching the database", async () => {
    mocks.assertSession.mockRejectedValueOnce(new mocks.SessionError("Your session has expired."));
    expect(await saveLimits(null, form({ maxOrderCents: "50" }))).toEqual({ ok: false, message: "Your session has expired." });
    expect(await loadLimitChanges(db)).toEqual([]);
  });

  it("rethrows errors that aren't about the session", async () => {
    mocks.assertSession.mockRejectedValueOnce(new Error("boom"));
    await expect(saveLimits(null, form({ maxOrderCents: "50" }))).rejects.toThrow("boom");
  });
});

describe("cancelling a pending change", () => {
  async function pendingRaise() {
    await setFirstPin(db, PIN, NOW);
    await saveLimits(null, form({ maxOrderCents: "150", pin: PIN }));
    return (await loadLimitChanges(db))[0].id;
  }

  it("cancels without a PIN", async () => {
    const id = await pendingRaise();
    expect(await cancelPendingLimit(null, form({ id: String(id) }))).toEqual({ ok: true, message: "Cancelled. The current value stays." });
    expect(await loadLimits(db, OPEN)).toMatchObject({ limits: { maxOrderCents: 10_000 } });
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("says so when it's no longer pending", async () => {
    const id = await pendingRaise();
    await cancelPendingLimit(null, form({ id: String(id) }));
    expect(await cancelPendingLimit(null, form({ id: String(id) }))).toEqual({ ok: false, message: "That change isn't pending any more." });
  });

  it("can't cancel a raise once it has taken effect", async () => {
    const id = await pendingRaise();
    vi.setSystemTime(OPEN);
    expect(await cancelPendingLimit(null, form({ id: String(id) }))).toEqual({ ok: false, message: "That change isn't pending any more." });
    expect(await loadLimits(db, OPEN)).toMatchObject({ limits: { maxOrderCents: 15_000 } });
  });

  it.each(["", "abc", "-1", "0", "1.5"])("refuses the id %j", async (id) => {
    expect(await cancelPendingLimit(null, form({ id }))).toEqual({ ok: false, message: "That change couldn't be found." });
  });

  it("refuses cancelling one of two raises that depend on each other", async () => {
    await setFirstPin(db, PIN, NOW);
    await saveLimits(null, form({ maxOrderCents: "200", autoMaxOrderCents: "150", pin: PIN }));
    const normal = (await loadLimitChanges(db)).find((r) => r.key === "maxOrderCents")!;
    expect(await cancelPendingLimit(null, form({ id: String(normal.id) }))).toMatchObject({
      ok: false, message: expect.stringContaining("Change the related limit too."),
    });
    expect((await loadLimitChanges(db)).every((r) => r.cancelledAt === null)).toBe(true);
  });

  it("refuses without a valid session", async () => {
    const id = await pendingRaise();
    mocks.assertSession.mockRejectedValueOnce(new mocks.SessionError("Your session has expired."));
    expect(await cancelPendingLimit(null, form({ id: String(id) }))).toEqual({ ok: false, message: "Your session has expired." });
    expect((await loadLimitChanges(db))[0].cancelledAt).toBeNull();
  });
});

describe("setting and changing the PIN", () => {
  it("sets the first PIN", async () => {
    expect(await savePin(null, form({ newPin: PIN, confirmPin: PIN }))).toEqual({ ok: true, message: "PIN set." });
    expect((await checkPin(db, PIN, NOW)).ok).toBe(true);
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("refuses when the two don't match or are missing", async () => {
    expect(await savePin(null, form({ newPin: PIN, confirmPin: "482917" }))).toEqual({ ok: false, message: "The two new PINs don't match." });
    expect(await savePin(null, form({ newPin: PIN }))).toEqual({ ok: false, message: "Enter the new PIN twice." });
    expect(await db.pinCredential.count()).toBe(0);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("refuses a short PIN", async () => {
    expect(await savePin(null, form({ newPin: "1234", confirmPin: "1234" }))).toEqual({ ok: false, message: "The PIN is 6 to 12 digits." });
  });

  it("changes it only with the current PIN", async () => {
    await setFirstPin(db, PIN, NOW);
    expect(await savePin(null, form({ newPin: "739104", confirmPin: "739104" }))).toEqual({ ok: false, message: "Enter your current PIN: 6 to 12 digits." });
    expect(await savePin(null, form({ currentPin: "999999", newPin: "739104", confirmPin: "739104" }))).toMatchObject({ ok: false, message: expect.stringContaining("Wrong PIN") });
    expect(await savePin(null, form({ currentPin: PIN, newPin: "739104", confirmPin: "739104" }))).toEqual({ ok: true, message: "PIN changed." });
    expect((await checkPin(db, "739104", NOW)).ok).toBe(true);
  });

  it("refuses without a valid session", async () => {
    mocks.assertSession.mockRejectedValueOnce(new mocks.SessionError("Your session has expired."));
    expect(await savePin(null, form({ newPin: PIN, confirmPin: PIN }))).toEqual({ ok: false, message: "Your session has expired." });
    expect(await db.pinCredential.count()).toBe(0);
  });
});
