/**
 * Phase A4 (products, investment instructions, maturities) + Phase A5 (transactions, ledger, reconciliation) —
 * runtime constants. SINGLE SOURCE OF TRUTH for the approval actions, statuses, blockers (with deterministic English
 * labels), the pending-policy register, the proposed chart of accounts and the posting templates.
 *
 * docs/admin/tools/gen-a4a5-openapi.py reads the simple `KEY: 'value',` blocks of this file (BLOCKERS, BLOCKER_LABELS)
 * and src/modules/admin/a4a5/admin-a4a5-openapi-parity.spec.ts keeps the generated contract and these tables in
 * lock-step. Every action runs through the SAME A2 approval engine (admin_approval_requests, Approval Center, step-up,
 * idempotency, If-Match, maker-checker, audit, verifier evidence) — there is no second approval system.
 */

/** Feature names reported by 503 FEATURE_UNAVAILABLE {feature} and by GET /governance/capabilities. */
export const A4A5_FEATURES = {
  PRODUCTS_INVESTMENTS: 'PRODUCTS_INVESTMENTS',
  FINANCIAL_LEDGER: 'FINANCIAL_LEDGER',
} as const;
export type A4A5Feature = keyof typeof A4A5_FEATURES;

/** Environment gates (exactly `approved-v1` = on; anything else, including unset, = off). */
export const A4A5_FLAGS = {
  PRODUCTS_INVESTMENTS: 'ADMIN_PRODUCTS_INVESTMENTS_ENABLED',
  FINANCIAL_LEDGER: 'ADMIN_FINANCIAL_LEDGER_ENABLED',
} as const;

/**
 * Policy mode. Unset (production default) = only APPROVED register entries count; every action that depends on a
 * PENDING entry is BLOCKED (POLICY_NOT_CONFIGURED / PERMISSION_NOT_APPROVED). `synthetic-test-only` lets the PENDING
 * entries through for isolated synthetic environments; it is refused (treated as unset, logged) when NODE_ENV is
 * `production`. UNSUPPORTED entries stay blocked in every mode.
 */
export const A4A5_POLICY_MODE_ENV = 'ADMIN_A4A5_POLICY_MODE';
export const A4A5_POLICY_MODE_SYNTHETIC = 'synthetic-test-only';

/**
 * Policy / decision register. `APPROVED` = an explicit management decision recorded with its approval source (`source`);
 * `PENDING` = implemented with clearly synthetic or proposed values and BLOCKED in production until the named owner
 * approves it; `UNSUPPORTED` = deliberately not implemented, always blocked. An action is usable in production only when
 * EVERY register entry it depends on is APPROVED. `PRINCIPLE_APPROVED` = management approved the commercial principle
 * (source recorded) while the detailed policy and production authorization are still pending: it BLOCKS production exactly
 * like PENDING. DEC-1 (2026-12-15) and DEC-2 (management response, recorded 2026-12-15) approve only what each entry says:
 * no accounting, tax, compliance, operational or staffing detail is approved by them. Decision texts: A4A5_DECISIONS.
 */
export const A4A5_POLICY_REGISTER = {
  'POL-01': { status: 'PENDING', owner: 'Finance', source: '', title: 'Chart of accounts and account classification (proposed codes 1010/2010/2020/2990/5010; 2310/4010 proposed in POL-17). DEC-2 #5 agrees the PROCESS (Finance approves the categories and verifies balances before any migration); no account is approved yet.' },
  'POL-02': { status: 'PENDING', owner: 'Finance', source: '', title: 'Posting templates for deposit, withdrawal, investment booking, maturity settlement (with tax line), redemption, rollover, reversal.' },
  'POL-03': { status: 'PRINCIPLE_APPROVED', owner: 'Finance + Compliance', source: 'Management response DEC-2 (user instruction, STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md, recorded 2026-12-15)', title: 'Interest calculation: actual days, nearest-kobo rounding, default day basis 365, with selectable 360 and leap-year 366 options (DEC-2 #1). PENDING details: half-up tie-breaking (proposed), component rounding, the cross-year treatment of the 366 option (proposed: calendar-year segment split), accrual start/end convention.' },
  'POL-04': { status: 'APPROVED', owner: 'Management', source: 'Management commercial decision (user instruction 2026-12-15)', title: 'Early redemption allowed (full and partial) under approved terms: penalty = 30% of the accrued interest attributable to the redeemed principal only; never charged on principal; the remaining principal keeps its terms.' },
  'POL-05': { status: 'APPROVED', owner: 'Management', source: 'Management commercial decision (user instruction 2026-12-15); extended by Management response DEC-2 (user instruction, STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md, recorded 2026-12-15)', title: 'Rollover allowed under approved terms with recorded, verifiable investor consent for the exact target term version; never automatic. Options: principal only, principal plus net interest (DEC-1) and a custom part of the principal with the rest paid to investor cash (DEC-2 #2).' },
  'POL-06': { status: 'PRINCIPLE_APPROVED', owner: 'Finance + Operations', source: 'Management response DEC-2 (user instruction, STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md, recorded 2026-12-15)', title: 'Verified payments and reconciliation; incorrect payments are flagged for review (DEC-2 #4). PENDING details: settlement evidence format, retention, who may attest a payer/payee match.' },
  'POL-07': { status: 'PENDING', owner: 'Finance', source: '', title: 'Partial / excess deposit allocation. DEC-2 #4 confirms exception review only: exact amount matching stays; a mismatch blocks settlement and is handled by FAILED + review + a new exact draft.' },
  'POL-08': { status: 'PENDING', owner: 'Finance', source: '', title: 'Business date, time zone, cut-off and holiday convention for value dates and maturity due dates (synthetic: UTC calendar date).' },
  'POL-09': { status: 'PENDING', owner: 'Finance + Compliance', source: '', title: 'Proposed permission keys products.deactivate.request, transactions.settle.request, maturities.settlement.request and money-flows.verify (0.5.0 independent verifier).' },
  'POL-10': { status: 'PENDING', owner: 'Finance', source: '', title: 'Accounting treatment and funding of investment interest (proposed expense account 5010).' },
  'POL-11': { status: 'PENDING', owner: 'Finance + Operations', source: '', title: 'Bank statement source, format and retention (synthetic JSON lines only).' },
  'POL-12': { status: 'PENDING', owner: 'Finance', source: '', title: 'Manual adjustments: allowed accounts (proposed: 1010 and 2990 only) and evidence.' },
  'POL-13': { status: 'PENDING', owner: 'Finance + Compliance', source: '', title: 'Opening balances and legacy portfolio/transaction rows: none are migrated; legacy rows stay read-only. DEC-2 #5: Finance verifies balances before any migration (process agreed, no balance approved).' },
  'POL-14': { status: 'PENDING', owner: 'Compliance', source: '', title: 'JOINT account eligibility. DEC-2 #7 confirms joint activation stays restricted until Compliance confirms bank ownership / signing requirements (A3 joint activation blocked; JOINT_ACCOUNT_NOT_SUPPORTED).' },
  'POL-15': { status: 'PENDING', owner: 'Operations', source: '', title: 'Staffing: enough distinct eligible people for every function (initiator, verifier, approver; see POL-27). Not confirmed: no named eligible staff and no sign-off recorded.' },
  'POL-16': { status: 'PENDING', owner: 'Finance + Compliance', source: '', title: 'Withholding tax: 10% rate as instructed by management; taxable base = gross attributable interest BEFORE any early-redemption penalty (DEC-2 #3, Management response DEC-2 (user instruction, STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md, recorded 2026-12-15)). Applicability / exemptions by investor and product, deduction point, reporting and remittance are NOT confirmed: TAX_POLICY_NOT_CONFIRMED in production.' },
  'POL-17': { status: 'PENDING', owner: 'Finance', source: '', title: 'Proposed accounts 2310 Withholding tax payable and 4010 Early redemption penalty income, and their use in the redemption / rollover / maturity templates.' },
  'POL-18': { status: 'PENDING', owner: 'Compliance + Operations', source: '', title: 'Rollover consent evidence standard (accepted methods, retention, who may capture / verify) and which rollover options (principal only / principal plus net interest) each product offers.' },
  'POL-19': { status: 'PRINCIPLE_APPROVED', owner: 'Finance', source: 'Management response DEC-2 (user instruction, STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md, recorded 2026-12-15)', title: 'Periodic interest: monthly and quarterly payment where the approved terms say so (DEC-2 #1). Implemented: schedules, cumulative-rounded period accrual, independently authorized settlement to investor cash. PENDING details: business-day / holiday adjustment of due dates (POL-08), confirmation of the month-end and short-final-period conventions.' },
  'POL-20': { status: 'UNSUPPORTED', owner: 'Finance + Compliance', source: '', title: 'DPM / NDPM redemption, rollover and returns: valuation-based, never a guaranteed or computed return; not implemented.' },
  'POL-21': { status: 'APPROVED', owner: 'Management', source: 'Management commercial decision (user instruction 2026-12-15)', title: 'Fixed-income products use SIMPLE interest on principal (no compounding), computed by the backend in integer minor units.' },
  'POL-22': { status: 'APPROVED', owner: 'Management', source: 'Management commercial decision (user instruction 2026-12-15)', title: 'Interest is paid at maturity by default; any other payment frequency only under approved terms (see POL-19).' },
  'POL-23': { status: 'APPROVED', owner: 'Management', source: 'Management commercial decision (user instruction 2026-12-15)', title: 'Rate, tenor, limits, eligible account types, redemption and rollover options are configurable per immutable, maker-checker approved term version.' },
  'POL-24': { status: 'APPROVED', owner: 'Management', source: 'Management commercial decision (user instruction 2026-12-15)', title: 'Independent verification and maker-checker are preserved for every financial action (no self-approval, no Super Admin bypass).' },
  'POL-25': { status: 'PENDING', owner: 'Finance + Compliance', source: '', title: 'Early redemption after periodic interest was already paid: whether and how the 30% penalty applies to interest already paid (no silent claw-back, no principal deduction, no double payment). Until decided the combination is BLOCKED in every mode (PAID_INTEREST_PENALTY_POLICY_PENDING).' },
  'POL-26': { status: 'PENDING', owner: 'Finance + Compliance', source: '', title: 'WHT payable (2310) liability reconciliation and remittance: period, evidence, approval and filing. Design only; no remittance is implemented, nothing is remitted automatically.' },
  'POL-27': { status: 'PRINCIPLE_APPROVED', owner: 'Management + Operations', source: 'Management response DEC-2 (user instruction, STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md, recorded 2026-12-15)', title: 'Three distinct functions for sensitive money movement: initiator (prepares), verifier (independently checks evidence and figures), approver (final authorization) (DEC-2 #6). Enforced in code (service + database) for redemption, rollover, maturity settlement, periodic interest settlement, transaction reversal and ledger adjustment. PENDING: confirmation of the mapping, eligible staff and sign-off.' },
} as const;
export type PolicyId = keyof typeof A4A5_POLICY_REGISTER;

