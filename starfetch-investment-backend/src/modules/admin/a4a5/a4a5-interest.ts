/**
 * Phase A4/A5 (0.4.0 → 0.5.0-a4a5) — backend-authoritative SIMPLE interest, early-redemption penalty, withholding tax and
 * periodic interest, in integer minor units with exact BigInt rational arithmetic (no floating point anywhere). Pure
 * functions: the services quote with them, the approval handler re-computes them under lock at approval time, and the
 * database re-derives the stored arithmetic (CHECKs + a4a5_interest_minor / a4a5_round_minor, migrations 26–27).
 *
 *   interest(P, from, to) = round(P × annualRateBps × yearFraction / 10000)       (POL-21 simple interest, POL-03 policy)
 *     yearFraction: ACT_365 = days/365 · ACT_360 = days/360 · ACT_366_LEAP = Σ days in leap years/366 + other days/365
 *   penalty               = round(attributableInterest × penaltyBps / 10000)       (POL-04, ≤ interest, never principal)
 *   taxable               = interest (GROSS_INTEREST: DEC-2 #3, before penalty) | interest − penalty (synthetic only)
 *   tax                   = round(taxable × whtRateBps / 10000)
 *   net interest          = interest − penalty − tax   (≥ 0: principal is never reduced)
 * round = the policy rounding mode: FLOOR (0.4.0 codes, unchanged) or HALF_UP (nearest kobo, ties up; DEC-2 #1).
 *
 * Periodic interest (MONTHLY / QUARTERLY): period k ends on start + k·m months (day clamped to month end from the ORIGINAL
 * start day); a period ending on/after maturity is the final (possibly short) period and settles with the maturity /
 * rollover. Each period's interest is the CUMULATIVE interest from the start date to its end minus what was already
 * credited (same for tax), so rounding never accumulates and Σ periods + final = interest(P, start, maturity) exactly.
 * A partial redemption accrues interest only on the redeemed principal from the start date; the remaining principal keeps
 * accruing on its own terms, so repeated partials never count the same principal-day twice.
 */
import { CALCULATION_POLICIES, WHT_POLICIES } from './a4a5.constants';

/** Shape of a WHT_POLICIES entry (a future confirmed entry uses status CONFIRMED with every field set). */
interface WhtPolicyShape {
  status: string;
  rateBps: number;
  base: string | null;
  syntheticBase: string;
  applicability: string | null;
  timing: string | null;
  remittance: string | null;
}

export const DAY_MS = 86_400_000;
const BPS = 10_000n;

export class InterestError extends Error {}

function nonNegInt(v: bigint | number, field: string): bigint {
  const b = typeof v === 'bigint' ? v : BigInt(v);
  if (b < 0n) throw new InterestError(`${field} must not be negative`);
  return b;
}

/** Whole UTC calendar days from `from` (inclusive) to `to` (exclusive); dates are UTC midnights. */
export function daysBetween(from: Date, to: Date): number {
  const d = Math.round((to.getTime() - from.getTime()) / DAY_MS);
  return d < 0 ? 0 : d;
}

export function dayBasisOf(policyCode: string): bigint {
  const p = (CALCULATION_POLICIES as Record<string, { dayBasis: number }>)[policyCode];
  if (!p) throw new InterestError(`unknown calculation policy ${policyCode}`);
  if (p.dayBasis === 0) throw new InterestError(`calculation policy ${policyCode} has no single day basis; use interestMinor()`);
  return BigInt(p.dayBasis);
}

export type DayCount = 'ACT_365' | 'ACT_360' | 'ACT_366_LEAP';
export type Rounding = 'FLOOR' | 'HALF_UP';
export interface CalcPolicy {
  code: string;
  dayCount: DayCount;
  rounding: Rounding;
}

export function calcPolicy(code: string): CalcPolicy {
  const p = (CALCULATION_POLICIES as unknown as Record<string, { dayCount: DayCount; rounding: Rounding }>)[code];
  if (!p) throw new InterestError(`unknown calculation policy ${code}`);
  return { code, dayCount: p.dayCount, rounding: p.rounding };
}

