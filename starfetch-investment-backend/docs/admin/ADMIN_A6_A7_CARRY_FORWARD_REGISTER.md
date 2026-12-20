# Admin A6 / A7 — carry-forward register

Status of this document: **FINAL CLOSEOUT CANDIDATE** (A6/A7 backend not yet reviewed or accepted; **not production ready**). It records every unresolved item that A6/A7 inherits
or introduces. **Nothing in this register is approved by implementation or by synthetic tests.** A6 completion means the safe
technical read scope is verified; it does not authorize real money movement. A7 completion means the controls exist; it does not
authorize sending.

Policy statuses below are copied from the code register `A4A5_POLICY_REGISTER` (`src/modules/admin/a4a5/a4a5.constants.ts`) and
`docs/admin/ADMIN_A4_A5_POLICY_REGISTER.md`. A6/A7 changes **no** policy status:

- APPROVED: POL-04, 05, 21, 22, 23, 24
- PRINCIPLE_APPROVED: POL-03, 06, 19, 27
- PENDING: POL-01, 02, 07, 08, 09, 10, 11, 12, 13, 14, 15, 16, 17, 18, 25, 26
- UNSUPPORTED: POL-20

Columns: **ID**, **blocker** (why it's open), **evidence** (where the current behaviour is shown), **owner**, **scope affected**,
**safe interim behaviour** (what the code does today), **next test / decision**.

## 1. Accounting structure — POL-01 / 02 / 10 / 12 / 13 / 17 (PENDING)

| ID | Blocker | Evidence | Owner | Scope | Safe interim behaviour | Next step |
|---|---|---|---|---|---|---|
| POL-01 | Chart of accounts not approved (proposed 1010/2010/2020/2990/5010; 2310/4010) | A4/A5 register; A6 trial balance lists the codes with names from `LEDGER_ACCOUNTS` | Finance | A6 trial balance labels; all postings | Codes are shown as proposals; trial balance is labelled `POSTED_JOURNALS_ONLY` | Finance approves categories; then a labelling-only change (no data migration) |
| POL-02 | Posting templates not approved | FL-02/03/05/06/16/18/22 | Finance | Every journal | Synthetic templates only under `ADMIN_A4A5_POLICY_MODE=synthetic-test-only` (never production) | Finance sign-off per template; FL tests already pin each journal shape |
| POL-10 | Interest expense treatment (5010) | FL-06, FL-22 | Finance | Maturity / interest settlement | Synthetic only | Decision + test of the 5010 line |
| POL-12 | Adjustment accounts / evidence (1010/2990) | FL-05 | Finance | Adjustments | Maker-checker, 1010/2990 only, synthetic | Approve accounts and evidence standard |
| POL-13 | Opening balances / legacy rows | A6-01 asserts `externalOpeningBalances: NOT_RECORDED`, range opening balances derived only from posted journals | Finance + Compliance | A6 trial balance, balances | **No assumed opening balance is ever created or migrated.** Legacy rows are read-only | Finance-approved migration process (DEC-2 #5) with verification of balances before any import |
| POL-17 | WHT payable 2310 / penalty income 4010 | FL-16 | Finance | Redemption / maturity with WHT | Synthetic only | Finance approves accounts |

## 2. Conventions — POL-03 (PRINCIPLE_APPROVED) / 08 (PENDING) / 19 (PRINCIPLE_APPROVED)

| ID | Blocker | Evidence | Owner | Scope | Safe interim behaviour | Next step |
|---|---|---|---|---|---|---|
| POL-03 | Tie-break, component rounding, cross-year 366 split, accrual convention still PENDING details | FL-22, FL-24 | Finance + Compliance | Interest figures | Principle implemented; production mode blocks figures needing the pending details | Finance confirms the details |
| POL-08 | Business date, time zone, cut-off, holidays | A6-03 (due state on the UTC date); A6 trial balance uses the **database** clock's UTC date | Finance | A6 obligation due state, trial-balance day boundaries, A7 schedules (UTC `Z` only) | UTC calendar dates; no holiday adjustment; `gracePolicy: null` in obligations | Decide WAT business date + holiday calendar; then a due-state test across 23:00–01:00 WAT |
| POL-19 | Periodic schedules under approved terms only | FL-22 | Finance | Interest periods, A6 obligations (`INTEREST_PAYMENT`) | Implemented in principle | Unchanged |

## 3. Settlement evidence — POL-06 (PRINCIPLE_APPROVED) / 07 / 11 (PENDING)

| ID | Blocker | Evidence | Owner | Scope | Safe interim behaviour | Next step |
|---|---|---|---|---|---|---|
| POL-06 | Evidence format / retention / attestors | FL-03, FL-04 | Finance + Operations | Settlements, reconciliation reads | Exact matching; mismatch → exception review | Evidence standard + retention period |
| POL-07 | Partial / excess deposit allocation | FL-04 | Finance | Reconciliation | **No auto-allocation**; mismatch is an exception | Decision (DEC-2 #4 confirms review, not allocation) |
| POL-11 | Statement source / format | FL-04 | Finance + Operations | Statement import history reads | Synthetic JSON lines | Real format + parser tests |

## 4. People — POL-09 / 15 (PENDING) / 27 (PRINCIPLE_APPROVED)

| ID | Blocker | Evidence | Owner | Scope | Safe interim behaviour | Next step |
|---|---|---|---|---|---|---|
| POL-09 | Permission keys not approved, incl. `money-flows.verify` | FL-21, FL-26 | Finance + Compliance | All money actions; A7 keys (`notifications.*`, `campaigns.*`, `settings.change.approve`) | `money-flows.verify` **ungranted**. A7 keys exist only in the A1 catalogue and in UNAPPROVED baseline role definitions; migration 29 grants nothing | Approve role definitions through the A2 flow |
| POL-15 | Staffing: three distinct eligible people per sensitive money flow (four recommended) | FL-26 | Operations | Money actions; A7 maker ≠ checker | Engine enforces independence; nothing proceeds without enough people | Confirm staffing |
| POL-27 | Action-to-three-person mapping sign-off | FL-21, FL-26 | Management + Operations | Six three-person actions | Enforced in service + DB | Sign-off. **David and Emmanuel being Super Admins does not replace the independent initiator, verifier and approver.** |

## 5. Tax, consent, joint, valuation — POL-16 / 26 / 18 / 25 / 14 / 20

| ID | Status | Blocker | Safe interim behaviour | Next step |
|---|---|---|---|---|
| POL-16 | PENDING | WHT applicability / exemptions / deduction point / reporting | Synthetic WHT only; production mode blocks taxed actions (FL-19) | Finance + Compliance decision |
| POL-26 | PENDING | WHT payable reconciliation and remittance | **Not implemented**; nothing is remitted | Design in `ADMIN_A4_A5_FINANCE_COMPLIANCE_APPROVAL_MATRIX.md` §3 |
| POL-18 | PENDING | Rollover consent evidence standard | Placeholder methods; rollover options default to none | Compliance standard |
| POL-25 | PENDING | Redemption after already-paid periodic interest | **Blocked in every mode** (`PAID_INTEREST_PENALTY_POLICY_PENDING`) | Decision |
| POL-14 | PENDING | JOINT activation / joint bank source | JOINT blocked (A3 `JOINT_BANK_SOURCE_NOT_SUPPORTED`) | `ADMIN_A3_JOINT_BANK_SOURCE_PROPOSAL.md` |
| POL-20 | UNSUPPORTED | DPM / NDPM valuation and returns | FIXED_NOTE only; no computed return shown | Out of scope |

## 6. A7-specific decisions

| ID | Blocker | Evidence | Owner | Safe interim behaviour | Next step |
|---|---|---|---|---|---|
| D-37 | Marketing consent + unsubscribe standard unresolved | NT-02, NT-09 | Compliance | `D37_CONSENT_STANDARD_APPROVED = false` (code constant). Marketing delivery stays BLOCKED even with `MARKETING_DELIVERY_ENABLED=approved-v1`; campaign publish → 422 `MARKETING_DELIVERY_BLOCKED`; the DB guard refuses GRANTED consent; the worker never fans out campaigns | Compliance standard → code release + new custody guard (it is not configuration) |
| A7-RET | Notification retention / purge | — | Compliance + Operations | Nothing is deleted; no scheduled cleanup | Approved retention rule |
| A7-REM | Maturity reminders | `parseSettings` refuses a non-null `maturityReminderLeadDays` | Operations | Not implemented | Requires POL-08 business date |
| A7-SCHED | Dispatch scheduler | `.github/workflows/admin-a7-notification-dispatch.yml` | Operations | Disabled: schedule needs repo variable `A7_NOTIFICATION_DISPATCH_SCHEDULE_ENABLED=true`, protected environment, `NOTIFICATION_DISPATCH_ENABLED=approved-v1`, and the checkout ref still points at the pre-A7 base (fails closed) | Release gate G-A7-3 |
| A7-SMTP | SMTP acceptance ≠ delivery | NT-02, NT-04, NT-05 | Operations | Strongest e-mail state is ACCEPTED; ambiguous outcomes are UNCERTAIN and never retried automatically | Provider delivery receipts are out of scope |

## 7. Limited non-financial A4/A5 release

If a limited non-financial A4/A5 release (for example products read-only) is pursued later, it must be **its own reviewed,
deny-first capability rollout**, with its own flag and tests. It must not be done by switching on the existing full financial
gates (`ADMIN_PRODUCTS_INVESTMENTS_ENABLED`, `ADMIN_FINANCIAL_LEDGER_ENABLED`). No new financial activation policy is implemented in
A6/A7.

## 8. Original A0 Phase A5 — staff KYC / Compliance integration (DEFERRED)

Current state (unchanged by A6/A7). These authorizers deny every staff review today:

- `DenyAllIndividualKycDocumentReviewAuthorizer` (`src/modules/individual-kyc/individual-kyc-document-review-authorizer.ts`)
- `DenyAllCorporateStaffReviewAuthorizer` (`src/modules/corporate-onboarding/services/corporate-staff-review-authorizer.ts`)
- `DenyAllVerificationRulesetAuthoringAuthorizer`, `DenyAllVerificationRulesetBindingAuthorizer` (`src/modules/verification-rulesets/security/`)

Joint review currently has no staff authorizer; joint KYC follows the investor-side flows only.

Dependencies for the follow-on KYC milestone:

1. Actor linkage: staff reviewer = `staff_accounts.id` with signed A2 authz evidence. Never an investor user id.
2. Independent final decision: maker ≠ checker through the A2 Approval Center, for approve and reject.
3. Permission keys `kyc.*` approved via POL-09; staffing via POL-15.
4. Document access stays behind the existing protections (signed URLs, access-history audit).
5. Test plan: deny-by-default regression tests, an authorizer swap behind its own flag, and an end-to-end review with three synthetic staff.

**Do not replace DenyAll with a permissive authorizer in A6/A7.** Existing KYC submissions, document protections, provider
workflows and investor auth are unchanged.

## 9. A8 dependencies

A8 (reports) is not scheduled. A7 provides no report jobs. A8 will need:

- the A6 trial balance / balance projection reads, which are synchronous and bounded (range ≤ 731 days);
- a separate worker role if reports run in the background (do not reuse `starfetch_notification_worker`);
- POL-08 (business date) for period reports;
- retention rules (A7-RET).

## 10. External policy decision vs implementation completion

**Implementation complete** (nothing further is needed in code for the scoped behaviour; evidence: unit, restricted e2e,
rehearsal, compat):

- A6 reads: trial balance (range ≤ 731 days), account balances, obligations. Read-only, behind the existing A4/A5 gates.
- A7 controls: templates and versions, settings versions, manual notifications, maker-checker approvals, the outbox, the bounded
  worker with its dedicated role, the investor inbox, campaigns up to the D-37 block, custody guards, negative SQL and migration 29
  with its abort and failed-deploy recovery.
- Contract artifacts: OpenAPI `0.6.0-a6a7`, 95 fixtures, the changelog and the handoff.

**External decisions** (cannot be closed by implementation; owner in brackets):

| Item | Decision needed | Gate it blocks |
|---|---|---|
| POL-01, 02, 10, 12, 13, 17 | Chart of accounts, posting templates, account treatments, opening balances [Finance] | Real postings; A6 labels stay proposals |
| POL-03 (details), 08, 16, 18, 25, 26 | Conventions, business date, WHT, rollover consent, paid-interest redemption, WHT remittance [Finance + Compliance] | Taxed / dated money actions; A7-REM |
| POL-06, 07, 11 | Settlement evidence standard, allocation, statement format [Finance + Operations] | Real reconciliation |
| POL-09 | Permission keys, incl. `notifications.*`, `campaigns.*` [Finance + Compliance] | G-A7-1 |
| POL-15, POL-27 | Staffing with three independent people per money flow; action mapping sign-off [Operations + Management] | Money flows; A7 maker ≠ checker in practice |
| POL-14, POL-20 | JOINT bank source; DPM / NDPM [Compliance / out of scope] | JOINT, valuation |
| D-37 | Marketing consent and unsubscribe standard [Compliance] | G-A7-4 (also needs a code release) |
| A7-RET, A7-SCHED, A7-SMTP | Retention rule; scheduler enablement; provider receipts [Compliance + Operations] | Purge; G-A7-3 |
| Staff KYC (§8) | Reviewer authorization model [Compliance] | Follow-on KYC milestone |

**Implementation still to do later** (deliberately out of scope here): WHT remittance (POL-26), maturity reminders (A7-REM,
after POL-08), the staff KYC authorizers (§8), A8 reports (§9), and the code release flipping `D37_CONSENT_STANDARD_APPROVED`
once D-37 is decided.
