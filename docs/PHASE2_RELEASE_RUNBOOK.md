# StockERP Phase 2 release runbook

**Deployment readiness is NOT VERIFIED. Hold deployment.** This runbook covers preparation on approved isolated systems. The cutover steps require a separate release authorization.

## Verification record

| Check | Result | Evidence |
|---|---|---|
| Current working-tree inventory | PASS | Reviewed 39 individual files and mapped runtime, migration, test and documentation dependencies below. |
| Complete named audit and audited path list | NOT VERIFIED | The audit was unavailable. The supplied hold conclusion and repository reports were reviewed. |
| Prisma and application build | PASS | Prisma 6.19.3 generated and validated the client. A clean extraction installed from the lockfile. All three workspaces typechecked and built, and all four Phase 2 unit tests passed. |
| Release archive contents | PASS | Both archives contained all eight migrations, including remediation and acceptance. The build archive included the generated client schema and native engine. SHA-256 checks passed. |
| Isolated synthetic backup, restore and upgrade | PASS | PostgreSQL 16 restored the custom-format backup into an empty database. Legacy findings matched before restore and after upgrade. Both release migrations applied and all nine guard attachments passed catalog checks. All eight migrations also applied on an empty database. |
| Synthetic trigger and restricted runtime checks | PASS | Two integrity tests and 18 HTTP tests passed. PostgreSQL effective privilege assertions ran with the restricted login. Pre-upgrade post and reverse claims replayed, including changed-payload conflict, and the API reversed an eligible legacy receipt. |
| Intended migration role | NOT VERIFIED | The synthetic cluster used its local owner for migration. The intended migration login must apply the release to a role-matched isolated copy. |
| Target data and target backup recoverability | NOT VERIFIED | An approved target-data copy and its restore evidence were unavailable. |
| Target runtime privileges and staged API/frontend pair | NOT VERIFIED | No matching staging deployment or configured target role evidence was available. |

The first rehearsal failed with two test setup errors. The restricted runtime role correctly denied direct ledger deletion before its trigger could fire. The legacy fixture had omitted approval rights. The corrected rehearsal checked the trigger under the isolated owner and kept HTTP acceptance under the restricted account. The final rehearsal log is `/tmp/stockerp-phase2-final.log`.

## Release candidate and inventory

Base commit `31a0ebb1d396e2d5f9e6ea61f27bd2f5444e155e` plus the working-tree files below. Freeze the candidate with a content manifest, since the base commit alone omits the implementation. The initial workspace review covered 39 individual files (22 modified and 17 untracked). Default porcelain grouped those into 36 entries. The named deployment-readiness audit and its 35-path inventory were unavailable in the checkout and the accessible Pages search returned no match. The repository acceptance and remediation reports and the hold verdict supplied with the request informed this preparation.

| Area | Paths relative to the repository |
|---|---|
| API runtime | `backend/src/database/stock-company-transaction.ts`, `backend/src/modules/companies/companies.routes.ts`, `backend/src/modules/inventory/inventory.routes.ts`, `backend/src/modules/inventory/stock-idempotency.ts`, `backend/src/modules/inventory/valuation.ts` |
| Web runtime | `frontend/src/pages/InventoryPages.tsx` |
| Database | `database/prisma/schema.prisma`, `database/prisma/migrations/20261126090000_phase2_remediation/migration.sql`, `database/prisma/migrations/20261126100000_phase2_acceptance/migration.sql` |
| Backend tests | `backend/src/modules/auth/auth.integration.test.ts`, `backend/src/modules/google-gmail/gmail.integration.test.ts`, `backend/src/modules/inventory/inventory.integration.test.ts`, `backend/src/modules/inventory/posting.integration.test.ts`, `backend/src/modules/inventory/valuation.test.ts` |
| Database fixtures | `database/prisma/tests/phase2_catalog.sql`, `database/prisma/tests/phase2_runtime_role.sql`, `database/prisma/tests/phase2_upgrade_fixture.sql` |
| Database verification | `database/prisma/verification/phase2_legacy.sql`, `database/prisma/verification/phase2_permissions.sql` |
| Test runners | `scripts/development/test-phase2.mjs`, `scripts/development/test-phase2-browser.mjs`, `scripts/development/rehearse-phase2.sh` |
| Documentation | Under `docs/`, `API_CONTRACTS.md`, `ARCHITECTURE.md`, `FINANCIAL_YEAR_RULES.md`, `IMPLEMENTATION_PLAN.md`, `INVENTORY_API.md`, `INVENTORY_ARCHITECTURE.md`, `PHASE2_ACCEPTANCE_REPORT.md`, `PHASE2_DEPLOYMENT.md`, `PHASE2_RELEASE_RUNBOOK.md`, `PHASE2_REMEDIATION_REPORT.md`, `PHASE2_TESTING.md`, `PROJECT_PROGRESS.md`, `SECURITY_CHECKLIST.md`, `STOCK_POSTING_RULES.md`, `STOCK_VALUATION.md`, `TRANSACTION_RULES.md`, `WAREHOUSE_LOCATION_MODEL.md` |