/** Display dimensions of a calculation policy code (null for no code / an unknown code); never used for arithmetic. */
export function policyDims(code: string | null): { dayCountConvention: DayCount | null; roundingMode: Rounding | null } {
  const p = code === null ? undefined : (CALCULATION_POLICIES as unknown as Record<string, { dayCount: DayCount; rounding: Rounding } | undefined>)[code];
  return { dayCountConvention: p?.dayCount ?? null, roundingMode: p?.rounding ?? null };
}

/** Rounding mode of a calculation policy code; null (legacy rows without a code) = FLOOR. */
export function roundingOf(code: string | null): Rounding {
  return code === null ? 'FLOOR' : calcPolicy(code).rounding;
}

/** num / den rounded to an integer: FLOOR, or HALF_UP (nearest; an exact half rounds up). num ≥ 0, den > 0. */
export function roundDiv(num: bigint, den: bigint, mode: Rounding): bigint {
  if (num < 0n || den <= 0n) throw new InterestError('roundDiv needs num ≥ 0 and den > 0');
  return mode === 'FLOOR' ? num / den : (2n * num + den) / (2n * den);
}

/** amount × bps / 10000 under `mode` (penalty, tax). */
export function percentOf(amount: bigint, bps: number, mode: Rounding): bigint {
  return roundDiv(nonNegInt(amount, 'amount') * nonNegInt(bps, 'bps'), BPS, mode);
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** Exact year fraction num/den of [from, to) (UTC dates) under a day-count convention. */
export function yearFraction(from: Date, to: Date, dayCount: DayCount): { num: bigint; den: bigint; days: number } {
  const days = daysBetween(from, to);
  if (dayCount === 'ACT_365') return { num: BigInt(days), den: 365n, days };
  if (dayCount === 'ACT_360') return { num: BigInt(days), den: 360n, days };
  // ACT_366_LEAP: split at every 1 January; leap-year days / 366, other days / 365 → (366·d365 + 365·d366) / 133590.
  let d365 = 0;
  let d366 = 0;
  let cur = from.getTime();
  const end = from.getTime() + days * DAY_MS;
  while (cur < end) {
    const y = new Date(cur).getUTCFullYear();
    const next = Math.min(Date.UTC(y + 1, 0, 1), end);
    const seg = Math.round((next - cur) / DAY_MS);
    if (isLeap(y)) d366 += seg;
    else d365 += seg;
    cur = next;
  }
  return { num: 366n * BigInt(d365) + 365n * BigInt(d366), den: 133_590n, days };
}

/** Simple interest on `principal` over [from, to) under a calculation policy (code or resolved). */
export function interestMinor(policy: string | CalcPolicy, principal: bigint, annualRateBps: number, from: Date, to: Date): bigint {
  const p = typeof policy === 'string' ? calcPolicy(policy) : policy;
  const yf = yearFraction(from, to, p.dayCount);
  return roundDiv(nonNegInt(principal, 'principal') * nonNegInt(annualRateBps, 'annualRateBps') * yf.num, BPS * yf.den, p.rounding);
}

/** UTC midnight `days` after `d`. */
export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * DAY_MS);
}

/** `anchor` + `months` calendar months, the day clamped to the month end (from the ORIGINAL anchor day: 31 Jan → 28/29 Feb → 31 Mar). */
export function addMonthsClamped(anchor: Date, months: number): Date {
  const y = anchor.getUTCFullYear();
  const m = anchor.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(anchor.getUTCDate(), last)));
}

export interface SchedulePeriod {
  sequence: number;
  periodStart: Date;
  periodEnd: Date;
}

/**
 * INTERIM periods of a periodic schedule (each ends strictly before maturity). The final period [last end, maturity) is not
 * a row: it settles with the maturity settlement / rollover. AT_MATURITY (or a tenor shorter than one period) → [].
 */