/**
 * Release-policy activation (operational closeout). A policy that is APPROVED in code is usable in production only when the
 * named owner's decision is recorded in a4a5_release_decisions (owner-written, immutable, versioned) with EXACTLY the effective
 * version and approved-value hash this release pins here. No pin = not activatable by this release. The six entries that were
 * APPROVED by recorded management decisions before this mechanism existed (DEC-1 / DEC-2 register baseline) are listed in
 * A4A5_REGISTER_BASELINE_APPROVED and keep their recorded source. Nothing here can be set by a client, a header or a flag.
 */
export const A4A5_REGISTER_BASELINE_APPROVED = ['POL-04', 'POL-05', 'POL-21', 'POL-22', 'POL-23', 'POL-24'] as const;
export const A4A5_RELEASE_PINS: Readonly<Partial<Record<string, { effectiveVersion: number; approvedValueSha256: string }>>> = {};
/**
 * Operational closeout implementation notes (the register entries above stay byte-identical; this records what now exists in
 * code — always blocked in production while the entry is PENDING).
 */
export const A4A5_POLICY_IMPLEMENTATION_NOTES: Readonly<Partial<Record<string, string>>> = {
  'POL-13': 'Read-only opening-state comparison (GET /finance/opening-state) and an offline dry-run tool; no seeding, no import. New financial operations stay blocked until Finance records a reconciled position.',
  'POL-26': 'WHT liability schedule, remittance batches (authorise / settle against a verified bank debit / cancel / compensating correction) and auditor reconciliation are implemented (migration 30) and BLOCKED in production until POL-26 and its dependencies are approved and released.',
};

/** Dated management decisions, verbatim scope (published as x-starfetch-decisions). An entry approves only what it says. */
export const A4A5_DECISIONS = [
  { id: 'DEC-1', recorded: '2026-12-15', source: 'Management commercial decision (user instruction 2026-12-15)', items: ['Configurable approved terms; simple interest', 'Interest at maturity by default; other frequencies only under approved terms', 'Early redemption, 30% penalty on the accrued interest attributable to the redeemed principal; partial redemption, penalty only on the redeemed portion', 'Rollover per approved terms plus recorded consent', '10% WHT subject to Finance / Compliance confirmation of applicability, base, timing and remittance', 'Independent verification and maker-checker preserved'] },
  { id: 'DEC-2', recorded: '2026-12-15', source: 'Management response DEC-2 (user instruction, STARFETCH_A4_A5_BACKEND_FINAL_POLICY_PROMPT.md, recorded 2026-12-15)', items: ['1. Actual-days calculation with nearest-kobo rounding and maturity by default, monthly / quarterly where approved; also 360-day and 366-day (leap year) options; default 365', '2. Existing rollover options accepted; also a different amount (part of principal) so clients may receive interest plus part of principal', '3. WHT before penalty', '4. Verified payments and reconciliation, flag incorrect payments for review: confirmed', '5. Finance approves accounting categories and verifies balances before migration: OK', '6. Number of users by responsibility: initiator, verifier and approver', '7. Joint activation restricted until Compliance confirms bank ownership / signing requirements: accepted'] },
] as const;

/** Proposed narrow permission keys (A4/A5 gaps). Seeded as catalogue keys; not in any role baseline; PERMISSION_NOT_APPROVED until POL-09. */
export const A4A5_PROPOSED_PERMISSION_KEYS = ['products.deactivate.request', 'transactions.settle.request', 'maturities.settlement.request', 'money-flows.verify', 'finance.wht.prepare', 'finance.wht.approve'] as const;
/** Proposed keys that join the DB Super Admin forbidden list (financial execution path). */
export const A4A5_SUPER_ADMIN_FORBIDDEN_ADDITIONS = ['transactions.settle.request', 'maturities.settlement.request', 'money-flows.verify', 'finance.wht.prepare', 'finance.wht.approve'] as const;
/** Operational closeout (migration 30): the WHT remittance maker / checker keys (proposed, POL-09; in no role baseline). */
export const WHT_PREPARE_PERMISSION = 'finance.wht.prepare';
export const WHT_APPROVE_PERMISSION = 'finance.wht.approve';

export const A4A5_TARGET_TYPES = ['product', 'investment', 'investment_maturity', 'investment_interest_period', 'financial_transaction', 'reconciliation_item', 'ledger_currency', 'wht_remittance_batch'] as const;
export type A4A5TargetType = (typeof A4A5_TARGET_TYPES)[number];

/**
 * Approval actions. maker/checker = permission keys checked by the A2 engine (maker ≠ checker is enforced by the
 * engine and the DB); `independentOf` = earlier actors the checker must also differ from (INDEPENDENT_ACTOR_REQUIRED);
 * `feature` = the handler gate (A5_DEPENDENT actions need BOTH flags); `policies` = register entries the action
 * depends on; `route` = the change-requests route family; `availableActionKey` = key in the detail's availableActions.
 */
export const A4A5_APPROVAL_ACTIONS = {
  PRODUCT_APPROVE: { maker: 'products.draft', checker: 'products.approve', targetType: 'product', feature: 'A4', independentOf: [], policies: [], effect: 'Draft term version → APPROVED (immutable); product DRAFT → APPROVED.' },
  PRODUCT_PUBLISH: { maker: 'products.publish', checker: 'products.approve', targetType: 'product', feature: 'A4', independentOf: [], policies: [], effect: 'Product → PUBLISHED with publishedTermVersionId = an APPROVED term version.' },
  PRODUCT_DEACTIVATE: { maker: 'products.deactivate.request', checker: 'products.approve', targetType: 'product', feature: 'A4', independentOf: [], policies: ['POL-09'], effect: 'Product → DEACTIVATED (no new instructions; existing investments keep their term version).' },
  PRODUCT_TERMS_CHANGE: { maker: 'products.rate-change.request', checker: 'products.approve', targetType: 'product', feature: 'A4', independentOf: [], policies: [], effect: 'New APPROVED term version n+1 (not published; existing investments unchanged).' },
  INVESTMENT_APPROVE: { maker: 'investments.prepare', checker: 'investments.approve', targetType: 'investment', feature: 'A4', independentOf: [], policies: [], effect: 'DRAFT → FUNDING_PENDING (no money moves). JOINT accounts stay blocked (JOINT_ACCOUNT_NOT_SUPPORTED, POL-14).' },
  INVESTMENT_FUNDING_VERIFY: { maker: 'investments.prepare', checker: 'investments.funding.verify', targetType: 'investment', feature: 'A4_A5', independentOf: [], policies: ['POL-01'], effect: 'FUNDING_PENDING → FUNDED: reserves posted, available investor cash (one ACTIVE reservation per investment).' },
  INVESTMENT_FUNDING_RELEASE: { maker: 'investments.prepare', checker: 'investments.funding.verify', targetType: 'investment', feature: 'A4_A5', independentOf: [], policies: [], effect: 'FUNDED → FUNDING_RELEASED (terminal): the ACTIVE reservation is RELEASED (available cash restored). Controlled, audited resolution of a stranded reservation; posts nothing.' },
  INVESTMENT_BOOK: { maker: 'investments.prepare', checker: 'investments.book', targetType: 'investment', feature: 'A4_A5', independentOf: ['INVESTMENT_FUNDING_VERIFY'], policies: ['POL-01', 'POL-02'], effect: 'FUNDED → BOOKED: one balanced journal (DR 2010 / CR 2020), reservation consumed, maturity scheduled, holding projected.' },
  INVESTMENT_REDEMPTION: { maker: 'investments.redemption.request', checker: 'investments.redemption.approve', targetType: 'investment', feature: 'A4_A5', independentOf: [], policies: ['POL-01', 'POL-02', 'POL-03', 'POL-04', 'POL-08', 'POL-16', 'POL-17', 'POL-21', 'POL-27'], effect: 'Early FULL or PARTIAL redemption at the server quote: one journal REDEMPTION_SETTLED (DR 2020 principal, DR 5010 attributable interest, CR 4010 penalty, CR 2310 tax, CR 2010 net). PARTIAL keeps BOOKED with reduced outstanding principal; FULL → REDEEMED. No payout.' },
  INVESTMENT_ROLLOVER: { maker: 'investments.rollover.request', checker: 'investments.rollover.approve', targetType: 'investment', feature: 'A4_A5', independentOf: [], policies: ['POL-01', 'POL-02', 'POL-03', 'POL-05', 'POL-08', 'POL-16', 'POL-17', 'POL-18', 'POL-21', 'POL-27'], effect: 'At maturity, with recorded consent and an independent money-flow verification: source → ROLLED_OVER, new BOOKED investment on the consented term version (principal only, principal plus net interest, or a custom part of the principal); one journal ROLLOVER_SETTLED; whatever is not rolled over is credited to investor cash (2010). No bank payout.' },
  MATURITY_SETTLEMENT: { maker: 'maturities.settlement.request', checker: 'maturities.settlement.verify', targetType: 'investment_maturity', feature: 'A4_A5', independentOf: [], policies: ['POL-01', 'POL-02', 'POL-03', 'POL-08', 'POL-09', 'POL-10', 'POL-16', 'POL-17', 'POL-21', 'POL-22', 'POL-27'], effect: 'SCHEDULED → SETTLED, investment → MATURED: one journal (DR 2020 outstanding principal, DR 5010 interest, CR 2310 tax, CR 2010 net payable). No payout: paying out is a separate WITHDRAWAL.' },
  INTEREST_PAYMENT_SETTLEMENT: { maker: 'maturities.settlement.request', checker: 'maturities.settlement.verify', targetType: 'investment_interest_period', feature: 'A4_A5', independentOf: [], policies: ['POL-01', 'POL-02', 'POL-03', 'POL-08', 'POL-09', 'POL-10', 'POL-16', 'POL-17', 'POL-19', 'POL-21', 'POL-22', 'POL-27'], effect: 'A due periodic interest period (monthly / quarterly terms) → SETTLED, after an independent money-flow verification: one journal INTEREST_PAYMENT (DR 5010 interest, CR 2310 tax, CR 2010 net) credited to investor cash. No bank payout (a separate WITHDRAWAL), no compounding.' },
  TRANSACTION_APPROVE: { maker: 'transactions.prepare', checker: 'transactions.approve', targetType: 'financial_transaction', feature: 'A5', independentOf: [], policies: ['POL-01'], effect: 'DRAFT → AWAITING_SETTLEMENT (WITHDRAWAL: reserves available cash, binds the verified A3 bank record). Approval never credits or pays money.' },
  TRANSACTION_SETTLE: { maker: 'transactions.settle.request', checker: 'transactions.settle.verify', targetType: 'financial_transaction', feature: 'A5', independentOf: ['TRANSACTION_APPROVE'], policies: ['POL-01', 'POL-02', 'POL-06', 'POL-07', 'POL-09'], effect: 'AWAITING_SETTLEMENT → POSTED (settlement evidence verified + one balanced journal, atomically) or → FAILED (no journal, reservation released).' },
  TRANSACTION_REVERSE: { maker: 'transactions.reverse.request', checker: 'transactions.reverse.approve', targetType: 'financial_transaction', feature: 'A5', independentOf: [], policies: ['POL-01', 'POL-02', 'POL-27'], effect: 'POSTED → REVERSED: one mirror journal linked to the original (once); blocked when the funds were already used.' },
  RECONCILIATION_MATCH: { maker: 'finance.reconcile', checker: 'finance.reconcile.approve', targetType: 'reconciliation_item', feature: 'A5', independentOf: ['STATEMENT_IMPORT'], policies: ['POL-11'], effect: 'UNMATCHED/CANDIDATE → MATCHED to one POSTED transaction (exact amount, currency, direction, reference). Creates no money.' },
  RECONCILIATION_RESOLVE: { maker: 'finance.reconcile', checker: 'finance.reconcile.approve', targetType: 'reconciliation_item', feature: 'A5', independentOf: ['STATEMENT_IMPORT'], policies: ['POL-11'], effect: 'UNMATCHED/CANDIDATE/EXCEPTION → RESOLVED with a resolution code. Creates no money.' },
  LEDGER_ADJUSTMENT: { maker: 'finance.adjustment.request', checker: 'finance.approve', targetType: 'ledger_currency', feature: 'A5', independentOf: [], policies: ['POL-01', 'POL-12', 'POL-27'], effect: 'One balanced ADJUSTMENT journal between allowed accounts (1010, 2990). No balance overwrite; investor accounts cannot be adjusted.' },
  WHT_REMITTANCE_AUTHORIZE: { maker: 'finance.wht.prepare', checker: 'finance.wht.approve', targetType: 'wht_remittance_batch', feature: 'A5', independentOf: [], policies: ['POL-01', 'POL-02', 'POL-09', 'POL-16', 'POL-17', 'POL-26', 'POL-27'], effect: 'DRAFT → AUTHORIZED: the pinned schedule (allocations, amount, authority, period, policy) is authorised for payment. Posts NOTHING and moves no money; three distinct people.' },
  WHT_REMITTANCE_SETTLE: { maker: 'finance.wht.prepare', checker: 'transactions.settle.verify', targetType: 'wht_remittance_batch', feature: 'A5', independentOf: ['WHT_REMITTANCE_AUTHORIZE'], policies: ['POL-01', 'POL-02', 'POL-06', 'POL-09', 'POL-11', 'POL-26'], effect: 'AUTHORIZED → POSTED only against the verified bank DEBIT of exactly this remittance (journal WHT_REMITTANCE_POSTED: DR 2310 / CR the approved clearing account), or → FAILED (no journal; allocations released).' },
  WHT_REMITTANCE_CANCEL: { maker: 'finance.wht.prepare', checker: 'finance.wht.approve', targetType: 'wht_remittance_batch', feature: 'A5', independentOf: [], policies: [], effect: 'DRAFT / AUTHORIZED → CANCELLED (terminal): allocations released; posts nothing. No policy dependency (release path).' },
  WHT_REMITTANCE_CORRECTION: { maker: 'finance.wht.prepare', checker: 'finance.approve', targetType: 'wht_remittance_batch', feature: 'A5', independentOf: ['WHT_REMITTANCE_SETTLE'], policies: ['POL-01', 'POL-02', 'POL-09', 'POL-26', 'POL-27'], effect: 'POSTED → CORRECTED: one compensating mirror journal (DR clearing / CR 2310); the original journal stays immutable; allocations released; three distinct people.' },
} as const;
export type A4A5ApprovalAction = keyof typeof A4A5_APPROVAL_ACTIONS;
export const A4A5_APPROVAL_ACTION_NAMES = Object.keys(A4A5_APPROVAL_ACTIONS) as A4A5ApprovalAction[];
export function isA4A5Action(a: string): a is A4A5ApprovalAction {
  return Object.prototype.hasOwnProperty.call(A4A5_APPROVAL_ACTIONS, a);
}

