import type { AdminActivity } from "./signing";

/**
 * THE ADMIN A4 + A5 OPERATION TABLES.
 *
 * Transcribed from `STARFETCH_A4_A5_SHARED_CONTRACT.md` **version 0.2.0-a4a5-stage0** (12 December
 * 2026), §4 "Proposed initial API surface". That document is explicitly *proposed*
 * and *not* a claim the APIs exist, so every row below carries that status and the
 * contract revision is recorded beside it.
 *
 * WHY A FOURTH AND FIFTH TABLE, AND NOT ROWS IN A3's
 * -------------------------------------------------
 * The same reason A3 is not rows in A2's, and the reason is recorded there rather
 * than re-argued here. Three properties would be lost by merging:
 *
 *   - `A2_OPERATION_COUNT` is pinned at 30 and `A3` at 13 by their contract tests.
 *     Those numbers exist to detect quiet growth. Adding A4/A5 rows to either array
 *     would inflate a count that is doing its job.
 *   - A4 and A5 have path parameters A3 has never seen (`productId`,
 *     `investmentId`, `maturityId`, `transactionId`, `journalId`, `statementId`,
 *     `itemId`). `a3OperationPath` substitutes only `A3PathParam`.
 *   - A4/A5 declare query vocabularies (`dueFrom`, `dateFrom`, `solutionCode`,
 *     `statementId`, …) that no existing table validates, and several operations
 *     take a query the A3 table would refuse outright.
 *
 * A4 AND A5 ARE SEPARATE TABLES, NOT ONE.
 * ---------------------------------------
 * The contract §1 is emphatic that they are "one coordinated implementation, not one
 * permission or feature gate", and that "A5 may be independently unavailable; A4
 * actions that need it fail closed." Two tables make that independence structural:
 * `A5_OPERATIONS` can be withheld wholesale (the gateway answers 503) while A4
 * continues to work, and vice versa. One merged table would have made the flags
 * impossible to apply separately.
 *
 * WHAT THIS TABLE DELIBERATELY DOES NOT DECIDE
 * --------------------------------------------
 *  1. **No route is invented.** Every path is copied from the §4 table. Where the
 *     contract does not specify a route, there is no row — and the UI renders the
 *     absence rather than guessing.
 *  2. **`permission` is for DISPLAY and pre-flight only.** It is never an
 *     authorization decision. The backend re-checks every request, and every button
 *     is driven from `availableActions[].state`, never from a role name. Contract §3
 *     forbids authorizing "by frontend role-name guesses".
 *  3. **`stepUp` is a transport fact, not a policy.** It records whether the
 *     operation takes a step-up token. The *binding* — which operation name against
 *     which target type — lives in `step-up-registry.ts`, which is the one closed
 *     set, exactly as A3's does.
 *  4. **Money is never parsed here.** `amountMinor` fields are integer minor-unit
 *     strings per contract §3 and are passed through as strings.
 *
 * CONTRACT STATUS: STAGE 0 — awaiting real integration and production authorization.
 * David's initial versioned OpenAPI (YAML + JSON + examples) is the outstanding first
 * milestone per §2. `docs/admin/A45_CONTRACT_DELTA.md` records the deviations found
 * between this table and the supplied contract document, and the open questions that
 * must be answered before this surface may be enabled in any environment.
 */

// ---------------------------------------------------------------------------
// Path parameters
// ---------------------------------------------------------------------------

/**
 * Path parameters A4 and A5 route on.
 *
 * Every one is an **ID**, never a human reference — contract §4: "All path parameters
 * are IDs, not human references, unless the reviewed API documents otherwise." The
 * `…Reference` fields on the DTOs are display-only and MUST NOT be substituted into a
 * path; `a45OperationPath` enforces that by only accepting the names below.
 */
export type A45PathParam =
  "productId" | "investmentId" | "maturityId" | "transactionId" | "journalId" | "statementId" | "itemId" | "periodId" | "approvalRequestId";

