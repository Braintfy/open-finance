---
name: of-new-ai-route
version: 1.0.0
description: |
  Add a scoped Open Finance AI route, streamed report or analysis endpoint and verify its trust boundary.
  TRIGGER when: user asks for a new AI endpoint, AI analysis feature, AI report, or streaming AI route.
  DO NOT TRIGGER when: adding an AI tool to the Tools Layer (use of-new-ai-tool) or non-AI API routes.
allowed-tools:
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - Bash
---

# Add an AI endpoint

Read [AGENTS.md](../../../AGENTS.md), [the index](../../../kb/INDEX.md) and the
[AI route checklist](../../../kb/runbooks/ai.md#route-or-streamed-report).
Apply [AI rules](../../../.cursor/rules/ai-tools.mdc) and trace the linked route example.

- Verify a mock provider receives the expected prompt layers and authorized context.
  Try a forged cross-page reference, a scope change and an oversized request.
- Test split NDJSON chunks, cancellation, malformed structured output and a provider
  failure after streaming starts. Check exactly one terminal event when connected.
- For reports, exercise the overwrite conflict, cancellation and explicit confirmation.
  Reopen on another block or page to catch stale panel state and duplicate requests.
- Follow [testing](../../../kb/workflow/testing.md) and [browser checks](../../../kb/workflow/ui.md).
  Keep test payloads synthetic. Update [prompt documentation](../../../docs/AI_PROMPT_LAYERS.md).
