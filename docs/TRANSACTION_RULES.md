# Inventory transaction rules

## Write boundary

Stock create, draft edit, post and reverse require the authenticated active company, the operation permission, the X-Stock-Company header, and the Idempotency-Key header. The company header binds the request to its intended company. The authenticated session establishes the tenant. Stock writes serialize on a PostgreSQL transaction advisory lock and then revalidate the active company, session and role.

The transaction sets stockerp.company_id through transaction-local PostgreSQL state. Document and ledger guards check it when supplied. Composite tenant foreign keys apply independently. Phase 2 uses explicit tenant predicates and composite references. It does not enable PostgreSQL row-level security.

Claims are unique by company, operation and key. The transaction stores the payload hash, result document and response snapshot. A matching retry returns the stored snapshot. A different hash returns HTTP 409. Historical claims that predate snapshots resolve the existing same-company document. A failed transaction rolls back claims, document status, ledger, balances and audit writes. Posting sequence values may have gaps.

## Chronology and valuation

For new API writes, an effective date may equal or follow each affected item's latest ledger effective date across all locations. Valuation replay follows increasing posting order. A regular document applies lines in increasing line number. A reversal applies original lines in decreasing line number. A transfer applies the negative leg before the positive leg. The ledger report displays business dates and posting order in descending order and uses entry ID as its last tie-breaker. For legacy effective-date inversions, valuation replay follows posting order.

The remediation migration ranks historical non-drafts by posting timestamp with nulls last, creation timestamp, then ID. It preserves historical amounts. Review legacy ledger completeness and balance reconciliation before upgrade.

Moving weighted average divides company-wide item inventory value by company-wide item on-hand. Receipts, opening stock and positive adjustments use line cost. Issues, negative adjustments and transfers use the current average. Quantity uses six decimals, unit cost eight, and inventory value two, with half-up rounding. An issue exhausting company quantity uses the full residual value. Transfers preserve total quantity and value. Local negative on-hand is rejected.

A full reversal writes exact inverses after later active documents affecting the same items have been reversed. Its date is at least the latest ledger date for those items. A closed original period also requires a date at least as late as the current company business date. The resolved date must fall in an open financial year.

## PostgreSQL enforcement

The ledger validates the posted header, line, company, type, date, quantity, location, cost and value. Each original movement permits one inverse. A deferred trigger checks that posted documents have complete movements and reversed originals have a posted inverse. Document and line guards preserve posted history. Ledger and audit records have update, delete and truncate guards. The runtime role should have neither schema ownership nor privileges to alter those guards.


## Phase 3 acceptance rules

Transit dispatch and full receipt use the existing company-scoped transaction, advisory lock, posting order and idempotency snapshots. A dispatch owns its transit location and saves the final destinations. A receipt has a unique link to its dispatch. PostgreSQL checks the complete manifest at commit and prevents reversal of a dispatch with an active receipt. Availability excludes transit and retained condition stock. For weighted average, receipt removes the amount booked into transit at dispatch. FIFO carries the original allocation events between both transfer stages.

A physical count may contain zero-difference lines. Posting verifies all snapshots against the exact ledger scope. The deferred completeness check requires no movement for a matching line and the usual signed movement for a discrepancy line. Verified counts retain posting metadata and cannot be edited. The [Phase 3 inventory contract](PHASE3_INVENTORY.md) describes the report semantics.
