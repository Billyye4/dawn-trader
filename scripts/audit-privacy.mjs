// Privacy audit: checks that nothing private is visible to other people, in git
// history or anywhere GitHub shows outside git.
//
//   npm run audit:privacy
//
// 1. Every commit on every branch and tag, after fetching GitHub's, with the same
//    rules as check-sensitive (secrets, personal details, real account data).
// 2. Text on GitHub: the repo description, PR and issue titles and bodies,
//    comments, reviews, commit comments, and releases and their asset names.
// 3. GitHub's own findings: secret-scanning alerts, CI artifacts (anyone signed
//    in can download them from a public repo), and whether a wiki exists.
// 4. Files that git tracks but should never: env files, databases, data/, keys.
//
// Needs the gh CLI, signed in. Findings say where, never the value.

import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findProblems, personalTerms, readExtraTerms, readLocalData, skippedNote } from "./check-sensitive.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "pipe"] });
const gh = (endpoint) => JSON.parse(run("gh", ["api", "--paginate", "--slurp", endpoint])).flat();

let failed = 0;
const report = (ok, label, detail) => {
  if (!ok) failed++;
  console.log(`${ok ? "OK  " : "FAIL"}  ${label}${detail ? `: ${detail}` : ""}`);
};

const remote = run("gh", ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]).trim();
let gitEmail = "";
try {
  gitEmail = run("git", ["config", "user.email"]).trim();
} catch {
  // no email configured
}
const personal = personalTerms({ home: os.homedir(), username: os.userInfo().username, gitEmail, extra: readExtraTerms(root) });
const { identifiers, amounts } = readLocalData(root);
console.log(`Auditing ${remote}; comparing against ${identifiers.size} local identifiers and ${amounts.length} portfolio amounts.\n`);

// 1. All history, every ref, including GitHub's.
run("git", ["fetch", "--quiet", "--all", "--prune", "--tags"]);
let history = "";
try {
  const out = run("node", [path.join(root, "scripts", "check-sensitive.mjs"), "--all"]).trim();
  history = out;
  report(true, "git history, every branch and tag", out.replace(/^check-sensitive: OK /, ""));
} catch (err) {
  history = String(err.stderr ?? err.message).trim();
  report(false, "git history, every branch and tag", `\n${history}`);
}

// 2. GitHub text outside git. Every figure counts here, however old the text.
const lines = [];
const add = (where, text) => {
  if (text) String(text).split(/\r?\n/).forEach((t, i) => lines.push({ file: where, line: i + 1, text: t }));
};
const meta = JSON.parse(run("gh", ["api", `repos/${remote}`]));
add("repo description", meta.description);
add("repo homepage", meta.homepage);
add("repo topics", (meta.topics ?? []).join(" "));
const pulls = gh(`repos/${remote}/pulls?state=all&per_page=100`);
for (const p of pulls) {
  add(`PR #${p.number} title`, p.title);
  add(`PR #${p.number} body`, p.body);
  for (const r of gh(`repos/${remote}/pulls/${p.number}/reviews?per_page=100`)) add(`PR #${p.number} review`, r.body);
}
const issues = gh(`repos/${remote}/issues?state=all&per_page=100`).filter((i) => !i.pull_request);
for (const i of issues) {
  add(`issue #${i.number} title`, i.title);
  add(`issue #${i.number} body`, i.body);
}
for (const c of gh(`repos/${remote}/issues/comments?per_page=100`)) add(`comment ${c.html_url.split("/").slice(-2).join("/")}`, c.body);
for (const c of gh(`repos/${remote}/pulls/comments?per_page=100`)) add(`review comment on ${c.path}`, c.body);
for (const c of gh(`repos/${remote}/comments?per_page=100`)) add(`commit comment ${c.commit_id.slice(0, 7)}`, c.body);
const releases = gh(`repos/${remote}/releases?per_page=100`);
for (const r of releases) {
  add(`release ${r.tag_name} name`, r.name);
  add(`release ${r.tag_name} body`, r.body);
  for (const a of r.assets ?? []) add(`release ${r.tag_name} asset`, a.name);
}
const textProblems = findProblems({ files: [], lines, personal, identifiers, amounts });
report(
  textProblems.length === 0,
  "GitHub text",
  `${pulls.length} PRs, ${issues.length} issues, ${releases.length} releases, ${lines.length} lines` +
    textProblems.map((p) => `\n      ${p.file}:${p.line}  ${p.why}`).join(""),
);

// 3. GitHub's own findings.
try {
  const alerts = gh(`repos/${remote}/secret-scanning/alerts?state=open&per_page=100`);
  report(alerts.length === 0, "secret-scanning alerts", `${alerts.length} open`);
} catch {
  report(true, "secret-scanning alerts", "not available for this repo");
}
const artifacts = gh(`repos/${remote}/actions/artifacts?per_page=100`).flatMap((page) => page.artifacts ?? page);
const names = [...new Set(artifacts.filter((a) => !a.expired).map((a) => a.name))];
const expected = names.every((n) => n === "gitleaks-results.sarif");
report(expected, "CI artifacts", `${artifacts.length} (${names.join(", ") || "none"})${expected ? "" : "; check the unexpected ones"}`);
let wiki = false;
try {
  run("git", ["ls-remote", `https://github.com/${remote}.wiki.git`]);
  wiki = true;
} catch {
  // no wiki repository
}
report(!wiki, "wiki", wiki ? "exists; review its pages" : "none");

// 4. Tracked files that must never be committed.
const tracked = run("git", ["ls-files", "-z"]).split("\u0000").filter(Boolean);
const forbidden = findProblems({ files: tracked, lines: [] });
report(forbidden.length === 0, "tracked files", forbidden.map((p) => `\n      ${p.file}  ${p.why}`).join("") || `${tracked.length} checked`);

console.log(`\n${failed === 0 ? "Privacy audit passed." : `Privacy audit found ${failed} problem(s).`}${skippedNote(history)} Visibility: ${meta.visibility}.`);
process.exitCode = failed === 0 ? 0 : 1;