/**
 * DEC-2 #6 / POL-27 — three distinct people (initiator ≠ verifier ≠ approver) for these money flows: the maker initiates, an
 * independent verifier records a money-flow verification (POST /money-flow-verifications, permission money-flows.verify,
 * step-up, bound to the request id + payloadHash + target version), and only then may a checker who is neither approve.
 * Enforced by the service (INDEPENDENT_VERIFICATION_REQUIRED / INDEPENDENT_ACTOR_REQUIRED) AND by the database
 * (money_flow_verifications guard + approval-request trigger). Deposits / withdrawals and bookings already require three
 * people in 0.4.0 (TRANSACTION_APPROVE → TRANSACTION_SETTLE, INVESTMENT_FUNDING_VERIFY → INVESTMENT_BOOK).
 */
export const A4A5_THREE_PERSON_ACTIONS = ['INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT', 'TRANSACTION_REVERSE', 'LEDGER_ADJUSTMENT', 'WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CORRECTION'] as const;
export type A4A5ThreePersonAction = (typeof A4A5_THREE_PERSON_ACTIONS)[number];
export function isThreePersonAction(a: string): a is A4A5ThreePersonAction {
  return (A4A5_THREE_PERSON_ACTIONS as readonly string[]).includes(a);
}
export const MONEY_FLOW_VERIFY_PERMISSION = 'money-flows.verify';
export const MONEY_FLOW_VERIFY_STEP_UP = { operation: 'finance.money-flow.verify', targetType: 'admin_approval_request' } as const;

/** Change-request action families per route. */
export const A4A5_ROUTE_ACTIONS = {
  product: ['PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE'],
  investment: ['INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER'],
  maturity: ['MATURITY_SETTLEMENT'],
  interest: ['INTEREST_PAYMENT_SETTLEMENT'],
  transaction: ['TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE'],
  reconciliation: ['RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE'],
  adjustment: ['LEDGER_ADJUSTMENT'],
  wht: ['WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_SETTLE', 'WHT_REMITTANCE_CANCEL', 'WHT_REMITTANCE_CORRECTION'],
} as const;

/**
 * Downstream dependencies (CC-13): an action that RESERVES money is blocked whenever an action needed to consume or release
 * that reservation is policy-blocked (its POLICY_NOT_CONFIGURED / PERMISSION_NOT_APPROVED blockers are added), so a
 * production policy gap can never strand investor cash. INVESTMENT_FUNDING_RELEASE has no policy dependency.
 */
export const A4A5_ACTION_DEPENDENCIES: Readonly<Partial<Record<string, readonly string[]>>> = {
  INVESTMENT_FUNDING_VERIFY: ['INVESTMENT_BOOK'],
  TRANSACTION_APPROVE: ['TRANSACTION_SETTLE'],
  // Operational closeout: an authorised remittance holds its allocations until it is settled (or cancelled, which has no
  // policy dependency), so authorisation is blocked whenever settlement is.
  WHT_REMITTANCE_AUTHORIZE: ['WHT_REMITTANCE_SETTLE'],
};
/**
 * Release (CC-13 inverse): the action that releases what an action reserves. Release actions carry NO policy dependency, so a
 * production policy gap can never strand money; the unit invariant checks policies(release) ⊆ policies(reserve).
 */
export const A4A5_RELEASE_ACTIONS: Readonly<Partial<Record<string, readonly string[]>>> = {
  INVESTMENT_FUNDING_VERIFY: ['INVESTMENT_FUNDING_RELEASE'],
  WHT_REMITTANCE_AUTHORIZE: ['WHT_REMITTANCE_CANCEL'],
};

/**
 * State machine (the ONLY transitions; enforced by the service under lock AND by the DB status-transition triggers).
 * `via` = an approval action, or DIRECT (a non-financial staging write) / SYSTEM (a side effect of another transition in the
 * same database transaction). A PARTIAL redemption keeps BOOKED (outstanding principal reduced, maturity rescheduled for the rest).
 */
