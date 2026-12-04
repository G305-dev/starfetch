# Admin A2: Local Verification on Windows (PowerShell 5.1)

This guide covers a Windows 10/11 developer machine with Windows PowerShell 5.1. PowerShell 7 works the same way. You
will:

- migrate an **isolated local** test database owned by an **ordinary (non-superuser) fixture owner**;
- create the three restricted roles and the key-custody role;
- run the unit tests, the audit gate and the e2e suite.

**Synthetic data only.** Never point any of this at Neon, staging or production. The e2e guards refuse any host that is
not loopback, any database not named `starfetch_test`, and (for destructive fixture cleanup) any owner connection whose
`current_user` is not `starfetch_test_role`.

> **Status.**
>
> - **Windows, real (A2-FAS + monitoring correction):** steps 1–3a, 4, 5 and 6 were run by David on Windows
>   (PowerShell 5.1, PostgreSQL 17.11) and passed, with one workaround: step 3a needed a temporary local admin, because
>   the A2-FAS `ADMIN_A2_AUTHZ_PRIVILEGES.sql` failed for an ordinary owner (`permission denied for schema admin_authz`).
> - **Provisioning correction (this version):** the corrected script, the owner `starfetch_test_role`, §1R and step 7
>   were run on **Linux only** (Node 24.23.0, PostgreSQL 17.12): with a NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS
>   owner and non-inherited custody membership, including a reproduction of the already-provisioned state below on
>   port 5435. Not yet run on Windows.

## Which path?

| Your situation | Do |
|---|---|
| **Already provisioned** with the earlier version of this guide (owner `starfetch`, custody configured, key installed) | **§1R only** (no drop, no re-migration, no key re-installation), then §4–§7 |
| Fresh machine / new database | §1, §2, §3, §3a, then §4–§7 |

Set these once per PowerShell window (all later commands use them). `$port` is your PostgreSQL server's port (5432 is
the installer default; David's server uses 5435):

```powershell
$port  = 5435
$pg    = @('-U','postgres','-h','127.0.0.1','-p',"$port")        # the local platform administrator (superuser)
$owner = "postgresql://starfetch_test_role:sf_test_owner_local_pw@127.0.0.1:$port/starfetch_test"
$app   = "postgresql://starfetch_app:sf_app_local_pw@127.0.0.1:$port/starfetch_test"
$cli   = "postgresql://starfetch_admin_cli:sf_cli_local_pw@127.0.0.1:$port/starfetch_test"
$aud   = "postgresql://starfetch_admin_auditor:sf_aud_local_pw@127.0.0.1:$port/starfetch_test"
$roles = @('-v','app_role=starfetch_app','-v','cli_role=starfetch_admin_cli','-v','auditor_role=starfetch_admin_auditor')
$authz = @('-v','authz_role=starfetch_authz') + $roles
$env:DATABASE_URL = $owner
```

The passwords are **local throwaway values**; do not reuse them anywhere. If your restricted roles were created with
other passwords, adjust `$app`, `$cli` and `$aud`.

**Who runs what.** The local superuser `postgres` acts only as the *platform administrator*: it creates roles and
databases and delegates membership. Everything else runs as the fixture owner `starfetch_test_role`, which is
`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS` (the same shape as a production migration owner). Do **not** make the
owner a superuser or admin to get past an error: that hides exactly the class of defect this guide is meant to find.

## 0. Prerequisites

| Tool | Version | Check |
|---|---|---|
| Node.js | 24.x (includes npm 11) | `node -v; npm -v` |
| PostgreSQL server + `psql` | **16 or 17** (role-grant options `INHERIT`/`SET`; `GRANT SET ON PARAMETER`), local service | `psql --version` |
| Git | any | `git --version` |

Add `psql` to PATH for this window if it is not found:

```powershell
$env:Path = "C:\Program Files\PostgreSQL\17\bin;$env:Path"
```

