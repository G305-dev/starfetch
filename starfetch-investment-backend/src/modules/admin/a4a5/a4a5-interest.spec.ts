import { daysBetween, deductions, InterestError, maturityFigures, penaltyOf, redemptionFigures, resolveWht, rolloverFigures, simpleInterest } from './a4a5-interest';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const GROSS = { rateBps: 1000, base: 'GROSS_INTEREST' as const };
const AFTER = { rateBps: 1000, base: 'INTEREST_AFTER_PENALTY' as const };

describe('A4/A5 simple interest (exact integer minor units)', () => {
  it('floors simple interest to the kobo: 1,000,000.00 NGN at 12% for 182 days', () => {
    // 100000000 × 1200 × 182 / 3650000 = 5983561.64… → 5983561 kobo
    expect(simpleInterest(100_000_000n, 1200, 182)).toBe(5_983_561n);
  });

  it('is exact for the largest supported principal (no floating point)', () => {
    const p = 999_999_999_999_999n;
    expect(simpleInterest(p, 100000, 3650)).toBe((p * 100000n * 3650n) / 3_650_000n);
  });

  it('zero days, zero rate and zero principal give zero; negatives are refused', () => {
    expect(simpleInterest(5n, 1200, 0)).toBe(0n);
    expect(simpleInterest(5_000_000n, 0, 100)).toBe(0n);
    expect(() => simpleInterest(-1n, 1, 1)).toThrow(InterestError);
  });

  it('counts whole UTC days, start inclusive, value date exclusive', () => {
    expect(daysBetween(d('2026-01-01'), d('2026-01-31'))).toBe(30);
    expect(daysBetween(d('2026-01-31'), d('2026-01-01'))).toBe(0);
  });
});

describe('penalty and withholding tax', () => {
  it('30% penalty applies to the attributable interest only, floored', () => {
    expect(penaltyOf(1001n, 3000)).toBe(300n);
    expect(() => penaltyOf(1n, 10001)).toThrow(InterestError);
  });

  it('separates gross, penalty, taxable, tax and net (GROSS_INTEREST base)', () => {
    expect(deductions(10_000n, 3000, GROSS)).toEqual({
      grossInterestMinor: 10_000n, penaltyBps: 3000, penaltyMinor: 3_000n, taxableInterestMinor: 10_000n, whtRateBps: 1000, taxWithheldMinor: 1_000n, netInterestMinor: 6_000n,
    });
  });

  it('INTEREST_AFTER_PENALTY base taxes interest net of the penalty', () => {
    const r = deductions(10_000n, 3000, AFTER);
    expect(r.taxableInterestMinor).toBe(7_000n);
    expect(r.taxWithheldMinor).toBe(700n);
    expect(r.netInterestMinor).toBe(6_300n);
  });

  it('refuses deductions larger than the interest (principal is never reduced)', () => {
    expect(() => deductions(100n, 10000, GROSS)).toThrow('DEDUCTIONS_EXCEED_INTEREST');
  });

  it('WHT_10PCT_V1 is unconfirmed in production and uses its labelled synthetic base only in synthetic mode', () => {
    expect(resolveWht('WHT_10PCT_V1', false)?.status).toBe('UNCONFIRMED');
    expect(resolveWht('WHT_10PCT_V1', true)).toEqual({ code: 'WHT_10PCT_V1', rateBps: 1000, base: 'GROSS_INTEREST', status: 'SYNTHETIC' });
    expect(resolveWht('SYNTHETIC_WHT_10PCT_AFTER_PENALTY', false)?.status).toBe('UNCONFIRMED');
    expect(resolveWht('NOPE', true)).toBeNull();
    expect(resolveWht(null, true)).toBeNull();
  });
});