An installation needs all eight migrations in order and `migration_lock.toml`. The upgrade baseline is auth/company, Phase 1 security, audit events, Phase 2 inventory, owner registration approval, and Gmail integration (the six directories dated November 24–25). Remediation adds posting order, the balance check, append-only guards and system-role backfill. Acceptance adds response snapshots, the unique inverse index and lifecycle and ledger guards. Keep both in the package even if one already appears as successfully applied on an approved copy. Compare applied names and checksums. Escalate divergent, failed or edited migration history before taking any further action.

### Clean build and package

Use the root lockfile and npm workspaces. The local compile used Node 24.22.1 and Prisma/client 6.19.3. Generate against the packaged schema and build on the deployment OS/architecture with matching libc and OpenSSL so Prisma's native engine can load. Compile shared first via the root build. The backend postbuild copies the generated client and engine into `backend/dist/database/generated`. Vite embeds the API URL at build time. Use the real staging API base ending in `/api/v1` or a tested same-origin `/api/v1` proxy. Keep origin, TLS, cookie settings, trusted proxy settings and email sandbox configuration in staging's secret/config system. Exercise production-mode startup in staging with HTTPS and an approved isolated delivery provider.

To freeze the reviewed working tree, capture the base commit and use the reviewed paths with all tracked dependencies. Verify the untracked list against the inventory before archiving. Perform this from the repository root while edits are paused.

```bash
set -euo pipefail
umask 077
release_dir=$(mktemp -d /tmp/stockerp-phase2-release.XXXXXXXX)
git rev-parse HEAD > "$release_dir/base-commit"
git ls-files -z --cached --others --exclude-standard | LC_ALL=C sort -zu > "$release_dir/source-paths"
xargs -0 sha256sum -- < "$release_dir/source-paths" > "$release_dir/source.sha256"
tar --null --files-from="$release_dir/source-paths" -czf "$release_dir/source.tar.gz"
```

Inspect archive contents for both release migrations and exclude local environment files and backups. Verify the file manifest after extracting. From the frozen source archive in a clean checkout without local dotenv files:

```bash
set -euo pipefail
export DATABASE_URL=postgresql://unused@127.0.0.1:1/unused_test
export SHADOW_DATABASE_URL=postgresql://unused@127.0.0.1:1/shadow_test
npm ci --include=dev
npm run db:generate
node node_modules/prisma/build/index.js validate --schema database/prisma/schema.prisma
npm run typecheck
VITE_API_BASE_URL=/api/v1 npm run build
npm run test:phase2:unit
test -f backend/dist/database/generated/schema.prisma
test -f frontend/dist/index.html
for migration in 20261126090000_phase2_remediation 20261126100000_phase2_acceptance; do
  test -s "database/prisma/migrations/$migration/migration.sql"
done
test "$(find database/prisma/migrations -name migration.sql | wc -l)" -eq 8
tar --mode=a+rX -czf /tmp/stockerp-phase2-build.tar.gz package.json package-lock.json \
  backend/package.json backend/dist shared/package.json shared/dist \
  frontend/package.json frontend/dist database/prisma/schema.prisma database/prisma/migrations
sha256sum /tmp/stockerp-phase2-build.tar.gz
```

