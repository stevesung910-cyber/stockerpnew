# Phase 4 commercial workflows

## Targeted baseline

The repository has company-scoped customer, supplier, item, unit, financial-year, tax and warehouse masters. Existing roles already include separate sales and purchase actions. Inventory accepts source references and has company-locked posting, reversal, immutable costing and source idempotency helpers. The pre-Phase 4 tree had no commercial document persistence, operational Sales/Purchase navigation, allocation engine, receivable/payable projection or accounting journal.

## Implemented planning slice

The planning master supports sales enquiries, quotations, linked quotation revisions and orders, plus purchase indents, enquiries and orders. Commercial drafts have company-issued sequential identifiers, currency snapshots, base-unit quantities, exact decimal line subtotals and a line-derived document subtotal exclusive of taxes. PostgreSQL checks tenant ownership through composite foreign keys and checks each line and document total. Documents move from Draft to Submitted to Approved, or from Draft/Submitted to Cancelled. The current draft workflow corrects mistakes by cancelling and creating a new draft. An approved quotation revision is a new quotation linked to its approved predecessor. Approval permissions are independent of creation permissions, and equivalent transition retries return the already committed state.

The live Sales/Purchase workspaces provide creation, revision source selection, search, pagination, detail and approval actions. The options endpoint exposes a bounded, searchable master projection under the corresponding commercial create permission. Drafts and approvals have audit events and produce no stock movements. The additive migration is `20261126180000_phase4_trade_planning`.

## Implemented fulfillment slice

`POST /api/v1/trade/:kind/:id/fulfill` posts a GRN for an approved purchase order or a delivery for an approved sales order. Supply a financial year, movement date and positive base-unit quantities against the explicit order-line IDs, along with warehouse locations and tracked identifiers where applicable. Send `X-Trade-Company` and a stable `Idempotency-Key` on retries. The actor needs commercial approval, inventory approval and the corresponding inward or outward permission. Current company currency and party activity are revalidated under the company lock.

The commercial service validates the order's remaining quantities and links the fulfillment to one existing inventory document in the same transaction. GRN carrying cost comes from the purchase order line. Delivery cost comes from the inventory valuation method. PostgreSQL checks that the linked stock ledger and commercial fulfillment quantities agree. Inventory reversal uses the existing inventory authority and history, and a reversed movement releases its order quantity. The existing planning document stays approved. Fulfillment status comes from the linked stock document.

`GET /api/v1/trade/:kind/:id/fulfillments` returns fulfillment history. Approved order details provide a delivery or GRN form and show posted and reversed history. The additive migration is `20261126190000_phase4_fulfillment`. Dedicated printed challans and commercial return documents remain open.

## Remaining milestones

1. **Invoicing and returns.** Add invoice, return, credit-note and debit-note records with original line references, decimal tax snapshots and authorized status transitions. Order approval has no stock effect. Inventory moves at fulfillment or return. Confirm the GST jurisdiction and rate-precedence rules recorded as unresolved in [Business Rules](BUSINESS_RULES.md) before posting taxable documents.
2. **Settlements.** Add customer receipts, supplier payments, advances, funds release/refunds, reversal and multi-invoice allocations. Enforce remaining balances under the company lock and use the company currency and validated cash/bank mapping. Derive outstanding from posted invoices, notes and active allocations. Carry unallocated receipts and advances separately from invoice settlement.
3. **Acceptance and accounting handoff.** Verify fulfillment, returns, posting, settlement, company isolation and concurrency against PostgreSQL and exercise the browser workflows. Begin Phase 5 after Phase 4 passes.

## Accounting integration contract proposal

Each posting producer should have a durable event identity made from company, source document type, source ID and posting intent. Post with a stable idempotency key, store the canonical payload hash and reject changes on a previously claimed key. Use the company transaction and financial period guard. Write the operational transition, source references and any corresponding inventory movement atomically. Once the general ledger exists, write the journal and source claim in that transaction. Reversal keeps the original source and journal, links one compensating event and writes equal and opposite entries in an eligible period. The planning slice creates no financial ledger.

| Source event | Accounting integration |
|---|---|
| Sales invoice | Source invoice and tax snapshots drive receivable, revenue and output tax. |
| Sales delivery and stock return | Use posted inventory movement value for inventory and cost-of-sales treatment. Link the stock document and ledger entries. |
| Sales credit note | Source invoice and classified return drive receivable, sales returns and applicable output tax reversal. |
| GRN and purchase invoice | Source receipt controls inventory carrying value. Configure invoice clearing, liability, eligible input tax and variance rules so one receipt/invoice pair capitalizes stock once. |
| Purchase return and debit note | Use posted return movement value and original invoice/tax references to reverse the appropriate asset, clearing or payable amounts. |
| Customer receipt and supplier payment | Cash or bank moves against receivables/payables to the extent allocated. Unallocated funds use the configured advance or clearing account. |
| Advances, allocations and refunds | Record cash movement when funds move. Allocation reclassifies an advance or clearing balance against the relevant control account. Refund and reversal remain traceable to the original funds and allocation records. |

