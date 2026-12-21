<#
.SYNOPSIS
  Starfetch A4/A5 operational closeout - READ-ONLY production governance verification. Writes a sanitized JSON report.

.DESCRIPTION
  Answers, from the live database and nothing else:
    * all seven staff role definitions, their versions and which version is effective now;
    * approved and pending role-definition changes (with the effective-version binding, where present);
    * the effective SUPER_ADMIN permission set, including whether finance.read is present, drift from the bootstrap
      baseline, forbidden keys, and every catalogue read permission it lacks (for individual review - nothing is proposed);
    * active staff counts and who is eligible (by pseudonym) to make / independently approve role-definition changes,
      invitations and role grants - including the Super Admin co-beneficiary rule (ROLE_CO_BENEFICIARY);
    * whether three distinct eligible people exist for independent financial initiation, verification and approval
      (A4/A5 money-flow actions), and which policy-register entries still block each action (code baseline);
    * the resulting governance onboarding requirements.

  SAFETY - this script cannot change anything:
    * the session is opened with default_transaction_read_only=on and every query runs inside
      BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY ... COMMIT (one consistent snapshot);
    * statement_timeout / lock_timeout / idle_in_transaction_session_timeout are set; it takes no locks beyond reads;
    * it never selects password hashes, MFA secrets, tokens, emails, display names, session ids, idempotency keys,
      request reasons or invitation payloads; staff and request ids are replaced by keyed pseudonyms (HMAC-SHA256 with a
      per-run random key unless STARFETCH_REPORT_PSEUDONYM_KEY is set); host and database names are hashed;
    * the report is scanned before it is written (UUIDs, e-mail addresses, the password, host and database names) and
      the script aborts without writing if anything slips through;
    * the connection URL is read from an ENVIRONMENT VARIABLE (never a command-line argument) and handed to psql through
      the child process environment only (never on psql's command line, never written to disk).

  CREDENTIAL: use an EXISTING authorized credential. Recommended: the operator admin-CLI database credential
  (starfetch_admin_cli), which can read the staff/role tables; the session is forced read-only. The auditor credential
  (starfetch_admin_auditor) can read approval requests only - the role/staff sections are then reported as
  NOT_READABLE and the conclusions as INCONCLUSIVE. Do not create or grant anything to run this script.
  MFA (1.1.0, fail closed): a staff member counts as eligible only when an active confirmed MFA factor is positively
  visible. If the credential cannot read MFA status, nobody is counted as eligible and conclusionsComplete is false
  (finding STAFF-MFA-NOT-VISIBLE). Locked accounts are reported separately (lockedPolicyEligibleActors) and are not
  operationally eligible.

.PARAMETER DatabaseUrlEnvVar
  Name of the environment variable that holds the postgresql:// URL. Default STARFETCH_READONLY_DATABASE_URL.
.PARAMETER UsePgEnvironment
  Do not read a URL; rely on the caller's existing libpq environment (PGSERVICE / PGHOST ... / pgpass).
.PARAMETER OutFile
  Report path. Default .\starfetch-governance-readonly-<UTC>.json (a .sha256 file is written next to it).
.PARAMETER PsqlPath
  psql executable (PostgreSQL client 12+). Default: psql on PATH.
.PARAMETER StatementTimeoutMs
  Per-statement timeout. Default 15000.

.EXAMPLE
  $env:STARFETCH_READONLY_DATABASE_URL = Read-Host -Prompt 'admin-CLI database URL' -MaskInput   # PowerShell 7
  pwsh -File .\Verify-StarfetchGovernanceReadOnly.ps1
  Remove-Item Env:STARFETCH_READONLY_DATABASE_URL

.NOTES
  Exit codes: 0 report written | 2 configuration / psql missing | 3 the session is not read-only (nothing queried)
              4 a query failed | 5 the redaction self-check failed (nothing written).
  Works on Windows PowerShell 5.1 and PowerShell 7+. ASCII only.
#>
[CmdletBinding()]
param(
  [string]$DatabaseUrlEnvVar = 'STARFETCH_READONLY_DATABASE_URL',
  [switch]$UsePgEnvironment,
  [string]$OutFile = '',
  [string]$PsqlPath = 'psql',
  [ValidateRange(1000, 120000)][int]$StatementTimeoutMs = 15000
)
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ScriptVersion = 'ops-governance-readonly/1.1.0'

# BEGIN-CATALOGUE-JSON (generated from the backend code: npx ts-node scripts/ops-catalogue-json.ts; do not edit by hand)
$CatalogueJson = @'
{"schema":"starfetch-ops-catalogue/1","roleKeys":["SUPER_ADMIN","OPERATIONS","COMPLIANCE","FINANCE","INVESTMENT_MANAGER","MARKETING","AUDITOR"],"superAdminBaselineV1":["accounts.read","admin.dashboard.read","approvals.read","audit.read","bank-details.read","campaigns.read","documents.access-history.read","documents.read","investments.read","investors.read","kyc.read","maturities.read","notifications.read","notifications.settings.manage","portfolios.read","products.read","reports.read","security.monitor.read","settings.change.approve","settings.general.manage","settings.integration.read","settings.read","settings.security.manage","staff.invite","staff.mfa.reset.approve","staff.mfa.reset.request","staff.offboard.request","staff.permissions.approve","staff.read","staff.reinstate.request","staff.role.assign.request","staff.sessions.read","staff.sessions.revoke.request","staff.suspend.request","support.read","transactions.read"],"superAdminForbidden":["accounts.activate.approve","accounts.change.approve","audit.export.approve","bank-details.change.approve","campaigns.approve","compliance.aml-review","compliance.pep-review","compliance.risk-assess","documents.download.approve","finance.approve","finance.reconcile","finance.reconcile.approve","finance.wht.approve","finance.wht.prepare","investments.approve","investments.book","investments.funding.verify","investments.redemption.approve","investments.rollover.approve","investors.deactivate.approve","kyc.compliance.final","maturities.settlement.request","maturities.settlement.verify","money-flows.verify","notifications.approve","portfolios.valuation-adjust.approve","products.approve","reports.export.approve","transactions.approve","transactions.reverse.approve","transactions.settle.request","transactions.settle.verify"],"nonGrantable":["approvals.approve","approvals.reject"],"grantable":["accounts.activate.approve","accounts.activate.request","accounts.change.approve","accounts.close.request","accounts.read","accounts.suspend.request","accounts.update.request","admin.dashboard.read","approvals.read","audit.export.approve","audit.export.request","audit.read","bank-details.change.approve","bank-details.change.request","bank-details.read","bank-details.verify","campaigns.approve","campaigns.draft","campaigns.publish","campaigns.read","compliance.aml-review","compliance.pep-review","compliance.risk-assess","documents.access-history.read","documents.download.approve","documents.download.request","documents.read","documents.view","finance.adjustment.request","finance.approve","finance.read","finance.reconcile","finance.reconcile.approve","finance.statement-import","finance.wht.approve","finance.wht.prepare","investments.approve","investments.book","investments.funding.verify","investments.prepare","investments.read","investments.redemption.approve","investments.redemption.request","investments.rollover.approve","investments.rollover.request","investors.deactivate.approve","investors.deactivate.request","investors.invite","investors.read","kyc.amend-review.request","kyc.compliance.final","kyc.documents.view","kyc.read","kyc.review","maturities.read","maturities.settlement.request","maturities.settlement.verify","money-flows.verify","notifications.approve","notifications.compose","notifications.read","notifications.retry.request","notifications.schedule","notifications.settings.manage","notifications.templates.manage","portfolios.read","portfolios.valuation-adjust.approve","portfolios.valuation-adjust.request","products.approve","products.deactivate.request","products.draft","products.publish","products.rate-change.request","products.read","reports.export.approve","reports.export.request","reports.read","security.monitor.read","settings.change.approve","settings.general.manage","settings.integration.read","settings.read","settings.security.manage","staff.invite","staff.mfa.reset.approve","staff.mfa.reset.request","staff.offboard.request","staff.permissions.approve","staff.read","staff.reinstate.request","staff.role.assign.request","staff.sessions.read","staff.sessions.revoke.request","staff.suspend.request","support.assign","support.escalate","support.internal-notes.read","support.internal-notes.write","support.read","support.respond","transactions.approve","transactions.prepare","transactions.read","transactions.reverse.approve","transactions.reverse.request","transactions.settle.request","transactions.settle.verify"],"proposedPolicyBlocked":["finance.wht.approve","finance.wht.prepare","maturities.settlement.request","money-flows.verify","products.deactivate.request","transactions.settle.request"],"incompatibleRolePairs":[["SUPER_ADMIN","FINANCE"],["SUPER_ADMIN","COMPLIANCE"],["AUDITOR","SUPER_ADMIN"],["AUDITOR","OPERATIONS"],["AUDITOR","COMPLIANCE"],["AUDITOR","FINANCE"],["AUDITOR","INVESTMENT_MANAGER"],["AUDITOR","MARKETING"]],"governance":[{"action":"ROLE_DEFINITION_CHANGE","maker":"staff.role.assign.request","checker":"staff.permissions.approve"},{"action":"STAFF_INVITE","maker":"staff.invite","checker":"staff.permissions.approve"},{"action":"STAFF_ROLE_GRANT","maker":"staff.role.assign.request","checker":"staff.permissions.approve"}],"moneyFlowVerifyPermission":"money-flows.verify","threePersonActions":["INVESTMENT_REDEMPTION","INVESTMENT_ROLLOVER","MATURITY_SETTLEMENT","INTEREST_PAYMENT_SETTLEMENT","TRANSACTION_REVERSE","LEDGER_ADJUSTMENT","WHT_REMITTANCE_AUTHORIZE","WHT_REMITTANCE_CORRECTION"],"moneyActions":[{"action":"INTEREST_PAYMENT_SETTLEMENT","maker":"maturities.settlement.request","checker":"maturities.settlement.verify","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01","POL-02","POL-03","POL-08","POL-09","POL-10","POL-16","POL-17","POL-19","POL-27"]},{"action":"INVESTMENT_APPROVE","maker":"investments.prepare","checker":"investments.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":[]},{"action":"INVESTMENT_BOOK","maker":"investments.prepare","checker":"investments.book","independentOf":["INVESTMENT_FUNDING_VERIFY"],"independentActorSlots":[{"source":"INVESTMENT_FUNDING_VERIFY","permissions":["investments.prepare","investments.funding.verify"]}],"policiesNotApproved":["POL-01","POL-02"]},{"action":"INVESTMENT_FUNDING_RELEASE","maker":"investments.prepare","checker":"investments.funding.verify","independentOf":[],"independentActorSlots":[],"policiesNotApproved":[]},{"action":"INVESTMENT_FUNDING_VERIFY","maker":"investments.prepare","checker":"investments.funding.verify","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01"]},{"action":"INVESTMENT_REDEMPTION","maker":"investments.redemption.request","checker":"investments.redemption.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01","POL-02","POL-03","POL-08","POL-16","POL-17","POL-27"]},{"action":"INVESTMENT_ROLLOVER","maker":"investments.rollover.request","checker":"investments.rollover.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01","POL-02","POL-03","POL-08","POL-16","POL-17","POL-18","POL-27"]},{"action":"LEDGER_ADJUSTMENT","maker":"finance.adjustment.request","checker":"finance.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01","POL-12","POL-27"]},{"action":"MATURITY_SETTLEMENT","maker":"maturities.settlement.request","checker":"maturities.settlement.verify","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01","POL-02","POL-03","POL-08","POL-09","POL-10","POL-16","POL-17","POL-27"]},{"action":"PRODUCT_APPROVE","maker":"products.draft","checker":"products.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":[]},{"action":"PRODUCT_DEACTIVATE","maker":"products.deactivate.request","checker":"products.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-09"]},{"action":"PRODUCT_PUBLISH","maker":"products.publish","checker":"products.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":[]},{"action":"PRODUCT_TERMS_CHANGE","maker":"products.rate-change.request","checker":"products.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":[]},{"action":"RECONCILIATION_MATCH","maker":"finance.reconcile","checker":"finance.reconcile.approve","independentOf":["STATEMENT_IMPORT"],"independentActorSlots":[{"source":"STATEMENT_IMPORT","permissions":["finance.statement-import"]}],"policiesNotApproved":["POL-11"]},{"action":"RECONCILIATION_RESOLVE","maker":"finance.reconcile","checker":"finance.reconcile.approve","independentOf":["STATEMENT_IMPORT"],"independentActorSlots":[{"source":"STATEMENT_IMPORT","permissions":["finance.statement-import"]}],"policiesNotApproved":["POL-11"]},{"action":"TRANSACTION_APPROVE","maker":"transactions.prepare","checker":"transactions.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01"]},{"action":"TRANSACTION_REVERSE","maker":"transactions.reverse.request","checker":"transactions.reverse.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01","POL-02","POL-27"]},{"action":"TRANSACTION_SETTLE","maker":"transactions.settle.request","checker":"transactions.settle.verify","independentOf":["TRANSACTION_APPROVE"],"independentActorSlots":[{"source":"TRANSACTION_APPROVE","permissions":["transactions.prepare","transactions.approve"]}],"policiesNotApproved":["POL-01","POL-02","POL-06","POL-07","POL-09"]},{"action":"WHT_REMITTANCE_AUTHORIZE","maker":"finance.wht.prepare","checker":"finance.wht.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":["POL-01","POL-02","POL-09","POL-16","POL-17","POL-26","POL-27"]},{"action":"WHT_REMITTANCE_CANCEL","maker":"finance.wht.prepare","checker":"finance.wht.approve","independentOf":[],"independentActorSlots":[],"policiesNotApproved":[]},{"action":"WHT_REMITTANCE_CORRECTION","maker":"finance.wht.prepare","checker":"finance.approve","independentOf":["WHT_REMITTANCE_SETTLE"],"independentActorSlots":[{"source":"WHT_REMITTANCE_SETTLE","permissions":["finance.wht.prepare","transactions.settle.verify"]}],"policiesNotApproved":["POL-01","POL-02","POL-09","POL-26","POL-27"]},{"action":"WHT_REMITTANCE_SETTLE","maker":"finance.wht.prepare","checker":"transactions.settle.verify","independentOf":["WHT_REMITTANCE_AUTHORIZE"],"independentActorSlots":[{"source":"WHT_REMITTANCE_AUTHORIZE","permissions":["finance.wht.prepare","finance.wht.approve"]}],"policiesNotApproved":["POL-01","POL-02","POL-06","POL-09","POL-11","POL-26"]}]}
'@
# END-CATALOGUE-JSON
$Catalogue = $CatalogueJson | ConvertFrom-Json

