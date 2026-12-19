## Problem and result

Describe the user-visible change. Link the tracking issue with "Closes #...".

## Validation

List checks actually run and their results. Include demo checks when the UI changes.

## Migration and assumptions

Explain schema changes, deployment steps, research defaults, and known limitations.

- [ ] CHANGELOG.md updated
- [ ] No secrets, personal details, database files, or real account data included
- [ ] Rule or prompt changes have their own version and research note
- [ ] Research that could change a rule, prompt, gate or symbol list was pre-registered ([template](../blob/main/docs/research/TEMPLATE.md)) and pushed before its data was fetched
- [ ] `npm run audit:all` passed, and the work was checked against the plan item by item