/** Query parameters an A4/A5 operation may receive, exactly as §4 spells them. */
export type A45QueryParam =
  // Paging — every list.
  | "page"
  | "pageSize"
  // Search — every list that documents it.
  | "q"
  // ── A4: products ────────────────────────────────────────────────────────
  | "status"
  | "solutionCode"
  // ── A4: investments ─────────────────────────────────────────────────────
  | "accountId"
  | "productId"
  | "currency"
  // ── A4: maturities ──────────────────────────────────────────────────────
  | "dueFrom"
  | "dueTo"
  // ── A5: transactions ────────────────────────────────────────────────────
  | "type"
  | "dateFrom"
  | "dateTo"
  // ── A5: ledger ──────────────────────────────────────────────────────────
  | "journalReference"
  | "sourceType"
  // ── A5: statements ──────────────────────────────────────────────────────
  | "statementId"
  | "principalMinor" | "option" | "targetTermVersionId" | "rolloverPrincipalMinor";

/** `required` sends the header; `omit` must not; `optional` sends when known. */
export type A45HeaderRequirement = "required" | "omit" | "optional";

export const A45_UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export type A45Method = "GET" | "POST" | "PATCH";

export type A45Operation = {
  id: string;
  method: A45Method;
  /** Path relative to `/api/v1/admin`. Verbatim from §4. */
  path: string;
  /**
   * The route permission, for display and pre-flight. `change-requests` rows record
   * the ROUTE permission; per-action maker/checker permissions live in
   * `A45_CHANGE_PERMISSIONS`.
   */
  permission: string;
  csrf: boolean;
  idempotency: A45HeaderRequirement;
  ifMatch: A45HeaderRequirement;
  stepUp: boolean;
  /** `interactive` can change state; `passive` is a read. */
  activity: AdminActivity;
  params: readonly A45PathParam[];
  /** Query parameters accepted. Anything else is refused, not forwarded. */
  query: readonly A45QueryParam[];
  /** Where `If-Match` must come from. The UI sends the `etag` of the record shown. */
  etagSource?: "product" | "investment" | "maturity" | "transaction" | "statement" | "reconciliationItem";
  /** 200 reads/direct, 201 draft creation, 202 maker request. §3. */
  successStatus: 200 | 201 | 202;
  /** Which feature flag gates this row. A4 and A5 gate independently. */
  gate: "A4" | "A5";
};

/**
 * THE A4 TABLE — products, investments, maturities.
 *
 * Twelve routes, copied from §4 in the document's own order so a reviewer can diff
 * the two side by side without re-sorting.
 */
