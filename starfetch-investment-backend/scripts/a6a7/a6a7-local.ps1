<#
  Starfetch Admin A6/A7 - deterministic LOCAL verification (PowerShell 7.2+, Windows; also runs under pwsh on Linux).
  SYNTHETIC DATA ONLY. No Docker, no Caddy, no network service except a loopback PostgreSQL 17 cluster that this script
  creates with initdb in its OWN data directory under -WorkDir, on a port you choose. It never starts, stops or changes
  any other PostgreSQL server, never contacts Neon / staging / production / SMTP, enables no flag outside the test
  processes, starts no scheduler and sends no mail.

  Stages (run in this order, or -Stage all):
    prepare      PowerShell / Node 24 / PostgreSQL 17 binaries; repository pinned: HEAD = df5dd82, the working tree
                 differs from it by EXACTLY the A6/A7 change set in A6A7_PINS.json, every changed file matches its
                 pinned SHA-256 (CRLF-normalised); npm ci (unless -SkipNpmCi)
    setup        initdb (scram-sha-256, generated superuser password) → postgresql.conf (port, 127.0.0.1 only) →
                 pg_ctl start via Start-Process -PassThru (bounded wait, server log, pg_isready) → roles with production
                 NAMES and generated passwords → starfetch_test + shadow → prisma migrate deploy (29) → A2 privilege
                 matrix, A2 custody, synthetic evidence key, A3 / A4-A5 / A7 guards, A7 worker, A3 provisioner →
                 both VERIFY scripts + worker check
    verify       static (prisma validate / generate, typecheck, full tsc, eslint on every changed file, lint baseline,
                 build, production audit gate, monitor self-tests), full unit suite, FULL restricted e2e (runtime / CLI /
                 auditor / provisioner / worker roles), contract checks (OpenAPI regeneration byte-identical,
                 fixture semantics; Python tools)
    integration  fresh database → FL-SEED (A4/A5 data) + NT-SEED (A7 data) → A4/A5 negative SQL x4 roles, A7 negative
                 SQL x5 roles (non-empty tables), evidence reconcile() = 0, audit chain intact, authz monitor, A3 CLI
                 verify with the provisioning role
    artifact     sanitized copy of every log (generated passwords / keys and URL passwords replaced) → zip + .sha256
    stop         pg_ctl stop of the test cluster only (logs and data directory are kept)

  Baseline profile (-Pins): the default A6A7_PINS.json is the original A6/A7 delivery profile (HEAD must be df5dd82 with the
  A6/A7 patch applied, unchanged behaviour). A pins file that carries `expectedTree` (e.g. scripts/ops/A4A5_OPS_PINS.json for
  main + PR #93 + the A4/A5 operational closeout) is checked by CONTENT instead of by HEAD: the working tree (tracked +
  untracked, gitignored excluded, line endings normalised by git) must hash to exactly that tree, whether the change set is
  applied as an uncommitted patch on the reviewed base, committed on a branch or already merged. Every pinned file SHA-256 is
  still checked, and `expectedMigrations` / `migrationSha256` replace the fixed 29 / m29 checks.
    pwsh -File starfetch-investment-backend\scripts\a6a7\a6a7-local.ps1 -Stage all -Pins starfetch-investment-backend\scripts\ops\A4A5_OPS_PINS.json

  Example (Windows, PowerShell 7):
    pwsh -File starfetch-investment-backend\scripts\a6a7\a6a7-local.ps1 -Stage all -Port 55417 `
         -PgBin 'C:\Program Files\PostgreSQL\17\bin' -WorkDir "$env:LOCALAPPDATA\starfetch-a6a7-local"
  Exit code 0 only when every step of the requested stage(s) passed; the summary is in <WorkDir>\logs\summary.txt.
#>
param(
  [ValidateSet('prepare', 'setup', 'verify', 'integration', 'artifact', 'stop', 'all')][string]$Stage = 'all',
  [int]$Port = 55417,
  [string]$PgBin = '',
  [string]$WorkDir = '',
  [switch]$SkipNpmCi,
  [switch]$Reset,
  [switch]$RequireContractTools,
  [switch]$KeepRunning,
  [string]$Pins = ''
)
. (Join-Path $PSScriptRoot 'A6A7.Common.ps1')
$script:PinsPath = if ($Pins) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Pins) } else { Join-Path $PSScriptRoot 'A6A7_PINS.json' }
if (-not (Test-Path -LiteralPath $script:PinsPath)) { throw "pins file not found: $($script:PinsPath)" }
$script:PinsDoc = Get-Content -LiteralPath $script:PinsPath -Raw | ConvertFrom-Json
$script:TreeMode = [bool]($script:PinsDoc.PSObject.Properties.Name -contains 'expectedTree')
if ($script:TreeMode) { $script:BaseCommit = $script:PinsDoc.baseCommit }
$script:ExpectedMigrations = if ($script:PinsDoc.PSObject.Properties.Name -contains 'expectedMigrations') { [string]$script:PinsDoc.expectedMigrations } else { '29' }
Assert-Ps7
if (-not $PgBin) { $PgBin = Get-DefaultPgBin }
if (-not $WorkDir) { $WorkDir = Get-DefaultWorkDir }
$WorkDir = [IO.Path]::GetFullPath($WorkDir)
$Be = Get-BackendRoot; $Repo = Get-RepoRoot
if ($WorkDir.StartsWith([IO.Path]::GetFullPath($Repo), [StringComparison]::OrdinalIgnoreCase)) { throw "WorkDir must be OUTSIDE the repository ($Repo)" }
New-Item -ItemType Directory -Force -Path $WorkDir, (Join-Path $WorkDir 'logs') | Out-Null
Protect-Path $WorkDir
$LogDir = Join-Path $WorkDir 'logs'
$script:Summary = Join-Path $LogDir 'summary.txt'

# ---------------------------------------------------------------------------------------------------------------------
# Content identity for a pins file with `expectedTree`: a throw-away index (never the user's index) receives HEAD + every
# working-tree change (git add -A honours .gitignore; core.autocrlf=input normalises CRLF checkouts to LF like a commit), the pins file itself is taken
# out (it cannot contain its own hash) and `git write-tree` must equal expectedTree. Nothing is committed or staged.
function Get-WorkingTreeHash([string]$PinsRel) {
  $idx = Join-Path $LogDir 'prepare-tree.index'; Remove-Item -LiteralPath $idx -ErrorAction SilentlyContinue
  $tl = Join-Path $LogDir 'prepare-tree.out'; Remove-Item -LiteralPath $tl -ErrorAction SilentlyContinue
  $envIdx = @{ GIT_INDEX_FILE = $idx }
  try {
    $null = Invoke-Native -File 'git' -ArgumentList @('-C', $Repo, 'read-tree', 'HEAD') -Log $tl -Environment $envIdx
    $null = Invoke-Native -File 'git' -ArgumentList @('-C', $Repo, '-c', 'core.autocrlf=input', '-c', 'core.safecrlf=false', 'add', '-A', '--', '.') -Log $tl -Environment $envIdx
    $null = Invoke-Native -File 'git' -ArgumentList @('-C', $Repo, 'update-index', '--force-remove', '--', $PinsRel) -Log $tl -Environment $envIdx
    $wl = Join-Path $LogDir 'prepare-write-tree.out'; Remove-Item -LiteralPath $wl -ErrorAction SilentlyContinue
    $null = Invoke-Native -File 'git' -ArgumentList @('-C', $Repo, 'write-tree') -Log $wl -Environment $envIdx
    return (Get-Content -LiteralPath $wl -Raw).Trim()
  } finally { Remove-Item -LiteralPath $idx, "$idx.lock" -ErrorAction SilentlyContinue }
}
function Invoke-PrepareTree($pins) {
  $pinsRel = [IO.Path]::GetRelativePath($Repo, $script:PinsPath).Replace('\', '/')
  $bad = @()
  foreach ($p in $pins.files.PSObject.Properties) {
    $f = Join-Path $Repo $p.Name
    if (-not (Test-Path -LiteralPath $f) -or (Get-NormalizedSha256 $f) -ne $p.Value) { $bad += $p.Name }
  }
  if ($bad.Count) { Fail ("pinned SHA-256 mismatch: " + ($bad -join ', ')) }
  foreach ($m in @($pins.migrationSha256.PSObject.Properties)) {
    $f = Join-Path $Be "prisma/migrations/$($m.Name)/migration.sql"
    if (-not (Test-Path -LiteralPath $f) -or (Get-NormalizedSha256 $f) -ne $m.Value) { Fail "migration $($m.Name) SHA-256 mismatch" }
  }
  $tree = Get-WorkingTreeHash $pinsRel
  if ($tree -ne $pins.expectedTree) {
    Fail ("working tree is $tree, expected $($pins.expectedTree): a file outside the pinned change set differs (git status; the change set " +
          "must be applied to $($pins.baseCommit.Substring(0, 12)) or a descendant with the same content)")
  }
  Write-Step "   tree = $($tree.Substring(0, 12)) (content identity, base $($pins.baseCommit.Substring(0, 12))); $(@($pins.files.PSObject.Properties).Count) SHA-256 pins OK; $(@($pins.migrationSha256.PSObject.Properties).Count) migration pins OK"
}

function Invoke-Prepare {
  Write-Step "== prepare  (PowerShell $($PSVersionTable.PSVersion), $([Runtime.InteropServices.RuntimeInformation]::OSDescription))"
  $log = Join-Path $LogDir 'prepare.log'
  $nodeV = (& node -v); if ($LASTEXITCODE -ne 0 -or -not "$nodeV".StartsWith('v24.')) { Fail "Node 24 is required (found $nodeV)" }
  foreach ($b in 'initdb', 'pg_ctl', 'psql', 'pg_isready', 'postgres') { $null = Get-PgExe ([pscustomobject]@{ PgBin = $PgBin }) $b }
  $null = Invoke-Native -File (Join-Path $PgBin ('postgres' + $script:Exe)) -ArgumentList @('--version') -Log $log
  $pgv = (Get-Content -LiteralPath $log | Select-String -Pattern 'PostgreSQL\) (\d+)' | Select-Object -Last 1).Matches[0].Groups[1].Value
  if ($pgv -ne '17') { Fail "PostgreSQL 17 binaries required in $PgBin (found $pgv)" }
  Write-Step "   node $nodeV, PostgreSQL $pgv binaries in $PgBin"

  $pins = $script:PinsDoc
  if ($script:TreeMode) { Invoke-PrepareTree $pins } else {
    if ($pins.baseCommit -ne $script:BaseCommit) { Fail 'A6A7_PINS.json names another base commit' }
    $gl = Join-Path $LogDir 'prepare-git.out'; Remove-Item -LiteralPath $gl -ErrorAction SilentlyContinue
    $null = Invoke-Native -File 'git' -ArgumentList @('-C', $Repo, 'rev-parse', 'HEAD') -Log $gl
    $head = (Get-Content -LiteralPath $gl -Raw).Trim()
    if ($head -ne $script:BaseCommit) { Fail "HEAD is $head; apply the A6/A7 patch to a checkout of $($script:BaseCommit) (do not commit it)" }
    $dl = Join-Path $LogDir 'prepare-git-diff.out'; $ul = Join-Path $LogDir 'prepare-git-untracked.out'
    Remove-Item -LiteralPath $dl, $ul -ErrorAction SilentlyContinue
    $null = Invoke-Native -File 'git' -ArgumentList @('-C', $Repo, '-c', 'core.quotepath=off', 'diff', '--name-only', $script:BaseCommit) -Log $dl
    $null = Invoke-Native -File 'git' -ArgumentList @('-C', $Repo, '-c', 'core.quotepath=off', 'ls-files', '--others', '--exclude-standard') -Log $ul
    $actual = @((Get-Content -LiteralPath $dl) + (Get-Content -LiteralPath $ul) | Where-Object { $_ } | Sort-Object -Unique)
    $expected = @($pins.changedFiles | Sort-Object -Unique)
    $extra = @($actual | Where-Object { $expected -notcontains $_ }); $missing = @($expected | Where-Object { $actual -notcontains $_ })
    if ($extra.Count -or $missing.Count) {
      Fail ("working tree differs from the pinned A6/A7 change set: unexpected [{0}] missing [{1}]" -f ($extra -join ', '), ($missing -join ', '))
    }
    $bad = @()
    foreach ($p in $pins.files.PSObject.Properties) {
      $f = Join-Path $Repo $p.Name
      if (-not (Test-Path -LiteralPath $f) -or (Get-NormalizedSha256 $f) -ne $p.Value) { $bad += $p.Name }
    }
    if ($bad.Count) { Fail ("pinned SHA-256 mismatch: " + ($bad -join ', ')) }
    $m29 = Join-Path $Be "prisma/migrations/$($script:M29)/migration.sql"
    if ((Get-NormalizedSha256 $m29) -ne $pins.m29Sha256) { Fail 'migration 29 SHA-256 mismatch' }
    Write-Step "   HEAD = base $($script:BaseCommit.Substring(0, 12)); change set = $($expected.Count) pinned paths, $(@($pins.files.PSObject.Properties).Count) SHA-256 pins OK; m29 $($pins.m29Sha256.Substring(0, 12))"
  }
  if (-not $SkipNpmCi) {
    $null = Invoke-Native -File $script:Npm -ArgumentList @('ci', '--no-audit', '--no-fund') -Log (Join-Path $LogDir 'npm-ci.log') -WorkingDirectory $Be
    Write-Step '   npm ci rc=0'
  } else { Write-Step '   npm ci skipped (-SkipNpmCi)' }
}

# ---------------------------------------------------------------------------------------------------------------------
function Install-Database($State) {
  $su = Get-Url $State 'super' 'postgres'
  $exportRoleSql = ''
  if ($script:ExpectedMigrations -in @('31', '32')) {
    if (-not $State.Passwords.xwk -or $State.RoleNames.xwk -ne 'starfetch_export_worker') { Fail 'm31 setup needs a fresh state with the export worker' }
    $exportRoleSql = @"
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_export_worker') THEN CREATE ROLE starfetch_export_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($State.Passwords.xwk)'; END IF;
"@
  }
  $sql = @"
DO `$`$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_test_role') THEN
    CREATE ROLE starfetch_test_role LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS NOREPLICATION PASSWORD '$($State.Passwords.owner)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_app') THEN CREATE ROLE starfetch_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($State.Passwords.app)'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_admin_cli') THEN CREATE ROLE starfetch_admin_cli LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($State.Passwords.cli)'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_admin_auditor') THEN CREATE ROLE starfetch_admin_auditor LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($State.Passwords.aud)'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_account_provisioner') THEN CREATE ROLE starfetch_account_provisioner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($State.Passwords.prov)'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_notification_worker') THEN CREATE ROLE starfetch_notification_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '$($State.Passwords.wrk)'; END IF;
$exportRoleSql
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'starfetch_authz') THEN CREATE ROLE starfetch_authz NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT; END IF;
END `$`$;
GRANT starfetch_authz TO starfetch_test_role WITH INHERIT FALSE, SET TRUE;
GRANT SET ON PARAMETER deadlock_timeout TO starfetch_test_role;
DROP DATABASE IF EXISTS starfetch_test WITH (FORCE);
DROP DATABASE IF EXISTS starfetch_test_shadow WITH (FORCE);
CREATE DATABASE starfetch_test OWNER starfetch_test_role;
CREATE DATABASE starfetch_test_shadow OWNER starfetch_test_role;
"@
  $null = Invoke-PsqlText -State $State -Url $su -Sql $sql -Log (Join-Path $LogDir 'setup-roles-db.log')
  if ($script:ExpectedMigrations -in @('31', '32')) {
    # Model the exact PostgreSQL 16+ bootstrap-admin-only role creator grant on this disposable cluster.
    $null = Invoke-PsqlText -State $State -Url $su -Sql 'GRANT starfetch_export_worker TO starfetch_test_role WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;' -Log (Join-Path $LogDir 'setup-export-membership.log')
  }
  $owner = Get-Url $State 'owner'
  $null = Invoke-Native -File $script:Npx -ArgumentList @('prisma', 'migrate', 'deploy') -Log (Join-Path $LogDir 'setup-migrate.log') -WorkingDirectory $Be `
    -Environment @{ DATABASE_URL = "$owner`?schema=public"; SHADOW_DATABASE_URL = "$(Get-Url $State 'owner' 'starfetch_test_shadow')?schema=public" }
  $n = Get-PsqlScalar -State $State -Url $owner -Sql 'SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL'
  if ($n -ne $script:ExpectedMigrations) { Fail "expected $($script:ExpectedMigrations) applied migrations, found $n" }
  $v = @('authz_role=starfetch_authz', 'app_role=starfetch_app', 'cli_role=starfetch_admin_cli', 'auditor_role=starfetch_admin_auditor')
  $sqlDir = Join-Path $Be 'docs/admin/sql'
  $plog = Join-Path $LogDir 'setup-privileges.log'
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A2_DB_PRIVILEGES.sql') -Log $plog -Vars $v
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A2_AUTHZ_PRIVILEGES.sql') -Log $plog -Vars $v
  # The e2e kit signs evidence with this SYNTHETIC key (test/utils/admin-test-kit.ts, kid authz-test-1); not a secret.
  $key = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-authz-evidence-key-0001')).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A2_AUTHZ_KEY_INSTALL.sql') -Log $plog -Vars @('authz_role=starfetch_authz', 'kid=authz-test-1', "key_b64url=$key")
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A3_AUTHZ_GUARDS.sql') -Log $plog -Vars $v
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A4A5_AUTHZ_GUARDS.sql') -Log $plog -Vars $v
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A7_AUTHZ_GUARDS.sql') -Log $plog -Vars ($v + 'worker_role=starfetch_notification_worker')
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A7_WORKER_PRIVILEGES.sql') -Log $plog -Vars @('worker_role=starfetch_notification_worker')
  if ($script:ExpectedMigrations -in @('31', '32')) {
    $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A8A9_AUTHZ_GUARDS.sql') -Log $plog -Vars ($v + 'export_worker_role=starfetch_export_worker')
    $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A8A9_EXPORT_WORKER_PRIVILEGES.sql') -Log $plog -Vars @('worker_role=starfetch_export_worker')
    Invoke-ExportWorkerMembershipProof $State $owner $su $sqlDir
  }
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A3_PROVISIONER_PRIVILEGES.sql') -Log $plog -Vars @('provisioner_role=starfetch_account_provisioner')
  $vlog = Join-Path $LogDir 'setup-verify.log'
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A2_DB_PRIVILEGES_VERIFY.sql') -Log $vlog -Vars $v
  $null = Invoke-PsqlFile -State $State -Url $owner -File (Join-Path $sqlDir 'ADMIN_A2_AUTHZ_PRIVILEGES_VERIFY.sql') -Log $vlog -Vars $v
  $all = (Get-Content -LiteralPath $plog -Raw) + (Get-Content -LiteralPath $vlog -Raw)
  $markers = @('DB_PRIVILEGES_VERIFIED', 'AUTHZ_PRIVILEGES_VERIFIED', 'A7_WORKER_PRIVILEGES_OK')
  if ($script:ExpectedMigrations -in @('31', '32')) {
    $markers += 'A8A9_EXPORT_WORKER_PRIVILEGES_OK'
    if ($all -notmatch 'DB_PRIVILEGES_VERIFIED: 114 tables' -or $all -notmatch 'AUTHZ_PRIVILEGES_VERIFIED:.*50 guards enabled') { Fail 'm31 expected 114 tables and 50 custody guards' }
  }
  foreach ($m in $markers) {
    $hit = [regex]::Match($all, "$m[^\r\n]*")
    if (-not $hit.Success) { Fail "setup: $m not reported" }
    Write-Step ('   ' + $hit.Value.Substring(0, [Math]::Min(130, $hit.Value.Length)))
  }
}

