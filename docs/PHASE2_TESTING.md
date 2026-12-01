# Phase 2 acceptance test record

PostgreSQL 16 ran in a dedicated temporary cluster bound to loopback. Each connection was checked against the intended test database before writes. Verification used fresh and legacy-upgrade databases plus a distinct database for the Phase 1 and Gmail regressions.

| Check | Command | Result |
|---|---|---|
| Client generation and schema validation | npm run db:generate and prisma validate --schema database/prisma/schema.prisma | PASS. Prisma 6.19.3 generated the client and validated the schema. |
| Typecheck and build | npm run typecheck and npm run build | PASS. Shared, backend and frontend compiled. Vite generated the production bundle. |
| Lint | npm run --if-present lint --workspaces | NOT APPLICABLE. The workspaces expose no lint script. |
| Phase 2 units | npm run test:phase2:unit | PASS. 4 passed, 0 failed. |
| Phase 1 units | npm run test:phase1:unit | PASS. 21 passed, 0 failed, including Gmail and SMTP unit cases. |
| SMTP units | npm run test:smtp | PASS. 4 passed, 0 failed. |
| Fresh PostgreSQL | npm run test:phase2 | PASS. Eight migrations applied. 19 passed, 0 failed. The upgrade-only case was skipped here. |
| Legacy upgrade | prisma migrate deploy, phase2_upgrade_fixture.sql, prisma migrate deploy, and STOCKERP_VERIFY_UPGRADE=1 node --import tsx --test for both inventory integration files | PASS. Six preceding migrations installed before the legacy fixture. Both remaining migrations applied. 20 passed, 0 failed. |
| Installed guards | psql -f database/prisma/tests/phase2_catalog.sql | PASS. Nine enabled trigger attachments, event masks, deferrability and expected index/constraint properties were checked on fresh and upgrade targets. |
| Restricted database role | psql -f database/prisma/tests/phase2_runtime_role.sql, then node --import tsx --test backend/src/modules/inventory/posting.integration.test.ts as the runtime account | PASS. Append-only privileges and sequence access were checked. 17 passed, 0 failed. One upgrade-only case skipped. |
| Phase 1 and Gmail integration | npm run test:phase1 and npm run test:gmail twice serially | PASS. Phase 1 ran 26 tests per run. Gmail ran 1 per run. No failures in either repeat pair. Audit records remained in place. |
| Browser acceptance | node --import tsx scripts/development/test-phase2-browser.mjs | PASS. Chromium exercised the real Vite app, Express API and PostgreSQL. It covered lost responses after commit, reload, tenant switching, reversal recovery after the original displayed REVERSED, draft edits, and live ledger, balance and report reads. |
| Deployment environment | Target-specific rollout | NOT VERIFIED. Verification was limited to isolated test databases. |

The HTTP integration suite covers opening, receipt, issue, transfer, adjustment, draft edit, reversal, negative stock, moving-average valuation, reconciliation, master-data validation, period authorization, tenant boundaries, duplicate requests, rollback at commit, and create/post/reverse responses lost after commit. Archive, financial-year close, base-unit edits and location deactivation are exercised against concurrent stock work.

TRUNCATE protection was checked through the live catalog and restricted-role privileges. No TRUNCATE statement was executed. For release procedures see [Phase 2 deployment](PHASE2_DEPLOYMENT.md).

The browser harness accepts PLAYWRIGHT_MODULE for a locally installed Playwright module and CHROMIUM_EXECUTABLE_PATH for an existing Chromium executable. Set DATABASE_URL explicitly to the verified loopback test database. The runner preserves test data and retains audit rows.