If `npm` is blocked by the execution policy (`npm.ps1 cannot be loaded`), either type `npm.cmd` instead of `npm` or run:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
```

All commands below run from the backend folder:

```powershell
cd C:\path\to\repo\starfetch-investment-backend
npm ci
npx prisma generate
```

## 1R. Reconcile an already-provisioned database (owner `starfetch`) — no drop, no key re-installation

The earlier version of this guide created the owner `starfetch`. The e2e fixtures refuse to clean tables unless the
owner connection is `starfetch_test_role` (`test/utils/admin-test-kit.ts`, `test/utils/test-app.ts`), and those guards
stay as they are. This section moves the **existing** `starfetch_test` (same database, same data, same migrations, same
key) to that owner.

**R1. Platform administrator: create the fixture owner and delegate custody and one test parameter.**

```powershell
@'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_test_role') THEN
    CREATE ROLE starfetch_test_role LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'sf_test_owner_local_pw';
  END IF;
END $$;
GRANT starfetch_authz TO starfetch_test_role WITH INHERIT FALSE, SET TRUE;
GRANT SET ON PARAMETER deadlock_timeout TO starfetch_test_role;
'@ | psql @pg -X -v ON_ERROR_STOP=1
```

`SET TRUE, INHERIT FALSE`: the owner may `SET ROLE starfetch_authz` (key installation, rollback) but never holds the
custody role's rights implicitly. `deadlock_timeout` is needed only by the e2e test K-01 (it makes the app backend the
deadlock victim); it is a superuser-level parameter, so an ordinary owner needs this one explicit grant.

**R2. Platform administrator: transfer the database and everything in it from `starfetch` to `starfetch_test_role`.**

```powershell
psql @pg -d starfetch_test -X -v ON_ERROR_STOP=1 -v from_owner=starfetch -v to_owner=starfetch_test_role -f docs/admin/sql/ADMIN_A2_LOCAL_TEST_OWNER_TRANSFER.sql
```

**Expected:** `NOTICE: OWNER_TRANSFERRED: database starfetch_test and all of its objects now belong to
starfetch_test_role (admin_authz untouched: owner starfetch_authz)`. One transaction, all or nothing. It refuses unless
it is connected to `starfetch_test` over loopback as the local superuser, and unless the new owner is NOSUPERUSER
NOBYPASSRLS NOCREATEROLE and is not a runtime, CLI, auditor or custody role. Schema `admin_authz` and the installed key
are not touched. Unlike `REASSIGN OWNED`, it changes nothing in any other database `starfetch` may own.

**R3. Platform administrator: the old owner loses custody.**

```powershell
'REVOKE starfetch_authz FROM starfetch CASCADE;' | psql @pg -X -v ON_ERROR_STOP=1
```

`CASCADE` also removes the `SET` grant that the A2-FAS script made to `starfetch` under its ADMIN OPTION. Optionally,
if `starfetch` owns no other database (`SELECT datname FROM pg_database WHERE datdba = 'starfetch'::regrole;`), disable
it with `ALTER ROLE starfetch NOLOGIN;`. You can also drop it once you no longer need it.

**R4. Fixture owner: verify; re-apply only if a check reports a difference.**

```powershell
psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql
psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql
```

**Expected:** `DB_PRIVILEGES_VERIFIED: …` and `AUTHZ_PRIVILEGES_VERIFIED: custody role starfetch_authz, 9 guards
enabled, runtime/CLI have no access to admin_authz, auditor has 3 read-only functions`.

If either one prints `…_MISMATCH` with a list of differences, re-run the matching apply script **as the owner**, then
VERIFY again. Both scripts are idempotent. `ADMIN_A2_AUTHZ_PRIVILEGES.sql` never touches `admin_authz.evidence_keys`, so
the key stays installed.

```powershell
psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql | Out-Null
psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql | Out-Null
```

**R5. Fixture owner: confirm the key is still there (no secret is printed) and that the owner cannot read it
directly.**

```powershell
psql $owner -X -c "SET ROLE starfetch_authz; SELECT kid, status FROM admin_authz.evidence_keys ORDER BY kid; RESET ROLE;"
psql $owner -X -c "SELECT count(*) FROM admin_authz.evidence_keys;"
```

**Expected:** first `authz-test-1 | ACTIVE`, then `ERROR: permission denied for schema admin_authz` (the owner does not
inherit custody). Do **not** run `ADMIN_A2_AUTHZ_KEY_INSTALL.sql` again.

**R6. Negative checks** (as in §3 and §3a): `ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql` and `ADMIN_A2_AUTHZ_NEGATIVE.sql` as
`$app`, `$cli` and `$aud`. Expected: only `PASS` lines (31+19, 15+4, 10+4 = 83).

Then continue with §4. Use `$owner` (`starfetch_test_role`) wherever an owner URL is needed. The old `starfetch` URL is
no longer used anywhere.

## 1. Fresh setup: the fixture owner and the test database (once)

Run as the platform administrator `postgres` (psql asks for its password). This **drops** an existing `starfetch_test`;
if you already have a provisioned one, use §1R instead.

```powershell
@'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_test_role') THEN
    CREATE ROLE starfetch_test_role LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'sf_test_owner_local_pw';
  END IF;
