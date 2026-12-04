// Fails if package.json's version has no CHANGELOG.md heading, or if CI is
// running for a tag that doesn't match package.json. See docs/VERSIONING.md.
import { readFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const changelog = readFileSync("CHANGELOG.md", "utf8");
const problems = [];

if (!/^## \[Unreleased\]/m.test(changelog)) {
  problems.push("CHANGELOG.md has no '## [Unreleased]' section.");
}

const heading = new RegExp(`^## \\[${version.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m");
if (!heading.test(changelog)) {
  problems.push(`CHANGELOG.md has no '## [${version}] - YYYY-MM-DD' heading for package.json version ${version}.`);
}

// GitHub Actions sets GITHUB_REF_TYPE=tag and GITHUB_REF_NAME=v1.2.3 on tag pushes.
if (process.env.GITHUB_REF_TYPE === "tag") {
  const tag = process.env.GITHUB_REF_NAME;
  if (tag !== `v${version}`) {
    problems.push(`Tag ${tag} does not match package.json version v${version}.`);
  }
}

if (problems.length > 0) {
  console.error(problems.map((p) => `✗ ${p}`).join("\n"));
  process.exit(1);
}
console.log(`✓ CHANGELOG.md is in step with version ${version}`);
