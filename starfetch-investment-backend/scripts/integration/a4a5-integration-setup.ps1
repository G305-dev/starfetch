<#
  Starfetch Admin A4/A5 - local INTEGRATION environment setup (Windows PowerShell 5.1). SYNTHETIC DATA ONLY.

  Creates, on a DEDICATED loopback PostgreSQL 17 instance (default port 5436, never your test/dev instance):
    - the database starfetch_test (this name is required: the repository's destructive-operation guards refuse any
      other database), owned by a NOSUPERUSER owner;
    - the runtime, CLI, auditor, provisioner and custody roles with passwords GENERATED HERE;
    - every migration, the privilege matrix, the A2 custody schema, the A3 + A4/A5 guards and the VERIFY checks;
    - a backend env file and a credentials file under -OutDir (outside the repository, ACL'd to the current user);
    - the synthetic data set (FL-SEED): maker/checker staff, investors, products, investments, transactions,
      statements and reconciliation items.

  Nothing here touches Neon, staging or production. No secret is printed. No feature flag is enabled outside the
  generated env file, and that file sets NODE_ENV=development (synthetic policy mode is ignored in production).

  Usage (from the repository root, after applying the patch and `npm ci`):
    powershell -ExecutionPolicy Bypass -File starfetch-investment-backend\scripts\integration\a4a5-integration-setup.ps1 `
      -PgPort 5436 -PgBin 'C:\Program Files\PostgreSQL\17\bin'
#>
param(
  [int]$PgPort = 5436,
  [string]$PgBin = 'C:\Program Files\PostgreSQL\17\bin',
  [string]$PgAdminUser = 'postgres',
  [string]$OutDir = (Join-Path $env:LOCALAPPDATA 'starfetch-integration'),
  [switch]$SkipSeed
)
$ErrorActionPreference = 'Stop'
function Run([scriptblock]$b) { & $b; if ($LASTEXITCODE -ne 0) { throw "native command failed with exit code $LASTEXITCODE" } }
function New-Secret([int]$bytes = 32) {
  $b = New-Object byte[] $bytes
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}
function New-Password { 'sf_' + (New-Secret 18).Replace('-', 'x').Replace('_', 'y') }

$be = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)          # ...\starfetch-investment-backend
$repo = Split-Path -Parent $be
$OutDir = [IO.Path]::GetFullPath($OutDir)
if ($OutDir.StartsWith([IO.Path]::GetFullPath($repo), [StringComparison]::OrdinalIgnoreCase)) { throw "OutDir must be OUTSIDE the repository ($repo)" }
$env:Path = "$PgBin;$env:Path"
Set-Location $be

# -- 0. Pre-flight -----------------------------------------------------------------------------------------------
if (-not (node -v).StartsWith('v24.')) { throw 'Node 24 is required' }
Run { psql --version | Out-Null }
$h = '127.0.0.1'
Write-Host "PostgreSQL administrator password for $PgAdminUser@${h}:$PgPort (dedicated integration instance):"
$sec = Read-Host -AsSecureString
$env:PGPASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
$pg = @('-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', $PgAdminUser, '-h', $h, '-p', "$PgPort", '-d', 'postgres')
$ver = (psql @pg -At -c 'SHOW server_version_num')
if ([int]$ver -lt 170000) { throw "PostgreSQL 17 required (found $ver)" }

# -- 1. Locally generated credentials (never printed) ------------------------------------------------------------
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
icacls $OutDir /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F" | Out-Null
$pw = @{ owner = New-Password; app = New-Password; cli = New-Password; aud = New-Password; prov = New-Password }
$k = @{ bff = New-Secret; mfa = New-Secret; recovery = New-Secret; csrf = New-Secret; rl = New-Secret; authz = New-Secret; ref = New-Secret; redis = New-Secret 24 }

# -- 2. Roles and database (drops ONLY starfetch_test on this dedicated port) ------------------------------------
$sql = @"
DO `$`$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='starfetch_test_role') THEN CREATE ROLE starfetch_test_role LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='starfetch_app') THEN CREATE ROLE starfetch_app LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='starfetch_admin_cli') THEN CREATE ROLE starfetch_admin_cli LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='starfetch_admin_auditor') THEN CREATE ROLE starfetch_admin_auditor LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='starfetch_account_provisioner') THEN CREATE ROLE starfetch_account_provisioner LOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='starfetch_authz') THEN CREATE ROLE starfetch_authz NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT; END IF;
END `$`$;
ALTER ROLE starfetch_test_role NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOREPLICATION PASSWORD '$($pw.owner)';
ALTER ROLE starfetch_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($pw.app)';
ALTER ROLE starfetch_admin_cli NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($pw.cli)';
ALTER ROLE starfetch_admin_auditor NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($pw.aud)';
ALTER ROLE starfetch_account_provisioner NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($pw.prov)';
DROP DATABASE IF EXISTS starfetch_test WITH (FORCE);
DROP DATABASE IF EXISTS starfetch_test_shadow WITH (FORCE);
CREATE DATABASE starfetch_test OWNER starfetch_test_role;
CREATE DATABASE starfetch_test_shadow OWNER starfetch_test_role;
GRANT starfetch_authz TO starfetch_test_role WITH INHERIT FALSE, SET TRUE;
"@
$sql | psql @pg | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'role / database setup failed' }
Remove-Item Env:PGPASSWORD

$u = { param($user, $pass) "postgresql://${user}:$pass@${h}:$PgPort/starfetch_test" }
$owner = & $u 'starfetch_test_role' $pw.owner
$app = & $u 'starfetch_app' $pw.app
$cli = & $u 'starfetch_admin_cli' $pw.cli
$aud = & $u 'starfetch_admin_auditor' $pw.aud
$prov = & $u 'starfetch_account_provisioner' $pw.prov

# -- 3. Migrations, privileges, custody, guards, VERIFY (as the owner) -------------------------------------------
$env:DATABASE_URL = $owner
Run { npx prisma migrate deploy }
$roles = @('-v', 'app_role=starfetch_app', '-v', 'cli_role=starfetch_admin_cli', '-v', 'auditor_role=starfetch_admin_auditor')
$authz = @('-v', 'authz_role=starfetch_authz') + $roles
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES.sql | Out-Null }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES.sql | Out-Null }
# Generated evidence key for the integration server ...
Run { psql $owner -X -q -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-int-1 -v key_b64url=$($k.authz) -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql }
# ... and the PUBLIC synthetic test key the seed harness signs with (test/utils/admin-test-kit.ts). Synthetic DB only.
$testKey = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-authz-evidence-key-0001')).TrimEnd('=').Replace('+', '-').Replace('/', '_')
Run { psql $owner -X -q -v ON_ERROR_STOP=1 -v authz_role=starfetch_authz -v kid=authz-test-1 -v key_b64url=$testKey -f docs/admin/sql/ADMIN_A2_AUTHZ_KEY_INSTALL.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A3_AUTHZ_GUARDS.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A4A5_AUTHZ_GUARDS.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 -v provisioner_role=starfetch_account_provisioner -f docs/admin/sql/ADMIN_A3_PROVISIONER_PRIVILEGES.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @roles -f docs/admin/sql/ADMIN_A2_DB_PRIVILEGES_VERIFY.sql }
Run { psql $owner -X -q -v ON_ERROR_STOP=1 @authz -f docs/admin/sql/ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql }

# -- 4. Env files (outside the repository) -----------------------------------------------------------------------
$synthRef = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-ledger-reference-key-01')).TrimEnd('=').Replace('+', '-').Replace('/', '_')
$caddyRoot = Join-Path $env:APPDATA 'Caddy\pki\authorities\local\root.crt'
$backendEnv = @(
  '# SYNTHETIC integration environment. Loopback database only. Never reuse these values anywhere else.',
  'NODE_ENV=development', 'PORT=4000',
  "DATABASE_URL=$app`?schema=public",
  "ADMIN_API_ENABLED=approved-v1", "ADMIN_API_RELEASE_APPROVED=true",
  "ADMIN_BFF_HMAC_KEYS_JSON={`"bff-test-1`":`"$($k.bff)`"}",
  "ADMIN_MFA_ENCRYPTION_KEYS_JSON={`"current`":`"mfa-test-1`",`"keys`":{`"mfa-test-1`":`"$($k.mfa)`"}}",
  "ADMIN_RECOVERY_CODE_HMAC_SECRET=$($k.recovery)", "ADMIN_CSRF_HMAC_SECRET=$($k.csrf)", "ADMIN_RATE_LIMIT_HMAC_SECRET=$($k.rl)",
  "ADMIN_AUTHZ_EVIDENCE_KEY_ID=authz-int-1", "ADMIN_AUTHZ_EVIDENCE_KEY=$($k.authz)",
  "ADMIN_RATE_LIMIT_REDIS_REST_URL=https://redis.starfetch.localhost:8443", "ADMIN_RATE_LIMIT_REDIS_REST_TOKEN=$($k.redis)",
  "ADMIN_STAFF_EMAIL_POLICY=any-domain-invitation-only",
  "ADMIN_INVITATION_URL_BASE=https://admin.starfetch.localhost:8443/admin/invitation",
  "ADMIN_STAFF_GOVERNANCE_ENABLED=approved-v1", "ADMIN_INVESTOR_ACCOUNTS_ENABLED=approved-v1",
  "ADMIN_PRODUCTS_INVESTMENTS_ENABLED=approved-v1", "ADMIN_FINANCIAL_LEDGER_ENABLED=approved-v1",
  "ADMIN_A4A5_POLICY_MODE=synthetic-test-only",
  "ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID=ref-int-1", "ADMIN_LEDGER_REFERENCE_DIGEST_KEY=$($k.ref)",
  "ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS=ref-test-1:$synthRef",
  "NODE_EXTRA_CA_CERTS=$caddyRoot"
)
Set-Content -Path (Join-Path $OutDir 'backend.env') -Value $backendEnv -Encoding ASCII
Set-Content -Path (Join-Path $OutDir 'bff.env') -Value @('# The admin BFF must sign with the SAME key id + value.', "ADMIN_BFF_HMAC_KEY_ID=bff-test-1", "ADMIN_BFF_HMAC_KEY=$($k.bff)", 'ADMIN_BACKEND_URL=http://127.0.0.1:4000') -Encoding ASCII
Set-Content -Path (Join-Path $OutDir 'redis.env') -Value @("SRH_MODE=env", "SRH_TOKEN=$($k.redis)", "SRH_CONNECTION_STRING=redis://sf-redis:6379") -Encoding ASCII
Set-Content -Path (Join-Path $OutDir 'db.env') -Value @("OWNER=$owner", "APP=$app", "CLI=$cli", "AUDITOR=$aud", "PROVISIONER=$prov") -Encoding ASCII
Copy-Item (Join-Path $PSScriptRoot 'Caddyfile.template') (Join-Path $OutDir 'Caddyfile') -Force

