// The page actions for the kill switch and alerts, against a real test
// database. The session check, page refresh and Windows are mocked.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class SessionError extends Error {}
  return { SessionError, assertSession: vi.fn(), refresh: vi.fn(), send: vi.fn(), holder: { db: null as unknown } };
});
vi.mock("@/lib/db", () => ({
  get db() {
    return mocks.holder.db;
  },
}));
vi.mock("@/lib/security/action-guard", () => ({ assertSession: mocks.assertSession, SessionError: mocks.SessionError }));
vi.mock("next/cache", () => ({ refresh: mocks.refresh }));
vi.mock("@/lib/alerts/toast", () => ({ senderFor: () => mocks.send }));
import { haltNow, stopNow } from "@/app/actions";
import { saveAlerts, sendTestAlert, turnKillSwitchOff } from "@/app/settings/actions";
import { ALERT_TEXT } from "@/lib/alerts/kinds";
import { loadPreferences } from "@/lib/alerts/preferences";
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
  mocks.send.mockResolvedValue({ shown: true });
  await db.killSwitchChange.deleteMany(); await db.alertPreference.deleteMany();
  await db.pinCredential.deleteMany(); await db.securityEvent.deleteMany();
});

describe("without a valid session", () => {
  it("every action refuses and changes nothing", async () => {
    await turnOn(db, "you", NOW);
    await setFirstPin(db, PIN, NOW);
    mocks.assertSession.mockRejectedValue(new mocks.SessionError("Your session has expired."));
    const denied = { ok: false, message: "Your session has expired." };
    expect(await turnKillSwitchOff(null, form({ pin: PIN }))).toEqual(denied);
    expect(await saveAlerts(null, form({ form: "alerts" }))).toEqual(denied);
    expect(await sendTestAlert()).toEqual(denied);
    expect((await readKillSwitch(db)).on).toBe(true);
    await db.killSwitchChange.deleteMany();
    expect(await stopNow()).toEqual(denied);
    expect(await haltNow()).toEqual(denied);
    expect((await readKillSwitch(db)).on).toBe(false);
    expect(await db.alertPreference.count()).toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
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

describe("alert settings", () => {
  it("saves ticked and unticked boxes", async () => {
    expect(await saveAlerts(null, form({ form: "alerts", agent: "on", backup: "on" }))).toEqual({ ok: true, message: "Saved." });
    const p = await loadPreferences(db);
    expect([p.suggestions.on, p.agent.on, p.refresh.on, p.backup.on]).toEqual([false, true, false, true]);
    expect(await saveAlerts(null, form({ form: "alerts", agent: "on", backup: "on" }))).toEqual({ ok: true, message: "No change." });
  });

  it.each([["an empty form", {}], ["another form", { form: "limits", agent: "on" }], ["a made-up value", { form: "alerts", agent: "yes" }]])(
    "refuses %s instead of turning everything off", async (_name, values) => {
      expect(await saveAlerts(null, form(values as Record<string, string>))).toMatchObject({ ok: false });
      expect(await db.alertPreference.count()).toBe(0);
    });

  it("sends the fixed test text and passes on why it wasn't shown", async () => {
    expect(await sendTestAlert()).toMatchObject({ ok: true });
    expect(mocks.send).toHaveBeenCalledWith(ALERT_TEXT.test);
    mocks.send.mockResolvedValue({ shown: false, error: "Notifications are turned off in Windows." });
    expect(await sendTestAlert()).toEqual({ ok: false, message: "Notifications are turned off in Windows." });
  });
});

describe("Halt everything", () => {
  it("needs no PIN, works with the switch already on, and never looks as if it worked when it didn't", async () => {
    await turnOn(db, "you", NOW);
    expect(await haltNow()).toEqual({ ok: true, message: "Everything is halted. Only a stop already held at the broker still protects your stocks." });
    expect(await readKillSwitch(db)).toMatchObject({ on: true, exitsHalted: true });
    expect(mocks.refresh).toHaveBeenCalled();
    mocks.holder.db = { killSwitchChange: { findFirst: async () => { throw new Error("locked"); } } };
    expect(await haltNow()).toMatchObject({ ok: false, message: expect.stringContaining("may still sell") });
  });
});
