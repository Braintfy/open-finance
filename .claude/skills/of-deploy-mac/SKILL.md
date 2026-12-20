---
name: of-deploy-mac
version: 0.3.0
description: |
  Read-only Mac health and production release procedure for Open Finance.
  TRIGGER when: «проверь сервер», «задеплой», «выкати на прод», «обнови сервер», «обнови хаб», «релиз на Mac».
  DO NOT TRIGGER for local development, first setup or database transfer (docs/DEPLOY_MAC.md), or standalone schema work (kb/runbooks/db.md).
allowed-tools:
  - Bash
  - Read
  - Grep
  - Glob
---

<!-- // PURPOSE: Route Mac health and release requests to a single checklist. -->

Read [the Mac release runbook](../../../kb/runbooks/release.md).
For a health request, stop after its read-only checks. A release requires authorization.
