# Admin A8/A9: runbook and readiness (documents, support, exports, dashboard, settings)

**Contract:** `ADMIN_A8_A9_OPENAPI.json` / `.yaml`, version `0.8.1-a8a9` (frozen, published 20 Dec 2026).
**Migration:** `20261221090000_admin_a8a9_documents_support_exports_settings` (migration 31; 9 new tables).
**Status:** built and verified in the sandbox only. Nothing is deployed. Every flag defaults to OFF.

---

## 1. What ships

| Area | Routes | Flag | Writes |
|---|---|---|---|
| Documents | list, detail, access history, view | `ADMIN_DOCUMENTS_ENABLED` | `document_access_grants` (VIEW, ≤ 60 s) |
| Document downloads | download request (maker), redeem | `ADMIN_DOCUMENT_DOWNLOADS_ENABLED` | approval → DOWNLOAD grant (window ≤ 15 min, DB-enforced), URL ≤ 60 s |
| Support | list, detail, notes list, respond, assign, escalate, add note | `ADMIN_SUPPORT_ENABLED` | `support_messages`, `support_internal_notes`, `support_ticket_events`, ticket column updates |
| Manual intake | `POST /support/manual-intake` | `ADMIN_SUPPORT_MANUAL_INTAKE_ENABLED` | **none**: always 503 `D35_INTAKE_NOT_APPROVED` (the flag is ignored and logged as misconfigured) |
| Reports | catalogue, request (maker), status, retrieval | `ADMIN_REPORTS_ENABLED` | `report_export_jobs`, `report_export_retrievals` |
| Audit log | list, verify, export request (maker), status, retrieval | `ADMIN_AUDIT_LOGS_ENABLED` | same tables, kind `AUDIT` |
| Export worker | `admin-cli exports-run --once` | `ADMIN_EXPORT_WORKER_ENABLED` | job state, `report_export_artifacts`, SYSTEM audit rows |
| Dashboard | summary (8 tiles) | `ADMIN_DASHBOARD_ENABLED` | none |
| Settings | view, integration status, change request (maker) | `ADMIN_SETTINGS_ENABLED` | `admin_setting_versions` (append-only) |

The enabled value of every flag is exactly `approved-v1`. Any other value is treated as OFF and logged as `ADMIN_A8A9_MISCONFIGURED`.

## 2. Database custody (counts after migration 31)

- `ADMIN_A2_DB_PRIVILEGES_VERIFY.sql` → `DB_PRIVILEGES_VERIFIED: 114 tables x 7 privileges x 3 roles … match the matrix exactly` (105 before A8/A9).
- `ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql` → `AUTHZ_PRIVILEGES_VERIFIED: … 50 guards enabled` (41 before A8/A9). Older phase documents quote 30 / 41: those numbers were correct for their phase.
- `ADMIN_A8A9_EXPORT_WORKER_PRIVILEGES.sql` → `A8A9_EXPORT_WORKER_PRIVILEGES_OK` (role `starfetch_export_worker`: NOINHERIT, no DELETE/TRUNCATE, export-only writes, no sequences, no callable SECURITY DEFINER).
- `ADMIN_A8A9_NEGATIVE.sql` (`-v as=xwk|app|cli|aud|prov`, always ROLLBACK). On populated tables (e2e AD-15) it reports, with **0 skipped**:

  | Role | Verified refusals / catalogue checks |
  |---|---|
  | `xwk` (export worker) | 54 |
  | `app` (runtime) | 38 |
  | `cli` | 5 |
  | `aud` (auditor) | 3 |
  | `prov` (provisioner) | 3 |

Key database rules (not just application rules):
- A DOWNLOAD grant needs an APPROVED, executed approval whose checker differs from the maker; `expiresAt − issuedAt ≤ 15 min`; `urlExpiresAt − now ≤ 60 s`; redeemed once, by the grantee, before expiry.
- Export jobs: `QUEUED → RUNNING → READY | FAILED | QUEUED`, `READY → EXPIRED` only after `expiresAt`, `QUEUED → EXPIRED` only after the retention window; every update bumps `version` by exactly 1; READY needs a stored artifact whose SHA-256 and byte count match; `completedAt` within ±30 s of the database clock.
- Retrievals: READY, unexpired, requester only, ≤ 3 per job (serialised by a transaction-scoped advisory lock taken by both the runtime and the trigger; the runtime role has no UPDATE on jobs, so no row lock is used).
- Settings versions are append-only, `versionNo` increments by 1, and the checker of a settings change must be a **different ACTIVE Super Admin**.
- `support.internal-notes.write` is catalogued (`a8a9-proposed`) and grantable, but in **no** role baseline.

### Managed Neon production owner

The A2 verifier remains strict by default. On the reviewed Neon deployment, explicitly use
`managed_owner_profile=neon-break-glass-v1` as documented in the A2 boundary. With m31, the profile
requires the export worker and rejects privileged membership, custody access, and unexpected incoming
memberships. The export worker provisioning, catalogue refusal tests and runtime role check permit only
the same bootstrap-granted, admin-only database owner membership as A7 (grantor OID 10, ADMIN TRUE,
INHERIT FALSE, SET FALSE), or no incoming membership. The owner remains a trusted break-glass/migration
credential; this does not assert owner isolation. Never use an owner URL for the export worker.

## 3. Export worker runbook (operator-run, no scheduler)