export function periodSchedule(start: Date, maturity: Date, frequencyMonths: number): SchedulePeriod[] {
  if (!(frequencyMonths > 0)) return [];
  const out: SchedulePeriod[] = [];
  let prev = start;
  for (let k = 1; k <= 1200; k++) {
    const end = addMonthsClamped(start, k * frequencyMonths);
    if (end.getTime() >= maturity.getTime()) break;
    out.push({ sequence: k, periodStart: prev, periodEnd: end });
    prev = end;
  }
  return out;
}

export interface PeriodFigures {
  daysInPeriod: number;
  cumulativeGrossMinor: bigint;
  priorGrossMinor: bigint;
  grossInterestMinor: bigint;
  whtRateBps: number;
  cumulativeTaxMinor: bigint;
  priorTaxMinor: bigint;
  taxWithheldMinor: bigint;
  netInterestMinor: bigint;
}

/** Figures of one periodic interest credit (cumulative-difference method; WHT on gross, no penalty). */
export function periodFigures(
  policy: string | CalcPolicy,
  principal: bigint,
  annualRateBps: number,
  accrualStart: Date,
  periodStart: Date,
  periodEnd: Date,
  prior: { grossMinor: bigint; taxMinor: bigint },
  wht: Pick<WhtResolution, 'rateBps'> | null,
): PeriodFigures {
  const p = typeof policy === 'string' ? calcPolicy(policy) : policy;
  const cumulative = interestMinor(p, principal, annualRateBps, accrualStart, periodEnd);
  const gross = cumulative - prior.grossMinor;
  const rate = wht?.rateBps ?? 0;
  const cumTax = percentOf(cumulative, rate, p.rounding);
  const tax = cumTax - prior.taxMinor;
  if (gross < 0n || tax < 0n || tax > gross) throw new InterestError('PERIOD_FIGURES_INCONSISTENT');
  return {
    daysInPeriod: daysBetween(periodStart, periodEnd),
    cumulativeGrossMinor: cumulative,
    priorGrossMinor: prior.grossMinor,
    grossInterestMinor: gross,
    whtRateBps: rate,
    cumulativeTaxMinor: cumTax,
    priorTaxMinor: prior.taxMinor,
    taxWithheldMinor: tax,
    netInterestMinor: gross - tax,
  };
}

/** Simple interest on `principal` for `days` at `annualRateBps` (floor to the minor unit). */
export function simpleInterest(principal: bigint, annualRateBps: number, days: number, dayBasis: bigint = 365n): bigint {
  const p = nonNegInt(principal, 'principal');
  const r = nonNegInt(annualRateBps, 'annualRateBps');
  const d = nonNegInt(days, 'days');
  return (p * r * d) / (BPS * dayBasis);
}

export function penaltyOf(attributableInterest: bigint, penaltyBps: number, mode: Rounding = 'FLOOR'): bigint {
  const i = nonNegInt(attributableInterest, 'interest');
  const b = nonNegInt(penaltyBps, 'penaltyBps');
  if (b > BPS) throw new InterestError('penaltyBps must be ≤ 10000');
  return roundDiv(i * b, BPS, mode);
}

export interface WhtResolution {
  code: string;
  rateBps: number;
  base: 'GROSS_INTEREST' | 'INTEREST_AFTER_PENALTY';
  /** CONFIRMED (usable in production), SYNTHETIC (synthetic mode only), or UNCONFIRMED (blocked: TAX_POLICY_NOT_CONFIRMED). */
  status: 'CONFIRMED' | 'SYNTHETIC' | 'UNCONFIRMED';
}

/**
 * Resolves a withholding-tax policy code. Production (synthetic=false): only a policy whose base / applicability / timing /
 * remittance are all confirmed is usable; WHT_10PCT_V1 is UNCONFIRMED. Synthetic mode: the explicitly labelled synthetic base.
 */
