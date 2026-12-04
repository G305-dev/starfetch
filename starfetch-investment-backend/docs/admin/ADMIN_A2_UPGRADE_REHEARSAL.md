# Admin A2: A1 → A2 Upgrade, Rehearsal Evidence, Forward-Fix, Rollback and DB Recovery

**Never reset, re-bootstrap or "re-seed" production.** The production database already holds the A1 state: two
enrolled Super Admins, one of them recovery-restricted (`STAFF_RECOVERY_CODE_LOGIN_RESTRICTED` /
`SECURITY_REVIEW_REQUIRED`, `RECOVERY_REVIEW_PENDING` on login, recovery authorization `RESTRICTED_PENDING_SECURITY_REVIEW`).
The A2 upgrade is a pure additive migration on top of that state. The restricted Super Admin is recovered **after** the
upgrade by the unrestricted Super Admin through the independent recovery authorization (A2-IR correction;
`ADMIN_A2_EMERGENCY_RECOVERY_RUNBOOK.md` §4.0); the emergency flow is not needed. There is no SQL unlock.

## 1. What the A2 migration changes

`prisma/migrations/20261202120000_admin_a2_staff_governance/migration.sql`:
- New tables: `admin_approval_requests`, `staff_provisioning_tickets` (plus their guard triggers and CHECKs).
- New nullable columns on existing admin tables (`staff_role_assignments.revokedApprovalId`,
  `staff_role_approvals.approvalRequestId`, `staff_recovery_authorizations.approvalRequestId/approvedAt/completedAt`).
- Replaced A1 guard functions so that the recovery restriction can be cleared **only** by a COMPLETED recovery
  authorization, and role assignments need an executed approval.
- No investor table is touched; no existing row is rewritten.

`prisma/migrations/20261204120000_admin_a2_independent_recovery/migration.sql` (A2-IR correction, applied after the A2
migration; the A2 migration file is unchanged):
- No new table, column or grant; no row rewritten. Replaces CHECK constraints / guard functions on
  `admin_approval_requests` and `staff_provisioning_tickets` and adds one unique partial index
  (`admin_approval_requests_single_authorizer_grant`), so that an APPROVED `STAFF_RECOVERY_COMPLETE` may carry
  `checkerKind = SINGLE_AUTHORIZER` (no checker) only under the IR conditions, re-verified by the trigger against the application-written session and step-up records (consistency check, not independent MFA verification; see `ADMIN_A2_DB_TRUST_BOUNDARY.md`).
- Installs on a fresh database and on an A2 database (A1 → A2 → A2-IR, or A2 → A2-IR); `ADMIN_A2_DB_PRIVILEGES.sql` grants are unchanged (A2-WS only replaced its `\g /dev/null` psql meta-command with a portable `\gset`).

## 2. Production upgrade procedure

| # | Step | Who | Check |
|---|---|---|---|
| 0 | Approvals: David (release), owner decisions ER-1…ER-4 recorded; the A2 flags stay **off** for this deploy | David | change ticket |
| 1 | Create a Neon branch `pre-a2-<date>` from production (instant copy-on-write) and note the LSN/timestamp | DBA | branch exists |
| 2 | **Dry run on the branch:** `prisma migrate deploy` as the owner, then `ADMIN_A2_DB_PRIVILEGES.sql`, VERIFY, NEGATIVE ×3 (`ADMIN_A2_DB_PRIVILEGES_RUNBOOK.md`) | DBA | all pass |
| 3 | On the branch: snapshot checks before/after (§4 queries) — staff, roles, factors, restriction, audit chain | DBA | identical |
| 4 | Production: `prisma migrate deploy` as `neondb_owner` (applies only the A2 migration) | DBA | `1 migration applied` |
| 5 | Production: grants + VERIFY + NEGATIVE ×3 | DBA | as step 2 |
| 6 | Deploy the A2 backend with `DATABASE_URL` = `starfetch_app`; `ADMIN_STAFF_GOVERNANCE_ENABLED` and `ADMIN_EMERGENCY_RECOVERY_ENABLED` unset | Platform | `/health` OK; A2 routes 503 `FEATURE_UNAVAILABLE` |
| 7 | Smoke: the unrestricted SA logs in (A1 credentials + MFA); the restricted SA still gets `RECOVERY_REVIEW_PENDING`; `node dist/admin-cli/main.js verify-audit-chain` as the CLI role → intact | Operator | as stated |
| 8 | After approval: set `ADMIN_STAFF_GOVERNANCE_ENABLED=approved-v1`; SA-1 recovers SA-2 by independent recovery authorization (runbook §4.0; emergency recovery stays off) | David + operator | runbooks |

## 3. Rehearsal (sandbox, synthetic data only)

Scripts in `rehearsal/` of the A2 deliverable folder (`run-all.sh` runs stages 1–4 and the rollback verification):