function Fail([int]$Code, [string]$Message) {
  [Console]::Error.WriteLine("GOVERNANCE_READONLY_FAILED($Code): $Message")
  exit $Code
}

# ---------------------------------------------------------------- connection (environment only)
$childEnv = @{}
$secretsToScan = New-Object System.Collections.Generic.List[string]   # host / database names (matched as whole JSON strings)
$passwordToScan = $null                                              # matched as a substring
$hostHash = 'pg-environment'; $dbHash = 'pg-environment'
if (-not $UsePgEnvironment) {
  $url = [Environment]::GetEnvironmentVariable($DatabaseUrlEnvVar)
  if ([string]::IsNullOrWhiteSpace($url)) { Fail 2 "Environment variable $DatabaseUrlEnvVar is not set (or use -UsePgEnvironment)." }
  if ($url -notmatch '^(postgres|postgresql)://') { Fail 2 "$DatabaseUrlEnvVar must be a postgresql:// URL." }
  try { $u = [System.Uri]$url } catch { Fail 2 "$DatabaseUrlEnvVar is not a parsable URL." }
  $userInfo = $u.UserInfo
  $user = ''; $pw = ''
  if ($userInfo) {
    $i = $userInfo.IndexOf(':')
    if ($i -ge 0) { $user = [Uri]::UnescapeDataString($userInfo.Substring(0, $i)); $pw = [Uri]::UnescapeDataString($userInfo.Substring($i + 1)) }
    else { $user = [Uri]::UnescapeDataString($userInfo) }
  }
  $db = [Uri]::UnescapeDataString($u.AbsolutePath.TrimStart('/'))
  if (-not $u.Host -or -not $db -or -not $user) { Fail 2 "$DatabaseUrlEnvVar must contain user, host and database." }
  $childEnv['PGHOST'] = $u.Host
  $childEnv['PGPORT'] = $(if ($u.Port -gt 0) { [string]$u.Port } else { '5432' })
  $childEnv['PGDATABASE'] = $db
  $childEnv['PGUSER'] = $user
  if ($pw) { $childEnv['PGPASSWORD'] = $pw; if ($pw.Length -ge 6) { $passwordToScan = $pw } }
  foreach ($pair in $u.Query.TrimStart('?').Split('&')) {
    if (-not $pair) { continue }
    $kv = $pair.Split('=', 2); $k = [Uri]::UnescapeDataString($kv[0]); $v = $(if ($kv.Count -gt 1) { [Uri]::UnescapeDataString($kv[1]) } else { '' })
    switch ($k) {
      'sslmode' { $childEnv['PGSSLMODE'] = $v }
      'sslrootcert' { $childEnv['PGSSLROOTCERT'] = $v }
      'sslcert' { $childEnv['PGSSLCERT'] = $v }
      'sslkey' { $childEnv['PGSSLKEY'] = $v }
      default { }   # Prisma-only parameters such as schema / connection_limit are ignored
    }
  }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $hostHash = 'sha256:' + ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($u.Host.ToLowerInvariant()))) -replace '-', '').Substring(0, 12).ToLowerInvariant()
  $dbHash = 'sha256:' + ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($db))) -replace '-', '').Substring(0, 12).ToLowerInvariant()
  if ($u.Host.Length -ge 4) { $secretsToScan.Add($u.Host) }
  if ($db.Length -ge 4) { $secretsToScan.Add($db) }
  $url = $null
}
$childEnv['PGOPTIONS'] = "-c default_transaction_read_only=on -c statement_timeout=$StatementTimeoutMs -c lock_timeout=2000 -c idle_in_transaction_session_timeout=60000"
$childEnv['PGAPPNAME'] = 'starfetch-governance-readonly'
$childEnv['PGCONNECT_TIMEOUT'] = '15'

