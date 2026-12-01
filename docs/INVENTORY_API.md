# Inventory API

Base path: `/api/v1`; existing `{data, meta}` and `{error, meta}` envelopes apply. All endpoints require authenticated, verified company context unless noted. The server always derives tenant ID from active membership.

## Implemented endpoint groups

- Financial years: `GET/POST /financial-years`, `GET /financial-years/active`, `POST /financial-years/:id/close`, `POST /financial-years/:id/reopen`.
- Masters: `GET/POST /item-categories`, `GET/POST/PATCH /units`, `POST /units/:id/deactivate`, `GET/POST/PATCH /items`, `POST /items/:id/deactivate`, `GET/POST /items/:id/conversions`, `GET/POST /hsn-codes`, `GET/POST /gst-configurations`, `GET/POST /suppliers`, `GET/POST /customers`.
- Locations: `GET/POST /warehouses`, `GET /warehouses/:id/locations`, `POST /warehouses/:id/locations`.
- Stock: `POST /stock-documents`, `GET /stock-documents`, `GET /stock-documents/:id`, `POST /stock-documents/:id/post`, `POST /stock-documents/:id/reverse`.
- Reads and alerts: `GET /inventory/balances`, `/inventory/ledger`, `/inventory/summary`, `/inventory/low-stock`, `/inventory/reconciliation`, `/inventory/reports/:report`.

List endpoints implemented with pagination include items, categories, parties, documents and ledger. Other master lists return bounded company-scoped records. **Client upgrade required.** Create, draft edit, post and reverse require both Idempotency-Key (8–128 characters) and X-Stock-Company. Missing headers return HTTP 400. A mismatch with the active company returns HTTP 409 COMPANY_CHANGED. Retry with the same operation, key and payload. A changed payload under a claimed key returns HTTP 409 IDEMPOTENCY_CONFLICT. Create and reverse return 201 and post returns 200. See [Transaction rules](TRANSACTION_RULES.md).

## Restricted/deferred API behavior

- Negative-stock override is rejected pending valuation policy.
- GST resolution/quote is not exposed pending jurisdiction rules.
- PATCH /stock-documents/:id replaces a draft’s editable values and lines under its own idempotency key. It returns 200 and preserves the document number and type. Internal locations support PATCH /locations/:id for name, code and activity. Locations keep their parent after creation. Item and warehouse patches support activity changes.
- Projection rebuild is not exposed. Reconciliation only reports differences.
- Export endpoints are not implemented.

## Phase 3 inventory endpoints

- `GET/PATCH /inventory/valuation-policy` reads or edits company costing before first posting. To edit, send `X-Stock-Company` with `company.edit`.
- `GET /inventory/batches`, `GET /inventory/serials` and `GET /inventory/expiry` return paginated posted tracking records.
- `GET/PATCH /inventory/reorder` reads recommendations or saves the SKU policy, optionally for a warehouse. Mutations require `items.manage` and `X-Stock-Company`.
- `GET/POST /inventory/reservations` and `POST /inventory/reservations/:id/release` expose inventory holds. Mutations require `inventory.issue` and `X-Stock-Company`.
- Ledger filters accept `itemId`, `categoryId`, `warehouseId`, `locationId`, `parentLocationId`, `financialYearId`, `movementKind`, `type`, `from`, `to`, `batchNumber`, `serialNumber`, `search` and chronological `sort`.

See the [Phase 3 inventory contract](PHASE3_INVENTORY.md) for movement metadata, costing and producer requirements.


## Phase 3 acceptance endpoints

- `POST /stock-documents/:id/dispatch` posts the draft manifest into transit. `POST /stock-documents/:id/receive` posts its full receipt with `financialYearId`, `effectiveDate` and optional `remarks`. Both require company and idempotency headers along with transfer and approval permissions.
- `GET /inventory/reports/historical-balances` and `/weighted-ageing` read the ledger as of `to`, defaulting to the current company business date.
- `GET /inventory/reports/physical-counts` reads verified lines, including matching counts. `GET /inventory/reports/damaged-rejected` includes movements at retained locations and loss adjustments.
- Warehouse and bin creation supports `stockCondition` of `AVAILABLE`, `DAMAGED` or `REJECTED`. Before posting history exists, the location can be edited through the existing master API.
