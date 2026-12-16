/**
 * 0.5.0-a4a5 — calculation policies (DEC-2 #1: actual days, nearest kobo, 365 default, 360 / 366-leap options), periodic
 * interest (monthly / quarterly, cumulative-difference rounding), custom partial-principal rollover (DEC-2 #2) and WHT on
 * gross interest before the penalty (DEC-2 #3). Exact BigInt arithmetic; every expected value is worked out in the comment.
 */
import {
  addMonthsClamped,
  calcPolicy,
  deductions,
  InterestError,
  interestMinor,
  maturityFigures,
  percentOf,
  periodFigures,
  periodSchedule,
  redemptionFigures,
  rolloverFigures,
  roundDiv,
  yearFraction,
} from './a4a5-interest';
import { CALCULATION_POLICIES, DEFAULT_CALCULATION_POLICY, MANAGEMENT_TERM_DEFAULTS, WHT_POLICIES } from './a4a5.constants';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const iso = (x: Date) => x.toISOString().slice(0, 10);
const GROSS = { rateBps: 1000, base: 'GROSS_INTEREST' as const };
const P365 = 'SIMPLE_ACT365_HALFUP_V2';
const P360 = 'SIMPLE_ACT360_HALFUP_V1';
const P366 = 'SIMPLE_ACT366LEAP_HALFUP_V1';
const ONE_MILLION_NGN = 100_000_000n; // kobo

describe('rounding (exact rational, no floating point)', () => {
  it('HALF_UP rounds an exact half kobo up, FLOOR truncates', () => {
    expect(roundDiv(5n, 2n, 'HALF_UP')).toBe(3n);
    expect(roundDiv(5n, 2n, 'FLOOR')).toBe(2n);
    expect(roundDiv(5n, 4n, 'HALF_UP')).toBe(1n); // 1.25
    expect(roundDiv(7n, 4n, 'HALF_UP')).toBe(2n); // 1.75
    expect(roundDiv(0n, 7n, 'HALF_UP')).toBe(0n);
    expect(() => roundDiv(-1n, 2n, 'HALF_UP')).toThrow(InterestError);
  });

  it('a half-kobo interest tie: 1 kobo at 50% for 365 days = 0.5 kobo → 1 (HALF_UP), 0 under the superseded floor policy', () => {
    expect(interestMinor(P365, 1n, 5000, d('2027-01-01'), d('2028-01-01'))).toBe(1n);
    expect(interestMinor('SIMPLE_ACT365_FLOOR_V1', 1n, 5000, d('2027-01-01'), d('2028-01-01'))).toBe(0n);
  });

  it('a half-kobo tax tie: 10% of 5,950,685 = 595,068.5 → 595,069', () => {
    expect(percentOf(5_950_685n, 1000, 'HALF_UP')).toBe(595_069n);
    expect(percentOf(5_950_685n, 1000, 'FLOOR')).toBe(595_068n);
  });
});

