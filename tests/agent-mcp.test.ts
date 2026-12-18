import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { testDb } from "./helpers/db";
import { HISTORY_DEFAULT, openResearchStore } from "../mcp-server/store.mjs";
const { db, close } = testDb();
afterAll(close);
const context = { candidates: [{ symbol: "FICTA" }, { symbol: "FICTB" }], sessionDate: "2026-12-05", asOf: "2026-12-06T02:00:00Z" };

it("confines history to survivors and completed ET dates, and SQLite refuses writes", async () => {
  const [{ file }] = await db.$queryRawUnsafe<{ file: string }[]>("PRAGMA database_list");
  await db.symbol.create({ data: { symbol: "FICTA" } });
  await db.bar.createMany({ data: ["2026-12-04", "2026-12-05"].map(date => ({
    symbol: "FICTA", interval: "day", ts: new Date(date), open: 100, high: 100, low: 100, close: 100, volume: 1, fetchedAt: new Date(date),
  })) });
  const store = openResearchStore("file:" + file, context);
  try {
    expect(store.history("FICTA").dates).toEqual(["2026-12-04"]);
    expect(() => store.history("NOTALLOWED")).toThrow();
    expect(() => store.history("FICTA", 251)).toThrow();
    expect(() => store.assertReadOnly()).toThrow();
  } finally { store.close(); }
});
it("returns history as rounded parallel arrays, oldest first, 60 bars by default and 250 at most", async () => {
  const [{ file }] = await db.$queryRawUnsafe<{ file: string }[]>("PRAGMA database_list");
  await db.symbol.create({ data: { symbol: "FICTB" } });
  // 300 made-up consecutive calendar days ending the day before the frozen session date.
  const days = Array.from({ length: 300 }, (_, i) => new Date(Date.UTC(2026, 11, 4) - (299 - i) * 86_400_000));
  await db.bar.createMany({ data: days.map((ts, i) => ({
    symbol: "FICTB", interval: "day", ts, open: 10.004 + i, high: 11.006 + i, low: 9.994 + i, close: 10.555 + i, volume: 1000 + i, fetchedAt: ts,
  })) });
  const store = openResearchStore("file:" + file, context);
  try {
    const h = store.history("FICTB");
    expect(HISTORY_DEFAULT).toBe(60);
    expect(Object.keys(h)).toEqual(["symbol", "dates", "open", "high", "low", "close", "volume"]);
    expect(h.symbol).toBe("FICTB");
    for (const key of ["dates", "open", "high", "low", "close", "volume"] as const) expect(h[key]).toHaveLength(60);
    expect(h.dates.at(-1)).toBe("2026-12-04");
    expect(h.dates[0]).toBe("2026-10-06");
    expect(h.dates.every((d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d))).toBe(true);
    expect(h.open.at(-1)).toBe(309); // 10.004 + 299
    expect(h.high.at(-1)).toBe(310.01);
    expect(h.low.at(-1)).toBe(308.99);
    expect(h.close.at(-1)).toBe(309.56);
    expect(h.volume.at(-1)).toBe(1299);
    expect(store.history("FICTB", 250).dates).toHaveLength(250);
    expect(store.history("FICTB", 3).dates).toEqual(["2026-12-02", "2026-12-03", "2026-12-04"]);
    expect(() => store.history("FICTB", 251)).toThrow();
    expect(() => store.history("FICTB", 0)).toThrow();
  } finally { store.close(); }
});
it("the real stdio server negotiates MCP and advertises only four read tools", async () => {
  const [{ file }] = await db.$queryRawUnsafe<{ file: string }[]>("PRAGMA database_list");
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-mcp-test-"));
  const contextFile = path.join(dir, "context.json");
  writeFileSync(contextFile, JSON.stringify(context));
  const child = spawn(process.execPath, [path.resolve("mcp-server/index.mjs"), contextFile], {
    env: { ...process.env, DAWN_DATABASE_URL: "file:" + file }, stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "", count = 0;
  const waiting = new Map<number, (value: unknown) => void>();
  child.stdout.on("data", chunk => {
    buffer += chunk.toString();
    while (buffer.includes("\n")) {
      const i = buffer.indexOf("\n"), line = buffer.slice(0, i); buffer = buffer.slice(i + 1);
      try { const response = JSON.parse(line); waiting.get(response.id)?.(response); } catch {}
    }
  });
  child.stderr.on("data", () => {});
  const request = (method: string, params: object) => new Promise<{ result?: { tools?: { name: string }[] }; error?: unknown }>((resolve, reject) => {
    const id = ++count;
    const timer = setTimeout(() => reject(new Error("MCP test timed out")), 4000);
    waiting.set(id, value => { clearTimeout(timer); resolve(value as never); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    const init = await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.error).toBeUndefined();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const listed = await request("tools/list", {});
    expect(listed.result!.tools!.map(t => t.name).sort()).toEqual(["candidates", "history", "performance", "portfolio"]);
  } finally {
    child.stdin.end(); child.kill();
    await new Promise<void>(resolve => { if (child.exitCode !== null) resolve(); else child.once("close", () => resolve()); });
    rmSync(dir, { recursive: true, force: true });
  }
}, 10000);
