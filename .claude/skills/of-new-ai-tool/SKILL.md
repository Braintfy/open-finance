---
name: of-new-ai-tool
version: 1.0.0
description: |
  Add a tenant-scoped callable operation to the Open Finance AI Tools Layer and verify dispatch.
  TRIGGER when: user asks for a new AI tool, AI action, or capability the micro-agent/orchestrator should call.
  DO NOT TRIGGER when: creating an AI API route (use of-new-ai-route).
allowed-tools:
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - Bash
---

# Add an AI tool

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md) and the
[AI tool checklist](../../../kb/runbooks/ai.md#tool-or-mutation).
Check [the tool contract](../../../.cursor/rules/ai-tools.mdc) against the
[existing handler](../../../src/lib/ai/tools/query-inbox-messages.ts).

1. Register the typed handler and trace a real caller through bootstrap, lookup, validated
   arguments and execution. Check both missing registration and duplicate startup.
2. Exercise invalid arguments, another tenant, a denied role and a successful call on
   isolated synthetic fixtures. Check who can confirm a destructive action, what a retry
   does and how audit records avoid sensitive input.
3. Keep pure tests independent of the database client. Follow
   [testing](../../../kb/workflow/testing.md) and update [tool documentation](../../../docs/AI_TOOLS.md).
   Report any missing dispatch integration explicitly.
