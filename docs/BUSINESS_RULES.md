# Business Rules Register

## Authentication and account ownership

- Registration creates an unverified account only and does not create a login session or company membership. Duplicate and new registrations return a generic response; email ownership is established only by consuming an emailed verification token.
- Verification and reset tokens contain 256 bits of cryptographic randomness. The database stores SHA-256 token digests, expiry timestamps and one-time-use timestamps. Successful password reset revokes all active sessions and invalidates other outstanding reset tokens.
- Passwords are 12–128 characters and stored as Node.js scrypt hashes with random salts. Login failures do not distinguish unknown accounts from incorrect passwords.
- Reset responses do not disclose account existence. If a provider is absent or delivery fails, no email is claimed as sent and unusable tokens are not retained. Local token output is permitted only when `APP_ENV=development`, `NODE_ENV=development`, and `AUTH_DEV_EXPOSE_TOKENS=true`; production rejects token exposure.
- Production requires explicit production environment settings, HTTPS frontend origin, runtime database URL, and an HTTPS email delivery endpoint plus API key. This is necessary for ownership verification and password recovery.
- The session cookie is marked Secure unless `APP_ENV` and `NODE_ENV` both explicitly agree on `development` or both agree on `test`; a missing `NODE_ENV` cannot downgrade cookie security.

## Phase 2 inventory rules

- Moving weighted average is company-wide per item. Transfer carrying value remains unchanged. Quantities, costs and values use PostgreSQL Decimal/NUMERIC scales and documented half-up rounding.
- The ledger is append-only. Balance projections update atomically with posted movements and reconcile without silent repair.
- One initial company opening batch is allowed, finalized by posting one multi-line opening document. Normal stock posting is blocked before finalization.
- Negative stock is denied. `inventory.negative_stock_override` does not enable posting until its valuation and later-receipt adjustment algorithm is implemented.
- Stock locations follow Warehouse → Rack → Shelf → Bin. Warehouse and Bin can hold stock, but direct warehouse stock cannot coexist with bin stock in the same warehouse.
- Effective dates use company business dates and the configured company IANA timezone; financial years are explicit, non-overlapping DATE ranges.
- GST/HNS masters are company-scoped; tax rates are not yet resolved on stock/commercial documents pending confirmed jurisdiction and precedence rules.

See [Stock Valuation](STOCK_VALUATION.md), [Stock Posting Rules](STOCK_POSTING_RULES.md), [Warehouse Model](WAREHOUSE_LOCATION_MODEL.md) and [Financial Year Rules](FINANCIAL_YEAR_RULES.md) for implementation status and limitations.

## Invitations and memberships

- Company membership is not created when an administrator enters an email. The server stores a company-bound, role-bound invitation with only a token hash and seven-day expiry, then sends it through configured email delivery or the explicit local development workflow.
- Only an authenticated account with a verified email matching the invitation may accept. Acceptance revalidates expiry, one-time state, active company, inviter's current active membership and current authority to assign the role. It creates membership in the same transaction that consumes the invitation.
- Existing memberships are never silently upserted or reactivated by invitation. Acceptance returns a conflict and preserves the existing role/status.
- `SUPER_ADMIN` is a legacy company-scoped seeded role, not a platform identity. No company-membership API may assign or edit it. A platform-level administrator model is not implemented. Company Admin is the highest role that can be delegated through invitations, and only a current Company Admin can grant it.
- Role assignment is bounded by the caller's live permission set. Role permission editing cannot add permissions the caller lacks. Self-invitation and self-role promotion are rejected.

## Company creation and context

- An eligible user with no membership may create their initial company. Creating additional companies requires an active Company Admin membership with `company.create` in a company. A shared PostgreSQL limit permits at most five attempts per user/IP per hour as abuse protection, not a business quota.
- Company creation, role seeding, owner membership and session context update happen in one serializable transaction.
- User identity and company authorization are separate. A membership has one company-scoped role and role-permission links.
- Every protected company request reloads the user, session and membership; authorization is not based on frontend state. The active company comes from the server-side session. Switching rechecks active membership and company state in the transaction that updates the session.
- Every tenant-owned query must include the server-derived `companyId`. IDs from the request are scoped to that company unless an endpoint explicitly validates target-company membership, such as company reactivation. No PostgreSQL RLS policy is present yet.
- Future tenant-owned business queries will execute within a database transaction, set `SET LOCAL app.company_id` from authenticated server context, apply forced RLS `USING` and `WITH CHECK` policies, and also include Prisma tenant predicates. Transaction-local context must never survive connection-pool return.

