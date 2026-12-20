# Open Finance · orchestration

Start with [AGENTS.md](../AGENTS.md), [the index](../kb/INDEX.md) and the matching runbook.
Follow [the Claude Code entry](README.md) for skills and saved workflows.

## Roles

| Role                                                                                                | Responsibility                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lead session                                                                                        | Understand the owner's goal, choose architecture, divide work, inspect results, resolve conflicts and report in Russian. Keep owner decisions with the owner.     |
| [Scout](agents/of-scout.md)                                                                         | Use read-only lookup to locate the first relevant card, source, procedure and offline tests. No command execution.                                                |
| Domain worker                                                                                       | Implement within an explicit file boundary. Developer agents use the model declared in their frontmatter. Return verifiable results and uncertainties in English. |
| [Code reviewer](agents/of-code-reviewer.md) and [security reviewer](agents/of-security-reviewer.md) | Inherit the session model. Inspect changes read-only, verify concrete issues and cite evidence.                                                                   |

Keep design, acceptance and cross-domain decisions with the lead. Reuse workers for follow-ups.
In Claude Code, the senior session leads and reviews. Sonnet handles domain implementation,
and lighter models can gather facts. Preserve the owner's approved goals and order of work.
Handle small changes directly when delegation adds no value. Use independent review for large
changes and security review for auth, credentials, deployment, billing or permission boundaries.

## Brief and execution

1. Check branch, worktrees and related sessions. Assign non-overlapping paths or serialize
   writes. Give parallel writers isolated worktrees. Preserve other sessions and uncommitted work.
2. Brief in English. Include the goal, relevant owner constraints, card links, exact allowed
   files, exclusions, prior findings, success criteria, commands and required report.
   Share no credentials, private records or internal dumps.
3. Follow [testing](../kb/workflow/testing.md). The lead owns the full before/after baseline.
   Workers use approved offline checks on synthetic inputs, with a regression per repeatable bug.
   Keep shared build caches and running services intact. Follow [disk rules](../kb/workflow/disk.md).
4. Workers never commit, push, migrate, deploy, change permissions or edit Claude settings.
   Keep seller access within the owner's authorized task and out of offline checks.
   Do not delete code or data, publish externally, incur costs or perform
   irreversible work without the required owner authorization. If a rule is missing, report
   the gap, consult the matching card and verified code, and flag any unresolved constraint.
5. Report changed paths, command results, unverified items and specific risks. The lead inspects
   the actual diff and repeats relevant checks. For visible work follow the
   [browser checklist](../kb/workflow/ui.md). Send concrete corrections to the responsible worker.
6. Compare results with the owner's words. Follow [finish](../kb/workflow/finish.md) for pitfalls,
   release notes, receipts and the lead's reviewed commit and push. Production work needs the
   [release procedure](../kb/runbooks/release.md) and its own authorization.
