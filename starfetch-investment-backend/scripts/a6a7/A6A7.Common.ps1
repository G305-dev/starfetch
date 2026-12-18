# Starfetch Admin A6/A7 - shared helpers for the local verification scripts (PowerShell 7.2+, Windows or Linux).
# SYNTHETIC DATA ONLY. Dot-sourced by a6a7-local.ps1. Nothing here contacts Neon, staging, production, SMTP or any
# network service other than the loopback PostgreSQL cluster that these scripts create in their own data directory.
Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

$script:BaseCommit = 'df5dd82e16f0e7141da0cb8b1783146dd8d68a99'
$script:M29 = '20261218090000_admin_a7_notifications'
$script:Exe = if ($IsWindows) { '.exe' } else { '' }
$script:Npx = 'npx'   # resolved by Invoke-Native to node + npx-cli.js
$script:Npm = 'npm'
$script:Summary = $null
$script:Secrets = [System.Collections.Generic.List[string]]::new()
# Native output is decoded as UTF-8 (jest / psql write UTF-8; a Windows OEM code page would garble it in the log files).
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)

function Get-BackendRoot { Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }
function Get-RepoRoot { Split-Path -Parent (Get-BackendRoot) }
function Get-DefaultPgBin { if ($IsWindows) { 'C:\Program Files\PostgreSQL\17\bin' } else { '/usr/lib/postgresql/17/bin' } }
function Get-DefaultWorkDir { if ($IsWindows) { Join-Path $env:LOCALAPPDATA 'starfetch-a6a7-local' } else { Join-Path $HOME '.starfetch-a6a7-local' } }

function Assert-Ps7 {
  $v = $PSVersionTable.PSVersion
  if ($v.Major -lt 7 -or ($v.Major -eq 7 -and $v.Minor -lt 2)) { throw "PowerShell 7.2 or later is required (found $v)" }
}

function Write-Step([string]$Message) {
  $line = '{0} {1}' -f [DateTime]::UtcNow.ToString('HH:mm:ss'), $Message
  Write-Host $line
  if ($script:Summary) { Add-Content -LiteralPath $script:Summary -Value $line -Encoding utf8 }
}
function Fail([string]$Message) { Write-Step "A6A7_LOCAL_FAILED: $Message"; throw $Message }

