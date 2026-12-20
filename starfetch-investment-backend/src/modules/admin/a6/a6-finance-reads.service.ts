import { Inject, Injectable } from '@nestjs/common';
import { InvestmentInterestPeriod, InvestmentMaturity, Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { notFound, validationFailed } from '../core/admin-errors';
import { isoDate, isoTs, pageOf } from '../a4a5/a4a5-common';
import { DAY_MS, optCurrency, optDate, optEnum, optUuid } from '../a4a5/a4a5-service-kit';
import { LEDGER_ACCOUNTS, SUPPORTED_CURRENCIES } from '../a4a5/a4a5.constants';

/** Derived (never stored) due state of a maturity or interim interest payment, evaluated at read time on the UTC business date. */
export const OBLIGATION_DUE_STATES = ['UPCOMING', 'DUE', 'OVERDUE', 'SETTLED', 'REDEEMED', 'ROLLED_OVER', 'NOT_PAYABLE'] as const;
export const OBLIGATION_KINDS = ['MATURITY', 'INTEREST_PAYMENT'] as const;
export const OBLIGATION_AMOUNT_STATUSES = ['RECORDED', 'EXPECTED', 'UNAVAILABLE'] as const;
export const BALANCE_STATUSES = ['CONSISTENT', 'NO_ACTIVITY', 'INCONSISTENT'] as const;
export const CONTROL_CHECK_STATUSES = ['MATCH', 'MISMATCH', 'NOT_APPLICABLE'] as const;
/** Upper bound of a trial-balance range (bounded read). */
export const TRIAL_BALANCE_MAX_RANGE_DAYS = 731;

const PENDING_OBLIGATION_ACTIONS = ['MATURITY_SETTLEMENT', 'INTEREST_PAYMENT_SETTLEMENT', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER'];

type Sum = { code: string; direction: string; pre: string; inr: string };
type BalanceRow = {
  currency: string; posCash: string | null; posPrincipal: string | null; posReserved: string | null; posUpdatedAt: Date | null;
  jCash: string; jPrincipal: string; entryCount: number; lastEntryAt: Date | null; resCount: number; resInvestment: string; resWithdrawal: string;
  pendDeposits: number; pendWithdrawals: number; pendInvestments: number;
};
/** The balance definitions returned with every projection (stable wording; the frontend may show them as help text). */
export const BALANCE_DEFINITIONS = {
  postedCash: 'Credits minus debits on ledger account 2010 (Investor cash held) for this account, posted journals only.',
  reserved: 'Sum of ACTIVE reservations (investment funding + withdrawals). Reserved money is still inside posted cash.',
  available: 'postedCash minus reserved. available + reserved = postedCash (no overlap).',
  postedPrincipal: 'Credits minus debits on ledger account 2020 (Investor investment principal). Disjoint from posted cash: booking moves money 2010 to 2020 in one journal.',
  fundingReleaseOrdering: 'Booking: reservation CONSUMED, INVESTMENT_BOOKED journal, investment BOOKED - one transaction. Release: reservation RELEASED, investment FUNDING_RELEASED - one transaction, no journal (cash never left 2010).',
} as const;
const big = (v: string | bigint | number | null | undefined) => BigInt(v ?? 0);

function requireCurrency(v: string | undefined): string {
  const c = optCurrency(v);
  if (!c) throw validationFailed('currency is required (one explicit currency; no FX conversion is performed).');
  if (!(SUPPORTED_CURRENCIES as readonly string[]).includes(c)) throw validationFailed(`currency must be one of ${SUPPORTED_CURRENCIES.join(', ')}.`);
  return c;
}

/**
 * Phase A6 — targeted finance READS on top of the A4/A5 ledger (no second ledger, no writes):
 *  - trial balance per explicit currency (as-of or range) from POSTED journals only, exact minor units;
 *  - account-level balance projection (available / reserved / posted principal) proven against journals and reservations;
 *  - maturity / interest obligations with a derived due state (UPCOMING / DUE / OVERDUE / SETTLED / REDEEMED / ROLLED_OVER / NOT_PAYABLE).
 * Dates are UTC calendar dates; a date bound D covers postedAt < D+1 day 00:00:00Z (the same rule as GET /finance/ledger).
 */
@Injectable()
export class A6FinanceReadsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  // ── Trial balance ─────────────────────────────────────────────────────────

  async trialBalance(q: Record<string, string | undefined>) {
    const currency = requireCurrency(q.currency);
    const asOf = optDate(q.asOf, 'asOf');
    const dateFrom = optDate(q.dateFrom, 'dateFrom');
    const dateTo = optDate(q.dateTo, 'dateTo');
    // Journals are stamped with the DATABASE clock (postedAt DEFAULT CURRENT_TIMESTAMP), so the reporting day and the
    // "not in the future" rule use the same clock — never the application clock, which may differ (skew, test clocks).
    const dbNow = await this.prisma.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`;
    const now = dbNow[0].now;
    const today = new Date(`${isoDate(now)}T00:00:00.000Z`);
    if (asOf && (dateFrom || dateTo)) throw validationFailed('Use either asOf or dateFrom/dateTo, not both.');
    if ((dateFrom && !dateTo) || (!dateFrom && dateTo)) throw validationFailed('dateFrom and dateTo must be given together.');
    const mode: 'AS_OF' | 'RANGE' = dateFrom ? 'RANGE' : 'AS_OF';
    const end = mode === 'RANGE' ? dateTo! : (asOf ?? today);
    if (end.getTime() > today.getTime()) throw validationFailed('The reporting date cannot be in the future.');
    if (mode === 'RANGE') {
      if (dateFrom!.getTime() > dateTo!.getTime()) throw validationFailed('dateFrom must be on or before dateTo.');
      if ((dateTo!.getTime() - dateFrom!.getTime()) / DAY_MS + 1 > TRIAL_BALANCE_MAX_RANGE_DAYS) throw validationFailed(`The range may cover at most ${TRIAL_BALANCE_MAX_RANGE_DAYS} days.`);
    }
    const endExclusive = new Date(end.getTime() + DAY_MS);
    const start = mode === 'RANGE' ? dateFrom! : new Date(0);
    // One statement: entries of posted journals of THIS currency only (a journal is single-currency; the entry currency must match).
    const [sums, meta, latest] = await Promise.all([
      this.prisma.$queryRaw<Sum[]>`
        SELECT e."ledgerAccountCode" AS code, e."direction" AS direction,
               COALESCE(sum(e."amountMinor") FILTER (WHERE j."postedAt" < ${start}), 0)::text AS pre,
               COALESCE(sum(e."amountMinor") FILTER (WHERE j."postedAt" >= ${start}), 0)::text AS inr
          FROM "ledger_entries" e JOIN "ledger_journals" j ON j."id" = e."journalId"
         WHERE j."currency" = ${currency} AND e."currency" = ${currency} AND j."postedAt" < ${endExclusive}
         GROUP BY 1, 2`,
      this.prisma.$queryRaw<Array<{ n: bigint; inrange: bigint; last: Date | null }>>`
        SELECT count(*) AS n, count(*) FILTER (WHERE "postedAt" >= ${start}) AS inrange, max("postedAt") AS last
          FROM "ledger_journals" WHERE "currency" = ${currency} AND "postedAt" < ${endExclusive}`,
      this.prisma.ledgerJournal.findFirst({ where: { currency }, orderBy: [{ postedAt: 'desc' }, { id: 'asc' }], select: { postedAt: true } }),
    ]);
    const codes = [...new Set<string>([...Object.keys(LEDGER_ACCOUNTS), ...sums.map((s) => s.code)])].sort();
    const pick = (code: string, dir: string, f: 'pre' | 'inr') => big(sums.find((s) => s.code === code && s.direction === dir)?.[f]);
    let tD = 0n, tC = 0n, tCloseD = 0n, tCloseC = 0n;
    const accounts = codes.map((code) => {
      const a = (LEDGER_ACCOUNTS as Record<string, { name: string; class: string; normalBalance: string }>)[code];
      const normal = a?.normalBalance ?? 'DEBIT';
      const preD = pick(code, 'DEBIT', 'pre'), preC = pick(code, 'CREDIT', 'pre');
      const inD = pick(code, 'DEBIT', 'inr'), inC = pick(code, 'CREDIT', 'inr');
      const signed = (d: bigint, c: bigint) => (normal === 'DEBIT' ? d - c : c - d);
      const closeNet = preD + inD - (preC + inC); // debit-positive
      tD += inD;
      tC += inC;
      if (closeNet > 0n) tCloseD += closeNet;
      else tCloseC += -closeNet;
      return {
        ledgerAccountCode: code,
        name: a?.name ?? code,
        class: a?.class ?? 'UNCLASSIFIED',
        normalBalance: normal,
        openingBalanceMinor: mode === 'RANGE' ? signed(preD, preC).toString() : null,
        debitMinor: inD.toString(),
        creditMinor: inC.toString(),
        closingBalanceMinor: signed(preD + inD, preC + inC).toString(),
        closingDebitBalanceMinor: closeNet > 0n ? closeNet.toString() : '0',
        closingCreditBalanceMinor: closeNet < 0n ? (-closeNet).toString() : '0',
      };
    });
    const m = meta[0];
    const allJournalsIncluded = !latest || latest.postedAt.getTime() < endExclusive.getTime();
    const bal = (code: string) => accounts.find((a) => a.ledgerAccountCode === code)?.closingBalanceMinor ?? '0';
    const controlChecks = [] as Array<{ check: string; ledgerMinor: string; comparedMinor: string | null; status: string }>;
    if (allJournalsIncluded) {
      const p = await this.prisma.ledgerPosition.aggregate({ where: { currency }, _sum: { cashMinor: true, principalMinor: true } });
      const cash = big(p._sum.cashMinor), principal = big(p._sum.principalMinor);
      controlChecks.push({ check: 'INVESTOR_CASH_2010_VS_POSITIONS', ledgerMinor: bal('2010'), comparedMinor: cash.toString(), status: cash === big(bal('2010')) ? 'MATCH' : 'MISMATCH' });
      controlChecks.push({ check: 'INVESTOR_PRINCIPAL_2020_VS_POSITIONS', ledgerMinor: bal('2020'), comparedMinor: principal.toString(), status: principal === big(bal('2020')) ? 'MATCH' : 'MISMATCH' });
    } else {
      controlChecks.push({ check: 'INVESTOR_CASH_2010_VS_POSITIONS', ledgerMinor: bal('2010'), comparedMinor: null, status: 'NOT_APPLICABLE' });
      controlChecks.push({ check: 'INVESTOR_PRINCIPAL_2020_VS_POSITIONS', ledgerMinor: bal('2020'), comparedMinor: null, status: 'NOT_APPLICABLE' });
    }
    return {
      currency,
      mode,
      asOf: mode === 'AS_OF' ? isoDate(end)! : null,
      dateFrom: mode === 'RANGE' ? isoDate(dateFrom!)! : null,
      dateTo: mode === 'RANGE' ? isoDate(dateTo!)! : null,
      postedBefore: isoTs(endExclusive)!,
      generatedAt: isoTs(now)!,
      basis: 'POSTED_JOURNALS_ONLY',
      openingBalanceBasis: mode === 'RANGE' ? 'DERIVED_FROM_POSTED_JOURNALS_BEFORE_DATE_FROM' : null,
      externalOpeningBalances: 'NOT_RECORDED',
      fxApplied: false,
      journalCount: Number(m?.n ?? 0),
      journalCountInPeriod: Number(m?.inrange ?? 0),
      lastPostedAt: isoTs(m?.last ?? null),
      includesAllPostedJournals: allJournalsIncluded,
      accounts,
      totals: {
        debitMinor: tD.toString(),
        creditMinor: tC.toString(),
        closingDebitBalanceMinor: tCloseD.toString(),
        closingCreditBalanceMinor: tCloseC.toString(),
        balanced: tD === tC && tCloseD === tCloseC,
      },
      controlChecks,
    };
  }

  // ── Account balance projection ─────────────────────────────────────────────

  async accountBalances(accountId: string, q: Record<string, string | undefined>) {
    const only = optCurrency(q.currency);
    if (only && !(SUPPORTED_CURRENCIES as readonly string[]).includes(only)) throw validationFailed(`currency must be one of ${SUPPORTED_CURRENCIES.join(', ')}.`);
    const now = (await this.prisma.$queryRaw<Array<{ now: Date }>>`SELECT now() AS now`)[0].now; // database clock: the ledger's own time basis
    const account = await this.prisma.investmentAccount.findUnique({ where: { id: accountId }, select: { id: true, accountReference: true, status: true } });
    if (!account) throw notFound('The account');
    const codes = only ? [only] : [...SUPPORTED_CURRENCIES];
    // ONE statement = one snapshot (admin code never sets an isolation level, K-12): stored position, journal-derived cash /
    // principal, active reservations and pending counts are read at the same instant, so the comparison is meaningful.
    const rows = await this.prisma.$queryRaw<BalanceRow[]>`
      WITH c AS (SELECT DISTINCT x AS cur FROM unnest(${codes}::text[]) x
                 UNION SELECT p."currency"::text FROM "ledger_positions" p WHERE p."investmentAccountId" = ${accountId}::uuid AND (${only ?? null}::text IS NULL OR p."currency" = ${only ?? null}::text))
      SELECT c.cur AS currency,
             (SELECT p."cashMinor"::text FROM "ledger_positions" p WHERE p."investmentAccountId" = ${accountId}::uuid AND p."currency" = c.cur) AS "posCash",
             (SELECT p."principalMinor"::text FROM "ledger_positions" p WHERE p."investmentAccountId" = ${accountId}::uuid AND p."currency" = c.cur) AS "posPrincipal",
             (SELECT p."reservedMinor"::text FROM "ledger_positions" p WHERE p."investmentAccountId" = ${accountId}::uuid AND p."currency" = c.cur) AS "posReserved",
             (SELECT p."updatedAt" FROM "ledger_positions" p WHERE p."investmentAccountId" = ${accountId}::uuid AND p."currency" = c.cur) AS "posUpdatedAt",
             (SELECT COALESCE(sum(CASE WHEN e."direction" = 'CREDIT' THEN e."amountMinor" ELSE -e."amountMinor" END), 0)::text FROM "ledger_entries" e
               WHERE e."investmentAccountId" = ${accountId}::uuid AND e."currency" = c.cur AND e."ledgerAccountCode" = '2010') AS "jCash",
             (SELECT COALESCE(sum(CASE WHEN e."direction" = 'CREDIT' THEN e."amountMinor" ELSE -e."amountMinor" END), 0)::text FROM "ledger_entries" e
               WHERE e."investmentAccountId" = ${accountId}::uuid AND e."currency" = c.cur AND e."ledgerAccountCode" = '2020') AS "jPrincipal",
             (SELECT count(*)::int FROM "ledger_entries" e WHERE e."investmentAccountId" = ${accountId}::uuid AND e."currency" = c.cur) AS "entryCount",
             (SELECT max(e."createdAt") FROM "ledger_entries" e WHERE e."investmentAccountId" = ${accountId}::uuid AND e."currency" = c.cur) AS "lastEntryAt",
             (SELECT count(*)::int FROM "ledger_reservations" r WHERE r."investmentAccountId" = ${accountId}::uuid AND r."currency" = c.cur AND r."status" = 'ACTIVE') AS "resCount",
             (SELECT COALESCE(sum(r."amountMinor"), 0)::text FROM "ledger_reservations" r WHERE r."investmentAccountId" = ${accountId}::uuid AND r."currency" = c.cur AND r."status" = 'ACTIVE' AND r."sourceType" = 'INVESTMENT') AS "resInvestment",
             (SELECT COALESCE(sum(r."amountMinor"), 0)::text FROM "ledger_reservations" r WHERE r."investmentAccountId" = ${accountId}::uuid AND r."currency" = c.cur AND r."status" = 'ACTIVE' AND r."sourceType" = 'WITHDRAWAL') AS "resWithdrawal",
             (SELECT count(*)::int FROM "financial_transactions" t WHERE t."investmentAccountId" = ${accountId}::uuid AND t."currency" = c.cur AND t."type" = 'DEPOSIT' AND t."status" IN ('DRAFT', 'AWAITING_SETTLEMENT')) AS "pendDeposits",
             (SELECT count(*)::int FROM "financial_transactions" t WHERE t."investmentAccountId" = ${accountId}::uuid AND t."currency" = c.cur AND t."type" = 'WITHDRAWAL' AND t."status" IN ('DRAFT', 'AWAITING_SETTLEMENT')) AS "pendWithdrawals",
             (SELECT count(*)::int FROM "investments" i WHERE i."investmentAccountId" = ${accountId}::uuid AND i."currency" = c.cur AND i."status" IN ('DRAFT', 'FUNDING_PENDING')) AS "pendInvestments"
        FROM c ORDER BY c.cur`;
    const balances = rows.map((r) => {
      const ledgerCash = big(r.jCash);
      const ledgerPrincipal = big(r.jPrincipal);
      const resInv = big(r.resInvestment);
      const resWd = big(r.resWithdrawal);
      const reserved = resInv + resWd;
      const posRecorded = r.posCash !== null;
      const noActivity = !posRecorded && r.entryCount === 0 && r.resCount === 0;
      const mismatches: string[] = [];
      if (!noActivity) {
        if (big(r.posCash) !== ledgerCash) mismatches.push('POSITION_CASH_NE_JOURNALS');
        if (big(r.posPrincipal) !== ledgerPrincipal) mismatches.push('POSITION_PRINCIPAL_NE_JOURNALS');
        if (big(r.posReserved) !== reserved) mismatches.push('POSITION_RESERVED_NE_ACTIVE_RESERVATIONS');
        if (reserved > ledgerCash) mismatches.push('RESERVED_EXCEEDS_CASH');
      }
      const status = noActivity ? 'NO_ACTIVITY' : mismatches.length ? 'INCONSISTENT' : 'CONSISTENT';
      const known = status !== 'INCONSISTENT';
      return {
        currency: r.currency,
        status,
        mismatches,
        // "0" = the ledger records no such amount; null = the amount cannot be stated (the projection is inconsistent).
        postedCashMinor: known ? ledgerCash.toString() : null,
        reservedMinor: known ? reserved.toString() : null,
        availableMinor: known ? (ledgerCash - reserved).toString() : null,
        postedPrincipalMinor: known ? ledgerPrincipal.toString() : null,
        lastLedgerEntryAt: isoTs(r.lastEntryAt),
        evidence: {
          journalCashMinor: ledgerCash.toString(),
          journalPrincipalMinor: ledgerPrincipal.toString(),
          positionRecorded: posRecorded,
          positionCashMinor: r.posCash,
          positionPrincipalMinor: r.posPrincipal,
          positionReservedMinor: r.posReserved,
          positionUpdatedAt: isoTs(r.posUpdatedAt),
          activeReservationCount: r.resCount,
          activeInvestmentFundingReservedMinor: resInv.toString(),
          activeWithdrawalReservedMinor: resWd.toString(),
        },
        excludedPending: {
          depositsAwaitingPosting: r.pendDeposits,
          withdrawalsAwaitingPosting: r.pendWithdrawals,
          investmentsNotYetReserved: r.pendInvestments,
        },
      };
    });
    return {
      accountId: account.id,
      accountReference: account.accountReference,
      accountStatus: account.status,
      asOf: isoTs(now)!,
      definitions: BALANCE_DEFINITIONS,
      balances,
    };
  }

  // ── Obligations (maturities + interim interest) ────────────────────────────

  async obligations(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const kind = optEnum(q.kind, OBLIGATION_KINDS, 'kind');
    const dueState = optEnum(q.dueState, OBLIGATION_DUE_STATES, 'dueState');
    const currency = optCurrency(q.currency);
    const accountId = optUuid(q.accountId, 'accountId');
    const dueFrom = optDate(q.dueFrom, 'dueFrom');
    const dueTo = optDate(q.dueTo, 'dueTo');
    if (dueFrom && dueTo && dueFrom.getTime() > dueTo.getTime()) throw validationFailed('dueFrom must be on or before dueTo.');
    const now = this.clock.now();
    const today = isoDate(now)!;
    const base = Prisma.sql`
      WITH o AS (
        SELECT 'MATURITY'::text AS kind, m."id", m."investmentAccountId" AS acct, m."currency", m."dueDate" AS due, m."status", i."status" AS inv
          FROM "investment_maturities" m JOIN "investments" i ON i."id" = m."investmentId"
        UNION ALL
        SELECT 'INTEREST_PAYMENT'::text, p."id", p."investmentAccountId", p."currency", p."periodEnd", p."status", i."status"
          FROM "investment_interest_periods" p JOIN "investments" i ON i."id" = p."investmentId"
      ), s AS (
        SELECT o.*, CASE
          WHEN o."status" IN ('SETTLED', 'REDEEMED', 'ROLLED_OVER') THEN o."status"
          WHEN o.kind = 'INTEREST_PAYMENT' AND o.inv <> 'BOOKED' THEN 'NOT_PAYABLE'
          WHEN o.due > ${today}::date THEN 'UPCOMING'
          WHEN o.due = ${today}::date THEN 'DUE'
          ELSE 'OVERDUE' END AS ds
        FROM o)`;
    const c: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (kind) c.push(Prisma.sql`s.kind = ${kind}`);
    if (currency) c.push(Prisma.sql`s."currency" = ${currency}`);
    if (accountId) c.push(Prisma.sql`s.acct = ${accountId}::uuid`);
    if (dueFrom) c.push(Prisma.sql`s.due >= ${isoDate(dueFrom)}::date`);
    if (dueTo) c.push(Prisma.sql`s.due <= ${isoDate(dueTo)}::date`);
    const filtered = Prisma.join(c, ' AND ');
    const withState = dueState ? Prisma.sql`${filtered} AND s.ds = ${dueState}` : filtered;
    const [counts, ids] = await Promise.all([
      this.prisma.$queryRaw<Array<{ ds: string; n: bigint }>>`${base} SELECT s.ds, count(*) AS n FROM s WHERE ${filtered} GROUP BY 1`,
      this.prisma.$queryRaw<Array<{ kind: string; id: string; ds: string }>>`${base}
        SELECT s.kind, s."id"::text AS id, s.ds FROM s WHERE ${withState} ORDER BY s.due ASC, s.kind ASC, s."id" ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    ]);
    const byState = Object.fromEntries(OBLIGATION_DUE_STATES.map((st) => [st, Number(counts.find((x) => x.ds === st)?.n ?? 0)])) as Record<string, number>;
    const total = dueState ? byState[dueState] : Object.values(byState).reduce((a, b) => a + b, 0);
    const matIds = ids.filter((r) => r.kind === 'MATURITY').map((r) => r.id);
    const perIds = ids.filter((r) => r.kind === 'INTEREST_PAYMENT').map((r) => r.id);
    const [mats, pers] = await Promise.all([
      matIds.length ? this.prisma.investmentMaturity.findMany({ where: { id: { in: matIds } } }) : Promise.resolve([] as InvestmentMaturity[]),
      perIds.length ? this.prisma.investmentInterestPeriod.findMany({ where: { id: { in: perIds } } }) : Promise.resolve([] as InvestmentInterestPeriod[]),
    ]);
    const invIds = [...new Set([...mats.map((m) => m.investmentId), ...pers.map((p) => p.investmentId)])];
    const acctIds = [...new Set([...mats.map((m) => m.investmentAccountId), ...pers.map((p) => p.investmentAccountId)])];
    const [invs, accts, pend] = await Promise.all([
      invIds.length ? this.prisma.investment.findMany({ where: { id: { in: invIds } }, select: { id: true, investmentReference: true } }) : ([] as Array<{ id: string; investmentReference: string }>),
      acctIds.length ? this.prisma.investmentAccount.findMany({ where: { id: { in: acctIds } }, select: { id: true, accountReference: true } }) : ([] as Array<{ id: string; accountReference: string }>),
      ids.length
        ? this.prisma.adminApprovalRequest.findMany({
            where: { status: 'PENDING', action: { in: PENDING_OBLIGATION_ACTIONS }, targetId: { in: [...matIds, ...perIds, ...invIds] } },
            select: { id: true, action: true, targetId: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          })
        : ([] as Array<{ id: string; action: string; targetId: string }>),
    ]);
    const I = new Map(invs.map((x) => [x.id, x.investmentReference]));
    const A = new Map(accts.map((x) => [x.id, x.accountReference]));
    const pendingFor = (targets: string[]) => pend.filter((p) => targets.includes(p.targetId)).map((p) => ({ approvalRequestId: p.id, action: p.action }));
    const daysOver = (due: Date, ds: string) => (ds === 'OVERDUE' ? Math.round((Date.parse(`${today}T00:00:00.000Z`) - due.getTime()) / DAY_MS) : null);
    const items = ids.map((r) => {
      if (r.kind === 'MATURITY') {
        const m = mats.find((x) => x.id === r.id)!;
        const recorded = m.status !== 'SCHEDULED';
        const amount = recorded
          ? m.actualReturnMinor === null ? null : (big(m.principalMinor) + big(m.actualReturnMinor) - big(m.taxWithheldMinor)).toString()
          : m.expectedReturnMinor === null ? null : (big(m.principalMinor) + big(m.expectedReturnMinor)).toString();
        return {
          kind: 'MATURITY',
          obligationId: m.id,
          investmentId: m.investmentId,
          investmentReference: I.get(m.investmentId) ?? '',
          accountId: m.investmentAccountId,
          accountReference: A.get(m.investmentAccountId) ?? '',
          currency: m.currency,
          dueDate: isoDate(m.dueDate)!,
          storedStatus: m.status,
          dueState: r.ds,
          daysOverdue: daysOver(m.dueDate, r.ds),
          amountMinor: amount,
          amountBasis: recorded ? 'NET_SETTLED_PRINCIPAL_PLUS_RETURN' : 'GROSS_EXPECTED_PRINCIPAL_PLUS_RETURN',
          amountStatus: amount === null ? 'UNAVAILABLE' : recorded ? 'RECORDED' : 'EXPECTED',
          settlementJournalId: m.settlementJournalId,
          settledAt: isoTs(m.settledAt),
          pendingRequests: pendingFor([m.id, m.investmentId]),
        };
      }
      const p = pers.find((x) => x.id === r.id)!;
      const settled = p.status === 'SETTLED';
      const amount = settled && p.grossInterestMinor !== null ? (big(p.grossInterestMinor) - big(p.taxWithheldMinor)).toString() : null;
      return {
        kind: 'INTEREST_PAYMENT',
        obligationId: p.id,
        investmentId: p.investmentId,
        investmentReference: I.get(p.investmentId) ?? '',
        accountId: p.investmentAccountId,
        accountReference: A.get(p.investmentAccountId) ?? '',
        currency: p.currency,
        dueDate: isoDate(p.periodEnd)!,
        storedStatus: p.status,
        dueState: r.ds,
        daysOverdue: daysOver(p.periodEnd, r.ds),
        amountMinor: amount,
        amountBasis: settled ? 'NET_SETTLED_INTEREST' : 'SEE_INTEREST_SCHEDULE_ESTIMATE',
        amountStatus: amount === null ? 'UNAVAILABLE' : 'RECORDED',
        settlementJournalId: p.settlementJournalId,
        settledAt: isoTs(p.settledAt),
        pendingRequests: pendingFor([p.id]),
      };
    });
    return { asOfDate: today, generatedAt: isoTs(now)!, gracePolicy: null, countsByDueState: byState, items, page, pageSize, total };
  }
}
