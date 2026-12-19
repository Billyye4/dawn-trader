// Build the managed-settings lock file.
//
//   npm run lock:managed
//
// Writes data/managed-settings.json (git-ignored), denying every Robinhood tool
// Dawn never uses (LOCKED_TOOLS in src/lib/broker/tools.ts), checks it, and
// prints the two admin PowerShell commands that install it. This script never
// writes to Program Files itself: installing needs an administrator, and that
// step stays yours.
//
// Rerun it, and reinstall, whenever the probe says the lock is out of date.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildManagedSettings, checkManagedLock, MANAGED_SETTINGS_PATH } from "../src/lib/broker/managed-lock";

const out = path.resolve("data/managed-settings.json");
const text = `${JSON.stringify(buildManagedSettings(), null, 2)}\n`;

// A file Claude Code can't parse stops every session from starting, so check
// the result before anyone copies it.
const check = checkManagedLock(text);
if (check.state !== "ok") {
  console.error(`The generated file failed its own check (${check.state}). Nothing was written.`);
  process.exit(1);
}

mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, text);
console.log(`Wrote ${path.relative(process.cwd(), out)}: denies ${check.locked} Robinhood tools Dawn never uses.`);
console.log("Dawn's read tools and its equity order tools are not in it.");

if (existsSync(MANAGED_SETTINGS_PATH)) {
  const installed = checkManagedLock(readFileSync(MANAGED_SETTINGS_PATH, "utf8"));
  const current = readFileSync(MANAGED_SETTINGS_PATH, "utf8").trim() === text.trim();
  if (current) {
    console.log(`\nThe installed lock (${MANAGED_SETTINGS_PATH}) already matches. Nothing to do.`);
    process.exit(0);
  }
  console.log(`\nA managed-settings file already exists (${installed.state}).`);
  console.log("If it holds anything besides this lock, merge by hand instead of replacing it.");
}

const dir = path.dirname(MANAGED_SETTINGS_PATH);
console.log(`
To install, open PowerShell as administrator and run:

  New-Item -ItemType Directory -Force "${dir}"
  Copy-Item "${out}" "${MANAGED_SETTINGS_PATH}"

Then run \`npm.cmd run probe:robinhood\`, which checks that the lock works.
To remove it later, as administrator: Remove-Item "${MANAGED_SETTINGS_PATH}"`);
