# Admin A2: Local Verification on Windows (PowerShell 5.1)

This guide covers a Windows 10/11 developer machine with Windows PowerShell 5.1. PowerShell 7 works the same way. You
will:

- migrate an **isolated local** test database;
- create the three restricted roles;
- run the unit tests, the audit gate and the e2e suite.

**Synthetic data only.** Never point any of this at Neon, staging or production. The e2e guard refuses any host that is
not loopback and any database not named `starfetch_test`.

> **A2-FAS (authorization evidence boundary):** none of the FAS changes have been run on Windows. Everything was run
> on Linux only (Node 24.23.0, PostgreSQL 17.12, synthetic database). Step 3a below is new; the Windows run is the
> first real check of it on Windows.
>
> What has been tested where (A2-WS):
>
> - **Linux:** everything below was run on Linux (Node 24, PostgreSQL 17).
> - **Windows, mocked:** the Windows code paths were checked on Linux with **mocked** platform values. That covers npm
>   resolution in the audit gate and `icacls` handling in credential delivery.
> - **Windows, real:** the real-`icacls` tests and the real Windows audit invocation have **not** run on Windows yet.
>   This guide is how to run them. Please send back the log files from step 8.

## 0. Prerequisites

| Tool | Version | Check |
|---|---|---|
| Node.js | 24.x (includes npm 11) | `node -v; npm -v` |
| PostgreSQL server + `psql` | **16 or 17** (A2-FAS uses PostgreSQL 16 role-grant options), local service | `psql --version` |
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

## 1. Create the local owner role and the test database (once)

Run this as the PostgreSQL superuser `postgres`. It asks for that user's password. The passwords below are **local
throwaway values**; do not reuse them anywhere.

```powershell
@'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch') THEN
    CREATE ROLE starfetch LOGIN PASSWORD 'starfetch_sandbox_local_pw';
  END IF;
END $$;
DROP DATABASE IF EXISTS starfetch_test WITH (FORCE);
CREATE DATABASE starfetch_test OWNER starfetch;
'@ | psql -U postgres -h 127.0.0.1 -X -v ON_ERROR_STOP=1
```

## 2. Migrate (as the owner)

```powershell
$env:DATABASE_URL = 'postgresql://starfetch:starfetch_sandbox_local_pw@127.0.0.1:5432/starfetch_test'
npx prisma migrate deploy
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
'@ | psql -U postgres -h 127.0.0.1 -X -v ON_ERROR_STOP=1

$roles = @('-v','app_role=starfetch_app','-v','cli_role=starfetch_admin_cli','-v','auditor_role=starfetch_admin_auditor')
psql $env:DATABASE_URL -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql | Out-Null
psql $env:DATABASE_URL -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql
```

**Expected:** `NOTICE: DB_PRIVILEGES_VERIFIED: 67 tables x 7 privileges x 3 roles + governance columns match the matrix
exactly`.

The SQL files no longer use `\g /dev/null`, which does not exist on Windows. They use `\gset` into a throwaway variable.

**Negative checks.** Every statement must be refused by the grants. Run them connected as each role:

```powershell
$app = 'postgresql://starfetch_app:sf_app_local_pw@127.0.0.1:5432/starfetch_test'
$cli = 'postgresql://starfetch_admin_cli:sf_cli_local_pw@127.0.0.1:5432/starfetch_test'
$aud = 'postgresql://starfetch_admin_auditor:sf_aud_local_pw@127.0.0.1:5432/starfetch_test'
psql $app -X -v ON_ERROR_STOP=1 -v as=app -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
psql $cli -X -v ON_ERROR_STOP=1 -v as=cli -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
psql $aud -X -v ON_ERROR_STOP=1 -v as=aud -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql
```

**Expected:** only `PASS` lines (31, 15 and 10). Each run ends with exit code 0 (`$LASTEXITCODE`).

> Re-creating the database (step 1) removes the grants. Afterwards, repeat step 2, step 3 and step 3a.

## 3a. A2-FAS: key-custody role, ownership transfer and the synthetic evidence key

Create the NOLOGIN custody role as `postgres` and give the local owner `starfetch` ADMIN OPTION on it (on Neon the owner
gets this automatically when it creates the role itself):