```bash
# Required environment (the worker never uses DATABASE_URL):
export ADMIN_EXPORT_WORKER_ENABLED=approved-v1
export EXPORT_WORKER_DATABASE_URL='postgresql://starfetch_export_worker:<secret>@<host>:5432/<db>?schema=public'
# Optional: EXPORT_WORKER_ROLE (default starfetch_export_worker): the role the connection must resolve to.

node dist/src/admin-cli/main.js exports-run --once            # up to 5 jobs
node dist/src/admin-cli/main.js exports-run --once --max-jobs 20   # 1–20
```

One pass, in order:
1. **Expire**: READY jobs past `expiresAt` and QUEUED jobs older than their retention → `EXPIRED`.
2. **Purge**: the stored CSV of every EXPIRED / FAILED job is nulled once (`purgedAt` set).
3. **Claim** (`FOR UPDATE SKIP LOCKED`, lease 300 s): QUEUED jobs, or RUNNING jobs whose lease expired (a crashed run). A RUNNING job reclaimed at 3 attempts becomes `FAILED / ATTEMPTS_EXHAUSTED`.
4. **Produce**: read the allow-listed source columns (≤ 31 days, per-report row caps 5k / 20k, global 50k, ≤ 5 MiB), formula-escape cells, store the artifact, set READY with `expiresAt = completedAt + retentionHours`. Limits → `FAILED / ROW_LIMIT_EXCEEDED | SIZE_LIMIT_EXCEEDED`; a source error is retried (back to QUEUED) until attempt 3.
5. Every completion / failure writes a SYSTEM `admin_audit_events` row (`EXPORT_JOB_COMPLETED` / `EXPORT_JOB_FAILED`).

Refusals (exit non-zero, nothing done): `EXPORT_WORKER_DISABLED` (flag not `approved-v1`), `WORKER_DATABASE_URL_REQUIRED`, `WORKER_ROLE_REQUIRED` (the URL resolves to any other role, including the runtime or the notification worker), `INVALID_ARGUMENT` (missing `--once`, `--max-jobs` outside 1–20).

The output is a JSON summary: `{workerRunId, expired, purged, claimed, ready, failed, requeued}`. Run it at least once per retention window so expired files are purged; the UI tells users that `QUEUED` lasts until an operator runs it.

## 4. Settings and session limits

- Sections `general` (download window [1,15] min default 10; export retention [1,72] h default 24; audit export range [1,31] days default 31) and `security` (idle [5,15] min default 15; absolute [1,8] h default 8). Version 0 = code defaults.
- Effective session limits = **min(code floor, approved setting)**: a setting can only tighten. A provider error falls back to the floors.
- A security change applies at the **next sign-in or idle slide**; the resolved limits are cached for **≤ 30 s** and the cache is invalidated when a security version is executed.

## 5. Readiness matrix (what still blocks production use)

| ID | Blocker | Effect while open | Owner / unblock |
|---|---|---|---|
| D-35 | No approved support intake channel | Manual intake 503 `D35_INTAKE_NOT_APPROVED`; production has no tickets | Product decision + a separate implementation phase |
| D-45 | Ticket categories / SLA undefined | `category = null`, `slaStatus = UNKNOWN` | Product |
| A8-DOC-ENTITLEMENT | KYC staff entitlement port not integrated (DenyAll bound) | Documents list empty; detail 404; integration status `NOT_INTEGRATED` | KYC owner binds a real `A8A9_DOCUMENT_ENTITLEMENT` |
| A8-DOC-STORAGE | Signed-URL signer not configured | View / redeem 503 `DOCUMENT_STORAGE_UNAVAILABLE` | Ops binds `A8A9_DOCUMENT_URL_SIGNER` (≤ 60 s URLs) |
| A8-DOC-WATERMARK | Watermarking not approved | `watermark: NOT_APPLIED` shown to staff | Compliance |
| **A8-SUP-TEMPLATE** | No approved A7 `SUPPORT_REPLY` notification template | Replies succeed; `notification = TEMPLATE_NOT_APPROVED`, no investor e-mail | Create and approve the template through the A7 maker-checker flow (it cannot be seeded by migration: the custody guard refuses unsigned rows) |
| A8-NOTES-GRANT | `support.internal-notes.write` in no role | Everyone sees `addInternalNote: DENIED` | Approved role-definition change |
| A9-FIN-TILE | Financial positions tile not released | `financialPositions: UNAVAILABLE / NOT_RELEASED` | Finance (A6 owns balances) |
| A8A9-BFF | Joint Next BFF ↔ Nest run not done | Contract verified backend-side only | See `A8A9_BFF_NEST_JOINT_TEST_PLAN.md` |

**A6/A7 contract note:** `SUPPORT_REPLY` moved into the A7 notification `EVENT_TYPES` (the A6/A7 OpenAPI was regenerated: the event enum gained one value; no other shape change). A BFF that validates A7 enums strictly must accept it.

## 6. Rollback

- Turn the flags off (`unset` or any value other than `approved-v1`) and restart: every route returns 503 before authorization, the worker refuses to run.
- The migration is additive (9 new tables, new guards, a new role, one extra A7 event-type branch). Do not drop tables holding audit-relevant rows; leave them in place with the flags off.

## 7. Verification evidence (sandbox, 20 Dec 2026)

- `test/admin-a8a9-documents-support-exports-settings.e2e-spec.ts` (restricted mode: runtime as `starfetch_app`, worker as `starfetch_export_worker`): 18/18, including AD-15 (negative SQL, populated, 0 skipped), AD-17 (BFF joint harness through a signing stand-in) and AD-20 (every A8/A9 response strictly matches the contract; every documented operation exercised; no-store on success and denial).
- `src/modules/admin/a8a9/admin-a8a9-openapi-parity.spec.ts`: controllers ≡ contract (routes, methods, statuses, guard order, permissions, feature gates).
