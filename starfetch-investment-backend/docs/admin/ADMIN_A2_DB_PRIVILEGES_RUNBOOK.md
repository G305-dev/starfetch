# Admin A2: Database Privileges Runbook (decision A2-15)

**Scope:** every table in schema `public` (67 tables), investor and admin. This replaces the A1 admin-only model.

**Files** (all in `docs/admin/sql/`):

| File | Run as | Purpose |
|---|---|---|
| `ADMIN_A2_DB_PRIVILEGES.sql` | owner | Revoke everything from PUBLIC and the three roles, then grant exactly the matrix. Idempotent, one transaction, refuses unsafe states |
| `ADMIN_A2_DB_PRIVILEGES_VERIFY.sql` | owner | Read-only positive check: 67 tables × 7 privileges × 3 roles, plus the governance column grants, all **effective** (inherited included) |
| `ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql` | **each runtime role** (`-v as=app\|cli\|aud`) | Every forbidden write must fail with 42501, inside a rolled-back transaction. Expected: app 31, cli 15, auditor 10 (A2 only); **app 51, cli 20, auditor 14 once the Phase A3 migration is applied** |
| `ADMIN_A2_ROLLBACK.sql` | owner | Schema rollback, allowed only before any A2 state exists (see `ADMIN_A2_UPGRADE_REHEARSAL.md`) |

## 1. Roles

| Role | Used by | Connection variable | May |
|---|---|---|---|
| `neondb_owner` (owner) | `prisma migrate deploy`, these SQL scripts, the break-glass DBA | `DATABASE_URL` **only** in the migration job | Owns the schema |
| `starfetch_app` | the backend at runtime | `DATABASE_URL` of the running service | Investor + admin runtime matrix; no ownership, no DDL |
| `starfetch_admin_cli` | the operator CLI (`node dist/admin-cli/main.js …`) | `DATABASE_URL` **in the operator's shell** | Staff/admin tables only; **no investor table** |
| `starfetch_admin_auditor` | read-only audit review (psql, BI) | its own URL | SELECT on the audit trail, approval requests (minus session ids and idempotency keys) and tickets |
| `starfetch_authz` (A2-FAS) | nobody logs in: **NOLOGIN** key-custody role | none | Owns schema `admin_authz` (evidence keys, ledger, guard functions). See §8 |

**Matrix summary** (exact per-table list in the SQL file, section 3):
- App: investor tables S / SI / SIU as the code needs; `joint_accounts` SI + UPDATE(`membershipVersion`) only (locking
  read); staff/admin tables SIU; audit trail SI only; nonces SID; draft ruleset definitions SID.
- CLI: staff/admin tables SIU as needed; audit trail SI; no investor table.
- Auditor: read-only.
- EXECUTE `admin_audit_chain_first_break()` (read-only, SECURITY INVOKER): all three.

**Never granted to any runtime role:**
- ownership, `CREATE` on the schema, SUPERUSER, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION;
- `ALL`, `TRUNCATE`, `REFERENCES`, `TRIGGER` or `WITH GRANT OPTION`;
- anything on `_prisma_migrations`;
- UPDATE or DELETE on the audit trail;
- DELETE anywhere except where the code deletes: draft ruleset definitions (4 tables) and expired nonces (2 tables).

### 1.1 Creating the roles on Neon: use SQL, not the Console

Roles created in the Neon Console, API or `neon roles create` become members of `neon_superuser`, which carries
`pg_read_all_data`, `pg_write_all_data`, BYPASSRLS, CREATEDB and CREATEROLE. Those silently override any per-table grant.
The apply script **refuses** any runtime role that is a member of any role.