# The following membership mutations occur ONLY in the disposable loopback test cluster created by this script.
function Invoke-ExportWorkerMembershipProof($State, [string]$Owner, [string]$Super, [string]$SqlDir) {
  $workerSql = Join-Path $SqlDir 'ADMIN_A8A9_EXPORT_WORKER_PRIVILEGES.sql'
  $cases = @(
    @{ name = 'incoming-set'; add = 'GRANT starfetch_export_worker TO starfetch_app WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;'; undo = 'REVOKE starfetch_export_worker FROM starfetch_app;'; marker = 'unexpected incoming memberships' },
    @{ name = 'outgoing-set'; add = 'GRANT pg_read_all_data TO starfetch_export_worker WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;'; undo = 'REVOKE pg_read_all_data FROM starfetch_export_worker;'; marker = 'is a member of' },
    @{ name = 'inherit-attribute'; add = 'ALTER ROLE starfetch_export_worker INHERIT;'; undo = 'ALTER ROLE starfetch_export_worker NOINHERIT;'; marker = 'has attributes INHERIT' }
  )
  foreach ($c in $cases) {
    $log = Join-Path $LogDir "setup-export-refusal-$($c.name).log"
    Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
    $null = Invoke-PsqlText -State $State -Url $Super -Sql $c.add -Log (Join-Path $LogDir 'setup-export-membership.log')
    try {
      $rc = Invoke-PsqlFile -State $State -Url $Owner -File $workerSql -Log $log -Vars @('worker_role=starfetch_export_worker') -OkCodes @(3)
      if ($rc -ne 3 -or (Get-Content -LiteralPath $log -Raw) -notmatch ([regex]::Escape($c.marker))) { Fail "export worker negative membership check: $($c.name)" }
      Write-Step "   export worker refused: $($c.name)"
    } finally {
      $null = Invoke-PsqlText -State $State -Url $Super -Sql $c.undo -Log (Join-Path $LogDir 'setup-export-membership.log')
    }
  }
  $null = Invoke-PsqlFile -State $State -Url $Owner -File $workerSql -Log (Join-Path $LogDir 'setup-privileges.log') -Vars @('worker_role=starfetch_export_worker')
  Write-Step '   export worker admin-only incoming grant accepted; three unsafe variants rejected'
}