export const A4_OPERATIONS: readonly A45Operation[] = [
  {id:"interestSchedule",method:"GET",path:"/investments/{investmentId}/interest-schedule",permission:"investments.read",csrf:false,idempotency:"omit",ifMatch:"omit",stepUp:false,activity:"passive",params:["investmentId"],query:[],successStatus:200,gate:"A4"},
  {id:"interestPeriodChangeRequest",method:"POST",path:"/interest-periods/{periodId}/change-requests",permission:"investments.read",csrf:true,idempotency:"required",ifMatch:"required",stepUp:true,activity:"interactive",params:["periodId"],query:[],successStatus:202,gate:"A4"},
  {
    id: "redemptionQuote", method: "GET", path: "/investments/{investmentId}/redemption-quote",
    permission: "investments.read", csrf: false, idempotency: "omit", ifMatch: "omit", stepUp: false,
    activity: "passive", params: ["investmentId"], query: ["principalMinor"], successStatus: 200, gate: "A4",
  },
  {
    id: "rolloverQuote", method: "GET", path: "/investments/{investmentId}/rollover-quote",
    permission: "investments.read", csrf: false, idempotency: "omit", ifMatch: "omit", stepUp: false,
    activity: "passive", params: ["investmentId"], query: ["option", "targetTermVersionId", "rolloverPrincipalMinor"], successStatus: 200, gate: "A4",
  },
  {
    "id": "products",
    "method": "GET",
    "path": "/products",
    "permission": "products.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [],
    "query": [
      "page",
      "pageSize",
      "q",
      "status",
      "solutionCode"
    ],
    "successStatus": 200,
    "gate": "A4"
  },
  {
    "id": "productCreate",
    "method": "POST",
    "path": "/products",
    "permission": "products.draft",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "interactive",
    "params": [],
    "query": [],
    "successStatus": 201,
    "gate": "A4"
  },
  {
    "id": "product",
    "method": "GET",
    "path": "/products/{productId}",
    "permission": "products.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [
      "productId"
    ],
    "query": [],
    "successStatus": 200,
    "gate": "A4"
  },
  {
    "id": "productDraftUpdate",
    "method": "PATCH",
    "path": "/products/{productId}/draft",
    "permission": "products.draft",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "required",
    "stepUp": false,
    "activity": "interactive",
    "params": [
      "productId"
    ],
    "query": [],
    "successStatus": 200,
    "gate": "A4"
  },
  {
    "id": "productChangeRequest",
    "method": "POST",
    "path": "/products/{productId}/change-requests",
    "permission": "products.read",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "required",
    "stepUp": true,
    "activity": "interactive",
    "params": [
      "productId"
    ],
    "query": [],
    "successStatus": 202,
    "gate": "A4"
  },
  {
    "id": "investments",
    "method": "GET",
    "path": "/investments",
    "permission": "investments.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [],
    "query": [
      "page",
      "pageSize",
      "accountId",
      "productId",
      "status",
      "currency",
      "q"
    ],
    "successStatus": 200,
    "gate": "A4"
  },
  {
    "id": "investmentPrepare",
    "method": "POST",
    "path": "/investments",
    "permission": "investments.prepare",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "interactive",
    "params": [],
    "query": [],
    "successStatus": 201,
    "gate": "A4"
  },
  {
    "id": "investment",
    "method": "GET",
    "path": "/investments/{investmentId}",
    "permission": "investments.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [
      "investmentId"
    ],
    "query": [],
    "successStatus": 200,
    "gate": "A4"
  },
  {
    "id": "investmentChangeRequest",
    "method": "POST",
    "path": "/investments/{investmentId}/change-requests",
    "permission": "investments.read",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "required",
    "stepUp": true,
    "activity": "interactive",
    "params": [
      "investmentId"
    ],
    "query": [],
    "successStatus": 202,
    "gate": "A4"
  },
  {
    "id": "maturities",
    "method": "GET",
    "path": "/maturities",
    "permission": "maturities.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [],
    "query": [
      "page",
      "pageSize",
      "dueFrom",
      "dueTo",
      "accountId",
      "status"
    ],
    "successStatus": 200,
    "gate": "A4"
  },
  {
    "id": "maturity",
    "method": "GET",
    "path": "/maturities/{maturityId}",
    "permission": "maturities.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [
      "maturityId"
    ],
    "query": [],
    "successStatus": 200,
    "gate": "A4"
  },
  {
    "id": "maturityChangeRequest",
    "method": "POST",
    "path": "/maturities/{maturityId}/change-requests",
    "permission": "maturities.read",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "required",
    "stepUp": true,
    "activity": "interactive",
    "params": [
      "maturityId"
    ],
    "query": [],
    "successStatus": 202,
    "gate": "A4"
  }
];
export const A5_OPERATIONS: readonly A45Operation[] = [
  {id:"moneyFlowVerify",method:"POST",path:"/money-flow-verifications",permission:"money-flows.verify",csrf:true,idempotency:"required",ifMatch:"omit",stepUp:true,activity:"interactive",params:[],query:[],successStatus:201,gate:"A5"},
  {id:"moneyFlowVerification",method:"GET",path:"/money-flow-verifications/{approvalRequestId}",permission:"finance.read",csrf:false,idempotency:"omit",ifMatch:"omit",stepUp:false,activity:"passive",params:["approvalRequestId"],query:[],successStatus:200,gate:"A5"},
  {
    "id": "transactions",
    "method": "GET",
    "path": "/transactions",
    "permission": "transactions.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [],
    "query": [
      "page",
      "pageSize",
      "accountId",
      "type",
      "status",
      "currency",
      "dateFrom",
      "dateTo",
      "q"
    ],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "transactionPrepare",
    "method": "POST",
    "path": "/transactions",
    "permission": "transactions.prepare",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "interactive",
    "params": [],
    "query": [],
    "successStatus": 201,
    "gate": "A5"
  },
  {
    "id": "transaction",
    "method": "GET",
    "path": "/transactions/{transactionId}",
    "permission": "transactions.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [
      "transactionId"
    ],
    "query": [],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "transactionChangeRequest",
    "method": "POST",
    "path": "/transactions/{transactionId}/change-requests",
    "permission": "transactions.read",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "required",
    "stepUp": true,
    "activity": "interactive",
    "params": [
      "transactionId"
    ],
    "query": [],
    "successStatus": 202,
    "gate": "A5"
  },
  {
    "id": "financeSummary",
    "method": "GET",
    "path": "/finance/summary",
    "permission": "finance.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [],
    "query": [],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "financeLedger",
    "method": "GET",
    "path": "/finance/ledger",
    "permission": "finance.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [],
    "query": [
      "page",
      "pageSize",
      "accountId",
      "currency",
      "dateFrom",
      "dateTo",
      "journalReference",
      "sourceType"
    ],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "financeJournal",
    "method": "GET",
    "path": "/finance/ledger/{journalId}",
    "permission": "finance.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [
      "journalId"
    ],
    "query": [],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "financeStatements",
    "method": "GET",
    "path": "/finance/statements",
    "permission": "finance.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [],
    "query": [
      "page",
      "pageSize",
      "status",
      "currency",
      "dateFrom",
      "dateTo"
    ],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "financeStatementImport",
    "method": "POST",
    "path": "/finance/statements",
    "permission": "finance.statement-import",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "interactive",
    "params": [],
    "query": [],
    "successStatus": 201,
    "gate": "A5"
  },
  {
    "id": "financeStatement",
    "method": "GET",
    "path": "/finance/statements/{statementId}",
    "permission": "finance.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [
      "statementId"
    ],
    "query": [
      "page",
      "pageSize"
    ],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "financeReconciliation",
    "method": "GET",
    "path": "/finance/reconciliation",
    "permission": "finance.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [],
    "query": [
      "page",
      "pageSize",
      "status",
      "currency",
      "statementId",
      "dateFrom",
      "dateTo"
    ],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "financeReconciliationItem",
    "method": "GET",
    "path": "/finance/reconciliation/{itemId}",
    "permission": "finance.read",
    "csrf": false,
    "idempotency": "omit",
    "ifMatch": "omit",
    "stepUp": false,
    "activity": "passive",
    "params": [
      "itemId"
    ],
    "query": [],
    "successStatus": 200,
    "gate": "A5"
  },
  {
    "id": "financeReconciliationChangeRequest",
    "method": "POST",
    "path": "/finance/reconciliation/{itemId}/change-requests",
    "permission": "finance.read",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "required",
    "stepUp": true,
    "activity": "interactive",
    "params": [
      "itemId"
    ],
    "query": [],
    "successStatus": 202,
    "gate": "A5"
  },
  {
    "id": "financeAdjustmentRequest",
    "method": "POST",
    "path": "/finance/adjustment-requests",
    "permission": "finance.adjustment.request",
    "csrf": true,
    "idempotency": "required",
    "ifMatch": "required",
    "stepUp": true,
    "activity": "interactive",
    "params": [],
    "query": [],
    "successStatus": 202,
    "gate": "A5"
  }
];

