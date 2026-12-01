# Stock posting rules

See [Transaction rules](TRANSACTION_RULES.md) for request binding, idempotency, lifecycle, locking, chronology and database enforcement.

One company opening batch can contain one stock document with multiple lines. Posting finalizes that batch. Normal posting requires a posted opening batch. Correct opening stock through an adjustment with a reason.

Supported documents include opening, receipt, issue, transfer, adjustment and full reversal. Drafts have no effect on stock. GST is excluded from inventory value. Negative on-hand is rejected even when the override permission is present.
