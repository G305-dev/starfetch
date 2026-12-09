# Admin A3: Local Verification on Windows (PowerShell 5.1) — acceptance-correction version

This guide sets up the A3 **acceptance correction** on David's Windows machine and runs every check. It assumes that
`ADMIN_A2_WINDOWS_LOCAL_VERIFICATION.md` (PC version) passed on this machine: PostgreSQL 17 on loopback, the
`postgres` administrator password, Node 24 and the repository.

**Synthetic data only.** Never point this at Neon, staging or production. The e2e guards refuse any non-loopback host,
any database other than `starfetch_test`, and any destructive cleanup whose owner is not `starfetch_test_role`.

> **Status.** Every step was run on **Linux** (Node 24.23.0, PostgreSQL 17, non-superuser owner, restricted roles).
> It has not been run on Windows yet. Expected numbers below are the Linux results.

**Every native command is checked.** The helper `Run` throws on a non-zero exit code, so the window stops at the first
failure. Where a non-zero code is the expected result (refusals), the guide checks the code explicitly.

## 0. Window setup

Open a **new** Windows PowerShell 5.1 window and paste this block as is (adjust the port and the repository path):

```powershell
$ErrorActionPreference = 'Stop'
function Run([scriptblock]$b) { & $b; if ($LASTEXITCODE -ne 0) { throw "native command failed with exit code $LASTEXITCODE" } }
function Expect([int]$code, [scriptblock]$b) { & $b; $rc = $LASTEXITCODE; if ($rc -ne $code) { throw "expected exit code $code, got $rc" }; "exit code $rc (expected)" }
$port  = 5435
$pg    = @('-U','postgres','-h','127.0.0.1','-p',"$port")
$owner = "postgresql://starfetch_test_role:sf_test_owner_local_pw@127.0.0.1:$port/starfetch_test"
$app   = "postgresql://starfetch_app:sf_app_local_pw@127.0.0.1:$port/starfetch_test"
$cli   = "postgresql://starfetch_admin_cli:sf_cli_local_pw@127.0.0.1:$port/starfetch_test"
$aud   = "postgresql://starfetch_admin_auditor:sf_aud_local_pw@127.0.0.1:$port/starfetch_test"
$prov  = "postgresql://starfetch_account_provisioner:sf_prov_local_pw@127.0.0.1:$port/starfetch_test"
$roles = @('-v','app_role=starfetch_app','-v','cli_role=starfetch_admin_cli','-v','auditor_role=starfetch_admin_auditor')
$authz = @('-v','authz_role=starfetch_authz') + $roles
$env:DATABASE_URL = $owner
$env:Path = "C:\Program Files\PostgreSQL\17\bin;$env:Path"
$repo = 'C:\path\to\repo'
cd $repo
```

## 1. Apply the patch

The package contains two patches (folder `patch/`):

| Patch | Apply on | Use when |
|---|---|---|
| `A3_ACCEPTANCE_CORRECTION.patch` | the **A3 original** state (main `abfa5a2…` + the delivered `A3_INVESTOR_ACCOUNTS.patch`, committed) | you already applied and committed the first A3 package |
| `A3_CUMULATIVE_FROM_MAIN.patch` | main `abfa5a270f3ae95d8d4e637f9b528fe2667e5d5a` (= A2 in production) | a clean checkout of main |

```powershell
Run { git status --short }                  # must print nothing
Run { git log -1 --format=%H }              # note the commit you are on
Run { git apply --check patch\A3_ACCEPTANCE_CORRECTION.patch }   # or the cumulative patch on main
Run { git apply patch\A3_ACCEPTANCE_CORRECTION.patch }
cd starfetch-investment-backend
Run { npm ci }
Run { npx prisma generate }
(Get-FileHash prisma\migrations\20261213090000_admin_a3_investment_accounts\migration.sql -Algorithm SHA256).Hash
(Get-ChildItem prisma\migrations -Directory).Count
```

