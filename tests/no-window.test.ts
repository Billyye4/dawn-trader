// The worker runs in a hidden window. If that window closes but the worker
// lives on, Windows refuses to start any program that would share it, so every
// price fetch failed (2026-12-27) while the worker still looked fine. Programs
// started with windowsHide get a hidden window of their own.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

/** STATUS_DLL_INIT_FAILED: a program without a window to run in. */
const NO_WINDOW = 0xc0000142;

it.skipIf(process.platform !== "win32")("the worker can still fetch prices, run the agent, show alerts and send orders once its window is gone", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dawn-window-"));
  try {
    writeFileSync(path.join(dir, "scenario.json"), JSON.stringify({ calls: [{ tool_name: "mcp__robinhood-trading__get_equity_quotes", tool_input: { symbols: ["AAA"] }, tool_response: { data: { results: [] } } }] }));
    // Started the way the scheduled task starts the worker, with the fixture in its place.
    const window = spawn(path.join(process.env.SystemRoot!, "System32", "conhost.exe"), ["--headless", "powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", path.resolve("scripts/worker-service.ps1"), "-Repo", process.cwd(), "-Node", process.execPath, "-LogDir", dir, "-Script", "--import tsx tests/fixtures/no-window.ts"],
    { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env: { ...process.env, NO_WINDOW_DIR: dir, FAKE_CLAUDE_SCENARIO: path.join(dir, "scenario.json"), DATABASE_URL: `file:${path.join(dir, "dawn.db")}` } });
    const exists = (name: string) => vi.waitFor(() => { if (!existsSync(path.join(dir, name))) throw new Error(`no ${name}`); }, { timeout: 40_000, interval: 100 });
    await exists("ready");
    const gone = new Promise((done) => window.once("exit", done));
    window.kill();
    await gone;
    writeFileSync(path.join(dir, "go"), "");
    await exists("results.json");
    expect(JSON.parse(readFileSync(path.join(dir, "results.json"), "utf8"))).toEqual({
      plain: NO_WINDOW, prices: 1, agent: true, alert: true, orders: "order process ended (exit code 0), starting it again",
    });
    // Its lines still reach the worker's log.
    expect(readFileSync(path.join(dir, "worker.log"), "utf8")).toContain("orders: this database has no broker");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}, 90_000);

describe("every program the worker starts", () => {
  const files = ["src", "worker"].flatMap((dir) => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f)).map((f) => path.join(dir, f)));
  const starters = files.filter((f) => readFileSync(f, "utf8").includes('"node:child_process"') || readFileSync(f, "utf8").includes('"child_process"'));

  it("is started from a file this test knows, so a new one gets checked too", () => {
    expect(starters.map((f) => f.replaceAll("\\", "/")).sort()).toEqual(["src/lib/agent/cli.ts", "src/lib/alerts/toast.ts", "src/lib/broker/cli-bridge.ts", "src/lib/execution/process.ts"]);
  });
  it.each(starters)("%s hides its window", (file) => {
    const source = readFileSync(file, "utf8");
    expect(source.match(/windowsHide: true/g)).toHaveLength(1);
    expect(source.match(/(?<![.\w])(?:spawn|fork|exec|execFile|spawnSync|execSync|execFileSync)\((?!env)/g)).toHaveLength(1);
    expect(source).not.toMatch(/stdio:[^\n]*"inherit"/); // Windows would ignore windowsHide
  });
});
