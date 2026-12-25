// `npm run update` (scripts/update.mjs). A made-up PC stands in for git, npm,
// Windows and the database, so every step can fail in turn. The PowerShell
// scripts it calls are tested in worker-task.test.ts and dashboard-window.test.ts.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanEnv, gist, packagesMatch, shell, takeLock, update, waitForPage } from "../scripts/update.mjs";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const BACKUP = "C:\\Dawn data\\backups\\dawn\\dawn-2026-12-24-193000.db";

/** What each command is, by the words in it. The first match wins. */
const STEPS: [string, RegExp][] = [
  ["branch", /^git rev-parse --abbrev-ref/],
  ["edited", /^git status/],
  ["fetch", /^git fetch/],
  ["head", /^git rev-parse HEAD/],
  ["target", /^git rev-parse origin\/main/],
  ["ancestor", /^git merge-base --is-ancestor/],
  ["log", /^git log/],
  ["merge", /^git merge --ff-only/],
  ["install", /^npm ci$/],
  ["verify", /scripts\/backup\.ts verify$/],
  ["backup", /scripts\/backup\.ts$/],
  ["generate", /prisma\/build\/index\.js generate$/],
  ["build", /next build$/],
  ["migrate", /prisma\/build\/index\.js migrate deploy$/],
  ["worker stop", /worker-task\.ps1 -Stop$/],
  ["worker start", /worker-task\.ps1 -Start$/],
  ["worker?", /worker-task\.ps1$/],
  ["dashboard stop", /dashboard\.ps1 -Stop$/],
  ["dashboard start", /dashboard\.ps1 -Start$/],
  ["dashboard?", /dashboard\.ps1$/],
];
const LOOKS = ["branch", "edited", "fetch", "head", "target", "ancestor", "worker?", "dashboard?", "log"];

/** A PC running the old version, with a new one on GitHub. */
function pc(change: Partial<ReturnType<typeof state>> = {}) {
  return { ...state(), ...change };
}
const state = () => ({
  branch: "main", edited: "", head: OLD, target: NEW, last: OLD as string | null,
  worker: true, dashboard: true, port: "", task: "installed, Running",
  packages: true, answers: true, backupSays: `Backed up to ${BACKUP}`, verifySays: `OK ${path.win32.basename(BACKUP)}: restored and read back`,
  /** Steps that fail, with how many times (Infinity: always). */
  fail: {} as Record<string, number>,
  /** Ctrl+C is pressed during this step. */
  ctrlC: "",
});

async function run(p: ReturnType<typeof state>) {
  const did: string[] = [];
  const said: string[] = [];
  let pressed = false;
  const code = await update({
    say: (line: string) => said.push(line),
    updatedTo: () => p.last,
    remember: (commit: string) => { did.push("remember"); p.last = commit; },
    packagesMatch: () => p.packages,
    answers: async () => p.dashboard && p.answers,
    stopAsked: () => pressed,
    sh: async (file: string, args: string[]) => {
      const line = [file, ...args].join(" ").replaceAll("\\", "/");
      const step = STEPS.find(([, pattern]) => pattern.test(line))?.[0];
      if (!step) throw new Error(`Unexpected command: ${line}`);
      if (!LOOKS.includes(step)) did.push(step);
      if (p.ctrlC === step) pressed = true;
      if (p.fail[step] > 0) {
        p.fail[step]--;
        return { code: 1, out: `${step} went wrong\n` };
      }
      const ok = (out = "") => ({ code: 0, out: out + "\n" });
      switch (step) {
        case "branch": return ok(p.branch);
        case "edited": return ok(p.edited);
        case "head": return ok(p.head);
        case "target": return ok(p.target);
        case "log": return ok("A made-up change\nAnother one");
        case "worker?": return ok(`Task:      'Dawn worker'\nStatus:    ${p.task}\nWorker:    ${p.worker ? "running (pid 12)" : "not running"}`);
        case "dashboard?": return ok(p.port || (p.dashboard ? "dawn 34" : "none"));
        case "worker stop": p.worker = false; return ok();
        case "worker start": p.worker = true; return ok();
        case "dashboard stop": p.dashboard = false; return ok();
        case "dashboard start": p.dashboard = true; return ok();
        case "merge": p.head = p.target; return ok();
        case "install": p.packages = true; return ok();
        case "backup": return ok(p.backupSays);
        case "verify": return ok(p.verifySays);
        default: return ok();
      }
    },
  });
  return { code, did, text: said.join("\n") };
}

const FULL = ["worker stop", "dashboard stop", "backup", "verify", "merge", "generate", "build", "migrate", "worker start", "dashboard start", "remember"];