export const A4A5_TRANSITIONS = [
  { subject: 'product', via: 'DIRECT', from: [], to: 'DRAFT', note: 'POST /products (products.draft)' },
  { subject: 'product', via: 'PRODUCT_APPROVE', from: ['DRAFT'], to: 'APPROVED', note: 'the DRAFT term version becomes APPROVED (immutable)' },
  { subject: 'product', via: 'PRODUCT_PUBLISH', from: ['APPROVED', 'PUBLISHED'], to: 'PUBLISHED', note: 'publishedTermVersionId := an APPROVED version' },
  { subject: 'product', via: 'PRODUCT_DEACTIVATE', from: ['APPROVED', 'PUBLISHED'], to: 'DEACTIVATED', note: 'terminal; existing investments keep their version' },
  { subject: 'product', via: 'PRODUCT_TERMS_CHANGE', from: ['APPROVED', 'PUBLISHED'], to: 'SAME', note: 'adds APPROVED term version n+1 (not published)' },
  { subject: 'term_version', via: 'DIRECT', from: [], to: 'DRAFT', note: 'created with the product; replaced by PATCH /draft while the product is DRAFT' },
  { subject: 'term_version', via: 'PRODUCT_APPROVE', from: ['DRAFT'], to: 'APPROVED', note: 'frozen: no column may change afterwards' },
  { subject: 'term_version', via: 'PRODUCT_TERMS_CHANGE', from: [], to: 'APPROVED', note: 'inserted directly as APPROVED version n+1' },
  { subject: 'investment', via: 'DIRECT', from: [], to: 'DRAFT', note: 'POST /investments (investments.prepare)' },
  { subject: 'investment', via: 'INVESTMENT_APPROVE', from: ['DRAFT'], to: 'FUNDING_PENDING', note: 'no money moves' },
  { subject: 'investment', via: 'INVESTMENT_FUNDING_VERIFY', from: ['FUNDING_PENDING'], to: 'FUNDED', note: 'ACTIVE reservation of posted available cash' },
  { subject: 'investment', via: 'INVESTMENT_FUNDING_RELEASE', from: ['FUNDED'], to: 'FUNDING_RELEASED', note: 'reservation RELEASED by the same approval; terminal; posts nothing' },
  { subject: 'investment', via: 'INVESTMENT_BOOK', from: ['FUNDED'], to: 'BOOKED', note: 'journal INVESTMENT_BOOKED; reservation CONSUMED; maturity SCHEDULED; holding projected' },
  { subject: 'investment', via: 'MATURITY_SETTLEMENT', from: ['BOOKED'], to: 'MATURED', note: 'journal MATURITY_SETTLED; holding projection closed' },
  { subject: 'investment', via: 'INVESTMENT_REDEMPTION', from: ['BOOKED'], to: 'BOOKED', note: 'PARTIAL: journal REDEMPTION_SETTLED; outstanding principal reduced; maturity principal and interest recomputed' },
  { subject: 'investment', via: 'INVESTMENT_REDEMPTION', from: ['BOOKED'], to: 'REDEEMED', note: 'FULL: journal REDEMPTION_SETTLED; terminal; maturity REDEEMED' },
  { subject: 'investment', via: 'INVESTMENT_ROLLOVER', from: ['BOOKED'], to: 'ROLLED_OVER', note: 'at maturity with consent: journal ROLLOVER_SETTLED; terminal; maturity ROLLED_OVER' },
  { subject: 'investment', via: 'INVESTMENT_ROLLOVER', from: [], to: 'BOOKED', note: 'the NEW investment of a rollover: new reference, consented term version, new maturity' },
  { subject: 'maturity', via: 'SYSTEM', from: [], to: 'SCHEDULED', note: 'created by INVESTMENT_BOOK' },
  { subject: 'maturity', via: 'MATURITY_SETTLEMENT', from: ['SCHEDULED'], to: 'SETTLED', note: 'principal + interest - tax credited to investor cash; no payout' },
  { subject: 'maturity', via: 'INVESTMENT_REDEMPTION', from: ['SCHEDULED'], to: 'SCHEDULED', note: 'PARTIAL: principal := outstanding, expected interest recomputed, version +1' },
  { subject: 'maturity', via: 'INVESTMENT_REDEMPTION', from: ['SCHEDULED'], to: 'REDEEMED', note: 'FULL redemption closes the schedule' },
  { subject: 'maturity', via: 'INVESTMENT_ROLLOVER', from: ['SCHEDULED'], to: 'ROLLED_OVER', note: 'interest and tax settled into the rollover journal' },
  { subject: 'maturity', via: 'INVESTMENT_ROLLOVER', from: [], to: 'SCHEDULED', note: 'schedule of the NEW investment' },
  { subject: 'interest_period', via: 'SYSTEM', from: [], to: 'SCHEDULED', note: 'interim periods created by INVESTMENT_BOOK / INVESTMENT_ROLLOVER for MONTHLY / QUARTERLY terms; the final period settles with the maturity' },
  { subject: 'interest_period', via: 'INTEREST_PAYMENT_SETTLEMENT', from: ['SCHEDULED'], to: 'SETTLED', note: 'due, previous periods settled, independently verified: journal INTEREST_PAYMENT; net interest credited to investor cash' },
  { subject: 'money_flow_verification', via: 'DIRECT', from: [], to: 'VERIFIED', note: 'POST /money-flow-verifications (money-flows.verify, step-up); insert-only; verifier ≠ initiator, later approver ≠ verifier' },
  { subject: 'transaction', via: 'DIRECT', from: [], to: 'DRAFT', note: 'POST /transactions (transactions.prepare)' },
  { subject: 'transaction', via: 'TRANSACTION_APPROVE', from: ['DRAFT'], to: 'AWAITING_SETTLEMENT', note: 'WITHDRAWAL: reservation ACTIVE + verified bank record bound' },
  { subject: 'transaction', via: 'TRANSACTION_SETTLE', from: ['AWAITING_SETTLEMENT'], to: 'POSTED', note: 'outcome SETTLED: evidence + one balanced journal, atomically' },
  { subject: 'transaction', via: 'TRANSACTION_SETTLE', from: ['AWAITING_SETTLEMENT'], to: 'FAILED', note: 'outcome FAILED: no journal; reservation RELEASED' },
  { subject: 'transaction', via: 'TRANSACTION_REVERSE', from: ['POSTED'], to: 'REVERSED', note: 'one mirror journal; the original stays immutable' },
  { subject: 'reconciliation_item', via: 'SYSTEM', from: [], to: 'UNMATCHED | CANDIDATE | EXCEPTION', note: 'created by POST /finance/statements' },
  { subject: 'reconciliation_item', via: 'RECONCILIATION_MATCH', from: ['UNMATCHED', 'CANDIDATE'], to: 'MATCHED', note: 'records agreement with a POSTED transaction; posts nothing' },
  { subject: 'reconciliation_item', via: 'RECONCILIATION_RESOLVE', from: ['UNMATCHED', 'CANDIDATE', 'EXCEPTION'], to: 'RESOLVED', note: 'resolution code; posts nothing' },
  { subject: 'statement', via: 'SYSTEM', from: ['IMPORTED'], to: 'RECONCILED', note: 'when its last open item is MATCHED or RESOLVED' },
  { subject: 'wht_remittance_batch', via: 'DIRECT', from: [], to: 'DRAFT', note: 'POST /finance/wht/remittance-batches (finance.wht.prepare): pins the schedule (allocations of posted 2310 credits, amount, authority, period, policy, hash)' },
  { subject: 'wht_remittance_batch', via: 'WHT_REMITTANCE_AUTHORIZE', from: ['DRAFT'], to: 'AUTHORIZED', note: 'three distinct people; posts nothing; moves no money' },
  { subject: 'wht_remittance_batch', via: 'WHT_REMITTANCE_SETTLE', from: ['AUTHORIZED'], to: 'POSTED', note: 'verified bank DEBIT of exactly this remittance: journal WHT_REMITTANCE_POSTED (DR 2310 / CR approved clearing)' },
  { subject: 'wht_remittance_batch', via: 'WHT_REMITTANCE_SETTLE', from: ['AUTHORIZED'], to: 'FAILED', note: 'no journal; allocations released (terminal)' },
  { subject: 'wht_remittance_batch', via: 'WHT_REMITTANCE_CANCEL', from: ['DRAFT', 'AUTHORIZED'], to: 'CANCELLED', note: 'no journal; allocations released (terminal); no policy dependency' },
  { subject: 'wht_remittance_batch', via: 'WHT_REMITTANCE_CORRECTION', from: ['POSTED'], to: 'CORRECTED', note: 'one compensating mirror journal (DR clearing / CR 2310); the original stays immutable; allocations released' },
] as const;

/** Operational closeout — WHT remittance vocabulary (mirrors the m30 CHECK constraints exactly). */
export const WHT_BATCH_STATUSES = ['DRAFT', 'AUTHORIZED', 'POSTED', 'FAILED', 'CANCELLED', 'CORRECTED'] as const;
export const WHT_SOURCE_TYPES = ['MATURITY_SETTLEMENT', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'INTEREST_PAYMENT'] as const;
export const WHT_CLASSIFICATIONS = { MATURITY_SETTLEMENT: 'INTEREST_AT_MATURITY', INVESTMENT_REDEMPTION: 'INTEREST_ON_EARLY_REDEMPTION', INVESTMENT_ROLLOVER: 'INTEREST_ON_ROLLOVER', INTEREST_PAYMENT: 'PERIODIC_INTEREST' } as const;
export const WHT_FAILURE_CODES = ['BANK_DEBIT_NOT_FOUND', 'PAYMENT_RETURNED', 'PAYMENT_REJECTED', 'OTHER'] as const;
export const WHT_CANCEL_REASONS = ['SCHEDULE_ERROR', 'POLICY_CHANGED', 'DUPLICATE_BATCH', 'OTHER'] as const;
export const WHT_CORRECTION_REASONS = ['PAYMENT_RETURNED_BY_BANK', 'REMITTED_IN_ERROR', 'AMOUNT_ERROR', 'OTHER'] as const;
/** Upper bound of allocations per batch (m30 CHECK). */
export const WHT_MAX_ALLOCATIONS = 10000;

export const SOLUTION_CODES = ['FIXED_NOTE', 'DISCRETIONARY_PORTFOLIO_MANAGEMENT', 'NON_DISCRETIONARY_PORTFOLIO_MANAGEMENT'] as const;
export const PRODUCT_STATUSES = ['DRAFT', 'APPROVED', 'PUBLISHED', 'DEACTIVATED'] as const;
export const TERM_STATUSES = ['DRAFT', 'APPROVED'] as const;
export const ELIGIBLE_ACCOUNT_TYPES = ['INDIVIDUAL', 'CORPORATE', 'JOINT'] as const;
export const INVESTMENT_STATUSES = ['DRAFT', 'FUNDING_PENDING', 'FUNDED', 'FUNDING_RELEASED', 'BOOKED', 'MATURED', 'REDEEMED', 'ROLLED_OVER'] as const;
/** Reason codes for INVESTMENT_FUNDING_RELEASE (why a funded instruction will not be booked). */
export const FUNDING_RELEASE_REASONS = ['PRODUCT_DEACTIVATED', 'ACCOUNT_NOT_TRANSACTABLE', 'INSTRUCTION_WITHDRAWN', 'BOOKING_BLOCKED', 'OTHER'] as const;
/** Reason codes for TRANSACTION_REVERSE and LEDGER_ADJUSTMENT. */
export const REVERSAL_REASONS = ['SETTLEMENT_ERROR', 'PAYMENT_RETURNED', 'DUPLICATE_POSTING', 'OTHER'] as const;
export const ADJUSTMENT_REASONS = ['BANK_CHARGE', 'BANK_ERROR', 'SUSPENSE_CLEARING', 'OTHER'] as const;
export const VALUATION_STATUSES = ['UNAVAILABLE', 'BOOK_VALUE_PRINCIPAL', 'SETTLED'] as const;
export const MATURITY_STATUSES = ['SCHEDULED', 'SETTLED', 'REDEEMED', 'ROLLED_OVER'] as const;
export const INTEREST_PERIOD_STATUSES = ['SCHEDULED', 'SETTLED'] as const;
/** Derived display state of a schedule entry (never stored): FINAL = settles with the maturity / rollover; NOT_PAYABLE = investment closed before it fell due. */
export const INTEREST_SCHEDULE_ENTRY_STATES = ['SCHEDULED', 'DUE', 'SETTLED', 'FINAL', 'NOT_PAYABLE'] as const;
export const TRANSACTION_TYPES = ['DEPOSIT', 'WITHDRAWAL'] as const;
export const TRANSACTION_STATUSES = ['DRAFT', 'AWAITING_SETTLEMENT', 'POSTED', 'FAILED', 'REVERSED'] as const;
export const SETTLEMENT_OUTCOMES = ['SETTLED', 'FAILED'] as const;
export const SETTLEMENT_METHODS = ['MANUAL_BANK_STATEMENT', 'MANUAL_BANK_CONFIRMATION', 'MANUAL_TRANSFER_RECEIPT'] as const;
export const SETTLEMENT_FAILURE_CODES = ['NOT_RECEIVED', 'PARTIAL_PAYMENT', 'EXCESS_PAYMENT', 'PAYMENT_RETURNED', 'PAYER_NOT_VERIFIED', 'OTHER'] as const;
/**
 * System-assigned failure code (CC-15): settlement evidence of a genuine external movement whose A3 account is no longer
 * transactable at settlement. The evidence is kept in full, nothing is posted, and the movement is left to exception
 * reconciliation (statement lines with that reference start EXCEPTION / SETTLEMENT_NOT_POSTED). Never chosen by a maker.
 */
