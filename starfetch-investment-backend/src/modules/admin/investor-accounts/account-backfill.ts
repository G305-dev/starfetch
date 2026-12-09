import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { AuthzEvidenceSealer, ClaimJson, digest, ts } from '../authz/authz-evidence';
import { BACKFILL_LOCK_KEY } from './investor-accounts.constants';
import { linkPortfolio, newAccountReference } from './investor-accounts.handler';

/**
 * Phase A3 — deterministic, idempotent investment-account provisioning: the one-off initial BACKFILL and the recurring
 * RECONCILIATION (same engine, same rules, same evidence; acceptance correction P0-2). Operator-run with the
 * least-privileged provisioning credential (docs/admin/sql/ADMIN_A3_PROVISIONER_PRIVILEGES.sql) or the DB owner;
 * never with the runtime credential, and no owner credential is ever present in the runtime.
 *
 * Eligibility (nothing is guessed; anything ambiguous goes to quarantine for a maker-checker resolution):
 *  • INDIVIDUAL account — every INVESTOR user whose selected account type is INDIVIDUAL. An UNCLASSIFIED investor
 *    (no type selected) is NOT eligible; a portfolio owned by one is quarantined PORTFOLIO_OWNER_UNCLASSIFIED.
 *  • JOINT account — every joint account with at least one member (none → quarantine JOINT_ACCOUNT_WITHOUT_MEMBERS).
 *  • CORPORATE account — every corporate account with a CORPORATE onboarding application
 *    (none → quarantine CORPORATE_ACCOUNT_WITHOUT_APPLICATION).
 *  • Each unlinked portfolio is linked to its existing owner's account, or quarantined with a reason
 *    (PORTFOLIO_OWNER_AMBIGUOUS, PORTFOLIO_OWNER_MISSING, PORTFOLIO_OWNER_NOT_INVESTOR, PORTFOLIO_OWNER_UNCLASSIFIED,
 *    CORPORATE_PORTFOLIO_WITHOUT_ACCOUNT, CORPORATE_PORTFOLIO_AMBIGUOUS, PORTFOLIO_OWNER_UNRESOLVED,
 *    ACCOUNT_ALREADY_HAS_PORTFOLIO, ACCOUNT_CLOSED).
 *  • Every account is created PENDING_ACTIVATION v1 (the database refuses anything else). Nothing is activated.
 *  • At most one account per owner (unique indexes); a stable reference (SFI/SFJ/SFC-…) assigned once.
 *  • Idempotent: owners that already have an account, portfolios already linked and subjects with an OPEN (or
 *    NO_ACCOUNT-resolved) quarantine record are skipped, so a re-run creates nothing new. A failed run commits
 *    nothing, so retrying is always safe.
 *
 * The whole run is one transaction under an advisory lock (also taken by an approved CREATE_ACCOUNT quarantine
 * resolution, so the two never race). Before commit it verifies that holdings and transactions (counts and minor-unit
 * sums PER CURRENCY — amounts in different currencies are never added together) are unchanged, that every portfolio is
 * linked or quarantined, and that the run created no non-pending account; any failure rolls the entire run back.
 * `dryRun` executes the same code and rolls back.
 */

export { BACKFILL_LOCK_KEY };

export type ProvisioningMode = 'BACKFILL' | 'RECONCILIATION';

export interface BackfillInput {
  changeReference: string;
  operator: string;
  dryRun: boolean;
  sealer: Pick<AuthzEvidenceSealer, 'seal'>;
  now?: () => Date;
  /** BACKFILL (default): initial run. RECONCILIATION: recurring run; refused until a BACKFILL run has completed. */
  mode?: ProvisioningMode;
}

/** Totals of ONE currency (minor units of that currency; decimal strings, never floats). */
export interface CurrencyTotals {
  holdingsCount: number;
  holdingsValueMinorSum: string;
  transactionsCount: number;
  transactionsAmountMinorSum: string;
}

/**
 * Financial totals. Counts are currency-independent; sums exist only per currency (`byCurrency`, keyed by ISO code) —
 * an all-currency sum would be meaningless and is never computed or labelled as NGN.
 */
