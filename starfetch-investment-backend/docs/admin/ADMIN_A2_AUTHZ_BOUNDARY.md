# Admin A2-FAS: Authorization Evidence Boundary (architecture and trust boundaries)

Status: implemented and tested on **synthetic, isolated PostgreSQL 17 (Linux sandbox)** only. Not deployed. Migration
`20261210120000_admin_a2_authz_evidence_boundary` (incremental; the A2 and A2-IR migrations are unchanged byte for byte).

This document supersedes the "no fix delivered" conclusion of `ADMIN_A2_DB_TRUST_BOUNDARY.md` §3–4. That document's
characterization (TB-02 / TB-03) is now a **refusal regression** in `test/admin-a2-db-trust-boundary.e2e-spec.ts`.

## 1. The problem being fixed

In A2-WS the database guard triggers checked that *consistent records existed*: a live session row, a consumed step-up
grant bound to the operation/target/version/body, a distinct checker id. The runtime role (`starfetch_app`) is the
writer of those records. So a leaked **runtime database credential alone** was enough to fabricate a session, a
step-up grant and a "second person" approval, and to obtain a Super Admin role assignment or an account recovery
without any TOTP (proved by TB-02 / TB-03 in A2-WS).

## 2. The design in one paragraph

The process that verifies a password, a TOTP code, a step-up or a recovery-authority signature (the backend services
and the operator CLI) now also **seals** each security-relevant row it writes: it MACs a claim — table, operation, row
id, every protected column value, issue time, nonce and, where relevant, the step-up grant the write depends on — with
`ADMIN_AUTHZ_EVIDENCE_KEY`. PostgreSQL holds the same key in schema `admin_authz`, owned by the NOLOGIN custody role
`starfetch_authz`, which the runtime, CLI and auditor roles can neither read nor become. A `SECURITY DEFINER` guard
(running as the custody role) on each of the nine protected tables verifies the MAC, the binding, freshness and single
use, and appends the evidence to an append-only ledger with `UNIQUE(mac)`. Widening writes without valid evidence fail
with SQLSTATE `42501` and `AUTHZ_EVIDENCE_REQUIRED` / `AUTHZ_EVIDENCE_INVALID` / `AUTHZ_EVIDENCE_REPLAYED` /
`AUTHZ_BOUNDARY`. Restrictive writes (revocation, suspension, consumption, lockout, counters) need no evidence.

No new service, no new infrastructure, no PostgreSQL extension (HMAC-SHA256 is implemented on the built-in `sha256()`
and checked against RFC 4231 vectors). Works on Neon as-is.

## 3. Trust boundaries — what is guaranteed against whom

| Attacker holds | Before (A2-WS) | Now (A2-FAS) | How |
|---|---|---|---|
| **Runtime DB credential only** (`starfetch_app` URL leaked: log, env dump, SSRF to a DB console, stolen Vercel env read access limited to `DATABASE_URL`) | Could fabricate MFA sessions, step-up grants, maker-checker and single-authorizer approvals, role assignments, password hashes, authenticators | **Refused.** Every widening write needs evidence MACed with a key the role cannot read. Direct UPDATEs of protected columns are refused (`AUTHZ_BOUNDARY`). Replay of observed evidence is refused (ledger). | TB-02, TB-03, TB-05 … TB-11; `ADMIN_A2_AUTHZ_NEGATIVE.sql` (27 probes) |
| **CLI DB credential only** | Same class of forgery for the rows it can write | **Refused** (same guards; the CLI seals with the key from its own `cli.env`) | TB-11, NEGATIVE `as=cli` |
| **Auditor credential** | Read-only | Read-only; can run `verify_ledger`, `reconcile`, `ledger_entries` (metadata only, no claims, no key) | NEGATIVE `as=aud` |
| **Backend process compromise** (RCE in the API, or the full Vercel environment incl. `ADMIN_AUTHZ_EVIDENCE_KEY`) | Everything | **Not prevented** — the attacker is the verifier and can mint evidence. But: (a) every write still has to pass all column bindings, the step-up/grant chain checks and the existing A2 guards (maker ≠ checker, executed approval, last Super Admin, recovery chain); (b) every minted write is **recorded** in the ledger with the DB user, row and time, which the runtime cannot rewrite; (c) the ledger is exported by a separate credential to an independent destination, and later rewrites of exported entries are detected by comparison with that copy. **Such minted writes are not detected as malicious**: their evidence is valid, so reconciliation, ledger verification and the export comparison all report them as clean. What remains is forensic attribution and human review, not prevention or automatic detection. | §6, `ADMIN_A2_AUTHZ_MONITORING.md` |
| **Owner / migration credential** (`neondb_owner`) | Everything | Can disable triggers (DDL). Writes made while a guard is disabled carry no valid ledger entry and are **reported by `reconcile()`** (`MISSING_EVIDENCE` / `EVIDENCE_NOT_IN_LEDGER`) on the next monitoring run. A rewrite or deletion of an already **exported** ledger entry, even an internally consistent one, is reported by the monitor's comparison with the exported copy (`EXPORTED_ENTRY_ALTERED` / `_MISSING`, TB-17). An ordinary owner needs `SET ROLE` to access custody data. On Neon, the managed `neondb_owner` inherits `pg_read_all_data` and `pg_write_all_data` through `neon_superuser`; it has effective global read/write without `SET ROLE`. This is an explicit break-glass exception, not owner isolation. The owner credential is never in a runtime. | TB-13, residual risk R1 |
| **Neon project admin / superuser** | Everything | Everything. Out of scope of any in-database control; covered by Neon account security, the external ledger copy and the audit sink. | R2 |