export const SETTLEMENT_FAILURE_ACCOUNT_NOT_TRANSACTABLE = 'ACCOUNT_NOT_TRANSACTABLE' as const;
export const ALL_SETTLEMENT_FAILURE_CODES = [...SETTLEMENT_FAILURE_CODES, SETTLEMENT_FAILURE_ACCOUNT_NOT_TRANSACTABLE] as const;
export const STATEMENT_STATUSES = ['IMPORTED', 'RECONCILED'] as const;
export const LINE_DIRECTIONS = ['CREDIT', 'DEBIT'] as const;
export const LINE_MATCH_STATUSES = ['UNMATCHED', 'CANDIDATE', 'MATCHED', 'EXCEPTION', 'RESOLVED', 'DUPLICATE'] as const;
export const RECONCILIATION_STATUSES = ['UNMATCHED', 'CANDIDATE', 'MATCHED', 'EXCEPTION', 'RESOLVED'] as const;
export const RECONCILIATION_REASONS = ['NO_CANDIDATE', 'RECONCILIATION_AMBIGUOUS', 'DUPLICATE_STATEMENT_LINE', 'SETTLEMENT_NOT_POSTED'] as const;
export const RECONCILIATION_RESOLUTIONS = ['NOT_INVESTOR_FUNDS', 'BANK_ERROR_REPORTED', 'DUPLICATE_LINE', 'HANDLED_BY_NEW_TRANSACTION', 'FUNDS_RETURNED_TO_SOURCE', 'OTHER'] as const;
export const JOURNAL_SOURCE_TYPES = ['FINANCIAL_TRANSACTION', 'INVESTMENT_BOOKING', 'MATURITY_SETTLEMENT', 'REVERSAL', 'ADJUSTMENT', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'INTEREST_PAYMENT', 'WHT_REMITTANCE', 'WHT_CORRECTION'] as const;
export const ENTRY_DIRECTIONS = ['DEBIT', 'CREDIT'] as const;
export const AVAILABLE_ACTION_STATES = ['AVAILABLE', 'DENIED', 'BLOCKED', 'PENDING_APPROVAL', 'UNAVAILABLE'] as const;

/** Currencies accepted for NEW A4/A5 records (POL-08/contract §3: NGN first). Legacy rows in other currencies stay visible. */
export const SUPPORTED_CURRENCIES = ['NGN'] as const;

/**
 * Versioned interest-calculation policies (a term version records its code; a code never changes meaning — a new rule is
 * a new code; existing term versions, investments and journals keep the code they were approved with). All are SIMPLE
 * interest on principal (POL-21 APPROVED), exact BigInt rational arithmetic, no floating point:
 *   interest(P, from, to) = round( P × annualRateBps × yearFraction(from, to) / 10000 )
 *   ACT_365: days / 365 · ACT_360: days / 360 (actual days, NOT 30/360) · ACT_366_LEAP: the period is split at 1 January;
 *   days falling in a leap calendar year count /366, other days /365 (cross-year treatment PROPOSED, POL-03 detail).
 *   FLOOR = truncate to the kobo · HALF_UP = nearest kobo, exact half rounds up (all amounts are non-negative).
 * `dayCount` / `rounding` drive the code AND the database functions a4a5_interest_minor / a4a5_round_minor (migration 27).
 * Production use still requires POL-03 / POL-08 (register); SYNTHETIC_* work only in synthetic mode; SUPERSEDED codes stay
 * valid for the versions that recorded them but cannot be chosen for a new term version (CALCULATION_POLICY_SUPERSEDED).
 */
export const CALCULATION_POLICIES = {
  SYNTHETIC_SIMPLE_ACT365_FLOOR: {
    status: 'SYNTHETIC_TEST_ONLY',
    dayCount: 'ACT_365',
    rounding: 'FLOOR',
    dayBasis: 365,
    description: 'SYNTHETIC — simple interest, actual days / 365, each component floored to the kobo.',
  },
  SIMPLE_ACT365_FLOOR_V1: {
    status: 'SUPERSEDED',
    dayCount: 'ACT_365',
    rounding: 'FLOOR',
    dayBasis: 365,
    description: '0.4.0 recommendation (floor to the kobo), superseded by DEC-2 #1 (nearest kobo). Kept unchanged for term versions that recorded it; not selectable for new term versions.',
  },
  SIMPLE_ACT365_HALFUP_V2: {
    status: 'PRINCIPLE_APPROVED',
    dayCount: 'ACT_365',
    rounding: 'HALF_UP',
    dayBasis: 365,
    description: 'DEFAULT (DEC-2 #1) — simple interest, actual days / 365, nearest kobo (half-up) per component; accrual from the start date (inclusive) to the value / period-end date (exclusive), UTC business date.',
  },
  SIMPLE_ACT360_HALFUP_V1: {
    status: 'PRINCIPLE_APPROVED',
    dayCount: 'ACT_360',
    rounding: 'HALF_UP',
    dayBasis: 360,
    description: 'OPTION (DEC-2 #1) — simple interest, ACTUAL days / 360 (not 30/360), nearest kobo (half-up) per component.',
  },
  SIMPLE_ACT366LEAP_HALFUP_V1: {
    status: 'PRINCIPLE_APPROVED',
    dayCount: 'ACT_366_LEAP',
    rounding: 'HALF_UP',
    dayBasis: 0,
    description: 'OPTION (DEC-2 #1, leap-year 366) — simple interest; days in a leap calendar year / 366, other days / 365, the period split at 1 January (cross-year treatment PROPOSED, POL-03); nearest kobo (half-up) per component.',
  },
} as const;
/** The calculation policy a FIXED_NOTE draft gets when it omits one (DEC-2 #1: default 365, nearest kobo). */
export const DEFAULT_CALCULATION_POLICY = 'SIMPLE_ACT365_HALFUP_V2' as const;
export const DAY_COUNT_CONVENTIONS = ['ACT_365', 'ACT_360', 'ACT_366_LEAP'] as const;
export const ROUNDING_MODES = ['FLOOR', 'HALF_UP'] as const;
export type CalculationPolicyCode = keyof typeof CALCULATION_POLICIES;

/** Interest payment frequency of a term version (POL-22: AT_MATURITY default; MONTHLY / QUARTERLY schedules per DEC-2 #1 / POL-19; SEMI_ANNUAL / ANNUAL stay unsupported). */
export const INTEREST_PAYMENT_FREQUENCIES = ['AT_MATURITY', 'MONTHLY', 'QUARTERLY', 'SEMI_ANNUAL', 'ANNUAL'] as const;
export const SUPPORTED_INTEREST_PAYMENT_FREQUENCIES = ['AT_MATURITY', 'MONTHLY', 'QUARTERLY'] as const;
/** Months per periodic interest period. */
export const PERIOD_MONTHS: Readonly<Record<string, number>> = { MONTHLY: 1, QUARTERLY: 3 };
/** Rollover principal options (POL-05 approved incl. DEC-2 #2 custom part-principal; which options a product offers = its approved term version, POL-18). */
export const ROLLOVER_OPTIONS = ['PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST', 'CUSTOM_PARTIAL_PRINCIPAL'] as const;
/** How investor consent to a rollover was captured (evidence standard POL-18 PENDING). */
export const CONSENT_METHODS = ['SIGNED_INSTRUCTION', 'RECORDED_CALL', 'REGISTERED_EMAIL', 'INVESTOR_PORTAL'] as const;
export const REDEMPTION_TYPES = ['FULL', 'PARTIAL'] as const;
/** Taxable base of a withholding-tax policy. */
export const WHT_BASES = ['GROSS_INTEREST', 'INTEREST_AFTER_PENALTY'] as const;

/**
 * Versioned withholding-tax policies (POL-16). A term version records its code; every redemption / maturity / rollover
 * records the code AND the rate it applied. `PENDING_CONFIRMATION` = the 10% rate instructed by management, with
 * applicability, base, timing and remittance unconfirmed (null): blocked in production (TAX_POLICY_NOT_CONFIRMED). In
 * the isolated synthetic mode it is evaluated with its explicitly labelled `syntheticBase` — never a production value.
 */
export const WHT_POLICIES = {
  WHT_10PCT_V1: {
    status: 'PENDING_CONFIRMATION',
    rateBps: 1000,
    base: 'GROSS_INTEREST',
    syntheticBase: 'GROSS_INTEREST',
    applicability: null,
    exemptions: null,
    timing: null,
    remittance: null,
    description: '10% withholding tax on the gross attributable interest BEFORE any early-redemption penalty (rate: DEC-1; base: DEC-2 #3). Applicability, exemptions, deduction point, reporting and remittance await Finance / Compliance: TAX_POLICY_NOT_CONFIRMED in production.',
  },
  SYNTHETIC_WHT_10PCT_GROSS: {
    status: 'SYNTHETIC_TEST_ONLY',
    rateBps: 1000,
    base: 'GROSS_INTEREST',
    syntheticBase: 'GROSS_INTEREST',
    applicability: 'ALL_INVESTORS',
    exemptions: [],
    timing: 'AT_INTEREST_CREDIT',
    remittance: 'SYNTHETIC',
    description: 'SYNTHETIC — 10% of gross interest.',
  },
  SYNTHETIC_WHT_10PCT_AFTER_PENALTY: {
    status: 'SYNTHETIC_TEST_ONLY',
    rateBps: 1000,
    base: 'INTEREST_AFTER_PENALTY',
    syntheticBase: 'INTEREST_AFTER_PENALTY',
    applicability: 'ALL_INVESTORS',
    exemptions: [],
    timing: 'AT_INTEREST_CREDIT',
    remittance: 'SYNTHETIC',
    description: 'SYNTHETIC — 10% of interest after the early-redemption penalty.',
  },
} as const;
export type WhtPolicyCode = keyof typeof WHT_POLICIES;