## Rate limiting and database operations

- Auth and company-creation limits use the atomic `RateLimitStore` contract with a PostgreSQL store shared by backend instances.
- Integration tests require a dedicated database whose name ends in `_test`. The test runner never falls back to the development database, deploys tracked migrations only to the checked test database, and cleans only records created by the test run. Global permission catalogue data is intentionally preserved.
- Production runtime and migration identities are separate connection settings. Runtime should receive only required DML and sequence privileges; the migration identity requires DDL privileges. A deploy wrapper consumes `DATABASE_URL_MIGRATION`; no local database role ownership or privileges were changed.

## Phase 0 rules retained

- Inventory is ledger-derived; no direct stock balance edits.
- A posted stock or accounting transaction is immutable and corrected by reversal/replacement.
- Every accounting voucher must balance debits and credits.
- Draft documents do not affect stock or ledgers.
- Display document numbers are company/type scoped and separate from database IDs.
- Financial posting treatment for each transaction type must be documented before its posting service is implemented.
- Valuation and period-close policies must be configured before inventory and accounting posting are enabled.

## Phase 4 GST configuration decisions

The current company, customer and supplier profiles hold GSTIN and free-text state. The item links to one company-scoped HSN row and one GST configuration row. HSN and GST rows are effective-dated and can be deactivated. GST rows hold CGST, SGST, IGST and cess percentages, with free-text jurisdiction and tax type. A row with zero rates or a missing item assignment does not establish exemption.

Before enabling taxable invoice or note posting, confirm these choices with the business tax owner:

- Define the supported GST registrations, normalized state and union territory codes, bill-to and ship-to data, and who supplies the place of supply for each supported transaction. Select CGST plus SGST or IGST only once the jurisdiction is determined. Decide which special cases are supported, including UTGST, SEZ and reverse charge.
- Define the HSN/SAC classification and explicit taxable, exempt, nil-rated, zero-rated and out-of-scope treatments the app supports. Confirm how users designate those treatments and the corresponding document types.
- Define how an item resolves a rate across effective dates and jurisdictions. The existing single row pointer does not resolve successor rate versions or paired intra-state and inter-state rates. Confirm the controlling date, rate precedence, cess basis and how missing or ambiguous configurations are resolved.
- Confirm inclusive and exclusive price entry, permitted line and document discounts, discount apportionment, taxable-value calculation, and the exact order and precision for rounding each tax component and the final total.
- Define when a customer credit note, internal supplier debit memo or supplier-issued GST note can adjust original tax. Capture the original posted document and line tax snapshots, the external document reference where applicable, and the correction reason. Confirm applicable time limits and treatment of advances and refunds before adding statutory posting.
- Confirm invoice and challan series and required print particulars, retention of party/registration snapshots, and any e-invoicing or e-way bill obligations before issuing statutory documents.

See the CBIC source for the document fields and kinds relevant to these decisions. [CBIC invoice, credit and debit note rules](https://cbic-gst.gov.in/gst-invoice-rules.html)

## Commercial stock returns

A commercial return references the actual stock line on a posted delivery or GRN. The source fixes item, batch, serial and batch dates. The return names the receiving or issuing location and uses base-unit quantities. Approved drafts compete for the remaining quantity at posting under the shared company lock. Posted returns consume that quantity until their stock movement is reversed. Sales returns restore a proportional share of the original delivery ledger value with cumulative currency rounding. Purchase returns use the outward valuation and availability rules for the issuing location.

Return reversals follow the stock engine's open-period, dependency and availability checks. The original return and all ledger history are retained. Return posting and reversal generate commercial audit events in the stock transaction.

## Operational advances, receipts, payments and refunds

An approved funds document records an external cash or bank transaction in company currency. The user supplies the external reference. A posted receipt, payment or advance remains unallocated until invoice settlement is available. A refund links to a posted, unreversed funds document for the same company, party, side and currency. Concurrent refunds share the company transaction lock and can consume only the remaining unallocated amount. Reversal restores the refundable amount, preserves the original amount and reference, and uses a documented reason and date in an open financial year. Dependent refunds must be reversed first.

These records provide operational funds history. Statutory advance or refund documents and related GST treatment require the tax configuration decisions above. Cash and bank ledger account mapping belongs to the centralized accounting integration.