Create the roles from a SQL session as `neondb_owner`. Generate each password in the secret store with at least 60 bits of
entropy (Neon's requirement); role names must not start with `pg_`. Never type passwords into a recorded terminal.

```sql
CREATE ROLE starfetch_app           LOGIN PASSWORD '<from secret store>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
CREATE ROLE starfetch_admin_cli     LOGIN PASSWORD '<from secret store>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
CREATE ROLE starfetch_admin_auditor LOGIN PASSWORD '<from secret store>' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
-- Check: no memberships, no attributes.
SELECT r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
       (SELECT string_agg(g.rolname, ',') FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS member_of
  FROM pg_roles r WHERE r.rolname LIKE 'starfetch_%';
```

**Existing Console-created role:** create a new role with SQL, point the service at it, rotate credentials, drop the
old role. Do not try to "un-inherit" Neon's membership.

## 2. Deployment sequence (every release that contains a migration)

1. **Backup point:** create a Neon branch `pre-<release>` (or record the point-in-time timestamp).
2. **Migrate as the owner:** `DATABASE_URL=<owner> npx prisma migrate deploy`.
3. **Apply the grants as the owner:**
   ```bash
   psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 \
     -v app_role=starfetch_app -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor \
     -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql
   ```
   - Refuses, changing nothing, when a role is missing, unsafe, a member of any role, or owns objects; when it is run
     as one of the three roles; or when a table or approval column is not classified. A new migration must extend the
     matrix first, which is deliberate.
4. **Verify as the owner** (read-only): `ADMIN_A2_DB_PRIVILEGES_VERIFY.sql` with the same `-v` options. Expected last line:
   `DB_PRIVILEGES_VERIFIED: 67 tables x 7 privileges x 3 roles + governance columns match the matrix exactly`.
5. **Negative check as each role** (rolls back, writes nothing):
   ```bash
   psql "<starfetch_app URL>"           -X -v ON_ERROR_STOP=1 -v as=app -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
   psql "<starfetch_admin_cli URL>"     -X -v ON_ERROR_STOP=1 -v as=cli -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
   psql "<starfetch_admin_auditor URL>" -X -v ON_ERROR_STOP=1 -v as=aud -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
   ```
   Expected: `DB_PRIVILEGES_NEGATIVE_OK: 31 …starfetch_app`, `15 …starfetch_admin_cli`, `10 …starfetch_admin_auditor`.
   With the Phase A3 migration applied: `51 …starfetch_app`, `20 …starfetch_admin_cli`, `14 …starfetch_admin_auditor`
   (checks E01–E20, C31–C35, D31–D34 run only when `investment_accounts` exists).
6. **A2-FAS boundary (from migration `20261210120000_admin_a2_authz_evidence_boundary` on):** run §8 steps 2–5.
7. **Deploy the backend** with `DATABASE_URL` = `starfetch_app` and `ADMIN_AUTHZ_EVIDENCE_KEY_ID` / `_KEY` set.

Restoring into a new branch, recreating a database, or running anything that drops and recreates tables removes grants.
Always re-run steps 3–5 afterwards.

## 3. Operator CLI connection

- The CLI reads **`DATABASE_URL`**. In the operator shell, set it to the `starfetch_admin_cli` URL.
- The CLI sweep (`scripts/priv-cli.sh`, evidence `evidence/privileges/06-cli-least-privilege*.txt`) runs every command as
  this role with **0 permission errors**; every refusal it shows is a domain refusal. The real-time E2 drill also ran the
  CLI as this role.
- The CLI role cannot read or write investor data, cannot record a staff approval (no write on the maker/checker staff
  columns), and cannot modify or delete audit rows.

## 4. Why some grants look broader than a static code scan

Found by running the full suite as the restricted role:

1. **Locking reads need UPDATE.** `SELECT … FOR UPDATE` / `FOR NO KEY UPDATE` requires UPDATE on at least one column.
   Sites: `joint-membership-tx.ts`, `application-verification-snapshot.service.ts`, corporate KYC services,
   `staff-challenge.service.ts`, `core/staff-locks.ts`, `governance/approval.service.ts`, `governance/emergency-recovery.ts`.
   For tables the code never updates, the grant is limited to one harmless column (e.g. `joint_accounts.membershipVersion`).
2. **Triggers run with the caller's rights** (all SECURITY INVOKER): a trigger that writes another table needs the caller
   to hold that grant (joint-membership triggers touch `joint_accounts`). Read-only guard triggers need SELECT.
3. **Prisma `create()` sends every literal `@default` column**, so column-limited INSERT grants include them (e.g.
   `status`, `version` on `admin_approval_requests`). Values remain constrained by CHECKs and triggers.
4. **`account_type_recovery_audits` (legacy path): no app grant, on purpose.** The trigger
   `guard_primary_account_type_immutable` consumes a recovery-audit row when a legacy user with a NULL account type is
   assigned one. That is an operator data remediation, not a runtime path (registration sets the type at insert; the
   full restricted suite triggers it 0 times). Run such a remediation as the owner in a reviewed change; as the app role
   it fails with 42501.

## 5. What the runtime role cannot do (governance)

Enforced by column grants plus CHECKs and triggers; proven by the NEGATIVE script, G-15 and R-04:
- **Limit (A2-WS, `ADMIN_A2_DB_TRUST_BOUNDARY.md`, test `admin-a2-db-trust-boundary.e2e-spec.ts`):** these controls check the
  records the application writes. They do **not** independently verify MFA or that a second person acted. A holder of
  the `starfetch_app` credentials can forge session and step-up rows, and with them a STAFF (maker-checker) or
  SINGLE_AUTHORIZER decision that the triggers accept. Treat those credentials as equivalent to Super Admin approval power.
- **No fabricated authority approvals.** The app cannot write `authorityKeyId`, `authoritySignatureHash`, `makerAuthorityKeyId`,
  `makerSignatureHash`; the decision CHECK requires them for `checkerKind = RECOVERY_AUTHORITY`. The CLI cannot write the
  maker/checker staff/session columns, so it cannot record a staff approval.
- **No role assignment without an executed approval** (`staff_role_assignments_origin_guard`).
- **No reuse of unrelated approvals:** one pending request per (action, target); executed requests immutable; execution
  re-checks action, target, payload hash and versions.
- **No bypass of the recovery restriction:** clearing it needs a COMPLETED recovery authorization in the same statement.
- **No credential issuance by the app:** no INSERT on `staff_invitations`; cannot mark a ticket ISSUED.

## 6. Evidence (isolated sandbox PostgreSQL 17, roles with production names)

| File (`evidence/privileges/`) | What | Result |
|---|---|---|
| `01-privilege-guard-selftests.txt` | apply/verify self-tests (refusals for unsafe roles, unclassified tables) | pass |
| `02-e2e-restricted-run1-PRE-FIX-340-1-4.log` | full e2e, app = `starfetch_app`, CLI = `starfetch_admin_cli` | 340 / 1 / 4, 0 permission errors (the failure was a test spy on the owner client, fixed) |
| `03-e2e-owner-baseline.log` | full e2e as owner | 341 / 0 / 4 |
| `04-positive.txt` | VERIFY | match |
| `05-negative-{app,cli,aud}.txt` | NEGATIVE as each role | 31 / 15 / 10 refusals |
| `06-cli-least-privilege*.txt` | every CLI command as `starfetch_admin_cli` | 0 permission errors |
| `07-e2e-restricted-final.log` | full e2e restricted, final code | see `FINAL_REPORT.md` |
| `08-individual-kyc-integration-{owner,restricted-app}.log` | the opt-in individual-KYC DB integration specs, as owner and **as `starfetch_app`** | 4/4 and 4/4, 0 permission errors |

The restricted full run covers investor auth, profile, dashboard, individual and joint onboarding, corporate onboarding
(O2–O4), corporate KYC document uploads, verification rulesets/snapshots, staff auth, A1 and A2.

**Specs that do not boot through `createTestApp`** (so `ADMIN_TEST_APP_DATABASE_URL` does not apply):

| Spec | Handling |
|---|---|
| `health` | Own module; no DB writes |
| `market-data` | Boots `AppModule` with Redis/fetch fakes; reads only |
| `individual-kyc-persistence`, `individual-kyc-document-completion` | Opt-in (`RUN_INDIVIDUAL_KYC_DB_INTEGRATION=1`, skipped in the default suite: these are the 4 skipped tests). Run separately as owner **and** as `starfetch_app` by `scripts/kyc-integration-restricted.sh` (evidence 08) |

## 7. Rollback of the grants

The grants are fully re-derivable: re-run §2 steps 3–5. To return to the A1 admin-only grants after a schema rollback,
run `ADMIN_A1_DB_PRIVILEGES.sql` from the A1-hardened code; the rollback harness proves it applies cleanly.

## 8. A2-FAS: key-custody role and the authorization-evidence boundary

Architecture and guarantees: `ADMIN_A2_AUTHZ_BOUNDARY.md`. The A2 matrix above (67 tables) is **unchanged**: the runtime
role lost nothing and gained nothing. FAS adds one role, one schema and nine triggers.

### 8.1 Exact privilege matrix (schema `admin_authz`)

| Object | `starfetch_authz` (custody) | `starfetch_app` | `starfetch_admin_cli` | `starfetch_admin_auditor` | `PUBLIC` | owner |
|---|---|---|---|---|---|---|
| schema `admin_authz` | **owner** | — | — | USAGE | — | may `SET ROLE starfetch_authz` (key install); does **not** inherit |
| `evidence_keys` (secrets) | owner (S I U; delete refused by trigger) | — | — | — | — | — |
| `evidence_ledger` (append-only) | owner (I via guards; U/D/TRUNCATE refused by trigger) | — | — | — | — | — |
| `legacy_rows`, `boundary_info` | owner (read-only by trigger) | — | — | — | — | — |
| guard functions (9) + `accept_evidence`, `hmac_sha256`, helpers | owner, `SECURITY DEFINER` | — (triggers fire without EXECUTE) | — | — | — | — |
| `verify_ledger(bigint,bigint)`, `reconcile()`, `ledger_entries(bigint,int)` | owner, `SECURITY DEFINER`, read-only | — | — | **EXECUTE** | — | — |
| 9 protected `public` tables | **SELECT only** (guards read them) | unchanged A2 matrix | unchanged A2 matrix | unchanged | — | owner |

Role attributes: `starfetch_authz` NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS, member of
nothing. `ADMIN_A2_AUTHZ_PRIVILEGES.sql` refuses if any runtime, CLI or auditor role can become it.

### 8.2 Steps (staging first; production in the A2 change window)

1. **Platform administrator: create the custody role with SQL** (never the Console) and delegate **non-inherited**
   membership to the migration owner. This step needs a role with CREATEROLE; no superuser is needed anywhere.
   `CREATE ROLE starfetch_authz NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;`
   * **Neon:** when `neondb_owner` is also the migration owner and creates the role itself, PostgreSQL 16+ gives it
     `ADMIN OPTION, INHERIT FALSE, SET FALSE` automatically. Step 3 then grants the owner `SET` itself. Check that
     `createrole_self_grant` is empty (`SHOW createrole_self_grant;`): an inherited self-grant is refused.
   * **Owner without CREATEROLE** (self-hosted, local test databases): the administrator runs
     `GRANT starfetch_authz TO <owner> WITH INHERIT FALSE, SET TRUE;` (recommended: no ADMIN OPTION).
2. `prisma migrate deploy` (owner) — creates `admin_authz`, the guards and the 9 `authzEvidence` columns; lists the
   pre-existing rows in `admin_authz.legacy_rows`.
3. `ADMIN_A2_DB_PRIVILEGES.sql` (§2 step 3), then, **connected as the owner** (an ordinary NOSUPERUSER NOCREATEROLE
   NOBYPASSRLS role is enough):
   `psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v app_role=starfetch_app -v cli_role=starfetch_admin_cli -v auditor_role=starfetch_admin_auditor -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql`
   It transfers ownership of `admin_authz` to the custody role in one transaction, in an order an ordinary owner can
   execute:
   1. the owner transfers the objects while it still has USAGE on the schema;
   2. the owner transfers the schema last, with the custody role holding database CREATE for that statement only;
   3. the custody role (via `SET LOCAL ROLE`) makes every grant inside `admin_authz`.

   The A2-FAS version transferred the schema first, so an ordinary owner failed with `permission denied for schema
   admin_authz`; a superuser hid this. The script refuses, changing nothing, when:
   * the owner has no custody membership, or inherits it;
   * any runtime, CLI or auditor role can become the custody role;
   * the custody role has attributes or memberships;
   * there is an unexpected object in `admin_authz`;
   * the connection is not the database owner.

   Rehearsed with a non-superuser owner: `evidence/linux/provisioning-non-superuser.txt`.
4. Verify: `ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql` (same `-v`), expected
   `AUTHZ_PRIVILEGES_VERIFIED: custody role starfetch_authz, 9 guards enabled, runtime/CLI have no access to admin_authz, auditor has 3 read-only functions`.
5. Install the evidence key: `psql "$OWNER_DATABASE_URL" -X -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-v1 -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql`
   (prompts for the key). Same id/key into the backend environment and `cli.env`.
6. Negative check as each role (writes nothing): `ADMIN_A2_AUTHZ_NEGATIVE.sql` with `-v as=app|cli|aud`; expected
   `AUTHZ_NEGATIVE_OK` with 19 / 4 / 4 refusals (24 / 4 / 4 once the Phase A3 migration is applied: B31–B34, Z35). The A2 `ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql` still gives 31 / 15 / 10.
7. Schedule the monitoring job with the auditor credential (`ADMIN_A2_AUTHZ_MONITORING.md`).

### 8.3 Rollback order

`ADMIN_A2_ROLLBACK.sql` (A2 → A1) refuses while the FAS migration is the latest applied one. To go back: run the monitoring
job (export), then `ADMIN_A2_AUTHZ_ROLLBACK.sql` with `-v ledger_exported_through=<exportedThrough>` (FAS → A2-WS; the
evidence is archived, not dropped), re-run the **A2-WS version** of `ADMIN_A2_DB_PRIVILEGES.sql` + VERIFY (from the WS
package; the FAS version grants on the dropped `authzEvidence` columns and refuses), and only then, if ever needed and
allowed by its own preconditions, `ADMIN_A2_ROLLBACK.sql`. Rehearsed in the sandbox: `evidence/linux/sql-authz-rollback.txt`;
with a non-superuser owner: `evidence/linux/sql-authz-rollback-non-superuser.txt`.

The archive schema `admin_authz_archive_<timestamp>` that the rollback leaves behind is owned by the **owner** role
that ran it, not by the custody role. It still holds the retired evidence keys and the append-only ledger. Treat it like
the owner credential (break-glass only, never in a runtime), keep it until the exported ledger copy has been verified
and its retention requirement is met, then drop it in a change window.

### 8.4 Databases provisioned with the A2-FAS version of the script

Nothing has to be re-created, and the key must **not** be installed again. As the owner, run
`ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql` (same `-v` as step 3).

* `AUTHZ_PRIVILEGES_VERIFIED` → done. A database that was provisioned with a temporary superuser or admin ends up in the
  same state as the corrected script produces.
* `AUTHZ_PRIVILEGES_MISMATCH` with a list → re-run `ADMIN_A2_AUTHZ_PRIVILEGES.sql` as the owner. It is idempotent,
  completes a half-transferred state, never touches `admin_authz.evidence_keys`, and needs the platform administrator's
  membership delegation from step 1. Then VERIFY again.

Then remove any temporary elevation used as a workaround (`ALTER ROLE <owner> NOSUPERUSER;`, or revoke the
temporary admin membership). Local test databases created with the earlier Windows guide (owner `starfetch`) are
reconciled in place with `ADMIN_A2_LOCAL_TEST_OWNER_TRANSFER.sql` (`ADMIN_A2_WINDOWS_LOCAL_VERIFICATION.md` §1R).
