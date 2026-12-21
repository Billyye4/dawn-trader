// The PIN that guards riskier changes: hashing, the lockout, setting,
// changing and resetting it. Every PIN here is made up.

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { main as pinReset } from "../scripts/pin-reset";
import { changePin, checkPin, COST, hashPin, LOCK_MS, matches, MAX_TRIES, pinStatus, resetPin, setFirstPin } from "@/lib/security/pin";
import { testDb } from "./helpers/db";

const { db, close } = testDb();
afterAll(close);

const NOW = new Date("2027-01-05T17:30:00Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
const PIN = "482916";

beforeEach(async () => {
  await db.pinCredential.deleteMany();
  await db.securityEvent.deleteMany();
});

const events = async () => (await db.securityEvent.findMany({ orderBy: { id: "asc" } })).map((e) => e.kind);

describe("hashing", () => {
  it("matches the right PIN only", async () => {
    const h = await hashPin(PIN);
    expect(await matches(PIN, h)).toBe(true);
    expect(await matches("482917", h)).toBe(false);
    expect(await matches(`${PIN}0`, h)).toBe(false);
  });

  it("salts each hash, so the same PIN hashes differently", async () => {
    const [a, b] = await Promise.all([hashPin(PIN), hashPin(PIN)]);
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe(b.hash);
    expect(Buffer.from(a.salt, "base64")).toHaveLength(16);
    expect(Buffer.from(a.hash, "base64")).toHaveLength(32);
  });

  it("stores the cost with the hash and checks with the stored cost", async () => {
    const h = await hashPin(PIN, { N: 2 ** 10, r: 8, p: 1 });
    expect([h.costN, h.costR, h.costP]).toEqual([1024, 8, 1]);
    expect(await matches(PIN, h)).toBe(true);
    expect((await hashPin(PIN)).costN).toBe(COST.N);
  });

  it("rejects a hash of the wrong length without throwing", async () => {
    const h = await hashPin(PIN);
    expect(await matches(PIN, { ...h, hash: Buffer.alloc(16).toString("base64") })).toBe(false);
  });
});

describe("setting the first PIN", () => {
  it("sets it once and logs it", async () => {
    expect(await pinStatus(db, NOW)).toEqual({ set: false });
    expect(await setFirstPin(db, PIN, NOW)).toEqual({ ok: true, message: "PIN set." });
    expect(await pinStatus(db, NOW)).toEqual({ set: true, lockedUntil: null });
    expect(await events()).toEqual(["pin-set"]);
  });

  it("refuses to set it again: changing it needs the current PIN", async () => {
    await setFirstPin(db, PIN, NOW);
    expect(await setFirstPin(db, "111111", NOW)).toEqual({ ok: false, message: "A PIN is already set. Enter it to change it." });
    expect((await checkPin(db, PIN, NOW)).ok).toBe(true);
  });

  it.each(["12345", "1234567890123", "12a456", " 123456", "123456 ", "１２３４５６", "", "-12345"])("rejects %j", async (pin) => {
    expect(await setFirstPin(db, pin, NOW)).toEqual({ ok: false, message: "The PIN is 6 to 12 digits." });
    expect(await pinStatus(db, NOW)).toEqual({ set: false });
  });

  it("accepts 6 and 12 digits", async () => {
    expect((await setFirstPin(db, "000000", NOW)).ok).toBe(true);
    await db.pinCredential.deleteMany();
    expect((await setFirstPin(db, "123456789012", NOW)).ok).toBe(true);
  });

  it("never stores or logs the PIN itself", async () => {
    await setFirstPin(db, PIN, NOW);
    await checkPin(db, "999999", NOW);
    await changePin(db, PIN, "739104", NOW);
    const stored = JSON.stringify(await db.pinCredential.findMany()) + JSON.stringify(await db.securityEvent.findMany());
    for (const pin of [PIN, "999999", "739104"]) expect(stored).not.toContain(pin);
  });
});

describe("checking a PIN", () => {
  beforeEach(async () => {
    await setFirstPin(db, PIN, NOW);
    await db.securityEvent.deleteMany();
  });

  it("says when no PIN is set", async () => {
    await db.pinCredential.deleteMany();
    expect(await checkPin(db, PIN, NOW)).toMatchObject({ ok: false, reason: "none" });
  });

  it("accepts the right PIN", async () => {
    expect(await checkPin(db, PIN, NOW)).toEqual({ ok: true });
    expect(await events()).toEqual([]);
  });

  it("counts a wrong PIN and says how many tries are left", async () => {
    expect(await checkPin(db, "999999", NOW)).toEqual({ ok: false, reason: "wrong", message: "Wrong PIN. 4 tries left before a 15-minute lock." });
    expect((await db.pinCredential.findUnique({ where: { id: 1 } }))?.failedAttempts).toBe(1);
    expect(await events()).toEqual(["pin-wrong"]);
  });

  it.each([undefined, null, 482916, "", "12345", "abcdef", ["482916"]])("refuses %j without counting it", async (pin) => {
    expect(await checkPin(db, pin, NOW)).toMatchObject({ ok: false, reason: "format", message: "The PIN is 6 to 12 digits." });
    expect((await db.pinCredential.findUnique({ where: { id: 1 } }))?.failedAttempts).toBe(0);
  });

  it("locks for 15 minutes after 5 wrong tries, refusing even the right PIN", async () => {
    for (let i = 1; i < MAX_TRIES; i++) expect(await checkPin(db, "999999", NOW)).toMatchObject({ reason: "wrong" });
    expect(await checkPin(db, "999999", NOW)).toEqual({ ok: false, reason: "locked", message: "Too many wrong PINs. Try again in 15 minutes." });
    expect(await pinStatus(db, NOW)).toEqual({ set: true, lockedUntil: later(LOCK_MS) });
    expect(await checkPin(db, PIN, later(60_000))).toEqual({ ok: false, reason: "locked", message: "Too many wrong PINs. Try again in 14 minutes." });
    expect(await checkPin(db, PIN, later(LOCK_MS - 30_000))).toMatchObject({ message: "Too many wrong PINs. Try again in 1 minute." });
    expect(await events()).toEqual(["pin-wrong", "pin-wrong", "pin-wrong", "pin-wrong", "pin-locked"]);
  });

  it("unlocks after 15 minutes with a fresh count", async () => {
    for (let i = 0; i < MAX_TRIES; i++) await checkPin(db, "999999", NOW);
    expect(await pinStatus(db, later(LOCK_MS))).toEqual({ set: true, lockedUntil: null });
    expect(await checkPin(db, "999999", later(LOCK_MS))).toMatchObject({ reason: "wrong", message: expect.stringContaining("4 tries left") });
    expect(await checkPin(db, PIN, later(LOCK_MS))).toEqual({ ok: true });
    const row = await db.pinCredential.findUnique({ where: { id: 1 } });
    expect([row?.failedAttempts, row?.lockedUntil]).toEqual([0, null]);
  });

  it("resets the count after the right PIN", async () => {
    await checkPin(db, "999999", NOW);
    await checkPin(db, "999999", NOW);
    expect(await checkPin(db, PIN, NOW)).toEqual({ ok: true });
    expect(await checkPin(db, "999999", NOW)).toMatchObject({ message: expect.stringContaining("4 tries left") });
  });

  it("counts wrong PINs sent at the same moment, so they can't get past the lock", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => checkPin(db, "999999", NOW)));
    expect(results.filter((r) => !r.ok && r.reason === "locked").length).toBeGreaterThanOrEqual(1);
    expect((await pinStatus(db, NOW)).set && (await pinStatus(db, NOW))).toMatchObject({ lockedUntil: expect.any(Date) });
    expect(await checkPin(db, PIN, NOW)).toMatchObject({ reason: "locked" });
  });
});

