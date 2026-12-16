<#
  Starfetch Admin A4/A5 - integration environment VERIFY (Windows PowerShell 5.1). Read-only except the negative
  SQL probes, which run inside rolled-back statements. Run after a4a5-integration-setup.ps1 and, for the HTTP checks,
  after the backend (`npm run start:dev` with backend.env loaded), Caddy and serverless-redis-http are running.

  Checks:
    1. privilege matrix + custody VERIFY (owner)
    2. negative SQL as app / cli / auditor / provisioner: no FAIL line
    3. independent reconciliation as the auditor: admin_authz.reconcile() returns no finding
    4. synthetic data present (investments, journals, statement items, staff file; 0.5.0: interest periods, a
       SETTLED period and a money-flow verification)
    5. HTTP: backend health; admin routes are refused (401/403/404) without the signed BFF call and a staff session;
       HTTPS front door (Caddy) serves the admin host with a locally trusted certificate
#>
param(
  [string]$OutDir = (Join-Path $env:LOCALAPPDATA 'starfetch-integration'),
  [string]$PgBin = 'C:\Program Files\PostgreSQL\17\bin',
  [switch]$SkipHttp
)
$ErrorActionPreference = 'Stop'
function Run([scriptblock]$b) { & $b; if ($LASTEXITCODE -ne 0) { throw "native command failed with exit code $LASTEXITCODE" } }
$env:Path = "$PgBin;$env:Path"
$be = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
Set-Location $be
$db = @{}
Get-Content (Join-Path $OutDir 'db.env') | ForEach-Object { $p = $_.Split('=', 2); $db[$p[0]] = $p[1] }
$roles = @('-v', 'app_role=starfetch_app', '-v', 'cli_role=starfetch_admin_cli', '-v', 'auditor_role=starfetch_admin_auditor')
$authz = @('-v', 'authz_role=starfetch_authz') + $roles
$fail = 0

'== 1. VERIFY'
Run { psql $db.OWNER -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql }
Run { psql $db.OWNER -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql }

'== 2. Negative SQL per restricted role'
foreach ($r in @(@($db.APP, 'app'), @($db.CLI, 'cli'), @($db.AUDITOR, 'aud'), @($db.PROVISIONER, 'prov'))) {
  $o = psql $r[0] -X -v ON_ERROR_STOP=1 -v as=$($r[1]) -f docs/admin/sql/ADMIN_A4A5_NEGATIVE.sql 2>&1
  if ($LASTEXITCODE -ne 0 -or ($o | Select-String 'FAIL ')) { $fail++; "FAIL negative SQL as $($r[1])" }
  $o | Select-String 'A4A5_NEGATIVE_'
}

'== 3. Independent reconciliation (auditor)'
# Financial tables (same filter as e2e FL-11); the full output is printed for review.
psql $db.AUDITOR -X -v ON_ERROR_STOP=1 -c 'SELECT * FROM admin_authz.reconcile()'
# (SQL with quoted identifiers goes through files: PowerShell 5.1 mangles embedded double quotes in native arguments.)
$q = Join-Path $env:TEMP 'sf-int-verify.sql'
Set-Content -Path $q -Encoding ASCII -Value @'
SELECT count(*) FROM admin_authz.reconcile() f WHERE f."tableName" ~ '(ledger|financial|reservation|statement|reconciliation|product|investment)';
'@
$findings = psql $db.AUDITOR -X -At -v ON_ERROR_STOP=1 -f $q
if ($LASTEXITCODE -ne 0 -or [int]$findings -ne 0) { $fail++; "FAIL reconcile(): $findings finding(s)" } else { 'reconcile(): 0 findings' }

'== 4. Synthetic data set'
$counts = psql $db.OWNER -X -At -F ' ' -c "SELECT (SELECT count(*) FROM investments), (SELECT count(*) FROM ledger_journals), (SELECT count(*) FROM reconciliation_items), (SELECT count(*) FROM investment_redemptions), (SELECT count(*) FROM staff_accounts), (SELECT count(*) FROM investment_interest_periods), (SELECT count(*) FROM investment_interest_periods WHERE status = 'SETTLED'), (SELECT count(*) FROM money_flow_verifications)"
"investments journals reconciliation_items redemptions staff interest_periods settled_periods verifications = $counts"
$c = "$counts".Trim().Split(' ')
if ($c.Count -lt 8 -or [int]$c[5] -lt 1 -or [int]$c[6] -lt 1 -or [int]$c[7] -lt 1) { $fail++; 'FAIL 0.5.0 data missing (expected interest periods, a SETTLED period and a money-flow verification)' }
if (-not (Test-Path (Join-Path $OutDir 'integration-staff.json'))) { $fail++; 'FAIL integration-staff.json missing' }
Set-Content -Path $q -Encoding ASCII -Value @'
SELECT count(*) FROM (SELECT "journalId" FROM ledger_entries GROUP BY 1
  HAVING sum(CASE WHEN direction = 'DEBIT' THEN "amountMinor" ELSE 0 END) <> sum(CASE WHEN direction = 'CREDIT' THEN "amountMinor" ELSE 0 END)) x;
'@
$unbalanced = psql $db.OWNER -X -At -v ON_ERROR_STOP=1 -f $q
if ([int]$unbalanced -ne 0) { $fail++; "FAIL $unbalanced unbalanced journal(s)" } else { 'all journals balanced' }

if (-not $SkipHttp) {
  '== 5. HTTP'
  try { $r = Invoke-WebRequest -UseBasicParsing http://127.0.0.1:4000/api/v1/health; "backend health $($r.StatusCode)" } catch { $fail++; "FAIL backend health: $($_.Exception.Message)" }
  foreach ($p in '/api/v1/admin/governance/capabilities', '/api/v1/admin/products', '/api/v1/admin/transactions') {
    try { Invoke-WebRequest -UseBasicParsing "http://127.0.0.1:4000$p" | Out-Null; $fail++; "FAIL $p answered without a session" }
    catch { $code = [int]$_.Exception.Response.StatusCode; if (@(401, 403, 404) -contains $code) { "$p -> $code refused without a signed BFF call + staff session (expected)" } else { $fail++; "FAIL $p -> $code (expected a refusal)" } }
  }
  try { $r = Invoke-WebRequest -UseBasicParsing https://admin.starfetch.localhost:8443/; "HTTPS admin host $($r.StatusCode) (certificate trusted)" } catch { $fail++; "FAIL HTTPS admin host: $($_.Exception.Message)" }
}

if ($fail -gt 0) { throw "INTEGRATION_VERIFY_FAILED: $fail check(s)" }
'INTEGRATION_VERIFY_OK'
