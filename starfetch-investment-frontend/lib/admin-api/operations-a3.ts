import type { GovernanceTargetType } from "./step-up-registry";

/**
 * THE ADMIN A3 OPERATION TABLE — the 13 Investor & Accounts and Portfolio
 * operations, and nothing else.
 *
 * Transcribed from `ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml` at contract version
 * **1.0.0-a3** (provisional). This is the frontend's ONLY declaration of what the
 * A3 surface may call; the gateway's allow-list for A3 is generated from it, and
 * `scripts/admin-a3-contract-check.ts` re-parses the backend document and asserts
 * this table against it operation for operation, header for header.
 *
 * WHY THIS IS A THIRD TABLE AND NOT A ROW IN A2's
 * -----------------------------------------------
 * The same reason A2 is not a row in A1's. Three properties would be lost by
 * merging:
 *
 *   - `A2_OPERATION_COUNT` is pinned at 30 by the A2 contract test, and A1's at 22.
 *     Adding A3 rows to A2's array would inflate a number that exists to detect
 *     exactly this kind of quiet growth.
 *   - A3's path parameters are four different identifier types (`investorId`,
 *     `accountId`, `bankDetailsId`, `quarantineId`, `portfolioId`), not A2's three.
 *     `a2OperationPath` substitutes only `A2PathParam`.
 *   - A3 declares query parameters A2 has no validator for (`accountType`,
 *     `kycStatus`, `deactivated`, `accountReference`, ...), and several A3
 *     operations take a query the A2 table would refuse outright.
 *
 * Separateness is the property; the tables share the PIPELINE, not the data.
 *
 * WHAT THIS TABLE DELIBERATELY DOES NOT DECIDE
 * --------------------------------------------
 * Two documented facts about 1.0.0-a3 shape the columns below, and both are
 * declared rather than worked around:
 *
 *  1. **Bank-details change requests accept `If-Match` OPTIONALLY.** The OpenAPI
 *     document uses the `IfMatchOptional` parameter for that one operation, and
 *     the service binds the current account version when the header is absent. The
 *     `ifMatch: "optional"` value still exists as a third state (though no A3
 *     operation uses it since 1.1.0-a3c made the bank-details change If-Match
 *     required); it exists for
 *     exactly one row. Sending it is still correct — the UI has the version — so
 *     the BFF validates and forwards it when present and does not require it.
 *
 *  2. **Every A3 mutation is a MAKER REQUEST except bank verification.** Twelve of
 *     the thirteen operations either read or create a `202` approval request; the
 *     single direct action is `POST bank-details/{id}/verification`, which answers
 *     `200` and executes. `successStatus` records which is which so no caller has
 *     to remember.
 *
 * CONTRACT STATUS: PROVISIONAL. David's corrected OpenAPI is outstanding. Nothing
 * here is guessed: every path, query parameter, header requirement and success
 * status is read from the supplied document, and `docs/admin/A3_CONTRACT_DELTA.md`
 * lists the discrepancies found against the controller and service references.
 */

import type { AdminActivity } from "./signing";

export const A3_CONTRACT_VERSION = "1.0.0-a3" as const;

/** The 13 A3 operations. Ids are stable, browser-facing and never upstream paths. */
export type A3OperationId =
  // ── Read: investors ──────────────────────────────────────────────────────
  | "investors"
  | "investor"
  // ── Write: investor deactivation (maker request) ─────────────────────────
  | "investorDeactivate"
  // ── Read: accounts ───────────────────────────────────────────────────────
  | "account"
  // ── Write: account lifecycle (maker requests) ────────────────────────────
  | "accountActivate"
  | "accountChange"
  // ── Read: bank details ───────────────────────────────────────────────────
  | "bankDetails"
  // ── Write: bank details (maker request + the one direct action) ──────────
  | "bankDetailsChange"
  | "bankDetailsVerify"
  // ── Read: quarantine ─────────────────────────────────────────────────────
  | "quarantine"
  // ── Write: quarantine resolution (maker request) ─────────────────────────
  | "quarantineResolve"
  // ── Read: portfolios ─────────────────────────────────────────────────────
  | "portfolios"
  | "portfolio";

