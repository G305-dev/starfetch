# Admin A3: Joint-Account Bank Source — Proposal (NOT IMPLEMENTED)

Status: **proposal for David / product / compliance. Nothing here ships in A3.** In A3 a joint account is readable,
gets a PENDING_ACTIVATION account from provisioning, and **cannot be activated**: its bank source is
`UNAVAILABLE / JOINT_BANK_SOURCE_NOT_SUPPORTED`, the database trigger's source match is `false` for JOINT, and
BANK_DETAILS_CHANGE / ACTIVATE show `JOINT_BANK_SOURCE_NOT_SUPPORTED`. A member's individual KYC bank details are
**never** used for the joint account (David's constraint).

## 1. The problem

A joint account (`joint_accounts`, ≤ 2 ACTIVE members, `membershipVersion` bumped by triggers on any member change) has
no bank-details record of its own. The investor app collects bank details only in the **individual** KYC flow and the
**corporate** profile. Using member A's individual details would let A redirect joint payouts to A alone without B's
consent, which is the risk this control exists for.

## 2. Narrow proposal

1. **A joint bank-details source owned by the joint account**, captured in the investor app (not by staff) by one
   member and **confirmed by every other ACTIVE member** in their own authenticated session:
   * new table `joint_account_bank_details` (encrypted with the existing KYC envelope scheme; bank name + last-4 shown,
     full number only in the envelope), `version`, `jointAccountId`, `membershipVersion` at capture,
     `proposedByUserId`, `status` DRAFT → AWAITING_CONFIRMATION → CONFIRMED / WITHDRAWN;
   * `joint_account_bank_confirmations (detailsId, memberUserId, confirmedAt)`, unique per member;
   * CONFIRMED only when every ACTIVE member at that `membershipVersion` has confirmed; any member change or edit
     invalidates it (new version, back to AWAITING_CONFIRMATION).
   * Optional, product decision: the account name must match the joint display name / both holders (checked by the
     existing verification provider, never mocked).
2. **Reader:** `KmsBankSourceReader` gets a JOINT branch returning `OK` only for a CONFIRMED record whose
   `membershipVersion` equals the current one; source identity = (record id, version, membershipVersion). Otherwise
   `INCOMPLETE` (awaiting confirmation) or `MISSING`.
3. **Activation trigger:** the JOINT source-match branch compares (record id, version) and the current
   `membershipVersion` exactly as INDIVIDUAL/CORPORATE compare their identity + version. Every member must also have
   APPROVED KYC (existing rule `JOINT_MEMBER_KYC_NOT_APPROVED`).
4. **Admin side:** unchanged flow. BANK_DETAILS_CHANGE adopts the CONFIRMED joint source; an independent verifier
   verifies it (3 people); activation is maker-checker. Suspension-before-change applies as for other accounts.
5. **No cross-use:** the reader never falls back to a member's individual source, and a test asserts it.

## 3. Open questions (need a decision before any build)

| # | Question | Default suggested |
|---|---|---|
| J-1 | Must the bank account be in both names, or may it be one member's account with the other's consent? | Both names, or explicit written consent captured as a confirmation |
| J-2 | Who may start a change? | Any ACTIVE member; all members must confirm |
| J-3 | What happens to an ACTIVE joint account when a member leaves? | Admin suspends (no automation), re-confirmation required |
| J-4 | Which verification evidence does the verifier need? | Bank letter or statement showing both names |
| J-5 | Investor-app scope (screens, notifications) | Joint team (Phase 3B) |

## 4. Effort and dependencies

Migration (2 tables + triggers + evidence guard), investor-app endpoints and screens, reader branch, trigger branch,
OpenAPI/handoff, e2e (capture, confirmation, membership change, cross-use refusal, activation). It depends on the joint
team's acceptance flow and a compliance decision on J-1/J-4. **Not part of the A3 correction.**