/**
 * Defaults applied when a FIXED_NOTE term draft omits a field (management decisions POL-04/05/22; the term version is still
 * maker-checker approved and immutable). Rollover options default to none (POL-18 decides what a product offers).
 */
/** POL-04 (APPROVED): the early-redemption penalty is 30% (3000 bps) of the interest attributable to the redeemed principal. */
export const APPROVED_EARLY_REDEMPTION_PENALTY_BPS = 3000;

export const MANAGEMENT_TERM_DEFAULTS = {
  interestPaymentFrequency: 'AT_MATURITY',
  earlyRedemptionAllowed: true,
  earlyRedemptionPenaltyBps: 3000,
  partialRedemptionAllowed: true,
  withholdingTaxPolicyCode: 'WHT_10PCT_V1',
  calculationPolicyCode: 'SIMPLE_ACT365_HALFUP_V2',
} as const;

/** Proposed chart of accounts (POL-01 PENDING). perInvestmentAccount rows carry the A3 investment account id. */
export const LEDGER_ACCOUNTS = {
  '1010': { name: 'Client money bank clearing', class: 'ASSET', normalBalance: 'DEBIT', perInvestmentAccount: false },
  '2010': { name: 'Investor cash held', class: 'LIABILITY', normalBalance: 'CREDIT', perInvestmentAccount: true },
  '2020': { name: 'Investor investment principal', class: 'LIABILITY', normalBalance: 'CREDIT', perInvestmentAccount: true },
  '2990': { name: 'Adjustment suspense', class: 'LIABILITY', normalBalance: 'CREDIT', perInvestmentAccount: false },
  '5010': { name: 'Investment return expense', class: 'EXPENSE', normalBalance: 'DEBIT', perInvestmentAccount: false },
  '2310': { name: 'Withholding tax payable', class: 'LIABILITY', normalBalance: 'CREDIT', perInvestmentAccount: false },
  '4010': { name: 'Early redemption penalty income', class: 'INCOME', normalBalance: 'CREDIT', perInvestmentAccount: false },
} as const;
export type LedgerAccountCode = keyof typeof LEDGER_ACCOUNTS;
export const ADJUSTMENT_ALLOWED_ACCOUNTS = ['1010', '2990'] as const;

/** Posting templates (POL-02 PENDING). Anything not listed here cannot be posted. */
export const POSTING_TEMPLATES = {
  DEPOSIT_SETTLED: { lines: [{ account: '1010', direction: 'DEBIT', amount: 'amount' }, { account: '2010', direction: 'CREDIT', amount: 'amount' }] },
  WITHDRAWAL_SETTLED: { lines: [{ account: '2010', direction: 'DEBIT', amount: 'amount' }, { account: '1010', direction: 'CREDIT', amount: 'amount' }] },
  INVESTMENT_BOOKED: { lines: [{ account: '2010', direction: 'DEBIT', amount: 'principal' }, { account: '2020', direction: 'CREDIT', amount: 'principal' }] },
  INTEREST_PAYMENT_SETTLED: {
    lines: [
      { account: '5010', direction: 'DEBIT', amount: 'period interest (cumulative to period end - interest already credited)' },
      { account: '2310', direction: 'CREDIT', amount: 'period tax (cumulative tax - tax already withheld; omitted when 0)' },
      { account: '2010', direction: 'CREDIT', amount: 'period interest - period tax' },
    ],
  },
  MATURITY_SETTLED: {
    lines: [
      { account: '2020', direction: 'DEBIT', amount: 'outstanding principal' },
      { account: '5010', direction: 'DEBIT', amount: 'remaining interest = total interest - periodic interest already credited (omitted when 0)' },
      { account: '2310', direction: 'CREDIT', amount: 'remaining tax = total tax - periodic tax already withheld (omitted when 0)' },
      { account: '2010', direction: 'CREDIT', amount: 'principal + remaining interest - remaining tax' },
    ],
  },
  REDEMPTION_SETTLED: {
    lines: [
      { account: '2020', direction: 'DEBIT', amount: 'redeemed principal' },
      { account: '5010', direction: 'DEBIT', amount: 'attributable accrued interest (omitted when 0)' },
      { account: '4010', direction: 'CREDIT', amount: 'penalty (omitted when 0)' },
      { account: '2310', direction: 'CREDIT', amount: 'tax withheld (omitted when 0)' },
      { account: '2010', direction: 'CREDIT', amount: 'principal + interest - penalty - tax' },
    ],
  },
  ROLLOVER_SETTLED: {
    lines: [
      { account: '2020', direction: 'DEBIT', amount: 'source outstanding principal (source investment)' },
      { account: '5010', direction: 'DEBIT', amount: 'remaining interest (omitted when 0)' },
      { account: '2310', direction: 'CREDIT', amount: 'remaining tax withheld (omitted when 0)' },
      { account: '2020', direction: 'CREDIT', amount: 'new principal (new investment)' },
      { account: '2010', direction: 'CREDIT', amount: 'principal and remaining net interest not rolled over (omitted when 0)' },
    ],
  },
  REVERSAL: { lines: [{ account: 'same as original', direction: 'opposite', amount: 'same' }] },
  ADJUSTMENT: { lines: [{ account: '1010 | 2990', direction: 'DEBIT | CREDIT', amount: 'as approved; balanced' }] },
  WHT_REMITTANCE_POSTED: { lines: [{ account: '2310', direction: 'DEBIT', amount: 'batch amount' }, { account: 'approved clearing account (POL-26 decision)', direction: 'CREDIT', amount: 'batch amount' }] },
  WHT_REMITTANCE_CORRECTED: { lines: [{ account: 'approved clearing account (POL-26 decision)', direction: 'DEBIT', amount: 'batch amount' }, { account: '2310', direction: 'CREDIT', amount: 'batch amount' }] },
} as const;

/** Step-up for maker requests: governance.request.<ACTION>; decisions use the unchanged A2 governance.approve / reject. */
export const A4A5_STEP_UP_PREFIX = 'governance.request.';

export const A4A5_ERROR = {
  ACTION_BLOCKED: 'ACTION_BLOCKED',
  STATEMENT_ALREADY_IMPORTED: 'STATEMENT_ALREADY_IMPORTED',
  INDEPENDENT_ACTOR_REQUIRED: 'INDEPENDENT_ACTOR_REQUIRED',
} as const;

export const A4A5_LIMITS = {
  pageSizeDefault: 25,
  pageSizeMax: 100,
  searchMin: 2,
  searchMax: 80,
  /** Largest accepted amount: 10^15 minor units (10 trillion NGN); bounded far below BIGINT. */
  amountMaxDigits: 15,
  /** Bounded so a full import fits the unchanged admin transport body limit (ADMIN_POLICY.maxBodyBytes = 64 KiB). */
  statementMaxLines: 300,
  statementMaxBodyBytes: 65536,
  referenceMin: 3,
  referenceMax: 64,
  nameMin: 3,
  nameMax: 120,
  termsReferenceMax: 120,
  tenorDaysMax: 3650,
  rateBpsMax: 100000,
} as const;

/**
 * Explicit blockers (CODE STRINGS — the contract is a string union, never an object). Refused requests answer
 * 422 ACTION_BLOCKED {context.blockers}; the same codes are pre-computed in availableActions; an approval that meets a
 * blocker closes the request STALE with the first blocker as staleReason. A3 codes keep their A3 meaning.
 */
