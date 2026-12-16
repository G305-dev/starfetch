/**
 * A2 QUERY VALIDATION — the only way a query string reaches a signed request.
 *
 * A1 has exactly one query parameter and it is a fixed literal
 * (`reason=reissue`); the BFF's `OPERATION_QUERY` map is empty of user input by
 * design. A2 is different: every governance list is filtered by the operator, so
 * the query genuinely comes from the browser. That makes the query string a
 * signed, attacker-influenced part of the request, and it needs its own rules.
 *
 * THE RULES, AND WHY EACH EXISTS
 * ------------------------------
 *  1. **Allow-list per operation.** `ALLOWED_QUERY` is derived from the operation
 *     table's `query` column, not written here by hand. A parameter the operation
 *     does not declare is REFUSED (400), never forwarded and never silently
 *     dropped — a silently dropped filter produces a list that looks correct and
 *     is not, which is worse than an error.
 *  2. **Value validation, not just key validation.** Enums are checked against
 *     the contract's own enumerations; page/pageSize are bounded integers; `from`
 *     and `to` must be ISO-8601 UTC with a `Z`; `staffId` and `targetStaffId` must
 *     be UUIDs. The backend rejects all of these too (unknown category → 400), so
 *     validating here does not add a security boundary — it stops the frontend
 *     from generating a request that cannot succeed and then blaming the backend.
 *  3. **Canonical serialisation.** Parameters are emitted in the order the
 *     operation declares them, with `encodeURIComponent` on every value and
 *     nothing else. The signer receives exactly this string as `rawQuery`, so the
 *     bytes that are signed and the bytes that are sent are one string, not two
 *     independently-encoded ones.
 *  4. **No empty values.** `page=` and `search=` are dropped rather than sent
 *     empty, so a blank filter is the same request as no filter.
 *
 * The result is either a canonical query string (possibly empty) or a refusal
 * with the offending parameter named, so the UI can point at the right control.
 */

import { type A2Operation, type A2OperationId, A2_ROLE_KEYS, getA2Operation } from "./operations-a2";
import { ALL_APPROVAL_ACTIONS } from "./a3-enums";
import { approvalNames } from "./a45-policy";
import { STAFF_STATUSES, APPROVAL_STATUSES, DECISION_MODES, SECURITY_CATEGORIES, SECURITY_OUTCOMES } from "./a2-enums";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** ISO-8601 UTC with an explicit `Z`. The contract requires the `Z`, so it is enforced. */
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * A search term is free text, but it is bounded and stripped of anything that
 * has no business in a staff-directory search. Newlines and control characters
 * are removed because they would end up in a log line.
 */
const SEARCH_RE = /^[\p{L}\p{N} .,'@_+-]{1,80}$/u;

type Validator = (value: string) => { ok: true; value: string } | { ok: false; reason: string };

const boundedInt = (min: number, max: number, label: string): Validator => (value) => {
  if (!/^\d{1,6}$/.test(value)) return { ok: false, reason: `${label} must be a whole number` };
  const n = Number(value);
  if (n < min || n > max) return { ok: false, reason: `${label} must be between ${min} and ${max}` };
  return { ok: true, value: String(n) };
};

const oneOf = (values: readonly string[], label: string): Validator => (value) => {
  if (!values.includes(value)) return { ok: false, reason: `${label} is not a recognised value` };
  return { ok: true, value };
};

const uuid: Validator = (value) =>
  UUID_RE.test(value) ? { ok: true, value: value.toLowerCase() } : { ok: false, reason: "Identifier must be a UUID" };

const isoUtc: Validator = (value) => {
  if (!ISO_UTC_RE.test(value)) return { ok: false, reason: "Timestamp must be ISO-8601 UTC ending in Z" };
  if (Number.isNaN(new Date(value).getTime())) return { ok: false, reason: "Timestamp is not a real date" };
  return { ok: true, value };
};

/**
 * Every query parameter this frontend will ever send, and its validator.
 *
 * Adding a parameter here without adding it to an operation's `query` column
 * does nothing: the allow-list is the intersection, and the contract test asserts
 * that no parameter is accepted on an operation the OpenAPI document does not
 * declare it for.
 */
export const QUERY_VALIDATORS: Record<string, Validator> = {
  status: oneOf([...STAFF_STATUSES, ...APPROVAL_STATUSES], "Status"),
  role: oneOf(A2_ROLE_KEYS, "Role"),
  search: (value) =>
    SEARCH_RE.test(value) ? { ok: true, value } : { ok: false, reason: "Search must be 1–80 letters, digits, spaces or . , ' @ _ + -" },
  page: boundedInt(1, 10_000, "Page"),
  pageSize: boundedInt(1, 100, "Page size"),
  action: oneOf([...ALL_APPROVAL_ACTIONS,...approvalNames], "Action"),
  targetStaffId: uuid,
  mine: oneOf(["made", "decided"], "Ownership filter"),
  decisionMode: oneOf(DECISION_MODES, "Decision mode"),
  category: oneOf(SECURITY_CATEGORIES, "Category"),
  outcome: oneOf(SECURITY_OUTCOMES, "Outcome"),
  staffId: uuid,
  from: isoUtc,
  to: isoUtc,
};

export type QueryResult =
  | { ok: true; query: string }
  | { ok: false; parameter: string; reason: string };

/**
 * Builds the canonical query string for an operation.
 *
 * `input` is whatever the caller assembled. Keys not declared by the operation are
 * refused; declared keys with invalid values are refused; `undefined`, `null` and
 * `""` are omitted. Order follows the table, not the caller's object, so two
 * callers assembling the same filters produce byte-identical queries and the same
 * signature.
 */
export function buildA2Query(
  operation: A2OperationId | A2Operation,
  input: Record<string, string | number | undefined | null> = {},
): QueryResult {
  const op = typeof operation === "string" ? getA2Operation(operation) : operation;

  const undeclared = Object.keys(input).filter((key) => !op.query.includes(key as never));
  if (undeclared.length > 0) {
    // Named, not enumerated: telling a caller which ONE parameter their operation
    // does not take is enough to fix it, and this string only ever reaches our
    // own client code.
    return { ok: false, parameter: undeclared[0], reason: "This operation does not accept that filter" };
  }

  const parts: string[] = [];
  for (const key of op.query) {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") continue;
    const value = String(raw);
    const validator = QUERY_VALIDATORS[key];
    if (!validator) {
      // An operation declares a parameter no validator knows about: a table bug,
      // not a caller bug. Refused rather than forwarded unvalidated.
      return { ok: false, parameter: key, reason: "Filter has no validator" };
    }
    const verdict = validator(value);
    if (!verdict.ok) return { ok: false, parameter: key, reason: verdict.reason };
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(verdict.value)}`);
  }

  // `from` after `to` is a range that can only return nothing. Refused with a
  // message instead of an empty table that looks like "no events happened".
  const from = input.from ? new Date(String(input.from)).getTime() : null;
  const to = input.to ? new Date(String(input.to)).getTime() : null;
  if (from !== null && to !== null && Number.isFinite(from) && Number.isFinite(to) && from > to) {
    return { ok: false, parameter: "from", reason: "The start of the range is after its end" };
  }

  return { ok: true, query: parts.join("&") };
}
