# Admin A4 + A5: Local Verification on Windows (PowerShell 5.1)

This guide applies the A4/A5 backend patch (**final commercial-policy correction 0.5.0-a4a5**: DEC-2 day-count / nearest-kobo policies, monthly and quarterly interest schedules and settlement, custom part-principal rollover, WHT before the penalty, three distinct people for sensitive money flows; on top of the 0.4.0 redemption, rollover, WHT and capabilities) on David's Windows machine and runs every check: migration, grants, custody guards, VERIFY, the negative SQL for all four roles, static checks, unit tests and restricted e2e.

It assumes `ADMIN_A3_WINDOWS_LOCAL_VERIFICATION.md` passed on this machine. That gives you PostgreSQL 17 on loopback (port 5435 in that guide), the `postgres` administrator password, Node 24, Python 3 with PyYAML (optional) and the repository.

**Synthetic data only.** Never point this at Neon, staging or production. The e2e guards refuse any non-loopback host, any database other than `starfetch_test`, and any destructive cleanup whose owner is not `starfetch_test_role`.

> **Status: NOT RUN ON WINDOWS.** Every step below was run on **Linux** only: Node 24.23.0, PostgreSQL 17, a non-superuser owner and the restricted roles. The expected numbers are the Linux results from 2026-12-15 (0.5.0, after the last code change). Nobody has run this guide on Windows yet. For a long-lived frontend integration database (HTTPS, BFF, synthetic data set), use `ADMIN_A4_A5_INTEGRATION_ENVIRONMENT.md` and `scripts/integration/*.ps1` instead.

**Every native command is checked.** The helper `Run` throws on a non-zero exit code, so the window stops at the first failure. Where a non-zero code is the expected result, `Expect` checks the code explicitly.

## 0. Window setup