export const BLOCKERS = {
  ACCOUNT_NOT_ACTIVE: 'ACCOUNT_NOT_ACTIVE',
  OWNERSHIP_QUARANTINED: 'OWNERSHIP_QUARANTINED',
  OWNER_DEACTIVATED: 'OWNER_DEACTIVATED',
  KYC_NOT_APPROVED: 'KYC_NOT_APPROVED',
  BANK_DETAILS_NOT_VERIFIED: 'BANK_DETAILS_NOT_VERIFIED',
  BANK_SOURCE_CHANGED: 'BANK_SOURCE_CHANGED',
  JOINT_ACCOUNT_NOT_SUPPORTED: 'JOINT_ACCOUNT_NOT_SUPPORTED',
  PORTFOLIO_NOT_LINKED: 'PORTFOLIO_NOT_LINKED',
  ACCOUNT_TYPE_NOT_ELIGIBLE: 'ACCOUNT_TYPE_NOT_ELIGIBLE',
  PRODUCT_NOT_DRAFT: 'PRODUCT_NOT_DRAFT',
  PRODUCT_NOT_APPROVED: 'PRODUCT_NOT_APPROVED',
  PRODUCT_NOT_PUBLISHED: 'PRODUCT_NOT_PUBLISHED',
  PRODUCT_DEACTIVATED: 'PRODUCT_DEACTIVATED',
  PRODUCT_TERMS_CHANGED: 'PRODUCT_TERMS_CHANGED',
  TERM_VERSION_NOT_DRAFT: 'TERM_VERSION_NOT_DRAFT',
  TERM_VERSION_NOT_APPROVED: 'TERM_VERSION_NOT_APPROVED',
  TERMS_INCOMPLETE: 'TERMS_INCOMPLETE',
  NO_CHANGE: 'NO_CHANGE',
  CURRENCY_NOT_SUPPORTED: 'CURRENCY_NOT_SUPPORTED',
  AMOUNT_BELOW_MINIMUM: 'AMOUNT_BELOW_MINIMUM',
  AMOUNT_ABOVE_MAXIMUM: 'AMOUNT_ABOVE_MAXIMUM',
  INVESTMENT_NOT_DRAFT: 'INVESTMENT_NOT_DRAFT',
  INVESTMENT_NOT_FUNDING_PENDING: 'INVESTMENT_NOT_FUNDING_PENDING',
  INVESTMENT_NOT_FUNDED: 'INVESTMENT_NOT_FUNDED',
  INVESTMENT_NOT_BOOKED: 'INVESTMENT_NOT_BOOKED',
  FUNDING_NOT_VERIFIED: 'FUNDING_NOT_VERIFIED',
  INSUFFICIENT_AVAILABLE_BALANCE: 'INSUFFICIENT_AVAILABLE_BALANCE',
  MATURITY_NOT_DUE: 'MATURITY_NOT_DUE',
  MATURITY_NOT_SCHEDULED: 'MATURITY_NOT_SCHEDULED',
  TRANSACTION_NOT_DRAFT: 'TRANSACTION_NOT_DRAFT',
  TRANSACTION_NOT_AWAITING_SETTLEMENT: 'TRANSACTION_NOT_AWAITING_SETTLEMENT',
  TRANSACTION_NOT_POSTED: 'TRANSACTION_NOT_POSTED',
  TRANSACTION_ALREADY_REVERSED: 'TRANSACTION_ALREADY_REVERSED',
  DUPLICATE_SETTLEMENT_REFERENCE: 'DUPLICATE_SETTLEMENT_REFERENCE',
  SETTLEMENT_EVIDENCE_REQUIRED: 'SETTLEMENT_EVIDENCE_REQUIRED',
  SETTLEMENT_AMOUNT_MISMATCH: 'SETTLEMENT_AMOUNT_MISMATCH',
  SETTLEMENT_CURRENCY_MISMATCH: 'SETTLEMENT_CURRENCY_MISMATCH',
  SETTLEMENT_SOURCE_MISMATCH: 'SETTLEMENT_SOURCE_MISMATCH',
  THIRD_PARTY_FUNDING_NOT_SUPPORTED: 'THIRD_PARTY_FUNDING_NOT_SUPPORTED',
  PAYOUT_BANK_RECORD_CHANGED: 'PAYOUT_BANK_RECORD_CHANGED',
  REFERENCE_KEY_ROTATED: 'REFERENCE_KEY_ROTATED',
  RESERVATION_NOT_ACTIVE: 'RESERVATION_NOT_ACTIVE',
  LEDGER_UNBALANCED: 'LEDGER_UNBALANCED',
  LEDGER_ACCOUNT_NOT_ALLOWED: 'LEDGER_ACCOUNT_NOT_ALLOWED',
  INDEPENDENT_ACTOR_REQUIRED: 'INDEPENDENT_ACTOR_REQUIRED',
  RECONCILIATION_AMBIGUOUS: 'RECONCILIATION_AMBIGUOUS',
  RECONCILIATION_NOT_OPEN: 'RECONCILIATION_NOT_OPEN',
  RECONCILIATION_MISMATCH: 'RECONCILIATION_MISMATCH',
  TRANSACTION_ALREADY_MATCHED: 'TRANSACTION_ALREADY_MATCHED',
  POLICY_NOT_CONFIGURED: 'POLICY_NOT_CONFIGURED',
  PERMISSION_NOT_APPROVED: 'PERMISSION_NOT_APPROVED',
  FEATURE_DEPENDENCY_UNAVAILABLE: 'FEATURE_DEPENDENCY_UNAVAILABLE',
  LEDGER_ENTRIES_MISMATCH: 'LEDGER_ENTRIES_MISMATCH',
  STATEMENT_INCOMPLETE: 'STATEMENT_INCOMPLETE',
  STATEMENT_CONTENT_MISMATCH: 'STATEMENT_CONTENT_MISMATCH',
  STATEMENT_NOT_COVERED: 'STATEMENT_NOT_COVERED',
  EARLY_REDEMPTION_NOT_ALLOWED: 'EARLY_REDEMPTION_NOT_ALLOWED',
  PARTIAL_REDEMPTION_NOT_ALLOWED: 'PARTIAL_REDEMPTION_NOT_ALLOWED',
  REDEMPTION_AMOUNT_INVALID: 'REDEMPTION_AMOUNT_INVALID',
  REDEMPTION_EXCEEDS_OUTSTANDING: 'REDEMPTION_EXCEEDS_OUTSTANDING',
  REDEMPTION_BELOW_MINIMUM: 'REDEMPTION_BELOW_MINIMUM',
  REMAINING_PRINCIPAL_BELOW_MINIMUM: 'REMAINING_PRINCIPAL_BELOW_MINIMUM',
  REDEMPTION_AFTER_MATURITY: 'REDEMPTION_AFTER_MATURITY',
  DEDUCTIONS_EXCEED_INTEREST: 'DEDUCTIONS_EXCEED_INTEREST',
  QUOTE_CHANGED: 'QUOTE_CHANGED',
  CONFLICTING_REQUEST_PENDING: 'CONFLICTING_REQUEST_PENDING',
  ROLLOVER_NOT_ALLOWED: 'ROLLOVER_NOT_ALLOWED',
  ROLLOVER_OPTION_NOT_ALLOWED: 'ROLLOVER_OPTION_NOT_ALLOWED',
  ROLLOVER_CONSENT_REQUIRED: 'ROLLOVER_CONSENT_REQUIRED',
  ROLLOVER_CONSENT_INVALID: 'ROLLOVER_CONSENT_INVALID',
  ROLLOVER_TERMS_MISMATCH: 'ROLLOVER_TERMS_MISMATCH',
  ROLLOVER_TARGET_NOT_AVAILABLE: 'ROLLOVER_TARGET_NOT_AVAILABLE',
  TAX_POLICY_NOT_CONFIRMED: 'TAX_POLICY_NOT_CONFIRMED',
  INTEREST_FREQUENCY_NOT_SUPPORTED: 'INTEREST_FREQUENCY_NOT_SUPPORTED',
  INTEREST_PERIOD_NOT_DUE: 'INTEREST_PERIOD_NOT_DUE',
  INTEREST_PERIOD_NOT_SCHEDULED: 'INTEREST_PERIOD_NOT_SCHEDULED',
  PREVIOUS_INTEREST_PERIOD_UNPAID: 'PREVIOUS_INTEREST_PERIOD_UNPAID',
  INTEREST_PERIOD_UNPAID: 'INTEREST_PERIOD_UNPAID',
  PAID_INTEREST_PENALTY_POLICY_PENDING: 'PAID_INTEREST_PENALTY_POLICY_PENDING',
  CALCULATION_POLICY_SUPERSEDED: 'CALCULATION_POLICY_SUPERSEDED',
  ROLLOVER_AMOUNT_INVALID: 'ROLLOVER_AMOUNT_INVALID',
  INDEPENDENT_VERIFICATION_REQUIRED: 'INDEPENDENT_VERIFICATION_REQUIRED',
  VERIFICATION_NOT_APPLICABLE: 'VERIFICATION_NOT_APPLICABLE',
  VERIFICATION_ALREADY_RECORDED: 'VERIFICATION_ALREADY_RECORDED',
  VERIFIER_NOT_INDEPENDENT: 'VERIFIER_NOT_INDEPENDENT',
  RELEASE_POLICY_NOT_ACTIVE: 'RELEASE_POLICY_NOT_ACTIVE',
  RELEASE_POLICY_STALE: 'RELEASE_POLICY_STALE',
  RELEASE_POLICY_MISMATCH: 'RELEASE_POLICY_MISMATCH',
  RELEASE_DECISION_INTEGRITY: 'RELEASE_DECISION_INTEGRITY',
  OPENING_STATE_NOT_RECORDED: 'OPENING_STATE_NOT_RECORDED',
  WHT_BATCH_NOT_DRAFT: 'WHT_BATCH_NOT_DRAFT',
  WHT_BATCH_NOT_AUTHORIZED: 'WHT_BATCH_NOT_AUTHORIZED',
  WHT_BATCH_NOT_POSTED: 'WHT_BATCH_NOT_POSTED',
  WHT_BATCH_TRANSITION: 'WHT_BATCH_TRANSITION',
  WHT_SCHEDULE_EMPTY: 'WHT_SCHEDULE_EMPTY',
  WHT_SCHEDULE_STALE: 'WHT_SCHEDULE_STALE',
  WHT_SCHEDULE_MISMATCH: 'WHT_SCHEDULE_MISMATCH',
  WHT_SOURCE_ALREADY_ALLOCATED: 'WHT_SOURCE_ALREADY_ALLOCATED',
  WHT_SOURCE_MISMATCH: 'WHT_SOURCE_MISMATCH',
  WHT_SOURCE_UNCLASSIFIED: 'WHT_SOURCE_UNCLASSIFIED',
  WHT_PERIOD_NOT_CLOSED: 'WHT_PERIOD_NOT_CLOSED',
  WHT_AUTHORITY_NOT_CONFIGURED: 'WHT_AUTHORITY_NOT_CONFIGURED',
  WHT_CLEARING_ACCOUNT_NOT_APPROVED: 'WHT_CLEARING_ACCOUNT_NOT_APPROVED',
  WHT_LIABILITY_NEGATIVE: 'WHT_LIABILITY_NEGATIVE',
  WHT_BANK_DEBIT_MISMATCH: 'WHT_BANK_DEBIT_MISMATCH',
  WHT_BANK_DEBIT_REQUIRED: 'WHT_BANK_DEBIT_REQUIRED',
  BANK_REFERENCE_ALREADY_USED: 'BANK_REFERENCE_ALREADY_USED',
} as const;
export type Blocker = (typeof BLOCKERS)[keyof typeof BLOCKERS];

