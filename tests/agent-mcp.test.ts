import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { testDb } from "./helpers/db";
import { openResearchStore } from "../mcp-server/store.mjs";
const { db, close } = testDb();
afterAll(close);
const context = { candidates: [{ symbol: "FICTA" }], sessionDate: "2026-12-05", asOf: "2026-12-06T02:00:00Z" };

it("confines history to survivors and completed ET dates, and SQLite refuses writes", async () => {
  const [{ file }] = await db.$queryRawUnsafe<{ file: string }[]>("PRAGMA database_list");
  await db.symbol.create({ data: { symbol: "FICTA" } });
  await db.bar.createMany({ data: ["2026-12-04", "2026-12-05"].map(date => ({
    symbol: "FICTA", interval: "day", ts: new Date(date), open: 100, high: 100, low: 100, close: 100, volume: 1, fetchedAt: new Date(date),
  })) });
  const store = openResearchStore("file:" + file, context);
  try {
    expect(store.history("FICTA")).toHaveLength(1);
    expect(() => store.history("NOTALLOWED")).toThrow();
    expect(() => store.history("FICTA", 251)).toThrow();
    expect(() => store.assertReadOnly()).toThrow();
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