Open a **new** Windows PowerShell 5.1 window and paste this block as is. Adjust the port and the repository path.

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
$pkg  = 'C:\path\to\STARFETCH_ADMIN_A4_A5_BACKEND_CORRECTION_0.5.0'   # the unzipped package
cd $repo
```

## 1. Apply the patch on a clean checkout of `d27d609`

```powershell
Run { git status --short }                  # must print nothing
Run { git checkout --detach d27d609c09ce3943dabe4a7fddb1b10d90228422 }
Run { git rev-parse HEAD:starfetch-investment-backend }   # 4b4cb6f84c1f34069379e3e3af05b343719f2df7
Run { git apply --check "$pkg\patch\A4_A5_CUMULATIVE_FROM_d27d609.patch" }
Run { git apply "$pkg\patch\A4_A5_CUMULATIVE_FROM_d27d609.patch" }
cd starfetch-investment-backend
Run { npm ci }
Run { npx prisma generate }
(Get-FileHash prisma\migrations\20261214090000_admin_a4a5_products_ledger\migration.sql -Algorithm SHA256).Hash
(Get-FileHash prisma\migrations\20261215090000_admin_a4a5_investment_policies\migration.sql -Algorithm SHA256).Hash
(Get-FileHash prisma\migrations\20261216090000_admin_a4a5_final_policy\migration.sql -Algorithm SHA256).Hash
(Get-FileHash prisma\migrations\20261217090000_admin_a4a5_schedule_binding\migration.sql -Algorithm SHA256).Hash
(Get-ChildItem prisma\migrations -Directory).Count
```

**Expected:**
- `git apply --check` prints nothing.
- The migration hashes are `305DC25282028D153396D4703623A8A66AE174172B5558C186DF900A36C731A2` (migration 25, unchanged since 0.3.0), `48CC993D50587589D62C3A4529E76230476FB2C746176EFA171713B13ABB5D2C` (migration 26, unchanged since 0.4.0) `95AF8C77C0F4728F2DA72CFB01F4426C5C2C772CBA36A3AD431C1C78B9052B98` (migration 27, unchanged since 0.5.0) and `D175998BF1E8DD1A9B7A3D654C26966736A95E0F7F4686E26389E9767C3F7B0A` (migration 28, 0.5.1, new and additive).
- There are **28** migration folders. The 24 deployed migrations are byte-identical to `d27d609`.

If Git converts line endings (`core.autocrlf=true`), the hash differs and the SQL files are still valid. Set `git config core.autocrlf false` before applying to reproduce the hash.

## 2. Re-create the local test database

This drops only the local `starfetch_test` database. Run the database block of `ADMIN_A3_WINDOWS_LOCAL_VERIFICATION.md` §2 unchanged: roles, `DROP/CREATE DATABASE`, `GRANT starfetch_authz … SET TRUE`. Then:

```powershell
Run { npx prisma migrate deploy }
```

**Expected:** 28 migrations applied, the last four `20261214090000_admin_a4a5_products_ledger`, `20261215090000_admin_a4a5_investment_policies`, `20261216090000_admin_a4a5_final_policy` and `20261217090000_admin_a4a5_schedule_binding`, then "All migrations have been successfully applied."

Until §3, the 20 A4/A5 tables have **no grants for any role** and the guarded tables refuse every write. This is the fail-closed state, and the upgrade rehearsal proves it.

## 3. Grants, custody, A3 + A4/A5 guards, provisioning role, VERIFY (as the owner)

Order: privilege matrix → A2 custody → synthetic key → A3 guards → **A4/A5 guards** → provisioning grants → VERIFY.

```powershell
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql | Out-Null }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql | Out-Null }
# Synthetic TEST key only (= test/utils/admin-test-kit.ts). Never a production value.
$key = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-authz-evidence-key-0001')).TrimEnd('=').Replace('+','-').Replace('/','_')
Run { psql $owner -X -q -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-test-1 -v key_b64url=$key -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A3_AUTHZ_GUARDS.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 -v provisioner_role=starfetch_account_provisioner -f docs/admin/sql/ADMIN_A3_PROVISIONER_PRIVILEGES.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql }
```

**Expected:**
- `DB_PRIVILEGES_VERIFIED: 92 tables x 7 privileges x 3 roles + governance columns match the matrix exactly` (A3: 72 tables).
- `AUTHZ_PRIVILEGES_VERIFIED: custody role starfetch_authz, 30 guards enabled, runtime/CLI have no access to admin_authz, auditor has 3 read-only functions`.
- The provisioner script lists the same 15 table privileges as in A3. The provisioner gets nothing on the A4/A5 tables.

## 4. Negative checks (connected as each restricted role)

```powershell
foreach ($r in @(@($app,'app'), @($cli,'cli'), @($aud,'aud'))) {
  Run { psql $r[0] -X -v ON_ERROR_STOP=1 -v as=$($r[1]) -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_NEGATIVE.sql | Select-String 'FAIL|NEGATIVE_OK' }
  Run { psql $r[0] -X -v ON_ERROR_STOP=1 -v as=$($r[1]) -f docs/admin/sql/ADMIN_A2_AUTHZ_NEGATIVE.sql      | Select-String 'FAIL|NEGATIVE_OK' }
}
foreach ($r in @(@($app,'app'), @($cli,'cli'), @($aud,'aud'), @($prov,'prov'))) {
  Run { psql $r[0] -X -v ON_ERROR_STOP=1 -v as=$($r[1]) -f docs/admin/sql/ADMIN_A4A5_NEGATIVE.sql 2>&1 | Select-String 'FAIL|A4A5_NEGATIVE' }
}
```

**Expected:** no `FAIL` line. The A2 negatives print the same counts as the A3 guide. `ADMIN_A4A5_NEGATIVE.sql` prints:

| Role | Expected line (empty database) |
|---|---|
| app | `A4A5_NEGATIVE_OK: 50 refusals verified, 12 skipped (empty tables) for starfetch_app` |
| cli | `A4A5_NEGATIVE_OK: 8 refusals verified, 0 skipped (empty tables) for starfetch_admin_cli` |
| aud | `A4A5_NEGATIVE_OK: 8 refusals verified, 0 skipped (empty tables) for starfetch_admin_auditor` |
| prov | `A4A5_NEGATIVE_OK: 7 refusals verified, 0 skipped (empty tables) for starfetch_account_provisioner` |

The 12 app skips are UPDATE-guard probes that need a row. On the seeded integration database the same script verified **62 refusals, 0 skipped** (cli 8, aud 8, prov 7) (`evidence/logs/integration-verify-sql.out`). E2E test FL-15 (§7) populates the database and runs the same script as the app role with **0 skipped**.

## 5. Static checks

```powershell
Run { npx prisma validate }
Run { npm run typecheck }
Run { npx tsc -p tsconfig.json --noEmit }
Run { npx eslint "src/modules/admin/**/*.ts" "test/admin*.ts" "test/utils/*.ts" }
Run { npm run build }
Run { npm run security:audit }
Run { node --test scripts/admin-authz-monitor-lib.test.mjs }
Run { python docs/admin/tools/gen-a4a5-openapi.py $env:TEMP\a45.yaml --version 0.5.0-a4a5 --stage "CONTRACT 0.5.0 — IMPLEMENTED AND TESTED IN THE SANDBOX, NOT DEPLOYED" }
Run { fc.exe /b $env:TEMP\a45.yaml docs\admin\ADMIN_A4_A5_OPENAPI.yaml }
Run { fc.exe /b $env:TEMP\a45.json docs\admin\ADMIN_A4_A5_OPENAPI.json }
```

**Expected:**
- Everything exits 0.
- `security:audit` reports 2 moderate advisories, allowlisted as GHSA-36xv-jgw5-4q75 (same as A3).
- Both contract files regenerate byte-identically. The generator needs Python 3 with PyYAML. Without Python, skip the last three lines: the parity unit test (§6) checks the same contract.
- The full-repository `npm run lint` reports 13 errors in 8 files that this change does not touch (baseline).

## 6. Unit tests

```powershell
cmd /c "npx jest --ci --maxWorkers=1 --workerIdleMemoryLimit=700MB > unit-a4a5-windows.log 2>&1"; $unitRc = $LASTEXITCODE; "unit exit code $unitRc"
Select-String -Path unit-a4a5-windows.log -Pattern '^Tests:|^FAIL'
if ($unitRc -ne 0) { throw "unit tests failed ($unitRc)" }
```

**Expected:** exit code 0. On Linux the result was **963 passed, 5 skipped, 968 total** (83 suites passed, 2 skipped), run with `-w 1 --workerIdleMemoryLimit=700M`. 0.4.0 gave 934 / 5 / 939; 0.3.0 gave 903 / 5 / 908. The baseline `d27d609` gives 861 passed and 5 skipped.

## 7. E2E with restricted runtime roles

`psql` must be on PATH: FL-15 runs `ADMIN_A4A5_NEGATIVE.sql` through it.

```powershell
$env:DATABASE_URL = $owner
$env:ADMIN_TEST_APP_DATABASE_URL = "$app?schema=public"
$env:ADMIN_TEST_CLI_DATABASE_URL = "$cli?schema=public"
$env:ADMIN_TEST_AUDITOR_DATABASE_URL = "$aud?schema=public"
Remove-Item Env:SF_SCRATCH_DIR -ErrorAction SilentlyContinue
cmd /c "npx jest --config ./test/jest-e2e.json --maxWorkers=1 --workerIdleMemoryLimit=700MB > e2e-a4a5-restricted-windows.log 2>&1"; $e2eRc = $LASTEXITCODE; "e2e exit code $e2eRc"
Select-String -Path e2e-a4a5-restricted-windows.log -Pattern '^Tests:|^FAIL'
if ($e2eRc -ne 0) { throw "e2e failed ($e2eRc)" }
```

**Expected:** exit code 0.
- On Linux (2 GB sandbox, after the last code change): **436 tests in 36 suites: 427 passed, 0 failed, 9 skipped**, 308 s (`evidence/logs/e2e-restricted-full-050-final.out`). The A2 independent-recovery tests IR-10 / IR-11, which timed out in the 0.4.0 full run under memory pressure, passed in this full run. An earlier 0.5.0 full run (`e2e-restricted-full-050-run1.out`) had 3 failures caused by 0.5.0; they were fixed before the final run (see `STATUS_READ_FIRST.md` §4).
- Two `permission denied for schema admin_authz` lines are expected (A2 TB assertions).
- 8 of the 9 skips are the 3 environment-gated suites: A2 upgrade rehearsal (needs a rehearsal state file) and the two individual-KYC persistence suites. The baseline has the same skips. The 9th is `FL-SEED`, which runs only with `SF_INTEGRATION_SEED=1`.

A4/A5 suite only (about 3 minutes):

```powershell
Run { npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a4a5-products-ledger.e2e-spec.ts }
```

FL-01 … FL-24 must pass (25 tests, FL-SEED skipped): products, deposit → book + investor projection, withdrawal / duplicate / reversal, reconciliation, adjustments, maturity, feature gates, double-spend race, no forging, key rotation, tamper detection, strict OpenAPI (33/33 operations), funding release, ledger-off 503, negative SQL on a populated database, and for 0.4.0: FL-06 now also checks maturity with WHT (2310 credit, net to cash). FL-16 covers partial → repeated partial → full early redemption: server quote, 30 % penalty on attributable interest only, 10 % synthetic WHT, balanced journals, remaining principal keeping its terms, invalid / over / duplicate / stale / conflicting refused, and two simultaneous checker approvals with exactly one winner. FL-17: a quote that changes before approval → STALE `QUOTE_CHANGED`, nothing posts. FL-18: rollover with consent bound to the target terms, linked new investment and schedule, duplicates / conflicts / bad consent / disallowed options refused. FL-19: production policy mode blocks redemption, rollover and taxed maturity (POL-16, calc policy). FL-20: the real `GET /governance/capabilities` response (viewer, features, direct actions, feature-off). **0.5.0:** FL-21 three distinct people (a money-flow approval needs an independent verification bound to the request version and payload hash; maker and approver cannot verify; stale hash, duplicates, missing permission and non money-flow requests refused). FL-22 quarterly interest: schedule at booking, ACT/365 nearest kobo by cumulative difference, due-only in-order three-person settlement to investor cash (never automatic, never twice), redemption after paid interest blocked. FL-23 custom partial-principal rollover (amount bound to quote, terms and consent; remainder plus net interest to cash; out-of-bounds, missing consent, stale, changed quote, conflicting and concurrent approvals refused; posts once). FL-24 term-policy versioning (the SUPERSEDED floor policy refused for new versions; the three DEC-2 policies selectable; SEMI_ANNUAL not approvable).

## 7a. Resource-bounded options (laptops with little free memory)

The full e2e suite starts a Nest application per suite and runs serially. On a machine with less than about 4 GB free, prefer these options. None of them changes what is tested.

| Need | Command (PowerShell) |
|---|---|
| One worker, recycled when it grows (unit or e2e) | add `--maxWorkers=1 --workerIdleMemoryLimit=700MB` (already in §6 and §7) |
| More heap for the single worker | `$env:NODE_OPTIONS = '--max-old-space-size=1536'` before the jest command; `Remove-Item Env:NODE_OPTIONS` afterwards |
| One suite at a time (each is self-contained and cleans up) | `Run { npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a4a5-products-ledger.e2e-spec.ts }`; repeat per file in `test/*.e2e-spec.ts` |
| One test | append `-t "FL-22"` (a regular expression on the test title) |
| Longer per-test timeout under load | `--testTimeout=180000` (the A2 IR tests need it only when the machine is swapping) |
| Do not overlap heavy jobs | do not run `tsc`, `npm run build` or a second jest while e2e runs (the sandbox froze when it did) |

Running every suite one at a time is a valid substitute for a crashed full run only if **every** suite passes. Report it as "per-suite", not as a full run. The Linux evidence in this package is a single full run.

**Integration scripts.** `scripts/integration/a4a5-integration-setup.ps1` §5 (FL-SEED) and `a4a5-integration-verify.ps1` §1–4 were not run on Windows. Their Linux equivalent (`evidence/scripts/integration-linux.sh`) runs the same seed (same environment variables, synthetic BFF / MFA keys generated per run) and the same SQL, and ended with `INTEGRATION_SEED_OK investments=6 journals=8 interestPeriods=3 verifications=2 staff=8` and `INTEGRATION_VERIFY_OK` (VERIFY 92 tables / 30 guards; NEGATIVE app 62, cli 8, aud 8, prov 7, all 0 skipped; auditor reconcile 0 findings; interest periods 3, settled 1, verifications 2; 0 unbalanced journals). On Windows, `a4a5-integration-verify.ps1` must print the same counts after the setup script.

## 8. Feature flags stay off

Nothing in this guide sets `ADMIN_PRODUCTS_INVESTMENTS_ENABLED` or `ADMIN_FINANCIAL_LEDGER_ENABLED` in your shell. The e2e kit sets them only inside the test process, together with a synthetic reference-digest key. Do not set them in any `.env` file.

## 9. Upgrade rehearsal (Linux evidence only)

The A3 → 25 → 26 → 27 rehearsal (`evidence/scripts/upgrade-rehearsal.sh`, log `evidence/logs/upgrade-rehearsal-050.out`) is a bash script. It deploys each A4/A5 migration on its own (0.3.0, 0.4.0 and 0.5.0 shapes), was run on Linux only and ended with `REHEARSAL_OK`. It is not required on Windows. See `ADMIN_A4_A5_UPGRADE_REHEARSAL.md`.

## 10. What to send back

- `unit-a4a5-windows.log` and `e2e-a4a5-restricted-windows.log`.
- The console output of §1–§5, including every `exit code` line.
- The output of `node -v; npm -v; psql --version; $PSVersionTable.PSVersion`.

## 11. Clean up / undo on this machine

To undo the patch, run `git apply -R "$pkg\patch\A4_A5_CUMULATIVE_FROM_d27d609.patch"` from the repository root, or `git checkout .` plus removing the untracked files. Then re-create the database with the A3 guide §2–§3. There is intentionally no A4/A5 schema rollback script (see `ADMIN_A4_A5_RUNBOOKS.md` §3).
