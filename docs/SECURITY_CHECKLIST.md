# Phase 1 Security Checklist

Status recorded during remediation; items marked pending require the isolated PostgreSQL test database and final migration run.

## Authentication and account ownership

- [x] Password reset token disclosure requires explicit development labels and opt-in.
- [x] Production rejects development token exposure and validates HTTPS origins, database URL, and email provider configuration.
- [x] Sessions remain HttpOnly, SameSite=Lax, eight-hour, digest-backed; Secure is default unless both environment labels agree on local mode.
- [x] Registration creates a pending request. Approval creates the user without granting a session or membership.
- [x] Email verification and reset tokens are random, hashed at rest, expiring and single-use.
- [x] Reset revokes all sessions and other live reset tokens.
- [x] Email delivery has a provider-independent HTTPS JSON boundary; delivery failure is not reported as success.
- [ ] Integration verification of token expiry, reuse, and session revocation.

## Company authorization and role assignment

- [x] Invitations defer membership creation until acceptance by the verified matching email.
- [x] Invitation creator authority, target role permissions, company status, expiry, token use and email ownership are checked on acceptance.
- [x] Self-role changes and self-invitations are blocked.
- [x] Company Admin role assignment requires current Company Admin authority and permission ceiling.
- [x] The reserved seeded `SUPER_ADMIN` role cannot be granted or edited by company membership APIs.
- [x] Membership IDs and role IDs are scoped by active company and company-owned role relationship constraints.
- [x] Company switching revalidates active membership and company status in the session update transaction.
- [x] Phase 1 integration verifies escalation denials, multi-company context and revocation on the isolated database.

## Database and tenant boundaries

- [x] `stockerp` pre-change backup created and archive listing verified.
- [x] Test runner requires `DATABASE_URL_TEST`, `_test` database suffix, and a database distinct from `DATABASE_URL`.
- [x] Test runner deploys tracked migrations only to the checked test DB and cleanup uses explicit created IDs.
- [x] No table reset, truncate or global permission cleanup was performed. Runtime grants were exercised only in the isolated test cluster.
- [x] Runtime/migration connection separation is prepared through `DATABASE_URL` and a `DATABASE_URL_MIGRATION` deploy wrapper.
- [x] RLS and transaction-local tenant context strategy documented; no speculative policy is applied to nonexistent business tables.
- [x] Identified isolated PostgreSQL databases before migrations or fixture writes.
- [x] Verified additive migration deployment and live PostgreSQL catalog on isolated fresh and upgrade databases.
- [x] Exercised restricted runtime privileges in the isolated test cluster.
- [ ] Verify grants on the intended release environment during approved rollout.

## Browser and operations

- [x] Central API handling clears browser query cache and routes 401 responses to login.
- [x] Logout and company switching signal other tabs; company permissions are refreshed after switching.
- [x] Navigation is filtered by current server-provided permissions; backend checks remain authoritative.
- [x] CSRF origin guard remains active for cookie-authenticated writes.
- [x] In-memory rate limiting is abstracted behind an atomic `RateLimitStore` contract; multi-instance shared implementation is not included.
- [ ] Final production build and frontend session-flow verification.
# Phase 2 inventory controls

- [x] Inventory derives the active company and permissions from the authenticated membership.
- [x] Composite tenant keys and PostgreSQL ledger guards validate document, line, tenant, item, movement type, quantity, and location as applicable.
- [x] Posted lines reject update, deletion and reparenting. Ledger and audit mutation guards cover update, delete, and truncate.
- [x] Posting, reversal, and related period/master writes share a company lock and commit with transactional audit records.
- [x] Keyed create, post and reversal support replay and reject mismatched payloads. The stock form retains pending keys and the draft ID.
- [x] A database check and API validation enforce nonnegative on-hand quantities.
- [x] System-role grants are backfilled to the new-company policy without granting negative override, reopen or reconciliation.
- [ ] Before rollout, verify runtime role ownership, inherited grants and effective privileges on the intended target. Keep the migration account separate.
- [ ] Review the intended target's migration status, existing ledger and balances, and a verified backup before an approved deployment.
- [ ] Complete GST business rules and controlled projection recovery in their own scope.

See [Phase 2 remediation](PHASE2_REMEDIATION_REPORT.md) for verification and rollout status and [owner-controlled registration approval](OWNER_REGISTRATION_APPROVAL.md) for registration checks.

## Phase 2 acceptance

Verify both stock mutation headers, post-lock session and permission checks, enabled ledger/document/line/audit triggers, and denial of ledger/audit mutation privileges for the deployment runtime account. Auth and Gmail tests retain audit records. Give Gmail exclusive use of its test database.
