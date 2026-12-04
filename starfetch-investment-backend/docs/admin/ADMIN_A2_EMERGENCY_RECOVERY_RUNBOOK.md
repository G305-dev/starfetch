# Admin A2: Emergency Staff Recovery Runbook (decision A2-06)

**Status: implemented, DISABLED by default.** Nothing in this runbook can run until David approves the owner decisions
in §1 and the platform team sets the variables in §3. There is **no SQL unlock, no single-person path, and no
recovery-code login**: a recovery code never creates a session on any path.

## 0. When to use which path

| Situation | Path |
|---|---|
| Another unrestricted, MFA-enrolled staff member holds `staff.mfa.reset.approve` (besides the maker) | **Standard recovery** in the Approval Center (maker + independent staff checker). The emergency path is refused (`422 INVALID_STATE` / `INDEPENDENT_CHECKER_AVAILABLE`) |
| **IR – independent recovery authorization (A2-IR correction; the production case: SA-1 unrestricted, SA-2 recovery-restricted)**. An ACTIVE, unrestricted Super Admin with an authenticator holds **both** `staff.mfa.reset.request` and `staff.mfa.reset.approve` | SA-1 authorizes SA-2's recovery directly (§4.0). **No second approver, no recovery authority, no cool-off, no emergency flag**; works with emergency recovery DISABLED. The emergency path is refused (`422 INVALID_STATE {independentAuthorizers}` / `INDEPENDENT_AUTHORIZATION_AVAILABLE`) |
| **E1** – one accessible staff member can still make the request, but nobody can check it **and** nobody qualifies for IR (e.g. the last unrestricted Super Admin's approved role definition lacks `staff.mfa.reset.approve`) | That staff member makes the request in the Admin portal (`emergency: true`); after the cool-off **one** recovery authority approves with an offline signature |
| **E2** – total lockout: no staff member can make or check the request | Recovery authority **A** signs a REQUEST statement; after the cool-off a **different** authority **B** signs the APPROVE statement. Refused while any staff maker exists (`STAFF_MAKER_AVAILABLE`) |

In every path, approval (or independent authorization) revokes **all** sessions, step-ups, authenticators, recovery codes, password resets and
invitations of the target, removes the password (status INVITED), and opens a RECOVERY credential ticket. The person must
set a **new password** and enrol a **new authenticator**; only then does the restriction clear
(`STAFF_RECOVERY_COMPLETED`).

## 1. Owner decisions (explicit approval required; not implied by the A2 prompt)

| ID | Decision | Recommendation | Approved by / date |
|---|---|---|---|
| ER-1 | **Authority holders**: 2–3 named people, independent of the operator, of the target and of each other (e.g. board chair, external counsel, a non-executive director). Never the person being recovered; never the operator who runs the CLI | 3 holders so E2 still works if one is unavailable | _pending (David)_ |
| ER-2 | **Production cool-off** (`ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS`, allowed 3600–432000) | 86400 (24 h) | _pending (David)_ |
| ER-3 | **Key custody**: offline key, passphrase-encrypted, kept by the holder; passphrase stored separately; sealed backup in a second location; rotation every 12 months or on holder change | as stated | _pending (David)_ |
| ER-4 | **Enablement window**: enable only for a specific recovery (change ticket), disable again afterwards, or keep enabled permanently with the keys deployed | enable per event | _pending (David)_ |

## 2. Key ceremony (each authority holder, once; offline machine)

Requirements: OpenSSL **3.0 or newer** (`openssl version`). On Windows use the OpenSSL that ships with Git for Windows
(`C:\Program Files\Git\usr\bin\openssl.exe`) or another OpenSSL 3 build. Use a machine without network access; store the
key on an encrypted USB stick.

**Linux/macOS:**
```bash
umask 077; mkdir -p ~/sf-authority && cd ~/sf-authority
KID=ra-2026-chair                     # agreed key id: 3–64 chars [A-Za-z0-9._-]
openssl genpkey -algorithm ed25519 -aes-256-cbc -out $KID.pem          # prompts for a strong passphrase
openssl pkey -in $KID.pem -pubout -outform DER | base64 -w0 > $KID.spki.b64   # PUBLIC key, safe to share
sha256sum $KID.spki.b64               # read the fingerprint aloud to the platform team for confirmation
```

**Windows PowerShell:**
```powershell
$o = "C:\Program Files\Git\usr\bin\openssl.exe"; & $o version     # must be 3.x
$dir = "E:\sf-authority"; New-Item -ItemType Directory -Force $dir | Out-Null
icacls $dir /inheritance:r /grant:r "$($env:USERDOMAIN)\$($env:USERNAME):(OI)(CI)F" | Out-Null
$KID = "ra-2026-counsel"
& $o genpkey -algorithm ed25519 -aes-256-cbc -out "$dir\$KID.pem"                      # passphrase prompt
& $o pkey -in "$dir\$KID.pem" -pubout -outform DER -out "$dir\$KID.spki.der"
[Convert]::ToBase64String([IO.File]::ReadAllBytes("$dir\$KID.spki.der")) | Set-Content -NoNewline "$dir\$KID.spki.b64"
Get-FileHash "$dir\$KID.spki.b64" -Algorithm SHA256
```

Hand **only** `<KID>.spki.b64` (public) to the platform team. The `.pem` and its passphrase never leave the holder.

## 3. Enabling (platform team, after ER-1…ER-4)

Set in the production secret store (not in the database, not in the repository):

| Variable | Value |
|---|---|
| `ADMIN_EMERGENCY_RECOVERY_ENABLED` | `approved-v1` (any other value = disabled) |
| `ADMIN_RECOVERY_AUTHORITY_KEYS_JSON` | `[{"keyId":"ra-2026-chair","holder":"Board Chair","publicKeySpki":"MCowBQYDK2VwAyEA…"}, …]` (1–5 keys, unique ids and holders) |
| `ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS` | ER-2 value |
| `ADMIN_STAFF_GOVERNANCE_ENABLED` | `approved-v1` (required for E1) |
| `ADMIN_INVITATION_URL_BASE` | `https://<admin host>/admin/invitation` |

A malformed configuration keeps the path **closed** and logs `ADMIN_EMERGENCY_RECOVERY_MISCONFIGURED` with the variable
name only. Check: `GET /api/v1/admin/governance/capabilities` → `emergencyRecovery: "ENABLED"`; the operator CLI must
receive the same variables (`ADMIN_A2_PRODUCTION_CONFIG.md`).

## 4. Procedures

### 4.0 IR – independent recovery authorization (standard when one Super Admin remains; no emergency configuration)

| # | Who | Action | Expected |
|---|---|---|---|
| 1 | Security lead + SA-1 | Verify SA-2's identity out of band (video call / in person / call-back to the registered number / line-manager attestation); open case `SEC-…`. SA-1 must personally confirm the result | case reference |
| 2 | SA-1 | Admin portal → Staff → SA-2 → **Authorize recovery** (shown only when `availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION` is AVAILABLE): identity method + case reference, reason (8–2000), tick "I independently verified this person's identity"; step-up with TOTP | `200`, `decisionMode: INDEPENDENT_AUTHORIZATION`, `checker: null`; audits `STAFF_RECOVERY_INDEPENDENTLY_AUTHORIZED`, `STAFF_RECOVERY_APPROVED`; SA-2 INVITED, no password, 0 factors/sessions/codes/step-up grants, RECOVERY ticket OPEN, restriction still set |
| 3 | Operator | `staff-credentials-issue` (Linux: 700 directory; Windows: `ADMIN_A2_CREDENTIAL_DELIVERY_WINDOWS.md`); deliver link and PIN by two channels. A delivery failure leaves the ticket OPEN; re-run | `STAFF_CREDENTIALS_ISSUED` |
| 4 | SA-2 | Opens the link, sets a **new** password (a previous one is refused), enrols a **new** authenticator | `STAFF_RECOVERY_COMPLETED`; restriction cleared; ACTIVE |

Guarantees (checked by the API; the database triggers re-check the same conditions **on the records the application
wrote**. They are a consistency barrier, not an independent MFA verifier: a holder of the runtime database credentials
can forge session and step-up rows. See `ADMIN_A2_DB_TRUST_BOUNDARY.md`): the authorizer is never the person being
recovered; the authorizer is ACTIVE, unrestricted, has an active authenticator, holds SUPER_ADMIN and both permissions,
acts from a live session that was not opened with a recovery code, and consumed a fresh single-use step-up bound to the
target, its version and the exact body; the target is ACTIVE, recovery-restricted, at the stated version and its record
is `RESTRICTED_PENDING_SECURITY_REVIEW`; one authorization per record (a replay is `409 RECOVERY_ALREADY_AUTHORIZED`); the
single-authorizer shape is accepted only for `STAFF_RECOVERY_COMPLETE` and backs only a RECOVERY credential ticket. Every
other governance action still needs maker + independent checker. A **suspended** restricted account cannot use IR
(`422 INVALID_STATE {alternative: MAKER_CHECKER}`): reinstate it or use the two-person request.

### 4.1 E1 – one staff maker, no checker, no independent authorizer

| # | Who | Action | Expected |
|---|---|---|---|
| 1 | Security lead | Verify the target's identity out of band (video call / in person / call-back to the registered number / line-manager attestation); open case `SEC-…` | case reference |
| 2 | SA-1 (maker) | Admin portal → Staff → SA-2 → **Request recovery**: recovery record id (shown on the security panel), identity method + case reference, reason (8–2000 chars), **emergency** ticked; step-up with TOTP | `202`, request PENDING, `viewer.canApprove=false`; audit `STAFF_RECOVERY_EMERGENCY_REQUESTED` |
| 3 | — | **Cool-off** (ER-2). Nobody can prepare or record an approval before it ends (`COOLOFF_ACTIVE`; the DB trigger also compares against DB `now()`) | |
| 4 | Operator | `recovery-authority-describe --request-id <id>`; after the cool-off `recovery-authority-statement --request-id <id> --key-id <authority> --valid-hours 4 --out approve.stmt`; send `approve.stmt` to the authority | statement file (§4.3) |
| 5 | Authority | Reads the statement (§4.3), independently confirms identity with the security lead, signs offline (§4.4), returns `approve.sig` | |
| 6 | Operator | `recovery-authority-approve --i-am-the-authorized-operator --operator "<name>" --approval-ref <CHG> --statement-file approve.stmt --signature-file approve.sig --reason "<text>" --identity-verified-by-authority` | `STAFF_RECOVERY_AUTHORITY_APPROVED`, `STAFF_RECOVERY_APPROVED`; target INVITED, no password, 0 factors/sessions/codes, RECOVERY ticket OPEN |
| 7 | Operator | `staff-credentials-issue` (Linux: 700 directory; Windows: `ADMIN_A2_CREDENTIAL_DELIVERY_WINDOWS.md`); deliver link and PIN by two channels | `STAFF_CREDENTIALS_ISSUED` |
| 8 | SA-2 | Opens the link, sets a **new** password, enrols a **new** authenticator | `STAFF_RECOVERY_COMPLETED`; restriction cleared; ACTIVE |

### 4.2 E2 – total lockout

| # | Who | Action |
|---|---|---|
| 1 | Security lead | Identity verification as E1 step 1 |
| 1b | Operator | Look up the recovery record id read-only as the CLI role: `psql "$CLI_DATABASE_URL" -X -At -c "select \"recoveryReviewAuthorizationId\" from staff_accounts where email='<target>'"` |
| 2 | Operator | `recovery-authority-request-statement --email <target> --recovery-record <id> --identity-method <M> --identity-ref <SEC-…> --reason "<text>" --key-id <authority A> --valid-hours 4 --out request.stmt` |
| 3 | Authority A | Reviews and signs `request.stmt` offline → `request.sig` |
| 4 | Operator | `recovery-authority-request --i-am-the-authorized-operator --operator … --approval-ref … --statement-file request.stmt --signature-file request.sig` + the same `--email --recovery-record --identity-method --identity-ref --reason` → prints request id and cool-off end |
| 5 | — | Cool-off |
| 6 | Operator + Authority **B** | As E1 steps 4–6 with `--key-id <authority B>` (A is refused: `SAME_AUTHORITY`) |
| 7–8 | | As E1 steps 7–8 |

### 4.3 Reading a statement (authority holder)

```
SF-ADMIN-RECOVERY-AUTHORITY-V1
purpose:APPROVE                       (REQUEST in E2 step 3)
requestId:<uuid>                      must match the change ticket
requestVersion:<n>
action:STAFF_RECOVERY_COMPLETE
targetStaffId:<uuid>                  confirm with the security lead which person this is (describe shows the email)
targetVersion:<n>
recoveryRecordId:<uuid>
payloadDigest:<sha256>                binds identity method/reference and reason
maker:staff:<uuid> | authority:<keyId>
notBefore:<ISO time>                  end of the cool-off
statementExpiresAt:<ISO time>         at most 72 h
keyId:<your key id>                   must be YOUR key
```
Do not sign if anything is unexpected, if you are the maker authority, or if you are related to the target.

### 4.4 Signing (offline)

```bash
openssl pkeyutl -sign -rawin -inkey ra-2026-chair.pem -in approve.stmt -out approve.sig.bin
base64 -w0 approve.sig.bin > approve.sig && rm approve.sig.bin
```
```powershell
& $o pkeyutl -sign -rawin -inkey "$dir\$KID.pem" -in approve.stmt -out approve.sig.bin
[Convert]::ToBase64String([IO.File]::ReadAllBytes("approve.sig.bin")) | Set-Content -NoNewline approve.sig; Remove-Item approve.sig.bin
```
Do not edit the statement (even a line ending): any change gives `SIGNATURE_INVALID` or `STATEMENT_MISMATCH`.

## 5. Evidence

- **R-01…R-12** (`test/admin-a2-credentials-recovery.e2e-spec.ts`): E1 and E2 end-to-end, forged/tampered/replayed
  signatures, unknown key, identity not confirmed, expired statement, stale target, independent checker available (API
  and CLI), DB guard against direct UPDATE (cool-off, decision shape, signature uniqueness), total-lockout rules, credential
  failure/reissue, disabled by default.
- **U-03** (upgrade rehearsal): the restricted A1 Super Admin recovers through E1 on migrated A1 data.
- **Real-time E2 drill** (`evidence/rehearsal/drill-e2/drill.txt`, CLI binary as `starfetch_admin_cli`, OpenSSL keys,
  real 3600 s cool-off on the DB clock). See `FINAL_REPORT.md` for the recorded outcome.

## 6. Error reference (CLI exit code 2 unless noted)

| Code | Meaning / action |
|---|---|
| `EMERGENCY_RECOVERY_DISABLED` | Not enabled or misconfigured (§3) |
| `COOLOFF_ACTIVE` | Wait until `notBefore` |
| `SAME_AUTHORITY` | The maker authority cannot approve; use another key |
| `SECOND_AUTHORITY_REQUIRED` | E2 needs two configured keys |
| `UNKNOWN_AUTHORITY` | Key id not configured |
| `SIGNATURE_INVALID` | Signature does not verify (wrong key, edited file) |
| `SIGNATURE_REPLAYED` | That signature was already used |
| `STATEMENT_INVALID` / `STATEMENT_MISMATCH` / `STATEMENT_EXPIRED` | Malformed / does not match the request, target, versions or flags / prepare a new one |
| `IDENTITY_NOT_CONFIRMED` | `--identity-verified-by-authority` missing |
| `INDEPENDENT_CHECKER_AVAILABLE` | A staff checker now exists; cancel and use the standard path |
| `INDEPENDENT_AUTHORIZATION_AVAILABLE` | A2-IR: a Super Admin (the E1 maker included) can now authorize the recovery independently; cancel the emergency request and use §4.0 |
| `STAFF_MAKER_AVAILABLE` | E2 refused: a staff member can still make the request (use E1, or §4.0 if that staff member qualifies as an independent authorizer) |
| `APPROVAL_ALREADY_PENDING` / `APPROVAL_NOT_PENDING` | A request exists / it is no longer pending |
| `NOT_FOUND` | No emergency request with that id |

API refusals: `422 INVALID_STATE` (emergency while a checker or an independent authorizer exists), `409 NO_ELIGIBLE_CHECKER` with
`context.emergencyRecovery`, `context.independentAuthorization`, `context.independentAuthorizers` (standard request without
a checker), `503 FEATURE_UNAVAILABLE` (disabled). IR errors: see `EMMANUEL_ADMIN_A2_FRONTEND_HANDOFF.md` §6.2.

## 7. After a recovery

- Review `GET /api/v1/admin/security/events?category=RECOVERY` (and `category=FAILED_AUTH` for
  `RECOVERY_REVIEW_PENDING` login refusals); run `verify-audit-chain` as the CLI role.
- Close the change ticket with request id, authority key ids (never signatures), ticket id; destroy statement/signature
  copies on the operator machine; delete the credential files.
- If ER-4 says "per event", unset `ADMIN_EMERGENCY_RECOVERY_ENABLED` and redeploy.
- Investigate why the recovery code was used (A1 restriction cause) and record the outcome in the security review.