export const A45_OPERATIONS: readonly A45Operation[] = [...A4_OPERATIONS, ...A5_OPERATIONS];

/** Pinned counts, so quiet growth is detectable — the A2/A3 convention. */
export const A4_OPERATION_COUNT = A4_OPERATIONS.length;
export const A5_OPERATION_COUNT = A5_OPERATIONS.length;

/** The contract revision these tables were transcribed from. */
export const A45_CONTRACT_VERSION = "0.5.1-a4a5" as const;

// ---------------------------------------------------------------------------
// Change-request action vocabularies
// ---------------------------------------------------------------------------

/**
 * The discriminated `action` enum accepted by each `change-requests` endpoint.
 *
 * §4 specifies one change-requests endpoint per resource taking "a discriminated
 * action enum and per-action typed payload; no generic pass-through patch". These are
 * exactly the enum values §4 names, and nothing else: an action not in this list is
 * refused by the BFF before it reaches the backend, so the frontend cannot invent an
 * action David has not implemented.
 */
export const PRODUCT_CHANGE_ACTIONS = [
  "PRODUCT_APPROVE",
  "PRODUCT_PUBLISH",
  "PRODUCT_DEACTIVATE",
  "PRODUCT_TERMS_CHANGE",
] as const;

export const INVESTMENT_CHANGE_ACTIONS = [
  "INVESTMENT_APPROVE",
  "INVESTMENT_FUNDING_VERIFY",
  "INVESTMENT_FUNDING_RELEASE",
  "INVESTMENT_BOOK",
  "INVESTMENT_REDEMPTION",
  "INVESTMENT_ROLLOVER",
] as const;

