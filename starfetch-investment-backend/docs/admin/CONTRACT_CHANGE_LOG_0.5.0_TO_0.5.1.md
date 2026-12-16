# A4/A5 contract change log: 0.5.0-a4a5 → 0.5.1-a4a5 (acceptance erratum)

0.5.1 is an **additive erratum** of 0.5.0. There is no change to any path, operation, request or response schema, enum,
blocker, status code, permission, policy-register entry, worked example or action-matrix row. A machine diff is in
`OPENAPI_DIFF_0.5.0_TO_0.5.1.txt`: only `info.title`, `info.version` and `info.description` differ. The 0.5.0 package and its
checksum are kept unchanged as history.

## ER-1 Fixtures regenerated from coherent per-resource flows (acceptance item 1)

The 0.4.0 / 0.5.0 fixtures were schema-valid, but several values were inherited from another resource. `inv_partial` was built as
`{**inv_detail}`. Corrected:

| Fixture | 0.5.0 value | 0.5.1 value |
|---|---|---|
| `getInvestment.200.partially-redeemed` | `funding.amountMinor` 25,000,000 (inherited from SFV-…301) on a 40,000,000 booking; term TERM1 v1 at 1250 bps while its quotes use TERM3 at 1200 bps; SFV-…301's booking journal JRN2; T0–T2 history while the redemption is on 2027-03-12; maturity expected return on the wrong rate | Its own scenario: product SFP-…203, term TERM3 v1 (1200 bps, synthetic calculation and WHT codes, hash `c…c`). Cash-funded: original / requested / booked 40,000,000, **funding = CONSUMED reservation of 40,000,000** (historical), redeemed 10,000,000, outstanding / current value 30,000,000. Own reservation, booking journal and approvals. History: created 1 Dec, approved, funded and booked 2 Dec 2026, partially redeemed 12 Mar 2027 (day 100), version 5. Maturity 30,000,000 / expected 1,795,068 |
| `getRedemptionQuote.200.*` | `quotedAt` 2026-12-02 for value dates in 2027 | `quotedAt` on the quote's `valueDate` |
| `getRedemptionQuote.200.half-up` | `SIMPLE_ACT365_HALFUP_V2` on TERM3 (a synthetic floor term) | Own investment SFV-…306 and term (hash `9…9`) |
| `getRedemptionQuote.200.production-blocked` | `SIMPLE_ACT365_FLOOR_V1` / `WHT_10PCT_V1` on TERM3 | Own investment SFV-…307 and term (hash `8…8`). The legacy-policy example is kept |
| `requestInvestmentChange.202.redemption-partial` | product SFP-…201; created 2026-12-02 | product SFP-…203; created on the value date 2027-03-12 |
| `getRolloverQuote.200`, `requestInvestmentChange.202.rollover`, `getMaturity.200.settled-with-wht` (SFV-…301) | `whtPolicyCode` `SYNTHETIC_WHT_10PCT_GROSS`; `quotedAt` 2026-12-02 | The term's code `WHT_10PCT_V1` / `PENDING_CONFIRMATION` (the runtime always shows the term's code; synthetic mode applies it at its synthetic base). Same figures. `quotedAt` on the due date |
| `getRolloverQuote.200.custom-partial`, `requestInvestmentChange.202.rollover-custom` | Source principal 1,000,000 on the 25,000,000 investment SFV-…301; HALF_UP target on term id U(214), which is a FLOOR term elsewhere; option not offered by the term | The DEC-2 #2 rule applied to SFV-…301: roll 15,000,000 of 25,000,000; 10,000,000 + 1,402,398 net interest = 11,402,398 to investor cash. Target = term v3 (FLOOR), expected 934,931. Term versions list `CUSTOM_PARTIAL_PRINCIPAL`. The worked example `policy050.customPartialRollover` is unchanged |
| `getTransaction.200.withdrawal-pending-settlement` | History copied from the deposit, including the deposit's approval id, before the deposit was posted | Own history (created 11:00, approved 11:30 with its own approval id) |
| `createTransaction.201`, `createInvestment.201`, `getInvestment.200.draft-blocked`, `createProduct.201` | Version 1 with `updatedAt` T1 / T2 | `updatedAt` = `createdAt` |
| `createProduct.201` request | Omitted redemption / rollover / WHT term fields that the response shows | The body sends every term field the response echoes |
| Approval responses (202) | `createdAt` 2026-12-02 08:15 for every request, including redemptions, rollovers and settlements valued in 2027 | Each request's own instant; `expiresAt` = `createdAt` + 7 days. Requests where 2 Dec 08:15 was already their own instant, such as the ledger adjustment, keep it |
| `verifyMoneyFlow.201` | `verifiedAt` 2026-12-02 08:15, the generic request instant, months before the interest period it settles fell due | After its own request (request 2027-07-02 08:30, verified 09:00) |
| SFV-…301 | Approved and funded at the same instant as the deposit posting | Approved 09:30, funded 10:45 (after the deposit was posted at 10:30), booked 2 Dec 08:15 |

**New fixture `getInvestment.200.rollover-funded`.** This is the investment created by SFV-…301's PRINCIPAL_PLUS_NET_INTEREST rollover:
- `funding: null` and `booking: null`, because the principal came from the rollover journal;
- `rolledOverFromInvestmentId` set and `rollover.role` SUCCESSOR;
- version 1 and an empty history;
- start date = the rollover value date, and the schedule is the rollover quote's target.

