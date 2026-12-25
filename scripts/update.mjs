// Updates Dawn on this PC in one step.
//
//   npm run update
//
// It checks that updating is safe, stops the worker and the dashboard, backs up
// the database and checks the backup, gets the newest code from main, updates
// the packages, builds, updates the database, starts both again, and confirms
// they're really running.
//
// - A problem before the new code arrives: whatever was running is started
//   again, and nothing has changed.
// - A problem after that: it stops and says what failed, and what state Dawn is
//   in. It never restores a backup by itself.
// - The build comes before the database update, so a failed build leaves your
//   data as it was.
// - Everything the steps printed is in data/update.log, from the latest run.
// - The last finished update is remembered in data/updated-to. After one that
//   was interrupted, or a git pull by hand, running it again does the rest.
//
// Only Node's own modules are used, since the packages are replaced on the way.
// Windows only, like the scheduled task that runs the worker.

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

/** The step that failed, in words, with what it printed. */
class Failed extends Error {
  /** @param {string} message @param {string} [output] */
  constructor(message, output = "") {
    super(message);
    this.output = output;
  }
}

/**
 * @typedef {{ code: number, out: string }} Result
 * @typedef {object} Tools
 * @property {(file: string, args: string[]) => Promise<Result>} sh Runs a program and collects what it prints.
 * @property {(line: string) => void} say
 * @property {() => string | null} updatedTo The commit of the last finished update.
 * @property {(commit: string) => void} remember
 * @property {() => boolean} packagesMatch Whether the installed packages are the ones package-lock.json asks for.
 * @property {() => Promise<boolean>} answers Whether the dashboard answers, after giving it time to start.
 * @property {() => boolean} stopAsked Whether Ctrl+C was pressed.
 */

/**
 * The part of a failed step's output worth reading: 10 lines from the first
 * error, or the last 10. A build prints its warnings after the error.
 * @param {string} out
 */
export function gist(out) {
  const lines = out.split(/\r?\n/).filter((l) => l.trim());
  const error = lines.findIndex((l) => /(?:^\W*|: )(?:type |build |npm )?error\b|\bfailed\b/i.test(l));
  return (error >= 0 ? lines.slice(error, error + 10) : lines.slice(-10)).map((l) => "    " + l).join("\n");
}

/**
 * The whole update. Returns the exit code: 0 when Dawn is up to date and running.
 * @param {Tools} tools
 */