$psqlCmd = Get-Command $PsqlPath -ErrorAction SilentlyContinue
if (-not $psqlCmd) { Fail 2 "psql was not found ('$PsqlPath'). Install the PostgreSQL client or pass -PsqlPath." }

function Invoke-ReadOnlySql([string]$Sql) {
  # psql reads the SQL from a temp file (no secrets in it); stdout/stderr are drained asynchronously (no pipeline blocking).
  $tmp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), 'sf-gov-ro-' + [Guid]::NewGuid().ToString('N') + '.sql')
  [System.IO.File]::WriteAllText($tmp, $Sql, (New-Object System.Text.UTF8Encoding($false)))
  try {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $psqlCmd.Source
    $psi.Arguments = '-X -q -A -t -v ON_ERROR_STOP=1 -f "' + $tmp + '"'
    $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
    foreach ($k in $childEnv.Keys) { $psi.EnvironmentVariables[$k] = $childEnv[$k] }
    $p = [System.Diagnostics.Process]::Start($psi)
    $outTask = $p.StandardOutput.ReadToEndAsync(); $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(180000)) { try { $p.Kill() } catch { }; Fail 4 'psql did not finish within 180 s.' }
    $p.WaitForExit()
    $out = $outTask.Result; $err = $errTask.Result
    if ($p.ExitCode -ne 0) {
      $msg = ($err -split "`n" | Where-Object { $_ -match 'ERROR|FATAL|could not' } | Select-Object -First 3) -join ' | '
      foreach ($s in @($secretsToScan) + @($passwordToScan)) { if ($s) { $msg = $msg.Replace($s, '<redacted>') } }
      Fail 4 "psql exit $($p.ExitCode): $msg"
    }
    $sections = @{}
    foreach ($line in ($out -split "`r?`n")) {
      if ($line -match '^@@([A-Za-z0-9_]+)@@(.*)$') { $sections[$Matches[1]] = $Matches[2] }
      elseif ($line.Trim() -ne '') { Fail 4 'Unexpected psql output line (each section must be one line of JSON).' }
    }
    return $sections
  } finally { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
}

function Wrap([string[]]$Statements) {
  $b = New-Object System.Text.StringBuilder
  [void]$b.AppendLine('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;')
  foreach ($s in $Statements) { [void]$b.AppendLine($s) }
  [void]$b.AppendLine('COMMIT;')
  return $b.ToString()
}

