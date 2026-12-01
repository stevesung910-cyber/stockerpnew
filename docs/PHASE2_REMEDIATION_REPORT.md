# Phase 2 remediation report

The six audit findings were addressed in the existing inventory engine and verified on isolated PostgreSQL 16. The repository changes are ready for Phase 2 technical sign-off. Deployment sign-off remains pending for the intended environment.

The additive migration is [20261126090000_phase2_remediation](../database/prisma/migrations/20261126090000_phase2_remediation/migration.sql). It was tested on a fresh database and on a database seeded with the six preceding migrations, existing roles, and posted stock. Existing development and production databases and backups were untouched.

| Task | Files and migration | Rules implemented | Tests and remaining risks |
|---|---|---|---|
| R1. Ledger integrity | Remediation migration and `inventory.integration.test.ts` | PostgreSQL validates ledger inserts against the posted header and line, verifies movement semantics, requires inverse reversal amounts, and protects both the old and new parent on line updates. Ledger rows are append-only. | Passed invalid draft/date/quantity inserts, valid insert, update and delete resistance, and posted-line reparenting under PostgreSQL. Preflight existing history separately because the insert trigger applies to subsequent inserts. |
| R2. Concurrency | `inventory.routes.ts` and `posting.integration.test.ts`. Shares R6’s balance constraint. | Company advisory lock first, followed by current reads in Read Committed. Posting, reversal, period changes, and relevant item/unit/location operations use the same transaction protocol. Location checks include ancestors, descendants with stock, and draft source or destination references. | Passed competing issues with both requests observed waiting in PostgreSQL, posting vs period close/base-unit edit, concurrent reversal retries, and posting vs subtree deactivation. Per-company serialization trades write throughput for a simpler lock order. |
| R3. Retry safety | `stock-idempotency.ts`, `inventory.routes.ts`, `InventoryPages.tsx`, and `posting.integration.test.ts`. Reuses the existing idempotency uniqueness constraint. | Draft creation accepts a key. The browser retains the operation payload, key, and draft ID across retries and reloads in the same tab. Different payloads conflict. Separate internal purchase receipt and sales delivery namespaces support future source claims. | Passed overlapping create/post/reversal replays, mismatched company rejection, payload conflicts, and source namespace isolation. Legacy callers that omit a create key retain their existing behavior. Browser workflow was build/typechecked. A browser end-to-end run was outside this verification. |
| R4. Existing permissions | Remediation migration, `phase2_upgrade_fixture.sql`, and `posting.integration.test.ts`. | Built-in Company Admin, Store Manager, and Store Keeper roles gain their corresponding Phase 2 grants. Custom roles and sensitive grants are preserved. New-company seeding remains authoritative for new roles. | Passed separate fresh-company and pre-existing-company access tests, including denial for the custom role and sensitive permissions. The target’s actual role configuration still needs verification at rollout. |
| R5. Chronology | Prisma schema, remediation migration, `inventory.routes.ts`, and `posting.integration.test.ts`. | Stable posting order with deterministic legacy backfill. Posting rejects dates before an affected item’s latest movement. Full reversal unwinds later active regular documents first and creates exact inverse entries in an open period. Opening stock is corrected by adjustment. | Passed backdating rejection, reversal dependencies and unwinding, transfer reversal, and upgrade preservation of legacy amounts. Legacy effective-date inconsistencies are not recalculated. Review them in target preflight. |
| R6. Decimal and audit integrity | Remediation migration, `valuation.ts`, `valuation.test.ts`, `inventory.routes.ts`, inventory integration tests, `phase2_runtime_role.sql`, and auth/Gmail integration fixture cleanup. | Round at the documented scales with sufficient intermediate precision. Validate converted quantities and field bounds. SQL forbids negative on-hand and protects audit events from mutation. Test fixtures retain audit records. | Passed Decimal rounding and range tests, SQL negative-stock and audit mutation tests, runtime privilege assertions, and HTTP posting under a restricted role. Effective permissions in the intended deployment remain to be verified. |

## Verification

| Check | Result |
|---|---|
| `npm run test:phase1:unit` | 21 passed, 0 failed |
| `npm run test:phase2:unit` | 4 passed, 0 failed |
| `npm run typecheck` and `npm run build` | Passed |
| Fresh PostgreSQL migration and Phase 2 suite | All 7 migrations applied. 11 passed, 0 failed. The upgrade-only case was skipped here. |
| Existing PostgreSQL upgrade and Phase 2 suite | Remediation migration applied after 6 prior migrations and seed fixtures. 12 passed, 0 failed. |
| Restricted runtime PostgreSQL role | Privilege assertions passed. 9 HTTP tests passed, 0 failed. The upgrade-only case was skipped here. |

Initial isolated runs exposed a Prisma advisory-lock query result type error, a negative insert candidate rejected even when an upsert would have updated an existing balance, a redundant tenant field in a Prisma nested reversal write, and mismatched fixture columns. These were corrected before the passing runs.

## Reproducing PostgreSQL verification

Use separate, newly created isolated databases whose names end in `_test`. The fresh run uses the existing `npm run test:phase2` runner with `DATABASE_URL_TEST` set. For the upgrade run, deploy only the six prior migrations in an isolated staging copy of the Prisma migration directory, apply [the upgrade fixture](../database/prisma/tests/phase2_upgrade_fixture.sql) with `psql`, then run the full runner with `STOCKERP_VERIFY_UPGRADE=1` and the upgrade database URL. For runtime-role verification, apply the [test role fixture](../database/prisma/tests/phase2_runtime_role.sql) in the isolated cluster and run `node --import tsx --test backend/src/modules/inventory/posting.integration.test.ts` with the restricted connection as `DATABASE_URL`.

## Deployment sign-off

Before an approved rollout, verify migration status, legacy ledger and balance integrity, the backup, and effective privileges on the intended target. Pause inventory writers while deploying the migration with the matching application version. Browser testing should confirm the reload and retry flow against that environment. GST resolution, projection rebuild, and Phase 3 features are outside this remediation.