**Expected:** `git apply --check` prints nothing. The migration hash is
`B8CCD55A8BB6DCDF2BAF5F7D3C4C7F97C3029662907F602B391F328BF6CA3810` and there are **24** migration folders.

## 2. Re-create the test database (the A3 migration was revised)

The unreleased A3 migration was edited (decision A3-C12), so a database that applied the original A3 migration must be
re-created. This drops only the local `starfetch_test` database.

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
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES ('starfetch_app','sf_app_local_pw'),('starfetch_admin_cli','sf_cli_local_pw'),
                                 ('starfetch_admin_auditor','sf_aud_local_pw'),
                                 ('starfetch_account_provisioner','sf_prov_local_pw')) v(n,p) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.n) THEN
      EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L', r.n, r.p);
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_authz') THEN
    CREATE ROLE starfetch_authz NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
END $$;
GRANT starfetch_authz TO starfetch_test_role WITH INHERIT FALSE, SET TRUE;
'@ | psql @pg -X -v ON_ERROR_STOP=1
if ($LASTEXITCODE -ne 0) { throw "database setup failed ($LASTEXITCODE)" }
Run { npx prisma migrate deploy }
```

**Expected:** 24 migrations applied, the last one `20261213090000_admin_a3_investment_accounts`, then "All migrations
have been successfully applied." Until §3 the six A3 tables refuse every write (fail-closed placeholders).

## 3. Grants, custody, A3 guards, provisioning role, VERIFY (as the owner)

The order matters (rehearsal finding, decision A3-C13): privilege matrix → A2 custody → synthetic key → A3 guards →
provisioning grants → VERIFY.

```powershell
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql | Out-Null }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql | Out-Null }
# Synthetic TEST key only (= test/utils/admin-test-kit.ts). Never a production value.
$key = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-authz-evidence-key-0001')).TrimEnd('=').Replace('+','-').Replace('/','_')
Run { psql $owner -X -q -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-test-1 -v key_b64url=$key -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A3_AUTHZ_GUARDS.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 -v provisioner_role=starfetch_account_provisioner -f docs/admin/sql/ADMIN_A3_PROVISIONER_PRIVILEGES.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql }
```

**Expected:**

- The provisioner script lists the role's 15 table privileges (INSERT/SELECT on the run, account and quarantine tables;
  SELECT on `portfolios` plus UPDATE on its two link columns; read-only eligibility columns) and refuses to run if the
  role has dangerous attributes or memberships.
- `DB_PRIVILEGES_VERIFIED: 72 tables x 7 privileges x 3 roles + governance columns match the matrix exactly`.
- `AUTHZ_PRIVILEGES_VERIFIED: custody role starfetch_authz, 15 guards enabled, …`.

## 4. Negative checks (connected as each restricted role)

```powershell
foreach ($r in @(@($app,'app'), @($cli,'cli'), @($aud,'aud'))) {
  Run { psql $r[0] -X -v ON_ERROR_STOP=1 -v as=$($r[1]) -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql | Select-String 'FAIL|NEGATIVE_OK' }
  Run { psql $r[0] -X -v ON_ERROR_STOP=1 -v as=$($r[1]) -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql      | Select-String 'FAIL|NEGATIVE_OK' }
}
```

**Expected:** no `FAIL` line, and:

| Role | DB privileges negative | Authz negative |
|---|---|---|
| app | `DB_PRIVILEGES_NEGATIVE_OK: 51 denials` | `AUTHZ_NEGATIVE_OK: 24 refusals` |
| cli | `20 denials` | `4 refusals` |
| aud | `14 denials` | `4 refusals` |

Total: 117 refusals.

## 5. Static checks

```powershell
Run { npx prisma validate }
Run { npm run typecheck }
Run { npx eslint "src/modules/admin/**/*.ts" "src/modules/auth/**/*.ts" "src/admin-cli/*.ts" "test/admin*.ts" "test/utils/*.ts" }
Run { npm run build }
Run { python docs/admin/tools/gen-a3-openapi.py $env:TEMP\a3.yaml }
Run { fc.exe /b $env:TEMP\a3.yaml docs\admin\ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml }
Run { fc.exe /b $env:TEMP\a3.json docs\admin\ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.json }
```

**Expected:** all exit 0; both files regenerate byte-identically (`FC: no differences encountered`). The generator needs
Python 3 with PyYAML. Without Python, skip the last three lines: the parity unit test (§6) checks the same contract.
The full-repository `npm run lint` reports 13 errors in 8 files that are unchanged since main (individual KYC, joint,
verification documents); they are not part of this change.

## 6. Unit tests

```powershell
cmd /c "npx jest --ci > unit-a3c-windows.log 2>&1"; $unitRc = $LASTEXITCODE; "unit exit code $unitRc"
Select-String -Path unit-a3c-windows.log -Pattern '^Tests:|^FAIL'
if ($unitRc -ne 0) { throw "unit tests failed ($unitRc)" }
```

**Expected:** exit code 0. On Linux: **861 passed, 5 skipped** (A3 original 814 + 47: real bank-source reader 24, rules,
contract parity). The Windows skip counts from the A2 guide still apply.

## 7. E2E with restricted runtime roles

```powershell
$env:DATABASE_URL = $owner
$env:ADMIN_TEST_APP_DATABASE_URL = "$app?schema=public"
$env:ADMIN_TEST_CLI_DATABASE_URL = "$cli?schema=public"
$env:ADMIN_TEST_AUDITOR_DATABASE_URL = "$aud?schema=public"
Remove-Item Env:SF_SCRATCH_DIR -ErrorAction SilentlyContinue
cmd /c "npx jest --config ./test/jest-e2e.json --maxWorkers=1 --workerIdleMemoryLimit=700MB > e2e-a3c-restricted-windows.log 2>&1"; $e2eRc = $LASTEXITCODE; "e2e exit code $e2eRc"
Select-String -Path e2e-a3c-restricted-windows.log -Pattern '^Tests:|^FAIL'
if ($e2eRc -ne 0) { throw "e2e failed ($e2eRc)" }
```

**Expected:** exit code 0; the Linux counts are in the completion report (A3 suite: 29 tests). Two
`permission denied for schema admin_authz` lines are expected (A2 TB assertions).

A3 suite only (about 2–3 minutes): `Run { npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a3-investor-accounts.e2e-spec.ts }`.
IA-15 … IA-29 are the acceptance-correction tests (P0-1 bank prerequisite and races, P0-2 provisioning, P0-3 real reader,
P1-4 contract, P1-5 evidence). IA-14 needs `psql` on PATH.

## 8. Built CLI with the provisioning role (synthetic env)

Run in the **same window, after §7** (the e2e leaves the A3 tables empty). Synthetic configuration and test key only.

```powershell
function b64u([byte[]]$b) { [Convert]::ToBase64String($b).TrimEnd('=').Replace('+','-').Replace('/','_') }
function rnd { $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); b64u $b }
$env:ADMIN_API_ENABLED = 'approved-v1'; $env:ADMIN_API_RELEASE_APPROVED = 'true'
$env:ADMIN_BFF_HMAC_KEYS_JSON = '{"bff-test-1":"' + (rnd) + '"}'
$env:ADMIN_MFA_ENCRYPTION_KEYS_JSON = '{"current":"mfa-test-1","keys":{"mfa-test-1":"' + (rnd) + '"}}'
$env:ADMIN_RECOVERY_CODE_HMAC_SECRET = rnd; $env:ADMIN_CSRF_HMAC_SECRET = rnd; $env:ADMIN_RATE_LIMIT_HMAC_SECRET = rnd
$env:ADMIN_AUTHZ_EVIDENCE_KEY_ID = 'authz-test-1'
$env:ADMIN_AUTHZ_EVIDENCE_KEY = b64u ([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-authz-evidence-key-0001'))
$env:ADMIN_RATE_LIMIT_REDIS_REST_URL = 'https://admin-rl.synthetic.test'; $env:ADMIN_RATE_LIMIT_REDIS_REST_TOKEN = 'synthetic-admin-redis-token-0000'
$env:ADMIN_STAFF_EMAIL_POLICY = 'any-domain-invitation-only'

# a) runtime and admin-CLI credentials are refused with exit code 2 (BACKFILL_REQUIRES_OWNER)
$env:DATABASE_URL = "$app?schema=public"; Expect 2 { node dist/admin-cli/main.js investment-accounts-backfill --dry-run --operator "David" --approval-ref CHG-WIN-1 }
$env:DATABASE_URL = "$cli?schema=public"; Expect 2 { node dist/admin-cli/main.js investment-accounts-backfill --dry-run --operator "David" --approval-ref CHG-WIN-1 }
# b) provisioning role: reconcile before any backfill is refused (exit 2), then dry run, backfill, reconcile, verify
$env:DATABASE_URL = "$prov?schema=public"
Expect 2 { node dist/admin-cli/main.js investment-accounts-reconcile --i-am-the-authorized-operator --operator "David" --approval-ref REC-WIN-0 }
Run { node dist/admin-cli/main.js investment-accounts-backfill --dry-run --operator "David" --approval-ref CHG-WIN-1 }
Run { node dist/admin-cli/main.js investment-accounts-backfill --i-am-the-authorized-operator --operator "David" --approval-ref CHG-WIN-1 }
Run { node dist/admin-cli/main.js investment-accounts-reconcile --i-am-the-authorized-operator --operator "David" --approval-ref REC-WIN-1 }
Run { node dist/admin-cli/main.js investment-accounts-backfill-verify }
# c) roll both runs back, newest first (owner, break-glass script)
$runs = @(psql $owner -XAt -c 'select id from investment_account_backfill_runs order by "startedAt" desc')
if ($LASTEXITCODE -ne 0 -or $runs.Count -ne 2) { throw "expected 2 runs, got $($runs.Count)" }
foreach ($id in $runs) { Run { psql $owner -X -v ON_ERROR_STOP=1 -v operator="David" -v approval_ref=CHG-WIN-RB -v run_id=$id -f docs/admin/sql/ADMIN_A3_BACKFILL_ROLLBACK.sql } }
$env:DATABASE_URL = "$owner?schema=public"; Run { node dist/admin-cli/main.js verify-audit-chain }
```

**Expected:**

- (a) both print `BACKFILL_REQUIRES_OWNER` and `exit code 2 (expected)`.
- (b) `RECONCILIATION_REQUIRES_BACKFILL` with exit code 2; `DRY RUN (rolled back, nothing written) mode=BACKFILL …`;
  `Backfill committed mode=BACKFILL run=…` with `verification: OK`; `Reconciliation committed mode=RECONCILIATION run=…`;
  verify prints JSON with `"ok": true` and a backlog of zeros (exit code 0). On the empty test database every count is 0.
- (c) two `A3_BACKFILL_ROLLED_BACK: run …` lines, then `Admin audit chain intact.`

Close the window afterwards; the synthetic variables live only in this window.

## 9. Upgrade rehearsal (Linux evidence only)

The A2 → A3 upgrade rehearsal (`scripts/upgrade-rehearsal.sh` in the package's `evidence/`) is a bash script and was
run on Linux only (`REHEARSAL_OK`; log in `evidence/logs/`). It is not required on Windows.

## 10. What to send back

- `unit-a3c-windows.log` and `e2e-a3c-restricted-windows.log`.
- The console output of §1–§5 and §8 (including every `exit code` line).
- `node -v; npm -v; psql --version; $PSVersionTable.PSVersion`.

## 11. Clean up / undo on this machine

The A3 objects stay in the local test database. To return to the PC state, re-create the database with the A2 guide
§1–§3a and undo the patch from the repository root with `git apply -R patch\A3_ACCEPTANCE_CORRECTION.patch` (if it was
not committed) or check out your previous commit. There is intentionally no A3 schema rollback script (decision A3-D5).