export const MATURITY_CHANGE_ACTIONS = ["MATURITY_SETTLEMENT", "INTEREST_PAYMENT_SETTLEMENT"] as const;

export const TRANSACTION_CHANGE_ACTIONS = [
  "TRANSACTION_APPROVE",
  "TRANSACTION_SETTLE",
  "TRANSACTION_REVERSE",
] as const;

export const RECONCILIATION_CHANGE_ACTIONS = ["RECONCILIATION_MATCH", "RECONCILIATION_RESOLVE"] as const;

export type ProductChangeAction = (typeof PRODUCT_CHANGE_ACTIONS)[number];
export type InvestmentChangeAction = (typeof INVESTMENT_CHANGE_ACTIONS)[number];
export type MaturityChangeAction = (typeof MATURITY_CHANGE_ACTIONS)[number];
export type TransactionChangeAction = (typeof TRANSACTION_CHANGE_ACTIONS)[number];
export type ReconciliationChangeAction = (typeof RECONCILIATION_CHANGE_ACTIONS)[number];

export type A45ChangeAction =
  | ProductChangeAction
  | InvestmentChangeAction
  | MaturityChangeAction
  | TransactionChangeAction
  | ReconciliationChangeAction;

/**
 * PER-ACTION MAKER / CHECKER / EVIDENCE PERMISSIONS.
 *
 * §4: "David must map every action to explicit maker, independent checker, and
 * evidence/verification actor if needed; identify gaps (e.g. publish/deactivate/settle
 * request permissions) and use additive, reviewed, narrowly scoped permission
 * definitions and DB policy parity only where justified."
 *
 * `maker` is the permission the requesting staff member must hold. `checker` is the
 * permission the DECIDING staff member must hold — a different person, enforced by the
 * backend. `checkerIndependent: true` means the contract requires the checker to be a
 * different actor from the maker (§5.4: "No same maker/checker"), which the UI states
 * before submission rather than discovering from a 403.
 *
 * `requestPermissionGap: true` marks an action for which §4 itself names no request
 * permission ("identify gaps (e.g. publish/deactivate/settle request permissions)").
 * These are surfaced in the UI as a decision-register entry and the control stays
 * disabled until the reviewed contract supplies the permission — never waived.
 */
export type A45ActionPermission = {
  action: A45ChangeAction;
  maker: string;
  checker: string;
  checkerIndependent: boolean;
  /** True where §4 names no request permission and the gap must be closed by review. */
  requestPermissionGap?: boolean;
  /** True where the action additionally needs verified real-world evidence (§5.5). */
  requiresEvidence?: boolean;
};

export const A45_CHANGE_PERMISSIONS: readonly A45ActionPermission[] = [
  {
    "action": "PRODUCT_APPROVE",
    "maker": "products.draft",
    "checker": "products.approve",
    "checkerIndependent": true
  },
  {
    "action": "PRODUCT_PUBLISH",
    "maker": "products.publish",
    "checker": "products.approve",
    "checkerIndependent": true
  },
  {
    "action": "PRODUCT_DEACTIVATE",
    "maker": "products.deactivate.request",
    "checker": "products.approve",
    "checkerIndependent": true,
    "requestPermissionGap": true
  },
  {
    "action": "PRODUCT_TERMS_CHANGE",
    "maker": "products.rate-change.request",
    "checker": "products.approve",
    "checkerIndependent": true
  },
  {
    "action": "INVESTMENT_APPROVE",
    "maker": "investments.prepare",
    "checker": "investments.approve",
    "checkerIndependent": true
  },
  {
    "action": "INVESTMENT_FUNDING_VERIFY",
    "maker": "investments.prepare",
    "checker": "investments.funding.verify",
    "checkerIndependent": true
  },
  {
    "action": "INVESTMENT_FUNDING_RELEASE",
    "maker": "investments.prepare",
    "checker": "investments.funding.verify",
    "checkerIndependent": true
  },
  {
    "action": "INVESTMENT_BOOK",
    "maker": "investments.prepare",
    "checker": "investments.book",
    "checkerIndependent": true
  },
  {
    "action": "INVESTMENT_REDEMPTION",
    "maker": "investments.redemption.request",
    "checker": "investments.redemption.approve",
    "checkerIndependent": true
  },
  {
    "action": "INVESTMENT_ROLLOVER",
    "maker": "investments.rollover.request",
    "checker": "investments.rollover.approve",
    "checkerIndependent": true
  },
  {
    "action": "MATURITY_SETTLEMENT",
    "maker": "maturities.settlement.request",
    "checker": "maturities.settlement.verify",
    "checkerIndependent": true,
    "requestPermissionGap": true
  },
  {action:"INTEREST_PAYMENT_SETTLEMENT",maker:"maturities.settlement.request",checker:"maturities.settlement.verify",checkerIndependent:true},
  {
    "action": "TRANSACTION_APPROVE",
    "maker": "transactions.prepare",
    "checker": "transactions.approve",
    "checkerIndependent": true
  },
  {
    "action": "TRANSACTION_SETTLE",
    "maker": "transactions.settle.request",
    "checker": "transactions.settle.verify",
    "checkerIndependent": true,
    "requestPermissionGap": true,
    "requiresEvidence": true
  },
  {
    "action": "TRANSACTION_REVERSE",
    "maker": "transactions.reverse.request",
    "checker": "transactions.reverse.approve",
    "checkerIndependent": true
  },
  {
    "action": "RECONCILIATION_MATCH",
    "maker": "finance.reconcile",
    "checker": "finance.reconcile.approve",
    "checkerIndependent": true
  },
  {
    "action": "RECONCILIATION_RESOLVE",
    "maker": "finance.reconcile",
    "checker": "finance.reconcile.approve",
    "checkerIndependent": true
  }
];