The nullable `funding` is preserved, and no validator was weakened.

**Semantic validation (new), beyond JSON Schema.**
- `docs/admin/tools/a4a5_fixture_semantics.py` runs in the generator before anything is written; `check-a4a5-fixture-semantics.py` runs it on a written directory.
- `src/modules/admin/a4a5/admin-a4a5-fixture-semantics.spec.ts` re-derives every figure with the **runtime** library (`termInterest`, `redemptionFigures`, `rolloverFigures`). It also proves that 17 seeded defects are refused, including the 0.5.0 `inv_partial` defect.

The rules cover:
- **cash funding:** funding is the original consumed reservation, and the start date is the booking date;
- **rollover funding:** funding and booking are null, and the investment equals the executed quote;
- **partial and repeated redemption:** figures, the outstanding chain, and the remaining return after each redemption;
- **money equations;**
- **chronology and versions:** version = history rows, and created/updated = first/last row;
- **bindings:** one term version id has one content; a quote carries its investment's term, versions and outstanding amount; a request carries the quote it presents.

Results:

| Fixture bundle | Python rules | TypeScript spec |
|---|---|---|
| 0.5.0 | 36 problems | 31 problems |
| 0.5.1 | 0 | 0 |

**Fixture files touched (30 of 80 files incl. `index.json`; the other files are byte-identical to 0.5.0):**

- changed: `createInvestment.201.json`
- changed: `createProduct.201.json`
- changed: `createTransaction.201.json`
- changed: `getInvestment.200.draft-blocked.json`
- changed: `getInvestment.200.json`
- changed: `getInvestment.200.partially-redeemed.json`
- added: `getInvestment.200.rollover-funded.json`
- changed: `getMaturity.200.settled-with-wht.json`
- changed: `getMoneyFlowVerification.200.verified.json`
- changed: `getProduct.200.json`
- changed: `getRedemptionQuote.200.full.json`
- changed: `getRedemptionQuote.200.half-up.json`
- changed: `getRedemptionQuote.200.partial.json`
- changed: `getRedemptionQuote.200.production-blocked.json`
- changed: `getRedemptionQuote.200.repeated-partial.json`
- changed: `getRolloverQuote.200.custom-partial.json`
- changed: `getRolloverQuote.200.json`
- changed: `getTransaction.200.withdrawal-pending-settlement.json`
- changed: `index.json`
- changed: `requestInterestPaymentSettlement.202.json`
- changed: `requestInvestmentChange.202.json`
- changed: `requestInvestmentChange.202.redemption-partial.json`
- changed: `requestInvestmentChange.202.rollover-custom.json`
- changed: `requestInvestmentChange.202.rollover.json`
- changed: `requestMaturitySettlement.202.json`
- changed: `requestProductChange.202.json`
- changed: `requestReconciliationChange.202.json`
- changed: `requestTransactionChange.202.settle.json`
- changed: `updateProductDraft.200.json`
- changed: `verifyMoneyFlow.201.json`

## ER-2 Database binding of the booking / rollover schedule (acceptance item 2a, migration 28)

`20261217090000_admin_a4a5_schedule_binding` (sha256 `d175998bf1e8dd1a9b7a3d654c26966736a95e0f7f4686e26389e9767c3f7b0a`) is additive. Migrations 1–27 are byte-identical; 27 was published in 0.5.0, so it is not edited.

It adds two BEFORE triggers that recompute the maturity schedule from:
- the immutable term version;
- the executing approval's instant;
- for a rollover, the rollover record.

The recomputed schedule is:
- start date = UTC date of the approval;
- due date = start + tenor;
- the term's calculation policy;
- `expectedReturnMinor` = `a4a5_interest_minor`, covering ACT/365, ACT/360, ACT/366-leap, FLOOR / HALF_UP and the historical floor rule for NULL / legacy codes.

`bookedAt` must equal the booking approval's `executedAt`. A mismatch raises `SCHEDULE_TERMS_MISMATCH` (23514).

There is no API change, because the API computes these figures already. The difference is that a write which disagrees is now refused and nothing posts. Evidence:
- **0.5.0 schema:** all 16 tampered cases (9 booking, 7 rollover) committed.
- **0.5.1 schema:** all 16 are refused by this trigger, and the same requests then succeed unaltered. This is FL-25, which includes leap-year and year-boundary cases and a SQL ≡ TypeScript sweep of 300 rows.

## ER-3 Three-person maker denial (acceptance item 2b): proven safe; no code change

FL-26 exercises each of the six three-person actions at the service and DB boundary:
- missing verification;
- self-verification;
- stale verification (version, hash or payload);
- the verifier acting as approver;
- the maker approving;
- authority-key and non-staff makers;
- single-authorizer mode;
- concurrent approvals.

Every case is denied with no journal and no approval mutation. The racing approvers produce exactly one execution.

The existing controls are sufficient:
- the m27 three-person trigger;
- the A2 approval guard and CHECK constraints;
- the service checks.

A2 emergency recovery (R-10 / IR-10 / IR-11) is unchanged and is green in the full restricted run.