Retain the build checksum with the frozen source checksum and the deployment platform metadata. The release builder uses the source archive to make a migration job with the locked Prisma CLI and a separate API runtime with the locked production dependencies (`npm ci --omit=dev` from the artifact root, preserving workspace layout). Start the API with `node backend/dist/server.js` from the artifact root. Serve `frontend/dist` with history fallback for SPA routes and the configured API proxy, if applicable. Verify generated engine startup and an authenticated database-backed read in staging. Migrations use a dedicated migrator identity. Keep migration credentials out of API and web artifacts and runtime environments.

## Isolated upgrade, backup and restore

### Synthetic rehearsal

Run `bash scripts/development/rehearse-phase2.sh` from the package root after Prisma generation. It uses a fresh, retained, temporary PostgreSQL cluster and a loopback port, with no dependencies on existing databases. Use a disposable host or private CI runner because the temporary cluster uses trust authentication. The script exercises all eight migrations on an empty database, applies the first six to a separate database and seeds pre-upgrade data, backs it up, restores it into a third database, and upgrades the restore. It compares legacy checks before and after restore and upgrade and runs live catalog, trigger and restricted-runtime HTTP checks. The fixture contains a deliberate historical effective-date inversion. Expect one inversion and zero other integrity findings. Keep output and the evidence directory path. The script stops the cluster without deleting it.

### Approved target-data rehearsal and backup checklist

1. Obtain an approved encrypted backup or snapshot copy with provenance, capture time, PostgreSQL version, recovery point, and checksum. Use isolated infrastructure with egress blocked to live services and explicitly approved connection aliases. Keep restore logs and data evidence access restricted. Verify database and credential identities before every operation. Never use the workspace's default database configuration.
2. Inspect the archive and verify its checksum. Provision a new empty isolated database and the required extensions, schema owner, roles and grants. Logical data dumps do not capture cluster roles. Reproduce role topology from the approved provisioning configuration, without copying credential hashes into evidence. Restore the archive under the appropriate identity with errors fatal. For a PostgreSQL custom-format archive, the core commands are:

```bash
set -euo pipefail
umask 077
sha256sum -c approved-copy.dump.sha256
pg_restore --list approved-copy.dump > restore-toc.txt
pg_restore --exit-on-error --single-transaction --dbname='service=phase2_restore_owner' approved-copy.dump
psql -X -d 'service=phase2_restore_owner' -v ON_ERROR_STOP=1 \
  -c 'SELECT current_database(), current_user, version()'
```

   To rehearse creating the same archive from a paused, approved isolated source, use `pg_dump --format=custom --dbname='service=phase2_isolated_source' --file=approved-copy.dump` and `sha256sum approved-copy.dump > approved-copy.dump.sha256`. For approved physical backup or PITR, restore to a new isolated instance and verify the recovery point and data before running the same checks.

3. Record restore duration and recovery point. Compare source and restored migration history, per-tenant row counts and quantity/value totals, audit/ledger/idempotency preservation, extension versions, object ownership and grants. On large copies use deterministic ordered streams and checksums for critical tables. Successful archive listing only checks readability. Require a successful restore plus application read and reconciliation before accepting recoverability.
4. From the restored pre-upgrade schema, record reconciliation SQL results and the ordered migration ledger. For row-level preservation, compare sorted per-row hashes across both sides using `md5((to_jsonb(t) - 'postingOrder')::text)` on `StockDocument`, `md5((to_jsonb(t) - 'resultSnapshot')::text)` on `StockIdempotencyRecord`, and `md5(to_jsonb(t)::text)` on `StockLedgerEntry`, `StockDocumentLine`, `StockBalance`, and `AuditEvent`. Order by primary key and pipe the hash streams to SHA-256 with shell pipefail. Compare before any staging smoke writes. Check the expected system-role grant additions separately and confirm no custom or sensitive grant changes.
5. Verify the migration principal and apply the exact packaged bytes to the isolated restore. Inject the approved isolated migration connection into `DATABASE_URL` via the secret manager and set any required shadow URL to an isolated database. Use the direct CLI because the repository's deployment wrapper is gated to a database named `stockerp`. Use a single migrator. Record duration, lock waits and result for each migration. Before migration, Prisma status can exit nonzero for pending migrations. Compare its reported pending set with the expected set and stop on unexpected history, failed migrations or connectivity errors.