# ---------------------------------------------------------------- 1. preflight (privileges, read-only proof)
$approvalCols = @('id', 'action', 'targetType', 'targetId', 'targetStaffId', 'targetVersion', 'payload', 'status', 'makerStaffId', 'checkerStaffId', 'checkerPermission', 'emergency', 'createdAt', 'expiresAt', 'decidedAt', 'decisionDetails')
$colList = ($approvalCols | ForEach-Object { "'" + $_ + "'" }) -join ','
function TablePriv([string]$t) { "CASE WHEN to_regclass('public.$t') IS NULL THEN NULL ELSE has_table_privilege('public.$t', 'SELECT') END" }
$pre = @"
SELECT '@@pre@@' || json_build_object(
  'currentUser', current_user,
  'transactionReadOnly', current_setting('transaction_read_only'),
  'defaultTransactionReadOnly', current_setting('default_transaction_read_only'),
  'serverVersionNum', current_setting('server_version_num')::int,
  'serverTimeUtc', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  'isSuperuser', (SELECT rolsuper FROM pg_roles WHERE rolname = current_user),
  'tables', json_build_object(
    'staff_role_definitions', $(TablePriv 'staff_role_definitions'),
    'staff_role_approvals', $(TablePriv 'staff_role_approvals'),
    'staff_role_assignments', $(TablePriv 'staff_role_assignments'),
    'staff_accounts', $(TablePriv 'staff_accounts'),
    'staff_mfa_factors', $(TablePriv 'staff_mfa_factors'),
    '_prisma_migrations', $(TablePriv '_prisma_migrations')),
  'approvalRequestsReadable', CASE WHEN to_regclass('public.admin_approval_requests') IS NULL THEN NULL ELSE
    (SELECT bool_and(has_column_privilege('public.admin_approval_requests', c, 'SELECT')) FROM unnest(ARRAY[$colList]) AS c) END
)::text;
"@
$P = Invoke-ReadOnlySql (Wrap @($pre))
if (-not $P.ContainsKey('pre')) { Fail 4 'Preflight returned no result.' }
$pre = $P['pre'] | ConvertFrom-Json
if ($pre.transactionReadOnly -ne 'on' -or $pre.defaultTransactionReadOnly -ne 'on') { Fail 3 'The session is not read-only; nothing was queried.' }
$T = $pre.tables
$canRoles = [bool]$T.staff_role_definitions
$canStaff = [bool]$T.staff_accounts -and [bool]$T.staff_role_assignments
$canMfa = [bool]$T.staff_mfa_factors
$canApprovalKind = [bool]$T.staff_role_approvals
$canRequests = [bool]$pre.approvalRequestsReadable
$canMigrations = [bool]$T._prisma_migrations