/** Path placeholders this table can substitute. `a3OperationPath` accepts only these. */
export type A3PathParam = "investorId" | "accountId" | "bankDetailsId" | "quarantineId" | "portfolioId";

/**
 * Query parameters an A3 operation may receive.
 *
 * Split by family because the contract does not reuse names for different
 * meanings: `status` is a SHARED spelling that means account status on
 * `investors?accountStatus`, quarantine status on `account-quarantine?status`, and
 * does not appear on `portfolios` at all. The per-operation `query` column below
 * is what actually binds a parameter to an operation; this union only enumerates
 * the spellings the validator map must cover.
 */
export type A3QueryParam =
  // Paging, on every list.
  | "page"
  | "pageSize"
  // Investors list.
  | "q"
  | "accountType"
  // 1.1.0-a3c: JOINT is a MEMBERSHIP relationship, not an investor identity type.
  // `accountType` accepts INDIVIDUAL | CORPORATE | UNCLASSIFIED only (JOINT → 400);
  // joint membership is filtered with `jointMember=true|false` instead.
  | "jointMember"
  | "accountStatus"
  | "kycStatus"
  | "deactivated"
  // Quarantine list.
  | "status"
  // Portfolios list.
  | "accountId"
  | "investorId"
  | "linked"
  | "accountReference";

/**
 * `required` — the backend refuses the request without it.
 * `omit` — the operation must NOT carry it; the BFF strips it rather than
 *          trusting whatever the browser sent, so a signed request can never
 *          advertise a guarantee the operation does not have.
 * `optional` — the contract declares the header OPTIONAL. NO A3 OPERATION USES
 *          THIS AS OF 1.1.0-a3c: the bank-details change request used to be the
 *          one optional case, and David's acceptance correction made `If-Match`
 *          REQUIRED there (missing → 428 PRECONDITION_REQUIRED). The state is
 *          kept because the comparator still distinguishes it, and a future
 *          optional header must not be silently treated as required or stripped.
 */
export type A3HeaderRequirement = "required" | "omit" | "optional";

export type A3Operation = {
  id: A3OperationId;
  method: "GET" | "POST";
  /** Path relative to `/api/v1/admin`. */
  path: string;
  /**
   * The permission the operation is gated by, for DISPLAY and for pre-flight
   * capability checks. It is never an authorization decision: the backend
   * re-checks every request, and every button is driven from `availableActions`
   * rather than from a role name.
   *
   * `change-requests` is gated by `accounts.read` on the ROUTE with the
   * action-specific maker permission applied per `change`. This column records the
   * route permission; `A3_CHANGE_PERMISSIONS` records the per-action ones.
   */
  permission: string;
  csrf: boolean;
  idempotency: A3HeaderRequirement;
  ifMatch: A3HeaderRequirement;
  stepUp: boolean;
  /** `interactive` can change state; `passive` is a read. */
  activity: AdminActivity;
  /** Path parameters the operation consumes, in order. */
  params: readonly A3PathParam[];
  /** Query parameters the operation accepts. Anything else is refused, not forwarded. */
  query: readonly A3QueryParam[];
  /**
   * Where the `If-Match` value must come from, when the operation takes one.
   * The UI must send the `etag` of the record the user was looking at; the
   * contract forbids substituting a version the user never saw.
   */
  etagSource?: "investor" | "account" | "bankRecord" | "quarantine";
  /** The success status the contract specifies. 200 for reads and verification, 202 for requests. */
  successStatus: 200 | 202;
};

/**
 * THE TABLE — ordered to match the OpenAPI document so a reviewer can diff the two
 * side by side without re-sorting anything.
 */
