/**
 * 0.5.1 erratum (acceptance item 1): the synthetic A4/A5 fixtures are re-derived from the RUNTIME interest library and checked
 * for money, chronology and binding consistency — beyond JSON Schema. Independent of the Python generator rules
 * (docs/admin/tools/a4a5_fixture_semantics.py); both must agree. Each rule is also shown to refuse a seeded defect, including
 * the 0.4.0/0.5.0 inv_partial defect (25,000,000 funding inherited by a 40,000,000 cash booking).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addDays, redemptionFigures, resolveWht, rolloverFigures, roundingOf, type RolloverOption } from './a4a5-interest';
import { termInterest } from './a4a5.handler';

type J = Record<string, any>;
type Fx = { name: string; operation: string; status: number; request: J | null; response: { data?: J | null } };

// A4A5_FIXTURE_DIR: evidence runs only (e.g. against the 0.5.0 fixture bundle, which must FAIL the first test).
const dir = process.env.A4A5_FIXTURE_DIR ?? join(__dirname, '..', '..', '..', '..', 'docs', 'admin', 'fixtures', 'a4a5');
const load = (): Fx[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.json') && f !== 'index.json')
    .sort()
    .map((f) => ({ name: f.slice(0, -5), ...(JSON.parse(readFileSync(join(dir, f), 'utf8')) as Omit<Fx, 'name'>) }));
const day = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00.000Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const plus7 = (ts: string) => new Date(new Date(ts).getTime() + 7 * 86_400_000).toISOString();
const isInvestment = (f: Fx) => (f.operation === 'GET /investments/{investmentId}' && f.status === 200) || f.name === 'createInvestment.201';
const synthWht = (code: string | null) => (code === null ? null : resolveWht(code, true));

/** Every semantic problem of a fixture set ([] = consistent). */
export function fixtureProblems(all: Fx[]): string[] {
  const out: string[] = [];
  const P = (ok: boolean, name: string, msg: string) => {
    if (!ok) out.push(`${name}: ${msg}`);
  };
  const invs = new Map<string, J>();
  for (const f of all) if (isInvestment(f) && f.response.data) invs.set(f.response.data.investmentId as string, f.response.data);

  // one productTermVersionId = one content
  const terms = new Map<string, Record<string, unknown>>();
  const seen = (name: string, id: string, kv: Record<string, unknown>) => {
    const cur = terms.get(id) ?? {};
    for (const [k, v] of Object.entries(kv)) {
      if (v === undefined || v === null) continue;
      if (k in cur) P(cur[k] === v, name, `term ${id} ${k} ${String(v)} != ${String(cur[k])}`);
      else cur[k] = v;
    }
    terms.set(id, cur);
  };
  for (const f of all) {
    const d = f.response.data;
    if (!d) continue;
    if (d.terms?.productTermVersionId) seen(f.name, d.terms.productTermVersionId, { hash: d.terms.contentHash, policy: d.terms.calculationPolicyCode, rate: d.terms.annualRateBps, wht: d.terms.withholdingTaxPolicyCode });
    const q = d.quote;
    if (q?.termContentHash) seen(f.name, q.productTermVersionId, { hash: q.termContentHash, policy: q.calculationPolicyCode, rate: q.annualRateBps, wht: q.whtPolicyCode });
    if (q?.target) seen(f.name, q.target.productTermVersionId, { hash: q.target.contentHash, policy: q.target.calculationPolicyCode, rate: q.target.annualRateBps });
  }

  for (const [id, d] of invs) {
    const name = `investment ${d.investmentReference}`;
    const h = d.history as J[];
    const rf = d.rolledOverFromInvestmentId !== null;
    const t = d.terms as J;
    P(d.version === h.length + (rf ? 1 : 0), name, `version ${d.version} != history rows ${h.length}${rf ? ' + 1 (rollover-created)' : ''}`);
    P(h.every((e, i) => i === 0 || h[i - 1].occurredAt <= e.occurredAt), name, 'history out of order');
    if (h.length) P(d.createdAt === h[0].occurredAt && d.updatedAt === h[h.length - 1].occurredAt && d.status === h[h.length - 1].toStatus, name, 'created / updated / status != history');
    P(t.productTermVersionId === d.productTermVersionId && t.version === d.termVersion, name, 'terms object is not the investment term');
    if (d.status !== 'BOOKED') continue;
    const invested = BigInt(d.amountInvestedMinor);
    const outstanding = invested - BigInt(d.redeemedPrincipalMinor);
    P(d.outstandingPrincipalMinor === outstanding.toString() && d.currentValueMinor === outstanding.toString(), name, 'outstanding / current value');
    P(d.requestedAmountMinor === d.amountInvestedMinor, name, 'requested != invested');
    P(iso(addDays(day(d.startDate), t.tenorDays)) === d.maturityDate, name, 'maturity != start + tenor');
    let bookedAt: string;
    if (rf) {
      P(d.funding === null && d.booking === null, name, 'rollover-funded: funding and booking must be null');
      P(d.rollover?.role === 'SUCCESSOR' && d.rollover.newPrincipalMinor === d.amountInvestedMinor && d.rollover.valueDate === d.startDate, name, 'rollover view does not fund it');
      bookedAt = d.valuationAsOf;
      P(h.length === 0 && d.createdAt === bookedAt && d.updatedAt === bookedAt, name, 'rollover-created: no history, created = updated = booked');
    } else {
      P(d.funding?.status === 'CONSUMED' && d.funding.amountMinor === d.amountInvestedMinor, name, `funding ${d.funding?.amountMinor} != original booked principal ${d.amountInvestedMinor}`);
      P(d.booking !== null, name, 'cash booking without booking');
      if (!d.funding || !d.booking) continue;
      bookedAt = d.booking.bookedAt;
      P(d.funding.reservedAt <= bookedAt, name, 'funded after booking');
      const ev = (e: string) => h.find((x) => x.event === e);
      P(ev('INVESTMENT_FUNDED')?.occurredAt === d.funding.reservedAt && ev('INVESTMENT_FUNDED')?.approvalRequestId === d.funding.approvalRequestId, name, 'funded row');
      P(ev('INVESTMENT_BOOKED')?.occurredAt === bookedAt && ev('INVESTMENT_BOOKED')?.approvalRequestId === d.booking.approvalRequestId, name, 'booked row');
    }
    P(d.valuationAsOf === bookedAt && bookedAt.slice(0, 10) === d.startDate, name, 'start date / valuation != booking instant (m28)');
    const expected = termInterest(t.calculationPolicyCode, outstanding, t.annualRateBps, t.tenorDays, day(d.startDate), day(d.maturityDate));
    P(d.maturity.principalMinor === outstanding.toString() && d.maturity.dueDate === d.maturityDate, name, 'maturity principal / due');
    P(d.maturity.expectedReturnMinor === expected.toString(), name, `expected ${d.maturity.expectedReturnMinor} != runtime ${expected}`);
    let before = invested;
    let sum = 0n;
    for (const r of d.redemptions as J[]) {
      P(r.createdAt.slice(0, 10) === r.valueDate && r.valueDate >= d.startDate && r.valueDate < d.maturityDate, name, 'redemption value date');
      const f = redemptionFigures({
        outstandingPrincipalMinor: before,
        redeemPrincipalMinor: BigInt(r.principalMinor),
        annualRateBps: t.annualRateBps,
        dayBasis: 365n,
        policy: t.calculationPolicyCode ?? undefined,
        startDate: day(d.startDate),
        valueDate: day(r.valueDate),
        penaltyBps: t.earlyRedemptionPenaltyBps,
        wht: synthWht(t.withholdingTaxPolicyCode),
      });
      const got = [r.type, r.accruedInterestMinor, r.penaltyMinor, r.taxWithheldMinor, r.netPayableMinor, r.outstandingAfterMinor];
      const want = [f.type, f.grossInterestMinor, f.penaltyMinor, f.taxWithheldMinor, f.netPayableMinor, f.outstandingAfterMinor].map(String);
      P(JSON.stringify(got) === JSON.stringify(want), name, `redemption ${JSON.stringify(got)} != runtime ${JSON.stringify(want)}`);
      P(h.filter((e) => e.approvalRequestId === r.approvalRequestId && e.occurredAt === r.createdAt).length === 1, name, 'redemption history row');
      before = f.outstandingAfterMinor;
      sum += f.principalMinor;
    }
    P(sum.toString() === d.redeemedPrincipalMinor, name, 'redeemed != Σ redemptions');
    void id;
  }

  // redemption quotes: runtime figures; on a known investment, its term / versions / outstanding at the quoted version
  const quotes = new Map<string, J>();
  for (const f of all.filter((x) => x.operation === 'GET /investments/{investmentId}/redemption-quote' && x.response.data)) {
    const d = f.response.data!;
    const q = d.quote as J;
    if (q.quoteHash) quotes.set(q.quoteHash, q);
    P(d.quotedAt.slice(0, 10) === q.valueDate, f.name, 'quote not taken on its value date');
    const fig = redemptionFigures({
      outstandingPrincipalMinor: BigInt(q.outstandingBeforeMinor),
      redeemPrincipalMinor: BigInt(q.principalMinor),
      annualRateBps: q.annualRateBps,
      dayBasis: 365n,
      policy: q.calculationPolicyCode,
      startDate: day(q.startDate),
      valueDate: day(q.valueDate),
      penaltyBps: q.penaltyBps,
      wht: synthWht(q.whtPolicyCode),
    });
    P(
      [q.daysElapsed, q.accruedInterestMinor, q.penaltyMinor, q.outstandingAfterMinor, q.redemptionType].join() ===
        [fig.daysElapsed, fig.grossInterestMinor, fig.penaltyMinor, fig.outstandingAfterMinor, fig.type].join(),
      f.name,
      'interest / penalty / outstanding != runtime',
    );
    if (q.taxWithheldMinor !== null) P([q.taxWithheldMinor, q.netPayableMinor].join() === [fig.taxWithheldMinor, fig.netPayableMinor].join(), f.name, 'tax / net != runtime');
    const inv = invs.get(q.investmentId);
    if (inv) {
      const k = q.investmentVersion - (inv.version - inv.redemptions.length);
      P(k >= 0 && k <= inv.redemptions.length, f.name, 'quoted version is not a state of the investment');
      const prior = (inv.redemptions as J[]).slice(0, Math.max(k, 0)).reduce((a, r) => a + BigInt(r.principalMinor), 0n);
      const t = inv.terms as J;
      P(
        [q.productTermVersionId, q.termContentHash, q.calculationPolicyCode, q.annualRateBps, q.whtPolicyCode, q.startDate, q.maturityDate, q.maturityVersion, q.outstandingBeforeMinor].join() ===
          [t.productTermVersionId, t.contentHash, t.calculationPolicyCode, t.annualRateBps, t.withholdingTaxPolicyCode, inv.startDate, inv.maturityDate, 1 + k, BigInt(inv.amountInvestedMinor) - prior].join(),
        f.name,
        'quote != investment term / state at the quoted version',
      );
    }
  }

  // rollover quotes: runtime figures; target schedule = runtime term interest
  const rquotes: J[] = [];
  for (const f of all.filter((x) => x.operation === 'GET /investments/{investmentId}/rollover-quote' && x.response.data)) {
    const d = f.response.data!;
    const q = d.quote as J;
    rquotes.push(q);
    P(d.quotedAt.slice(0, 10) === q.valueDate && q.valueDate === q.dueDate, f.name, 'rollover quote not taken on the due date');
    const src = invs.get(q.investmentId);
    const mode = roundingOf(src?.terms.calculationPolicyCode ?? null);
    const r = rolloverFigures(BigInt(q.sourcePrincipalMinor), BigInt(q.grossInterestMinor), synthWht(q.whtPolicyCode), q.option as RolloverOption, mode, {
      customPrincipalMinor: q.rolloverPrincipalMinor === null ? null : BigInt(q.rolloverPrincipalMinor),
    });
    P([q.taxWithheldMinor, q.newPrincipalMinor, q.cashCreditMinor].join() === [r.taxWithheldMinor, r.newPrincipalMinor, r.cashCreditMinor].join(), f.name, 'rollover figures != runtime');
    const tg = q.target as J;
    const due = addDays(day(q.valueDate), tg.tenorDays);
    P(tg.newStartDate === q.valueDate && tg.newMaturityDate === iso(due), f.name, 'target dates');
    P(tg.newExpectedReturnMinor === termInterest(tg.calculationPolicyCode, r.newPrincipalMinor, tg.annualRateBps, tg.tenorDays, day(q.valueDate), due).toString(), f.name, 'target expected != runtime');
    if (src) {
      P(
        [q.investmentVersion, q.sourcePrincipalMinor, q.grossInterestMinor, q.dueDate, q.whtPolicyCode, JSON.stringify(q.rolloverOptions)].join() ===
          [src.version, src.outstandingPrincipalMinor, src.maturity.expectedReturnMinor, src.maturityDate, src.terms.withholdingTaxPolicyCode, JSON.stringify(src.terms.rolloverOptions)].join(),
        f.name,
        'rollover quote != source investment / term',
      );
    }
  }
  for (const d of invs.values()) {
    if (d.rolledOverFromInvestmentId === null) continue;
    const q = rquotes.find((x) => x.investmentId === d.rolledOverFromInvestmentId && x.option === d.rollover.option);
    P(
      !!q && [d.amountInvestedMinor, d.productTermVersionId, d.maturityDate, d.maturity.expectedReturnMinor].join() === [q.newPrincipalMinor, q.target.productTermVersionId, q.target.newMaturityDate, q.target.newExpectedReturnMinor].join(),
      `investment ${d.investmentReference}`,
      'successor != executed rollover quote',
    );
  }

  // requests: expiry, quote binding, request day
  for (const f of all.filter((x) => x.status === 202 && x.response.data?.expiresAt)) {
    const d = f.response.data!;
    P(d.expiresAt === plus7(d.createdAt), f.name, 'expiresAt != createdAt + 7 days');
    if (d.action === 'INVESTMENT_REDEMPTION') {
      const q = quotes.get(d.details.quoteHash);
      P(!!q && d.target.version === q.investmentVersion && d.details.netPayableMinor === q.netPayableMinor && d.createdAt.slice(0, 10) === q.valueDate, f.name, 'request != presented quote');
      const inv = invs.get(d.target.id);
      if (inv) P(d.details.termVersion === inv.termVersion, f.name, 'termVersion');
    }
    if (d.action === 'INVESTMENT_ROLLOVER') {
      const q = rquotes.find((x) => x.quoteHash === d.details.quoteHash);
      P(!!q && d.details.newPrincipalMinor === q.newPrincipalMinor && d.details.cashCreditMinor === q.cashCreditMinor && d.details.whtPolicyCode === q.whtPolicyCode, f.name, 'request != presented quote');
      P(!!q && d.details.consent.termsContentHash === q.target.contentHash && d.details.consent.consentedAt <= d.createdAt, f.name, 'consent binding / time');
    }
  }

  // transactions: version / chronology
  for (const f of all.filter((x) => (x.operation === 'GET /transactions/{transactionId}' && x.status === 200) || x.name === 'createTransaction.201')) {
    const d = f.response.data!;
    const h = d.history as J[];
    P(d.version === h.length && d.createdAt === h[0].occurredAt && d.updatedAt === h[h.length - 1].occurredAt && d.status === h[h.length - 1].toStatus, f.name, 'transaction version / chronology');
    const ap = h.find((e) => e.event === 'TRANSACTION_APPROVED');
    P(!ap || ap.approvalRequestId === d.approvalRequestId, f.name, 'approved row != approvalRequestId');
  }
  return out;
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const mutate = (name: string, fn: (d: J) => void): Fx[] => {
  const all = clone(load());
  const f = all.find((x) => x.name === name)!;
  fn(f.response.data!);
  return all;
};

describe('0.5.1 fixture semantics (runtime library; beyond JSON Schema)', () => {
  const all = load();

  it('the regenerated fixtures have no semantic problem', () => {
    expect(fixtureProblems(all)).toEqual([]);
  });

  it('covers cash-funded booking, partial + repeated redemption, rollover-funded booking, periodic schedule and three-person verification', () => {
    const names = all.map((f) => f.name);
    for (const n of [
      'getInvestment.200',
      'getInvestment.200.partially-redeemed',
      'getInvestment.200.rollover-funded',
      'getRedemptionQuote.200.partial',
      'getRedemptionQuote.200.repeated-partial',
      'getRolloverQuote.200',
      'getRolloverQuote.200.custom-partial',
      'getInterestSchedule.200.quarterly',
      'verifyMoneyFlow.201',
    ])
      expect(names).toContain(n);
  });

  it('inv_partial: cash-funded 40,000,000; funding = consumed original reservation 40,000,000 (historical); redeemed 10,000,000; outstanding 30,000,000', () => {
    const d = all.find((f) => f.name === 'getInvestment.200.partially-redeemed')!.response.data!;
    expect([d.requestedAmountMinor, d.amountInvestedMinor, d.funding.amountMinor, d.funding.status, d.redeemedPrincipalMinor, d.outstandingPrincipalMinor, d.currentValueMinor]).toEqual([
      '40000000',
      '40000000',
      '40000000',
      'CONSUMED',
      '10000000',
      '30000000',
      '30000000',
    ]);
    expect([d.terms.annualRateBps, d.terms.calculationPolicyCode, d.startDate, d.maturityDate, d.version]).toEqual([1200, 'SYNTHETIC_SIMPLE_ACT365_FLOOR', '2026-12-02', '2027-06-02', 5]);
  });

  it('rollover-funded booking keeps nullable funding (and booking) — the validators are not weakened', () => {
    const d = all.find((f) => f.name === 'getInvestment.200.rollover-funded')!.response.data!;
    expect([d.funding, d.booking, d.rolledOverFromInvestmentId !== null, d.version, d.history]).toEqual([null, null, true, 1, []]);
  });

  it.each<[string, string, (d: J) => void]>([
    ['the 0.5.0 inv_partial defect (25,000,000 funding on a 40,000,000 booking)', 'getInvestment.200.partially-redeemed', (d) => (d.funding.amountMinor = '25000000')],
    ['funding = remaining principal instead of the historical booking', 'getInvestment.200.partially-redeemed', (d) => (d.funding.amountMinor = '30000000')],
    ['cash booking with funding null', 'getInvestment.200.partially-redeemed', (d) => (d.funding = null)],
    ['rollover-funded booking with a cash funding object', 'getInvestment.200.rollover-funded', (d) => (d.funding = { reservationId: 'x', status: 'CONSUMED', amountMinor: d.amountInvestedMinor, currency: 'NGN', reservedAt: d.createdAt, approvalRequestId: 'y' })],
    ['expected return 1 kobo off', 'getInvestment.200', (d) => (d.maturity.expectedReturnMinor = String(BigInt(d.maturity.expectedReturnMinor) + 1n))],
    ['outstanding not invested − redeemed', 'getInvestment.200.partially-redeemed', (d) => (d.outstandingPrincipalMinor = '40000000')],
    ['redemption net payable 1 kobo off', 'getInvestment.200.partially-redeemed', (d) => (d.redemptions[0].netPayableMinor = String(BigInt(d.redemptions[0].netPayableMinor) - 1n))],
    ['term rate inherited from another term', 'getInvestment.200.partially-redeemed', (d) => (d.terms = { ...d.terms, annualRateBps: 1250 })],
    ['version not = history rows', 'getInvestment.200.partially-redeemed', (d) => (d.version = 4)],
    ['history inherited from another investment (T0–T2 only)', 'getInvestment.200.partially-redeemed', (d) => (d.history = d.history.slice(0, 4))],
    ['start date not the booking date', 'getInvestment.200', (d) => (d.booking.bookedAt = '2026-12-03T08:15:00.000Z')],
    ['quote taken on another day', 'getRedemptionQuote.200.partial', (d) => (d.quotedAt = '2026-12-02T08:15:00.000Z')],
    ['quote on another term version', 'getRedemptionQuote.200.repeated-partial', (d) => (d.quote.productTermVersionId = '00000000-0000-4000-8000-000000000211')],
    ['rollover quote on a non-term option list', 'getRolloverQuote.200', (d) => (d.quote.rolloverOptions = ['PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST'])],
    ['rollover target expected 1 kobo off', 'getRolloverQuote.200.custom-partial', (d) => (d.quote.target.newExpectedReturnMinor = String(BigInt(d.quote.target.newExpectedReturnMinor) + 1n))],
    ['request expiry not createdAt + 7 days', 'requestInvestmentChange.202.redemption-partial', (d) => (d.expiresAt = '2026-12-09T08:15:00.000Z')],
    ['withdrawal history inherited from the deposit', 'getTransaction.200.withdrawal-pending-settlement', (d) => (d.history[1].approvalRequestId = '00000000-0000-4000-8000-000000000956')],
  ])('refuses: %s', (_label, name, fn) => {
    expect(fixtureProblems(mutate(name, fn)).length).toBeGreaterThan(0);
  });
});
