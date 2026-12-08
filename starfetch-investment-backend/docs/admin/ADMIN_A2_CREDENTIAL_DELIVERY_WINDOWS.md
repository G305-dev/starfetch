# Admin A2: Staff Credential Delivery on Windows (PowerShell runbook)

This runbook covers `staff-credentials-issue` and `staff-credentials-reissue` (decisions A2-04 and A2-14). The operator
runs it on a Windows workstation after an independent approval has opened a credential ticket (invitation, MFA reset or
recovery) — or, for a recovery only, after an eligible Super Admin's **independent recovery authorization** (A2-IR,
`ADMIN_A2_EMERGENCY_RECOVERY_RUNBOOK.md` §4.0). The commands are identical for both: the ticket purpose is RECOVERY. Linux/macOS operators: same steps; the CLI requires a `chmod 700` directory you own and creates `0600` files.

**Why Windows needs its own procedure:**
- On Windows, Node's file `mode` (`0600`) only toggles the read-only attribute. It is **not** an access-control list.
- The CLI therefore sets and **verifies** an owner-only ACL with `icacls` before any secret byte is written. It refuses
  (`ACL_FAILED`) if any other principal keeps access.

## 1. What the CLI guarantees

| Property | How |
|---|---|
| Two credentials, two files | `--link-file` (or `--token-file`) and `--pin-file`; exactly one of link/token is accepted |
| No overwrite / no link-following | Exclusive create (`wx`); an existing name refuses with `OUTPUT_FILE_EXISTS`; nothing is issued |
| Owner-only access before writing | Windows: `icacls <file> /inheritance:r /grant:r <DOMAIN\you>:(F)`, then re-read and verify (`ACL_FAILED` otherwise). POSIX: private directory (`OUTPUT_DIR_NOT_PRIVATE` otherwise) + `0600` checked with `fstat` (`OUTPUT_FILE_NOT_PRIVATE`) |
| All-or-nothing | Both files are claimed **before** anything is issued. Secrets are written and `fsync`ed **inside** the issuing DB transaction. Any write failure (`WRITE_FAILED`, disk full, short write, crash) rolls back: the ticket stays OPEN, no invitation exists, both files are removed, and `STAFF_CREDENTIALS_ISSUE_FAILED` is audited. The retry is a normal `staff-credentials-issue` |
| Nothing secret on screen, in logs, in the audit trail or on the command line | The CLI prints only the staff id, purpose, ticket id, expiry and the two paths. The audit redactor additionally masks token/PIN/secret-like keys |
| Complete link | The link file holds the **complete** URL `ADMIN_INVITATION_URL_BASE#invitation=<token>`, for example `https://admin.starfetch.ng/admin/invitation#invitation=…`. The token is in the URL **fragment**, which browsers never send to a server; the admin portal (`AdminInvitationAccept`) reads `#invitation=` and strips it from the address bar. `--token-file` instead writes **only the token** (for manual entry); the CLI output says "Invitation TOKEN only" and the file should be named `…-TOKEN.txt` |
| Lost or failed delivery **after** a successful issue | `staff-credentials-reissue … --reason "<why>"` voids every earlier link and PIN, revokes any session opened with them, at most 3 reissues (`REISSUE_LIMIT_REACHED`), never after enrolment |

## 2. One-time workstation set-up

```powershell
# 2.1 Do not record this session's commands (the default PSReadLine history file is plain text).
Set-PSReadLineOption -HistorySaveStyle SaveNothing

# 2.2 Private working directory: inheritance removed, only you have access.
$me  = "$($env:USERDOMAIN)\$($env:USERNAME)"
$dir = Join-Path $env:USERPROFILE "sf-credentials"
New-Item -ItemType Directory -Force $dir | Out-Null
icacls $dir /inheritance:r /grant:r "${me}:(OI)(CI)F" | Out-Null

# 2.3 Verify: exactly ONE principal (you), not inherited.
icacls $dir
(Get-Acl $dir).Access | Select-Object IdentityReference, FileSystemRights, IsInherited | Format-Table
(Get-Acl $dir).AreAccessRulesProtected     # must be True
```