export const A3_OPERATIONS: readonly A3Operation[] = [
  // ════ Investors ══════════════════════════════════════════════════════════
  {
    id: "investors",
    method: "GET",
    path: "/investors",
    permission: "investors.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    /**
     * The contract's own list, in its own order. `q` is validated to 2–80
     * characters because the backend rejects anything else with
     * `VALIDATION_FAILED` and a frontend that sends a 1-character search has
     * produced a request that cannot succeed.
     */
    query: ["page", "pageSize", "q", "accountType", "jointMember", "accountStatus", "kycStatus", "deactivated"],
    successStatus: 200,
  },
  {
    id: "investor",
    method: "GET",
    path: "/investors/{investorId}",
    permission: "investors.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["investorId"],
    query: [],
    successStatus: 200,
  },
  {
    id: "investorDeactivate",
    method: "POST",
    path: "/investors/{investorId}/deactivation-requests",
    permission: "investors.deactivate.request",
    csrf: true,
    idempotency: "required",
    /**
     * The investor's own version: `"0"` while active, `"1"` once deactivated.
     * `investorVersion()` in the service derives it from `deactivated`, so the
     * detail response's `etag` is the only correct source.
     */
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["investorId"],
    query: [],
    etagSource: "investor",
    successStatus: 202,
  },

  // ════ Accounts ═══════════════════════════════════════════════════════════
  {
    id: "account",
    method: "GET",
    path: "/accounts/{accountId}",
    permission: "accounts.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["accountId"],
    query: [],
    successStatus: 200,
  },
  {
    id: "accountActivate",
    method: "POST",
    path: "/accounts/{accountId}/activation-requests",
    permission: "accounts.activate.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["accountId"],
    query: [],
    etagSource: "account",
    successStatus: 202,
  },
  {
    /**
     * ONE route, THREE actions. `change` in the body selects UPDATE, SUSPEND or
     * CLOSE, and each has its OWN maker permission — `accounts.update.request`,
     * `accounts.suspend.request`, `accounts.close.request` — while the route
     * itself is gated by `accounts.read`. `A3_CHANGE_PERMISSIONS` is the per-action
     * mapping and `a3ChangePermission()` is the only reader of it, so a UI cannot
     * offer "Close account" to someone holding only the amend permission.
     */
    id: "accountChange",
    method: "POST",
    path: "/accounts/{accountId}/change-requests",
    permission: "accounts.read",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["accountId"],
    query: [],
    etagSource: "account",
    successStatus: 202,
  },

  // ════ Bank details ═══════════════════════════════════════════════════════
  {
    id: "bankDetails",
    method: "GET",
    path: "/accounts/{accountId}/bank-details",
    permission: "bank-details.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["accountId"],
    query: [],
    successStatus: 200,
  },
  {
    id: "bankDetailsChange",
    method: "POST",
    path: "/accounts/{accountId}/bank-details/change-requests",
    permission: "bank-details.change.request",
    csrf: true,
    idempotency: "required",
    /**
     * If-Match is REQUIRED here as of 1.1.0-a3c.
     *
     * 1.0.0-a3 declared `IfMatchOptional` on this one operation and the service
     * bound the current account version when the header was absent. David's
     * acceptance correction replaced that with a required `IfMatch`: missing →
     * 428 PRECONDITION_REQUIRED, stale → 409 RESOURCE_VERSION_STALE.
     *
     * The header carries the ACCOUNT `etag` (= `BankDetails.accountVersion`), not
     * the bank record's own version — the change request targets the account.
     */
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["accountId"],
    query: [],
    etagSource: "account",
    successStatus: 202,
  },
  {
    /**
     * THE ONLY DIRECT ACTION IN A3. `200`, not `202`. It executes.
     *
     * Every other A3 write is a maker request that changes nothing until a
     * different staff member approves it. This one records an evidence check and
     * takes effect immediately, which is why its step-up operation
     * (`accounts.bank-details.verify`) is bound to the BANK RECORD and its
     * version, not to the account.
     */
    id: "bankDetailsVerify",
    method: "POST",
    path: "/bank-details/{bankDetailsId}/verification",
    permission: "bank-details.verify",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["bankDetailsId"],
    query: [],
    etagSource: "bankRecord",
    successStatus: 200,
  },

  // ════ Account quarantine ═════════════════════════════════════════════════
  {
    id: "quarantine",
    method: "GET",
    path: "/account-quarantine",
    permission: "accounts.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    /** `status` is OPEN or RESOLVED here — NOT an account status. */
    query: ["page", "pageSize", "status"],
    successStatus: 200,
  },
  {
    id: "quarantineResolve",
    method: "POST",
    path: "/account-quarantine/{quarantineId}/resolution-requests",
    permission: "accounts.update.request",
    csrf: true,
    idempotency: "required",
    ifMatch: "required",
    stepUp: true,
    activity: "interactive",
    params: ["quarantineId"],
    query: [],
    etagSource: "quarantine",
    successStatus: 202,
  },

  // ════ Portfolios (read-only) ═════════════════════════════════════════════
  {
    id: "portfolios",
    method: "GET",
    path: "/portfolios",
    permission: "portfolios.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: [],
    query: ["page", "pageSize", "accountId", "investorId", "linked", "accountReference"],
    successStatus: 200,
  },
  {
    id: "portfolio",
    method: "GET",
    path: "/portfolios/{portfolioId}",
    permission: "portfolios.read",
    csrf: false,
    idempotency: "omit",
    ifMatch: "omit",
    stepUp: false,
    activity: "passive",
    params: ["portfolioId"],
    /**
     * The DETAIL takes page/pageSize for its nested TRANSACTION page, which is
     * independent of the holdings cap. That independence is why the detail has to
     * paginate its own transactions rather than slicing a list the backend already
     * truncated.
     */
    query: ["page", "pageSize"],
    successStatus: 200,
  },
] as const;

