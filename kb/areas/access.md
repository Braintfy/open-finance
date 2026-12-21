---
id: access
title: Identity and protected boundaries
read_when: Auth, tenancy, API keys, VPN and account changes
owns: ["src/middleware.ts","src/lib/auth/**","src/lib/account/**","src/lib/security/**","src/lib/billing/**","src/lib/env.ts","src/lib/legal.ts","src/lib/rate-limit.ts","src/app/(auth)/**","src/app/privacy/**","src/app/api/account/**","src/app/api/auth/**","src/app/api/admin/**","src/app/app/admin/**","src/components/captcha/**","src/components/logout-button.tsx","src/lib/ai/vpn/**","src/lib/inbox/crypto.ts","src/lib/marketplaces/crypto.ts","src/lib/product-transfer/wb-http.ts","src/app/api/marketplaces/accounts/**","src/app/api/marketplaces/read-accounts/**","src/lib/marketplaces/read-*.ts","src/lib/marketplaces/account-scope.ts","src/components/integrations/market-readers.tsx","scripts/test-market-read.ts","scripts/check-market-read-db.ts","src/app/api/ozon-export/**","src/app/api/product-transfer/**","deploy/xray/**"]
sources: ["docs/SECURITY.md","docs/TENANT_SCOPING.md",".cursor/rules/security.mdc","src/lib/auth/guards.ts","src/middleware.ts"]
guides: ["db","testing"]
tests: ["market-read","transfer-credentials","vless-parse"]
tags: ["auth","security","key","secret","vpn","account","login","token","доступ","токен","роли","авторизация","безопасность","ключ"]
updated: 2026-12-21
---
<!-- // PURPOSE: Identity and protected boundaries. -->
# Identity and protected boundaries

Check [security rules](../../.cursor/rules/security.mdc) and [tenant scope](../../docs/TENANT_SCOPING.md).
JWT cookie via jose and bcryptjs. Middleware runs on Edge. Check authorization again in server actions
and routes. A valid session alone does not establish platform admin or seller owner/admin permissions.

Load the minimum for the operation. Never print credentials, cookies, request bodies, env files or dumps.
Keep egress on fixed or validated hosts, reject unexpected redirects, scope cache and rate limits.
Domain-check credentials before decryption. Seller identity must survive key rotation. See
[transfer](../runbooks/transfer.md) for the separate marketplace write confirmations.
Review VPN changes against deploy/xray/README.md and the privilege boundary in security.mdc.

Read-only WB and Yandex Market use `/api/marketplaces/read-accounts`. Require current owner/admin,
same-origin and form scope. Recheck under lock after vendor calls. Confirm identity with the issuer,
use read-only scopes, encrypt the key, return a safe summary. `read:` identities cannot enter normal CRUD,
Ozon jobs or WB transfer. Check renewal, stale tabs, concurrent plan limits and explicit disconnect
with `scripts/check-market-read-db.ts --local-test` only in the [disposable DB](../runbooks/db.md).