export function resolveWht(code: string | null, synthetic: boolean): WhtResolution | null {
  if (code === null) return null;
  const p = (WHT_POLICIES as unknown as Record<string, WhtPolicyShape>)[code];
  if (!p) return null;
  const confirmed = p.status === 'CONFIRMED' && p.base !== null && p.applicability !== null && p.timing !== null && p.remittance !== null;
  if (confirmed) return { code, rateBps: p.rateBps, base: p.base as WhtResolution['base'], status: 'CONFIRMED' };
  if (synthetic) return { code, rateBps: p.rateBps, base: p.syntheticBase as WhtResolution['base'], status: 'SYNTHETIC' };
  return { code, rateBps: p.rateBps, base: (p.base ?? p.syntheticBase) as WhtResolution['base'], status: 'UNCONFIRMED' };
}

export interface Deductions {
  grossInterestMinor: bigint;
  penaltyBps: number;
  penaltyMinor: bigint;
  taxableInterestMinor: bigint;
  whtRateBps: number;
  taxWithheldMinor: bigint;
  netInterestMinor: bigint;
}

/** Penalty (optional) then tax on `gross`. Throws when the deductions would exceed the interest (principal protected). */
export function deductions(gross: bigint, penaltyBps: number, wht: Pick<WhtResolution, 'rateBps' | 'base'> | null, mode: Rounding = 'FLOOR'): Deductions {
  const penalty = penaltyBps > 0 ? penaltyOf(gross, penaltyBps, mode) : 0n;
  const taxable = wht === null ? 0n : wht.base === 'GROSS_INTEREST' ? gross : gross - penalty;
  const rate = wht?.rateBps ?? 0;
  const tax = percentOf(taxable, rate, mode);
  const net = gross - penalty - tax;
  if (net < 0n) throw new InterestError('DEDUCTIONS_EXCEED_INTEREST');
  return { grossInterestMinor: gross, penaltyBps, penaltyMinor: penalty, taxableInterestMinor: taxable, whtRateBps: rate, taxWithheldMinor: tax, netInterestMinor: net };
}

export interface RedemptionInput {
  outstandingPrincipalMinor: bigint;
  redeemPrincipalMinor: bigint;
  annualRateBps: number;
  dayBasis: bigint;
  startDate: Date;
  valueDate: Date;
  penaltyBps: number;
  wht: Pick<WhtResolution, 'rateBps' | 'base'> | null;
  /** Calculation policy (day count + rounding). Omitted = the 0.4.0 floor rule on `dayBasis`. */
  policy?: string | CalcPolicy;
}

export interface RedemptionFigures extends Deductions {
  type: 'FULL' | 'PARTIAL';
  daysElapsed: number;
  principalMinor: bigint;
  outstandingBeforeMinor: bigint;
  outstandingAfterMinor: bigint;
  netPayableMinor: bigint;
}

/** Early redemption of `redeemPrincipalMinor` (1 ≤ amount ≤ outstanding) on `valueDate`. */
export function redemptionFigures(i: RedemptionInput): RedemptionFigures {
  if (i.redeemPrincipalMinor < 1n || i.redeemPrincipalMinor > i.outstandingPrincipalMinor) throw new InterestError('REDEMPTION_EXCEEDS_OUTSTANDING');
  const days = daysBetween(i.startDate, i.valueDate);
  const p = i.policy === undefined ? null : typeof i.policy === 'string' ? calcPolicy(i.policy) : i.policy;
  const gross = p ? interestMinor(p, i.redeemPrincipalMinor, i.annualRateBps, i.startDate, i.valueDate) : simpleInterest(i.redeemPrincipalMinor, i.annualRateBps, days, i.dayBasis);
  const d = deductions(gross, i.penaltyBps, i.wht, p?.rounding ?? 'FLOOR');
  const after = i.outstandingPrincipalMinor - i.redeemPrincipalMinor;
  return {
    ...d,
    type: after === 0n ? 'FULL' : 'PARTIAL',
    daysElapsed: days,
    principalMinor: i.redeemPrincipalMinor,
    outstandingBeforeMinor: i.outstandingPrincipalMinor,
    outstandingAfterMinor: after,
    netPayableMinor: i.redeemPrincipalMinor + d.netInterestMinor,
  };
}

