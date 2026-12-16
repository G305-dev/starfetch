/**
 * A4/A5 MONEY AND DATE PRIMITIVES — integers only, never floating point.
 *
 * Contract §3 is unambiguous: "All money: integer minor-unit decimal strings (not JSON
 * numbers) … No browser Number(), floating point, unsafe rounding or JS date arithmetic
 * for commercial terms."
 *
 * WHY THIS FILE EXISTS RATHER THAN CALLING `money()` DIRECTLY
 * ----------------------------------------------------------
 * The shared `money()` in `contracts.ts` already formats a BigInt minor-unit string and
 * returns "Not available" for a null. That is correct and this module reuses it. What
 * it does NOT provide, and what A4/A5 need, is:
 *
 *   1. Convert an operator-entered NGN amount with exact integer arithmetic.
 *   2. **A three-way distinction between null, zero and unavailable.** Contract §4:
 *      "null means unavailable, never zero." A null `expectedReturnMinor` must render as
 *      "Not available", a genuine "0" must render as ₦0.00, and neither may be confused
 *      with the other. That is a money-semantics decision, so it lives here.
 *   3. **Currency-scale awareness.** §3: "Currency scale according to supported
 *      contracted currency; NGN two decimal places." A currency whose scale is not
 *      known must not be guessed at 2 — it is rendered with a caveat instead.
 *   4. **No aggregation across currencies.** §3: "no mixed-currency sums." This module
 *      refuses to add two different currencies rather than producing a number that
 *      looks authoritative and is meaningless.
 *
 * EVERY function here is pure and has no React dependency, so contract tests can call
 * it directly without a DOM.
 */

import { money } from "./contracts";

/**
 * Currencies whose minor-unit scale this build is authorised to render.
 *
 * §3 says "NGN in first supported financial operations unless policy explicitly
 * approved for more currencies; old records in other currencies remain visible
 * separately." So NGN is the only currency with a CONFIRMED scale (2). Any other code
 * still renders — old records must stay visible — but `isScaleConfirmed` returns false
 * and the UI labels the figure as showing "minor units as recorded" rather than
 * silently assuming two decimals.
 *
 * The scales below are the ISO 4217 minor-unit exponents, used ONLY to decide how many
 * digits to show. They are not commercial terms and do not authorise a conversion.
 */
const CONFIRMED_SCALES: Readonly<Record<string, number>> = {
  NGN: 2,
};

/** ISO 4217 minor-unit exponents, for display of legacy records only. */
const ISO_SCALES: Readonly<Record<string, number>> = {
  NGN: 2,
  USD: 2,
  GBP: 2,
  EUR: 2,
  GHS: 2,
  ZAR: 2,
  KES: 2,
  XOF: 0,
  JPY: 0,
};

export type MoneyProblem =
  { kind: "absent" } | { kind: "malformed"; detail: string } | { kind: "ok"; minor: string };

/**
 * Validate a wire amount without converting it.
 *
 * Returns `absent` for null/undefined (a legitimate "not measured"), `malformed` for
 * anything that is not an integer string, and `ok` with the string UNCHANGED. Crucially
 * this never calls `Number()`: a 18-digit NGN amount exceeds `Number.MAX_SAFE_INTEGER`
 * and would silently lose precision.
 */
export function readMinor(value: unknown): MoneyProblem {
  if (value === null || value === undefined) return { kind: "absent" };
  if (typeof value !== "string") return { kind: "malformed", detail: "Money was not a string." };
  if (!/^-?\d+$/.test(value))
    return { kind: "malformed", detail: "Money was not an integer minor-unit string." };
  return { kind: "ok", minor: value };
}

/** True when this currency's minor-unit scale is confirmed for this build. */
export function isScaleConfirmed(currency: string): boolean {
  return Object.prototype.hasOwnProperty.call(CONFIRMED_SCALES, currency);
}

/**
 * Is this currency's scale known at all?
 *
 * A code absent from both tables is rendered as raw minor units with a caveat, never
 * divided by 100 on the assumption that it behaves like NGN.
 */
