// The order loop and the process it runs in: never two passes at once, started
// again if it ends, stopped cleanly, and useless on a real database.

import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import { PrismaClient } from "@/generated/prisma/client";
import { demoBehaviour } from "@/lib/demo/agent-seed";
import { startLoop } from "@/lib/execution/loop";
import { startOrderProcess } from "@/lib/execution/process";
import { approveFast } from "./helpers/broker";
import { addAccount, addPick, addStock } from "./helpers/picks";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the loop", () => {
  it("never runs two passes at once, survives one that fails, and finishes the last one before stopping", async () => {
    const lines: string[] = [];
    let running = 0; let most = 0; let passes = 0;
    const loop = startLoop(async () => {
      most = Math.max(most, ++running); passes++;
      await pause(15);
      running--;
      if (passes === 2) throw new Error("made-up failure");
      return [`pass ${passes}`];
    }, (l) => lines.push(l), 1);
    await vi.waitFor(() => expect(passes).toBeGreaterThanOrEqual(4));
    await loop.stop();
    const after = passes;
    await pause(40);
    expect([most, running, passes]).toEqual([1, 0, after]);
    expect(lines).toContain("orders failed, retrying: made-up failure");
    expect(lines).toContain("pass 3");
  });
  it.each([["between passes", 0], ["during a pass", 30]])("stopping %s doesn't wait for the next one", async (_name, takes) => {
    const loop = startLoop(async () => { await pause(takes); return []; }, () => {}, 60_000);
    await pause(10);
    const t = Date.now();
    await loop.stop();
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe("keeping the process going", () => {
  class Child extends EventEmitter { connected = true; disconnect = vi.fn(() => { this.connected = false; setTimeout(() => this.emit("exit", 0, null), 5); }); kill = vi.fn(); }
  it("starts it again when it ends by itself, but not once it's been stopped", async () => {
    const made: Child[] = [];
    const log = vi.fn();
    const p = startOrderProcess(log, {} as NodeJS.ProcessEnv, () => { const c = new Child(); made.push(c); return c as unknown as ChildProcess; }, 5);
    made[0].emit("exit", 1, null);
    await vi.waitFor(() => expect(made).toHaveLength(2));
    made[1].emit("error", new Error("no such file")); made[1].emit("exit", 1, null); // both: one restart
    await vi.waitFor(() => expect(made).toHaveLength(3));
    await p.stop();
    await pause(30);
    expect(made).toHaveLength(3);
    expect(made[2].disconnect).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledTimes(2);
  });
  it("stopping while it waits to start again starts nothing", async () => {
    const made: Child[] = [];
    const p = startOrderProcess(() => {}, {} as NodeJS.ProcessEnv, () => { const c = new Child(); made.push(c); return c as unknown as ChildProcess; }, 20);
    made[0].emit("exit", 1, null);
    await p.stop();
    await pause(50);
    expect(made).toHaveLength(1);
  });
});

describe("the real process", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  /** A database with one approved order, in a file with this name. */
  async function withApproval(name: string) {
    const dir = mkdtempSync(path.join(tmpdir(), "dawn-orders-"));
    dirs.push(dir);
    const url = `file:${path.join(dir, name)}`;
    copyFileSync(inject("templateDb"), path.join(dir, name));
    const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url }) });
    const now = new Date();
    await addStock(db, "TEST", now); await addAccount(db, { ts: now });
    await db.earningsCoverage.updateMany({ data: { fromDate: "2020-01-01", throughDate: "2099-01-01", fetchedAt: now } });
    const { id } = await addPick(db, { createdAt: now });
    await approveFast(db, id, now);
    await db.approval.updateMany({ data: { expiresAt: new Date(now.getTime() + 3_600_000) } });
    return { db, url };
  }
  const start = (url: string) => {
    let out = "";
    const child = fork(path.resolve("worker/orders.ts"), [], { execArgv: ["--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url, DAWN_MAX_ORDER_USD: "100", DAWN_MAX_DAILY_ORDER_USD: "300" } });
    child.stdout!.on("data", (d) => { out += d; }); child.stderr!.on("data", (d) => { out += d; });
    const exit = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
    return { child, exit, out: () => out };
  };

  it("on a real database it stops at once and sends nothing, even with an approved order", async () => {
    const { db, url } = await withApproval("dawn.db");
    const p = start(url);
    expect(await p.exit).toBe(0);
    expect(p.out()).toMatch(/no broker, so nothing can be sent/);
    expect([await db.order.count(), await db.orderEvent.count(), await db.brokerOrder.count()]).toEqual([0, 0, 0]);
    await db.$disconnect();
  }, 30_000);

  it("on a demo it sends to the pretend broker, and stops when its parent goes", async () => {
    const { db, url } = await withApproval("demo.db");
    const p = start(url);
    await vi.waitFor(() => expect(p.out()).toMatch(/: sent/), { timeout: 20_000, interval: 50 });
    p.child.disconnect();
    expect(await p.exit).toBe(0);
    expect(p.out()).toMatch(/orders: stopped/);
    expect(p.out()).not.toMatch(/TEST|\$|2001/); // no symbols or amounts in the log
    expect(await db.order.findMany()).toMatchObject([{ status: "open", quantity: 4 }]);
    await db.$disconnect();
  }, 30_000);

  it("finishes its pass when nobody reads its output any more", async () => {
    const { db, url } = await withApproval("demo.db");
    const p = start(url);
    await vi.waitFor(() => expect(p.out()).toMatch(/orders: started/), { timeout: 20_000, interval: 5 });
    p.child.stdout!.destroy(); p.child.stderr!.destroy();
    await vi.waitFor(async () => expect(await db.order.findMany()).toMatchObject([{ status: "open", quantity: 4 }]), { timeout: 20_000, interval: 50 });
    p.child.disconnect();
    expect(await p.exit).toBe(0);
    await db.$disconnect();
  }, 30_000);

  it("the demo's fill rules don't exist anywhere else", async () => {
    expect(await demoBehaviour(null as never, { DATABASE_URL: "file:C:/x/dawn.db" })).toBeUndefined();
  });
});
