/**
 * A4/A5 QUERY VALIDATION — a canonical query string, or a refusal.
 *
 * Contract §3: "Query page, pageSize, q, status plus listed filters only; bounded page
 * sizes and deterministic ordering."
 *
 * WHY A VALIDATOR PER PARAMETER RATHER THAN A GENERIC PASS-THROUGH
 * ----------------------------------------------------------------
 * The gateway is a signing proxy, so anything it forwards it also signs. A filter the
 * frontend did not validate is therefore a filter the backend must either accept
 * blindly or reject, and neither is acceptable: the first means the browser can probe
 * undocumented query surface; the second means an operator gets a 400 for a control the
 * UI offered them.
 *
 * So every parameter a table row declares has an entry here, and an operation declaring
 * a parameter with no validator is refused as a TABLE BUG rather than forwarded
 * unvalidated — the same rule `a3-query.ts` follows.
 *
 * DETERMINISTIC ORDER
 * -------------------
 * The query string is built in the TABLE's declared order, not in the order the browser
 * sent it, because the request is HMAC-signed over exact bytes: two semantically equal
 * queries must not produce two different signatures. This is what makes an idempotent
 * retry actually replay the same request.
 *
 * WHAT IS DELIBERATELY STRICT
 * ---------------------------
 *   - `pageSize` is capped. §3 says "bounded page sizes"; an unbounded page size is a
 *     denial-of-service against the backend dressed as a filter.
 *   - `page` and `pageSize` are positive integers with no leading `+`, no decimals.
 *   - Dates must be `YYYY-MM-DD` calendar dates, because §3 distinguishes business dates
 *     from timestamps and a timestamp in a `dueFrom` would silently compare differently.
 *   - `q` has a minimum length. A one-character search on a table of 100k rows is a
 *     full scan, and A3 already imposes the same floor.
 *   - An unknown enum value is REFUSED rather than forwarded: forwarding it would let
 *     the browser test backend enum surface, and the backend would answer 400 with a
 *     message about a filter the UI should never have offered.
 */

import { a45Operation, type A45Operation, type A45QueryParam } from "./operations-a45";

/** §3: bounded page sizes. 100 matches the admin tables' own maximum. */
export const A45_PAGE_SIZE_MAX = 100;
export const A45_PAGE_SIZE_DEFAULT = 25;
/** A3's floor, kept identical so a search box behaves the same across sections. */
export const A45_SEARCH_MIN = 2;
export const A45_SEARCH_MAX = 80;

export type A45QueryResult = { ok: true; query: string } | { ok: false; parameter: string; reason: string };

type Validator = (raw: string) => { ok: true; value: string } | { ok: false; reason: string };

const reject = (reason: string) => ({ ok: false as const, reason });
const accept = (value: string) => ({ ok: true as const, value });

/** Positive integer, no sign, no leading zeros beyond "0" itself. */
function positiveInt(raw: string, max?: number): ReturnType<Validator> {
  if (!/^\d{1,9}$/.test(raw)) return reject("must be a whole number");
  const value = Number(raw);
  if (value < 1) return reject("must be at least 1");
  if (max !== undefined && value > max) return reject(`must be ${max} or less`);
  return accept(String(value));
}

const validatePage: Validator = (raw) => positiveInt(raw, 100_000);

const validatePageSize: Validator = (raw) => positiveInt(raw, A45_PAGE_SIZE_MAX);

const validateSearch: Validator = (raw) => {
  const trimmed = raw.trim();
  if (trimmed.length < A45_SEARCH_MIN) return reject(`must be at least ${A45_SEARCH_MIN} characters`);
  if (trimmed.length > A45_SEARCH_MAX) return reject(`must be at most ${A45_SEARCH_MAX} characters`);
  // No control characters: a newline in a query parameter would be re-encoded by the
  // signer differently from how the browser displayed it.
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return reject("contains characters that are not allowed");
  return accept(trimmed);
};

/** `YYYY-MM-DD`, and a REAL calendar date (2026-02-30 is refused). */
const validateBusinessDate: Validator = (raw) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return reject("must be a date in YYYY-MM-DD form");
  const year = Number(raw.slice(0, 4));
  const month = Number(raw.slice(5, 7));
  const day = Number(raw.slice(8, 10));
  if (month < 1 || month > 12) return reject("must be a real calendar date");
  // Day-of-month check without a Date object, so no timezone can shift the answer.
  const daysInMonth = [
    31,
    (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (day < 1 || day > daysInMonth[month - 1]) return reject("must be a real calendar date");
  return accept(raw);
};

/** An opaque identifier filter — a UUID. Human references are not accepted here (§4). */
const validateIdFilter: Validator = (raw) => {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(raw)) return reject("must be an identifier");
  return accept(raw.toLowerCase());
};