export async function update({ sh, say, updatedTo, remember, packagesMatch, answers, stopAsked }) {
  let stopSeen = false;
  /** Ctrl+C counts once, between steps, so no step is cut in half and starting Dawn again still works. */
  const heedCtrlC = () => {
    if (stopSeen || !stopAsked()) return;
    stopSeen = true;
    throw new Failed("You pressed Ctrl+C.");
  };
  const must = async (/** @type {string} */ problem, /** @type {string} */ file, /** @type {string[]} */ ...args) => {
    heedCtrlC();
    const r = await sh(file, args);
    if (r.code !== 0) throw new Failed(problem, r.out);
    return r.out.trim();
  };
  const ps = (/** @type {string} */ script, /** @type {string[]} */ ...args) => /** @type {const} */ (["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", `scripts/${script}.ps1`, ...args]);
  const startWorker = () => must("The worker didn't start, or didn't stay up.", ...ps("worker-task", "-Start"));
  const startDashboard = async () => {
    await must("The dashboard's window didn't open.", ...ps("dashboard", "-Start"));
    if (!(await answers())) throw new Failed("The dashboard doesn't answer. Look in its window for the reason.");
  };

  // 1. Look, without changing anything.
  let head, target, worker, dashboard;
  try {
    say("Checking that it's safe to update...");
    const branch = await must("Git couldn't read this folder.", "git", "rev-parse", "--abbrev-ref", "HEAD");
    if (branch !== "main") throw new Failed(`This folder is on "${branch}", not main. Switch to main first.`);
    const edited = await must("Git couldn't read this folder.", "git", "status", "--porcelain", "--untracked-files=no");
    if (edited) throw new Failed("Some of Dawn's files here have been edited. Commit or undo that first.", edited);
    await must("Couldn't reach GitHub.", "git", "fetch", "--quiet", "origin", "main");
    head = await must("Git couldn't read this folder.", "git", "rev-parse", "HEAD");
    target = await must("Git couldn't read this folder.", "git", "rev-parse", "origin/main");
    if ((await sh("git", ["merge-base", "--is-ancestor", head, target])).code !== 0) throw new Failed("This folder has commits that aren't on GitHub's main. Sort that out first.");
    const task = await must("Couldn't check the worker.", ...ps("worker-task"));
    if (!/^Status:\s+installed/m.test(task)) throw new Failed("The worker's scheduled task isn't set up. Run npm.cmd run worker:task -- -Install first.");
    worker = /^Worker:\s+running/m.test(task);
    const port = await must("Couldn't check the dashboard.", ...ps("dashboard"));
    if (!/^(none|dawn)\b/.test(port)) throw new Failed("Another program is using the dashboard's port. Close it first.", port);
    dashboard = port.startsWith("dawn");
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    say(`\nNot updated: ${error.message}`);
    if (error.output) say(gist(error.output));
    say("Nothing was changed.");
    return 1;
  }

  const last = updatedTo();
  if (head === target && last === target) {
    say("Dawn is already up to date. Nothing was changed.");
    if (!worker) say("The worker isn't running. Start it with npm.cmd run worker:task -- -Start");
    if (!dashboard) say("The dashboard isn't running. Start it with npm.cmd start");
    return worker && dashboard ? 0 : 1;
  }
  if (head === target) say("The newest code is already here. Finishing the update.");
  else say("New since your version:\n" + (await must("Git couldn't list the changes.", "git", "log", "--no-merges", "--format=%s", `${head}..${target}`)).replace(/^/gm, "  - "));

  // 2. Stop, back up and get the code. Until the code changes, the old version can simply start again.
  let newCode = head === target;
  let backup = "";
  /** What a failure after this point leaves behind. */
  let left = "Your database hasn't been changed.";
  let workerUp = false;
  try {
    if (worker) {
      say("Stopping the worker. It finishes its current job first, so this can take a few minutes...");
      await must("The worker didn't stop.", ...ps("worker-task", "-Stop"));
    }
    if (dashboard) {
      say("Stopping the dashboard...");
      await must("The dashboard didn't stop.", ...ps("dashboard", "-Stop"));
    }
    const installPackages = async () => {
      if (packagesMatch()) return;
      say("Installing the packages it needs...");
      await must("The packages couldn't be installed.", "npm", "ci");
    };
    // An install that was interrupted leaves nothing to make the backup with, so finish it first.
    if (newCode) await installPackages();
    say("Backing up the database, and checking the backup...");
    const tsx = "node_modules/tsx/dist/cli.mjs";
    const made = await must("The backup failed.", process.execPath, tsx, "scripts/backup.ts");
    backup = /^Backed up to (.+)$/m.exec(made)?.[1].trim() ?? "";
    if (!backup) throw new Failed("The backup didn't say where it went.", made);
    const checked = await must("The backup couldn't be read back.", process.execPath, tsx, "scripts/backup.ts", "verify");
    if (!checked.includes(path.win32.basename(backup))) throw new Failed("The check read a different backup.", checked);
    if (!newCode) {
      say("Getting the new code...");
      await must("Git couldn't move to the new code.", "git", "merge", "--ff-only", "--quiet", target);
      newCode = true;
    }

    // 3. Build it, then update the database.
    await installPackages();
    say("Building. This can take a minute...");
    const prisma = "node_modules/prisma/build/index.js";
    await must("Dawn's database code couldn't be made.", process.execPath, prisma, "generate");
    await must("The build failed.", process.execPath, "node_modules/next/dist/bin/next", "build");
    heedCtrlC(); // before saying the database may have changed
    say("Updating the database...");
    left = "Your database may be partly updated.";
    await must("The database update failed.", process.execPath, prisma, "migrate", "deploy");
    left = "The new version is installed, and your database is updated.";

    // 4. Start both, even if one fails: Today says what's wrong with the worker.
    say("Starting the worker, and checking that it stays up...");
    /** @type {unknown} */
    let problem = null;
    try {
      await startWorker();
      workerUp = true;
    } catch (error) {
      problem = error;
    }
    say("Starting the dashboard in its own window...");
    await startDashboard();
    if (problem) throw problem;
  } catch (error) {
    const failed = error instanceof Failed ? error : new Failed(error instanceof Error ? error.message : String(error));
    say(`\nThe update stopped: ${failed.message}`);
    if (failed.output) say(gist(failed.output));
    if (newCode) {
      say(`\n${left}`);
      say(workerUp ? "The worker is running." : "The worker is OFF, so prices aren't being fetched.");
      if (backup) say(`Your backup from before: ${backup}`);
      say("Run npm.cmd run update again to retry. If it stops at the same place, don't restore anything yet: ask for help with the lines above and data\\update.log.");
      return 1;
    }
    say("\nThe new version wasn't installed. Starting your old one again...");
    let back = true;
    for (const [name, was, start] of /** @type {const} */ ([["worker", worker, startWorker], ["dashboard", dashboard, startDashboard]])) {
      if (!was) continue;
      try {
        await start();
      } catch (e) {
        back = false;
        say(`The ${name} is OFF: ${e instanceof Error ? e.message : e}`);
        if (e instanceof Failed && e.output) say(gist(e.output));
      }
    }
    if (back) say("Dawn is as it was before.");
    return 1;
  }

  remember(target);
  say(`\nDone. Dawn is up to date (${target.slice(0, 7)}) and running.`);
  say("  Worker:    running");
  say("  Dashboard: http://127.0.0.1:3000, in its own window. Keep that window open.");
  say(`  Backup from before the update: ${backup}`);
  return 0;
}

