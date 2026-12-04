# Admin A2-FAS: Incident Runbook — Authorization Evidence Boundary

Owner: security owner (David). Participants: platform owner, DBA. Synthetic examples only; never paste secrets,
tokens or database URLs into tickets or chat.

## 1. Triggers

| Trigger | Severity |
|---|---|
| Monitoring job exit 2 (`reconcileFindings`, `ledgerProblems` or `exportFindings` non-empty) | **P1** |
| Suspected leak of `ADMIN_AUTHZ_EVIDENCE_KEY` (env dump, log, laptop with `cli.env` lost) | **P1** |
| Suspected leak of the runtime or CLI database credential | P2 (the boundary refuses forged writes; rotate anyway) |
| Owner credential used outside an approved change window | **P1** |
| Monitoring job exit 1 twice in a row | P2 (blind) |
| Production errors `AUTHZ_EVIDENCE_INVALID` / `AUTHZ_EVIDENCE_REPLAYED` in backend logs | P2 — either a deployment mismatch (wrong key id/key) or someone probing with stolen evidence |

## 2. P1: findings from reconciliation / ledger verification

1. **Contain (minutes).** Set `ADMIN_STAFF_GOVERNANCE_ENABLED` to unset (governance → 503) in the backend environment and
   redeploy. If a `staff_role_assignments` or `staff_accounts` row is among the findings, suspend the affected staff
   account(s) via a restrictive SQL update by the DBA (restrictive writes need no evidence) and revoke their sessions:
   `UPDATE staff_sessions SET "revokedAt" = now(), "revokeReason" = 'INCIDENT' WHERE "staffAccountId" = '<id>' AND "revokedAt" IS NULL;`
2. **Preserve.** Run the monitoring job once more (so the exported copy contains everything up to now), and take a Neon
   branch/snapshot of the database. Do not "fix" rows before the snapshot.
3. **Classify each finding.**
   * `MISSING_EVIDENCE` / `EVIDENCE_NOT_IN_LEDGER` on a non-legacy row → the row was written while a guard was disabled
     (owner/superuser DDL) or copied in from elsewhere. Check `pg_stat_activity` history / Neon audit log for owner
     sessions and the change calendar.
   * `MAC_MISMATCH` / `ENTRY_HASH_MISMATCH` / `UNKNOWN_KEY` → the ledger was modified by someone acting as the custody
     role or a superuser. Compare with the exported copy (the copy wins).
   * `EXPORTED_ENTRY_ALTERED` / `EXPORTED_ENTRY_MISSING` → an entry that was already exported has since been rewritten
     or deleted in the database. This is owner/superuser-level access (append-only triggers disabled, or the custody
     role). It holds even when `verify_ledger` and `reconcile` are clean, because the rewrite may be internally
     consistent. The exported record is authoritative; treat the affected rows as suspect.
   * `LATE_ENTRY_OUTSIDE_WINDOW` → an entry appeared below already-exported sequence numbers with an old `recordedAt`.
     Either a long-stalled transaction (check `pg_stat_activity` and backend logs at that time) or a retroactively
     inserted entry (owner/custody role). Treat it as the latter until shown otherwise.
   * `EXPORT_FILE_ALTERED` / `EXPORT_CHAIN_BROKEN` / `EXPORT_DUPLICATE_SEQ` / `EXPORT_TRUNCATED` → the **destination**
     was tampered with, or (directory destination) lost. Check the destination's access logs (S3: CloudTrail data
     events) and who controls the `exportHead` anchor.
     * Do not delete or "repair" objects. The job keeps re-exporting missing entries from the database, so new records
       are not lost while the incident is open.
     * Entries that were deleted from both places cannot be recovered from this copy.
   * **No finding does not mean no compromise.** A compromised backend minting valid evidence for guard-passing writes
     produces a clean run (R3). If a backend compromise is suspected, review the exported ledger for the suspected
     window by hand: who wrote what, compared with staff requests (`ADMIN_A2_AUTHZ_MONITORING.md` §4/§5).
4. **Remediate** through governance, never by deleting evidence: revoke forged role assignments (restrictive), offboard
   or re-recover affected accounts through the normal maker-checker / independent recovery flows, rotate the owner
   credential, then rotate the evidence key (§4).
5. **Close** with a written timeline. Re-enable governance only after `reconcile()` and `verify_ledger(0, max)` are clean
   (legacy rows are expected to remain exempt).

## 3. P1: evidence key leak

The leaked key lets its holder mint evidence **if** they also have a database credential that can write the protected
tables (runtime, CLI or owner). Every such write is still recorded in the ledger with its DB user.

1. Install a new key as the custody role (DBA):
   `psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-v2 -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql`
   (prompts for the key; generate it with `node scripts/generate-admin-secrets.mjs v2`).
2. Set `ADMIN_AUTHZ_EVIDENCE_KEY_ID=authz-v2` and `ADMIN_AUTHZ_EVIDENCE_KEY` in the backend environment **and** `cli.env`;
   redeploy.
3. Retire the leaked kid **immediately** (do not wait):
   `psql "$OWNER_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-v1 -v retire=1 -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql`
   From this moment evidence under the old kid is refused. Existing ledger entries still verify (`verify_ledger` keeps
   reading retired keys); keys are never deleted or reused.
4. Rotate the runtime and CLI database passwords (the leak may have included them).
5. Review the exported ledger from the estimated leak time: every entry with the old kid after that time is suspect;
   map `rowId`s to staff, approvals and role assignments and remediate as in §2.4.

## 4. Planned key rotation (no incident)

Yearly or on staff change of the platform owner: install new kid → deploy backend + CLI → confirm new ledger entries
use the new kid (`ledger_entries`) → retire the old kid. Evidence is minted immediately before each write and is valid
for at most 5 minutes, so no in-flight evidence spans the switch for longer than that.

## 5. P2: runtime / CLI database credential leak

1. Rotate the role password (DBA: `ALTER ROLE starfetch_app PASSWORD …` via the Neon SQL editor, then update the backend
   environment and redeploy). Same for `starfetch_admin_cli` and `cli.env`.
2. Run the monitoring job with `--full`. With the boundary in place a credential-only attacker cannot create sessions,
   step-up grants, approvals, role assignments, password hashes or authenticators; the ledger shows no entries they
   could have produced. They **could** read data (R6) and perform restrictive writes (suspend, revoke sessions): review
   `staff_accounts` status changes and session revocations in the business audit log.

## 6. Deployment mismatch (`AUTHZ_EVIDENCE_INVALID: unknown or retired evidence key`)

The backend or CLI runs with a kid that is not ACTIVE in the database. Check `ADMIN_AUTHZ_EVIDENCE_KEY_ID` against
`SELECT kid, status FROM admin_authz.evidence_keys` (DBA, `SET ROLE starfetch_authz`). Fix the configuration; never
re-activate a retired kid.
