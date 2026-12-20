# Open Finance · Claude Code

Read [AGENTS.md](../AGENTS.md) and [the task index](../kb/INDEX.md), then the matching runbook.
[CLAUDE.md](../CLAUDE.md) imports the shared entry. [Orchestration](ORCHESTRATION.md) covers
briefs, boundaries, review and handover. Keep paths relative to the repository root.

## Navigation

- [of-scout](agents/of-scout.md) locates owners, sources and checks without running commands.
  Developers and reviewers live in [agents](agents/). Use the named role matching the task.
- [Skills](skills/) connect procedures to runbooks. Start with [verification](skills/of-verify/SKILL.md)
  or [offline tests](skills/of-run-tests/SKILL.md). Use [finish](skills/of-end-session/SKILL.md)
  for release documentation and handover. Production work follows [release](../kb/runbooks/release.md).
- [Domain rules](../.cursor/rules/) contain implementation constraints.
  [The edit hint](../scripts/claude-rules-hint.sh) helps locate rules. Check all applicable
  globs against actual paths. Preserve permission settings, local settings and active hooks.
- For an unfamiliar path, use `python -X utf8 tools/kb.py where src/lib/product-transfer/service.ts`
  and substitute the source path. Use `tests` in place of `where` for approved offline names.

## Saved workflows

Use the Workflow tool from the repository root when available.

| Invocation                                            | Scope                                                                                                                                     |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `Workflow({ name: 'of-test-sweep' })`                 | Run the approved offline inventory through one bounded runner.                                                                            |
| `Workflow({ name: 'of-test-sweep', args: 'ozon' })`   | Filter reviewed short names by a lowercase substring.                                                                                     |
| `Workflow({ name: 'of-test-sweep', args: '--save' })` | Save a full baseline before editing in a fresh worktree with no existing `.local/before.json`.                                            |
| `Workflow({ name: 'of-test-sweep', args: '--base' })` | Compare the full suite with that baseline. Existing failures still fail the run.                                                          |
| `Workflow({ name: 'of-review' })`                     | Read the local diff or last clean commit, then verify each finding independently. Optional string `args` selects a branch, tag or commit. |
| `Workflow({ name: 'of-rules-audit' })`                | Check current KB routing, test classification, agent navigation and domain rules.                                                         |

Follow [testing](../kb/workflow/testing.md) for direct commands, alternate baseline paths and
manual exclusions. The lead verifies exit codes and incomplete coverage independently.
For a failed inventory check, review script classification before retrying. Never fall back
to executing files discovered by a glob.

## Maintenance

Follow [the harness runbook](../kb/workflow/harness.md). Keep role prompts in English,
procedures linked to their cards and owner reports in Russian. Keep workflow metadata as a
literal `export const meta` and test the Workflow execution body in its async host.
Keep `.claude/worktrees/` and private/local settings out of searches. Run
`python -X utf8 tools/kb.py check` after edits. Report missing domain rules to the lead.
