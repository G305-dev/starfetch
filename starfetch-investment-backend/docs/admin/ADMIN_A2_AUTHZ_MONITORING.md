# Admin A2-FAS: Independent Monitoring of the Authorization Evidence Boundary

Companion to `ADMIN_A2_AUTHZ_BOUNDARY.md`. Status: job implemented (`scripts/admin-authz-monitor.mjs`) and tested
against synthetic PostgreSQL in the Linux sandbox (TB-15 … TB-17, plus `npm run test:admin-authz-monitor` for the pure
comparison and integrity logic). Not executed on Windows. Not scheduled anywhere yet: nothing in production changes
until the platform owner sets it up as described here.

## 1. What is independent, and what is not

| Check | Who can falsify it | Independent of the runtime? |
|---|---|---|
| `admin_audit_events` hash chain (A1/A2) | the runtime role writes it | **No** — consistency evidence only. Not used as proof here. |
| `admin_authz.evidence_ledger` | only the custody role (NOLOGIN); append-only trigger; no privilege for runtime / CLI / auditor / PUBLIC | **Yes, against the runtime and CLI credentials.** Not against the owner/superuser (R1/R2). |
| `reconcile()` — every protected row ↔ its ledger entry | computed inside PostgreSQL by a `SECURITY DEFINER` function owned by the custody role; called with the **auditor** credential | **Yes** (same caveat) |
| `verify_ledger()` — every ledger MAC and entry hash recomputed with the key | same | **Yes** (same caveat) |
| Exported copy in the audit destination | write-once objects (S3 Object Lock COMPLIANCE) in a bucket the backend's AWS role cannot write; or a directory the backend host cannot reach | **Yes, also against the owner/superuser** for everything already exported. Every run reads the copy back and compares each record with the database (§2.2 step 3), so a later rewrite or deletion is a finding. The copy's own integrity is checked by per-batch hashes, a hash chain and the externally kept `exportHead`. |

## 2. The job

`node scripts/admin-authz-monitor.mjs (--dir <path> | --s3-bucket <b> [--s3-prefix p/] [--retain-days 400]) [--full]
[--expect-head <batch>:<sha256>] [--late-window-seconds 900] [--limit 10000]` with `ADMIN_AUDITOR_DATABASE_URL` = the
**auditor** credential (never the runtime, CLI or owner URL; the job refuses a superuser and any credential that can
write a protected table).

(A2-FAS monitoring correction: the first FAS version only exported entries above a sequence high-water mark and then
re-ran the database's own checks. It never read the exported copy back, so a consistent rewrite of already exported
history went unnoticed, and an entry whose transaction committed after a higher sequence number had been exported was
skipped for ever. Both are fixed below; tests TB-16, TB-17 and `npm run test:admin-authz-monitor`.)

### 2.1 Export format (one immutable object per run that has something new)

`batch-<10-digit number>.ndjson`. Line 1 is a header
`{type, v:1, batch, prev, snapshotAt, entries, minSeq, maxSeq, recordsSha256}`. Each following line is one ledger
record `{seq, recordedAt, tableName, operation, rowId, dbUser, kid, mac, entryHash}`. There are no claims, token hashes,
password digests or key material.

* `recordsSha256` = SHA-256 of the record lines, so an edited record or changed count is detected.
* `prev` = SHA-256 of the previous batch object's bytes (64 zeros for batch 1). This hash chain detects a removed,
  replaced or reordered batch anywhere **before** the newest one.
* Objects are never overwritten: directory = atomic create via hard link (`EEXIST` if present), mode 0440;
  S3 = `If-None-Match: *`, SHA-256 checksum, Object Lock COMPLIANCE retention.
* A destination holding objects in the pre-correction format (`ledger-<from>-<to>.ndjson`, no header or chain) is
  refused (exit 1). Point the job at a new directory or prefix; the first run there re-exports the whole ledger.

### 2.2 Each run

1. **Reads and verifies every exported object** (header, record hash, chain, numbering, duplicate sequence numbers).
   With `--expect-head` it also checks that the previous run's newest batch is still present and byte-identical.
2. Opens **one read-only REPEATABLE READ snapshot** and reads the **full** ledger via
   `admin_authz.ledger_entries(after, limit)`, paging through it.
3. **Historical comparison.** Every exported record is compared field by field with the database's current entry
   for that `seq`. A deleted entry is `EXPORTED_ENTRY_MISSING`; any differing field is `EXPORTED_ENTRY_ALTERED`,
   listing the fields.
   This is the check that does not trust the database. A rewrite that keeps the ledger internally consistent
   (recomputed entry hash, protected row deleted with it) passes `verify_ledger` and `reconcile`, but not this
   comparison (TB-17).
4. **Completeness without a high-water mark.** Every entry visible in the snapshot that has never been exported is
   written to a new batch, whatever its sequence number.
   * `accept_evidence` draws `nextval` mid-transaction, so a lower `seq` can commit after a higher one. Such a
     late entry is simply exported by the next run and listed in `lateEntries`. It is not a finding (TB-16).
   * Rolled-back writes consume numbers that never appear. That is normal and needs no bookkeeping, because nothing
     is decided by "highest exported seq".
   * `LATE_ENTRY_OUTSIDE_WINDOW` is a **finding** when a not-yet-exported entry below an already-exported `seq` has a
     `recordedAt` (database clock at insert) more than `--late-window-seconds` (default 900) before the previous run's
     snapshot. A legitimate late entry only predates that snapshot by as long as its transaction stayed open. Older
     means a retroactively inserted entry or a stalled transaction; investigate either.
