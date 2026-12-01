# StockERP Phase 2 acceptance

## Executive summary

**PASS** for the Phase 2 release candidate on isolated PostgreSQL 16 and Chromium. Production and development deployment verification remains **NOT VERIFIED**. Phase 3 implementation did not start.

## Requirement status

| Requirement | Result | Evidence |
|---|---|---|
| Inventory masters and references | PASS | HTTP acceptance exercised duplicate SKU rejection, company-local uniqueness, item editing and activity, inactive references, category cycles, effective conversions and numeric limits. |
| Warehouses and locations | PASS | HTTP tests exercised company-scoped edits, hierarchy and parent validation, reactivation and deactivation, concurrent subtree restrictions, and balances across transfer and reversal. |
| Financial-year management | PASS | Overlap, close versus post, closed-period posting rejection, distinct reopen actor and closed-period reversal all passed. |
| Opening stock, receipt, issue, transfer and adjustment | PASS | PostgreSQL HTTP tests posted each document type and checked exact quantity, value and ledger effects. An edited opening draft left balances untouched until posting. |
| Posting and recovery | PASS | Same-key concurrency, changed payload, missing headers, lost commit responses and rollback after a deferred guard were exercised. Browser reload recovered all three stock operations. |
| Ledger and database guards | PASS | Fresh install and legacy upgrade installed nine enabled guard attachments. Runtime tests exercised insert validation, line reparenting, document metadata/completeness, immutable ledger and audit history, and restricted privileges. The catalog verified truncate attachments and the restricted account lacked truncate privilege. |
| Authorization and company isolation | PASS | Composite FK rejection, company-scoped API reads and writes, session authorization, archive versus a waiting post, and browser company switch checks passed. |
| Moving weighted average and chronology | PASS | Unit and PostgreSQL cases verified rounding, transfer and reversal costs, signed adjustment balances, reconciliation, chronology and backfill of legacy timestamps. |
| Browser integration and reporting foundations | PASS | Chromium exercised draft editing, approval through posting, recovery after reversal, and live ledger, balance and report reads. The HTTP suite exercised stock types and permissions independently of browser forms. |
| Audit regression | PASS | Phase 1 and Gmail integration each passed twice serially with retained audit events. |
| Production or development deployment | NOT VERIFIED | Acceptance used only disposable loopback databases. |
| Standalone lint script, FIFO and Phase 3 expansion | NOT APPLICABLE | Workspaces expose no lint script. FIFO and the Phase 3 engine are outside this release. |

## Transaction and API changes

Create, draft edit, post and reverse require Idempotency-Key and X-Stock-Company. Matching requests replay the stored operation response and conflicting hashes return HTTP 409. Client releases need to ship with the API that requires both headers.

Stock writes acquire one company advisory lock, set transaction-local context, then revalidate the active company, session and role. Posting and reversal share the balance/ledger write path. PostgreSQL validates written movements including valuation, the source of inverse entries, and lifecycle completeness at commit. The [transaction rules](TRANSACTION_RULES.md) give the weighted-average replay and rounding contract.

## Changed files

- Backend implementation. Inventory routes, stock-idempotency helper, valuation, company routes, and the shared stock-company transaction helper under backend/src.
- Frontend implementation. frontend/src/pages/InventoryPages.tsx.
- Database implementation. database/prisma/schema.prisma and the phase2_remediation and phase2_acceptance migrations under database/prisma/migrations.
- Tests. Inventory posting, integrity and valuation suites, Phase 1 auth and Gmail cleanup, the upgrade, catalog and runtime-role fixtures under database/prisma/tests, and the Phase 2 integration and browser runners under scripts/development.
- Documentation. Architecture, inventory architecture, implementation plan, transaction rules, API contracts, inventory API, project progress, security checklist, financial-year rules, posting rules, stock valuation, warehouse location model, deployment preparation and acceptance testing.

The working tree contains these changes together with the prior uncommitted remediation. No commit, push, reset, database drop or truncate was performed.

## Executed test output

| Command | Output summary |
|---|---|
| npm run db:generate and prisma validate --schema database/prisma/schema.prisma | Prisma 6.19.3 generated the client and the schema was valid. |
| npm run typecheck and npm run build | Shared, backend and frontend succeeded. Vite produced the production bundle. |
| npm run test:phase2 | Fresh migration applied eight migrations. 19 passed, 0 failed, 1 upgrade-only skip. |
| STOCKERP_VERIFY_UPGRADE=1 node --import tsx --test backend/src/modules/inventory/inventory.integration.test.ts backend/src/modules/inventory/posting.integration.test.ts | 20 passed, 0 failed, 0 skipped after upgrading from the preceding six migrations and seeded legacy inventory. |
| psql -f database/prisma/tests/phase2_catalog.sql | 9 enabled guards on each target. Catalog assertions for trigger events, deferrability, indexes and constraints passed. |
| node --import tsx --test backend/src/modules/inventory/posting.integration.test.ts as the restricted account | 17 passed, 0 failed, 1 upgrade-only skip. |
| npm run test:phase1 and npm run test:gmail, both repeated | Phase 1 26 passed per run. Gmail 1 passed per run. No final-run failures. |
| npm run test:phase1:unit, npm run test:phase2:unit and npm run test:smtp | 21, 4 and 4 passed respectively. The SMTP runner overlaps the Phase 1 unit coverage. |
| node --import tsx scripts/development/test-phase2-browser.mjs | PASS: real browser draft edit, stock reads, company switching and lost-response recovery for create, post and reversal. |
| git diff --check | No whitespace errors. |

## Remaining limitations and release boundary

- Exact response snapshots apply to new idempotency claims. Historical claims without a snapshot resolve their existing company-scoped document.
- Recovery uses same-tab session storage. The browser suite covers reload and tenant switches, with a single Chromium configuration.
- PostgreSQL row-level security remains outside Phase 2. Tenant scope uses explicit predicates, authorization, company-constrained relationships and transaction-local checks.
- Legacy amounts and effective-date inversions are preserved. Verify existing target reconciliation and historical inverse uniqueness before an approved migration.
- Negative-stock override, partial reversal, GST quotation, projection rebuild, exports and advanced inventory tracking remain outside the implemented workflows.
- Review the intended deployment target, backup and runtime grants under the approved rollout. Phase 3 awaits explicit approval.