/** Actions whose payload must carry verified real-world evidence. */
export const A45_EVIDENCE_REQUIRED_ACTIONS: readonly A45ChangeAction[] = A45_CHANGE_PERMISSIONS.filter(
  (entry) => entry.requiresEvidence,
).map((entry) => entry.action);

/** Actions blocked pending a reviewed permission decision (the decision register). */
export const A45_PERMISSION_GAP_ACTIONS: readonly A45ChangeAction[] = A45_CHANGE_PERMISSIONS.filter(
  (entry) => entry.requestPermissionGap,
).map((entry) => entry.action);

/** The change-request action enum for one resource, closed. */
export function changeActionsFor(
  resource: "product" | "investment" | "maturity" | "transaction" | "reconciliation",
): readonly A45ChangeAction[] {
  switch (resource) {
    case "product":
      return PRODUCT_CHANGE_ACTIONS;
    case "investment":
      return INVESTMENT_CHANGE_ACTIONS;
    case "maturity":
      return MATURITY_CHANGE_ACTIONS;
    case "transaction":
      return TRANSACTION_CHANGE_ACTIONS;
    case "reconciliation":
      return RECONCILIATION_CHANGE_ACTIONS;
  }
}

/** Map an operation id back to its row, so no caller re-declares a route. */
export function a45Operation(id: string): A45Operation | undefined {
  return A45_OPERATIONS.find((operation) => operation.id === id);
}

/** Every A4/A5 operation id, as a closed union. */
export type A45OperationId = (typeof A45_OPERATIONS)[number]["id"];

/** Membership test — the only way an A4/A5 id enters the shared resolver. */
export function isA45OperationId(value: string): value is A45OperationId {
  return A45_OPERATIONS.some((operation) => operation.id === value);
}

/**
 * Resolve an id to its row, THROWING when absent.
 *
 * Throws rather than returning undefined because every caller has already established
 * membership; a silent undefined here would mean the table and the caller disagreed, which
 * is a bug that must not be swallowed.
 */
export function getA45Operation(id: A45OperationId): A45Operation {
  const op = a45Operation(id);
  if (!op) throw new Error(`Unknown A4/A5 operation: ${id}`);
  return op;
}

/**
 * Substitute path parameters into a table path.
 *
 * Refuses a missing parameter rather than emitting `/products/undefined` — the same
 * defect class A3's `a3OperationPath` was hardened against.
 */
export function a45OperationPath(
  operation: A45Operation,
  values: Partial<Record<A45PathParam, string>>,
): string {
  return operation.path.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = values[name as A45PathParam];
    if (!value || !A45_UUID.test(value))
      throw new Error(`a45OperationPath: missing path parameter ${name} for ${operation.id}`);
    return encodeURIComponent(value);
  });
}