# Runs a native command WITHOUT the PowerShell pipeline: .NET ProcessStartInfo (ArgumentList = correct quoting on Windows and
# Linux), stdout and stderr copied byte-for-byte to files by CopyToAsync (a slow PowerShell reader would otherwise stall the
# child: on Linux, Node writes to pipes synchronously, which made Prisma transactions in the e2e suite exceed their 5 s limit),
# a bounded wait (process tree killed on timeout) and an explicit exit code (never $null). The log gets stdout, then stderr.
# 'npm' / 'npx' run as `node <npm|npx>-cli.js`, so Windows .cmd shims are never launched directly.
function Resolve-NodeCli([string]$Which) {
  $node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  $dir = Split-Path -Parent ((Get-Item -LiteralPath $node).ResolvedTarget ?? $node)
  foreach ($c in @((Join-Path $dir "node_modules/npm/bin/$Which-cli.js"), (Join-Path $dir "../lib/node_modules/npm/bin/$Which-cli.js"))) {
    if (Test-Path -LiteralPath $c) { return @($node, [IO.Path]::GetFullPath($c)) }
  }
  throw "cannot locate $Which-cli.js next to $node"
}
function Invoke-Native {
  param([Parameter(Mandatory)][string]$File, [string[]]$ArgumentList = @(), [Parameter(Mandatory)][string]$Log,
        [int[]]$OkCodes = @(0), [hashtable]$Environment = @{}, [string]$WorkingDirectory = '', [int]$TimeoutSec = 7200)
  $exe = $File; $pre = @()
  if ($File -in @('npm', 'npx')) { $r = Resolve-NodeCli $File; $exe = $r[0]; $pre = @($r[1]) }
  $psi = [Diagnostics.ProcessStartInfo]::new($exe)
  foreach ($a in @($pre + $ArgumentList)) { $psi.ArgumentList.Add([string]$a) }
  $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.RedirectStandardInput = $true
  $psi.WorkingDirectory = if ($WorkingDirectory) { $WorkingDirectory } else { (Get-Location).ProviderPath }
  foreach ($k in $Environment.Keys) { $psi.Environment[$k] = [string]$Environment[$k] }
  $errFile = "$Log.stderr.tmp"
  $out = [IO.FileStream]::new($Log, [IO.FileMode]::Append, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  $err = [IO.FileStream]::new($errFile, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::Read)
  try {
    $p = [Diagnostics.Process]::Start($psi)
    $p.StandardInput.Close()
    $t1 = $p.StandardOutput.BaseStream.CopyToAsync($out); $t2 = $p.StandardError.BaseStream.CopyToAsync($err)
    if (-not $p.WaitForExit($TimeoutSec * 1000)) {
      try { $p.Kill($true) } catch { }
      $null = $p.WaitForExit(30000)
      throw "$File did not finish within $TimeoutSec s; process tree killed (log: $Log)"
    }
    $p.WaitForExit()
    [void][Threading.Tasks.Task]::WaitAll(@($t1, $t2), 60000)
    $rc = $p.ExitCode
  } finally {
    $out.Dispose(); $err.Dispose()
    if (Test-Path -LiteralPath $errFile) {
      $bytes = [IO.File]::ReadAllBytes($errFile)
      if ($bytes.Length) { $fs = [IO.FileStream]::new($Log, [IO.FileMode]::Append); try { $fs.Write($bytes, 0, $bytes.Length) } finally { $fs.Dispose() } }
      Remove-Item -LiteralPath $errFile -Force
    }
  }
  if ($null -eq $rc) { throw "no exit code from $File (log: $Log)" }
  if ($OkCodes.Count -gt 0 -and $OkCodes -notcontains $rc) { throw "$File exited with $rc (log: $Log)" }
  return [int]$rc
}

function Get-PgExe($State, [string]$Name) {
  $p = Join-Path $State.PgBin ($Name + $script:Exe)
  if (-not (Test-Path -LiteralPath $p)) { throw "PostgreSQL binary not found: $p" }
  return $p
}

function Get-Url($State, [string]$Role, [string]$Db = 'starfetch_test') {
  $pw = $State.Passwords.$Role
  $user = $State.RoleNames.$Role
  return "postgresql://${user}:${pw}@127.0.0.1:$($State.Port)/$Db"
}

# psql helpers: SQL always goes through a temporary FILE (-f), so no quoting differences between Windows and Linux.
function Invoke-PsqlFile {
  param($State, [string]$Url, [string]$File, [string]$Log, [string[]]$Vars = @(), [int[]]$OkCodes = @(0))
  $a = @($Url, '-X', '-q', '-v', 'ON_ERROR_STOP=1') + ($Vars | ForEach-Object { @('-v', $_) }) + @('-f', $File)
  return Invoke-Native -File (Get-PgExe $State 'psql') -ArgumentList $a -Log $Log -OkCodes $OkCodes
}
function Invoke-PsqlText {
  param($State, [string]$Url, [string]$Sql, [string]$Log, [int[]]$OkCodes = @(0))
  $tmp = Join-Path $State.WorkDir ('q-' + [Guid]::NewGuid().ToString('N') + '.sql')
  Set-Content -LiteralPath $tmp -Value $Sql -Encoding utf8NoBOM
  try { return Invoke-PsqlFile -State $State -Url $Url -File $tmp -Log $Log -OkCodes $OkCodes } finally { Remove-Item -LiteralPath $tmp -Force }
}
function Get-PsqlScalar {
  param($State, [string]$Url, [string]$Sql)
  $tmp = Join-Path $State.WorkDir ('q-' + [Guid]::NewGuid().ToString('N') + '.sql')
  $out = "$tmp.out"
  Set-Content -LiteralPath $tmp -Value $Sql -Encoding utf8NoBOM
  try {
    $null = Invoke-Native -File (Get-PgExe $State 'psql') -ArgumentList @($Url, '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-f', $tmp) -Log $out
    return ((Get-Content -LiteralPath $out -Raw) ?? '').Trim()
  } finally { Remove-Item -LiteralPath $tmp, $out -Force -ErrorAction SilentlyContinue }
}

function Test-PortFree([int]$Port) {
  $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
  try { $l.Start(); return $true } catch { return $false } finally { try { $l.Stop() } catch { } }
}

function Wait-PgReady($State, [int]$TimeoutSec = 60) {
  $log = Join-Path $State.LogDir 'pg_isready.log'
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
  while ([DateTime]::UtcNow -lt $deadline) {
    $rc = Invoke-Native -File (Get-PgExe $State 'pg_isready') -ArgumentList @('-h', '127.0.0.1', '-p', "$($State.Port)", '-t', '2') -Log $log -OkCodes @(0, 1, 2, 3)
    if ($rc -eq 0) { return }
    Start-Sleep -Milliseconds 500
  }
  throw "PostgreSQL on 127.0.0.1:$($State.Port) not ready after $TimeoutSec s (server log: $(Join-Path $State.LogDir 'postgres-server.log'))"
}

# pg_ctl through Start-Process -PassThru with file redirection (no pipe), a bounded wait and an explicit exit code.
function Invoke-PgCtl($State, [string[]]$PgCtlArgs, [string]$Tag, [int]$TimeoutSec = 90) {
  $out = Join-Path $State.LogDir "pg_ctl-$Tag.out"; $err = Join-Path $State.LogDir "pg_ctl-$Tag.err"
  $quoted = $PgCtlArgs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }
  $p = Start-Process -FilePath (Get-PgExe $State 'pg_ctl') -ArgumentList $quoted -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
  $null = $p.Handle   # keep the handle so ExitCode stays readable after the process exits
  if (-not $p.WaitForExit($TimeoutSec * 1000)) { try { $p.Kill() } catch { }; throw "pg_ctl $Tag did not return within $TimeoutSec s" }
  $p.WaitForExit()
  if ($null -eq $p.ExitCode) { throw "pg_ctl $Tag returned no exit code" }
  if ($p.ExitCode -ne 0) { throw "pg_ctl $Tag exited with $($p.ExitCode) (see $out, $err, $(Join-Path $State.LogDir 'postgres-server.log'))" }
}
function Start-TestCluster($State) {
  if (Test-Path -LiteralPath (Join-Path $State.DataDir 'postmaster.pid')) { Wait-PgReady $State 30; return }
  if (-not (Test-PortFree $State.Port)) { throw "port $($State.Port) is already in use: choose another -Port (this script never touches a server it did not start)" }
  Invoke-PgCtl $State @('start', '-D', $State.DataDir, '-l', (Join-Path $State.LogDir 'postgres-server.log'), '-w', '-t', '60') 'start'
  Wait-PgReady $State 60
}
function Stop-TestCluster($State) {
  if (-not (Test-Path -LiteralPath (Join-Path $State.DataDir 'postmaster.pid'))) { Write-Step "   test cluster not running ($($State.DataDir))"; return }
  Invoke-PgCtl $State @('stop', '-D', $State.DataDir, '-m', 'fast', '-w', '-t', '60') 'stop'
  Write-Step "   stopped ONLY the test cluster in $($State.DataDir)"
}

