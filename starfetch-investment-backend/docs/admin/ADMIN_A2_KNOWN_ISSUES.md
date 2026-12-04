# Admin A2: Known Issues, Limitations and Residual Risks

| # | Item | Impact | Mitigation / plan | Owner |
|---|---|---|---|---|
| KI-1 | 2 moderate production advisories remain: GHSA-36xv-jgw5-4q75 (`@nestjs/core` ≤11.1.17 SSE `type`/`id` newline injection), reported for `@nestjs/core` and `@nestjs/platform-express` | None today: the app has no `@Sse` route (guarded by `dependency-security.spec.ts`) | Allowlisted in the CI gate until 2027-03-31; NestJS 11 upgrade as a separate project (no major in A2) | David |
| KI-2 | Emergency recovery cannot be used until ER-1…ER-4 are approved and keys are deployed | The restricted production Super Admin stays restricted until then (A1 behaviour, safe) | `ADMIN_A2_EMERGENCY_RECOVERY_RUNBOOK.md` | David |
| KI-3 | Staff provisioning for the executive/assistant needs approved role definitions (AUDITOR/MARKETING/OPERATIONS) | Invitations naming an unapproved role are refused | SP-1…SP-4 in `ADMIN_A2_DECISIONS.md` | David |
| KI-4 | T1–T12 list was reconstructed (original prompt text not stored) | Possible mismatch with David's original intent | David confirms or corrects each row | David |
| KI-5 | Credential file cleanup on SSD/Windows is best-effort (shadow copies, wear levelling) | Residual copies on the operator disk | Short invitation life, single-use token, PIN, reissue voids credentials; BitLocker required | Operator |
| KI-6 | Windows `icacls` path is unit-tested (parsing, refusal) but was not executed on a real Windows host in this sandbox | ACL behaviour on unusual locales/domains | Run the §5 verification of the Windows runbook on the operator workstation once before first use (with a test invitation in staging) | Operator |
| KI-7 | Redeploying the A1 image on the A2 schema was not rehearsed | Rollback by image swap is unproven | Use the A2 build with flags off (behaves like A1), or `ADMIN_A2_ROLLBACK.sql` before any A2 state | Platform |
| KI-8 | The 2 individual-KYC DB integration specs are opt-in (skipped in the default suite) and refuse non-owner roles | Not part of the default restricted run | Run separately as owner and as `starfetch_app` by `scripts/kyc-integration-restricted.sh` (4/4 each, evidence 08) | Backend |
| KI-9 | Legacy investor `verification-documents` 200-empty response (A1 T5 finding) | Investor API behaviour, not admin | Separate investor PR | David |
| KI-10 | Lint: the repository-wide lint baseline has pre-existing warnings outside admin (13 at A1-hardened); the admin module, CLI and A2 tests lint clean | None for A2 | Track separately | Backend |
| KI-11 | No staff-portal corporate/individual KYC review endpoints yet | Admin `kyc`/`documents` sections stay placeholders | A3 (CK-1…CK-5) | David |
| KI-12 | The sandbox runs PostgreSQL 17; production is Neon (PostgreSQL version per project). Privilege SQL uses only standard catalog features | Low | Run VERIFY/NEGATIVE on a Neon branch before production (upgrade runbook step 2) | DBA |
| KI-13 | Neon Console-created roles inherit `neon_superuser`; the grant script refuses them | Deployment stops until roles are created with SQL | `ADMIN_A2_DB_PRIVILEGES_RUNBOOK.md` §1.1 | DBA |
| KI-14 | Native add-ons are ABI-specific: running Node 20 against a `node_modules` installed by Node 24 segfaulted (exit 139) in the sandbox | Crash at start if build and runtime Node majors differ | Build (`npm ci`) and run with the **same** Node major (24) in CI, Vercel and on the operator workstation | Platform |