| Stage | What | Result (evidence in `evidence/rehearsal/`) |
|---|---|---|
| 1 | Fresh isolated DB with the **A1 schema only** (20 migrations) and the A1 grants; the **A1 code** (worktree of base `6f35256`) produces production-shaped data: SA-1 and SA-2 enrolled (TOTP, recovery codes), SA definition v2 APPROVED (bootstrap approval H-08), a live session, SA-2 restricted by a recovery-code login, 16 audit events, investor users / refresh tokens / joint account / joint invitation | `10-stage1-2.txt`, `11-pre-migration-state.txt` |
| 2 | Row fingerprints of all 64 A1 tables, audit hashes, `prisma migrate deploy` with A2 code (applies only the A2 migration), A2 grants + VERIFY + NEGATIVE 31/15/10, comparison | **175 rows in 64 tables byte-identical**; staff/roles/definitions/factors/codes/sessions/restriction/investor identical; every audit `sequence/action/eventHash` identical, chain intact; new columns NULL; admin schema drift 0 (`12`–`19`) |
| 3 | U-01…U-04 (`test/admin-a2-upgrade-rehearsal.e2e-spec.ts`) against the migrated data with the app as `starfetch_app`: A1 session and credentials of SA-1 still work; SA-2's restriction survives and no staff path lifts it; SA-2 recovers through E1 (SA-1 requests with step-up; cool-off; one authority signs; old credentials refused; NEW password + NEW TOTP → ACTIVE); audit chain intact | 4/4, 0 permission errors; the 16 A1 events are the unchanged prefix of a 37-event chain (`20`–`22`) |
| 4 | Operator CLI binary as `starfetch_admin_cli` on the migrated data (`verify-audit-chain`, `mfa-key-usage`, `purge-nonces`, authority commands while disabled) | all expected, 0 permission errors (`20-stage3-4.txt`) |
| R | Rollback verification R1–R6 | §6, `30-rollback.txt` |
| E2 | **Real-time total-lockout drill** with the CLI binary as `starfetch_admin_cli`, real 3600 s cool-off on the DB clock, two OpenSSL Ed25519 keys | `drill-e2/drill.txt` (see the emergency runbook §5) |

Re-run: `bash rehearsal/run-all.sh` then `scripts/resetdb.sh && scripts/priv-setup.sh`. The drill:
`bash rehearsal/drill-e2-full.sh` (about 65 minutes).

## 4. Production verification queries (read-only, owner or auditor)

```sql
SELECT email, status, "recoveryReviewRequiredAt" IS NOT NULL AS restricted FROM staff_accounts ORDER BY email;
SELECT s.email, a."roleKey", a.status FROM staff_role_assignments a JOIN staff_accounts s ON s.id = a."staffAccountId" ORDER BY 1, 2;
SELECT "roleKey", status, version FROM staff_role_definitions WHERE status <> 'UNAPPROVED_BASELINE' ORDER BY 1, 3;
SELECT count(*), max(sequence) FROM admin_audit_events;
SELECT coalesce(admin_audit_chain_first_break()::text, 'NONE (intact)');
SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY finished_at DESC LIMIT 3;
```
Record the output before step 4 and after step 5; everything except the migration list must be identical.

## 5. Forward-fix (the default remedy)

Once the A2 migration is applied, problems are fixed **forward**:
- **Code defect in A2 features:** switch `ADMIN_STAFF_GOVERNANCE_ENABLED` / `ADMIN_EMERGENCY_RECOVERY_ENABLED` off
  (the A2 build then behaves like A1: every A2 route answers 503 `FEATURE_UNAVAILABLE`, proven by G-16 and R-11) and
  deploy a fix. Redeploying the A1 image on the A2 schema was **not** rehearsed; do not rely on it.
- **Schema defect:** a new reviewed migration (`prisma migrate dev --create-only` in a branch, rehearsed with
  `run-stage1-2.sh` against a copy), then the grant script (it refuses unclassified tables/columns until the matrix is
  extended).
- **Governance data needing correction:** through the product (cancel/reject requests, revoke roles via approvals). Never
  edit `admin_approval_requests`, assignments or audit rows by hand; the triggers refuse it and that is intended.

## 6. Rollback (only before any A2 state exists)

`docs/admin/sql/ADMIN_A2_ROLLBACK.sql` reverts the schema to A1 exactly, and **refuses** unless the A2 migration is the
latest applied migration and no A2 governance state exists (no approval requests, no tickets, no non-NULL A2 columns, no
progressed recovery authorizations). After the first approval request, the only options are forward-fix or DB recovery.

```bash
psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v operator="<name>" -v approval_ref="<CHG-…>" \
  -f docs/admin/sql/ADMIN_A2_ROLLBACK.sql
# then: ADMIN_A1_DB_PRIVILEGES.sql (A1 grants) and redeploy the A1 backend image
```
Verified (R1–R6): refusal when A2 state exists leaves schema/audit untouched; missing operator/approval_ref refused;
rollback before use gives a `pg_dump -s` identical to A1 (3434 lines), restores the A1 guards, keeps the restriction,
writes `ADMIN_SCHEMA_A2_ROLLED_BACK` to the audit chain (intact); second run refused; `migrate deploy` re-applies A2 and
equals a fresh A2 schema.

### 6.1 With the A2-FAS boundary installed

`ADMIN_A2_ROLLBACK.sql` refuses while `20261210120000_admin_a2_authz_evidence_boundary` is the latest applied migration.
Order: export the ledger (monitoring job) → `ADMIN_A2_AUTHZ_ROLLBACK.sql` (FAS → A2-WS, evidence archived in
`admin_authz_archive_<ts>`) → the A2-WS version of `ADMIN_A2_DB_PRIVILEGES.sql` + VERIFY → only then `ADMIN_A2_ROLLBACK.sql` under its own
preconditions. Details: `ADMIN_A2_DB_PRIVILEGES_RUNBOOK.md` §8.3. Verified on disposable synthetic databases
(A1 → A2-WS → FAS → FAS rollback = A2-WS schema → A2 rollback = A1 schema, 3434 lines).

## 7. Database recovery (disaster)

- **Before step 4 failed / partial:** the migration runs in one transaction; a failure leaves A1 intact. Fix and retry.
- **Data loss / corruption after the upgrade:** restore with Neon point-in-time restore into a **new branch** at a
  timestamp before the incident, verify with §4 + `verify-audit-chain`, then switch the endpoint. Re-run the grant script,
  VERIFY and NEGATIVE on the restored branch (grants are per database).
- Keep the `pre-a2-<date>` branch for at least 30 days.
- Never restore by re-running bootstrap: bootstrap refuses once any staff account exists, by design.