export interface MaturityFigures extends Deductions {
  principalMinor: bigint;
  /** principal + LIFE-TIME net interest (gross − tax over the whole tenor). */
  netPayableMinor: bigint;
  /** Periodic interest / tax already credited by settled interest periods (0 for AT_MATURITY). */
  periodicGrossPaidMinor: bigint;
  periodicTaxPaidMinor: bigint;
  /** What this settlement posts: life-time figures minus what periodic credits already posted. */
  remainingInterestMinor: bigint;
  remainingTaxMinor: bigint;
  remainingNetPayableMinor: bigint;
}

export interface PaidToDate {
  grossMinor: bigint;
  taxMinor: bigint;
}
const NOTHING_PAID: PaidToDate = { grossMinor: 0n, taxMinor: 0n };

/**
 * Settlement at maturity: life-time interest on the outstanding principal, tax (no penalty); with periodic interest the
 * settlement posts only the remainder (life-time − already credited), so nothing is paid twice.
 */
export function maturityFigures(principal: bigint, interest: bigint, wht: Pick<WhtResolution, 'rateBps' | 'base'> | null, mode: Rounding = 'FLOOR', paid: PaidToDate = NOTHING_PAID): MaturityFigures {
  const d = deductions(interest, 0, wht, mode);
  const remInterest = interest - paid.grossMinor;
  const remTax = d.taxWithheldMinor - paid.taxMinor;
  if (remInterest < 0n || remTax < 0n || remTax > remInterest) throw new InterestError('PERIODIC_PAID_EXCEEDS_TOTAL');
  return {
    ...d,
    principalMinor: principal,
    netPayableMinor: principal + d.netInterestMinor,
    periodicGrossPaidMinor: paid.grossMinor,
    periodicTaxPaidMinor: paid.taxMinor,
    remainingInterestMinor: remInterest,
    remainingTaxMinor: remTax,
    remainingNetPayableMinor: principal + remInterest - remTax,
  };
}

export type RolloverOption = 'PRINCIPAL_ONLY' | 'PRINCIPAL_PLUS_NET_INTEREST' | 'CUSTOM_PARTIAL_PRINCIPAL';

export interface RolloverFigures extends MaturityFigures {
  option: RolloverOption;
  newPrincipalMinor: bigint;
  cashCreditMinor: bigint;
}

/**
 * Rollover split. PRINCIPAL_ONLY → new principal = principal; PRINCIPAL_PLUS_NET_INTEREST → principal + remaining net
 * interest; CUSTOM_PARTIAL_PRINCIPAL (DEC-2 #2) → the custom amount (1 ≤ x ≤ principal, integer minor units). Everything not
 * rolled over (principal − x + remaining net interest) is credited to investor cash (2010) — never paid to a bank here.
 */
export function rolloverFigures(
  principal: bigint,
  interest: bigint,
  wht: Pick<WhtResolution, 'rateBps' | 'base'> | null,
  option: RolloverOption,
  mode: Rounding = 'FLOOR',
  opts: { customPrincipalMinor?: bigint | null; paid?: PaidToDate } = {},
): RolloverFigures {
  const m = maturityFigures(principal, interest, wht, mode, opts.paid ?? NOTHING_PAID);
  const remainingNet = m.remainingInterestMinor - m.remainingTaxMinor;
  let newPrincipal: bigint;
  if (option === 'PRINCIPAL_ONLY') newPrincipal = principal;
  else if (option === 'PRINCIPAL_PLUS_NET_INTEREST') newPrincipal = principal + remainingNet;
  else {
    const x = opts.customPrincipalMinor;
    if (x === undefined || x === null || x < 1n || x > principal) throw new InterestError('ROLLOVER_AMOUNT_INVALID');
    newPrincipal = x;
  }
  return { ...m, option, newPrincipalMinor: newPrincipal, cashCreditMinor: principal + remainingNet - newPrincipal };
}

/** Stringifies every bigint of a figures object (API shape: minor units as decimal strings). */
export function minorStrings<T extends object>(o: T): { [K in keyof T]: T[K] extends bigint ? string : T[K] } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) out[k] = typeof v === 'bigint' ? v.toString() : v;
  return out as { [K in keyof T]: T[K] extends bigint ? string : T[K] };
}