END $$;
GRANT SET ON PARAMETER deadlock_timeout TO starfetch_test_role;
DROP DATABASE IF EXISTS starfetch_test WITH (FORCE);
CREATE DATABASE starfetch_test OWNER starfetch_test_role;
'@ | psql @pg -X -v ON_ERROR_STOP=1
```

The `deadlock_timeout` grant is for e2e test K-01 only (see §1R R1).

## 2. Migrate (as the owner)

```powershell
npx prisma migrate deploy        # uses $env:DATABASE_URL = $owner
```

**Expected:** "All migrations have been successfully applied." This includes `20261202120000_admin_a2_staff_governance`
and `20261204120000_admin_a2_independent_recovery`, plus the A2-FAS migration
`20261210120000_admin_a2_authz_evidence_boundary`.

## 3. Create the restricted roles (as `postgres`) and apply the grants (as the owner)

```powershell
@'
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES ('starfetch_app','sf_app_local_pw'),('starfetch_admin_cli','sf_cli_local_pw'),
                                 ('starfetch_admin_auditor','sf_aud_local_pw')) v(n,p) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.n) THEN
      EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L', r.n, r.p);
    END IF;
  END LOOP;
END $$;
'@ | psql @pg -X -v ON_ERROR_STOP=1

psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql | Out-Null
psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql
```

**Expected:** `NOTICE: DB_PRIVILEGES_VERIFIED: 67 tables x 7 privileges x 3 roles + governance columns match the matrix
exactly`.

The SQL files no longer use `\g /dev/null`, which does not exist on Windows. They use `\gset` into a throwaway variable.

**Negative checks.** Every statement must be refused by the grants. Run them connected as each role:

```powershell
psql $app -X -v ON_ERROR_STOP=1 -v as=app -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
psql $cli -X -v ON_ERROR_STOP=1 -v as=cli -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
psql $aud -X -v ON_ERROR_STOP=1 -v as=aud -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
```

**Expected:** only `PASS` lines (31, 15 and 10). Each run ends with exit code 0 (`$LASTEXITCODE`).

> Re-creating the database (step 1) removes the grants. Afterwards, repeat step 2, step 3 and step 3a.

## 3a. A2-FAS: key-custody role, ownership transfer and the synthetic evidence key

**Platform administrator:** create the NOLOGIN custody role and delegate **non-inherited** membership to the owner.
That is all the administrator does; no superuser or temporary admin is needed after this.

```powershell
@'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_authz') THEN
    CREATE ROLE starfetch_authz NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