/**
 * The environment for every step: the settings come from .env, as they do for
 * the scheduled task, never from a window where they were changed for a test.
 * @param {NodeJS.ProcessEnv} env
 * @returns {NodeJS.ProcessEnv}
 */
export function cleanEnv(env) {
  const own = /^(DATABASE_URL|NODE_ENV|PORT|DAWN_.*|GIT_.*)$/i;
  return { ...Object.fromEntries(Object.entries(env).filter(([name]) => !own.test(name))), GIT_TERMINAL_PROMPT: "0" };
}

/**
 * Whether the installed packages are the ones package-lock.json asks for. npm
 * writes what it installed to node_modules/.package-lock.json when it finishes.
 * @param {string} repo
 */
export function packagesMatch(repo) {
  try {
    const read = (/** @type {string} */ file) => /** @type {Record<string, { version?: string, integrity?: string, optional?: boolean }>} */ (JSON.parse(readFileSync(path.join(repo, file), "utf8")).packages);
    const wanted = read("package-lock.json");
    const installed = read("node_modules/.package-lock.json");
    delete wanted[""]; // Dawn itself
    const same = (/** @type {string} */ name) => wanted[name]?.version === installed[name].version && wanted[name].integrity === installed[name].integrity;
    // An optional package can be missing: most are for other systems.
    return Object.keys(installed).every(same) && Object.keys(wanted).every((name) => name in installed || wanted[name].optional === true);
  } catch {
    return false;
  }
}

/** Whether this process id is still in use. */
const alive = (/** @type {number} */ pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Takes data/update.lock, so two updates can't run at once. A lock whose
 * process is gone is taken over.
 * @param {string} file
 */
export function takeLock(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return true;
    } catch {
      const pid = Number(readFileSync(file, "utf8"));
      if (Number.isInteger(pid) && pid > 0 && alive(pid)) return false;
      rmSync(file, { force: true });
    }
  }
  return false;
}

/**
 * Runs a program without a window to answer questions in, and collects its output.
 * @param {string} cwd @param {NodeJS.ProcessEnv} env @param {(text: string) => void} [record] Gets each command and its output.
 * @returns {Tools["sh"]}
 */
export function shell(cwd, env, record = () => {}) {
  return (file, args) => new Promise((resolve) => {
    // npm is a .cmd file on Windows, which can't be started directly: run its own script with Node instead.
    const npm = process.env.npm_execpath;
    const [program, rest] = file === "npm" && npm ? [process.execPath, [npm, ...args]] : [file, args];
    const child = spawn(program, rest, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    const keep = (/** @type {Buffer} */ chunk) => { out = (out + chunk).slice(-200_000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    /** @param {number} code */
    const done = (code) => {
      out = stripVTControlCharacters(out); // colors
      record(`> ${[file, ...args].join(" ")}\n${out.trim()}\n(exit code ${code})\n\n`);
      resolve({ code, out });
    };
    child.on("error", (error) => { out += `\n${error.message}`; done(1); });
    // "exit", not "close": a window it opened can hold the output open.
    child.on("exit", (code) => setImmediate(() => done(code ?? 1)));
  });
}

/** @param {string} url @param {number} seconds */
export async function waitForPage(url, seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) {
    try {
      const page = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (page.ok && (await page.text()).includes("Dawn")) return true;
    } catch {
      // Not up yet.
    }
  }
  return false;
}

async function main() {
  if (process.platform !== "win32") throw new Error("npm run update is for the Windows PC that runs Dawn.");
  if (!process.env.npm_execpath) throw new Error("Run this as: npm.cmd run update");
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const lock = path.join(repo, "data", "update.lock");
  const mark = path.join(repo, "data", "updated-to");
  if (!takeLock(lock)) throw new Error("Another update is running.");
  process.on("exit", () => rmSync(lock, { force: true }));
  let stopped = false;
  process.on("SIGINT", () => {
    if (!stopped) console.log("\nStopping after this step...");
    stopped = true;
  });
  const log = path.join(repo, "data", "update.log");
  writeFileSync(log, "");
  process.exitCode = await update({
    sh: shell(repo, cleanEnv(process.env), (text) => appendFileSync(log, text)),
    say: (line) => console.log(line),
    updatedTo: () => {
      try {
        const commit = readFileSync(mark, "utf8").trim();
        return /^[0-9a-f]{40,64}$/.test(commit) ? commit : null;
      } catch {
        return null;
      }
    },
    remember: (commit) => writeFileSync(mark, commit + "\n"),
    packagesMatch: () => packagesMatch(repo),
    stopAsked: () => stopped,
    answers: () => waitForPage("http://127.0.0.1:3000/", 60),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