/** An ISO 4217-style code. Uppercase, three letters, no digits. */
const validateCurrency: Validator = (raw) => {
  if (!/^[A-Z]{3}$/.test(raw)) return reject("must be a three-letter currency code");
  return accept(raw);
};

/** Closed enum helper. An unlisted value is refused, never forwarded. */
const enumValidator =
  (allowed: readonly string[]): Validator =>
  (raw) =>
    allowed.includes(raw) ? accept(raw) : reject("is not a recognised value");

/** A short free-text reference filter. Bounded and control-character free. */
const validateReference: Validator = (raw) => {
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 40) return reject("must be 3–40 characters");
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return reject("contains characters that are not allowed");
  return accept(trimmed);
};

/**
 * The enum vocabularies this build will accept.
 *
 * These are the CONTRACT's documented values (contract §4 lifecycle lists), transcribed
 * once. A value the backend adds later is refused here until this table is updated — which
 * is the correct direction of failure for a filter: an unlisted filter must not silently
 * narrow a result set, because a narrowed result that looks complete is worse than an
 * explicit refusal.
 */
const PRODUCT_STATUSES = ["DRAFT","APPROVED","PUBLISHED","DEACTIVATED"] as const;
const SOLUTION_CODES = ["FIXED_NOTE","DISCRETIONARY_PORTFOLIO_MANAGEMENT","NON_DISCRETIONARY_PORTFOLIO_MANAGEMENT"] as const;
const INVESTMENT_STATUSES=["DRAFT","FUNDING_PENDING","FUNDED","FUNDING_RELEASED","BOOKED","MATURED","REDEEMED","ROLLED_OVER"] as const;
const MATURITY_STATUSES=["SCHEDULED","SETTLED","REDEEMED","ROLLED_OVER"] as const;
const TRANSACTION_TYPES=["DEPOSIT","WITHDRAWAL"] as const;
const TRANSACTION_STATUSES=["DRAFT","AWAITING_SETTLEMENT","POSTED","FAILED","REVERSED"] as const;
const STATEMENT_STATUSES=["IMPORTED","RECONCILED"] as const;
const RECONCILIATION_STATUSES=["UNMATCHED","CANDIDATE","MATCHED","EXCEPTION","RESOLVED"] as const;
/**
 * ONE VALIDATOR PER DECLARED QUERY PARAMETER.
 *
 * The `Record<A45QueryParam, Validator>` type is the guard: adding a parameter to
 * `A45QueryParam` without adding a validator is a compile error, so a new filter can
 * never be forwarded unvalidated by omission.
 */
export const A45_QUERY_VALIDATORS: Record<A45QueryParam, Validator> = {
  page: validatePage,
  pageSize: validatePageSize,
  q: validateSearch,
  status: (raw) => {
    /*
     * `status` is a SHARED SPELLING across four resources, as it is in A3:
     * product status, investment status, maturity status, transaction status,
     * statement status and reconciliation status are six different vocabularies.
     * The union is accepted here and the individual TABLE ROW decides which
     * resource it means; each list page sends only the values its own enum offers.
     */
    const union = [
      ...PRODUCT_STATUSES,
      ...INVESTMENT_STATUSES,
      ...MATURITY_STATUSES,
      ...TRANSACTION_STATUSES,
      ...STATEMENT_STATUSES,
      ...RECONCILIATION_STATUSES,
    ];
    return (union as readonly string[]).includes(raw) ? accept(raw) : reject("is not a recognised status");
  },
  solutionCode: enumValidator(SOLUTION_CODES),
  accountId: validateIdFilter,
  productId: validateIdFilter,
  currency: validateCurrency,
  dueFrom: validateBusinessDate,
  dueTo: validateBusinessDate,
  type: enumValidator(TRANSACTION_TYPES),
  dateFrom: validateBusinessDate,
  dateTo: validateBusinessDate,
  journalReference: validateReference,
  sourceType: enumValidator(["FINANCIAL_TRANSACTION","INVESTMENT_BOOKING","MATURITY_SETTLEMENT","REVERSAL","ADJUSTMENT","INVESTMENT_REDEMPTION","INVESTMENT_ROLLOVER"]),
  statementId: validateIdFilter,
  targetTermVersionId: validateIdFilter,
  option: enumValidator(["PRINCIPAL_ONLY", "PRINCIPAL_PLUS_NET_INTEREST", "CUSTOM_PARTIAL_PRINCIPAL"]),
  rolloverPrincipalMinor: (raw) => /^[1-9][0-9]{0,14}$/.test(raw) ? accept(raw) : reject("must be a positive minor-unit integer string"),
  principalMinor: (raw) => /^[1-9][0-9]{0,14}$/.test(raw) ? accept(raw) : reject("must be a positive minor-unit integer string"),
};