describe("an update that works", () => {
  it("does every step in order: stop, back up, get the code, build, update the database, start", async () => {
    const p = pc();
    const r = await run(p);
    expect(r.did).toEqual(FULL);
    expect(r.code).toBe(0);
    expect(p).toMatchObject({ head: NEW, last: NEW, worker: true, dashboard: true });
    expect(r.text).toContain("New since your version:\n  - A made-up change\n  - Another one\n");
    expect(r.text).toContain("Done. Dawn is up to date (bbbbbbb) and running.");
    expect(r.text).toContain(BACKUP);
  });

  it("installs packages only when they changed, after the new code and before the build", async () => {
    const r = await run(pc({ packages: false }));
    expect(r.did).toEqual(FULL.flatMap((s) => (s === "merge" ? [s, "install"] : [s])));
  });

  it.each([[false, false], [true, false], [false, true]])("starts both when the worker was %s and the dashboard %s, and only stops what ran", async (worker, dashboard) => {
    const p = pc({ worker, dashboard });
    const r = await run(p);
    expect(r.code).toBe(0);
    expect(r.did.includes("worker stop")).toBe(worker);
    expect(r.did.includes("dashboard stop")).toBe(dashboard);
    expect(p).toMatchObject({ worker: true, dashboard: true });
  });

  it.each([null, OLD])("finishes after a git pull by hand (last finished update: %s)", async (last) => {
    const r = await run(pc({ head: NEW, last }));
    expect(r.did).toEqual(FULL.filter((s) => s !== "merge"));
    expect(r.code).toBe(0);
    expect(r.text).toContain("The newest code is already here. Finishing the update.");
  });
});

describe("nothing to do", () => {
  it("says so and changes nothing", async () => {
    const r = await run(pc({ head: NEW, last: NEW }));
    expect(r).toMatchObject({ code: 0, did: [] });
    expect(r.text).toContain("already up to date");
    expect(r.text).not.toContain("isn't running");
  });

  it("points out a worker or dashboard that's off, without starting it", async () => {
    const r = await run(pc({ head: NEW, last: NEW, worker: false, dashboard: false }));
    expect(r).toMatchObject({ code: 1, did: [] });
    expect(r.text).toContain("The worker isn't running.");
    expect(r.text).toContain("The dashboard isn't running.");
  });
});

describe("refusing to start", () => {
  it.each([
    ["another branch", pc({ branch: "charts" }), 'on "charts", not main'],
    ["edited files", pc({ edited: " M src/app/page.tsx" }), "src/app/page.tsx"],
    ["no internet", pc({ fail: { fetch: 1 } }), "Couldn't reach GitHub."],
    ["commits GitHub doesn't have", pc({ fail: { ancestor: 1 } }), "aren't on GitHub's main"],
    ["no scheduled task", pc({ task: "not installed. Run npm run worker:task -- -Install to set it up." }), "scheduled task isn't set up"],
    ["another program on the port", pc({ port: "other 99 python.exe" }), "python.exe"],
    ["a port check that says nothing it knows", pc({ port: "dawnish 1" }), "Another program"],
    ["a worker check that fails", pc({ fail: { "worker?": 1 } }), "Couldn't check the worker."],
  ])("%s: nothing is touched", async (_, p, says) => {
    const before = { ...p };
    const r = await run(p);
    expect(r).toMatchObject({ code: 1, did: [] });
    expect(r.text).toContain("Not updated:");
    expect(r.text).toContain(says);
    expect(r.text).toContain("Nothing was changed.");
    expect(p).toMatchObject({ worker: before.worker, dashboard: before.dashboard, head: before.head, last: before.last });
  });
});

describe("a failure before the new code arrives", () => {
  it.each(["worker stop", "dashboard stop", "backup", "verify", "merge"])("%s: Dawn is started again on the old version", async (step) => {
    const p = pc({ fail: { [step]: 1 } });
    const r = await run(p);
    expect(r.code).toBe(1);
    expect(p).toMatchObject({ head: OLD, last: OLD, worker: true, dashboard: true });
    expect(r.did).not.toContain("migrate");
    expect(r.did).not.toContain("build");
    expect(r.text).toContain(`${step} went wrong`);
    expect(r.text).toContain("Dawn is as it was before.");
  });

  it("starts only what was running", async () => {
    const p = pc({ worker: false, fail: { backup: 1 } });
    const r = await run(p);
    expect(p).toMatchObject({ worker: false, dashboard: true });
    expect(r.did).not.toContain("worker start");
  });

  it("a backup that names no file, or a check of a different one, isn't trusted", async () => {
    for (const p of [pc({ backupSays: "Hello" }), pc({ verifySays: "OK dawn-2026-12-01.db: restored" })]) {
      const r = await run(p);
      expect(r.code).toBe(1);
      expect(r.did).not.toContain("merge");
      expect(p.head).toBe(OLD);
    }
  });

  it("says which part is off when the old version doesn't come back, and still starts the other", async () => {
    const p = pc({ fail: { backup: 1, "worker start": 1 } });
    const r = await run(p);
    expect(p).toMatchObject({ worker: false, dashboard: true });
    expect(r.text).toContain("The worker is OFF");
    expect(r.text).not.toContain("Dawn is as it was before.");
  });
});

