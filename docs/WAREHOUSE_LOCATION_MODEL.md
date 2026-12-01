# Warehouse and Location Model

See [Phase 2 testing](PHASE2_TESTING.md) for database and API acceptance checks.

Hierarchy: Warehouse → Rack → Shelf → Bin. Warehouse and Bin can bear stock; Rack and Shelf are organizational. Every descendant records company and warehouse identity. Composite parent keys and a PostgreSQL trigger enforce company/warehouse ownership and parent type.

Location codes are unique within a warehouse. Stock posting takes the company lock and blocks non-zero direct Warehouse balances when Bin balances exist, and vice versa. Historical ledger rows retain their original location foreign key. Warehouse and internal location activity can change under the company lock. A subtree containing nonzero stock or a draft reference cannot be deactivated. Reactivation of an internal location requires active ancestors. Stored parents and ledger location references remain fixed.
