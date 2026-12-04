# Admin A2-FAS: Independent Monitoring of the Authorization Evidence Boundary

Companion to `ADMIN_A2_AUTHZ_BOUNDARY.md`. Status: job implemented (`scripts/admin-authz-monitor.mjs`) and tested
against synthetic PostgreSQL in the Linux sandbox (TB-15). Not scheduled anywhere yet: nothing in production changes
until the platform owner sets it up as described here.

## 1. What is independent, and what is not

| Check | Who can falsify it | Independent of the runtime? |
|---|---|---|
| `admin_audit_events` hash chain (A1/A2) | the runtime role writes it | **No** — consistency evidence only. Not used as proof here. |
| `admin_authz.evidence_ledger` | only the custody role (NOLOGIN); append-only trigger; no privilege for runtime / CLI / auditor / PUBLIC | **Yes, against the runtime and CLI credentials.** Not against the owner/superuser (R1/R2). |
| `reconcile()` — every protected row ↔ its ledger entry | computed inside PostgreSQL by a `SECURITY DEFINER` function owned by the custody role; called with the **auditor** credential | **Yes** (same caveat) |
| `verify_ledger()` — every ledger MAC and entry hash recomputed with the key | same | **Yes** (same caveat) |
| Exported copy in the audit destination | write-once objects (S3 Object Lock COMPLIANCE) in a bucket the backend's AWS role cannot write; or a directory the backend host cannot reach | **Yes, also against the owner/superuser** for everything already exported: a later rewrite of the ledger shows up as a mismatch with the copy |

## 2. The job

`node scripts/admin-authz-monitor.mjs (--dir <path> | --s3-bucket <b> [--s3-prefix p/] [--retain-days 400]) [--full]`
with `ADMIN_AUDITOR_DATABASE_URL` = the **auditor** credential (never the runtime, CLI or owner URL; the job refuses a
superuser).

Each run:

1. Reads the highest exported sequence number **from the destination itself** (file/object names
   `ledger-<from>-<to>.ndjson`), so no runtime-writable state decides what is "already exported".
2. Calls `admin_authz.ledger_entries(<after>, 10000)` repeatedly and writes each batch as a new, never-overwritten
   object (directory: `wx`, mode 0440; S3: `If-None-Match: *`, SHA-256 checksum, Object Lock COMPLIANCE retention).
   Exported fields: `seq, recordedAt, tableName, operation, rowId, dbUser, kid, mac, entryHash`. No claims, token
   hashes, password digests or key material.
3. Runs `admin_authz.reconcile()`: for each of the nine protected tables, each row's `authzEvidence` must be a ledger
   entry for **that table and row** with the same MAC; a row without evidence must be a pre-boundary legacy row or a
   state that never needs evidence (pending authenticator, step-up challenge). Findings: `MISSING_EVIDENCE`,
   `EVIDENCE_NOT_IN_LEDGER`.
4. Runs `admin_authz.verify_ledger()` over the newly exported range (`--full`: the whole ledger). Findings:
   `UNKNOWN_KEY`, `MAC_MISMATCH`, `ENTRY_HASH_MISMATCH`.
5. Prints one JSON summary line; exit `0` clean, `2` findings, `1` could not run.

Sequence gaps are normal (a refused or rolled-back write consumes a number) and are not findings.

## 3. Recommended deployment (no new paid service)

* **Schedule:** every 15 minutes, plus a daily `--full` run. Any scheduler that is *not* the backend: a scheduled
  GitHub Actions workflow in a protected environment, or the platform's existing job runner.
* **Credential:** `ADMIN_AUDITOR_DATABASE_URL` stored only in that scheduler's secret store.
* **Destination:** the existing AWS account (already used for KYC with GitHub OIDC): one S3 bucket created with Object
  Lock enabled, default retention COMPLIANCE ≥ 400 days, versioning on; an IAM role assumable **only** by the monitoring
  workflow via OIDC with `s3:PutObject`, `s3:ListBucket` on that bucket; the backend's role has **no** access. Cost: a
  few KB per day.
* **Alerting:** a non-zero exit fails the workflow → notification to the security owner (David) and the platform owner.
  Exit 2 = **P1** (runbook §2). Exit 1 twice in a row = P2 (monitoring blind).
* **Before a FAS rollback:** run the job and pass its `exportedThrough` as `-v ledger_exported_through` to
  `ADMIN_A2_AUTHZ_ROLLBACK.sql` (the script refuses otherwise).

## 4. Manual checks (DBA, auditor credential)

```sql
SELECT * FROM admin_authz.reconcile();                         -- expect 0 rows
SELECT * FROM admin_authz.verify_ledger(0, 9223372036854775807); -- expect 0 rows
SELECT "tableName", "operation", "dbUser", count(*) FROM admin_authz.ledger_entries(0, 10000)
 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;                            -- who wrote what (runtime vs CLI)
```

Useful signals when reviewing exports: evidence written by an unexpected `dbUser` (e.g. the owner), bursts of
`staff_role_assignments` / `admin_approval_requests` inserts, writes outside office hours, and any `staff_accounts`
`U` entry (password change / activation) without a matching staff request in the business log.

## 5. Limits

* Detection latency equals the schedule (15 min).
* The job detects rows written while a guard was disabled and ledger entries that do not verify. It cannot detect a
  **backend** that minted valid evidence for a write that passes every guard (residual risk R3); such writes are,
  however, attributed (`dbUser`, time, row) in the exported copy, which is what the incident runbook uses.