**Expected:** one entry for `<DOMAIN>\<you>` with `(OI)(CI)(F)` and `IsInherited = False`.
- If `BUILTIN\Administrators`, `NT AUTHORITY\SYSTEM`, `BUILTIN\Users`, `Authenticated Users` or `Everyone` appear, re-run 2.2.
- Do **not** use a OneDrive-synced folder, a network share, a shared or unmanaged machine. BitLocker must be on.

## 3. Environment without secrets in history

Keep the operator environment in an ACL-protected file inside `$dir` (for example `$dir\cli.env`, created with Notepad and
inheriting the §2.2 ACL). It contains `DATABASE_URL` for the **`starfetch_admin_cli`** role (never the owner, never the app
role), plus the production admin variables listed in `ADMIN_A2_PRODUCTION_CONFIG.md`, including `ADMIN_INVITATION_URL_BASE`.

```powershell
# Load into THIS process only; nothing is echoed or written to history.
Get-Content "$dir\cli.env" | Where-Object { $_ -match '^\s*[A-Z0-9_]+=' } | ForEach-Object {
  $k, $v = $_ -split '=', 2; [Environment]::SetEnvironmentVariable($k.Trim(), $v.Trim().Trim("'"), 'Process')
}
```

Never paste a password or a connection string on the command line. Never run `Get-ChildItem env:` on a recorded or
shared screen. Close the PowerShell window when finished (the variables die with the process).

## 4. Issue credentials

Precondition: the request was approved in the Approval Center by a second person (or by a recovery authority), or a
recovery was independently authorized by an eligible Super Admin (approval view `decisionMode: INDEPENDENT_AUTHORIZATION`),
and the ticket shows "awaiting credential issuance".

```powershell
Set-Location C:\src\starfetch\starfetch-investment-backend   # npm ci + npm run build done beforehand
$who  = "new.analyst@starfetch.ng"
$stem = Join-Path $dir (($who -replace '[^A-Za-z0-9]', '_') + "-" + (Get-Date -Format yyyyMMddHHmm))
node dist/admin-cli/main.js staff-credentials-issue --i-am-the-authorized-operator `
  --operator "Jane Operator" --approval-ref CHG-2026-0142 --email $who `
  --link-file "$stem-LINK.txt" --pin-file "$stem-PIN.txt"
```

**Expected output (no secrets):**
```
Credentials issued for staffId=… (ONBOARDING, ticket …); invitation expires 2026-…Z.
  Invitation link -> C:\Users\jane\sf-credentials\new_analyst_starfetch_ng-…-LINK.txt
  Enrolment PIN -> C:\Users\jane\sf-credentials\new_analyst_starfetch_ng-…-PIN.txt
```
Exit codes: `0` success, `2` refused (nothing issued), `1` unexpected error (nothing issued; check the audit trail),
`3` incomplete.

## 5. Verify before delivery (without displaying the secrets)

```powershell
foreach ($f in "$stem-LINK.txt", "$stem-PIN.txt") {
  icacls $f                                   # exactly one principal: you, (F), no "(I)" inherited entries
  (Get-Acl $f).AreAccessRulesProtected        # True
  ((Get-Acl $f).Access | Where-Object { $_.IdentityReference -ne $me }).Count   # 0
}
(Get-Content "$stem-LINK.txt" -Raw).Trim().StartsWith($env:ADMIN_INVITATION_URL_BASE + "#invitation=")   # True
(Get-Content "$stem-PIN.txt" -Raw).Trim().Length                                                         # PIN length only
```

## 6. Deliver through two different channels

| File | Channel (examples) | Never |
|---|---|---|
| `…-LINK.txt` (complete URL) | Company email to the new staff member's verified address, or an approved encrypted messenger | The same channel as the PIN |
| `…-PIN.txt` | Read out by phone after a call-back to the number on the HR record, or handed over in person | Email, chat, the same message as the link, screenshots, tickets |