We do **not** claim that two Prisma connections inside one process isolate anything: the backend holds the key and the
runtime credential in the same process, so a backend compromise defeats prevention (row 4). The separation that is
real is between **the runtime database credential** and **the evidence key**: they live in different places
(the key is not in the database for the runtime role, and the database credential alone cannot produce evidence).

## 4. Components

| Component | Location | Notes |
|---|---|---|
| Sealer | `src/modules/admin/authz/authz-evidence.ts`, `authz-evidence.service.ts` | `v1.<kid>.<b64url(claim)>.<hex HMAC>`; MAC = HMAC-SHA256(key, `starfetch:admin:authz-evidence:v1` ‖ 0x00 ‖ claim). Claim `{v:1,t,op,id,iat,n,c,x?}`; timestamps epoch-ms, password hashes as SHA-256 digests (the hash itself never enters the ledger). |
| Sealing call sites | session creation (after TOTP), step-up grant (after TOTP), enrolment confirm / account activation, invitation accept, password reset issue/complete, login/enrolment challenge, maker request (bound to the maker's consumed grant), checker approval (bound to the checker's consumed `governance.approve` grant for that request **and version**), independent recovery (bound to the authorizer's consumed `governance.recovery.authorize` grant, which must equal `decisionDetails.authorizerStepUpGrantId`), emergency recovery (after Ed25519 verification), governance executor effects, CLI bootstrap / role approvals | Each seal is computed immediately before the write it authorizes. |
| Key custody | schema `admin_authz`: `evidence_keys` (kid, secret, ACTIVE/VERIFY_ONLY/RETIRED; no delete), owner `starfetch_authz` (NOLOGIN, no attributes, member of nothing) | Installed with `ADMIN_A2_AUTHZ_KEY_INSTALL.sql` (prompts for the key; refuses <32 bytes and reused kids). |
| Verifier | `admin_authz.accept_evidence()` | MAC, kid status, table/op/row binding, nonce ≥16 chars, freshness (`iat` ≥ now − 5 min and ≤ now + 30 s), every required column covered, every claimed column equal to the row, single use. |
| Guards | `zz_authz_evidence_guard` on 9 tables (fires after the existing A2 guards, applies to the table owner too) | Rules per table: `ADMIN_A2_AUTHZ_PRIVILEGES.sql` header and migration §4. |
| Ledger | `admin_authz.evidence_ledger` (append-only by trigger, no TRUNCATE; `seq`, time, table, op, row, **session_user**, kid, mac, claim, entry hash) | Owned by the custody role; no other role receives a direct grant (the Neon-managed break-glass owner has inherited global privileges as described above). |
| Upgrade bookkeeping | `admin_authz.boundary_info`, `legacy_rows` | Rows that existed before the boundary are listed once at migration time; reconciliation exempts only those. |
| Auditor functions | `verify_ledger(from,to)`, `reconcile()`, `ledger_entries(after,limit)` | Read-only `SECURITY DEFINER`; the auditor gets EXECUTE on exactly these three. |

### Protected tables and what needs evidence

| Table | Needs evidence | Free (restrictive / bookkeeping) |
|---|---|---|
| `staff_sessions` | INSERT (all identity/MFA columns) | activity, idle expiry, revocation (final), move to the staff member's own ACTIVE factor on an unrevoked session (authenticator rotation) |
| `staff_step_up_grants` | INSERT (needs a live non-recovery session of the same staff member; born unconsumed) | one-time consumption |
| `admin_approval_requests` | INSERT (STAFF maker: consumed maker grant); → APPROVED (STAFF checker: consumed `governance.approve` grant for this id + old version; SINGLE_AUTHORIZER: consumed recovery grant of the authorizer) | reject, cancel, expire, stale (evidence column cannot change) |
| `staff_role_assignments` | INSERT (incl. `bootstrap`) | revocation; →ACTIVE only for an ACTIVE account |
| `staff_role_approvals` | INSERT | — |
| `staff_accounts` | INSERT; →ACTIVE/PENDING_MFA; new password hash; email change; bootstrap flag | suspend, offboard, lockout, recovery restriction, re-invite, version bumps |
| `staff_mfa_factors` | non-PENDING INSERT; activation | revocation (final), `lastUsedStep` (monotonic), re-encryption |
| `staff_password_resets` | INSERT | attempts, consumption, revocation |
| `staff_auth_challenges` | LOGIN/ENROLMENT INSERT; ENROLMENT→LOGIN | STEP_UP challenges (the grant is what counts), counters (monotonic), consumption/lock (final) |

## 5. Policy preserved

* Independent Super Admin recovery stays **single-authorizer** (A2-IR policy, no two-person rule): one eligible,
  active, unrestricted Super Admin recovers **another** restricted staff member with their own fresh step-up. The
  boundary only makes that step-up unforgeable.
* Every other governance operation keeps maker-checker; maker ≠ checker is still enforced by the A2 guards.
* Emergency recovery remains disabled by default; management-staff provisioning remains deferred.
* No global exception, no `SECURITY DEFINER` function callable by the runtime, no broadened grants: the runtime role
  lost nothing it needs and gained nothing (`ADMIN_A2_DB_PRIVILEGES_VERIFY.sql`: 67 tables × 7 privileges × 3 roles).

## 6. Residual risks (honest)

| # | Risk | Mitigation | Owner |
|---|---|---|---|
| R1 | Owner credential can disable guards (DDL) and `SET ROLE` to the custody role; Neon-managed owner also inherits global read/write | Owner never in a runtime; break-glass procedure; reconciliation reports unsealed rows. Every monitoring run compares each exported ledger record with the database, so rewritten or deleted exported entries are findings. Entries not yet exported are covered only by `verify_ledger` / `reconcile` | DBA / David |
| R2 | Neon project admin / superuser | Neon account MFA, least admins, external ledger copy | Platform |
| R3 | Backend compromise mints valid evidence | Not prevented and **not automatically detected as malicious**: the evidence is valid, so the monitoring run is clean. Recorded (ledger with DB user, row, time) and exported to a copy the backend cannot rewrite, for attribution and human review; key rotation and incident runbook | Platform / Security |
| R4 | The key exists in two places (Vercel env for backend, `cli.env` for the operator CLI) | Separate from the DB credential; rotation without downtime; leak = incident (`ADMIN_A2_AUTHZ_INCIDENT_RUNBOOK.md`) | Platform |
| R5 | Detection latency = monitoring interval (15 min recommended) | Alert on any finding: reconcile, ledger verification, export comparison or export integrity. Completeness is set-based (late commits are exported, not skipped). The externally kept `exportHead` detects truncation of the export | Security |
| R6 | Reads are not protected (a leaked runtime credential can still read staff data, hashes, ciphertext) | Unchanged from A2; at-rest encryption of MFA secrets; argon2 password hashes | — |
| R7 | Ledger growth (~5–20 rows per staff login/action) | Tiny at admin scale (≤ tens of staff); archive policy can be added later via a forward migration | — |

## 7. Cost and deployment

No new service or paid resource. Steps (staging first, then production in the A2 change window):

1. DBA creates the custody role with SQL (`ADMIN_A2_AUTHZ_PRIVILEGES.sql` header).
2. `prisma migrate deploy` (migration job, owner credential).
3. `ADMIN_A2_DB_PRIVILEGES.sql` then `ADMIN_A2_AUTHZ_PRIVILEGES.sql` as owner; then both `_VERIFY.sql` files.
4. Generate the key (`node scripts/generate-admin-secrets.mjs v1` → `ADMIN_AUTHZ_EVIDENCE_KEY_ID/KEY`), install it with
   `ADMIN_A2_AUTHZ_KEY_INSTALL.sql`, set both variables in the backend environment and `cli.env`.
5. Run `ADMIN_A2_AUTHZ_NEGATIVE.sql` as app / cli / aud (all `PASS`).
6. Configure the monitoring job (`ADMIN_A2_AUTHZ_MONITORING.md`).

Rollback: `ADMIN_A2_AUTHZ_ROLLBACK.sql` (requires the ledger to be exported first; archives, never drops, evidence).

## 8. Evidence

Linux sandbox, Node 24.23.0, PostgreSQL 17.12, synthetic data only. See `evidence/` in the FAS package:
boundary e2e (TB-01 … TB-14; TB-15 … TB-17 cover the monitoring job, including the A2-FAS monitoring correction), negative SQL (app 19, cli 4, aud 4 for the boundary; 56 for the A2 privilege matrix),
privilege VERIFY, rollback rehearsal, full unit and restricted e2e runs. No Windows execution of the FAS changes has
been performed; see the package `STATUS_READ_FIRST.md`.


### Neon managed-owner verification profile (21 December 2026)

Strict remains the default on ordinary PostgreSQL. For the reviewed Neon default owner only, the production operator may explicitly pass `-v managed_owner_profile=neon-break-glass-v1` to `ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql`. This is a read-only verifier option, approved by David for the existing managed owner; it does not issue any GRANT, REVOKE, role change or migration. It requires the exact cloud_admin-granted neon_superuser/global read/write membership path, the actual database owner session, non-inherited custody membership, no unexpected custody schema/table/column/function ACLs, no schema CREATE for the owner, and no runtime/CLI/auditor/worker/provisioner access via the managed privileged roles. It emits a warning and a distinct `AUTHZ_PRIVILEGES_VERIFIED_WITH_NEON_BREAK_GLASS` notice, not an assertion of owner isolation. Keep the migration/emergency credential out of API, CLI, auditor, provisioner and worker runtime configurations; retain protected backups and independently exported ledger verification. No financial or notification activation follows from this check alone.