```bash
node node_modules/prisma/build/index.js migrate status --schema database/prisma/schema.prisma
node node_modules/prisma/build/index.js migrate deploy --schema database/prisma/schema.prisma
node node_modules/prisma/build/index.js migrate status --schema database/prisma/schema.prisma
psql -X -d 'service=phase2_restore_migrator' -f database/prisma/tests/phase2_catalog.sql
psql -X -d 'service=phase2_restore_migrator' -c \
  'SELECT migration_name, checksum, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back FROM "_prisma_migrations" ORDER BY started_at'
```

6. Repeat reconciliation and fingerprints, verify effective grants as described below, and run the target-data replay matrix and staging smoke checks. Record restore and cutover timings against approved RPO/RTO and maintenance windows.

### Legacy reconciliation and historical replay

```bash
psql -X -d 'service=phase2_restore_reader' -f database/prisma/verification/phase2_legacy.sql
```

Negative balances and duplicate inverse links can prevent migration. Hold on any ledger/balance mismatch, invalid movement, missing movement, inconsistent reversal pair, invalid document or idempotency reference, or malformed hash. For chronology inversions or drafts behind item history, record affected scope and obtain business disposition before release. Migrations preserve these dates and amounts. Review findings through read-only, tenant-scoped queries on the copy. For a nonzero finding, rerun the relevant SELECT with its existing joins and predicates, projecting tenant and record IDs into restricted evidence. Any correction requires its own approved process.

Use the synthetic tests for reproducibility and a separate approved writable copy of actual target history to verify compatibility. Select representative legacy post/reverse claims with original payload and key from approved request records, without printing the key or payload. Post hashes the exact serialized `{id,body}` and reverse hashes `{id,reason}` after input parsing. A database hash alone cannot reconstruct the original request.

| Case | Expected evidence |
|---|---|
| Historical post replay, including an already reversed original | HTTP 200 with same document ID and current state through the null-snapshot fallback. No new movements, claims or stock audit events. |
| Historical reversal replay | HTTP 201 with the pre-existing inverse ID. Exact ledger and balance unchanged. A changed request under the same key returns HTTP 409 `IDEMPOTENCY_CONFLICT`. |
| Fresh reversal of an eligible legacy receipt or transfer | Each original movement has exactly one inverse with opposing signed quantity and value and identical unit cost. Re-test the same request and key and confirm one committed inverse. |
| Unsafe legacy reversal | Later active item dependencies, a missing eligible open period, and negative stock are rejected. Confirm no partial document, claim, balance, movement or stock audit change. |
| Tenant and role boundary | Switch active company and retry the old company-bound mutation. Expect 409 `COMPANY_CHANGED` for an otherwise authorized session. A role without approval/cancel receives 403. |

Record unavailable original requests or missing data categories as NOT VERIFIED for those cases.

### Effective runtime and migration permissions

```bash
psql -X -d 'service=phase2_restore_runtime' -v migration_role="$PHASE2_MIGRATION_ROLE" \
  -f database/prisma/verification/phase2_permissions.sql
psql -X -d 'service=phase2_restore_migrator' -v ON_ERROR_STOP=1 \
  -c 'SELECT current_database(), session_user, current_user'
```

