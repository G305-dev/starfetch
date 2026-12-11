/**
 * A3 QUERY VALIDATION — the only way an A3 query string reaches a signed request.
 *
 * Same design as `a2-query.ts`, and deliberately a separate module rather than a
 * shared one: the SAME SPELLING MEANS DIFFERENT THINGS IN DIFFERENT SECTIONS. In
 * A2, `status` is a staff or approval status. In A3, `status` is a QUARANTINE
 * status while an account status is spelled `accountStatus`. Merging the two maps
 * would make one section's filter silently accept the other's value, and the
 * backend would answer `VALIDATION_FAILED` for a control that looked valid.
 *
 * The rules, and why each exists:
 *
 *  1. **Allow-list per operation**, derived from the table's `query` column. A
 *     parameter the operation does not declare is REFUSED (400), never forwarded
 *     and never silently dropped. A silently dropped filter produces a list that
 *     looks right and is not — which is worse than an error, because nobody
 *     investigates a list that appears to work.
 *  2. **Value validation, not just key validation.** Enums against the contract's
 *     own enumerations, `page`/`pageSize` bounded integers, `q` at 2–80
 *     characters (the backend's `A3_POLICY.searchMin/searchMax`), UUIDs for
 *     `accountId`/`investorId`, booleans as the literal strings `true`/`false`,
 *     and `accountReference` against the `SF[IJC]-` reference format.
 *  3. **Canonical serialisation**: the table's order, `encodeURIComponent` on
 *     every value, nothing else. The signer receives exactly this string as
 *     `rawQuery`, so the bytes signed and the bytes sent are one string.
 *  4. **No empty values**: `page=` and `q=` are dropped rather than sent empty, so
 *     a blank filter is the same request as no filter.
 */

import { type A3Operation, type A3OperationId, getA3Operation } from "./operations-a3";
import {
  INVESTOR_TYPE_FILTERS,
  INVESTOR_ACCOUNT_STATUS_FILTERS,
  KYC_STATUSES,
  QUARANTINE_STATUSES,
} from "./a3-enums";
import { A3_POLICY } from "./a3-contracts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * An account reference: `SF` + `I`/`J`/`C` + `-` + 10 characters of the backend's
 * Crockford-style alphabet (`0-9A-HJKMNP-TV-Z`, which omits I, L, O and U to avoid
 * transcription errors). The service's own regex, copied exactly.
 */
const ACCOUNT_REF_RE = /^SF[IJC]-[0-9A-HJKMNP-TV-Z]{10}$/;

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

const bool: Validator = (value) =>
  value === "true" || value === "false" ? { ok: true, value } : { ok: false, reason: "Must be true or false" };

const uuid: Validator = (value) =>
  UUID_RE.test(value) ? { ok: true, value: value.toLowerCase() } : { ok: false, reason: "Identifier must be a UUID" };

/**
 * A search term. The backend trims and then requires 2–80 characters; a
 * 1-character search is a 400, so it is refused here with a sentence the operator
 * can act on instead of a backend validation failure.
 *
 * The character class is the A2 one plus nothing: letters, digits, space and the
 * punctuation a name, email fragment or reference actually contains. Control
 * characters and newlines are excluded because they would end up in a log line.
 */
const search: Validator = (value) => {
  const trimmed = value.trim();
  if (trimmed.length < A3_POLICY.searchMin || trimmed.length > A3_POLICY.searchMax) {
    return { ok: false, reason: `Search must be ${A3_POLICY.searchMin}–${A3_POLICY.searchMax} characters` };
  }
  if (!/^[\p{L}\p{N} .,'@_+\-]+$/u.test(trimmed)) {
    return { ok: false, reason: "Search contains characters that are not allowed" };
  }
  return { ok: true, value: trimmed };
};

const accountReference: Validator = (value) => {
  const ref = value.trim().toUpperCase();
  return ACCOUNT_REF_RE.test(ref)
    ? { ok: true, value: ref }
    : { ok: false, reason: "Account reference must look like SFI-XXXXXXXXXX" };
};

/**
 * Every query parameter A3 will ever send, and its validator.
 *
 * Adding a name here without adding it to an operation's `query` column does
 * nothing: the allow-list is the intersection, and the contract test asserts that
 * no parameter is accepted on an operation whose document does not declare it.
 */
export const A3_QUERY_VALIDATORS: Record<string, Validator> = {
  page: boundedInt(1, 10_000, "Page"),
  pageSize: boundedInt(1, A3_POLICY.pageSizeMax, "Page size"),
  q: search,
  accountType: oneOf(INVESTOR_TYPE_FILTERS, "Account type"),
  /*
   * 1.1.0-a3c: joint MEMBERSHIP is its own filter. It is not an identity type, so
   * it cannot ride on `accountType` — `accountType=JOINT` is a 400 now.
   */
  jointMember: bool,
  accountStatus: oneOf(INVESTOR_ACCOUNT_STATUS_FILTERS, "Account status"),
  kycStatus: oneOf(KYC_STATUSES, "KYC status"),
  deactivated: bool,
  status: oneOf(QUARANTINE_STATUSES, "Status"),
  accountId: uuid,
  investorId: uuid,
  linked: bool,
  accountReference,
};

export type A3QueryResult =
  | { ok: true; query: string }
  | { ok: false; parameter: string; reason: string };

/**
 * Builds the canonical query string for an A3 operation.
 *
 * Keys the operation does not declare are refused; declared keys with invalid
 * values are refused; `undefined`, `null` and `""` are omitted. Order follows the
 * table, so two callers assembling the same filters produce byte-identical
 * queries and therefore the same signature.
 */
export function buildA3Query(
  operation: A3OperationId | A3Operation,
  input: Record<string, string | number | undefined | null> = {},
): A3QueryResult {
  const op = typeof operation === "string" ? getA3Operation(operation) : operation;

  const undeclared = Object.keys(input).filter((key) => !op.query.includes(key as never));
  if (undeclared.length > 0) {
    return { ok: false, parameter: undeclared[0], reason: "This operation does not accept that filter" };
  }

  const parts: string[] = [];
  for (const key of op.query) {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === "") continue;
    const value = String(raw);
    const validator = A3_QUERY_VALIDATORS[key];
    if (!validator) {
      // An operation declares a parameter no validator knows: a TABLE bug, not a
      // caller bug. Refused rather than forwarded unvalidated.
      return { ok: false, parameter: key, reason: "Filter has no validator" };
    }
    const verdict = validator(value);
    if (!verdict.ok) return { ok: false, parameter: key, reason: verdict.reason };
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(verdict.value)}`);
  }

  return { ok: true, query: parts.join("&") };
}

/** Exported for the contract test: proves every declared parameter has a validator. */
export function a3UndeclaredValidators(): string[] {
  const declared = new Set<string>();
  for (const op of [getA3Operation("investors"), getA3Operation("quarantine"), getA3Operation("portfolios"), getA3Operation("portfolio")]) {
    for (const key of op.query) declared.add(key);
  }
  return [...declared].filter((key) => !Object.prototype.hasOwnProperty.call(A3_QUERY_VALIDATORS, key));
}