/**
 * Build the canonical query string for one operation.
 *
 * Returns `ok:false` with the offending parameter named, so the BFF can answer a 400 that
 * tells the operator which control was refused rather than a generic "bad request".
 */
export function buildA45Query(
  operation: string | A45Operation,
  input: Record<string, string | number | undefined | null> = {},
): A45QueryResult {
  const op = typeof operation === "string" ? a45Operation(operation) : operation;
  if (!op) return { ok: false, parameter: "operation", reason: "Unknown operation" };

  // A parameter the row does not declare is refused. This is the allow-list.
  const undeclared = Object.keys(input).filter((key) => !op.query.includes(key as A45QueryParam));
  if (undeclared.length > 0) {
    return { ok: false, parameter: undeclared[0], reason: "This operation does not accept that filter" };
  }

  if(op.id==="rolloverQuote"){
    const custom=input.option==="CUSTOM_PARTIAL_PRINCIPAL", supplied=input.rolloverPrincipalMinor!==undefined&&input.rolloverPrincipalMinor!==null&&input.rolloverPrincipalMinor!=="";
    if(custom!==supplied)return {ok:false,parameter:"rolloverPrincipalMinor",reason:"Rollover principal is required only for a custom partial rollover."};
  }

  const parts: string[] = [];
  // TABLE ORDER, not caller order — see the note on deterministic signing.
  for (const key of op.query) {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") continue;
    if (key === "status") {
      const states: Record<string, readonly string[]> = {
        products: PRODUCT_STATUSES,
        investments: INVESTMENT_STATUSES,
        maturities: MATURITY_STATUSES,
        transactions: TRANSACTION_STATUSES,
        financeStatements: STATEMENT_STATUSES,
        financeReconciliation: RECONCILIATION_STATUSES,
      };
      if (!states[op.id]?.includes(String(raw)))
        return { ok: false, parameter: key, reason: "Status does not belong to this resource." };
    }
    const validator = A45_QUERY_VALIDATORS[key];
    if (!validator) {
      // A row declaring a parameter with no validator is a table bug. Refuse it.
      return { ok: false, parameter: key, reason: "Filter has no validator" };
    }
    const verdict = validator(String(raw));
    if (!verdict.ok) return { ok: false, parameter: key, reason: verdict.reason };
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(verdict.value)}`);
  }

  // A `dueFrom` after a `dueTo` is a range that can only ever be empty; refusing it
  // saves an operator from reading an empty table as "nothing is due".
  if (op.query.includes("dueFrom") && op.query.includes("dueTo")) {
    const from = input.dueFrom ? String(input.dueFrom) : null;
    const to = input.dueTo ? String(input.dueTo) : null;
    if (from && to && from > to) {
      return { ok: false, parameter: "dueFrom", reason: "The start of the range is after its end" };
    }
  }
  if (op.query.includes("dateFrom") && op.query.includes("dateTo")) {
    const from = input.dateFrom ? String(input.dateFrom) : null;
    const to = input.dateTo ? String(input.dateTo) : null;
    if (from && to && from > to) {
      return { ok: false, parameter: "dateFrom", reason: "The start of the range is after its end" };
    }
  }

  /*
   * THE QUERY IS RETURNED BARE — NO LEADING `?`.
   *
   * `upstream.ts` composes `path + (query ? "?" + query : "")`, so a builder that includes its
   * own `?` produces `products??page=1&pageSize=25`. The upstream then sees the first `?` as the
   * separator and a filter literally named `?page`, which every real backend would either reject
   * or silently ignore — an ignored filter being the worse outcome, because the operator sees
   * unfiltered data and believes it is filtered.
   *
   * A2 and A3 both return the bare form. This now matches them, and §11 of the contract test
   * asserts the agreement rather than trusting it.
   */
  return { ok: true, query: parts.join("&") };
}

/** Exposed for the contract test, so it can prove every parameter has a validator. */
export const A45_QUERY_PARAM_NAMES = Object.keys(A45_QUERY_VALIDATORS) as A45QueryParam[];