describe("changing the PIN", () => {
  beforeEach(async () => {
    await setFirstPin(db, PIN, NOW);
  });

  it("changes it with the current PIN", async () => {
    expect(await changePin(db, PIN, "739104", NOW)).toEqual({ ok: true, message: "PIN changed." });
    expect((await checkPin(db, "739104", NOW)).ok).toBe(true);
    expect(await checkPin(db, PIN, NOW)).toMatchObject({ reason: "wrong" });
    expect(await events()).toContain("pin-changed");
  });

  it("refuses a wrong current PIN, counting it", async () => {
    expect(await changePin(db, "999999", "739104", NOW)).toEqual({ ok: false, message: "Wrong PIN. 4 tries left before a 15-minute lock." });
    expect((await checkPin(db, PIN, NOW)).ok).toBe(true);
  });

  it("checks both formats", async () => {
    expect(await changePin(db, PIN, "12", NOW)).toEqual({ ok: false, message: "The new PIN must be 6 to 12 digits." });
    expect(await changePin(db, "12", "739104", NOW)).toEqual({ ok: false, message: "Enter your current PIN: 6 to 12 digits." });
  });

  it("refuses while locked", async () => {
    for (let i = 0; i < MAX_TRIES; i++) await checkPin(db, "999999", NOW);
    expect(await changePin(db, PIN, "739104", NOW)).toMatchObject({ ok: false, message: expect.stringContaining("Too many wrong PINs") });
  });
});

describe("resetting a forgotten PIN", () => {
  it("clears it and logs it", async () => {
    await setFirstPin(db, PIN, NOW);
    expect(await resetPin(db, NOW)).toBe(true);
    expect(await pinStatus(db, NOW)).toEqual({ set: false });
    expect(await events()).toEqual(["pin-set", "pin-reset"]);
    expect(await resetPin(db, NOW)).toBe(false);
  });

  it("the terminal script asks for --yes before clearing anything", async () => {
    await setFirstPin(db, PIN, NOW);
    const lines: string[] = [];
    expect(await pinReset(db, [], (l) => lines.push(l))).toBe(1);
    expect(lines.join("\n")).toContain("npm run pin:reset -- --yes");
    expect((await pinStatus(db, NOW)).set).toBe(true);

    lines.length = 0;
    expect(await pinReset(db, ["--yes"], (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual(["PIN cleared. Set a new one in Settings > Risk limits."]);
    expect((await pinStatus(db, NOW)).set).toBe(false);

    lines.length = 0;
    expect(await pinReset(db, ["--yes"], (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual(["No PIN was set, so there was nothing to clear."]);
  });
});