```powershell
@'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_authz') THEN
    CREATE ROLE starfetch_authz NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
END $$;
GRANT starfetch_authz TO starfetch WITH ADMIN OPTION, INHERIT FALSE, SET FALSE;
'@ | psql -U postgres -h 127.0.0.1 -X -v ON_ERROR_STOP=1

$authz = @('-v','authz_role=starfetch_authz') + $roles
psql $env:DATABASE_URL -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql | Out-Null
# Synthetic TEST key only (= test/utils/admin-test-kit.ts TEST_AUTHZ_EVIDENCE_KEY). Never a production value.
$key = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-authz-evidence-key-0001')).TrimEnd('=').Replace('+','-').Replace('/','_')
psql $env:DATABASE_URL -X -q -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-test-1 -v key_b64url=$key -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql
psql $env:DATABASE_URL -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql
psql $app -X -v ON_ERROR_STOP=1 -v as=app -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
psql $cli -X -v ON_ERROR_STOP=1 -v as=cli -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
psql $aud -X -v ON_ERROR_STOP=1 -v as=aud -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql
```

**Expected:** `AUTHZ_PRIVILEGES_VERIFIED: custody role starfetch_authz, 9 guards enabled, runtime/CLI have no access to
admin_authz, auditor has 3 read-only functions`, then `AUTHZ_NEGATIVE_OK` with 19, 4 and 4 refusals (only `PASS` lines,
`$LASTEXITCODE` 0). Passing the key with `-v key_b64url` is acceptable **only** for this synthetic test key; for a real
key omit it and psql prompts.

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
$env:DATABASE_URL = 'postgresql://starfetch:starfetch_sandbox_local_pw@127.0.0.1:5432/starfetch_test'   # owner: fixtures only
$env:ADMIN_TEST_APP_DATABASE_URL = 'postgresql://starfetch_app:sf_app_local_pw@127.0.0.1:5432/starfetch_test?schema=public'
$env:ADMIN_TEST_CLI_DATABASE_URL = 'postgresql://starfetch_admin_cli:sf_cli_local_pw@127.0.0.1:5432/starfetch_test?schema=public'
$env:ADMIN_TEST_AUDITOR_DATABASE_URL = 'postgresql://starfetch_admin_auditor:sf_aud_local_pw@127.0.0.1:5432/starfetch_test?schema=public'
Remove-Item Env:SF_SCRATCH_DIR -ErrorAction SilentlyContinue      # default scratch = %TEMP%
cmd /c "npx jest --config ./test/jest-e2e.json --maxWorkers=1 --workerIdleMemoryLimit=700MB > e2e-restricted-windows.log 2>&1"; $LASTEXITCODE
Select-String -Path e2e-restricted-windows.log -Pattern '^Tests:|permission denied'
```

**Expected:** 0 failed, exit code 0, no `permission denied`. The app connects as `starfetch_app` and the CLI as
`starfetch_admin_cli`; the harness verifies this. The trust-boundary characterization suite
(`admin-a2-db-trust-boundary.e2e-spec.ts`, TB-01 … TB-15) runs only in this mode. Since A2-FAS it proves that the
runtime and CLI roles are **refused** when they try to forge sessions, step-up grants, approvals, role assignments,
passwords or authenticators, and it runs the monitoring job `scripts/admin-authz-monitor.mjs` (TB-15). See
`ADMIN_A2_AUTHZ_BOUNDARY.md`.

Single suites, for a quicker check:

```powershell
npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a2-credentials-recovery.e2e-spec.ts
npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a2-independent-recovery.e2e-spec.ts
npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a2-db-trust-boundary.e2e-spec.ts
```

For an optional owner-mode baseline, open a new window or run
`Remove-Item Env:ADMIN_TEST_APP_DATABASE_URL, Env:ADMIN_TEST_CLI_DATABASE_URL`, then run the same jest command. The
trust-boundary suite is then reported as skipped.

## 8. What to send back

Send `unit-windows.log`, `e2e-restricted-windows.log` and the console output of steps 3, 3a and 5. Also send
`node -v; npm -v; psql --version; $PSVersionTable.PSVersion`. These are the first **actual Windows** results for the
real-`icacls` tests and the audit gate. Until they arrive, those items are reported as "Linux-tested + Windows-mocked".

## 9. Clean up

```powershell
'DROP DATABASE IF EXISTS starfetch_test WITH (FORCE);' | psql -U postgres -h 127.0.0.1 -X
Remove-Item Env:DATABASE_URL, Env:ADMIN_TEST_APP_DATABASE_URL, Env:ADMIN_TEST_CLI_DATABASE_URL, Env:ADMIN_TEST_AUDITOR_DATABASE_URL -ErrorAction SilentlyContinue
```

The local roles can stay, or you can drop them with `DROP ROLE starfetch_app, starfetch_admin_cli,
starfetch_admin_auditor, starfetch_authz;` after the database is gone.
