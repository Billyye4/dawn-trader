# Development workflow

Track features and bugs in a GitHub issue with the expected behavior, acceptance criteria, and validation plan. Use the repository's issue templates and demo data in reproductions. Small fixes may share an existing issue.

Create a task branch from an up-to-date main branch. Keep changes focused, add tests for behavior that can affect results, and add a user-facing entry under Unreleased in CHANGELOG.md. Schema changes include a committed migration; new rule thresholds or formulas require a new rule version and a research note written before evaluating results.

Before opening a PR, run:

```sh
npm run typecheck
npm run lint
npm test
npm run build
npm run check:changelog
```

Stage only intended source changes and run `npm run check:sensitive`. Git hooks run this check again at commit and push. Never stage env files, databases, raw broker responses, or account screenshots. On Windows PowerShell, use `npm.cmd` if the shell blocks npm.ps1.

Open a draft PR early when useful, link the issue, explain resulting behavior, and report only validation actually performed. Review the diff and passing CI before merging. Do not push directly to main for feature work. A public issue or PR should contain only code, fictional examples, and aggregate test results.

For this phase, issue and PR body drafts are in `docs/development/`. If GitHub CLI is not signed in, run `gh auth login` yourself; never paste access tokens into the chat or repository. Then create the issue, push the task branch, and open a draft PR. Replace the PR's issue placeholder with the created issue number.