# ---------------------------------------------------------------- 2. one consistent read-only snapshot
$ts = { param($c) "to_char($c AT TIME ZONE 'UTC', 'YYYY-MM-DD`"T`"HH24:MI:SS`"Z`"')" }
$stmts = New-Object System.Collections.Generic.List[string]
if ($canRoles) {
  $kindCol = $(if ($canApprovalKind) { '(SELECT a."kind" FROM staff_role_approvals a WHERE a."id" = d."approvalId")' } else { 'NULL::text' })
  $stmts.Add(@"
SELECT '@@roles@@' || coalesce(jsonb_agg(r ORDER BY r."roleKey", r."version"), '[]'::jsonb)::text FROM (
  SELECT d."roleKey", d."version", d."status", (d."approvalId" IS NOT NULL) AS "hasApproval", $kindCol AS "approvalKind",
         $(& $ts 'd."effectiveAt"') AS "effectiveAtUtc", $(& $ts 'd."createdAt"') AS "createdAtUtc",
         (d."status" = 'APPROVED' AND d."approvalId" IS NOT NULL AND d."effectiveAt" IS NOT NULL AND d."effectiveAt" <= now()) AS "effectiveCandidate",
         coalesce((SELECT array_agg(p ORDER BY p) FROM unnest(d."permissions") AS p), ARRAY[]::text[]) AS "permissions"
  FROM staff_role_definitions d) r;
"@)
}
if ($canStaff) {
  $mfaCol = $(if ($canMfa) { 'EXISTS (SELECT 1 FROM staff_mfa_factors f WHERE f."staffAccountId" = s."id" AND f."status"::text = ''ACTIVE'' AND f."confirmedAt" IS NOT NULL AND f."revokedAt" IS NULL)' } else { 'NULL::boolean' })
  $stmts.Add(@"
SELECT '@@staff@@' || coalesce(jsonb_agg(x), '[]'::jsonb)::text FROM (
  SELECT s."id"::text AS "id", s."status"::text AS "status", (s."recoveryReviewRequiredAt" IS NOT NULL) AS "recoveryReview",
         (s."lockedUntil" IS NOT NULL AND s."lockedUntil" > now()) AS "locked", s."isBootstrapIdentity" AS "bootstrapIdentity",
         $mfaCol AS "mfaActive",
         (SELECT coalesce(jsonb_agg(jsonb_build_object('roleKey', a."roleKey", 'status', a."status") ORDER BY a."roleKey"), '[]'::jsonb)
            FROM staff_role_assignments a WHERE a."staffAccountId" = s."id" AND a."status" <> 'REVOKED') AS "roles"
  FROM staff_accounts s) x;
"@)
}
if ($canRequests) {
  $stmts.Add(@"
SELECT '@@requests@@' || coalesce(jsonb_agg(q ORDER BY q."createdAtUtc"), '[]'::jsonb)::text FROM (
  SELECT r."id"::text AS "id", r."action", r."targetType", CASE WHEN r."targetType" = 'staff_role' THEN r."targetId" END AS "roleKey",
         r."targetStaffId"::text AS "targetStaffId", r."targetVersion", r."status", r."makerStaffId"::text AS "makerStaffId",
         r."checkerStaffId"::text AS "checkerStaffId", r."checkerPermission", r."emergency", (r."expiresAt" <= now()) AS "expired",
         $(& $ts 'r."createdAt"') AS "createdAtUtc", $(& $ts 'r."expiresAt"') AS "expiresAtUtc", $(& $ts 'r."decidedAt"') AS "decidedAtUtc",
         CASE WHEN r."action" = 'ROLE_DEFINITION_CHANGE' THEN json_build_object(
                'added', r."payload"->'added', 'removed', r."payload"->'removed', 'baseVersion', r."payload"->'baseVersion',
                'expectedEffectiveVersionSupplied', r."payload" ? 'expectedEffectiveVersion',
                'expectedEffectiveVersion', r."payload"->'expectedEffectiveVersion',
                'permissionCount', CASE WHEN jsonb_typeof(r."payload"->'permissions') = 'array' THEN jsonb_array_length(r."payload"->'permissions') END)
              WHEN r."action" IN ('STAFF_INVITE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE') THEN json_build_object('roleKeys', r."payload"->'roleKeys', 'roleKey', r."payload"->'roleKey')
         END AS "summary",
         CASE WHEN r."status" <> 'PENDING' THEN r."decisionDetails"->>'staleReason' END AS "staleReason"
  FROM admin_approval_requests r
  WHERE r."status" = 'PENDING'
     OR (r."action" IN ('ROLE_DEFINITION_CHANGE', 'STAFF_INVITE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE') AND r."createdAt" > now() - interval '180 days')) q;
"@)
}
if ($canMigrations) {
  $stmts.Add(@"
SELECT '@@migrations@@' || json_build_object(
  'applied', (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL),
  'last', (SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name DESC LIMIT 1),
  'unfinished', (SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL),
  'm29Applied', EXISTS (SELECT 1 FROM _prisma_migrations WHERE migration_name = '20261218090000_admin_a7_notifications' AND finished_at IS NOT NULL AND rolled_back_at IS NULL))::text;
"@)
}
$S = @{}
if ($stmts.Count -gt 0) { $S = Invoke-ReadOnlySql (Wrap $stmts.ToArray()) }
function Section([string]$name) {
  # Returns the parsed JSON array as ONE object (comma operator) so an empty result stays an empty array, not $null.
  if (-not $S.ContainsKey($name)) { return $null }
  $v = $S[$name] | ConvertFrom-Json
  return , @($v | ForEach-Object { $_ })
}
$roleRows = Section 'roles'; $staffRows = Section 'staff'; $reqRows = Section 'requests'
$mig = $(if ($S.ContainsKey('migrations')) { $S['migrations'] | ConvertFrom-Json } else { $null })

# ---------------------------------------------------------------- 3. pseudonyms (keyed, never reversible from the report)
$keyText = [Environment]::GetEnvironmentVariable('STARFETCH_REPORT_PSEUDONYM_KEY')
$pseudoMode = 'per-run-random'
if ($keyText) { $hmacKey = [Text.Encoding]::UTF8.GetBytes($keyText); $pseudoMode = 'stable-keyed' } else {
  $hmacKey = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($hmacKey)
}
$hmac = New-Object System.Security.Cryptography.HMACSHA256 -ArgumentList (, $hmacKey)
$keyText = $null
function Pseudo([string]$prefix, $id) {
  if ($null -eq $id -or "$id" -eq '') { return $null }
  $h = $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes("$prefix|$id"))
  return $prefix + '-' + (([BitConverter]::ToString($h) -replace '-', '').Substring(0, 10).ToLowerInvariant())
}

# ---------------------------------------------------------------- 4. analysis
$grantable = @{}; foreach ($p in $Catalogue.grantable) { $grantable[$p] = $true }
$forbiddenSA = @{}; foreach ($p in $Catalogue.superAdminForbidden) { $forbiddenSA[$p] = $true }
$findings = New-Object System.Collections.Generic.List[object]
function Finding([string]$id, [string]$severity, [string]$message, $data = $null) {
  $o = [ordered]@{ id = $id; severity = $severity; message = $message }
  if ($null -ne $data) { $o['data'] = $data }
  $findings.Add($o)
}

# 4a. roles
$roles = [ordered]@{}
$effective = @{}
foreach ($rk in $Catalogue.roleKeys) {
  if ($null -eq $roleRows) { $roles[$rk] = [ordered]@{ readable = $false }; continue }
  $defs = @($roleRows | Where-Object { $_.roleKey -eq $rk } | Sort-Object version)
  $eff = @($defs | Where-Object { $_.effectiveCandidate } | Sort-Object version -Descending | Select-Object -First 1)
  $latest = @($defs | Select-Object -Last 1)
  $effPerms = @()
  if ($eff.Count -gt 0) { $effPerms = @($eff[0].permissions | Where-Object { $grantable.ContainsKey($_) } | Sort-Object); $effective[$rk] = $effPerms }
  $roles[$rk] = [ordered]@{
    readable = $true
    latestVersion = $(if ($latest.Count) { $latest[0].version } else { 0 })
    latestStatus = $(if ($latest.Count) { $latest[0].status } else { $null })
    effectiveVersion = $(if ($eff.Count) { $eff[0].version } else { $null })
    confersPermissions = ($eff.Count -gt 0)
    effectivePermissionCount = $effPerms.Count
    effectivePermissions = $effPerms
    definitions = @($defs | ForEach-Object { [ordered]@{ version = $_.version; status = $_.status; approvalKind = $_.approvalKind; hasApproval = $_.hasApproval; effectiveAtUtc = $_.effectiveAtUtc; createdAtUtc = $_.createdAtUtc; permissionCount = @($_.permissions).Count } })
  }
}

# 4b. Super Admin
$sa = [ordered]@{ readable = ($null -ne $roleRows) }
if ($null -ne $roleRows) {
  $saPerms = @(if ($effective.ContainsKey('SUPER_ADMIN')) { $effective['SUPER_ADMIN'] })
  $base = @($Catalogue.superAdminBaselineV1)
  $sa['effectiveVersion'] = $roles['SUPER_ADMIN'].effectiveVersion
  $sa['effectivePermissionCount'] = $saPerms.Count
  $sa['hasFinanceRead'] = ($saPerms -contains 'finance.read')
  $sa['addedVersusBaselineV1'] = @($saPerms | Where-Object { $base -notcontains $_ })
  $sa['missingVersusBaselineV1'] = @($base | Where-Object { $saPerms -notcontains $_ })
  $sa['equalsBootstrapBaselineV1'] = (@($sa['addedVersusBaselineV1']).Count -eq 0 -and @($sa['missingVersusBaselineV1']).Count -eq 0)
  $sa['forbiddenPresent'] = @($saPerms | Where-Object { $forbiddenSA.ContainsKey($_) })
  $sa['readPermissionsNotHeld'] = @($Catalogue.grantable | Where-Object { $_ -like '*.read' -and $saPerms -notcontains $_ -and -not $forbiddenSA.ContainsKey($_) })
  if (-not $effective.ContainsKey('SUPER_ADMIN')) { Finding 'SA-NO-EFFECTIVE-DEFINITION' 'BLOCKER' 'SUPER_ADMIN has no approved, effective definition.' }
  if (-not $sa['hasFinanceRead']) { Finding 'SA-FINANCE-READ-MISSING' 'ACTION' 'SUPER_ADMIN lacks finance.read. Add it only through a ROLE_DEFINITION_CHANGE approved by an independent non-Super-Admin checker (no bootstrap, no direct grant, no flag change).' }
  if (@($sa['forbiddenPresent']).Count -gt 0) { Finding 'SA-FORBIDDEN-PRESENT' 'BLOCKER' 'The effective SUPER_ADMIN definition contains forbidden permissions.' @($sa['forbiddenPresent']) }
  if (-not $sa['equalsBootstrapBaselineV1']) { Finding 'SA-DIFFERS-FROM-BASELINE' 'INFO' 'The effective SUPER_ADMIN set differs from the bootstrap baseline v1.' ([ordered]@{ added = $sa['addedVersusBaselineV1']; missing = $sa['missingVersusBaselineV1'] }) }
  if (@($sa['readPermissionsNotHeld']).Count -gt 0) { Finding 'SA-READ-PERMISSIONS-FOR-REVIEW' 'INFO' 'Catalogue read permissions SUPER_ADMIN does not hold. Review each one individually; none is proposed by this report.' @($sa['readPermissionsNotHeld']) }
}

# 4c. staff + eligibility
$staffOut = @(); $eligible = @()
$policyEligibleCount = 0; $lockedEligibleCount = 0; $mfaUnknownCount = 0; $mfaMissingCount = 0
$statusCounts = [ordered]@{}
if ($null -ne $staffRows) {
  foreach ($s in $staffRows) {
    $st = [string]$s.status
    if ($statusCounts.Contains($st)) { $statusCounts[$st] += 1 } else { $statusCounts[$st] = 1 }
    $activeRoles = @($s.roles | Where-Object { $_.status -eq 'ACTIVE' } | ForEach-Object { $_.roleKey } | Sort-Object -Unique)
    $perms = @{}
    if ($st -eq 'ACTIVE') { foreach ($r in $activeRoles) { if ($effective.ContainsKey($r)) { foreach ($p in $effective[$r]) { $perms[$p] = $true } } } }
    # 1.1.0 (fail closed): MFA must be POSITIVELY visible as an active confirmed factor. Unknown (not readable) or absent MFA is
    # never eligible. A locked account can be policy-eligible but is not operationally eligible until the lock expires.
    $mfa = $s.mfaActive
    $locked = [bool]$s.locked
    $policyEligible = ($st -eq 'ACTIVE') -and (-not $s.recoveryReview) -and ($mfa -eq $true)
    $operational = $policyEligible -and (-not $locked)
    $state = 'OPERATIONALLY_ELIGIBLE'
    if ($st -ne 'ACTIVE') { $state = 'NOT_ACTIVE' } elseif ($s.recoveryReview) { $state = 'RECOVERY_REVIEW' } elseif ($null -eq $mfa) { $state = 'MFA_UNKNOWN' } elseif ($mfa -ne $true) { $state = 'MFA_MISSING' } elseif ($locked) { $state = 'LOCKED' }
    $o = [ordered]@{
      staff = (Pseudo 'S' $s.id); status = $st; recoveryReview = [bool]$s.recoveryReview; locked = $locked
      bootstrapIdentity = [bool]$s.bootstrapIdentity; mfaActive = $mfa; mfaVisible = $canMfa
      roles = @($s.roles | ForEach-Object { [ordered]@{ roleKey = $_.roleKey; status = $_.status } })
      effectivePermissionCount = $perms.Count; policyEligible = $policyEligible; operationallyEligible = $operational
      eligibilityState = $state; eligibleActor = $operational
    }
    $staffOut += $o
    if ($policyEligible) { $policyEligibleCount += 1 }
    if ($policyEligible -and $locked) { $lockedEligibleCount += 1 }
    if ($state -eq 'MFA_UNKNOWN') { $mfaUnknownCount += 1 }
    if ($state -eq 'MFA_MISSING') { $mfaMissingCount += 1 }
    if ($operational) { $eligible += [pscustomobject]@{ id = $o.staff; roles = $activeRoles; perms = $perms; locked = $locked } }
  }
  foreach ($s in $staffOut) { if ($s.status -eq 'ACTIVE' -and $s.eligibilityState -eq 'MFA_MISSING') { Finding 'STAFF-ACTIVE-WITHOUT-MFA' 'INFO' 'An ACTIVE staff account has no active confirmed MFA factor (not counted as eligible).' $s.staff } }
  $lockedIds = @($staffOut | Where-Object { $_.eligibilityState -eq 'LOCKED' } | ForEach-Object { $_.staff })
  if ($lockedIds.Count -gt 0) { Finding 'STAFF-ELIGIBLE-BUT-LOCKED' 'INFO' 'Policy-eligible staff accounts that are currently locked: counted separately and NOT counted as operationally eligible until the lock expires (re-run afterwards).' $lockedIds }
  if (-not $canMfa) { Finding 'STAFF-MFA-NOT-VISIBLE' 'BLOCKER' 'This credential cannot read staff MFA status. No staff member is counted as eligible (fail closed): eligibility, governance and money-flow conclusions are NOT complete. Re-run with the admin-CLI database credential (read-only session) - do not grant anything new.' }
}
function Holders([string]$perm, [string]$notRole = '') {
  # Callers always wrap the call in @( ) (an empty result must stay an empty array).
  return @($eligible | Where-Object { $_.perms.ContainsKey($perm) -and (-not $notRole -or $_.roles -notcontains $notRole) } | ForEach-Object { $_.id })
}
function DistinctPair($makers, $checkers) {
  foreach ($m in $makers) { foreach ($c in $checkers) { if ($m -ne $c) { return [ordered]@{ maker = $m; checker = $c } } } }
  return $null
}
$gov = [ordered]@{ readable = ($null -ne $staffRows -and $null -ne $roleRows) }
if ($gov.readable) {
  $rdc = @($Catalogue.governance | Where-Object { $_.action -eq 'ROLE_DEFINITION_CHANGE' })[0]
  $inv = @($Catalogue.governance | Where-Object { $_.action -eq 'STAFF_INVITE' })[0]
  $saHolders = @($eligible | Where-Object { $_.roles -contains 'SUPER_ADMIN' } | ForEach-Object { $_.id })
  $makers = @(Holders $rdc.maker)
  $checkersAny = @(Holders $rdc.checker)
  $checkersNonSA = @(Holders $rdc.checker 'SUPER_ADMIN')
  $gov['eligibleSuperAdmins'] = $saHolders.Count
  $gov['roleDefinitionChangeMakers'] = $makers
  $gov['roleDefinitionChangeCheckers'] = $checkersAny
  $gov['superAdminExpansion'] = [ordered]@{
    rule = 'The checker must hold staff.permissions.approve, must not be the maker and must not hold SUPER_ADMIN (ROLE_CO_BENEFICIARY).'
    eligibleCheckers = $checkersNonSA
    feasibleNow = ($null -ne (DistinctPair $makers $checkersNonSA))
  }
  $perRole = [ordered]@{}
  foreach ($rk in $Catalogue.roleKeys) {
    if ($rk -eq 'SUPER_ADMIN') { continue }
    $ck = @(Holders $rdc.checker $rk)
    $perRole[$rk] = [ordered]@{ effective = $roles[$rk].confersPermissions; expansionCheckers = $ck; feasibleNow = ($null -ne (DistinctPair $makers $ck)) }
  }
  $gov['nonSuperAdminRoleChanges'] = $perRole
  $invMakers = @(Holders $inv.maker); $invCheckers = @(Holders $inv.checker)
  $gov['staffInvite'] = [ordered]@{ makers = $invMakers; checkers = $invCheckers; feasibleNow = ($null -ne (DistinctPair $invMakers $invCheckers)) }
  if ($canMfa -and $saHolders.Count -lt 2 -and $checkersNonSA.Count -eq 0) { Finding 'GOV-FEWER-THAN-TWO-SUPER-ADMINS' 'BLOCKER' 'Fewer than two eligible Super Admins and no other eligible checker: no maker-checker governance step can complete. Do not use bootstrap or direct SQL; escalate to management for a governed recovery decision.' }
  if ($canMfa -and $checkersNonSA.Count -eq 0) { Finding 'GOV-NO-INDEPENDENT-NON-SA-CHECKER' 'ACTION' 'No eligible non-Super-Admin holds staff.permissions.approve, so no Super Admin expansion (finance.read) can be approved. See onboardingRequirements.' }
  $unapproved = @($Catalogue.roleKeys | Where-Object { -not $roles[$_].confersPermissions })
  if ($unapproved.Count -gt 0) { Finding 'ROLES-WITHOUT-EFFECTIVE-DEFINITION' 'INFO' 'These roles confer nothing until an explicit, reviewed initial definition is approved (never an empty or draft default).' $unapproved }
}

# 4d. money flows (three distinct people where required)
function Solve($slots, $pairs) {
  # slots: array of @{ name; candidates }; pairs: array of @(a, b) slot names that must be different people.
  $assign = @{}
  $rec = $null
  $rec = {
    param($i)
    if ($i -ge $slots.Count) { return $true }
    $slot = $slots[$i]
    foreach ($cand in $slot.candidates) {
      $ok = $true
      foreach ($pr in $pairs) {
        $other = $null
        if ($pr[0] -eq $slot.name) { $other = $pr[1] } elseif ($pr[1] -eq $slot.name) { $other = $pr[0] }
        if ($other -and $assign.ContainsKey($other) -and $assign[$other] -eq $cand) { $ok = $false; break }
      }
      if (-not $ok) { continue }
      $assign[$slot.name] = $cand
      if (& $rec ($i + 1)) { return $true }
      $assign.Remove($slot.name)
    }
    return $false
  }
  if (& $rec 0) { return $assign.Clone() }
  return $null
}
$money = @()
if ($gov.readable) {
  foreach ($a in $Catalogue.moneyActions) {
    $three = @($Catalogue.threePersonActions) -contains $a.action
    $slots = @(@{ name = 'initiator'; candidates = @(Holders $a.maker) }, @{ name = 'approver'; candidates = @(Holders $a.checker) })
    $pairs = @(, @('initiator', 'approver'))
    if ($three) { $slots += @{ name = 'verifier'; candidates = @(Holders $Catalogue.moneyFlowVerifyPermission) }; $pairs += , @('verifier', 'initiator'); $pairs += , @('verifier', 'approver') }
    $k = 0
    foreach ($ia in @($a.independentActorSlots)) {
      $names = @()
      foreach ($perm in $ia.permissions) { $k += 1; $n = "earlier$k"; $names += $n; $slots += @{ name = $n; candidates = @(Holders $perm) }; $pairs += , @($n, 'approver') }
      if ($names.Count -eq 2) { $pairs += , @($names[0], $names[1]) }
    }
    $sol = Solve $slots $pairs
    $money += [ordered]@{
      action = $a.action; threePerson = $three; initiatorPermission = $a.maker; approverPermission = $a.checker
      verifierPermission = $(if ($three) { $Catalogue.moneyFlowVerifyPermission } else { $null })
      eligible = [ordered]@{ initiators = @(Holders $a.maker).Count; approvers = @(Holders $a.checker).Count; verifiers = $(if ($three) { @(Holders $Catalogue.moneyFlowVerifyPermission).Count } else { $null }) }
      distinctPeopleAvailable = ($null -ne $sol)
      policiesNotApproved_codeBaseline = @($a.policiesNotApproved)
    }
  }
  $missing3 = @($money | Where-Object { $_.threePerson -and -not $_.distinctPeopleAvailable } | ForEach-Object { $_.action })
  if ($canMfa -and $missing3.Count -gt 0) { Finding 'MONEY-THREE-PEOPLE-NOT-AVAILABLE' 'INFO' 'No three distinct eligible people (initiator, verifier, approver) for these actions (POL-15 / POL-27 staffing). Financial writes stay disabled; do not grant money permissions to work around this.' $missing3 }
}

# 4e. pending requests
$reqOut = @()
if ($null -ne $reqRows) {
  foreach ($r in $reqRows) {
    $o = [ordered]@{
      request = (Pseudo 'R' $r.id); action = $r.action; status = $r.status; expired = [bool]$r.expired; emergency = [bool]$r.emergency
      roleKey = $r.roleKey; targetStaff = (Pseudo 'S' $r.targetStaffId); targetVersion = $r.targetVersion
      maker = (Pseudo 'S' $r.makerStaffId); checker = (Pseudo 'S' $r.checkerStaffId); checkerPermission = $r.checkerPermission
      createdAtUtc = $r.createdAtUtc; expiresAtUtc = $r.expiresAtUtc; decidedAtUtc = $r.decidedAtUtc; staleReason = $r.staleReason; summary = $r.summary
    }
    $reqOut += $o
    if ($r.status -eq 'PENDING' -and -not $r.expired -and $r.action -eq 'ROLE_DEFINITION_CHANGE' -and $null -ne $r.summary) {
      if (@($r.summary.removed).Count -gt 0 -and -not $r.summary.expectedEffectiveVersionSupplied) {
        Finding 'PENDING-ROLE-CHANGE-REMOVES-WITHOUT-BINDING' 'ACTION' 'A pending role change removes effective permissions and was created without the effective-version binding. Re-review the removals before deciding (or cancel and recreate).' $o.request
      }
    }
  }
  $pending = @($reqOut | Where-Object { $_.status -eq 'PENDING' -and -not $_.expired })
  if ($pending.Count -gt 0) { Finding 'PENDING-REQUESTS' 'INFO' "$($pending.Count) approval request(s) are pending." (@($pending | Group-Object action | ForEach-Object { [ordered]@{ action = $_.Name; count = $_.Count } })) }
}

# 4f. onboarding requirements (derived, ordered)
$plan = New-Object System.Collections.Generic.List[string]
if ($gov.readable) {
  if (-not $sa['hasFinanceRead']) {
    if ($gov.superAdminExpansion.feasibleNow) {
      $plan.Add('Super Admin finance.read: an eligible maker requests SUPER_ADMIN = current effective set + finance.read only (If-Match = latest version, expectedEffectiveVersion = effective version); one of the listed independent non-Super-Admin checkers approves with their own MFA step-up.')
    } else {
      $chosen = 'a reviewed non-Super-Admin governance role (management decision; COMPLIANCE is the candidate the backend rehearsal uses)'
      $plan.Add("1. Management names an independent, real person (not a Super Admin, not a shared account) as governance checker and approves the minimal permission set for $chosen, e.g. approvals.read + staff.read + staff.permissions.approve. Record the decision.")
      if (@($eligible | Where-Object { $_.roles -contains 'SUPER_ADMIN' }).Count -ge 2) {
        $plan.Add('2. Super Admin A requests the role''s INITIAL definition with exactly that reviewed set (If-Match = latest version, expectedEffectiveVersion = null); Super Admin B approves (step-up).')
        $plan.Add('3. Super Admin A invites the named person with that role (STAFF_INVITE, identity evidence); Super Admin B approves; the operator delivers credentials through the CLI over two channels; the person sets a password and enrols MFA.')
      } else {
        $plan.Add('2./3. BLOCKED: two eligible Super Admins (or another eligible checker) are needed to approve the initial definition and the invitation. Escalate; do not bootstrap or use direct SQL.')
      }
      $plan.Add('4. Super Admin A requests SUPER_ADMIN = current effective set + finance.read (expectedEffectiveVersion = current effective version); the new governance checker approves with their own step-up. ROLE_CO_BENEFICIARY keeps every Super Admin from approving it.')
      $plan.Add('5. Re-run this script and attach the report as evidence; review every other missing read permission individually (SA-READ-PERMISSIONS-FOR-REVIEW).')
    }
  } else { $plan.Add('SUPER_ADMIN already holds finance.read; no governance change is needed for the finance denial.') }
}

# ---------------------------------------------------------------- 5. report
$readable = [ordered]@{ roles = $canRoles; staff = $canStaff; mfa = $canMfa; approvalRequests = $canRequests; migrations = $canMigrations }
$mode = $(if ($canRoles -and $canStaff -and $canRequests) { 'FULL' } elseif ($canRequests) { 'APPROVALS_ONLY' } else { 'LIMITED' })
if ($mode -ne 'FULL') {
  Finding 'REPORT-INCONCLUSIVE' 'BLOCKER' ('This credential cannot read: ' + (@($readable.Keys | Where-Object { -not $readable[$_] -and $_ -notin @('migrations', 'mfa') }) -join ', ') + '. Role, Super Admin, eligibility and money-flow conclusions are NOT established. Re-run with the admin-CLI database credential (read-only session) - do not grant anything new.')
  $plan.Add('INCONCLUSIVE: re-run with a credential that can read staff_role_definitions, staff_accounts and staff_role_assignments.')
}
$incompleteReasons = New-Object System.Collections.Generic.List[string]
if ($mode -ne 'FULL') { $incompleteReasons.Add('MODE_' + $mode) }
if (-not $canMfa) { $incompleteReasons.Add('MFA_NOT_VISIBLE') }
$report = [ordered]@{
  schema = 'starfetch-governance-readonly-report/1'
  scriptVersion = $ScriptVersion
  generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
  database = [ordered]@{ serverTimeUtc = $pre.serverTimeUtc; serverVersionNum = $pre.serverVersionNum; role = $pre.currentUser; roleIsSuperuser = $pre.isSuperuser; host = $hostHash; database = $dbHash; sessionReadOnly = $true; snapshot = 'REPEATABLE READ READ ONLY (single transaction)' }
  mode = $mode
  conclusionsComplete = (($mode -eq 'FULL') -and $canMfa)
  incompleteReasons = $incompleteReasons.ToArray()
  readable = $readable
  pseudonyms = [ordered]@{ mode = $pseudoMode; note = 'S-* = staff, R-* = approval request; HMAC-SHA256 keyed pseudonyms. No ids, emails, names or reasons are included.' }
  migrations = $mig
  roles = $roles
  superAdmin = $sa
  staffCounts = [ordered]@{
    byStatus = $statusCounts
    mfaVisible = $canMfa
    policyEligibleActors = $policyEligibleCount
    lockedPolicyEligibleActors = $lockedEligibleCount
    operationallyEligibleActors = @($eligible).Count
    eligibleActors = @($eligible).Count
    mfaUnknown = $mfaUnknownCount
    mfaMissing = $mfaMissingCount
    eligibleRule = 'policy-eligible = ACTIVE, no recovery review, active confirmed MFA factor POSITIVELY visible (unknown MFA = not eligible); operationally eligible = policy-eligible and not locked now. eligibleActors = operationallyEligibleActors.'
  }
  governance = $gov
  moneyFlows = $money
  approvalRequests = $reqOut
  staff = $staffOut
  findings = $findings.ToArray()
  onboardingRequirements = $plan.ToArray()
  limitations = @(
    'Policy-register statuses (policiesNotApproved_codeBaseline) come from the backend code baseline, not from production.',
    'Eligibility mirrors the backend rules (ACTIVE status, ACTIVE assignments, approved + effective definitions, no recovery review, active MFA). Unknown MFA is never eligible (fail closed). Locked accounts are counted separately (lockedPolicyEligibleActors) and excluded from operational eligibility; a lock is judged against the database clock at the snapshot.',
    'Identity independence (separate real people) cannot be proven from data; it is a procedural control recorded with each approval.'
  )
}
$json = $report | ConvertTo-Json -Depth 30

# ---------------------------------------------------------------- 6. redaction self-check, then write
$problems = @()
if ($json -match '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}') { $problems += 'uuid' }
if ($json -match '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}') { $problems += 'email' }
foreach ($s in $secretsToScan) { if ($s -and $json.Contains('"' + $s + '"')) { $problems += 'connection-detail' } }
if ($passwordToScan -and $json.Contains($passwordToScan)) { $problems += 'password' }
if ($problems.Count -gt 0) { Fail 5 ('Redaction self-check failed (' + (($problems | Sort-Object -Unique) -join ',') + '); nothing was written.') }
if (-not $OutFile) { $OutFile = Join-Path (Get-Location) ('starfetch-governance-readonly-' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ') + '.json') }
[System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
$sha = [System.Security.Cryptography.SHA256]::Create()
$digest = ([BitConverter]::ToString($sha.ComputeHash([System.IO.File]::ReadAllBytes($OutFile))) -replace '-', '').ToLowerInvariant()
[System.IO.File]::WriteAllText($OutFile + '.sha256', "$digest  $([System.IO.Path]::GetFileName($OutFile))`n", (New-Object System.Text.UTF8Encoding($false)))
$sev = @($findings | ForEach-Object { $_.severity })
Write-Output ("GOVERNANCE_READONLY_OK mode={0} conclusionsComplete={7} mfaVisible={8} operationallyEligible={9} lockedEligible={10} superAdminFinanceRead={1} independentNonSaCheckers={2} blockers={3} actions={4} report={5} sha256={6}" -f $mode,
  $(if ($sa.Contains('hasFinanceRead')) { $sa['hasFinanceRead'] } else { 'UNKNOWN' }),
  $(if ($gov.readable) { @($gov.superAdminExpansion.eligibleCheckers).Count } else { 'UNKNOWN' }),
  @($sev | Where-Object { $_ -eq 'BLOCKER' }).Count, @($sev | Where-Object { $_ -eq 'ACTION' }).Count, $OutFile, $digest,
  $report.conclusionsComplete, $canMfa, @($eligible).Count, $lockedEligibleCount)
exit 0