export interface FinancialTotals {
  portfolios: number;
  holdingsCount: number;
  transactionsCount: number;
  byCurrency: Record<string, CurrencyTotals>;
}

export interface BackfillSummary {
  runId: string;
  mode: ProvisioningMode;
  dryRun: boolean;
  changeReference: string;
  accountsCreated: { INDIVIDUAL: number; JOINT: number; CORPORATE: number };
  portfoliosLinked: number;
  quarantined: Record<string, number>;
  skipped: { ownersWithAccount: number; portfoliosAlreadyLinked: number; subjectsAlreadyQuarantined: number };
  before: FinancialTotals;
  after: FinancialTotals;
  coverage: { portfolios: number; linked: number; quarantined: number; unaccounted: number };
  verification: { ok: boolean; failures: string[] };
}

export class BackfillError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly summary?: BackfillSummary,
  ) {
    super(message);
  }
}

class DryRunRollback extends Error {
  constructor(readonly summary: BackfillSummary) {
    super('dry run');
  }
}

type Tx = Prisma.TransactionClient;
type Kind = 'INDIVIDUAL' | 'JOINT' | 'CORPORATE';

const CHANGE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{2,63}$/;

type CurrencyRow = { currency: string; hc: bigint; hs: string; tc: bigint; tsum: string };

function byCurrencyOf(rows: CurrencyRow[]): Record<string, CurrencyTotals> {
  const out: Record<string, CurrencyTotals> = {};
  for (const r of rows) {
    out[r.currency] = { holdingsCount: Number(r.hc), holdingsValueMinorSum: r.hs, transactionsCount: Number(r.tc), transactionsAmountMinorSum: r.tsum };
  }
  return out;
}

/** Per-currency holdings/transactions totals, optionally for one portfolio (deterministic currency order). */
async function currencyTotals(db: Tx | PrismaClient, portfolioId: string | null): Promise<Record<string, CurrencyTotals>> {
  const rows = await db.$queryRaw<CurrencyRow[]>`
    WITH h AS (SELECT "currency", count(*) AS n, COALESCE(sum("valueMinor"), 0) AS s FROM "holdings"
                WHERE ${portfolioId}::uuid IS NULL OR "portfolioId" = ${portfolioId}::uuid GROUP BY "currency"),
         t AS (SELECT "currency", count(*) AS n, COALESCE(sum("amountMinor"), 0) AS s FROM "transactions"
                WHERE ${portfolioId}::uuid IS NULL OR "portfolioId" = ${portfolioId}::uuid GROUP BY "currency")
    SELECT c."currency", COALESCE(h.n, 0) AS hc, COALESCE(h.s, 0)::text AS hs, COALESCE(t.n, 0) AS tc, COALESCE(t.s, 0)::text AS tsum
      FROM (SELECT "currency" FROM h UNION SELECT "currency" FROM t) c
      LEFT JOIN h ON h."currency" = c."currency" LEFT JOIN t ON t."currency" = c."currency"
     ORDER BY c."currency"`;
  return byCurrencyOf(rows);
}

export async function financialTotals(db: Tx | PrismaClient): Promise<FinancialTotals> {
  const rows = await db.$queryRaw<Array<{ p: bigint; hc: bigint; tc: bigint }>>`
    SELECT (SELECT count(*) FROM "portfolios") AS p, (SELECT count(*) FROM "holdings") AS hc, (SELECT count(*) FROM "transactions") AS tc`;
  const r = rows[0];
  return { portfolios: Number(r.p), holdingsCount: Number(r.hc), transactionsCount: Number(r.tc), byCurrency: await currencyTotals(db, null) };
}

/** Before/after comparison: counts, then every currency's counts and sums (a currency appearing/disappearing fails). */
export function compareTotals(before: FinancialTotals, after: FinancialTotals): string[] {
  const failures: string[] = [];
  for (const k of ['portfolios', 'holdingsCount', 'transactionsCount'] as const) {
    if (before[k] !== after[k]) failures.push(`${k} changed (${before[k]} -> ${after[k]})`);
  }
  const currencies = [...new Set([...Object.keys(before.byCurrency), ...Object.keys(after.byCurrency)])].sort();
  for (const c of currencies) {
    const b = before.byCurrency[c];
    const a = after.byCurrency[c];
    if (!b || !a) {
      failures.push(`${c} totals ${b ? 'disappeared' : 'appeared'}`);
      continue;
    }
    for (const k of ['holdingsCount', 'holdingsValueMinorSum', 'transactionsCount', 'transactionsAmountMinorSum'] as const) {
      if (String(b[k]) !== String(a[k])) failures.push(`${c} ${k} changed (${b[k]} -> ${a[k]})`);
    }
  }
  return failures;
}