function Invoke-Setup {
  Write-Step "== setup  (port $Port, work dir $WorkDir)"
  $data = Join-Path $WorkDir 'pgdata'
  if (Test-Path -LiteralPath $data) {
    if (-not $Reset) { Fail "$data exists: re-run with -Reset to recreate the test cluster (logs are kept)" }
    $old = Join-Path $WorkDir 'state.json'
    if (Test-Path -LiteralPath $old) { try { Stop-TestCluster (Read-State $WorkDir) } catch { Write-Step "   (stop of the previous test cluster: $($_.Exception.Message))" } }
    if (-not (Test-Path -LiteralPath (Join-Path $data 'PG_VERSION'))) { Fail "$data is not a PostgreSQL data directory; refusing to delete it" }
    Remove-Item -LiteralPath $data -Recurse -Force
  }
  $pw = [ordered]@{ super = New-Password; owner = New-Password; app = New-Password; cli = New-Password; aud = New-Password; prov = New-Password; wrk = New-Password }
  if ($script:ExpectedMigrations -in @('31', '32')) { $pw['xwk'] = New-Password }
  foreach ($k in $pw.Keys) { Register-Secret $pw[$k] }
  $state = [pscustomobject]@{
    Port = $Port; PgBin = $PgBin; WorkDir = $WorkDir; DataDir = $data; LogDir = $LogDir
    SockDir = (Join-Path $WorkDir 'sock'); Passwords = [pscustomobject]$pw
    RoleNames = [pscustomobject]@{ super = 'postgres'; owner = 'starfetch_test_role'; app = 'starfetch_app'; cli = 'starfetch_admin_cli'; aud = 'starfetch_admin_auditor'; prov = 'starfetch_account_provisioner'; wrk = 'starfetch_notification_worker' }
  }
  if ($script:ExpectedMigrations -in @('31', '32')) { $state.RoleNames | Add-Member -NotePropertyName xwk -NotePropertyValue 'starfetch_export_worker' }
  Save-State $state
  $pwfile = Join-Path $WorkDir 'superuser.pw'
  Set-Content -LiteralPath $pwfile -Value $pw.super -NoNewline -Encoding ascii
  try {
    $null = Invoke-Native -File (Get-PgExe $state 'initdb') -ArgumentList @('-D', $data, '-U', 'postgres', '-A', 'scram-sha-256', "--pwfile=$pwfile", '-E', 'UTF8', '--no-locale') -Log (Join-Path $LogDir 'initdb.log')
  } finally { Remove-Item -LiteralPath $pwfile -Force }
  New-Item -ItemType Directory -Force -Path $state.SockDir | Out-Null
  $sock = if ($IsWindows) { '' } else { $state.SockDir.Replace("'", "''") }
  Add-Content -LiteralPath (Join-Path $data 'postgresql.conf') -Encoding utf8 -Value @(
    '', '# --- Starfetch A6/A7 local verification (isolated test cluster) ---',
    "port = $Port", "listen_addresses = '127.0.0.1'", "unix_socket_directories = '$sock'",
    'max_connections = 80', "timezone = 'UTC'", 'log_min_messages = warning')
  Write-Step "   initdb OK ($data); listening on 127.0.0.1:$Port only"
  Start-TestCluster $state
  Write-Step "   pg_ctl start rc=0 (Start-Process -PassThru), pg_isready OK; server log $(Join-Path $LogDir 'postgres-server.log')"
  Install-Database $state
  Write-Step "   setup complete: $($script:ExpectedMigrations) migrations, privileges, custody, guards, worker and provisioner verified"
}