describe('day-count conventions', () => {
  it('ACT/365: 1,000,000.00 NGN at 12% for 182 days = 5,983,561.64… → 5,983,562 kobo', () => {
    expect(interestMinor(P365, ONE_MILLION_NGN, 1200, d('2027-01-01'), d('2027-07-02'))).toBe(5_983_562n);
  });

  it('ACT/360 uses ACTUAL days (not 30/360): 182 days / 360 = 6,066,666.67 → 6,066,667', () => {
    expect(interestMinor(P360, ONE_MILLION_NGN, 1200, d('2027-01-01'), d('2027-07-02'))).toBe(6_066_667n);
    // 1 Feb → 1 Mar 2027 is 28 actual days (30/360 would count 30).
    expect(yearFraction(d('2027-02-01'), d('2027-03-01'), 'ACT_360')).toEqual({ num: 28n, den: 360n, days: 28 });
  });

  it('ACT/365 across a leap year counts 366 actual days / 365: 12,032,876.71 → 12,032,877', () => {
    expect(interestMinor(P365, ONE_MILLION_NGN, 1200, d('2028-01-01'), d('2029-01-01'))).toBe(12_032_877n);
  });

  it('366-leap option: a whole leap calendar year is exactly one year (12,000,000)', () => {
    expect(interestMinor(P366, ONE_MILLION_NGN, 1200, d('2028-01-01'), d('2029-01-01'))).toBe(12_000_000n);
  });

  it('366-leap option: a non-leap year equals ACT/365', () => {
    expect(interestMinor(P366, ONE_MILLION_NGN, 1200, d('2027-01-01'), d('2027-07-02'))).toBe(5_983_562n);
  });

  it('366-leap option splits at 1 January: 31 days of 2027 / 365 + 60 days of 2028 / 366 → 2,986,391', () => {
    expect(yearFraction(d('2027-12-01'), d('2028-03-01'), 'ACT_366_LEAP')).toEqual({ num: 366n * 31n + 365n * 60n, den: 133_590n, days: 91 });
    expect(interestMinor(P366, ONE_MILLION_NGN, 1200, d('2027-12-01'), d('2028-03-01'))).toBe(2_986_391n);
  });

  it('366-leap option: February 2028 (29 days) / 366 = 950,820 vs ACT/365 953,425', () => {
    expect(interestMinor(P366, ONE_MILLION_NGN, 1200, d('2028-02-01'), d('2028-03-01'))).toBe(950_820n);
    expect(interestMinor(P365, ONE_MILLION_NGN, 1200, d('2028-02-01'), d('2028-03-01'))).toBe(953_425n);
  });

  it('is exact for the largest supported principal under every policy', () => {
    const p = 999_999_999_999_999n;
    for (const code of [P365, P360, P366]) expect(interestMinor(code, p, 100000, d('2026-01-01'), d('2035-12-31')) > 0n).toBe(true);
    expect(interestMinor(P360, p, 100000, d('2026-01-01'), d('2026-12-27'))).toBe((2n * p * 100000n * 360n + 10000n * 360n) / (2n * 10000n * 360n));
  });

  it('policy table: default 365 half-up; the 0.4.0 floor code is superseded, not deleted', () => {
    expect(DEFAULT_CALCULATION_POLICY).toBe(P365);
    expect(MANAGEMENT_TERM_DEFAULTS.calculationPolicyCode).toBe(P365);
    expect(calcPolicy(P365)).toEqual({ code: P365, dayCount: 'ACT_365', rounding: 'HALF_UP' });
    expect(CALCULATION_POLICIES.SIMPLE_ACT365_FLOOR_V1.status).toBe('SUPERSEDED');
    expect(calcPolicy('SIMPLE_ACT365_FLOOR_V1').rounding).toBe('FLOOR');
    expect(() => calcPolicy('THIRTY_360')).toThrow(InterestError);
  });
});

describe('withholding tax before the penalty (DEC-2 #3)', () => {
  it('40,000 interest: penalty 12,000; tax 10% of the GROSS 40,000 = 4,000; net 24,000', () => {
    expect(deductions(40_000n, 3000, GROSS, 'HALF_UP')).toEqual({
      grossInterestMinor: 40_000n,
      penaltyBps: 3000,
      penaltyMinor: 12_000n,
      taxableInterestMinor: 40_000n,
      whtRateBps: 1000,
      taxWithheldMinor: 4_000n,
      netInterestMinor: 24_000n,
    });
  });

  it('WHT_10PCT_V1 records the decided base GROSS_INTEREST but stays unconfirmed (applicability / timing / remittance null)', () => {
    expect(WHT_POLICIES.WHT_10PCT_V1).toMatchObject({ status: 'PENDING_CONFIRMATION', base: 'GROSS_INTEREST', applicability: null, timing: null, remittance: null });
  });

  it('half-up early redemption: 400,000.00 NGN at 12% for 100 days → 1,315,068 / 394,520 / 131,507 / net 40,789,041', () => {
    const f = redemptionFigures({
      outstandingPrincipalMinor: 40_000_000n,
      redeemPrincipalMinor: 40_000_000n,
      annualRateBps: 1200,
      dayBasis: 365n,
      startDate: d('2027-01-01'),
      valueDate: d('2027-04-11'),
      penaltyBps: 3000,
      wht: GROSS,
      policy: P365,
    });
    expect([f.grossInterestMinor, f.penaltyMinor, f.taxWithheldMinor, f.netPayableMinor]).toEqual([1_315_068n, 394_520n, 131_507n, 40_789_041n]);
  });
});

