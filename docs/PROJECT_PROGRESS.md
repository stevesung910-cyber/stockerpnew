# StockERP Project Progress

## Current status

Phase 4 is in progress. Commercial planning and inventory fulfillment are implemented. Phase 3 acceptance has been verified for the supported inventory rules. The [acceptance closure below](#phase-3-acceptance-gap-closure) records the test evidence and limits. The [inventory contract](PHASE3_INVENTORY.md) documents the operational and reporting rules. All migration and fixture writes used disposable local PostgreSQL 16 databases.

## Original Phase 2 implementation

- Added Prisma models and an additive migration for financial years, item/category/unit/conversion, HSN/GST, suppliers/customers, warehouse locations, opening batches, stock documents/lines, immutable ledger, balances and idempotency.
- Added financial-year, master-data, location, stock posting/reversal, balance/ledger, low-stock, reporting and reconciliation APIs under `/api/v1`.
- Added company/item moving weighted-average calculations using Prisma Decimal; quantity, cost and currency scales and half-up rounding are documented and unit-tested.
- Added advisory locking, bounded serialization retries, idempotency records, period-close locking, opening-batch completion, reversal dependency checks and transactional audit writes for stock documents.
- Added server-side company scoping, composite tenant foreign keys, custom database guards, a conservative permission catalogue/grant update, and company timezone settings.
- Added functional frontend workspaces for items, categories, units, HSN/GST, parties, warehouse hierarchy, financial years, opening/receipt/issue/transfer/adjustment, stock documents, ledger/balances, reports, alerts and reconciliation. The dashboard now uses live inventory APIs.
- Added unit and PostgreSQL integration tests plus Phase 2 documentation.
- Separated the Phase 1 and Phase 2 PostgreSQL test runners. Phase 1 retains auth integration, auth-security unit, and audit unit tests; Phase 2 runs inventory database-integrity tests independently. Added separate Phase 1 and Phase 2 unit commands.
- Scoped category patch lookups to the active company inside the update transaction.

## Original verification history

- `npm run db:generate` — passed.
- `npx prisma validate --schema database/prisma/schema.prisma` — passed.
- `npm run typecheck` — passed.
- `npm run test:phase2:unit` — 10 passed, 0 failed.
- `npm run test:phase1:unit` — 7 passed, 0 failed; `npm run test:phase2:unit` — 3 passed, 0 failed.
- `npm run build` — passed after the latest backend and frontend changes; Vite production bundle completed.
- `npm run test:phase1` and `npm run test:phase2` — both blocked before tests by PostgreSQL `P1001` at `localhost:5432`, targeting `stockerp_test`.
- Backend startup with `npm run dev:api` was blocked by sandbox `EPERM` creating the `tsx watch` IPC socket; compiled server startup was also blocked by `EPERM` binding port 4000. Health response is therefore unverified.
- Development `prisma migrate status` — blocked by the same unavailable PostgreSQL server; current applied/pending migration state is unknown.

## Restricted or incomplete

- Negative-stock override is seeded but never authorizes a negative posting; the feature is safely blocked until the negative valuation/recovery algorithm is designed and tested.
- GST master data is present. Jurisdiction resolution, tax quotation and commercial-document tax snapshots are not implemented pending business rules.
- Projection rebuild, export and historical location relocation remain outside the release. Draft editing, posting, and stock-aware location activity changes are available.
- Reporting and UI cover operational summaries and core report groupings, but not every requested report/export workflow.
- Runtime and migration role separation was verified in an isolated cluster. Target privileges are pending verification.

## Phase 1 status

The Phase 1 and Gmail suites were repeated on the isolated test database with audit rows retained. The deployment database and backups remain separate verification items.

## Deployment follow-up

Review the intended environment’s migration status and existing ledger history, verify its backup and runtime grants, then coordinate deployment with the matching application build under the approved rollout. [Deployment preparation](PHASE2_DEPLOYMENT.md) · [Inventory architecture](INVENTORY_ARCHITECTURE.md)

## Phase 2 acceptance

Phase 2 acceptance adds company-bound stock idempotency, committed-response replay, draft approval, browser recovery and additive PostgreSQL guards. See the [requirement matrix](IMPLEMENTATION_PLAN.md) and [test record](PHASE2_TESTING.md). This was the Phase 2 handoff baseline.

## Phase 3.1 — Targeted inventory audit

| Classification | Finding |
|---|---|
| Implemented in the baseline | Company-scoped items, categories, dated unit conversions, warehouse/rack/shelf/bin tree, one company opening document, draft edit, approval-authorized posting, immediate transfers, signed adjustments and dependency-ordered reversals. The append-only ledger and balance projection share a PostgreSQL transaction, company lock and idempotency contract. Moving weighted average is implemented and guarded by a SQL trigger. |
| Partially implemented | Opening, inward and outward share generic document types and lack typed reasons and source references. Rack and shelf organize bins, while actual stock endpoints are warehouses and bins. Signed adjustments lack physical count snapshots and stale-count detection. Ledger filters, report pagination and reorder are limited. |
| Scaffolded | Reorder has a product threshold and live low-stock alerts but lacks recommendation and policy fields. |
| Missing | FIFO, batch and serial traceability, reservations, condition-specific balances, transit lifecycle, expiry, ageing and dedicated physical verification and valuation views. |
| Inconsistencies | Existing report routes cap movement reports at 100 records and include drafts. Reconciliation covers ledger/projection differences only. Weighted-average location value can differ from local receipt cost because issue cost is determined across the company. |
| Dependencies | Preserve the Phase 2 migrations and pending working-tree changes. Reuse tenant FKs, the company lock, posting permission and immutable ledger guard. FIFO requires updating the database valuation guard in an additive migration. Physical counting needs a posting-time comparison under the company lock. Use a disposable PostgreSQL cluster for validation. |

Next milestone is 3.2. Extend the existing document and line records with optional movement and external-reference metadata while preserving legacy documents. Follow with server-derived physical count differences, posting-time checks and ledger/report improvements.

### Phase 3.2 and 3.3 — Stock documents and physical counts

- Extended the existing opening, receipt, issue, transfer and adjustment documents with movement kind, source-reference and remarks fields. The original document classifications, permissions and posting path apply to these subtypes.
- Added a physical-count adjustment form and draft workflow. The API derives the signed difference from the location balance and stores both quantities. The posting transaction and PostgreSQL ledger trigger independently reject stale counts.
- Added `20261126110000_phase3_stock_documents` with nullable document and line fields, reference index, lifecycle protection and count guards. Earlier migrations were preserved.
- Changed the Prisma schema, inventory routes, posting integration tests, shared movement definitions, inventory pages and application navigation.
- Disposable PostgreSQL 16 migration and inventory integration run passed. Nine migrations applied, 20 tests passed, 0 failed, 1 skipped (pre-existing-role fixture). Production build passed.
- Counts with no discrepancy produce no stock document. Separate verification history, attachments, and a standalone approval state remain open.
- Next milestone is 3.4. Preserve immediate transfer behavior and validate it alongside the ledger and reporting changes.

### Phase 3.4 and 3.5 — Transfer verification and ledger filtering

- Preserved existing immediate warehouse/bin transfers and the atomic two-leg ledger contract. The PostgreSQL inventory suite verified transfer value preservation and exact reversal. Rack and shelf remain grouping nodes. Transit dispatch and receipt require a separate lifecycle.
- Extended the existing ledger endpoint with category, warehouse, parent-location, year, subtype, document/reference search and ascending/descending chronological filters. Rows and count use one repeatable-read snapshot. Changed the inventory routes and added `ledger-filters.ts`. No database migration in this slice.
- The earlier PostgreSQL run verified posting permissions, company isolation, concurrency, reconciliation and immutability. The new filters will be included in the final regression run.
- Next milestone is 3.6. FIFO will use immutable allocation entries and initially be selectable only before the first stock posting. Existing weighted-average history stays on its original method.

### Phase 3.6 — Costing and tracking

- Added a company valuation policy and immutable FIFO allocation events in `20261126120000_phase3_fifo`. Existing companies retain weighted average. New FIFO companies can set the policy before their first posting. FIFO issues consume oldest applicable layers, transfers carry origin age and value, and reversals invert original allocation events.
- Added item tracking flags, per-line batch/serial attributes, database validation, expiry checks and FIFO selection by batch/serial in `20261126130000_phase3_tracking`. One line moves one serialized base unit. Posted line history serves as the source of batch and serial status.
- Updated inventory posting, valuation, ledger, tracking report endpoints, item/document forms, and the valuation, batch, serial and expiry pages.
- FIFO migration run passed with 21 tests, 0 failures and 1 optional skip. The first tracking run applied its migration and verified the tracked movements and report assertions. Its final assertion received HTTP 403 because the fixture role lacks reconciliation permission. The fixture now verifies the stored projection directly. A full rerun is pending.
- Next milestone is 3.7. Add reorder policy, improve report coverage, and rerun the full disposable database and build checks.

### Phase 3.7 — Availability, reorder, reports and integration evidence

- Added `20261126140000_phase3_reorder` for company SKU defaults and warehouse overrides. Added `20261126150000_phase3_reservations` for tenant-bound stock holds and append-only reservation history. The database prevents a posting from consuming a hold. Counts compare the exact batch or serial scope where configured.
- Added API writes for reorder policy and reservation hold/release. Balances show opening, inward, outward, closing, reserved and available quantities. Dashboard alerts and reorder recommendations use reservation-adjusted quantity. Report endpoints expose posted movement rows, grouped balance rows, physical corrections, tracked positions, expiry and FIFO ageing.
- Connected valuation, stock overview and balances, physical verification, batch/serial management, reorder and inventory reports to the live APIs. Added stock-document search and paging, traceability drill-down, CSV current-page export and browser printing.
- Main files changed in this slice include `database/prisma/schema.prisma`, inventory routes, `ledger-filters.ts`, `tracking-reports.ts`, `stock-availability.ts`, `reorder.ts`, `posting.integration.test.ts`, `InventoryPages.tsx`, `Dashboard.tsx`, `AppShell.tsx` and `test-phase2-browser.mjs`. The [Phase 3 inventory contract](PHASE3_INVENTORY.md) records request fields, valuation treatment and future producer contracts.
- Fresh PostgreSQL 16 migration deployment applied all 13 migrations. Inventory integration passed 25, failed 0 and skipped the optional legacy-role fixture. The separate upgrade rehearsal restored the seeded database, confirmed unchanged legacy verification counts, checked runtime privileges and passed the 2 database-integrity tests plus all 24 posting tests, including the previously skipped legacy-role fixture.
- Phase 1 PostgreSQL/security/audit suite passed 26, failed 0. Inventory valuation unit tests passed 4, failed 0. Chromium passed draft edit, live stock reads, company switching, lost-response retries, physical correction, valuation policy and reorder editing. Builds for shared, backend and frontend, the workspace TypeScript checks, Prisma validation and `git diff --check` passed.
- Completion is partial. The remaining work is retained damaged/rejected and in-transit positions, distinct no-difference count records, historical stock balance reports, weighted-average ageing, broader report filter parity and any standalone approval or attachment workflow required by the business. Negative stock remains blocked. Browser coverage exercises the core workflows and selected new screens.
- Next milestone is Phase 3 acceptance follow-through on the open items, before Phase 4. All schema and fixture writes used disposable local PostgreSQL clusters.

## Phase 3 acceptance gap closure

| Gap | Classification | Implementation and evidence |
|---|---|---|
| Retained damaged and rejected stock | IMPLEMENTED | Warehouse storage locations and bins carry a storage condition. Verified retained quantities and carrying value after transfer, zero availability, rejected ordinary issues and exclusion from reorder supply. |
| Dispatch, in transit and receipt | IMPLEMENTED | Dispatch and full receipt post through the shared stock engine with unique, company-scoped linkage and idempotent retries. Verified a changed weighted-average pool between stages, exact receipt value, a tracked FIFO origin through both stages and reversals, duplicate concurrent requests, ledger reconciliation and foreign and unauthorized actions. Partial receipts are outside the supported contract and the API rejects partial payloads. |
| Matching physical counts | IMPLEMENTED | A posted count holds the snapshot, verifier, timestamp and reference for both matching and discrepancy lines. Verified no ledger movement for a matching count and that it appears in the verification report. |
| Historical balances | IMPLEMENTED | Inclusive ledger cutoff with period opening and movement totals. Verified quantity, value and receipt movements across distinct business dates. |
| Weighted-average ageing | IMPLEMENTED | The report uses estimated remaining quantities from dated arrivals and assumes oldest units are consumed first. It pairs exact reversals and reports age and quantity. Verified that issuing 12 of 15 units left three from the newer arrival. |
| Report filters | IMPLEMENTED | Shared validation, tenant scope and applicable product, category, warehouse, branch, date, year, movement and tracking controls. Verified that warehouse and item filters exclude out-of-scope records across multiple report families. Current-stock and reorder reports apply position filters. |
| Attachments and separate approval | IMPLEMENTED as established | Reviewed the business rules and document infrastructure. Inventory approval is the authorized posting event. The established rules define no attachment requirement or independent approval transition. |
| Concurrent stock integrity | IMPLEMENTED | Two issues and the issue-versus-reversal case each demonstrated both requests waiting on the same PostgreSQL advisory lock. Exactly one competing stock outcome committed. Quantity and value reconciled against immutable ledger totals. |

Added migrations `20261126160000_phase3_condition_count` and `20261126170000_phase3_transit`. They add retained storage conditions, allow verified zero-difference lines, and add linked transit dispatch and receipt with commit-time completeness checks. They preserve the earlier migration files and rows.

Changed `database/prisma/schema.prisma`, `inventory.routes.ts`, `stock-idempotency.ts`, `ledger-filters.ts`, `tracking-reports.ts`, `historical-reports.ts`, `InventoryPages.tsx`, `posting.integration.test.ts` and `test-phase2-browser.mjs`. The [API](INVENTORY_API.md), [inventory contract](PHASE3_INVENTORY.md) and [transaction rules](TRANSACTION_RULES.md) describe the endpoints and business behavior.

- A fresh disposable PostgreSQL 16 database applied all 15 migrations. `npm run test:phase2` passed 30 tests with zero failures and one optional legacy-fixture skip.
- The separate upgrade rehearsal preserved legacy fixture counts and passed runtime privilege checks, both database-integrity tests, and all 28 posting tests including the legacy fixture. Zero failures or skips in that run. The tracked FIFO staged transfer test was added afterward and passed in the fresh-cluster suite.
- `npm run test:phase2:unit` passed all four valuation tests. Workspace TypeScript checks, shared/backend/frontend builds and Prisma schema validation passed.
- The Chromium workflow passed stock draft editing, company switching, lost-response recovery, physical correction, reorder, dispatch, full receipt and dated report navigation. An initial rerun stopped at the report selector because its accessible label was ambiguous. The workflow passed after that label was fixed.

Phase 4 remains untouched. Deployment against a real database and browser coverage of every report/filter combination are outside this verification.

## Phase 4 planning milestone

The targeted audit found reusable company permissions, counterparties, item/unit/tax masters, audit events, document sequencing and inventory source contracts. Dedicated sales and purchase models, endpoints and screens were missing. The delivery sequence is commercial planning, inventory fulfillment, invoices and returns, settlements, then accounting acceptance. See the [Phase 4 milestone and accounting handoff](PHASE4_TRADE.md).

The first slice adds the additive `20261126180000_phase4_trade_planning` migration, tenant-scoped document and line records, exact decimal subtotals, approval transitions, and live Sales/Purchase workspaces for enquiries, revisions, indents and orders. Main files include `schema.prisma`, `trade.routes.ts`, `trade.integration.test.ts`, `TradePlanning.tsx`, `App.tsx`, `AppShell.tsx` and the Phase 4 test runners. No Phase 3 engine files were changed.

The initial disposable PostgreSQL run applied the migration and passed both planning API tests, including concurrent approval, permissions, quote revisions, source links and inventory isolation. Fulfillment, invoices, returns, payment allocations, outstanding balances and Phase 5 journals remain open.


### Phase 4 inventory fulfillment milestone

- Added `20261126190000_phase4_fulfillment` and company-scoped fulfillment links and line quantities. Added approved-order delivery and GRN posting, history APIs, and live posting forms. The order cap and source idempotency claim share the inventory company transaction. PostgreSQL checks the source and movement quantities at commit.
- Modified the Prisma schema, trade routes, order UI and Phase 4 tests. Added a narrowly scoped inventory source entry point after verifying that the existing HTTP route could not join the commercial transaction. It calls the existing draft validator, line builder and posting engine. No valuation, reversal, or balance-update algorithm was replaced.
- The initial migration attempt exposed a PostgreSQL syntax error in the deferred guard. Corrected the unpublished migration and reapplied on a new disposable PostgreSQL database. All 17 migrations applied.
- The focused Phase 4 suite passed all three tests. It verifies decimal totals, permissions, isolation, concurrent approval, partial GRN, replay without duplicate ledger movement, competing deliveries and restored capacity after reversal. Chromium passed the quotation, approval, revision selection, purchase indent and partial GRN workflows. Shared, backend and frontend builds, workspace TypeScript checks and Prisma schema validation passed.
- Phase 4 acceptance remains open. The next slice is invoicing and returns. Taxable invoicing requires the unresolved GST jurisdiction and rate-precedence rules. Credit and debit notes, allocations, payments, advances, refunds, outstanding balances, printed challans and Phase 5 journals remain open. The [Phase 4 accounting handoff](PHASE4_TRADE.md#accounting-integration-contract-proposal) is a contract proposal.
- Regression verification after adding the inventory source entry point passed 30 inventory/database tests with one optional legacy-fixture skip and all 26 Phase 1 tests. The final Phase 4 run also verified that a purchase order in a different currency cannot post stock. No production database or existing migration history was changed.

### Phase 4 continuation

- `20261126200000_phase4_stock_returns` adds delivery note and challan output plus commercial sales and purchase return records. Return posting shares the existing stock transaction and source-quantity guard. Return reversal retains commercial and stock history.
- `20261126210000_phase4_invoice_preparation` adds sales and purchase invoice draft preparation and review with explicit fulfillment lines, dates, inclusive/exclusive price basis, decimal quantities and line discounts. The GST decision record blocks invoice posting until configuration is agreed.
- `20261126220000_phase4_funds_tracking` adds customer advances and receipts, supplier advances and payments, linked refunds, operational reversal and current unallocated funds per document. Posting uses existing trade permissions, company locking, sequence allocation and audit events.
- The Phase 4 suite passed all four scenarios, including draft invoice calculations, invalid source quantities, tax posting protection, both directions of returns and refunds, concurrent contenders, retry safety, authorization, isolation and audit evidence. All three migrations applied to the PostgreSQL test database. Chromium passed the existing planning and partial GRN flow, sales delivery, and both delivery print links. The rendered HTML was also verified over HTTP. Return, invoice and funds workflows are API-only in this slice.
- Finalized invoices, GST computations, credit and debit notes, invoice allocation, outstanding and ageing remain open. The [GST configuration decisions](BUSINESS_RULES.md#phase-4-gst-configuration-decisions) and [future accounting posting contract](PHASE4_TRADE.md#phase-5-posting-consumer-contract) describe what the next milestone requires. Phase 5 remains pending.
- Final regressions with all 20 migrations applied passed Phase 1 (26), the Phase 3 inventory suite under `test:phase2` (30, one optional legacy-fixture skip), valuation unit tests (4), and Phase 4 (4). Both Chromium harnesses, workspace type checking and production builds passed.