5. Runs `admin_authz.reconcile()` in the same snapshot.
   * Each row's `authzEvidence`, in each of the nine protected tables, must be a ledger entry for **that table and
     row** with the same MAC.
   * A row without evidence must be a pre-boundary legacy row, or a state that never needs evidence (pending
     authenticator, step-up challenge).
   * Findings: `MISSING_EVIDENCE`, `EVIDENCE_NOT_IN_LEDGER`.
6. Runs `admin_authz.verify_ledger()` over the entries exported by this run (`--full`: the whole ledger). Findings:
   `UNKNOWN_KEY`, `MAC_MISMATCH`, `ENTRY_HASH_MISMATCH`.
7. Prints one JSON summary line and exits `0` clean, `2` findings, `1` could not run.
   * Summary fields: `ledgerEntries`, `exported`, `lateEntries`, `exportedEntries`, `exportedThrough`, `exportHead`,
     `exportFindings`, `reconcileFindings`, `ledgerProblems`.
   * Export findings: `EXPORT_FILE_ALTERED`, `EXPORT_CHAIN_BROKEN`, `EXPORT_DUPLICATE_SEQ`, `EXPORT_TRUNCATED`,
     `EXPORTED_ENTRY_MISSING`, `EXPORTED_ENTRY_ALTERED`, `LATE_ENTRY_OUTSIDE_WINDOW`.

Findings about exported history repeat on every run until resolved. Two concurrent runs cannot both write the same
batch: the second one fails (exit 1), and the next run proceeds normally.

Cost: each run reads the whole ledger and every exported object. At admin scale (R7: tens of staff), that is a few
thousand rows and kilobytes. If this ever becomes large, an archive/compaction step would be a forward change; none is
needed now.

## 3. Recommended deployment (no new paid service)

* **Schedule:** every 15 minutes, plus a daily `--full` run. Any scheduler that is *not* the backend: a scheduled
  GitHub Actions workflow in a protected environment, or the platform's existing job runner.
* **Credential:** `ADMIN_AUDITOR_DATABASE_URL` stored only in that scheduler's secret store.
* **Head anchor:** the scheduler stores each run's `exportHead` (`{batch, sha256}`) outside the destination, e.g. as a
  workflow artifact or a repository/environment variable the backend cannot write. It passes that value to the next
  run as `--expect-head <batch>:<sha256>`.
  * The hash chain cannot show that the **newest** batches, or the whole destination, were removed; this anchor can
    (`EXPORT_TRUNCATED`).
  * With S3 Object Lock COMPLIANCE, deletion within the retention period is prevented anyway. With a plain
    directory, the anchor is the only protection against truncation.
* **Destination:** the existing AWS account (already used for KYC with GitHub OIDC): one S3 bucket created with Object
  Lock enabled, default retention COMPLIANCE ≥ 400 days, versioning on; an IAM role assumable **only** by the monitoring
  workflow via OIDC with `s3:PutObject`, `s3:ListBucket` on that bucket; the backend's role has **no** access. Cost: a
  few KB per day.
* **Alerting:** a non-zero exit fails the workflow → notification to the security owner (David) and the platform owner.
  Exit 2 = **P1** (runbook §2). Exit 1 twice in a row = P2 (monitoring blind).
* **Before a FAS rollback:**
  1. Stop backend and CLI writes, so no evidence transaction is in flight.
  2. Run the job and confirm `status` is `CLEAN` and `exportedEntries` equals `ledgerEntries`.
  3. Pass its `exportedThrough` as `-v ledger_exported_through` to `ADMIN_A2_AUTHZ_ROLLBACK.sql`. The script refuses
     without it.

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
* Exported history is protected from the moment of its export, not before. A rewrite of an entry made **before** its
  first export is visible only to `verify_ledger` / `reconcile` (MAC and binding checks), and to the late-window check
  when that entry is inserted retroactively.
* **A compromised backend that produces otherwise valid signed evidence is NOT detected as malicious by
  reconciliation** (residual risk R3).
  * The backend holds `ADMIN_AUTHZ_EVIDENCE_KEY`. Evidence it mints for a write that passes every guard has a valid
    MAC and a ledger entry, and it reconciles. `reconcile`, `verify_ledger` and the historical comparison all report
    it as **clean**, because it is indistinguishable from a legitimate write.
  * What remains is **attribution** (`dbUser`, `recordedAt`, table, row in an exported copy that the backend cannot
    rewrite afterwards) and **human review**: comparing ledger activity with staff requests and the business log
    (signals in §4). None of this flags such a write automatically.
* The job checks the database against the copy and the copy against itself. It does not protect a destination that
  the attacker can both truncate and whose `exportHead` record they can also change. Keep the head anchor and the
  destination under different control from the backend.