describe('periodic interest schedules', () => {
  it('month-end anchoring keeps the ORIGINAL start day: 31 Jan → 28 Feb → 31 Mar → 30 Apr; leap February → 29', () => {
    expect(iso(addMonthsClamped(d('2027-01-31'), 1))).toBe('2027-02-28');
    expect(iso(addMonthsClamped(d('2027-01-31'), 2))).toBe('2027-03-31');
    expect(iso(addMonthsClamped(d('2027-01-31'), 3))).toBe('2027-04-30');
    expect(iso(addMonthsClamped(d('2028-01-31'), 1))).toBe('2028-02-29');
    expect(iso(addMonthsClamped(d('2027-11-30'), 3))).toBe('2028-02-29');
  });

  it('monthly: interim periods end before maturity; the short final period settles with the maturity', () => {
    const s = periodSchedule(d('2027-01-31'), d('2027-06-15'), 1);
    expect(s.map((p) => [p.sequence, iso(p.periodStart), iso(p.periodEnd)])).toEqual([
      [1, '2027-01-31', '2027-02-28'],
      [2, '2027-02-28', '2027-03-31'],
      [3, '2027-03-31', '2027-04-30'],
      [4, '2027-04-30', '2027-05-31'],
    ]);
  });

  it('quarterly: a period ending exactly at maturity is the final period (not a row); a tenor shorter than a period has none', () => {
    const s = periodSchedule(d('2026-11-30'), d('2027-11-30'), 3);
    expect(s.map((p) => iso(p.periodEnd))).toEqual(['2027-02-28', '2027-05-30', '2027-08-30']);
    expect(periodSchedule(d('2027-01-01'), d('2027-03-01'), 3)).toEqual([]);
    expect(periodSchedule(d('2027-01-01'), d('2028-01-01'), 0)).toEqual([]);
  });

  it('cumulative-difference rounding: 1,000,000.00 NGN at 12%, quarterly, 365 days → periods + final = exactly 12,000,000; tax exactly 1,200,000', () => {
    const start = d('2027-01-01');
    const maturity = d('2028-01-01');
    const sched = periodSchedule(start, maturity, 3);
    expect(sched.map((p) => iso(p.periodEnd))).toEqual(['2027-04-01', '2027-07-01', '2027-10-01']);
    let prior = { grossMinor: 0n, taxMinor: 0n };
    const credits: Array<[bigint, bigint]> = [];
    for (const p of sched) {
      const f = periodFigures(P365, ONE_MILLION_NGN, 1200, start, p.periodStart, p.periodEnd, prior, GROSS);
      credits.push([f.grossInterestMinor, f.taxWithheldMinor]);
      prior = { grossMinor: f.cumulativeGrossMinor, taxMinor: f.cumulativeTaxMinor };
    }
    // cumulative 2,958,904 / 5,950,685 / 8,975,342; cumulative tax 295,890 / 595,069 (half-kobo tie) / 897,534
    expect(credits).toEqual([
      [2_958_904n, 295_890n],
      [2_991_781n, 299_179n],
      [3_024_657n, 302_465n],
    ]);
    const total = interestMinor(P365, ONE_MILLION_NGN, 1200, start, maturity);
    expect(total).toBe(12_000_000n);
    const m = maturityFigures(ONE_MILLION_NGN, total, GROSS, 'HALF_UP', prior);
    expect([m.remainingInterestMinor, m.remainingTaxMinor, m.remainingNetPayableMinor]).toEqual([3_024_658n, 302_466n, ONE_MILLION_NGN + 2_722_192n]);
    expect(credits.reduce((a, c) => a + c[0], 0n) + m.remainingInterestMinor).toBe(total);
    expect(credits.reduce((a, c) => a + c[1], 0n) + m.remainingTaxMinor).toBe(m.taxWithheldMinor);
  });

  it('monthly ACT/360 and 366-leap schedules reconcile to the life-time interest for every principal (no residual drift)', () => {
    for (const code of [P360, P366, P365]) {
      for (const principal of [1n, 7n, 333_333n, 123_456_789n]) {
        const start = d('2027-12-31');
        const maturity = d('2028-12-15');
        let prior = { grossMinor: 0n, taxMinor: 0n };
        let sum = 0n;
        for (const p of periodSchedule(start, maturity, 1)) {
          const f = periodFigures(code, principal, 1350, start, p.periodStart, p.periodEnd, prior, GROSS);
          expect(f.grossInterestMinor >= 0n && f.taxWithheldMinor >= 0n && f.taxWithheldMinor <= f.grossInterestMinor).toBe(true);
          sum += f.grossInterestMinor;
          prior = { grossMinor: f.cumulativeGrossMinor, taxMinor: f.cumulativeTaxMinor };
        }
        const total = interestMinor(code, principal, 1350, start, maturity);
        const m = maturityFigures(principal, total, GROSS, calcPolicy(code).rounding, prior);
        expect(sum + m.remainingInterestMinor).toBe(total);
      }
    }
  });

  it('refuses paid-to-date figures larger than the life-time totals (no double pay)', () => {
    expect(() => maturityFigures(1000n, 100n, GROSS, 'HALF_UP', { grossMinor: 101n, taxMinor: 0n })).toThrow(InterestError);
  });
});