describe("a failure after the new code arrived", () => {
  it.each([
    ["install", "hasn't been changed"], ["generate", "hasn't been changed"], ["build", "hasn't been changed"],
    ["migrate", "may be partly updated"],
  ])("%s: it stops, starts nothing, and says the database %s", async (step, database) => {
    const p = pc({ packages: false, fail: { [step]: 1 } });
    const r = await run(p);
    expect(r.code).toBe(1);
    expect(r.did.at(-1)).toBe(step);
    expect(p).toMatchObject({ worker: false, dashboard: false, last: OLD });
    expect(r.text).toContain(`${step} went wrong`);
    expect(r.text).toContain(`Your database ${database}`);
    expect(r.text).toContain("The worker is OFF");
    expect(r.text).toContain(BACKUP);
  });

  it("a worker that doesn't stay up: the dashboard still opens, and the update isn't counted as finished", async () => {
    const p = pc({ fail: { "worker start": 1 } });
    const r = await run(p);
    expect(r.code).toBe(1);
    expect(p).toMatchObject({ dashboard: true, worker: false, last: OLD });
    expect(r.text).toContain("your database is updated");
    expect(r.text).toContain("The worker is OFF");
    expect(r.text).not.toContain("Done.");
  });

  it("a dashboard that doesn't answer: says so, and that the worker is running", async () => {
    const p = pc({ answers: false });
    const r = await run(p);
    expect(r.code).toBe(1);
    expect(p.last).toBe(OLD);
    expect(r.text).toContain("doesn't answer");
    expect(r.text).toContain("The worker is running.");
  });

  it.each(["install", "generate", "build", "migrate", "worker start", "dashboard start"])("running it again after %s failed finishes the update", async (step) => {
    const p = pc({ packages: false, fail: { [step]: 1 } });
    expect((await run(p)).code).toBe(1);
    const again = await run(p);
    expect(again.code).toBe(0);
    expect(again.did).toContain("migrate");
    expect(p).toMatchObject({ head: NEW, last: NEW, worker: true, dashboard: true });
  });

  it("after an interrupted install, it installs before the backup, which needs the packages", async () => {
    const p = pc({ packages: false, fail: { install: 1 } });
    await run(p);
    const again = await run(p);
    expect(again.did.slice(0, 3)).toEqual(["install", "backup", "verify"]);
    expect(again.did.filter((s) => s === "install")).toHaveLength(1);
  });

  it("never restores a backup or moves the code back", async () => {
    const r = await run(pc({ fail: { migrate: 1 } }));
    expect(r.did).toEqual(FULL.slice(0, FULL.indexOf("migrate") + 1));
  });
});

describe("Ctrl+C", () => {
  it("before the new code: the current step finishes and Dawn starts again", async () => {
    const p = pc({ ctrlC: "backup" });
    const r = await run(p);
    expect(r.did).toEqual(["worker stop", "dashboard stop", "backup", "worker start", "dashboard start"]);
    expect(r.text).toContain("You pressed Ctrl+C.");
    expect(p).toMatchObject({ head: OLD, worker: true, dashboard: true });
  });

  it("after the new code: it stops between steps", async () => {
    const r = await run(pc({ ctrlC: "build" }));
    expect(r.code).toBe(1);
    expect(r.did.at(-1)).toBe("build");
    expect(r.text).toContain("Your database hasn't been changed.");
  });
});

