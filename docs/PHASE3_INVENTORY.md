# Phase 3 inventory engine

## Operational scope

| Feature | Status | Behavior |
|---|---|---|
| Opening stock | IMPLEMENTED | Single company opening batch, financial year, dated unit conversion, costs, tracking and protected posting. Correct opening stock through a subsequent adjustment. |
| Stock inward and outward | IMPLEMENTED | Typed movements and external references use the existing document workflow. Drafts have no inventory effect. Posting checks financial year, item/unit/location, tracking, available quantity and authority. |
| Immediate stock transfers | IMPLEMENTED | Two linked ledger entries atomically preserve quantity and value. Rack and shelf are hierarchy nodes. Transfer stock between the bins in those nodes. |
| Transit transfers | IMPLEMENTED | Dispatch and full receipt use linked postings. Reversing receipt restores the transit position. Partial receipts are outside the established rules. |
| Stock adjustments | IMPLEMENTED | Signed corrections and reason-coded losses post through the ledger under the approval permission. |
| Physical stock verification | IMPLEMENTED | Count documents retain matching and discrepancy lines by item, location, batch and serial. Stale snapshots are rejected. Only discrepancies create ledger entries. |
| Posting, reversal, ledger and reconciliation | IMPLEMENTED | Revalidated session and permissions, company serialization, idempotent responses, immutable movements and exact inverses. Reconciliation compares ledger quantity and value with the stored projection. Reversals use newest-active-document-first dependency ordering. |
| Stock balances | IMPLEMENTED | Positions include retained damaged, rejected and in-transit quantities, with availability restricted to ordinary storage. Historical balances use the dated ledger. |
| Weighted average and FIFO | IMPLEMENTED | Company policy, two real costing methods, receipt and issue costs, transfer preservation, reversal cost snapshots and immutable FIFO allocation history. Method changes after first posting require a future conversion plan. |
| Batch and serial traceability | IMPLEMENTED | Product-level tracking, scoped identities, manufacture and expiry dates, per-location stock, serial movement history, receipt/return validation and ledger drill-down. Serial identity is case-sensitive within the company. |
| Reorder | IMPLEMENTED | Company defaults and warehouse overrides with minimum, maximum, threshold, safety stock, fixed quantity and lead time. Recommendations use on-hand less active reservations. |
| Reports and export | IMPLEMENTED | Dated balances, FIFO and weighted-average ageing, movement, condition, tracking, expiry and verification reports use live records. Each family applies filters appropriate to its underlying data. CSV export and print apply to the current page. |
| UI | IMPLEMENTED | Inventory pages expose dispatch, receipt, retained storage, matching counts and dated reports. Reservation lifecycle is exposed through the API. |

Expiry reports classify stock against the company business date. Expiry starts the day after the recorded date. Stock expiring within 30 days is near expiry. Expired stock cannot be issued or newly reserved. It can be transferred, segregated operationally, or removed by an authorized adjustment. Current reservation-adjusted availability is an on-hand measure, with expiry eligibility checked when a tracked issue posts. Posting requires the existing `inventory.approve` permission. Its actor and time represent the authorized posting.

## Valuation by movement

| Movement | Treatment |
|---|---|
| Opening, purchase and other receipts, positive adjustments | Use the posted base-unit cost excluding GST. Weighted average adds the resulting quantity and value to the company/item pool. FIFO creates a receipt layer. |
| Customer and job work returns | Use the explicitly documented receipt cost to update the pool or create a new layer. A returning serial must match a previously issued item and batch. Integration callers should supply the original issued cost if the return is linked to a delivery or dispatch. |
| Issues and negative adjustments | Moving weighted average uses the company/item carrying cost. The last issue clears residual company value. FIFO uses the oldest available location layers matching the selected batch and serial when applicable. |
| Transfers | Remove and add the same quantity and carrying value. FIFO moves the original layer identities so the transferred stock keeps its receipt age. |
| Reversals | Append exact quantity, value and unit-cost inverses. FIFO inverts the allocation events tied to the original entries. |

Quantity uses six decimal places, unit cost eight, and posted value two. FIFO posts proportional layer value for a partial take and clears the layer's residual cents on exhaustion. FIFO ageing reports actual remaining receipt layers. For weighted average, a batch report's value is the net ledger value tagged to that batch and site. The weighted-average cost pool remains company-wide.

## Integration contract