describe('custom partial-principal rollover (DEC-2 #2)', () => {
  it('1,000,000 principal, 100,000 interest, 10,000 tax, roll 600,000 → 490,000 to investor cash', () => {
    const f = rolloverFigures(1_000_000n, 100_000n, GROSS, 'CUSTOM_PARTIAL_PRINCIPAL', 'HALF_UP', { customPrincipalMinor: 600_000n });
    expect([f.taxWithheldMinor, f.newPrincipalMinor, f.cashCreditMinor]).toEqual([10_000n, 600_000n, 490_000n]);
    expect(f.newPrincipalMinor + f.cashCreditMinor).toBe(1_000_000n + 100_000n - 10_000n);
  });

  it('the custom amount may equal the principal (net interest to cash) but never exceed it or be < 1', () => {
    expect(rolloverFigures(1_000_000n, 100_000n, GROSS, 'CUSTOM_PARTIAL_PRINCIPAL', 'HALF_UP', { customPrincipalMinor: 1_000_000n }).cashCreditMinor).toBe(90_000n);
    for (const x of [0n, -5n, 1_000_001n, null]) {
      expect(() => rolloverFigures(1_000_000n, 100_000n, GROSS, 'CUSTOM_PARTIAL_PRINCIPAL', 'HALF_UP', { customPrincipalMinor: x })).toThrow('ROLLOVER_AMOUNT_INVALID');
    }
  });

  it('with periodic interest already credited only the REMAINING net interest is split', () => {
    const paid = { grossMinor: 75_000n, taxMinor: 7_500n };
    const plus = rolloverFigures(1_000_000n, 100_000n, GROSS, 'PRINCIPAL_PLUS_NET_INTEREST', 'HALF_UP', { paid });
    expect([plus.remainingInterestMinor, plus.remainingTaxMinor, plus.newPrincipalMinor, plus.cashCreditMinor]).toEqual([25_000n, 2_500n, 1_022_500n, 0n]);
    const custom = rolloverFigures(1_000_000n, 100_000n, GROSS, 'CUSTOM_PARTIAL_PRINCIPAL', 'HALF_UP', { paid, customPrincipalMinor: 600_000n });
    expect(custom.cashCreditMinor).toBe(400_000n + 22_500n);
  });

  it('the existing options are unchanged', () => {
    expect(rolloverFigures(1_000_000n, 100_000n, GROSS, 'PRINCIPAL_ONLY').cashCreditMinor).toBe(90_000n);
    expect(rolloverFigures(1_000_000n, 100_000n, GROSS, 'PRINCIPAL_PLUS_NET_INTEREST').newPrincipalMinor).toBe(1_090_000n);
  });
});
