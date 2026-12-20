---
id: intelligence
title: AI providers, tools and inbox
read_when: Prompts, model calls, vision and mail
owns: ["src/lib/ai/**","src/app/api/ai/**","src/components/micro-agent/**","src/app/app/settings/ai/**","src/app/app/admin/ai/**","src/app/api/admin/ai/**","src/lib/inbox/**","src/lib/email/**","src/app/app/inbox/**","src/app/api/inbox/**","src/lib/db/schema/ai.ts","src/lib/db/schema/*reports.ts","src/lib/db/schema/inbox.ts","src/lib/db/schema/user-ai-credentials.ts"]
sources: [".cursor/rules/ai-tools.mdc","src/lib/ai/tools/index.ts","src/lib/ai/orchestrator.ts","docs/AI_PROMPT_LAYERS.md","docs/AI_VISION.md","docs/EMAIL_BEGET.md"]
guides: ["ai"]
tests: ["prompt-*","vision-*","ozon-ai-*"]
tags: ["ai","model","inbox","mail","tool","provider","prompt","vision","ии","модель","почта","промпт"]
updated: 2026-12-20
---
<!-- // PURPOSE: AI providers, tools and inbox. -->
# AI providers, tools and inbox

Use the [AI checklist](../runbooks/ai.md). Verify that the entry point actually calls the desired
provider or tool. The general orchestrator has placeholders. A registered tool definition does not
prove that callers initialize the registry or perform authorization.
For inbox and billing data minimize context passed to models. Treat received mail and model output
as untrusted. Never send external messages without explicit approval.
VPN configuration and admin routes also require the [access card](access.md).