Do not attach the files to tickets. Do not paste either secret into the change ticket: record only the ticket id, the
expiry and "delivered via channel A / B" in the change record.

## 7. Clean up (mandatory)

After the recipient confirms enrolment, or at the latest when the invitation expires:

```powershell
foreach ($f in "$stem-LINK.txt", "$stem-PIN.txt") {
  if (Test-Path $f) {
    $len = (Get-Item $f).Length
    $fs = [IO.File]::Open($f, 'Open', 'Write'); $fs.Write((New-Object byte[] $len), 0, $len); $fs.Flush($true); $fs.Close()
    Remove-Item $f -Force
  }
}
Get-ChildItem $dir -Include *-LINK.txt, *-PIN.txt, *-TOKEN.txt -Recurse     # expect nothing
Set-Clipboard -Value " "                                                   # clear anything copied
```

The overwrite is best-effort (SSDs and Volume Shadow Copies may retain blocks); the real controls are the short
invitation life, single use, the PIN, and the reissue that voids earlier credentials. If a file may have leaked, run the
reissue in §8 immediately.

## 8. Failure and recovery cases

| Symptom | State | Action |
|---|---|---|
| `OUTPUT_FILE_EXISTS` | Nothing issued | Use a new `$stem` |
| `OUTPUT_DIR_NOT_PRIVATE` / `OUTPUT_FILE_NOT_PRIVATE` / `ACL_FAILED` | Nothing issued, any created file removed | Fix the directory (§2), retry |
| `WRITE_FAILED`, disk full, crash, power loss during the issue | Transaction rolled back: ticket still OPEN, no invitation, `STAFF_CREDENTIALS_ISSUE_FAILED` audited | Free space / fix the disk; retry `staff-credentials-issue` |
| Files written, but delivery failed, a file was lost, or may have leaked | Ticket ISSUED | `staff-credentials-reissue … --reason "<what happened>"` (same file flags, new names); earlier link + PIN void, sessions opened with them revoked; max 3 |
| `NO_OPEN_TICKET` | No approved request, or already issued | Check the Approval Center; use reissue if appropriate |
| `NO_ISSUED_TICKET` (reissue) | Nothing issued yet | Use `staff-credentials-issue` |
| `TICKET_EXPIRED` | Approval window passed | A new request + approval is needed |
| `REISSUE_LIMIT_REACHED` | 3 reissues used | New request + approval (offboard/re-invite) |
| `INVITATION_URL_BASE_INVALID` | Base URL is not `https://<admin host>/admin/invitation` | Fix `ADMIN_INVITATION_URL_BASE`, or use `--token-file` (token-only, named `…-TOKEN.txt`) |

**Test evidence:**
- R-07 (`test/admin-a2-credentials-recovery.e2e-spec.ts`): real files, PIN write fails mid-issue → both files removed,
  ticket OPEN, no invitation, failure audited, retry succeeds.
- R-08: expired ticket closed and audited. R-09 / R-10: reissue voids earlier credentials, revokes sessions, limit 3.
- `src/modules/admin/cli/credential-delivery.spec.ts` (platform-aware since A2-WS):
  - **every OS, real platform checks:** exclusive create, owner-only result, overwrite refusal, short write / ENOSPC,
    idempotent cleanup, both-or-neither claim;
  - **POSIX only** (skipped on Windows): 0700 directory, uid and 0600-mode checks;
  - **Windows only** (skipped elsewhere): **real `icacls`** — inheritance removed, only you on the ACL (re-read
    separately), unresolvable principal → `ACL_FAILED` with the file removed, overwrite refusal;
  - **every OS, mocked `icacls`:** argument shape and refusal when any other principal remains.

  R-07 uses the real platform checks on both OSes. How to run all of it on Windows: `ADMIN_A2_WINDOWS_LOCAL_VERIFICATION.md`.
- Real-time drill (`evidence/rehearsal/drill-e2/drill.txt`): link file holds the complete URL, files 600 in a 700
  directory, token and PIN absent from every CLI output, second issue refused.