describe("what it shows of a failed step", () => {
  const many = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`);
  const shown = (lines: string[]) => gist(lines.join("\r\n")).split("\n").map((l) => l.trim());

  it("the last 10 lines, without the empty ones", () => {
    expect(shown([...many(20, "line"), "", "  "])).toEqual(many(20, "line").slice(10));
    expect(gist("")).toBe("");
  });

  it.each(["src/page.tsx(1,54): error TS2304: Cannot find name 'missing'.", "Type error: Cannot find name 'missing'.", "> Build error occurred", "npm error code EPERM", "Error: P3018", "Failed to type check.", "Database migration failed"])("from the error on, though warnings follow it: %s", (error) => {
    const r = shown([...many(5, "step"), error, "the reason", ...many(40, "warning")]);
    expect(r).toHaveLength(10);
    expect(r.slice(0, 2)).toEqual([error, "the reason"]);
  });
});

describe("the parts that touch this computer", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "dawn-update-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("settings come from .env, never from the window it runs in", () => {
    const env = cleanEnv({ PATH: "p", Path: "q", DATABASE_URL: "file:./data/demo.db", DAWN_PROVIDER: "fake", dawn_demo: "1", NODE_ENV: "production", PORT: "3999", GIT_DIR: "x", APPDATA: "z", PORTAL: "keep", NODE_ENVS: "keep" });
    expect(env).toEqual({ PATH: "p", Path: "q", APPDATA: "z", PORTAL: "keep", NODE_ENVS: "keep", GIT_TERMINAL_PROMPT: "0" });
  });

  it("only one update runs at a time, and a lock left by one that's gone is taken over", () => {
    const lock = path.join(dir, "data", "update.lock");
    expect(takeLock(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(String(process.pid));
    expect(takeLock(lock)).toBe(false);
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    for (const old of [String(gone), "", "nonsense", "-1"]) {
      writeFileSync(lock, old);
      expect(takeLock(lock)).toBe(true);
    }
  });

  describe("whether the packages match", () => {
    type Lock = Record<string, { version?: string; integrity?: string; optional?: boolean }>;
    const files = (wanted: Lock, installed: Lock | null) => {
      mkdirSync(path.join(dir, "node_modules"), { recursive: true });
      writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ packages: { "": { version: "0.5.1" }, ...wanted } }));
      if (installed) writeFileSync(path.join(dir, "node_modules", ".package-lock.json"), JSON.stringify({ packages: installed }));
      return packagesMatch(dir);
    };
    const a = { "node_modules/a": { version: "1.0.0", integrity: "x" } };
    it("yes when they're the same", () => expect(files(a, a)).toBe(true));
    it("yes when only an optional one is missing", () => expect(files({ ...a, "node_modules/mac": { version: "1.0.0", optional: true } }, a)).toBe(true));
    it("no for another version", () => expect(files(a, { "node_modules/a": { version: "1.0.1", integrity: "x" } })).toBe(false));
    it("no for the same version with other contents", () => expect(files(a, { "node_modules/a": { version: "1.0.0", integrity: "y" } })).toBe(false));
    it("no when one is missing", () => expect(files({ ...a, "node_modules/b": { version: "1.0.0" } }, a)).toBe(false));
    it("no when there's one too many", () => expect(files(a, { ...a, "node_modules/b": { version: "1.0.0" } })).toBe(false));
    it("no when the install never finished", () => expect(files(a, null)).toBe(false));
    it("no when the record can't be read", () => {
      files(a, a);
      writeFileSync(path.join(dir, "node_modules", ".package-lock.json"), "{");
      expect(packagesMatch(dir)).toBe(false);
    });
  });

  it("collects what a program prints, and its exit code", async () => {
    let recorded = "";
    const sh = shell(dir, process.env, (text) => { recorded += text; });
    expect(await sh(process.execPath, ["-e", "console.log('\\x1b[31mout\\x1b[0m'); console.error('err'); process.exitCode = 3"])).toEqual({ code: 3, out: expect.stringMatching(/^(out\nerr|err\nout)\n$/) });
    expect(await sh(path.join(dir, "missing.exe"), [])).toMatchObject({ code: 1, out: expect.stringContaining("ENOENT") });
    expect(recorded).toMatch(/^> .*node.*\n[\s\S]*\(exit code 3\)\n\n> .*missing\.exe\n[\s\S]*ENOENT[\s\S]*\(exit code 1\)\n\n$/);
  });

  it("the dashboard answers only when the page is Dawn's and has no error", async () => {
    let status = 200;
    let body = "<title>Dawn</title>";
    const server = createServer((_, res) => { res.statusCode = status; res.end(body); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      expect(await waitForPage(url, 2)).toBe(true);
      status = 500;
      expect(await waitForPage(url, 0.1)).toBe(false);
      status = 200;
      body = "Something else";
      expect(await waitForPage(url, 0.1)).toBe(false);
    } finally {
      server.close();
    }
    expect(await waitForPage(url, 0.1)).toBe(false);
  });

  it("importing the script updates nothing, and it uses only Node's own modules", () => {
    const source = readFileSync("scripts/update.mjs", "utf8");
    const imports = [...source.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(3);
    for (const name of imports) expect(name).toMatch(/^node:/);
  });
});