END $$;
GRANT starfetch_authz TO starfetch_test_role WITH INHERIT FALSE, SET TRUE;
'@ | psql @pg -X -v ON_ERROR_STOP=1
```

**Owner** (`starfetch_test_role`, ordinary role):

```powershell
psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql | Out-Null
# Synthetic TEST key only (= test/utils/admin-test-kit.ts TEST_AUTHZ_EVIDENCE_KEY). Never a production value.
$key = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-authz-evidence-key-0001')).TrimEnd('=').Replace('+','-').Replace('/','_')
psql $owner -X -q -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-test-1 -v key_b64url=$key -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql
psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql
psql $app -X -v ON_ERROR_STOP=1 -v as=app -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
psql $cli -X -v ON_ERROR_STOP=1 -v as=cli -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
psql $aud -X -v ON_ERROR_STOP=1 -v as=aud -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
```

**Expected:** `AUTHZ_PRIVILEGES_VERIFIED: custody role starfetch_authz, 9 guards enabled, runtime/CLI have no access to
admin_authz, auditor has 3 read-only functions`, then `AUTHZ_NEGATIVE_OK` with 19, 4 and 4 refusals (only `PASS` lines,
`$LASTEXITCODE` 0). Passing the key with `-v key_b64url` is acceptable **only** for this synthetic test key; for a real
key omit it and psql prompts.

If the apply script stops with `AUTHZ_PRIVILEGES_REFUSED: …`, nothing was changed; the message names the fix:

- no membership → the `GRANT … WITH INHERIT FALSE, SET TRUE` above is missing;
- inherited membership → `REVOKE INHERIT OPTION FOR starfetch_authz FROM starfetch_test_role;`;
- run as a runtime role → use `$owner`.

## 4. Static checks

```powershell
npx prisma validate
npm run typecheck
npx eslint "src/modules/admin/**/*.ts" "test/admin*.ts" "test/utils/*.ts"
npm run build
npm run security:file-type
```

## 5. Production dependency audit gate

```powershell
npm run security:audit:selftest
npm run security:audit
node scripts/security/check-prod-audit.mjs
```

**Expected:**

- The self-test reports 10 passing tests. Its `[mocked win32]` cases are mocked; the `[real host]` case is real.
- `npm run security:audit` prints `npm audit --omit=dev (via npm_execpath): {… "moderate":2,"high":0,"critical":0 …}`,
  then `security:audit OK — only allowlisted advisories present (GHSA-36xv-jgw5-4q75)`.
- Running `node …` directly shows `via bundled-npm` and the same result.

The gate runs `node.exe <npm-cli.js> audit --omit=dev --json` without a shell. It never spawns `npm.cmd`. If it cannot
find `npm-cli.js`, it fails closed with instructions. You can point it at the file with:

```powershell
$env:SF_NPM_CLI_JS = 'C:\Program Files\nodejs\node_modules\npm\bin\npm-cli.js'
```

## 6. Unit tests

```powershell
cmd /c "npx jest --ci > unit-windows.log 2>&1"; $LASTEXITCODE
Select-String -Path unit-windows.log -Pattern '^Tests:'
```

**Expected:** `0 failed`, exit code 0.

In `credential-delivery.spec.ts` on Windows:

- the 3 **POSIX-only** tests are *skipped*;
- the 3 **REAL icacls** tests *run*;
- the 4 host-platform tests run with real `icacls`;
- the mocked-icacls tests run.

To see the per-test result:

```powershell
npx jest src/modules/admin/cli/credential-delivery.spec.ts --verbose
```

`cmd /c "… > file 2>&1"` is used because in Windows PowerShell 5.1, `2>&1 | Tee-Object` turns native stderr into error
records and writes UTF-16 files.

## 7. E2E: restricted runtime roles (the production-shaped run)

```powershell
$env:DATABASE_URL = $owner                                         # fixture owner starfetch_test_role: fixtures/cleanup only
$env:ADMIN_TEST_APP_DATABASE_URL = "$app?schema=public"
$env:ADMIN_TEST_CLI_DATABASE_URL = "$cli?schema=public"
$env:ADMIN_TEST_AUDITOR_DATABASE_URL = "$aud?schema=public"
Remove-Item Env:SF_SCRATCH_DIR -ErrorAction SilentlyContinue      # default scratch = %TEMP%
cmd /c "npx jest --config ./test/jest-e2e.json --maxWorkers=1 --workerIdleMemoryLimit=700MB > e2e-restricted-windows.log 2>&1"; $LASTEXITCODE
Select-String -Path e2e-restricted-windows.log -Pattern '^Tests:|^FAIL'
```

**Expected:** 0 failed, exit code 0. The app connects as `starfetch_app` and the CLI as `starfetch_admin_cli`; the
harness verifies this.

The trust-boundary characterization suite (`admin-a2-db-trust-boundary.e2e-spec.ts`, **TB-01 … TB-17**) runs only in
this mode. Since A2-FAS it proves that the runtime and CLI roles are **refused** when they try to forge sessions,
step-up grants, approvals, role assignments, passwords or authenticators. TB-15 … TB-17 run the monitoring job
`scripts/admin-authz-monitor.mjs` as the auditor. See `ADMIN_A2_AUTHZ_BOUNDARY.md`.

What to expect from the fixture/custody separation:

- The fixture owner reaches `admin_authz` **only** through `SET LOCAL ROLE starfetch_authz` inside a transaction (test
  key setup, TB ledger fixtures). A few `permission denied for schema admin_authz` lines in the log are **expected**:
  they are TB assertions that the owner, runtime and CLI cannot read the boundary directly. Judge the run by `Tests:`.
- TB-08 (key rotation) inserts one random synthetic `RETIRED` key per run. `authz-test-1` itself is never modified.
- K-01 fails immediately with `K-01 fixture precondition: … GRANT SET ON PARAMETER deadlock_timeout …` if the §1/§1R
  parameter grant is missing.
- The destructive fixtures refuse when the owner connection is not exactly `starfetch_test` on `127.0.0.1`/`::1` as
  `starfetch_test_role`. You will see `UnsafeTestDatabaseError`, `Refusing admin cleanup outside the isolated
  starfetch_test database.`, `Refusing cleanup: live PostgreSQL identity is not the designated isolated starfetch_test
  target.` or `… requires positively verified starfetch_test|127.0.0.1|starfetch_test_role.` That happens with the old
  owner `starfetch`, a different database name, or `localhost` resolving to a socket or a non-loopback address. This is
  intentional: fix the URL, not the guard.

Single suites, for a quicker check:

```powershell
npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a2-db-trust-boundary.e2e-spec.ts
npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a1-hardening.e2e-spec.ts
npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a2-credentials-recovery.e2e-spec.ts
npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a2-independent-recovery.e2e-spec.ts
npm run test:admin-authz-monitor
```

For an optional owner-mode baseline, open a new window or run
`Remove-Item Env:ADMIN_TEST_APP_DATABASE_URL, Env:ADMIN_TEST_CLI_DATABASE_URL`, then run the same jest command. The
trust-boundary suite is then reported as skipped.

## 8. What to send back

Send:

- `unit-windows.log` and `e2e-restricted-windows.log`;
- the console output of §1R (R2, R4, R5) or of steps 3 and 3a, and of step 5;
- `node -v; npm -v; psql --version; $PSVersionTable.PSVersion`.

Until they arrive, the provisioning correction and the e2e run with the non-superuser fixture owner are reported as
"Linux-tested only".

## 9. Clean up

```powershell
'DROP DATABASE IF EXISTS starfetch_test WITH (FORCE);' | psql @pg -X
Remove-Item Env:DATABASE_URL, Env:ADMIN_TEST_APP_DATABASE_URL, Env:ADMIN_TEST_CLI_DATABASE_URL, Env:ADMIN_TEST_AUDITOR_DATABASE_URL -ErrorAction SilentlyContinue
```

The local roles can stay. To drop them after the database is gone:

```sql
REVOKE SET ON PARAMETER deadlock_timeout FROM starfetch_test_role;
DROP ROLE starfetch_app, starfetch_admin_cli, starfetch_admin_auditor, starfetch_authz, starfetch_test_role;
```

Add `starfetch` to the list if it still exists from the earlier guide.