/** Deterministic English labels (published as `x-starfetch-blocker-labels`). Unknown codes → BLOCKER_FALLBACK_LABEL, still blocked. */
export const BLOCKER_LABELS: Readonly<Record<Blocker, string>> = {
  ACCOUNT_NOT_ACTIVE: 'The investment account is not active.',
  OWNERSHIP_QUARANTINED: 'The owner has an open reconciliation (quarantine) finding.',
  OWNER_DEACTIVATED: 'The account owner has been deactivated.',
  KYC_NOT_APPROVED: 'KYC has not been approved.',
  BANK_DETAILS_NOT_VERIFIED: 'The bank details have not been verified yet.',
  BANK_SOURCE_CHANGED: "The investor's bank details source changed after it was adopted; adopt and verify it again.",
  JOINT_ACCOUNT_NOT_SUPPORTED: 'Joint accounts cannot invest or transact yet.',
  PORTFOLIO_NOT_LINKED: 'The investment account has no linked portfolio to show the result to the investor.',
  ACCOUNT_TYPE_NOT_ELIGIBLE: 'This account type is not eligible for the product.',
  PRODUCT_NOT_DRAFT: 'Only a draft product can be changed this way.',
  PRODUCT_NOT_APPROVED: 'The product has not been approved.',
  PRODUCT_NOT_PUBLISHED: 'The product is not published.',
  PRODUCT_DEACTIVATED: 'The product has been deactivated.',
  PRODUCT_TERMS_CHANGED: 'The product terms changed after this instruction was prepared.',
  TERM_VERSION_NOT_DRAFT: 'The term version is not a draft.',
  TERM_VERSION_NOT_APPROVED: 'The term version has not been approved.',
  TERMS_INCOMPLETE: 'The terms are incomplete for this product type.',
  NO_CHANGE: 'Nothing would change.',
  CURRENCY_NOT_SUPPORTED: 'This currency is not supported.',
  AMOUNT_BELOW_MINIMUM: 'The amount is below the product minimum.',
  AMOUNT_ABOVE_MAXIMUM: 'The amount is above the product maximum.',
  INVESTMENT_NOT_DRAFT: 'Only a draft investment instruction can be approved.',
  INVESTMENT_NOT_FUNDING_PENDING: 'The investment is not waiting for funding.',
  INVESTMENT_NOT_FUNDED: 'The investment has not been funded.',
  INVESTMENT_NOT_BOOKED: 'The investment has not been booked.',
  FUNDING_NOT_VERIFIED: 'Funding has not been verified.',
  INSUFFICIENT_AVAILABLE_BALANCE: 'The posted available balance is not enough.',
  MATURITY_NOT_DUE: 'The maturity date has not been reached.',
  MATURITY_NOT_SCHEDULED: 'The maturity is not scheduled.',
  TRANSACTION_NOT_DRAFT: 'Only a draft transaction can be approved.',
  TRANSACTION_NOT_AWAITING_SETTLEMENT: 'The transaction is not awaiting settlement.',
  TRANSACTION_NOT_POSTED: 'The transaction has not been posted.',
  TRANSACTION_ALREADY_REVERSED: 'The transaction has already been reversed.',
  DUPLICATE_SETTLEMENT_REFERENCE: 'This settlement reference has already been used.',
  SETTLEMENT_EVIDENCE_REQUIRED: 'Settlement evidence is required.',
  SETTLEMENT_AMOUNT_MISMATCH: 'The settled amount does not equal the transaction amount.',
  SETTLEMENT_CURRENCY_MISMATCH: 'The settlement currency does not match the transaction.',
  SETTLEMENT_SOURCE_MISMATCH: 'The evidence is not bound to the account’s current verified bank record (id and version).',
  THIRD_PARTY_FUNDING_NOT_SUPPORTED: 'Payments from or to anyone other than the account’s verified bank record are not supported.',
  PAYOUT_BANK_RECORD_CHANGED: 'The verified bank record changed after the withdrawal was approved.',
  REFERENCE_KEY_ROTATED: 'Bank references were recorded under a different digest key; a reviewed re-keying is required first.',
  RESERVATION_NOT_ACTIVE: 'There is no active reservation to release.',
  LEDGER_UNBALANCED: 'The journal does not balance.',
  LEDGER_ACCOUNT_NOT_ALLOWED: 'This ledger account cannot be used here.',
  INDEPENDENT_ACTOR_REQUIRED: 'A different person must perform this step.',
  RECONCILIATION_AMBIGUOUS: 'More than one transaction could match; resolve it manually.',
  RECONCILIATION_NOT_OPEN: 'The reconciliation item is not open.',
  RECONCILIATION_MISMATCH: 'The statement line and the transaction do not match exactly.',
  TRANSACTION_ALREADY_MATCHED: 'The transaction is already matched to another statement line.',
  POLICY_NOT_CONFIGURED: 'A required finance or compliance policy has not been approved.',
  PERMISSION_NOT_APPROVED: 'A permission this action needs has not been approved for production.',
  FEATURE_DEPENDENCY_UNAVAILABLE: 'A feature this action depends on is not enabled.',
  LEDGER_ENTRIES_MISMATCH: 'The journal lines differ from the lines that were approved and sealed; nothing was posted.',
  STATEMENT_INCOMPLETE: 'The statement lines are incomplete (count, numbering or duplicates differ from the import); nothing was stored.',
  STATEMENT_CONTENT_MISMATCH: 'The statement lines differ from the sealed statement content; nothing was stored.',
  STATEMENT_NOT_COVERED: 'Every statement line needs its reconciliation item; nothing was stored.',
  EARLY_REDEMPTION_NOT_ALLOWED: 'The approved terms of this investment do not allow early redemption.',
  PARTIAL_REDEMPTION_NOT_ALLOWED: 'The approved terms of this investment do not allow partial redemption.',
  REDEMPTION_AMOUNT_INVALID: 'Enter the principal to redeem as a positive whole amount in minor units.',
  REDEMPTION_EXCEEDS_OUTSTANDING: 'The amount is more than the outstanding principal of this investment.',
  REDEMPTION_BELOW_MINIMUM: 'The amount is below the minimum partial redemption of the approved terms.',
  REMAINING_PRINCIPAL_BELOW_MINIMUM: 'The principal left after this redemption would be below the minimum the approved terms allow.',
  REDEMPTION_AFTER_MATURITY: 'The investment has reached maturity; settle the maturity or roll it over instead.',
  DEDUCTIONS_EXCEED_INTEREST: 'Penalty and tax would exceed the interest; principal is never reduced. Check the term and tax policy.',
  QUOTE_CHANGED: 'The quote changed since it was shown (date, version or terms). Get a new quote and submit again.',
  CONFLICTING_REQUEST_PENDING: 'Another redemption, rollover or maturity request for this investment is waiting for approval.',
  ROLLOVER_NOT_ALLOWED: 'The approved terms of this investment do not offer a rollover.',
  ROLLOVER_OPTION_NOT_ALLOWED: 'This rollover option is not offered by the approved terms.',
  ROLLOVER_CONSENT_REQUIRED: 'Record the consent of the investor to this rollover first.',
  ROLLOVER_CONSENT_INVALID: 'The recorded consent is incomplete, in the future, or older than the investment.',
  ROLLOVER_TERMS_MISMATCH: 'The consent does not match the exact target term version shown to the investor.',
  ROLLOVER_TARGET_NOT_AVAILABLE: 'The target term version is not the published version of an available fixed-income product.',
  TAX_POLICY_NOT_CONFIRMED: 'The withholding-tax policy is not confirmed by Finance and Compliance.',
  INTEREST_FREQUENCY_NOT_SUPPORTED: 'Only interest at maturity, monthly or quarterly is supported.',
  INTEREST_PERIOD_NOT_DUE: 'The interest period has not ended yet.',
  INTEREST_PERIOD_NOT_SCHEDULED: 'The interest period is not waiting for settlement.',
  PREVIOUS_INTEREST_PERIOD_UNPAID: 'An earlier interest period of this investment has not been settled yet.',
  INTEREST_PERIOD_UNPAID: 'Settle the due interest periods of this investment first.',
  PAID_INTEREST_PENALTY_POLICY_PENDING: 'Periodic interest was already paid: early redemption waits for the Finance / Compliance decision on penalty treatment of paid interest (POL-25).',
  CALCULATION_POLICY_SUPERSEDED: 'This calculation policy was superseded and cannot be used for a new term version.',
  ROLLOVER_AMOUNT_INVALID: 'Enter the principal to roll over as a positive whole amount in minor units, no more than the principal of the investment.',
  INDEPENDENT_VERIFICATION_REQUIRED: 'An independent verifier must verify this money movement before it can be approved.',
  VERIFICATION_NOT_APPLICABLE: 'This request does not use a separate money-flow verification.',
  VERIFICATION_ALREADY_RECORDED: 'This request has already been verified.',
  VERIFIER_NOT_INDEPENDENT: 'The verifier must be a different person from the initiator and the approver.',
  RELEASE_POLICY_NOT_ACTIVE: 'A policy this action needs has no recorded owner release decision for the version this release expects.',
  RELEASE_POLICY_STALE: 'The owner release decision for a policy this action needs was superseded; this release expects an earlier version.',
  RELEASE_POLICY_MISMATCH: 'The recorded owner release decision does not match the policy value this release implements.',
  RELEASE_DECISION_INTEGRITY: 'A recorded release decision failed its integrity check and is not trusted.',
  OPENING_STATE_NOT_RECORDED: 'Finance has not recorded a reconciled opening position (POL-13): new financial operations stay blocked.',
  WHT_BATCH_NOT_DRAFT: 'The remittance batch is not a draft.',
  WHT_BATCH_NOT_AUTHORIZED: 'The remittance batch is not authorised for payment.',
  WHT_BATCH_NOT_POSTED: 'The remittance batch has not been posted.',
  WHT_BATCH_TRANSITION: 'This change is not allowed for the remittance batch in its current state.',
  WHT_SCHEDULE_EMPTY: 'There is no unremitted withholding tax for this currency, authority and period.',
  WHT_SCHEDULE_STALE: 'The liability schedule changed since the batch was prepared: prepare a new batch.',
  WHT_SCHEDULE_MISMATCH: 'The allocations do not add up to the pinned batch amount, count or schedule hash.',
  WHT_SOURCE_ALREADY_ALLOCATED: 'A withholding-tax line is already allocated to another open or posted remittance batch.',
  WHT_SOURCE_MISMATCH: 'An allocation does not match its posted withholding-tax line.',
  WHT_SOURCE_UNCLASSIFIED: 'A withholding-tax line cannot be traced to its source interest, policy or investor: it blocks remittance until resolved.',
  WHT_PERIOD_NOT_CLOSED: 'A remittance covers a closed period only (the period must end before today).',
  WHT_AUTHORITY_NOT_CONFIGURED: 'No tax authority is approved for remittance (POL-26 decision).',
  WHT_CLEARING_ACCOUNT_NOT_APPROVED: 'No bank clearing account is approved for remittance postings (POL-26 decision).',
  WHT_LIABILITY_NEGATIVE: 'The withholding-tax payable balance would become negative.',
  WHT_BANK_DEBIT_MISMATCH: 'The bank debit does not match the remittance amount, currency, reference or value date.',
  WHT_BANK_DEBIT_REQUIRED: 'Posting a remittance needs the imported, verified bank debit of exactly this payment.',
  BANK_REFERENCE_ALREADY_USED: 'This bank reference or statement line already evidences another movement.',
};
export const BLOCKER_FALLBACK_LABEL = 'This action is blocked.';
export function blockerLabel(code: string): string {
  return Object.prototype.hasOwnProperty.call(BLOCKER_LABELS, code) ? (BLOCKER_LABELS as Record<string, string>)[code] : BLOCKER_FALLBACK_LABEL;
}