Use the real configured runtime login on the copy. Verify role separation and membership, schema rights, migration history isolation, ledger/audit SELECT and INSERT with mutation denied, posting sequence usage without UPDATE, and migration role ownership and backfill access. Review the emitted individual DML matrix against the application's required operations and approved grants. Capture actual migrator execution on a role-matched disposable restore to establish DDL privileges. The synthetic role fixture is for its own cluster only. Verify applied indexes, trigger attachments, enabled status and deferrability using the catalog script.

## Staging smoke on the release pair

Install the exact API and browser artifacts from the same frozen build. Use two test companies with synthetic stock and authorized approver, Store Keeper and read-only accounts on the staging copy. Record artifact IDs, request IDs, HTTP status, and before/after database counts and totals. Keep cookies, keys, payloads with private information, and database URLs out of logs.

| Flow | Pass criterion |
|---|---|
| Deployment and health | `curl -fsS "$STAGING_API_BASE/health"` returns the StockERP health envelope. Frontend loads and refreshes a deep route. Authenticated inventory read independently verifies the database and runtime login. |
| Browser transport | HTTPS, API base, same-origin routing or credentialed CORS/preflight, origin guard, session cookie, and both stock headers work through the deployed proxy. |
| Inventory | Open a period, create and edit opening stock draft, post, then create a receipt, issue, transfer and adjustment. Confirm role-gated actions, displayed quantities/values, matching API responses, ledger, balance and reports. |
| Recovery | On synthetic records, intercept the response after each create/edit/post/reverse reaches the API. Reload the same tab and retry. Same result ID and exactly one committed effect. Change payload with the same key and confirm 409. Switch companies while pending and verify company-bound recovery. |
| Guardrails | Verify unauthorized writes, missing headers, cross-company access, insufficient stock and closed-period posting. Confirm no stock or success audit side effects for rejected writes. |
| Reversal and history | Reverse the latest eligible synthetic transfer and reconcile both locations and audit records. Execute applicable legacy cases on the approved copy before sign-off. |
| Regression | Login, switch company, logout, role changes, basic non-stock routes and owner-registration/Gmail flows with external delivery sandboxed. |

The repository browser runner uses Vite and a loopback Express harness. It supplements this matrix and cannot establish proxy, hosting or exact deployed-pair behavior.

## Approved cutover and rollback

1. Require the complete audit, signed artifact manifest, passing approved-copy and staged-pair evidence, restores meeting recovery objectives, and DBA/release/business sign-off. Assign release lead, DBA, operator and rollback decision owner. Agree maximum lock wait, cutover duration, and abort thresholds before approval.
2. Enter maintenance, drain API traffic and pause all application/database writers, including jobs and integrations. Record the backup recovery point; require a verified recovery route. Reconfirm identity, history and signed checksums before invoking the migrator.
3. Apply migrations once, with writers paused. Validate history, catalog, reconciliation and role contracts. Route the matching API and frontend together, invalidate stale HTML/assets as applicable, and smoke-test through the real ingress. Hold write traffic on any failed check. Resume writers only on recorded authorization. Watch migration/application errors, lock waits, HTTP conflicts, reconciliation and audit.
4. **Before any migration commits**, restore the previous matched pair only after confirming no schema changes or unresolved failed migration state. **After either migration commits**, keep writers paused. The previous API's reversal path inserts lines against an already posted header, which can fail under the new database guards. Old frontend bundles omit some required headers against the candidate API. Retaining the new schema and rolling forward with a separately verified compatible pair is one recovery route. There is no verified downgrade migration.
5. For database rollback, recover the verified pre-cutover backup/PITR into a new isolated destination, validate data, history, permissions and matching older binaries, then obtain approval for redirecting traffic. If writes resumed, preserve the current instance and reconcile post-recovery-point transactions before switching. Reverting to an earlier recovery point can lose committed changes. Never drop, reset or overwrite the deployment database or delete historical records as part of this plan. Do not blindly repeat deployment or manipulate Prisma migration history after a partial or failed upgrade.