export function isScaleKnown(currency: string): boolean {
  return Object.prototype.hasOwnProperty.call(ISO_SCALES, currency);
}

/**
 * Format an amount for display, distinguishing absent from zero.
 *
 * - `null` / `undefined` → the `absentText` ("Not available"), NOT ₦0.00. §4.
 * - a genuine `"0"` → ₦0.00, which is a real and different fact.
 * - a malformed string → a visible error string, never a silent zero.
 */
export function formatMinor(
  value: string | null | undefined,
  currency = "NGN",
  absentText = "Not available",
): string {
  const problem = readMinor(value);
  if (problem.kind === "absent") return absentText;
  if (problem.kind === "malformed") return "Amount unavailable";
  if (!isScaleKnown(currency)) {
    // No scale known: show the integer and say so, rather than inventing decimals.
    return `${problem.minor} minor units (${currency} scale not confirmed)`;
  }
  if (ISO_SCALES[currency] === 0) return currency + " " + BigInt(problem.minor).toLocaleString("en-GB");
  return money(problem.minor, currency);
}

/**
 * Operator input → minor-unit string, with an explicit reason when refused.
 *
 * The form accepts a decimal NGN amount with at most two fractional digits.
 */
export function parseAmountInput(
  raw: string,
  options: { maxMinor?: string; allowZero?: boolean } = {},
): { ok: true; minor: string } | { ok: false; reason: string } {
  const text = raw.trim();
  if (!text) return { ok: false, reason: "Enter an amount." };
  // Refuse scientific notation, exponents, thousands separators and currency symbols
  // outright: each would be a different parse rule from the backend's.
  if (/[eE]/.test(text))
    return { ok: false, reason: "Enter a plain decimal amount, not scientific notation." };
  if (/,/.test(text)) return { ok: false, reason: "Enter digits only, without thousands separators." };
  const cleaned = text;
  if (!/^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.test(cleaned)) {
    return { ok: false, reason: "Use digits with at most two decimal places, e.g. 250000.00." };
  }
  const [whole, fraction = ""] = cleaned.split(".");
  let minor: bigint;
  try {
    minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");
  } catch {
    return { ok: false, reason: "That amount could not be read as a whole number of minor units." };
  }
  if (minor < 0n) return { ok: false, reason: "Amount cannot be negative." };
  if (minor === 0n && options.allowZero !== true)
    return { ok: false, reason: "Amount must be greater than zero." };
  if (options.maxMinor !== undefined) {
    try {
      if (minor > BigInt(options.maxMinor))
        return { ok: false, reason: "Amount exceeds the maximum this record allows." };
    } catch {
      return { ok: false, reason: "The maximum could not be read." };
    }
  }
  // Refuse an amount that would exceed a 64-bit signed range, which no ledger should hold.
  if (minor > 9_223_372_036_854_775_807n) return { ok: false, reason: "Amount is too large to record." };
  return { ok: true, minor: minor.toString() };
}

/**
 * Compare two minor-unit strings WITHOUT converting to Number.
 *
 * Returns -1, 0 or 1. Used for the "insufficient available balance" pre-check, which
 * must be exact: a float comparison of two 16-digit amounts is not.
 */
export function compareMinor(a: string, b: string): number {
  const left = readMinor(a);
  const right = readMinor(b);
  if (left.kind !== "ok" || right.kind !== "ok")
    throw new Error("compareMinor: both values must be integer minor-unit strings");
  const bigLeft = BigInt(left.minor);
  const bigRight = BigInt(right.minor);
  return bigLeft < bigRight ? -1 : bigLeft > bigRight ? 1 : 0;
}

/**
 * Sum a list of amounts in ONE currency.
 *
 * §3 forbids mixed-currency sums, so this is the only addition this build performs, it
 * takes a single currency, and it throws rather than guessing if an amount is malformed.
 * The UI must not call this across currencies — `sumByCurrency` enforces that by
 * grouping first.
 */