# ---------------------------------------------------------------------------------------------------------------------
function Get-TestEnvironment($State) {
  $testEnv = @{
    DATABASE_URL = "$(Get-Url $State 'owner')?schema=public"
    ADMIN_TEST_APP_DATABASE_URL = "$(Get-Url $State 'app')?schema=public"
    ADMIN_TEST_CLI_DATABASE_URL = "$(Get-Url $State 'cli')?schema=public"
    ADMIN_TEST_AUDITOR_DATABASE_URL = "$(Get-Url $State 'aud')?schema=public"
    ADMIN_TEST_PROVISIONER_DATABASE_URL = "$(Get-Url $State 'prov')?schema=public"
    ADMIN_TEST_WORKER_DATABASE_URL = "$(Get-Url $State 'wrk')?schema=public"
    # IA-14 spawns psql by name. Use the same verified PG17 binaries as setup, scoped to test children.
    PATH = "$($State.PgBin)$([IO.Path]::PathSeparator)$env:PATH"
    SF_SCRATCH_DIR = (Join-Path $State.WorkDir 'scratch')
  }
  if ($script:ExpectedMigrations -in @('31', '32')) { $testEnv.ADMIN_TEST_EXPORT_WORKER_DATABASE_URL = "$(Get-Url $State 'xwk')?schema=public" }
  return $testEnv
}
function Get-ContractPython {
  foreach ($c in @(@('python3'), @('python'), @('py', '-3'))) {
    if (-not (Get-Command $c[0] -ErrorAction SilentlyContinue)) { continue }
    $args2 = @($c | Select-Object -Skip 1) + @('-c', 'import yaml, jsonschema, referencing')
    try { $rc = Invoke-Native -File $c[0] -ArgumentList $args2 -Log (Join-Path $LogDir 'python-probe.log') -OkCodes @(0, 1, 2, 9009) } catch { continue }
    if ($rc -eq 0) { return , $c }
  }
  return $null
}
function Invoke-Verify {
  Write-Step '== verify'
  $State = Read-State $WorkDir; Start-TestCluster $State
  New-Item -ItemType Directory -Force -Path (Join-Path $WorkDir 'scratch') | Out-Null; Protect-Path (Join-Path $WorkDir 'scratch')
  $failed = 0
  $pins = $script:PinsDoc
  $changedCode = @($pins.changedFiles | Where-Object { $_ -match '^starfetch-investment-backend/(src|test|scripts)/.*\.(ts|mjs)$' } | ForEach-Object { $_.Substring('starfetch-investment-backend/'.Length) })
  # Static Prisma checks also require a valid DATABASE_URL; always target the disposable cluster.
  $staticEnv = @{ DATABASE_URL = "$(Get-Url $State 'owner')?schema=public"; SHADOW_DATABASE_URL = "$(Get-Url $State 'owner' 'starfetch_test_shadow')?schema=public" }
  $steps = @(
    @{ n = 'static-01-prisma-validate'; f = $script:Npx; a = @('prisma', 'validate') },
    @{ n = 'static-02-prisma-generate'; f = $script:Npx; a = @('prisma', 'generate') },
    @{ n = 'static-03-typecheck'; f = $script:Npm; a = @('run', 'typecheck') },
    @{ n = 'static-04-tsc-full'; f = $script:Npx; a = @('tsc', '-p', 'tsconfig.json', '--noEmit') },
    @{ n = 'static-05-eslint-changed'; f = $script:Npx; a = (@('eslint') + $changedCode) },
    @{ n = 'static-06-build'; f = $script:Npm; a = @('run', 'build') },
    @{ n = 'static-07-security-audit'; f = $script:Npm; a = @('run', 'security:audit') },
    @{ n = 'static-08-monitor-selftest'; f = 'node'; a = @('--test', 'scripts/admin-authz-monitor-lib.test.mjs') },
    @{ n = 'unit'; f = $script:Npx; a = @('jest', '-w', '1', '--workerIdleMemoryLimit=700M') }
  )
  foreach ($s in $steps) {
    $log = Join-Path $LogDir "$($s.n).log"; Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
    try { $rc = Invoke-Native -File $s.f -ArgumentList $s.a -Log $log -WorkingDirectory $Be -Environment $staticEnv -OkCodes @() } catch { $rc = -1; Add-Content -LiteralPath $log -Value $_.Exception.Message }
    $extra = if ($s.n -eq 'unit') { ' ' + (Get-JestSummary $log) } else { '' }
    Write-Step "   $($s.n) rc=$rc$extra"; if ($rc -ne 0) { $failed++ }
  }
  # lint baseline: the 13 pre-existing errors of df5dd82 in files A6/A7 does not touch
  $lj = Join-Path $LogDir 'lint-full.json'
  # Through `npm run lint` so the quoted globs in package.json reach eslint verbatim: pwsh on Linux/macOS would expand a
  # wildcard argument itself (non-recursively), and Windows would not, so passing the globs directly is not portable.
  Remove-Item -LiteralPath $lj -ErrorAction SilentlyContinue
  $rc = Invoke-Native -File $script:Npm -ArgumentList @('run', 'lint', '--', '-f', 'json', '-o', $lj) -Log (Join-Path $LogDir 'static-09-lint-baseline.log') -WorkingDirectory $Be -OkCodes @(0, 1)
  $lint = @(Get-Content -LiteralPath $lj -Raw | ConvertFrom-Json)
  if ($lint.Count -lt 300) { Fail "lint baseline: eslint reported only $($lint.Count) files (expected the full src/** + test/** scope)" }
  $errFiles = @($lint | Where-Object { $_.errorCount -gt 0 })
  $total = 0; foreach ($e in $errFiles) { $total += [int]$e.errorCount }
  $touched = @($errFiles | ForEach-Object { 'starfetch-investment-backend/' + [IO.Path]::GetRelativePath($Be, $_.filePath).Replace('\', '/') } | Where-Object { $pins.changedFiles -contains $_ })
  Write-Step "   static-09-lint-baseline npm-run-lint scope ($($lint.Count) files): $total error(s) in $($errFiles.Count) file(s) (baseline df5dd82: 13 in 8); in A6/A7-changed files: $($touched.Count)"
  if ($total -ne 13 -or $touched.Count -ne 0) { $failed++ }


  $py = Get-ContractPython
  if ($null -eq $py) {
    Write-Step '   contract tools: SKIPPED (no Python 3 with pyyaml + jsonschema + referencing). Runtime contract parity ran in the unit suite.'
    if ($RequireContractTools) { $failed++ }
  } else {
    $cdir = Join-Path $WorkDir 'contract'; New-Item -ItemType Directory -Force -Path $cdir | Out-Null
    $pre = @($py | Select-Object -Skip 1)
    $clog = Join-Path $LogDir 'contract.log'; Remove-Item -LiteralPath $clog -ErrorAction SilentlyContinue
    $rc1 = Invoke-Native -File $py[0] -ArgumentList ($pre + @('docs/admin/tools/gen-a6a7-openapi.py', (Join-Path $cdir 'ADMIN_A6_A7_OPENAPI.yaml'))) -Log $clog -WorkingDirectory $Be -OkCodes @()
    $same = ((Get-NormalizedSha256 (Join-Path $cdir 'ADMIN_A6_A7_OPENAPI.yaml')) -eq (Get-NormalizedSha256 (Join-Path $Be 'docs/admin/ADMIN_A6_A7_OPENAPI.yaml'))) -and
            ((Get-NormalizedSha256 (Join-Path $cdir 'ADMIN_A6_A7_OPENAPI.json')) -eq (Get-NormalizedSha256 (Join-Path $Be 'docs/admin/ADMIN_A6_A7_OPENAPI.json')))
    $rc2 = Invoke-Native -File $py[0] -ArgumentList ($pre + @('docs/admin/tools/check-a6a7-fixtures.py')) -Log $clog -WorkingDirectory $Be -OkCodes @()
    $fx = (Select-String -LiteralPath $clog -Pattern 'A6A7_FIXTURES_(OK|FAIL)[^\r\n]*' | Select-Object -Last 1)
    Write-Step "   contract: OpenAPI regeneration rc=$rc1 byte-identical=$same; fixtures rc=$rc2 $($fx ? $fx.Matches[0].Value : 'no result line')"
    if ($rc1 -ne 0 -or -not $same -or $rc2 -ne 0) { $failed++ }
    if ($script:ExpectedMigrations -in @('31', '32')) {
      $a8oas = Join-Path $cdir 'ADMIN_A8_A9_OPENAPI.yaml'
      $a8json = Join-Path $cdir 'ADMIN_A8_A9_OPENAPI.json'
      $a8fx = Join-Path $cdir 'ADMIN_A8_A9_FIXTURES.json'
      $a8r1 = Invoke-Native -File $py[0] -ArgumentList ($pre + @('docs/admin/tools/gen-a8a9-openapi.py', $a8oas)) -Log $clog -WorkingDirectory $Be -OkCodes @()
      $a8r2 = Invoke-Native -File $py[0] -ArgumentList ($pre + @('docs/admin/tools/gen-a8a9-fixtures.py', $a8json, $a8fx)) -Log $clog -WorkingDirectory $Be -OkCodes @()
      $a8same = $true
      foreach ($f in @($a8oas, $a8json, $a8fx)) {
        if (-not (Test-Path -LiteralPath $f) -or (Get-NormalizedSha256 $f) -ne (Get-NormalizedSha256 (Join-Path $Be ('docs/admin/' + (Split-Path -Leaf $f))))) { $a8same = $false }
      }
      Write-Step "   contract-a8a9: OpenAPI rc=$a8r1 fixtures rc=$a8r2 byte-identical=$a8same"
      if ($a8r1 -ne 0 -or $a8r2 -ne 0 -or -not $a8same) { $failed++ }
    }
    if ($script:TreeMode -and ($pins.PSObject.Properties.Name -contains 'a4a5Contract')) {
      # A4/A5 operational contract: OpenAPI, the 100 fixtures and the action matrix must regenerate byte-identically from the
      # code (constants / controllers) and the fixture semantics must hold — the same checks the Linux acceptance runs.
      $ac = $pins.a4a5Contract; $adir = Join-Path $cdir 'a4a5'; $afx = Join-Path $adir 'fixtures'
      Remove-Item -LiteralPath $adir -Recurse -Force -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force -Path $afx | Out-Null
      $alog = Join-Path $LogDir 'contract-a4a5.log'; Remove-Item -LiteralPath $alog -ErrorAction SilentlyContinue
      $oas = Join-Path $adir 'ADMIN_A4_A5_OPENAPI.yaml'; $oasJ = Join-Path $adir 'ADMIN_A4_A5_OPENAPI.json'; $mx = Join-Path $adir 'ADMIN_A4_A5_ACTION_MATRIX.md'
      $r1 = Invoke-Native -File $py[0] -ArgumentList ($pre + @('docs/admin/tools/gen-a4a5-openapi.py', $oas, '--version', $ac.version, '--stage', $ac.stage)) -Log $alog -WorkingDirectory $Be -OkCodes @()
      $r2 = Invoke-Native -File $py[0] -ArgumentList ($pre + @('docs/admin/tools/gen-a4a5-fixtures.py', $oasJ, $afx)) -Log $alog -WorkingDirectory $Be -OkCodes @()
      $r3 = Invoke-Native -File $py[0] -ArgumentList ($pre + @('docs/admin/tools/gen-a4a5-matrix.py', $oasJ, $mx)) -Log $alog -WorkingDirectory $Be -OkCodes @()
      $r4 = Invoke-Native -File $py[0] -ArgumentList ($pre + @('docs/admin/tools/check-a4a5-fixture-semantics.py', 'docs/admin/fixtures/a4a5')) -Log $alog -WorkingDirectory $Be -OkCodes @()
      $diff = @()
      foreach ($pair in @(@($oas, 'docs/admin/ADMIN_A4_A5_OPENAPI.yaml'), @($oasJ, 'docs/admin/ADMIN_A4_A5_OPENAPI.json'), @($mx, 'docs/admin/ADMIN_A4_A5_ACTION_MATRIX.md'))) {
        if (-not (Test-Path -LiteralPath $pair[0]) -or (Get-NormalizedSha256 $pair[0]) -ne (Get-NormalizedSha256 (Join-Path $Be $pair[1]))) { $diff += $pair[1] }
      }
      $repoFx = Join-Path $Be 'docs/admin/fixtures/a4a5'
      $gen = @(Get-ChildItem -LiteralPath $afx -File | ForEach-Object Name | Sort-Object); $have = @(Get-ChildItem -LiteralPath $repoFx -File | ForEach-Object Name | Sort-Object)
      if (($gen -join '|') -ne ($have -join '|')) { $diff += 'fixtures/a4a5 (file set)' }
      foreach ($fn in $gen) { if ((Test-Path -LiteralPath (Join-Path $repoFx $fn)) -and (Get-NormalizedSha256 (Join-Path $afx $fn)) -ne (Get-NormalizedSha256 (Join-Path $repoFx $fn))) { $diff += "fixtures/a4a5/$fn" } }
      $sem = (Select-String -LiteralPath $alog -Pattern '\d+ fixtures, \d+ semantic problem\(s\)' | Select-Object -Last 1)
      Write-Step "   contract-a4a5 $($ac.version): openapi rc=$r1 fixtures rc=$r2 ($($gen.Count) files) matrix rc=$r3 semantics rc=$r4 $($sem ? $sem.Matches[0].Value : ''); differing: $($diff.Count)$(if ($diff.Count) { ' [' + (($diff | Select-Object -First 5) -join ', ') + ']' })"
      if ($r1 -ne 0 -or $r2 -ne 0 -or $r3 -ne 0 -or $r4 -ne 0 -or $diff.Count) { $failed++ }
    }
  }
  if ($script:ExpectedMigrations -in @('31', '32')) {
    # Fail fast on static/contract errors, then launch the previously failing suites and new checker suite in fresh
    # Jest processes. Plan from Jest's actual discovery so the remaining pass still executes EVERY other suite.
    if ($failed) { Fail "verify: $failed static/unit/contract step(s) failed; restricted e2e not started" }
    $testEnv = Get-TestEnvironment $State
    $common = @('jest', '--config', './test/jest-e2e.json')
    $planLog = Join-Path $LogDir 'e2e-plan.json'
    Remove-Item -LiteralPath $planLog -ErrorAction SilentlyContinue
    $null = Invoke-Native -File $script:Npx -ArgumentList ($common + @('--listTests','--json','--runInBand')) -Log $planLog -WorkingDirectory $Be -Environment $testEnv
    $discovered = @(Get-Content -LiteralPath $planLog -Raw | ConvertFrom-Json)
    $focusNames = @('admin-a2-db-trust-boundary.e2e-spec.ts','admin-a3-investor-accounts.e2e-spec.ts','admin-a8a9-documents-support-exports-settings.e2e-spec.ts')
    if ($discovered.Count -lt 39 -or @($discovered | Sort-Object -Unique).Count -ne $discovered.Count) { Fail 'Jest suite discovery incomplete or duplicated' }
    foreach ($name in $focusNames) {
      $focus = @($discovered | Where-Object { [IO.Path]::GetFileName($_) -eq $name })
      if ($focus.Count -ne 1) { Fail "Missing or duplicate required focused suite: $name" }
      $log = Join-Path $LogDir ("e2e-focused-" + $name.Replace('.e2e-spec.ts','.log'))
      Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
      $rc = Invoke-Native -File $script:Npx -ArgumentList ($common + @('--runInBand','--runTestsByPath') + $focus) -Log $log -WorkingDirectory $Be -Environment $testEnv -OkCodes @()
      Write-Step "   e2e-focused $name rc=$rc $(Get-JestSummary $log)"
      # Collect failures across isolated Jest processes rather than stopping at the first regression.
      # Any failed or skipped focused suite still fails the entire verify stage; integration cannot start.
      $summary = Get-JestSummary $log
      if ($rc -ne 0 -or $summary -notmatch '1 passed, 1 total') {
        $failed++
        Write-Step "   FAILED focused restricted suite: $name; review $log"
      }
    }
    $remaining = @($discovered | Where-Object { $focusNames -notcontains [IO.Path]::GetFileName($_) })
    if ($remaining.Count -ne ($discovered.Count - $focusNames.Count)) { Fail 'E2E execution plan mismatch' }
    Write-Step "   e2e plan: $($focusNames.Count) focused suites attempted, $($remaining.Count) remaining; $($discovered.Count) total discovered"
    $e2e = Join-Path $LogDir 'e2e-restricted-remaining.log'; Remove-Item -LiteralPath $e2e -ErrorAction SilentlyContinue
    $rc = Invoke-Native -File $script:Npx -ArgumentList ($common + @('--maxWorkers=1','--workerIdleMemoryLimit=700MB','--runTestsByPath') + $remaining) -Log $e2e -WorkingDirectory $Be -Environment $testEnv -OkCodes @()
    Write-Step "   e2e-restricted-remaining rc=$rc $(Get-JestSummary $e2e)"
    if ($rc -ne 0) { $failed++ }
    $summary = Get-JestSummary $e2e
    if ($summary -notmatch ('(?:of |, )' + $remaining.Count + ' total')) { Fail 'Remaining E2E suite count differs from discovery' }
  } else {
    $e2e = Join-Path $LogDir 'e2e-restricted-full.log'; Remove-Item -LiteralPath $e2e -ErrorAction SilentlyContinue
    $rc = Invoke-Native -File $script:Npx -ArgumentList @('jest', '--config', './test/jest-e2e.json', '--maxWorkers=1', '--workerIdleMemoryLimit=700MB') -Log $e2e -WorkingDirectory $Be -Environment (Get-TestEnvironment $State) -OkCodes @()
    $pd = @(Select-String -LiteralPath $e2e -Pattern 'permission denied for').Count
    Write-Step "   e2e-restricted-full rc=$rc $(Get-JestSummary $e2e); permission-denied lines: $pd"; if ($rc -ne 0) { $failed++ }
  }
  if ($failed) { Fail "verify: $failed step(s) failed" }
  Write-Step '   verify complete: every step rc=0'
}

# ---------------------------------------------------------------------------------------------------------------------
function Invoke-Integration {
  Write-Step '== integration (synthetic data set on a fresh database)'
  $State = Read-State $WorkDir; Start-TestCluster $State
  Install-Database $State
  $owner = Get-Url $State 'owner'
  $out = Join-Path $WorkDir 'integration-out'; New-Item -ItemType Directory -Force -Path $out, (Join-Path $WorkDir 'scratch') | Out-Null; Protect-Path (Join-Path $WorkDir 'scratch')
  $env1 = Get-TestEnvironment $State
  $env1.SF_INTEGRATION_SEED = '1'; $env1.SF_INTEGRATION_OUT = $out
  $env1.SF_INTEGRATION_BFF_KEY_B64URL = New-Secret; $env1.SF_INTEGRATION_MFA_KEY_B64URL = New-Secret
  Register-Secret $env1.SF_INTEGRATION_BFF_KEY_B64URL; Register-Secret $env1.SF_INTEGRATION_MFA_KEY_B64URL
  foreach ($seed in @(@{ n = 'FL-SEED'; spec = 'admin-a4a5-products-ledger'; m = 'INTEGRATION_SEED_OK' }, @{ n = 'NT-SEED'; spec = 'admin-a7-notifications'; m = 'A7_SEED_OK' })) {
    $log = Join-Path $LogDir "integration-$($seed.n).log"; Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
    $rc = Invoke-Native -File $script:Npx -ArgumentList @('jest', '--config', './test/jest-e2e.json', '--maxWorkers=1', $seed.spec, '-t', $seed.n) -Log $log -WorkingDirectory $Be -Environment $env1 -OkCodes @()
    $hit = Select-String -LiteralPath $log -Pattern "$($seed.m)[^\r\n]*" | Select-Object -First 1
    # A -t filtered run of the A4/A5 suite always reports its FL-12 route-coverage test as failed (coverage needs the full run).
    $fails = @(Select-String -LiteralPath $log -Pattern '^\s+[✕×] (.*?)( \(\d+ ms\))?$' | ForEach-Object { $_.Matches[0].Groups[1].Value } | Where-Object { $_ -notmatch '^FL-12' })
    Write-Step "   $($seed.n) rc=$rc $($hit ? $hit.Matches[0].Value.Substring(0, [Math]::Min(150, $hit.Matches[0].Value.Length)) : 'NO MARKER')"
    if (-not $hit -or $fails.Count) { Fail "$($seed.n) failed: $($fails -join '; ')" }
  }
  $sqlDir = Join-Path $Be 'docs/admin/sql'
  foreach ($r in 'app', 'cli', 'aud', 'prov') {
    $log = Join-Path $LogDir "integration-a4a5-negative-$r.log"; Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
    $null = Invoke-PsqlFile -State $State -Url (Get-Url $State $r) -File (Join-Path $sqlDir 'ADMIN_A4A5_NEGATIVE.sql') -Log $log -Vars @("as=$r")
    $m = Select-String -LiteralPath $log -Pattern 'A4A5_NEGATIVE_OK[^\r\n]*' | Select-Object -First 1
    if (-not $m) { Fail "A4A5 negative ($r): no OK marker" }; Write-Step "   $($m.Matches[0].Value)"
  }
  foreach ($r in 'wrk', 'app', 'cli', 'aud', 'prov') {
    $log = Join-Path $LogDir "integration-a7-negative-$r.log"; Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
    $null = Invoke-PsqlFile -State $State -Url (Get-Url $State $r) -File (Join-Path $sqlDir 'ADMIN_A7_NEGATIVE.sql') -Log $log -Vars @("as=$r")
    $m = Select-String -LiteralPath $log -Pattern 'A7_NEGATIVE_OK[^\r\n]*' | Select-Object -First 1
    if (-not $m) { Fail "A7 negative ($r): no OK marker" }; Write-Step "   $($m.Matches[0].Value)"
    # A guard check on zero rows proves nothing: the NT-SEED data set builds every precondition (incl. G02 / G10 / G11), so a SKIP fails.
    if ($m.Matches[0].Value -notmatch ', 0 skipped for ') { Fail "A7 negative ($r): guard checks skipped on the integration data set ($($m.Matches[0].Value))" }
  }
  if ($script:TreeMode -and (Test-Path -LiteralPath (Join-Path $sqlDir 'ADMIN_A4A5_WHT_NEGATIVE.sql'))) {
    # WHT remittance boundary (migration 30). Privilege denials always run; the row-dependent guard checks need WHT batches,
    # which the FL-SEED data set does not create — they run with 0 skipped inside FL-29 of the verify stage's e2e suite.
    foreach ($r in 'app', 'cli', 'aud', 'prov', 'wrk') {
      $log = Join-Path $LogDir "integration-wht-negative-$r.log"; Remove-Item -LiteralPath $log -ErrorAction SilentlyContinue
      $null = Invoke-PsqlFile -State $State -Url (Get-Url $State $r) -File (Join-Path $sqlDir 'ADMIN_A4A5_WHT_NEGATIVE.sql') -Log $log -Vars @("as=$r")
      $m = Select-String -LiteralPath $log -Pattern 'A4A5_WHT_NEGATIVE_OK[^\r\n]*' | Select-Object -First 1
      if (-not $m) { Fail "A4A5 WHT negative ($r): no OK marker" }; Write-Step "   $($m.Matches[0].Value)$(if ($r -eq 'app') { ' (row-dependent guards: FL-29, 0 skipped)' })"
    }
  }
  $aud = Get-Url $State 'aud'
  $rec = Get-PsqlScalar -State $State -Url $aud -Sql 'SELECT count(*) FROM admin_authz.reconcile()'
  $chain = Get-PsqlScalar -State $State -Url $aud -Sql "SELECT coalesce(public.admin_audit_chain_first_break()::text, 'intact')"
  Write-Step "   evidence reconcile(): $rec finding(s); audit hash chain: $chain"
  if ($rec -ne '0' -or $chain -ne 'intact') { Fail 'reconcile / audit chain' }
  # The export directory belongs to THIS run's freshly installed database: a directory left by an earlier integration run
  # holds batches of a database that no longer exists, which the monitor (correctly) reports as EXPORTED_ENTRY_ALTERED.
  $mdir = Join-Path $WorkDir 'monitor'; Remove-Item -LiteralPath $mdir -Recurse -Force -ErrorAction SilentlyContinue; New-Item -ItemType Directory -Force -Path $mdir | Out-Null
  $mlog = Join-Path $LogDir 'integration-monitor.log'; Remove-Item -LiteralPath $mlog -ErrorAction SilentlyContinue
  $mrc = Invoke-Native -File 'node' -ArgumentList @('scripts/admin-authz-monitor.mjs', '--dir', $mdir, '--retain-days', '400', '--full') -Log $mlog -WorkingDirectory $Be -Environment @{ ADMIN_AUDITOR_DATABASE_URL = "$aud`?schema=public" } -OkCodes @(0, 2)
  $mj = Get-Content -LiteralPath $mlog | Where-Object { $_ -match '^\{"check":"admin-authz-monitor"' } | Select-Object -Last 1 | ConvertFrom-Json
  # NT-SEED deliberately leaves one HELD request (the ADMIN_A7_NEGATIVE.sql G10 precondition): the monitor must report exactly that
  # operational finding (rc 2) and nothing else — no export, reconcile or ledger problem and no other A7 finding.
  $a7f = @($mj.a7.findings | ForEach-Object { "$($_.finding)=$($_.value)" })
  $clean = (@($mj.exportFindings).Count + @($mj.reconcileFindings).Count + @($mj.ledgerProblems).Count) -eq 0
  Write-Step "   authz monitor rc=$mrc status=$($mj.status) exported=$($mj.exportedEntries) a7 findings=[$($a7f -join ', ')] (expected: the seeded A7_REQUESTS_HELD=1 only)"
  if (-not $clean -or ($a7f -join ',') -ne 'A7_REQUESTS_HELD=1' -or $mrc -ne 2) { Fail 'authz monitor: unexpected findings' }
  $cli = Join-Path $Be 'dist/src/admin-cli/main.js'
  if (-not (Test-Path -LiteralPath $cli)) { $cli = Join-Path $Be 'dist/admin-cli/main.js' }
  $key = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes('starfetch-synthetic-authz-evidence-key-0001')).TrimEnd('=').Replace('+', '-').Replace('/', '_')
  if (Test-Path -LiteralPath $cli) {
    $cenv = @{ DATABASE_URL = "$(Get-Url $State 'prov')?schema=public"; ADMIN_API_ENABLED = 'approved-v1'; ADMIN_API_RELEASE_APPROVED = 'true'
      ADMIN_BFF_HMAC_KEYS_JSON = "{`"bff-test-1`":`"$(New-Secret)`"}"; ADMIN_MFA_ENCRYPTION_KEYS_JSON = "{`"current`":`"mfa-test-1`",`"keys`":{`"mfa-test-1`":`"$(New-Secret)`"}}"
      ADMIN_RECOVERY_CODE_HMAC_SECRET = (New-Secret); ADMIN_CSRF_HMAC_SECRET = (New-Secret); ADMIN_RATE_LIMIT_HMAC_SECRET = (New-Secret)
      ADMIN_RATE_LIMIT_REDIS_REST_URL = 'https://admin-rl.synthetic.test'; ADMIN_RATE_LIMIT_REDIS_REST_TOKEN = 'synthetic-admin-redis-token-0000'; ADMIN_STAFF_EMAIL_POLICY = 'any-domain-invitation-only'
      ADMIN_AUTHZ_EVIDENCE_KEY_ID = 'authz-test-1'; ADMIN_AUTHZ_EVIDENCE_KEY = $key }
    $rc = Invoke-Native -File 'node' -ArgumentList @($cli, 'investment-accounts-backfill-verify') -Log (Join-Path $LogDir 'integration-cli-verify.log') -WorkingDirectory $Be -Environment $cenv -OkCodes @(0, 3)
    Write-Step "   A3 CLI backfill-verify (provisioning role) rc=$rc (0 = complete, 3 = backlog to reconcile)"
  } else { Write-Step '   A3 CLI verify skipped: dist/admin-cli/main.js not built (run -Stage verify first)' }
  Write-Step '   integration complete'
}

# ---------------------------------------------------------------------------------------------------------------------
function Invoke-Artifact {
  Write-Step '== artifact'
  if (Test-Path -LiteralPath (Join-Path $WorkDir 'state.json')) { $null = Read-State $WorkDir }
  $ts = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
  $stage = Join-Path $WorkDir "artifact-$ts"; New-Item -ItemType Directory -Force -Path $stage | Out-Null
  foreach ($f in Get-ChildItem -LiteralPath $LogDir -File) {
    $text = Get-Content -LiteralPath $f.FullName -Raw -ErrorAction SilentlyContinue
    if ($null -eq $text) { $text = '' }
    Set-Content -LiteralPath (Join-Path $stage $f.Name) -Value (Get-SanitizedText $text) -Encoding utf8NoBOM
  }
  foreach ($f in Get-ChildItem -LiteralPath $stage -File) {
    $t = Get-Content -LiteralPath $f.FullName -Raw
    foreach ($s in $script:Secrets) { if ($t -and $t.Contains($s)) { Fail "sanitizer left a secret in $($f.Name)" } }
  }
  $zip = Join-Path $WorkDir "a6a7-local-evidence-$ts.zip"
  Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip
  $h = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
  Set-Content -LiteralPath "$zip.sha256" -Value "$h  $(Split-Path -Leaf $zip)" -Encoding ascii
  Write-Step "   sanitized evidence: $zip (sha256 $h); original logs kept in $LogDir"
}

# ---------------------------------------------------------------------------------------------------------------------
$ok = $false
try {
  Write-Step "a6a7-local.ps1 -Stage $Stage  (base $($script:BaseCommit.Substring(0, 12)), pins $(Split-Path -Leaf $script:PinsPath)$(if ($script:TreeMode) { ' [tree]' }), port $Port)"
  switch ($Stage) {
    'prepare' { Invoke-Prepare }
    'setup' { Invoke-Setup }
    'verify' { Invoke-Verify }
    'integration' { Invoke-Integration }
    'artifact' { Invoke-Artifact }
    'stop' { Stop-TestCluster (Read-State $WorkDir) }
    'all' { Invoke-Prepare; Invoke-Setup; Invoke-Verify; Invoke-Integration }
  }
  $ok = $true
} catch {
  Write-Step "ERROR: $($_.Exception.Message)"
} finally {
  if ($Stage -eq 'all') {
    try { Invoke-Artifact } catch { Write-Step "artifact failed: $($_.Exception.Message)"; $ok = $false }
    if (-not $KeepRunning -and (Test-Path -LiteralPath (Join-Path $WorkDir 'state.json'))) { try { Stop-TestCluster (Read-State $WorkDir) } catch { Write-Step "stop failed: $($_.Exception.Message)" } }
  }
}
if ($ok) { Write-Step "A6A7_LOCAL_OK stage=$Stage"; exit 0 } else { Write-Step "A6A7_LOCAL_FAILED stage=$Stage"; exit 1 }