# -- 5. Synthetic data set (FL-SEED, restricted runtime role, maker-checker through the real API) ---------------
if (-not $SkipSeed) {
  $env:ADMIN_TEST_APP_DATABASE_URL = "$app`?schema=public"
  $env:ADMIN_TEST_CLI_DATABASE_URL = "$cli`?schema=public"
  $env:ADMIN_TEST_AUDITOR_DATABASE_URL = "$aud`?schema=public"
  $env:SF_INTEGRATION_SEED = '1'
  $env:SF_INTEGRATION_OUT = $OutDir
  $env:SF_INTEGRATION_BFF_KEY_B64URL = $k.bff
  $env:SF_INTEGRATION_MFA_KEY_B64URL = $k.mfa
  cmd /c "npx jest --config ./test/jest-e2e.json --maxWorkers=1 test/admin-a4a5-products-ledger.e2e-spec.ts -t FL-SEED > `"$OutDir\seed.log`" 2>&1"
  $rc = $LASTEXITCODE
  foreach ($n in 'SF_INTEGRATION_SEED', 'SF_INTEGRATION_BFF_KEY_B64URL', 'SF_INTEGRATION_MFA_KEY_B64URL') { Remove-Item "Env:$n" }
  Select-String -Path "$OutDir\seed.log" -Pattern 'INTEGRATION_SEED_OK|^Tests:'
  if ($rc -ne 0) { throw "seed failed ($rc) - see $OutDir\seed.log" }
}
Remove-Item Env:DATABASE_URL
"INTEGRATION_SETUP_OK  files in $OutDir : backend.env bff.env redis.env db.env Caddyfile integration-staff.json"