export const A1_OPERATION_COUNT = 22;
export const A2_OPERATION_COUNT = 30;
export const A3_OPERATION_COUNT = 13;

const BY_ID = new Map<A3OperationId, A3Operation>(A3_OPERATIONS.map((op) => [op.id, op]));

export function getA3Operation(id: A3OperationId): A3Operation {
  const op = BY_ID.get(id);
  if (!op) throw new Error(`Unknown A3 operation: ${id}`);
  return op;
}

export function isA3OperationId(value: string): value is A3OperationId {
  return BY_ID.has(value as A3OperationId);
}

/** Every operation that writes. */
export const A3_MUTATING_OPERATIONS = A3_OPERATIONS.filter((op) => op.method === "POST");

/** Every operation that spends a step-up token: all six writes, including the direct verification. */
export const A3_STEP_UP_OPERATIONS = A3_OPERATIONS.filter((op) => op.stepUp);

/** The single operation that executes rather than queueing an approval. */
export const A3_DIRECT_OPERATIONS = A3_OPERATIONS.filter((op) => op.successStatus === 200 && op.method === "POST");

// ---------------------------------------------------------------------------
// Per-action permissions (the one route that carries three of them)
// ---------------------------------------------------------------------------

/**
 * `POST accounts/{id}/change-requests` is gated by `accounts.read` on the route
 * and by an ACTION-SPECIFIC maker permission on the body's `change` value. These
 * are the contract's own keys, copied from `A3_APPROVAL_ACTIONS` in the backend's
 * `investor-accounts.constants.ts`.
 */
export const A3_CHANGE_PERMISSIONS = {
  UPDATE: "accounts.update.request",
  SUSPEND: "accounts.suspend.request",
  CLOSE: "accounts.close.request",
} as const;

export type A3Change = keyof typeof A3_CHANGE_PERMISSIONS;

export function a3ChangePermission(change: string): string | null {
  return Object.prototype.hasOwnProperty.call(A3_CHANGE_PERMISSIONS, change)
    ? A3_CHANGE_PERMISSIONS[change as A3Change]
    : null;
}

/**
 * The seven A3 approval actions and their maker/checker permissions, mirrored from
 * the backend constants so the UI can name the permission a blocked action needs
 * without a second round trip. These are DISPLAY values: the backend decides.
 */