/** Portfolio coverage: linked, covered by a quarantine record (OPEN or resolved NO_ACCOUNT), or unaccounted. */
export async function portfolioCoverage(db: Tx | PrismaClient): Promise<BackfillSummary['coverage']> {
  const rows = await db.$queryRaw<Array<{ p: bigint; l: bigint; q: bigint; u: bigint }>>`
    SELECT count(*) AS p,
           count(*) FILTER (WHERE p."investmentAccountId" IS NOT NULL) AS l,
           count(*) FILTER (WHERE p."investmentAccountId" IS NULL AND EXISTS (
             SELECT 1 FROM "investment_account_quarantine" q WHERE q."portfolioId" = p."id" AND (q."status" = 'OPEN' OR q."resolution" = 'NO_ACCOUNT'))) AS q,
           count(*) FILTER (WHERE p."investmentAccountId" IS NULL AND NOT EXISTS (
             SELECT 1 FROM "investment_account_quarantine" q WHERE q."portfolioId" = p."id" AND (q."status" = 'OPEN' OR q."resolution" = 'NO_ACCOUNT'))) AS u
      FROM "portfolios" p`;
  const r = rows[0];
  return { portfolios: Number(r.p), linked: Number(r.l), quarantined: Number(r.q), unaccounted: Number(r.u) };
}

