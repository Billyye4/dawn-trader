# Changelog

All notable changes to Dawn are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow the rules in [docs/VERSIONING.md](docs/VERSIONING.md).

## [Unreleased]

### Added

- Versioning rules (`docs/VERSIONING.md`), this changelog, and a CI check that keeps them in step with `package.json`.
- Dawn logo, app icon, and favicon (`design/brand/`), and a `DawnLogo` component that takes its colors from the active theme.
- Four color themes (Honey harbor, Marigold graphite, Peach and plum, Dusk salmon), each with light, dark, and system modes. The choice is saved in the browser and applied before first paint.
- shadcn/ui components on Radix (Button, Card, Select), colored by the active Dawn theme; the theme switcher and sample card use them.
- Logo colors can be chosen separately from the app theme: match the theme, any of the four theme palettes, or monochrome. Saved in the browser and applied before first paint like the theme.
- Screen design plan (`docs/DESIGN.md`).
- Market data tables: daily bars, quotes, portfolio snapshots with positions, and an ingest run log.
- Market data ingest behind a provider interface, with validation of every row, idempotent writes, and a seeded fake provider for tests and demo mode.
- CLI bridge to the Robinhood MCP through the local Claude CLI: hooks allow only the exact planned tool calls and record the raw results, so the model only relays.
- Robinhood probe (`npm run probe:robinhood`): checks the CLI setup, lists the server's tools, and learns response shapes from read-only calls.
- Background worker (`npm run worker`) that refreshes quotes, the portfolio, and daily bars on a schedule, one instance at a time.

### Changed

- Project renamed from StockDash to Dawn; the repository is now `dawn-trader` and the local database file is `dawn.db`.
- Architecture plan: the backtest gate now uses the low end of the hit rate's confidence range, after costs, with a holdout period; agent picks are scored against top-score and random baselines. Added a stats and tax page, nightly backups, notifications, replay, demo mode, a monthly Claude budget, property-based checklist tests, and a research process.
- Architecture plan: optional auto-trading, off by default, lets checklist-approved entries go out without your approval, with its own tighter limits, a track-record requirement, and an automatic switch-off after losses.
- Architecture plan: all Robinhood access goes through the local Claude CLI; the MCP tool inventory is filled in from Robinhood's documentation, and open questions 2 and 3 are settled.
- Architecture plan: trading hours come from the broker. Entries only in sessions you enable (regular hours by default), exits in every session, and loss and order limits counted over a rolling 24 hours.

### Security

- Bridge runs fail closed: a tool call the gate didn't approve discards the whole run, order tools are refused until the phase 5 executor exists, and banking tools are on no list.
- The probe prints only response shapes and date ranges, redacts account fields, and saves raw responses to the git-ignored `data/` folder.
- Security plan for a local-only, unsigned app in `ARCHITECTURE.md`: localhost request checks, PIN-protected approvals and limit raises, a tamper-evident audit trail, secrets in the OS credential store, Electron hardening, and signed release tags in place of code signing.

## [0.1.0] - 2026-12-04

Phase 0: setup.

### Added

- Next.js 16 and TypeScript app scaffold, listening on localhost only.
- Prisma 7 with SQLite, an initial migration, and a `Symbol` table.
- Startup validation of environment variables with zod, with tests.
- Vitest test runner.
- CI on every push: typecheck, lint, tests, production build, and a gitleaks secret scan.
- `ARCHITECTURE.md` describing the design and build plan.

[Unreleased]: https://github.com/Billyye4/dawn-trader/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Billyye4/dawn-trader/releases/tag/v0.1.0
