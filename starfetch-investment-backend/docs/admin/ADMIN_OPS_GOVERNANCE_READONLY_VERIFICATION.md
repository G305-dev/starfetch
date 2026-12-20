# Read-only production governance verification (A4/A5 operational closeout)

Script: `scripts/ops/Verify-StarfetchGovernanceReadOnly.ps1` (Windows PowerShell 5.1 or PowerShell 7+, ASCII only).
It replaces `STARFETCH-RUNTIME-PERMISSION-REVIEW.json`, which is **not** evidence of production permissions.

## What it answers (from the live database only)

| Question | Report field |
|---|---|
| All seven role definitions, their versions, which one is effective now | `roles.<ROLE>` (`latestVersion`, `effectiveVersion`, `effectivePermissions`, `definitions[]`) |
| Approved and pending role-definition changes | `approvalRequests[]` (PENDING of any action + 180 days of staff/role governance), `summary.added/removed/baseVersion/expectedEffectiveVersion` |
| Effective Super Admin permissions, `finance.read` | `superAdmin.hasFinanceRead`, `addedVersusBaselineV1`, `missingVersusBaselineV1`, `forbiddenPresent`, `readPermissionsNotHeld` |
| Active staff and eligibility to approve role-definition changes | `staffCounts`, `staff[]` (pseudonyms), `governance.roleDefinitionChangeMakers/Checkers`, `governance.superAdminExpansion.eligibleCheckers` (non-Super-Admins only — ROLE_CO_BENEFICIARY) |
| Independent initiation / verification / approval of money flows | `moneyFlows[]` (`eligible` counts, `distinctPeopleAvailable`, three-person actions include the `money-flows.verify` verifier and any `independentOf` actors) |
| Missing permissions and onboarding requirements | `findings[]` (BLOCKER / ACTION / INFO), `onboardingRequirements[]` |

Eligibility mirrors `PermissionResolver`: staff `ACTIVE`; assignments `ACTIVE`; per role the newest `APPROVED`
definition with an approval and `effectiveAt <= now()`; only catalogue-grantable keys; plus no recovery review and an
active confirmed MFA factor (the backend refuses step-up otherwise). Policy statuses come from the code baseline.

## Safety

- Session `default_transaction_read_only=on`, one `REPEATABLE READ READ ONLY` transaction, statement/lock/idle timeouts.
  The script aborts (exit 3) before reading anything if the session is not read-only.
- It never selects password hashes, MFA secrets, token digests, emails, names, reasons, IPs, session ids or idempotency
  keys. Staff and request ids are replaced by keyed HMAC pseudonyms (`S-…`, `R-…`; per-run random key unless
  `STARFETCH_REPORT_PSEUDONYM_KEY` is set, to compare two runs). Host and database names are hashed.
- The connection URL is read from an environment variable and passed to `psql` through the child environment only.
- The report is scanned for UUIDs, e-mail addresses, the password and the host/database names before it is written;
  any hit aborts with exit 5 and writes nothing. A `.sha256` file is written next to the report.

## Credential

Use an **existing** authorized credential; create or grant nothing.
- Recommended: the operator admin-CLI database credential (`starfetch_admin_cli`), which already has SELECT on the
  staff/role tables. The session is forced read-only.
- The auditor credential reads approval requests only: the report then says `mode: APPROVALS_ONLY`,
  `conclusionsComplete: false` and a `REPORT-INCONCLUSIVE` blocker (never a false "no checker" conclusion).
- The admin HTTP API is not used: it needs an interactive staff session with `staff.read` and does not expose MFA and
  assignment state for every account.

## Run (operator workstation, PostgreSQL client 12+ on PATH)

```powershell
$env:STARFETCH_READONLY_DATABASE_URL = Read-Host -Prompt 'admin-CLI database URL' -MaskInput   # PS 7; on 5.1 use a SecureString prompt
pwsh -File .\scripts\ops\Verify-StarfetchGovernanceReadOnly.ps1 -OutFile .\starfetch-governance-readonly.json
Remove-Item Env:STARFETCH_READONLY_DATABASE_URL
```

Exit codes: 0 written · 2 configuration / psql missing · 3 session not read-only · 4 query failed · 5 redaction
self-check failed. Share the JSON and its `.sha256`; both contain no personal data or secrets.

## Verification in the sandbox

- `src/modules/admin/ops/ops-readonly-script.spec.ts`: the embedded catalogue equals the code (regenerate with
  `npx ts-node scripts/ops-catalogue-json.ts`), no write/DDL/role-switch SQL, no secret columns, ASCII only.
- Harness (pwsh 7.4 on Linux, PG17, synthetic data): production-like state (SA v2 = 36, no `finance.read`, two Super
  Admins, no independent checker, one pending SA expansion) and the post-onboarding state (SA v3 with `finance.read`
  approved by the independent COMPLIANCE checker); auditor credential → inconclusive; bad/missing URL → exit 2.
- Not yet run on Windows PowerShell 5.1 (David's Windows acceptance).