export async function runAccountBackfill(db: PrismaClient, input: BackfillInput): Promise<BackfillSummary> {
  const changeReference = input.changeReference.trim();
  const operator = input.operator.trim();
  if (!CHANGE_REF_RE.test(changeReference)) throw new BackfillError('INVALID_ARGUMENT', 'The change reference must be 3-64 characters [A-Za-z0-9._:/-].');
  if (operator.length < 2 || operator.length > 120) throw new BackfillError('INVALID_ARGUMENT', 'The operator label must be 2-120 characters.');
  const now = input.now ?? (() => new Date());
  const mode: ProvisioningMode = input.mode ?? 'BACKFILL';

  try {
    return await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${BACKFILL_LOCK_KEY}))`;
        if (mode === 'RECONCILIATION' && (await tx.investmentAccountBackfillRun.count({ where: { completedAt: { not: null } } })) === 0) {
          throw new BackfillError('RECONCILIATION_REQUIRES_BACKFILL', 'Run and verify the initial backfill before scheduling reconciliation runs.');
        }
        const summary = await backfillInTx(tx, { changeReference, operator, sealer: input.sealer, now, dryRun: input.dryRun, mode });
        if (!summary.verification.ok) throw new BackfillError('BACKFILL_VERIFICATION_FAILED', `Backfill verification failed: ${summary.verification.failures.join('; ')}`, summary);
        if (input.dryRun) throw new DryRunRollback(summary);
        return summary;
      },
      // Default isolation (READ COMMITTED; the admin audit chain requires it and admin code never sets a level — H-01).
      // Runs are serialized by the advisory lock. A concurrent investor write during the run changes the financial
      // totals and fails verification → full rollback (run it in a quiet window).
      { maxWait: 10_000, timeout: 15 * 60_000 },
    );
  } catch (e) {
    if (e instanceof DryRunRollback) return e.summary;
    throw e;
  }
}

async function backfillInTx(
  tx: Tx,
  input: { changeReference: string; operator: string; sealer: Pick<AuthzEvidenceSealer, 'seal'>; now: () => Date; dryRun: boolean; mode: ProvisioningMode },
): Promise<BackfillSummary> {
  const { sealer } = input;
  const before = await financialTotals(tx);
  const runId = randomUUID();
  const startedAt = input.now();
  await tx.investmentAccountBackfillRun.create({
    data: {
      id: runId,
      changeReference: input.changeReference,
      operator: input.operator,
      startedAt,
      authzEvidence: sealer.seal('investment_account_backfill_runs', 'I', runId, { changeReference: input.changeReference, operator: input.operator, startedAt: ts(startedAt) }),
    },
  });
  const x = { backfillRun: runId };

  const summary: BackfillSummary = {
    runId,
    mode: input.mode,
    dryRun: input.dryRun,
    changeReference: input.changeReference,
    accountsCreated: { INDIVIDUAL: 0, JOINT: 0, CORPORATE: 0 },
    portfoliosLinked: 0,
    quarantined: {},
    skipped: { ownersWithAccount: 0, portfoliosAlreadyLinked: 0, subjectsAlreadyQuarantined: 0 },
    before,
    after: before,
    coverage: { portfolios: 0, linked: 0, quarantined: 0, unaccounted: 0 },
    verification: { ok: false, failures: [] },
  };

  // Subjects that already carry a quarantine record that is still OPEN, or was resolved as NO_ACCOUNT, are not
  // re-examined (a deliberate decision is never overridden by a later run).
  const existingQ = await tx.investmentAccountQuarantine.findMany({
    where: { OR: [{ status: 'OPEN' }, { resolution: 'NO_ACCOUNT' }] },
    select: { portfolioId: true, subjectUserId: true, subjectJointAccountId: true, subjectCorporateAccountId: true },
  });
  const qPortfolio = new Set(existingQ.map((q) => q.portfolioId).filter((v): v is string => !!v));
  const qJoint = new Set(existingQ.map((q) => q.subjectJointAccountId).filter((v): v is string => !!v));
  const qCorp = new Set(existingQ.map((q) => q.subjectCorporateAccountId).filter((v): v is string => !!v));
  const qUser = new Set(existingQ.map((q) => q.subjectUserId).filter((v): v is string => !!v));

  const quarantine = async (
    subject: { kind: 'PORTFOLIO'; portfolioId: string } | { kind: 'USER'; userId: string } | { kind: 'JOINT_ACCOUNT'; jointAccountId: string } | { kind: 'CORPORATE_ACCOUNT'; corporateAccountId: string },
    reasonCode: string,
    details: Record<string, string | number | boolean | null>,
  ) => {
    const id = randomUUID();
    const cols = {
      subjectKind: subject.kind,
      portfolioId: subject.kind === 'PORTFOLIO' ? subject.portfolioId : null,
      subjectUserId: subject.kind === 'USER' ? subject.userId : null,
      subjectJointAccountId: subject.kind === 'JOINT_ACCOUNT' ? subject.jointAccountId : null,
      subjectCorporateAccountId: subject.kind === 'CORPORATE_ACCOUNT' ? subject.corporateAccountId : null,
      reasonCode,
      runId,
      status: 'OPEN',
    };
    // Frozen financial findings, per currency. The two sum columns carry the sums of the single currency the
    // portfolio holds; a multi-currency portfolio is MIXED and an empty subject NONE (sum columns 0; per-currency
    // totals in totalsByCurrency).
    const byCurrency = subject.kind === 'PORTFOLIO' ? await currencyTotals(tx, subject.portfolioId) : {};
    const currencies = Object.keys(byCurrency);
    const totalsCurrency = currencies.length === 0 ? 'NONE' : currencies.length === 1 ? currencies[0] : 'MIXED';
    const single = currencies.length === 1 ? byCurrency[currencies[0]] : null;
    const fin = {
      holdingsCount: Object.values(byCurrency).reduce((n, c) => n + c.holdingsCount, 0),
      transactionsCount: Object.values(byCurrency).reduce((n, c) => n + c.transactionsCount, 0),
      holdingsValueMinorSum: single ? single.holdingsValueMinorSum : '0',
      transactionsAmountMinorSum: single ? single.transactionsAmountMinorSum : '0',
    };
    const totalsByCurrency = byCurrency as unknown as { [k: string]: ClaimJson };
    await tx.investmentAccountQuarantine.create({
      data: {
        id,
        ...cols,
        details: details as Prisma.InputJsonValue,
        holdingsCount: fin.holdingsCount,
        holdingsValueMinorSum: fin.holdingsValueMinorSum,
        transactionsCount: fin.transactionsCount,
        transactionsAmountMinorSum: fin.transactionsAmountMinorSum,
        totalsCurrency,
        totalsByCurrency: totalsByCurrency as Prisma.InputJsonValue,
        // The frozen findings are bound into the evidence (acceptance correction P1-5): counts as numbers, the
        // NUMERIC(38,0) sums as SHA-256 of their decimal text (the guard digests the stored value), details and the
        // per-currency totals as jsonb objects.
        authzEvidence: sealer.seal(
          'investment_account_quarantine',
          'I',
          id,
          {
            ...cols,
            details,
            holdingsCount: fin.holdingsCount,
            transactionsCount: fin.transactionsCount,
            holdingsValueMinorSum: digest(fin.holdingsValueMinorSum),
            transactionsAmountMinorSum: digest(fin.transactionsAmountMinorSum),
            totalsCurrency,
            totalsByCurrency,
          },
          x,
        ),
      },
    });
    summary.quarantined[reasonCode] = (summary.quarantined[reasonCode] ?? 0) + 1;
  };

  const createAccount = async (kind: Kind, ownerId: string): Promise<string> => {
    const id = randomUUID();
    const claims = {
      accountReference: newAccountReference(kind),
      ownerKind: kind,
      ownerUserId: kind === 'INDIVIDUAL' ? ownerId : null,
      ownerJointAccountId: kind === 'JOINT' ? ownerId : null,
      ownerCorporateAccountId: kind === 'CORPORATE' ? ownerId : null,
      status: 'PENDING_ACTIVATION',
      origin: 'BACKFILL',
      backfillRunId: runId,
      creationApprovalId: null,
      version: 1,
    };
    await tx.investmentAccount.create({ data: { id, ...claims, authzEvidence: sealer.seal('investment_accounts', 'I', id, claims, x) } });
    summary.accountsCreated[kind] += 1;
    return id;
  };

  // ── Owners ──────────────────────────────────────────────────────────────
  const accountByUser = new Map<string, { id: string; status: string; hasPortfolio: boolean }>();
  const accountByJoint = new Map<string, { id: string; status: string; hasPortfolio: boolean }>();
  const accountByCorp = new Map<string, { id: string; status: string; hasPortfolio: boolean }>();
  for (const a of await tx.investmentAccount.findMany({ select: { id: true, status: true, ownerUserId: true, ownerJointAccountId: true, ownerCorporateAccountId: true, portfolio: { select: { id: true } } } })) {
    const v = { id: a.id, status: a.status, hasPortfolio: !!a.portfolio };
    if (a.ownerUserId) accountByUser.set(a.ownerUserId, v);
    if (a.ownerJointAccountId) accountByJoint.set(a.ownerJointAccountId, v);
    if (a.ownerCorporateAccountId) accountByCorp.set(a.ownerCorporateAccountId, v);
  }

  // Individuals (deterministic order: createdAt, id). UNCLASSIFIED investors (no account type) are not eligible.
  const individuals = await tx.user.findMany({
    where: { role: 'INVESTOR', primaryAccountType: 'INDIVIDUAL' },
    select: { id: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  for (const u of individuals) {
    if (accountByUser.has(u.id)) {
      summary.skipped.ownersWithAccount += 1;
      continue;
    }
    if (qUser.has(u.id)) {
      summary.skipped.subjectsAlreadyQuarantined += 1;
      continue;
    }
    accountByUser.set(u.id, { id: await createAccount('INDIVIDUAL', u.id), status: 'PENDING_ACTIVATION', hasPortfolio: false });
  }

  // Joint accounts.
  const joints = await tx.jointAccount.findMany({ select: { id: true, _count: { select: { members: true } } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  for (const j of joints) {
    if (accountByJoint.has(j.id)) {
      summary.skipped.ownersWithAccount += 1;
      continue;
    }
    if (qJoint.has(j.id)) {
      summary.skipped.subjectsAlreadyQuarantined += 1;
      continue;
    }
    if (j._count.members === 0) {
      await quarantine({ kind: 'JOINT_ACCOUNT', jointAccountId: j.id }, 'JOINT_ACCOUNT_WITHOUT_MEMBERS', { members: 0 });
      qJoint.add(j.id);
      continue;
    }
    accountByJoint.set(j.id, { id: await createAccount('JOINT', j.id), status: 'PENDING_ACTIVATION', hasPortfolio: false });
  }

  // Corporate accounts.
  const corps = await tx.corporateAccount.findMany({
    select: { id: true, applications: { where: { kind: 'CORPORATE' }, select: { id: true }, take: 1 } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  for (const c of corps) {
    if (accountByCorp.has(c.id)) {
      summary.skipped.ownersWithAccount += 1;
      continue;
    }
    if (qCorp.has(c.id)) {
      summary.skipped.subjectsAlreadyQuarantined += 1;
      continue;
    }
    if (c.applications.length === 0) {
      await quarantine({ kind: 'CORPORATE_ACCOUNT', corporateAccountId: c.id }, 'CORPORATE_ACCOUNT_WITHOUT_APPLICATION', { applications: 0 });
      qCorp.add(c.id);
      continue;
    }
    accountByCorp.set(c.id, { id: await createAccount('CORPORATE', c.id), status: 'PENDING_ACTIVATION', hasPortfolio: false });
  }

  // ── Portfolios ──────────────────────────────────────────────────────────
  const portfolios = await tx.portfolio.findMany({
    select: { id: true, userId: true, jointAccountId: true, investmentAccountId: true, user: { select: { role: true, primaryAccountType: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  for (const p of portfolios) {
    if (p.investmentAccountId) {
      summary.skipped.portfoliosAlreadyLinked += 1;
      continue;
    }
    if (qPortfolio.has(p.id)) {
      summary.skipped.subjectsAlreadyQuarantined += 1;
      continue;
    }
    const q = (reason: string, details: Record<string, string | number | boolean | null> = {}) => quarantine({ kind: 'PORTFOLIO', portfolioId: p.id }, reason, details);
    if (p.userId && p.jointAccountId) {
      await q('PORTFOLIO_OWNER_AMBIGUOUS');
      continue;
    }
    if (!p.userId && !p.jointAccountId) {
      await q('PORTFOLIO_OWNER_MISSING');
      continue;
    }
    let target: { id: string; status: string; hasPortfolio: boolean } | undefined;
    if (p.jointAccountId) {
      target = accountByJoint.get(p.jointAccountId);
      if (!target) {
        await q('PORTFOLIO_OWNER_UNRESOLVED', { ownerKind: 'JOINT' });
        continue;
      }
    } else if (p.user?.role !== 'INVESTOR') {
      await q('PORTFOLIO_OWNER_NOT_INVESTOR');
      continue;
    } else if (p.user.primaryAccountType === null) {
      // Never guessed: the owner has not chosen INDIVIDUAL or CORPORATE yet.
      await q('PORTFOLIO_OWNER_UNCLASSIFIED');
      continue;
    } else if (p.user.primaryAccountType === 'CORPORATE') {
      const apps = await tx.onboardingApplication.findMany({
        where: { kind: 'CORPORATE', initiatingUserId: p.userId!, ownerCorporateAccountId: { not: null } },
        select: { ownerCorporateAccountId: true },
      });
      const corpIds = [...new Set(apps.map((a) => a.ownerCorporateAccountId!))];
      if (corpIds.length === 0) {
        await q('CORPORATE_PORTFOLIO_WITHOUT_ACCOUNT');
        continue;
      }
      if (corpIds.length > 1) {
        await q('CORPORATE_PORTFOLIO_AMBIGUOUS', { corporateAccounts: corpIds.length });
        continue;
      }
      target = accountByCorp.get(corpIds[0]);
      if (!target) {
        await q('PORTFOLIO_OWNER_UNRESOLVED', { ownerKind: 'CORPORATE' });
        continue;
      }
    } else {
      target = accountByUser.get(p.userId!);
      if (!target) {
        await q('PORTFOLIO_OWNER_UNRESOLVED', { ownerKind: 'INDIVIDUAL' });
        continue;
      }
    }
    if (target.status === 'CLOSED') {
      await q('ACCOUNT_CLOSED');
      continue;
    }
    if (target.hasPortfolio) {
      await q('ACCOUNT_ALREADY_HAS_PORTFOLIO');
      continue;
    }
    // Exactly the two granted columns (the provisioning and runtime roles have UPDATE on nothing else; a Prisma
    // update would also write "updatedAt").
    await linkPortfolio(tx, p.id, target.id, sealer.seal('portfolios', 'U', p.id, { investmentAccountId: target.id }, x));
    target.hasPortfolio = true;
    summary.portfoliosLinked += 1;
  }

  // ── Verification (inside the transaction; a failure rolls everything back) ─
  summary.after = await financialTotals(tx);
  summary.coverage = await portfolioCoverage(tx);
  const failures: string[] = compareTotals(summary.before, summary.after);
  if (summary.coverage.unaccounted !== 0) failures.push(`${summary.coverage.unaccounted} portfolio(s) neither linked nor quarantined`);
  const nonPending = await tx.investmentAccount.count({ where: { backfillRunId: runId, NOT: { status: 'PENDING_ACTIVATION' } } });
  if (nonPending !== 0) failures.push(`${nonPending} backfilled account(s) are not PENDING_ACTIVATION`);
  const created = summary.accountsCreated.INDIVIDUAL + summary.accountsCreated.JOINT + summary.accountsCreated.CORPORATE;
  const recorded = await tx.investmentAccount.count({ where: { backfillRunId: runId } });
  if (recorded !== created) failures.push(`account count mismatch (${recorded} recorded, ${created} created)`);
  summary.verification = { ok: failures.length === 0, failures };

  const completedAt = input.now();
  await tx.investmentAccountBackfillRun.update({
    where: { id: runId },
    data: { completedAt, summary: JSON.parse(JSON.stringify(summary)) as Prisma.InputJsonValue },
  });
  await tx.adminAuditEvent.create({
    data: {
      actorKind: 'CLI',
      action: input.mode === 'RECONCILIATION' ? 'INVESTMENT_ACCOUNT_RECONCILIATION_COMPLETED' : 'INVESTMENT_ACCOUNT_BACKFILL_COMPLETED',
      targetType: 'investment_account_backfill_run',
      targetId: runId,
      outcome: summary.verification.ok ? 'SUCCESS' : 'FAILED',
      reasonCode: `BACKFILL:${runId}`.slice(0, 80),
      details: {
        changeReference: input.changeReference,
        mode: input.mode,
        accountsCreated: summary.accountsCreated,
        portfoliosLinked: summary.portfoliosLinked,
        quarantined: summary.quarantined,
        coverage: summary.coverage,
      } as Prisma.InputJsonValue,
    },
  });
  return summary;
}

/** Read-only verification report (any time after the backfill; no writes). */
export async function verifyAccountBackfill(db: PrismaClient) {
  const coverage = await portfolioCoverage(db);
  const totals = await financialTotals(db);
  const failures: string[] = [];
  if (coverage.unaccounted !== 0) failures.push(`${coverage.unaccounted} portfolio(s) neither linked nor quarantined`);
  const mismatched = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*) AS n FROM "portfolios" p JOIN "investment_accounts" a ON a."id" = p."investmentAccountId"
     WHERE NOT ((a."ownerKind" = 'INDIVIDUAL' AND p."userId" = a."ownerUserId")
             OR (a."ownerKind" = 'JOINT' AND p."jointAccountId" = a."ownerJointAccountId")
             OR (a."ownerKind" = 'CORPORATE' AND EXISTS (SELECT 1 FROM "onboarding_applications" o WHERE o."kind" = 'CORPORATE'
                   AND o."ownerCorporateAccountId" = a."ownerCorporateAccountId" AND o."initiatingUserId" = p."userId")))`;
  if (Number(mismatched[0].n) !== 0) failures.push(`${mismatched[0].n} linked portfolio(s) do not match their account owner`);
  const activeWithoutPrereq = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*) AS n FROM "investment_accounts" a
     WHERE a."status" = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM "bank_account_records" b WHERE b."investmentAccountId" = a."id" AND b."status" = 'VERIFIED')`;
  if (Number(activeWithoutPrereq[0].n) !== 0) failures.push(`${activeWithoutPrereq[0].n} ACTIVE account(s) without a VERIFIED bank record`);
  // Provisioning backlog: eligible owners with neither an account nor a covering quarantine record. Non-zero means a
  // reconciliation run is due (or failing) — the scheduled job alerts on it.
  const backlogRows = await db.$queryRaw<Array<{ i: bigint; j: bigint; c: bigint }>>`
    SELECT
      (SELECT count(*) FROM "users" u
        WHERE u."role" = 'INVESTOR' AND u."primaryAccountType" = 'INDIVIDUAL'
          AND NOT EXISTS (SELECT 1 FROM "investment_accounts" a WHERE a."ownerUserId" = u."id")
          AND NOT EXISTS (SELECT 1 FROM "investment_account_quarantine" q WHERE q."subjectUserId" = u."id" AND (q."status" = 'OPEN' OR q."resolution" = 'NO_ACCOUNT'))) AS i,
      (SELECT count(*) FROM "joint_accounts" j
        WHERE NOT EXISTS (SELECT 1 FROM "investment_accounts" a WHERE a."ownerJointAccountId" = j."id")
          AND NOT EXISTS (SELECT 1 FROM "investment_account_quarantine" q WHERE q."subjectJointAccountId" = j."id" AND (q."status" = 'OPEN' OR q."resolution" = 'NO_ACCOUNT'))) AS j,
      (SELECT count(*) FROM "corporate_accounts" c
        WHERE NOT EXISTS (SELECT 1 FROM "investment_accounts" a WHERE a."ownerCorporateAccountId" = c."id")
          AND NOT EXISTS (SELECT 1 FROM "investment_account_quarantine" q WHERE q."subjectCorporateAccountId" = c."id" AND (q."status" = 'OPEN' OR q."resolution" = 'NO_ACCOUNT'))) AS c`;
  const backlog = {
    individualOwners: Number(backlogRows[0].i),
    jointAccounts: Number(backlogRows[0].j),
    corporateAccounts: Number(backlogRows[0].c),
    portfolios: coverage.unaccounted,
  };
  if (backlog.individualOwners !== 0) failures.push(`${backlog.individualOwners} eligible individual investor(s) without an account or quarantine record`);
  if (backlog.jointAccounts !== 0) failures.push(`${backlog.jointAccounts} joint account(s) without an investment account or quarantine record`);
  if (backlog.corporateAccounts !== 0) failures.push(`${backlog.corporateAccounts} corporate account(s) without an investment account or quarantine record`);
  const pendingPerOwner = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*) AS n FROM (
      SELECT COALESCE("ownerUserId", "ownerJointAccountId", "ownerCorporateAccountId") AS o FROM "investment_accounts"
       WHERE "status" = 'PENDING_ACTIVATION' GROUP BY 1 HAVING count(*) > 1) d`;
  if (Number(pendingPerOwner[0].n) !== 0) failures.push(`${pendingPerOwner[0].n} owner(s) with more than one PENDING_ACTIVATION account`);
  const runs = await db.investmentAccountBackfillRun.findMany({ orderBy: { startedAt: 'asc' }, select: { id: true, changeReference: true, startedAt: true, completedAt: true, summary: true } });
  const accounts = await db.investmentAccount.groupBy({ by: ['ownerKind', 'status'], _count: { _all: true } });
  const quarantine = await db.investmentAccountQuarantine.groupBy({ by: ['status', 'reasonCode'], _count: { _all: true } });
  return {
    ok: failures.length === 0,
    failures,
    backlog,
    coverage,
    totals,
    accounts: accounts.map((a) => ({ ownerKind: a.ownerKind, status: a.status, count: a._count._all })),
    quarantine: quarantine.map((q) => ({ status: q.status, reasonCode: q.reasonCode, count: q._count._all })),
    runs: runs.map((r) => ({
      runId: r.id,
      mode: ((r.summary ?? {}) as { mode?: string }).mode ?? 'BACKFILL',
      changeReference: r.changeReference,
      startedAt: r.startedAt.toISOString(),
      completedAt: r.completedAt?.toISOString() ?? null,
    })),
  };
}