Phase 5 account mappings must be configurable. The accounting engine will require balanced decimal journals, immutable posted lines, tenant-scoped accounts, open-period validation, source deduplication and reconciliation of control-account journals to operational outstanding balances.

## Shipping forms and commercial stock returns

Delivery history links to printable delivery notes and challans generated from stock document quantities. The forms carry the stock document number, date and status. Party identity currently resolves from master data. Statutory formatting, snapshot retention and numbering need the GST configuration sign-off recorded in [Business Rules](BUSINESS_RULES.md).

The additive migration `20261126200000_phase4_stock_returns` records sales and purchase return drafts with company-scoped links to the originating fulfillment, stock lines and period. Returns can be submitted, approved, cancelled before posting and posted. The posting transaction takes the inventory company lock, enforces remaining source quantities, invokes existing stock inward/outward posting, and links the movement and audit event atomically. A posted return uses the stock engine's existing reversal policy and keeps its original commercial record. The [API contract](API_CONTRACTS.md#phase-4-shipping-forms-and-commercial-stock-returns) covers request fields and permissions.

## Phase 5 posting consumer contract

Use `(companyId, sourceType, sourceId, eventKind)` as the source claim, with a canonical payload hash, effective date, financial year and currency. Use the immutable stock document ID for inventory movement events and the return or fulfillment ID as the commercial correlation. Include line-level ledger IDs and signed carrying value for stock. Once available, invoice and note events carry original source-line IDs, registration and tax snapshots, totals and due date. Receipt, payment, advance and refund events carry party, funds method/reference, amount and allocation IDs. Each allocation and allocation reversal has its own source ID and links both funds and invoice.

The Phase 5 consumer must commit the source claim and journal with the operational posting or reversal in the company transaction, validate period and mapping, and return the existing result for an identical retry. A conflicting payload for the same identity must fail. A reversal is a separate source event carrying the original claim and compensating amounts. Retain both events and use the reversal's eligible effective date to report balances historically. Inventory movements supply valuation and cost of goods sold. The invoice consumer must use the linked GRN for clearing and variance reconciliation so purchase receipt value is capitalized once. This contract defines event identities and payloads for future producers. Current return and delivery sources use their existing persisted commercial and stock references.

## Invoice preparation

The additive migration `20261126210000_phase4_invoice_preparation` adds sales and purchase invoice preparation against one delivery or GRN, with original stock line IDs, due date, purchase supplier reference, inclusive/exclusive price basis, and exact two-decimal priced and discount totals. Draft submission and approval recheck source and period eligibility. Multiple drafts can compete against the same fulfillment until a future posting step claims the billable quantities. Invoice posting, tax calculations, notes and the settlement balance remain open pending the tax configuration decisions. Draft preparation produces no stock movement or receivable/payable.

## Operational funds

The additive migration `20261126220000_phase4_funds_tracking` records customer advances and receipts, supplier advances and payments, and refunds for both sides. Documents support draft, submission, approval, pre-post cancellation, posting and reversal with company sequences, permissions and audit history. Posting and refund checks share the company lock. A refund consumes a portion of active unallocated funds, and its reversal makes that amount available again. The API exposes current unallocated amounts per funds record. Cash and bank references describe external movements. There are no general ledger journals or invoice settlements in this slice.

## Acceptance status

Phase 4 remains open. Implement signed-off GST treatment, immutable finalized invoice and note snapshots, source quantity claims and invoice/return reversal dependencies before accepting allocations. Then implement multi-invoice allocation and reversal under the company lock. Ageing can use effective-dated posted invoices, notes and active allocations as of a report date, with bucket boundaries agreed for the business. Keep unallocated funds separate from receivable and payable outstanding. Exercise all workflows through the browser before accepting Phase 4.

Allocation acceptance invariants for the next settlement slice:

- Each allocation references a posted, unreversed funds record and a finalized invoice on the same trade side, in the same company, party and currency. Select an eligible effective date in an open period. Refunds consume only unallocated funds.
- Lock the company transaction before reading both remaining capacities. Validate the whole allocation batch, including repeated invoice IDs, before inserting any allocation. The sum for every invoice must fit its posted balance after effective notes and active allocations. The sum for the funds source must fit posted funds less active allocations and refunds.
- Persist one allocation identity per record and a canonical claim for the batch. Apply all lines and audit events atomically. Record an effective-dated linked reversal for released allocations and require dependent allocations to be reversed before reversing a funds or invoice source. Phase 5 can consume these events without recalculating the amounts from a mutable balance.
