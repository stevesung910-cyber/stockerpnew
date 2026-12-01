# StockERP inventory architecture

StockERP uses its existing React/Vite frontend, Express `/api/v1` API, Prisma, and PostgreSQL. The authenticated session determines the active company. Queries filter by company and tenant-owned relationships use composite foreign keys. RLS remains deferred.

`StockLedgerEntry` records movements. `StockBalance` projects quantity and value by company, item, and location. Moving weighted average uses the company/item pool across locations. GST is excluded from stock value.

## Transaction and lock order

1. Open a Read Committed transaction and acquire the transaction-scoped PostgreSQL advisory lock keyed by company ID. The first protected read happens after that lock is granted.
2. Read the current idempotency, period, document, unit, ancestor, and stock state as needed by the operation. Process document lines in ascending line number. Process a reversal in inverse line order.
3. Write the stock document, ledger, balances, opening state where applicable, idempotency record, and audit event in that transaction. Commit releases the company lock.

Draft creation, posting, reversal, period creation/close/reopen, item creation/base-unit changes/deactivation, conversion creation, unit deactivation, and location hierarchy changes share this lock. No nested inventory advisory locks are acquired. A company can process one inventory write at a time. Companies use different lock keys, subject to hash collisions that can add contention. Maintenance and future integrations must participate in the same protocol. The reconciliation read endpoint takes a repeatable-read snapshot.

A warehouse or bin and each of its ancestors must be active. Location deactivation checks the full subtree for balances and draft source or destination references. The existing rule prohibiting simultaneous direct warehouse and bin stock remains in effect.

## Effective dates, valuation, and reversal

- Posting rejects an effective date earlier than any recorded movement date for an affected item. Same-day documents are allowed and receive a unique sequence value. Ledger pagination orders by effective date, posting sequence, line number, then ledger ID. Legacy sequence backfill uses posting time, creation time, and ID without recalculating historical amounts.
- The API validates quantity and factor at scale 6, cost at scale 8, and value at scale 2. Scale rounding is half-up. Conversion and valuation use sufficient intermediate precision for the products of stored decimals. Posting recalculates and validates each draft conversion. Base units are fixed while documents or conversions reference the item. Source quantity must remain nonnegative in both the service and database.
- Full reversal is available for the latest active regular document for every affected item. Documents already reversed and compensating reversal entries do not block unwinding. A reversal writes exact inverse movements at a date no earlier than the latest affected movement and in an open financial year. If the original year is closed, the company business date is also a lower bound. Opening stock corrections use adjustments. Reversal documents cannot be reversed.

## Retry and source identity

Create, draft edit, post and reverse require `Idempotency-Key` and `X-Stock-Company`. Retain the same key and payload after an ambiguous outcome. The database enforces uniqueness by company, operation, and key. A matching retry replays the document and a changed payload returns `IDEMPOTENCY_CONFLICT`. The stock form stores the pending operation and draft ID in the current tab, scoped by user, company, and document type. It sends the expected company as a check against a session switch. A user without posting approval saves a draft for review.

The transaction-scoped idempotency helper reserves separate `source:purchase-receipt:v1` and `source:sales-delivery:v1` operation namespaces. A future trusted adapter should use a stable source event ID as the key and hash the validated event payload. The public stock routes reserve no keys in these namespaces.

## Database ownership and rollout

Deploy the new migration and application together with inventory writers paused. The preceding application creates reversal headers in posted state before inserting lines, while the hardened database requires lines to be inserted while the document is a draft. Preflight an approved target for negative balances, invalid legacy ledger records, and reconciliation differences. Review existing effective-date history before relying on chronological reports.

Use separate database roles. The migration role owns schema objects. The runtime account requires ordinary application DML and posting-sequence usage, with read/insert access to ledger and audit tables and without update, delete, truncate, DDL, or migration-table access. Verify effective privileges on the intended deployment, including inherited grants. [Isolated role verification SQL](../database/prisma/tests/phase2_runtime_role.sql)

## Phase 2 acceptance

Phase 2 acceptance adds mandatory company binding and stock keys, committed-response replay, shared company locking, movement valuation checks, and deferred lifecycle completeness. See [Transaction rules](TRANSACTION_RULES.md) for chronology and [Phase 2 testing](PHASE2_TESTING.md) for evidence.
