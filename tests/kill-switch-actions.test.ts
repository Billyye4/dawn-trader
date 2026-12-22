// The page actions for the kill switch, against a real test database. The
// session check and page refresh are mocked.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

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
import { stopNow } from "@/app/actions";
import { turnKillSwitchOff } from "@/app/settings/actions";
import { readKillSwitch, turnOn } from "@/lib/kill-switch";
import { setFirstPin } from "@/lib/security/pin";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);
const NOW = new Date("2026-12-22T15:00:00Z");
const PIN = "482916";
const form = (values: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.holder.db = db;
  mocks.assertSession.mockResolvedValue(undefined);
  await db.killSwitchChange.deleteMany();
  await db.pinCredential.deleteMany(); await db.securityEvent.deleteMany();
});

describe("without a valid session", () => {
  it("every action refuses and changes nothing", async () => {
    await turnOn(db, "you", NOW);
    await setFirstPin(db, PIN, NOW);
    mocks.assertSession.mockRejectedValue(new mocks.SessionError("Your session has expired."));
    const denied = { ok: false, message: "Your session has expired." };
    expect(await turnKillSwitchOff(null, form({ pin: PIN }))).toEqual(denied);
    expect((await readKillSwitch(db)).on).toBe(true);
    await db.killSwitchChange.deleteMany();
    expect(await stopNow()).toEqual(denied);
    expect((await readKillSwitch(db)).on).toBe(false);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it("other errors aren't swallowed", async () => {
    mocks.assertSession.mockRejectedValue(new Error("boom"));
    await expect(stopNow()).rejects.toThrow("boom");
    await expect(turnKillSwitchOff(null, form({}))).rejects.toThrow("boom");
  });
});

describe("the kill switch", () => {
  it("stops from the header with no PIN, and says so when it can't be saved", async () => {
    expect(await stopNow()).toMatchObject({ ok: true });
    expect(await readKillSwitch(db)).toMatchObject({ on: true, source: "you" });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    mocks.holder.db = {};
    expect(await stopNow()).toMatchObject({ ok: false, message: expect.stringMatching(/may not be stopped/) });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it("turns off only with the right PIN", async () => {
    await turnOn(db, "you", NOW);
    await setFirstPin(db, PIN, NOW);
    expect(await turnKillSwitchOff(null, form({}))).toMatchObject({ ok: false });
    expect(await turnKillSwitchOff(null, form({ pin: "111111" }))).toMatchObject({ ok: false });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(await turnKillSwitchOff(null, form({ pin: PIN }))).toMatchObject({ ok: true });
    expect((await readKillSwitch(db)).on).toBe(false);
  });
});
