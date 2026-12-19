# Versioning and changelog rules

Dawn tracks three kinds of versions. Each answers a different question, and each is recorded so any number on the dashboard can be traced back to what produced it.

| Version | Where it lives | Answers |
|---|---|---|
| App version | `package.json` `version`, Git tag `vX.Y.Z` | Which code was running |
| Rule-set version | Constant in `src/lib/screen/` (phase 3) | Which quant rules, thresholds, and stop/target formula produced a score or backtest |
| Prompt version | File name in `agent/prompts/` (phase 4) | Which agent instructions produced a suggestion |

## App version

Semantic versioning: `MAJOR.MINOR.PATCH`.

### Before 1.0.0: one minor version per build phase

| Version | Phase |
|---|---|
| 0.1.0 | 0. Setup |
| 0.2.0 | 1. Market data |
| 0.3.0 | 2. Dashboard |
| 0.4.0 | 3. Screen and backtest |
| 0.5.0 | 4. Agent, suggestions only |
| 0.6.0 | 5. Live with guardrails |
| 1.0.0 | 6. Polish, ready to show |

Releases between phases bump PATCH (0.2.0 → 0.2.1). They carry fixes and features that support the current phase, such as safety checks, tooling and research, but never the next phase's own work; 0.5.1 is an example.

### From 1.0.0 on

- **MAJOR:** upgrading needs a manual step (a new required `.env` variable, a migration that can't apply on its own), or a default change makes the checklist allow orders it used to block.
- **MINOR:** new features or new checklist rules that only block more.
- **PATCH:** fixes that change no feature and no checklist outcome.

When unsure between two levels, pick the higher one.

## Rule-set and prompt versions

- Any change to a quant rule, a threshold, a weight, or the stop/target formula bumps the rule-set version. Any change to the agent prompt creates a new prompt file. Never edit a version in place.
- Every `ScreenRun`, `BacktestResult`, and `AgentRun` stores the versions it used.
- Each bump gets a changelog line saying what changed and which experiment motivated it (link the note in `docs/research/`).

## Changelog

[CHANGELOG.md](../CHANGELOG.md) follows the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

- Every change someone would notice goes under `## [Unreleased]` in the same commit, in one of: Added, Changed, Deprecated, Removed, Fixed, Security.
- Write for a reader of the app, not the code: "Checklist blocks entries within 30 days of a loss sale on the same symbol", not "add washSale rule".
- Changes to risk limits' defaults or checklist rules always get a line, under Changed or Security.

## Releasing

1. Move the `[Unreleased]` entries under a new `## [X.Y.Z] - YYYY-MM-DD` heading.
2. Run `npm version X.Y.Z --no-git-tag-version` to update `package.json` and the lockfile.
3. Run `npm run check:changelog`, then commit as `Release X.Y.Z`.
4. Tag and push: `git tag vX.Y.Z` then `git push origin main --tags`.
5. Optionally publish a GitHub release from the tag, pasting the changelog section.

CI runs `npm run check:changelog`, which fails if `package.json`'s version has no changelog heading or if a pushed tag doesn't match `package.json`.