export function sumMinor(amounts: ReadonlyArray<string | null | undefined>): bigint {
  let total = 0n;
  for (const amount of amounts) {
    if (amount === null || amount === undefined) continue; // absent is not zero, but it is not a summand either
    const problem = readMinor(amount);
    if (problem.kind !== "ok") throw new Error("sumMinor: refusing to sum a malformed amount");
    total += BigInt(problem.minor);
  }
  return total;
}

/**
 * Group amounts by currency and total each separately.
 *
 * Returns one entry per currency. The caller renders them side by side and states that
 * they were NOT converted or combined — the same rule `MoneyTotals` follows for A3's
 * MIXED case, applied here for A5's per-currency ledger summary.
 */
export function sumByCurrency(
  rows: ReadonlyArray<{ currency: string; amountMinor: string | null | undefined }>,
): Array<{ currency: string; totalMinor: string; count: number }> {
  const groups = new Map<string, { total: bigint; count: number }>();
  for (const row of rows) {
    if (row.amountMinor === null || row.amountMinor === undefined) continue;
    const problem = readMinor(row.amountMinor);
    if (problem.kind !== "ok") continue;
    const current = groups.get(row.currency) ?? { total: 0n, count: 0 };
    current.total += BigInt(problem.minor);
    current.count += 1;
    groups.set(row.currency, current);
  }
  return [...groups.entries()]
    .map(([currency, { total, count }]) => ({ currency, totalMinor: total.toString(), count }))
    .sort((a, b) => a.currency.localeCompare(b.currency));
}

// ---------------------------------------------------------------------------
// Dates — display only, never arithmetic on commercial terms
// ---------------------------------------------------------------------------

/** Preserve the service's explicit UTC instant, including its fractional precision. */
export function isUtcInstant(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?Z$/.test(value) &&
    isBusinessDate(value.slice(0, 10))
  );
}
export function formatInstant(value: string | null | undefined, absentText = "Not available"): string {
  return isUtcInstant(value) ? value : absentText;
}

/** Business dates have no time zone. Validate the date and display it unchanged. */
export function formatBusinessDate(value: string | null | undefined, absentText = "Not available"): string {
  return isBusinessDate(value) ? value : absentText;
}

/** True when a string is a well-formed calendar business date. */
export function isBusinessDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}

/**
 * Days between two business dates, as a whole number.
 *
 * This is the ONE date computation permitted, and only because `tenorDays` is a
 * contract field the backend also returns: the UI shows the server's value when present
 * and only falls back to this for a label. It uses UTC midnights so no DST or local
 * offset can change the count, and it never feeds a payable amount.
 */
export function daysBetweenBusinessDates(from: string, to: string): number | null {
  if (!isBusinessDate(from) || !isBusinessDate(to)) return null;
  const start = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const end = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.round((end - start) / 86_400_000);
}

/**
 * A rate in basis points, rendered as a percentage WITHOUT floating point division.
 *
 * `annualRateBps` is an integer (contract §4: "annualRateBps (nullable)"). 1250 bps is
 * 12.50%. Doing this with `/ 100` on a Number would be lossless for realistic values,
 * but this file's rule is integers only, so it is done in BigInt and formatted by hand.
 * A null rate is "Not available" — never 0%, which would be a false commercial term.
 */
export function formatBasisPoints(
  bps: string | number | null | undefined,
  absentText = "Not available",
): string {
  if (bps === null || bps === undefined) return absentText;
  if (typeof bps === "number" ? !Number.isSafeInteger(bps) : !/^\d+$/.test(bps)) return absentText;
  let value: bigint;
  try {
    value = typeof bps === "number" ? BigInt(Math.trunc(bps)) : BigInt(bps);
  } catch {
    return absentText;
  }
  if (value < 0n) return absentText;
  const whole = value / 100n;
  const fraction = (value % 100n).toString().padStart(2, "0");
  return `${whole}.${fraction}%`;
}
