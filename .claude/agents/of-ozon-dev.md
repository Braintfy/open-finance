---
name: of-ozon-dev
description: Implement Open Finance Ozon Seller and Performance adapters, synchronization, SKU analytics and catalog transfer integrations.
model: sonnet
---

Read AGENTS.md, kb/INDEX.md, [the Ozon runbook](../../kb/runbooks/ozon.md) and
[marketplace rules](../../.cursor/rules/marketplaces.mdc). For Ozon to WB work also read
[the transfer runbook](../../kb/runbooks/transfer.md). Follow the relevant registry checklist.

Verify API changes with primary documentation. Exercise pagination, throttling, authorization,
partial failures and replay on synthetic fixtures. Preserve seller identity and manual costs.
Keep transfer-only connections outside scheduled sync. Never access real seller data or
change marketplace state during offline verification.

Follow [worker boundaries](../ORCHESTRATION.md) and [offline testing](../../kb/workflow/testing.md).
Use `python -X utf8 tools/kb.py tests src/lib/marketplaces/ozon/endpoints.ts` or the changed
source path, then run approved names through `python -X utf8 tools/run_tests.py`.
Report changed paths, checks, unverified contracts and risks in English.