- Create or edit a stock draft through `/api/v1/stock-documents`. Supply `type`, `movementKind`, company financial year, effective date and item/location lines. Supply paired `referenceType` and `referenceId` for durable source identity and `referenceNumber` for display. `remarks` is optional. For counted quantities send `physicalQuantity` in base units.
- Send `X-Stock-Company` on each stock write and reuse the same `Idempotency-Key` and payload on retry. External producers should derive operation keys from a durable source identity and posting intent. The caller must retain the stock document ID for deduplication, reconciliation and reversal.
- Purchase receipts and sales returns use `RECEIPT`. Sales delivery, purchase returns and material consumption use `ISSUE`. Production receipts use `RECEIPT` with `PRODUCTION_RECEIPT`. External workflows call the same authorized post endpoint and record the resulting stock ID before treating stock as committed.
- Accounting can consume ledger quantity, signed value, method, financial year, effective date, source references and reversal links. A transfer generates two legs with net zero company-wide value. Accounting entry creation is a later phase.
- Reserve with `POST /api/v1/inventory/reservations` using a stable company-unique reference, item, location, quantity and required tracking identifiers. The service replays an identical reference and rejects conflicting data. Release with `POST /api/v1/inventory/reservations/:id/release`. An ordinary issue cannot spend an active reservation. A future fulfillment workflow needs a same-transaction reservation-consumption contract.
- Reorder recommendations are reads. They can feed a future purchasing workflow without writing purchase documents.


## Acceptance rules

### Retained stock and transit

Configure a warehouse storage location or bin as `DAMAGED` or `REJECTED` before its first posted movement. Transfers preserve value when stock moves into or out of that location. Receipt and adjustment costing follows the normal valuation rules. Retained stock is excluded from available quantities, ordinary issues, reservations and reorder supply. An authorized purchase return can remove retained stock. The movement report covers transfers into and out of retained locations through the associated location ledger entries and includes reason-coded write-offs. Keep existing locations and their posted condition history intact by moving stock rather than reclassifying the location.

An ordinary `post` of a transfer remains immediate. `POST /stock-documents/:id/dispatch` posts a draft transfer into a shipment-specific transit location. `POST /stock-documents/:id/receive` takes a receipt business date, open financial year and optional remarks. It posts the complete manifest into the destinations saved at dispatch. Both actions require `inventory.transfer`, `inventory.approve`, company binding and a stable action-specific idempotency key. The location appears in balances and the ledger and is excluded from reserve and issue availability. Weighted-average receipt uses the value at dispatch even if later receipts change the general cost pool. FIFO uses the shipment's original layers.

Full receipt is the supported contract. Partial quantities and discrepancy payloads are rejected. Dispatch accepts one line per item, batch and serial identity per shipment. Reverse a posted receipt before reversing its dispatch. A reversed receipt restores transit stock and stays linked to that dispatch. Complete the reversal sequence and dispatch a new document if the transfer should be attempted again. The existing newest-active-movement rule applies throughout.

### Verification and dated reports

An authorized posting records the counter, verifier, references, dates and both quantities on every count line. Matching quantities produce zero ledger rows. Mixed documents post only their discrepancy lines. Reversal inverts the discrepancy entries while retaining the count record. A matching-only verification has no movement to reverse.

Historical balances sum signed ledger quantities and values through the inclusive `to` date. When `from` is provided, the report shows the earlier opening quantity and the inward and outward movements during the interval. Year and transaction-type filters restrict the contributing ledger subset. Historical reservations and present-day master labels are separate concerns. If no ledger exists for a requested scope, the report returns no position.

Weighted-average ageing estimates quantities by assigning issues to the oldest observed receipts or arrivals for each location and tracking identity. Transfers start a new local arrival age. Exact reversed movements are paired with their originals as of the cutoff before ageing. The report supplies quantities and elapsed days. It does not assign receipt-lot costs to a company-wide cost pool. FIFO ageing uses the actual allocated origins and amounts. Filters on arrival date, year and type select the reported cohorts after on-hand has been determined.

Shared filters validate dates, product, category, warehouse, location or hierarchy, tracking identity, movement subtype, year, type, search, and sort. Current balance and reorder reports apply position filters. Use historical balances or movement reports for dated or transaction-filtered positions. Batch and serial reports calculate their state as of the end date and use activity filters to select matching positions. Shipment custody and condition are location attributes. Date ranges and ageing use business dates.

### Approval and attachments

The established inventory posting rule uses `inventory.approve` as the approval event and records the posting actor and time. The current business rules and document infrastructure define neither mandatory attachments nor a separate inventory approval transition. Dispatch, receipt and verification retain the existing authority and audit contract.