function New-Secret([int]$Bytes = 32) {
  $b = [byte[]]::new($Bytes); [Security.Cryptography.RandomNumberGenerator]::Fill($b)
  [Convert]::ToBase64String($b).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}
function New-Password { 'sf' + (New-Secret 18).Replace('-', 'x').Replace('_', 'y') }   # [A-Za-z0-9] only: safe in URLs and SQL literals

function Protect-Path([string]$Path) {
  if ($IsWindows) {
    $null = Invoke-Native -File 'icacls' -ArgumentList @($Path, '/inheritance:r', '/grant:r', "$($env:USERNAME):(OI)(CI)F") -Log (Join-Path ([IO.Path]::GetTempPath()) 'a6a7-icacls.log')
  } else {
    $null = Invoke-Native -File 'chmod' -ArgumentList @('700', $Path) -Log (Join-Path ([IO.Path]::GetTempPath()) 'a6a7-chmod.log')
  }
}

function Save-State($State) {
  $State | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $State.WorkDir 'state.json') -Encoding utf8NoBOM
}
function Read-State([string]$WorkDir) {
  $f = Join-Path $WorkDir 'state.json'
  if (-not (Test-Path -LiteralPath $f)) { throw "no state in ${WorkDir}: run -Stage setup first" }
  $s = Get-Content -LiteralPath $f -Raw | ConvertFrom-Json
  foreach ($p in $s.Passwords.PSObject.Properties) { Register-Secret $p.Value }
  return $s
}
function Register-Secret([string]$Value) { if ($Value -and $Value.Length -ge 8 -and -not $script:Secrets.Contains($Value)) { $script:Secrets.Add($Value) } }

# SHA-256 over the file bytes with CRLF normalised to LF (a Windows checkout with core.autocrlf=true must still match).
function Get-NormalizedSha256([string]$Path) {
  $bytes = [IO.File]::ReadAllBytes($Path)
  $ms = [IO.MemoryStream]::new($bytes.Length)
  for ($i = 0; $i -lt $bytes.Length; $i++) {
    if ($bytes[$i] -eq 13 -and $i + 1 -lt $bytes.Length -and $bytes[$i + 1] -eq 10) { continue }
    $ms.WriteByte($bytes[$i])
  }
  $h = [Security.Cryptography.SHA256]::HashData($ms.ToArray())
  return ([BitConverter]::ToString($h) -replace '-', '').ToLowerInvariant()
}

function Get-SanitizedText([string]$Text) {
  foreach ($s in $script:Secrets) { $Text = $Text.Replace($s, '<redacted>') }
  $Text = [regex]::Replace($Text, '(postgres(?:ql)?://[^:/\s@]+):[^@\s]+@', '$1:<redacted>@')
  return $Text
}

function Get-JestSummary([string]$Log) {
  $t = Select-String -LiteralPath $Log -Pattern '^Tests:' | Select-Object -Last 1
  $s = Select-String -LiteralPath $Log -Pattern '^Test Suites:' | Select-Object -Last 1
  return ('{0} | {1}' -f ($s ? $s.Line.Trim() : 'no suites line'), ($t ? $t.Line.Trim() : 'no tests line'))
}
