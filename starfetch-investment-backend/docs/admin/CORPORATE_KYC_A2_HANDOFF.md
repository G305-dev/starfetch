# Corporate KYC: Phase A2 Handoff (separate from the admin governance handoff)

**Scope statement:** Phase A2 made **no functional change** to corporate onboarding or corporate KYC. No corporate
endpoint, schema, validation rule, storage path or frontend file was modified. This document records what A2 *did*
touch that affects corporate KYC (dependency security, error contracts, database privileges), what was verified, and
what remains for A3. The frontend contract for corporate onboarding stays
`Starfetch_Corporate_Backend_Contract_Frontend_First_2026-11-18.md` and `Corporate-O2-Emmanuel-Handoff.md`.

## 1. Investor-facing corporate KYC endpoints (unchanged)

Prefix `/api/v1/corporate-accounts/{corporateAccountId}`, investor session (access token cookie) + corporate applicant
guard; mutations also need the investor CSRF cookie/header.

| Method / path | Limits | Notes |
|---|---|---|
| GET `kyc-documents` | 60/h per user | requirements + current documents |
| POST `kyc-documents/{category}` (multipart field `file`, optional `replacesDocumentId`) | 20/h per user; 1 file, ≤ **4 MiB**; categories `CERTIFICATE_OF_INCORPORATION`, `MEMART`, `TIN_CERTIFICATE` | `201`; content sniffed (PDF / JPEG / PNG), extension must match, active PDF content refused |
| POST `kyc-documents/{documentId}/view-authorization` | 30/h per user | short-lived view URL |
| POST `submission` (`Idempotency-Key` header) | 10/h per user | `201` |

## 2. Error contracts preserved through the A2 dependency upgrade

A2-13 pinned security fixes through `overrides` (multer 2.5.0, body-parser 1.20.9, express 4.22.3, qs 6.16.2,
file-type 21.3.4, lodash 4.18.1, cross-spawn 7.1.2). Newer multer renamed messages and added codes, which would otherwise
have produced `500`. `src/common/filters/multer-error.compat.ts` maps multer errors by `err.code` to the **exact** status
and message that clients received before:

| Situation | Response (unchanged) |
|---|---|
| file > 4 MiB | `413` (file too large) |
| extra file / unexpected field / too many parts / field too long / nesting | `400 VALIDATION_FAILED`-style client error, never `500` |
| unknown category, no file | `400 VALIDATION_FAILED` with the existing messages |
| malformed JSON body (non-multipart routes) | `400 MALFORMED_REQUEST_BODY` (new, approved: previously could be `500`) |
| JSON body > limit | `413 PAYLOAD_TOO_LARGE` (approved) |
| too many urlencoded parameters | `413 TOO_MANY_PARAMETERS` (approved) |
| unsupported charset | `415` |

The recognition is narrow (body-parser `type` + `status` pairs, multer `MulterError` + code); arbitrary `status` fields
on other errors are not trusted, and no internals are exposed. Evidence: `src/common/filters/upload-and-body-limits.compat.spec.ts`
and `src/common/security/*.spec.ts` (46/46), `evidence/deps/08_file-type_validator_after.txt`,
`evidence/deps/13_e2e_after_admin-a_and_corporate-kyc_verbose.log`.

## 3. Database privileges (A2-15) and corporate tables

The runtime role `starfetch_app` now has explicit, minimal grants on every corporate table (the investor tables had no
grants before). Corporate KYC services use locking reads, so some tables carry a single-column UPDATE grant purely to
allow `SELECT … FOR UPDATE` (see `ADMIN_A2_DB_PRIVILEGES_RUNBOOK.md` §4). The operator CLI role has **no** corporate or
investor access. Corporate O2–O4, profile recovery, draft bootstrap and KYC document specs pass with the app connected as
`starfetch_app` (full restricted run; `FINAL_REPORT.md`).

## 4. Admin portal sections `kyc` and `documents`

- The A1 permission catalogue defines `kyc.read`, `kyc.review`, `documents.read` (`kyc.read`: SUPER_ADMIN, OPERATIONS,
  COMPLIANCE, AUDITOR; `kyc.review`: OPERATIONS, COMPLIANCE; `documents.read`: all roles except MARKETING), but **no staff-portal endpoint for corporate KYC review exists yet**.
- The legacy staff route `/api/v1/staff/individual-kyc/documents` (investor-side `STAFF`/`ADMIN` user roles, not the
  admin portal session) is unchanged and is not wired to the admin portal.
- Frontend: keep the `kyc` and `documents` sections in their current placeholder/"coming soon" state. Do not call
  investor endpoints from the admin portal.

## 5. Decisions needed for A3 (corporate KYC review in the admin portal)

| # | Decision | Owner |
|---|---|---|
| CK-1 | Which roles review corporate KYC (COMPLIANCE only, or COMPLIANCE + OPERATIONS)? Is a second reviewer (maker-checker) required for approval/rejection? | David / Compliance |
| CK-2 | Document viewing for staff: short-lived signed URL via the BFF, watermarking, audit of every view | David |
| CK-3 | Rejection reasons catalogue and what the investor sees | Compliance + Emmanuel |
| CK-4 | Retention and deletion of rejected/replaced documents | Compliance |
| CK-5 | Whether AUDITOR may view document contents or only metadata | David |
