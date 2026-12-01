# Phase 2 deployment preparation

The release candidate was exercised on isolated PostgreSQL 16 databases. This work applied no migrations to development or production.

## Migration path

- 20261125130000_phase2_inventory adds inventory models, tenant composite relationships, overlap and hierarchy guards, and append-only ledger protection.
- 20261126090000_phase2_remediation backfills posting order, enables line and ledger insert safeguards, protects audit events, and updates permissions for existing system roles.
- 20261126100000_phase2_acceptance adds committed response snapshots, unique inverse links, ledger amount validation, and stricter document metadata and lifecycle checks.

See [Phase 2 testing](PHASE2_TESTING.md) for the fresh installation, upgrade and restricted-role checks.

## Before an approved deployment

Identify the target and check pending migration names, backups, runtime and migration roles, existing stock balance reconciliation, and duplicate legacy reversal links. Review legacy movement completeness and effective dates before relying on historical replay. Duplicate historical inverse links must be resolved through the approved data process before adding the unique index.

Deploy the API and frontend together during an approved inventory write pause. Older clients need the required stock mutation headers described in [Inventory API](INVENTORY_API.md). Query the target catalog and verify privileges during rollout. Phase 2 verification has not authorized a deployment or Phase 3 work.