export const A3_APPROVAL_ACTIONS = {
  INVESTOR_DEACTIVATE: { maker: "investors.deactivate.request", checker: "investors.deactivate.approve", targetType: "investor_user" },
  ACCOUNT_ACTIVATE: { maker: "accounts.activate.request", checker: "accounts.activate.approve", targetType: "investment_account" },
  ACCOUNT_AMEND: { maker: "accounts.update.request", checker: "accounts.change.approve", targetType: "investment_account" },
  ACCOUNT_SUSPEND: { maker: "accounts.suspend.request", checker: "accounts.change.approve", targetType: "investment_account" },
  ACCOUNT_CLOSE: { maker: "accounts.close.request", checker: "accounts.change.approve", targetType: "investment_account" },
  BANK_DETAILS_CHANGE: { maker: "bank-details.change.request", checker: "bank-details.change.approve", targetType: "investment_account" },
  ACCOUNT_QUARANTINE_RESOLVE: { maker: "accounts.update.request", checker: "accounts.change.approve", targetType: "account_quarantine" },
} as const;

export type A3ApprovalAction = keyof typeof A3_APPROVAL_ACTIONS;
export const A3_APPROVAL_ACTION_NAMES = Object.keys(A3_APPROVAL_ACTIONS) as A3ApprovalAction[];

export function isA3ApprovalAction(value: string): value is A3ApprovalAction {
  return Object.prototype.hasOwnProperty.call(A3_APPROVAL_ACTIONS, value);
}

/** The step-up operation name for a maker request: `governance.request.<ACTION>`. */
export function a3StepUpOperation(action: A3ApprovalAction): string {
  return `governance.request.${action}`;
}

/**
 * The step-up request shape the browser assembles for `POST governance/step-up`.
 *
 * `payloadHash` is the SHA-256 of the exact UTF-8 body bytes that will be sent.
 * The binding comes from the detail response's `stepUp.<ACTION>` — never from
 * values the UI assembled itself — because operation, target, targetType and
 * version are the backend's statement of what it will honour.
 */
export type A3StepUpBinding = {
  operation: string;
  /** Narrowed to the registry union — see `step-up-registry.ts`. */
  targetType: GovernanceTargetType;
  targetId: string;
  targetVersion: number;
};

/**
 * Every action's step-up KEY as it appears in each detail response's `stepUp` map.
 * The keys differ between the investor detail (`DEACTIVATE`), the account detail
 * (`ACCOUNT_*`), the bank details (`BANK_DETAILS_CHANGE`, plus each record's own
 * `verify.stepUp`) and quarantine (`RESOLVE`), and the contract is explicit that
 * they are not interchangeable.
 */
export const A3_STEP_UP_KEYS = {
  DEACTIVATE: "DEACTIVATE",
  ACCOUNT_ACTIVATE: "ACCOUNT_ACTIVATE",
  ACCOUNT_AMEND: "ACCOUNT_AMEND",
  ACCOUNT_SUSPEND: "ACCOUNT_SUSPEND",
  ACCOUNT_CLOSE: "ACCOUNT_CLOSE",
  BANK_DETAILS_CHANGE: "BANK_DETAILS_CHANGE",
  RESOLVE: "RESOLVE",
} as const;

export type A3StepUpKey = (typeof A3_STEP_UP_KEYS)[keyof typeof A3_STEP_UP_KEYS];

// ---------------------------------------------------------------------------
// Path substitution
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Resolves an operation's concrete path, substituting ONLY the placeholders the
 * operation declares.
 *
 * Every substituted value must be a UUID. A3 has no `roleKey`-style enum
 * parameter, so the check is uniform — and it is not cosmetic: the backend uses
 * `ParseUUIDPipe` on all five identifiers, and a signed request carrying a
 * malformed segment is a 400 that the operator would read as a system failure.
 * Returns `null` rather than a partially-substituted path.
 */
export function a3OperationPath(
  op: A3Operation,
  values: Partial<Record<A3PathParam, string>> = {},
): string | null {
  let path = op.path;
  for (const param of op.params) {
    const raw = values[param];
    if (typeof raw !== "string" || raw.length === 0) return null;
    if (!UUID_RE.test(raw)) return null;
    const safe = raw.toLowerCase();
    const token = `{${param}}`;
    if (!path.includes(token)) return null;
    path = path.replace(token, safe);
  }
  if (/\{[A-Za-z]+\}/.test(path)) return null;
  return path;
}

/** Exported for the contract test: every operation id, so all 13 can be counted. */
export function a3OperationIds(): A3OperationId[] {
  return A3_OPERATIONS.map((op) => op.id);
}