describe('redemption figures', () => {
  const base = { annualRateBps: 1200, dayBasis: 365n, startDate: d('2026-01-01'), valueDate: d('2026-04-11'), penaltyBps: 3000, wht: GROSS };

  it('partial: interest only on the redeemed principal; remaining principal untouched', () => {
    const r = redemptionFigures({ ...base, outstandingPrincipalMinor: 100_000_000n, redeemPrincipalMinor: 40_000_000n });
    // 40000000 × 1200 × 100 / 3650000 = 1315068.49 → 1315068
    expect(r.daysElapsed).toBe(100);
    expect(r.grossInterestMinor).toBe(1_315_068n);
    expect(r.penaltyMinor).toBe(394_520n);
    expect(r.taxWithheldMinor).toBe(131_506n);
    expect(r.netInterestMinor).toBe(1_315_068n - 394_520n - 131_506n);
    expect(r.netPayableMinor).toBe(40_000_000n + r.netInterestMinor);
    expect(r.type).toBe('PARTIAL');
    expect(r.outstandingAfterMinor).toBe(60_000_000n);
  });

  it('repeated partials never double count: each portion accrues once, from the start date', () => {
    const a = redemptionFigures({ ...base, outstandingPrincipalMinor: 100_000_000n, redeemPrincipalMinor: 30_000_000n });
    const b = redemptionFigures({ ...base, valueDate: d('2026-05-21'), outstandingPrincipalMinor: a.outstandingAfterMinor, redeemPrincipalMinor: 20_000_000n });
    expect(b.outstandingBeforeMinor).toBe(70_000_000n);
    expect(b.grossInterestMinor).toBe(simpleInterest(20_000_000n, 1200, 140));
    expect(a.principalMinor + b.principalMinor + b.outstandingAfterMinor).toBe(100_000_000n);
  });

  it('full: type FULL with zero remaining; over-redemption and zero are refused', () => {
    expect(redemptionFigures({ ...base, outstandingPrincipalMinor: 5_000n, redeemPrincipalMinor: 5_000n }).type).toBe('FULL');
    expect(() => redemptionFigures({ ...base, outstandingPrincipalMinor: 5_000n, redeemPrincipalMinor: 5_001n })).toThrow('REDEMPTION_EXCEEDS_OUTSTANDING');
    expect(() => redemptionFigures({ ...base, outstandingPrincipalMinor: 5_000n, redeemPrincipalMinor: 0n })).toThrow('REDEMPTION_EXCEEDS_OUTSTANDING');
  });

  it('same-day redemption: no interest, no penalty, principal returned in full', () => {
    const r = redemptionFigures({ ...base, valueDate: base.startDate, outstandingPrincipalMinor: 9_999n, redeemPrincipalMinor: 9_999n });
    expect(r.grossInterestMinor + r.penaltyMinor + r.taxWithheldMinor).toBe(0n);
    expect(r.netPayableMinor).toBe(9_999n);
  });
});

describe('maturity and rollover figures', () => {
  it('maturity: principal + interest − tax, balanced', () => {
    const m = maturityFigures(100_000_000n, 5_983_561n, GROSS);
    expect(m.taxWithheldMinor).toBe(598_356n);
    expect(m.netPayableMinor).toBe(100_000_000n + 5_983_561n - 598_356n);
  });

  it('rollover PRINCIPAL_ONLY credits net interest to cash; PRINCIPAL_PLUS_NET_INTEREST rolls it in', () => {
    const a = rolloverFigures(1_000_000n, 10_001n, GROSS, 'PRINCIPAL_ONLY');
    expect(a.newPrincipalMinor).toBe(1_000_000n);
    expect(a.cashCreditMinor).toBe(10_001n - 1_000n);
    const b = rolloverFigures(1_000_000n, 10_001n, GROSS, 'PRINCIPAL_PLUS_NET_INTEREST');
    expect(b.newPrincipalMinor).toBe(1_009_001n);
    expect(b.cashCreditMinor).toBe(0n);
    // DR = principal + interest; CR = tax + new principal + cash
    expect(b.principalMinor + b.grossInterestMinor).toBe(b.taxWithheldMinor + b.newPrincipalMinor + b.cashCreditMinor);
  });
});
