---
id: ai
title: AI routes and tools
read_when: Adding AI analysis, streamed reports or a callable tool
owns: []
sources: ["src/app/api/ai/chat/route.ts","src/lib/ai/prompt-resolver.ts","src/lib/ai/types.ts","src/lib/ai/tools/index.ts","src/lib/ai/orchestrator.ts",".cursor/rules/ai-tools.mdc","docs/AI_PROMPT_LAYERS.md"]
updated: 2026-12-20
---
<!-- // PURPOSE: Wire prompts and tenant-scoped tools through verifiable execution paths. -->

# AI routes and tools

Read [AI rules](../../.cursor/rules/ai-tools.mdc) and [prompt layers](../../docs/AI_PROMPT_LAYERS.md). Test with synthetic context and a mock provider. Never log credentials, complete prompts or private payloads.

## Route or streamed report

1. Follow the [route skill](../../.claude/skills/of-new-ai-route/SKILL.md). Authenticate server-side, validate the body with Zod, cap text, attachments and context, and limit requests per tenant and user. Keep errors safe before and during streaming.
2. Use `src/app/api/ai/chat/route.ts` as the `resolvePromptStack` example. Choose scope in `src/lib/ai/prompt-resolver.ts`. For new page contexts check `sections.ts`, `page-labels.ts` and `prompts/section-defaults.ts`. Resolve credentials with `getActiveCredentials` from `user-keys.ts`. Filter embedding-only models.
3. Accept a live snapshot only for the active page. For other pages accept references, then load authorized content on the server. Share one pure context assembler between token estimates and prompts. Lazy-load tokenizer ranks on the client. Keep panel state keyed by scope.
4. Stream NDJSON with `start`, `token` and a terminal `done`, `error` or `aborted`. Propagate cancellation. Parse fenced and raw JSON safely and validate structured answers. Verify a slow stream through the proxy.
5. Store report history via a scoped queries module and [DB procedure](db.md). Follow `src/lib/ai/section-reports-queries.ts` for the ten-report cap, 409 and explicit overwrite confirmation. Update the prompt-layer documentation.

## Tool or mutation

1. Follow the [tool skill](../../.claude/skills/of-new-ai-tool/SKILL.md). Use `Tool` from `src/lib/ai/types.ts`, raw Zod parameters and a Russian description. Add `src/lib/ai/tools/<verb-noun>.ts` and register it in `tools/index.ts`. Model-driven data mutations go through this layer.
2. Derive actor and tenant from trusted context. Enforce role, ownership, validation and explicit confirmation for destructive actions. Define audit and rollback behavior. Treat [tool docs](../../docs/AI_TOOLS.md) as a contract to verify, then update them.
3. Trace a real entry point. `bootstrapTools()` needs a caller and duplicate registration throws. `orchestrator.ts` has a scaffolded `chat()`. Verify lookup, validated dispatch, result and denial for another tenant in an isolated test. Never count a registry entry alone as a working tool.

Run `python -X utf8 tools/run_tests.py prompt-resolver` and relevant `vision-router` or `ozon-ai-insights-parse` tests. Add regressions for malformed responses, interruption and scope changes. Finish [testing](../workflow/testing.md), [UI](../workflow/ui.md), [pitfalls](../workflow/pitfalls.md) and [release](release.md).
