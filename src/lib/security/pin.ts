import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import type { PrismaClient } from "@/generated/prisma/client";

// The PIN that guards riskier actions (ARCHITECTURE.md, "Approvals and
// limits"): raising a risk limit now; approving entries and turning the kill
// switch off in later phase 5 steps.
//
// Stored as a salted scrypt hash in Dawn's database (decided 2026-12-20),
// moving to the Windows credential store with the phase 6 app. The honest
// limit: anyone who can read the database file can guess a short PIN offline.
// The PIN stops someone using the open dashboard and makes a riskier change
// deliberate; the .env ceilings are what hold against tampering with files.
//
// The PIN itself is never stored, logged or returned. Five wrong tries lock
// it for 15 minutes.

export const PIN_PATTERN = /^\d{6,12}$/;
export const PIN_RULE = "The PIN is 6 to 12 digits.";
export const MAX_TRIES = 5;
export const LOCK_MS = 15 * 60_000;

/** scrypt cost: 2^15 rounds of 8 blocks takes about 50 ms here and uses 32 MB. Stored with each hash so it can be raised. */
export const COST = { N: 2 ** 15, r: 8, p: 1 } as const;
const KEY_LENGTH = 32;

function scrypt(pin: string, salt: Buffer, cost: { N: number; r: number; p: number }): Promise<Buffer> {
  const options: ScryptOptions = { ...cost, maxmem: 128 * cost.N * cost.r * 2 };
  return new Promise((resolve, reject) => scryptCb(pin, salt, KEY_LENGTH, options, (err, key) => (err ? reject(err) : resolve(key))));
}

export interface PinHash {
  hash: string;
  salt: string;
  costN: number;
  costR: number;
  costP: number;
}

export async function hashPin(pin: string, cost: { N: number; r: number; p: number } = COST): Promise<PinHash> {
  const salt = randomBytes(16);
  const key = await scrypt(pin, salt, cost);
  return { hash: key.toString("base64"), salt: salt.toString("base64"), costN: cost.N, costR: cost.r, costP: cost.p };
}

export async function matches(pin: string, stored: PinHash): Promise<boolean> {
  const expected = Buffer.from(stored.hash, "base64");
  const key = await scrypt(pin, Buffer.from(stored.salt, "base64"), { N: stored.costN, r: stored.costR, p: stored.costP });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export type PinStatus = { set: false } | { set: true; lockedUntil: Date | null };

export async function pinStatus(db: PrismaClient, now: Date): Promise<PinStatus> {
  const row = await db.pinCredential.findUnique({ where: { id: 1 } });
  if (!row) return { set: false };
  return { set: true, lockedUntil: row.lockedUntil && row.lockedUntil > now ? row.lockedUntil : null };
}

export type PinCheck = { ok: true } | { ok: false; reason: "none" | "format" | "locked" | "wrong"; message: string };

function lockedMessage(until: Date, now: Date): string {
  const minutes = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 60_000));
  return `Too many wrong PINs. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
}

/**
 * Checks a PIN, counting wrong tries. A PIN in the wrong format is refused
 * without counting, since it can't match. While locked, nothing is checked.
 */
export async function checkPin(db: PrismaClient, pin: unknown, now: Date): Promise<PinCheck> {
  const row = await db.pinCredential.findUnique({ where: { id: 1 } });
  if (!row) return { ok: false, reason: "none", message: "Set a PIN first, in the PIN section below." };
  if (row.lockedUntil && row.lockedUntil > now) return { ok: false, reason: "locked", message: lockedMessage(row.lockedUntil, now) };
  if (typeof pin !== "string" || !PIN_PATTERN.test(pin)) return { ok: false, reason: "format", message: PIN_RULE };
  if (await matches(pin, row)) {
    if (row.failedAttempts > 0 || row.lockedUntil) await db.pinCredential.update({ where: { id: 1 }, data: { failedAttempts: 0, lockedUntil: null } });
    return { ok: true };
  }
  // Counted with an atomic increment, so wrong PINs sent at the same moment
  // can't each read the same count and slip past the lock.
  const { failedAttempts: tries } = await db.pinCredential.update({ where: { id: 1 }, data: { failedAttempts: { increment: 1 } } });
  if (tries >= MAX_TRIES) {
    const until = new Date(now.getTime() + LOCK_MS);
    await db.$transaction([
      db.pinCredential.update({ where: { id: 1 }, data: { failedAttempts: 0, lockedUntil: until } }),
      db.securityEvent.create({ data: { ts: now, kind: "pin-locked", detail: `${MAX_TRIES} wrong PINs; locked for 15 minutes` } }),
    ]);
    return { ok: false, reason: "locked", message: lockedMessage(until, now) };
  }
  await db.securityEvent.create({ data: { ts: now, kind: "pin-wrong", detail: `wrong PIN, try ${tries} of ${MAX_TRIES}` } });
  const left = MAX_TRIES - tries;
  return { ok: false, reason: "wrong", message: `Wrong PIN. ${left} ${left === 1 ? "try" : "tries"} left before a 15-minute lock.` };
}

export type PinResult = { ok: boolean; message: string };

/** Sets the first PIN. Refused once one is set: changing it needs the current PIN. */
export async function setFirstPin(db: PrismaClient, pin: string, now: Date): Promise<PinResult> {
  if (!PIN_PATTERN.test(pin)) return { ok: false, message: PIN_RULE };
  const hashed = await hashPin(pin);
  try {
    await db.$transaction([
      db.pinCredential.create({ data: { id: 1, ...hashed, setAt: now } }),
      db.securityEvent.create({ data: { ts: now, kind: "pin-set", detail: "PIN set" } }),
    ]);
  } catch {
    return { ok: false, message: "A PIN is already set. Enter it to change it." };
  }
  return { ok: true, message: "PIN set." };
}

/** Changes the PIN after checking the current one, which counts toward the lock. */
export async function changePin(db: PrismaClient, current: unknown, next: string, now: Date): Promise<PinResult> {
  if (!PIN_PATTERN.test(next)) return { ok: false, message: "The new PIN must be 6 to 12 digits." };
  const check = await checkPin(db, current, now);
  if (!check.ok) return { ok: false, message: check.reason === "format" ? "Enter your current PIN: 6 to 12 digits." : check.message };
  const hashed = await hashPin(next);
  await db.$transaction([
    db.pinCredential.update({ where: { id: 1 }, data: { ...hashed, setAt: now, failedAttempts: 0, lockedUntil: null } }),
    db.securityEvent.create({ data: { ts: now, kind: "pin-changed", detail: "PIN changed" } }),
  ]);
  return { ok: true, message: "PIN changed." };
}

/** Clears the PIN, from a terminal only (npm run pin:reset). Returns false when none was set. */
export async function resetPin(db: PrismaClient, now: Date): Promise<boolean> {
  const { count } = await db.pinCredential.deleteMany({ where: { id: 1 } });
  if (count === 0) return false;
  await db.securityEvent.create({ data: { ts: now, kind: "pin-reset", detail: "PIN cleared from the terminal" } });
  return true;
}
