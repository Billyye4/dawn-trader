// Stands in for the worker in tests/no-window.test.ts. Once the window it was
// started in is gone, it starts every kind of program the worker starts, with
// fakes in place of Claude, and writes down how each went.

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { checkAgentCli } from "@/lib/agent/cli";
import { showToast } from "@/lib/alerts/toast";
import { bridgeRead } from "@/lib/broker/cli-bridge";
import { startOrderProcess } from "@/lib/execution/process";

const dir = process.env.NO_WINDOW_DIR!;
const fake = (name: string) => [process.execPath, path.resolve("tests/fixtures", name)];
const attempt = async (run: () => Promise<unknown>) => { try { return await run(); } catch (error) { return String(error); } };

async function main() {
  writeFileSync(path.join(dir, "ready"), "");
  for (let i = 0; i < 300 && !existsSync(path.join(dir, "go")); i++) await wait(100);
  const results = {
    // Without windowsHide: shows that the window is really gone.
    plain: spawnSync(process.execPath, ["-e", ""]).status,
    prices: await attempt(async () => (await bridgeRead([{ tool: "get_equity_quotes", input: { symbols: ["AAA"] } }], { command: fake("fake-claude.mjs") })).results.length),
    agent: await attempt(async () => (await checkAgentCli(process.env.DATABASE_URL!, fake("fake-agent.mjs"))).ok),
    alert: await attempt(async () => (await showToast({ title: "Dawn: test", body: "Test." }, { command: process.execPath, args: ["-e", ""] })).shown),
    orders: await attempt(() => new Promise((done) => {
      const loop = startOrderProcess((line) => { done(line); void loop.stop(); });
    })),
  };
  writeFileSync(path.join(dir, "results.json"), JSON.stringify(results));
}

void main().then(() => process.exit(0));
