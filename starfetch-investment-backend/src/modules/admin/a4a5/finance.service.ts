import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { ADMIN_ERROR, adminError, forbidden, notFound, resourceVersionStale, validationFailed } from '../core/admin-errors';
import { lockStaffSet } from '../core/staff-locks';
import { StaffStepUpService } from '../auth/services/staff-step-up.service';
import { NotificationOutboxService } from '../a7/notification-outbox.service';
import { ApprovalService, GovernanceCall, requireReason } from '../governance/approval.service';
import { isSuperAdminSingleActorRequest, SUPER_ADMIN_AUTHORIZATION_MODE } from '../governance/super-admin-authority';
import { PermissionResolver } from '../rbac/permission.resolver';
import { maskReference, ReferenceDigestKey, referenceDigest } from './a4a5-config';
import {
  blockedError,
  etag,
  isoDate,
  isoTs,
  minor,
  newReference,
  objectOf,
  oneOf,
  onlyKeys,
  pageOf,
  parseDate,
  parseMinor,
  policyBlockers,
  requireIdempotencyKey,
  safeRef,
  Tx,
  uuidOf,
} from './a4a5-common';
import { accountEligibility, positionOf, reconClaims, ReconValues, transactionClaims, TransactionValues, verificationClaims, VerificationValues, verifiedBank } from './a4a5-rules';
import { actionsFor, findDirectReplay, historyOf, keyDigest, lockIdempotencyKey, mapDirectWriteError, optCurrency, optDate, optEnum, optUuid, optSearch } from './a4a5-service-kit';
import {
  A4A5_ERROR,
  A4A5_THREE_PERSON_ACTIONS,
  MONEY_FLOW_VERIFY_PERMISSION,
  MONEY_FLOW_VERIFY_STEP_UP,
  A4A5_LIMITS,
  A4A5_POLICY_REGISTER,
  A4A5_ROUTE_ACTIONS,
  A4A5ApprovalAction,
  ADJUSTMENT_ALLOWED_ACCOUNTS,
  ADJUSTMENT_REASONS,
  Blocker,
  BLOCKERS,
  ENTRY_DIRECTIONS,
  JOURNAL_SOURCE_TYPES,
  LEDGER_ACCOUNTS,
  LINE_DIRECTIONS,
  RECONCILIATION_RESOLUTIONS,
  RECONCILIATION_STATUSES,
  REVERSAL_REASONS,
  SETTLEMENT_FAILURE_ACCOUNT_NOT_TRANSACTABLE,
  SETTLEMENT_FAILURE_CODES,
  SETTLEMENT_METHODS,
  STATEMENT_STATUSES,
  SUPPORTED_CURRENCIES,
  TRANSACTION_STATUSES,
  TRANSACTION_TYPES,
} from './a4a5.constants';
import { A4A5Approvals, referenceKeyBlockers } from './a4a5.handler';
import { EMPTY_RELEASE_STATE, loadReleaseState } from './a4a5-release-policy';

type TxRow = Prisma.FinancialTransactionGetPayload<object>;
type JournalRow = Prisma.LedgerJournalGetPayload<object>;
type StatementRow = Prisma.BankStatementGetPayload<object>;

export const TX_DIRECT = ['TRANSACTION_DRAFT_CREATED'] as const;
export const TX_HISTORY = [...TX_DIRECT, 'TRANSACTION_APPROVED', 'TRANSACTION_POSTED', 'TRANSACTION_FAILED', 'TRANSACTION_REVERSED'];
export const STATEMENT_DIRECT = ['STATEMENT_IMPORTED'] as const;
export const RECON_HISTORY = ['RECONCILIATION_MATCHED', 'RECONCILIATION_RESOLVED'];
const TX_APPLIES: Record<string, readonly string[]> = {
  TRANSACTION_APPROVE: ['DRAFT'],
  TRANSACTION_SETTLE: ['AWAITING_SETTLEMENT'],
  TRANSACTION_REVERSE: ['POSTED'],
};
const VERIFY_DIRECT = ['MONEY_FLOW_VERIFIED'] as const;
const A4A5_ROUTE_ACTIONS_ALL: readonly string[] = Object.values(A4A5_ROUTE_ACTIONS).flat();
const lineDirectionOf = (type: string) => (type === 'DEPOSIT' ? 'CREDIT' : 'DEBIT');
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

// ── Canonical statement forms (keyed through the reference digest; CC-17 / CC-18) ──

export interface ParsedLine {
  lineNo: number;
  valueDate: string;
  direction: 'CREDIT' | 'DEBIT';
  amount: bigint;
  reference: string;
}

/** Line fingerprint under key k: domain-separated SHA-256 of currency|valueDate|direction|amount|referenceDigest_k. */
export function lineFingerprint(k: ReferenceDigestKey, currency: string, l: ParsedLine): string {
  return sha(`starfetch.a5.statement-line.v1\u0000${currency}|${l.valueDate}|${l.direction}|${l.amount.toString()}|${referenceDigest(k, l.reference)}`);
}

/** Statement fingerprint under key k (re-import detection; checked under every configured key). */
export function statementFingerprint(k: ReferenceDigestKey, currency: string, periodFrom: string, periodTo: string, lines: ParsedLine[]): string {
  const body = lines.map((l) => [l.lineNo, l.valueDate, l.direction, l.amount.toString(), referenceDigest(k, l.reference)].join('|')).join('\n');
  return sha(`starfetch.a5.statement.v1\u0000${currency}|${periodFrom}|${periodTo}\n${body}`);
}

export interface StoredLine {
  id: string;
  lineNo: number;
  valueDate: string;
  direction: string;
  amount: bigint;
  currency: string;
  referenceDigest: string;
  referenceKeyId: string;
  referenceMasked: string;
  lineFingerprint: string;
  duplicateOfLineId: string | null;
  initialMatchStatus: string;
}

/** Byte-identical to the database's a4a5_statement_lines_digest() (sealed as the statement's linesDigest). */
export function statementLinesDigest(lines: StoredLine[]): string {
  const canon = [...lines]
    .sort((a, b) => a.lineNo - b.lineNo)
    .map((l) =>
      [l.lineNo, l.valueDate, l.direction, l.amount.toString(), l.currency, l.referenceDigest, l.referenceKeyId, l.referenceMasked, l.lineFingerprint, l.duplicateOfLineId ?? '', l.initialMatchStatus].join('|'),
    )
    .join('\n');
  return sha(canon);
}

/**
 * Phase A5 — deposits / withdrawals (DRAFT → APPROVE → SETTLE (evidence) → POSTED, REVERSE), the posted ledger,
 * statement import + reconciliation and ledger adjustments. Only approved requests post journals (in the handler);
 * this service prepares drafts, stages statements and builds the request payloads (evidence digested server-side).
 */
@Injectable()
export class FinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalService,
    private readonly handler: A4A5Approvals,
    private readonly resolver: PermissionResolver,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    private readonly config: AdminConfigService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    private readonly stepUp: StaffStepUpService,
    // Phase A7: staff notice of statement lines needing review (no-op unless NOTIFICATION_EVENTS_ENABLED=approved-v1).
    private readonly outbox: NotificationOutboxService,
  ) {}

  private get keyring(): readonly ReferenceDigestKey[] {
    return this.config.a4a5.referenceKeyring;
  }

  private async requireActor(tx: Tx, staffId: string, permission: string) {
    const [me] = await lockStaffSet(tx, [staffId]);
    if (!me || me.status !== 'ACTIVE' || me.recoveryReviewRequiredAt !== null) throw forbidden();
    const perms = await this.resolver.resolve(staffId, tx);
    if (!perms.permissions.includes(permission)) throw forbidden('You do not have permission for this action.', { requiredPermission: permission });
    return perms;
  }

  private async accountRefs(ids: string[]) {
    const rows = ids.length ? await this.prisma.investmentAccount.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, accountReference: true } }) : [];
    return new Map(rows.map((r) => [r.id, r.accountReference]));
  }

  // ── Transactions ──────────────────────────────────────────────────────────

  async listTransactions(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const accountId = optUuid(q.accountId, 'accountId');
    const type = optEnum(q.type, TRANSACTION_TYPES, 'type');
    const status = optEnum(q.status, TRANSACTION_STATUSES, 'status');
    const currency = optCurrency(q.currency);
    const dateFrom = optDate(q.dateFrom, 'dateFrom');
    const dateTo = optDate(q.dateTo, 'dateTo');
    const s = optSearch(q.q)?.toUpperCase();
    let accountIds: string[] | undefined;
    if (s && /^SF[IJC]-/.test(s)) accountIds = (await this.prisma.investmentAccount.findMany({ where: { accountReference: s }, select: { id: true } })).map((a) => a.id);
    const where: Prisma.FinancialTransactionWhereInput = {
      ...(accountId ? { investmentAccountId: accountId } : {}),
      ...(type ? { type } : {}),
      ...(status ? { status } : {}),
      ...(currency ? { currency } : {}),
      ...(dateFrom || dateTo ? { createdAt: { ...(dateFrom ? { gte: dateFrom } : {}), ...(dateTo ? { lt: new Date(dateTo.getTime() + 86_400_000) } : {}) } } : {}),
      ...(s ? (accountIds ? { investmentAccountId: { in: accountIds } } : { transactionReference: s }) : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.financialTransaction.count({ where }),
      this.prisma.financialTransaction.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { items: await this.transactionItems(rows), page, pageSize, total };
  }

  private async transactionItems(rows: TxRow[]) {
    if (!rows.length) return [];
    const [A, settlements] = await Promise.all([
      this.accountRefs(rows.map((r) => r.investmentAccountId)),
      this.prisma.financialSettlement.findMany({ where: { transactionId: { in: rows.map((r) => r.id) } }, select: { transactionId: true, referenceMasked: true } }),
    ]);
    const S = new Map(settlements.map((x) => [x.transactionId, x.referenceMasked]));
    return rows.map((t) => ({
      transactionId: t.id,
      transactionReference: t.transactionReference,
      accountId: t.investmentAccountId,
      accountReference: A.get(t.investmentAccountId) ?? '',
      type: t.type,
      direction: lineDirectionOf(t.type),
      status: t.status,
      amountMinor: minor(t.amountMinor)!,
      currency: t.currency,
      occurredAt: isoTs(t.occurredAt),
      createdAt: isoTs(t.createdAt)!,
      updatedAt: isoTs(t.updatedAt)!,
      version: t.version,
      etag: etag(t.version),
      approvalRequestId: t.approvalRequestId,
      settlementReferenceMasked: S.get(t.id) ?? null,
      journalId: t.journalId,
    }));
  }

  async getTransaction(viewerId: string, id: string) {
    const t = await this.prisma.financialTransaction.findUnique({ where: { id } });
    if (!t) throw notFound('The transaction');
    const [[item], settlement, reservation, journal, reversal, payout, perms, history] = await Promise.all([
      this.transactionItems([t]),
      this.prisma.financialSettlement.findUnique({ where: { transactionId: id } }),
      this.prisma.ledgerReservation.findFirst({ where: { sourceType: 'WITHDRAWAL', sourceId: id } }),
      t.journalId ? this.prisma.ledgerJournal.findUnique({ where: { id: t.journalId } }) : null,
      t.reversalJournalId ? this.prisma.ledgerJournal.findUnique({ where: { id: t.reversalJournalId } }) : null,
      t.payoutBankRecordId ? this.prisma.bankAccountRecord.findUnique({ where: { id: t.payoutBankRecordId }, select: { id: true, bankName: true, accountNumberLast4: true } }) : null,
      this.resolver.resolve(viewerId),
      historyOf(this.prisma, 'financial_transaction', id, TX_HISTORY),
    ]);
    const acts = await actionsFor(this.handler, this.prisma, {
      actions: A4A5_ROUTE_ACTIONS.transaction,
      targetType: 'financial_transaction',
      targetId: id,
      version: t.version,
      perms: perms.permissions,
      applicable: (a) => (TX_APPLIES[a] ?? []).includes(t.status),
      now: this.clock.now(),
    });
    return {
      ...item,
      note: t.note,
      settlement: settlement
        ? {
            outcome: settlement.outcome,
            valueDate: isoDate(settlement.valueDate),
            method: settlement.method,
            referenceMasked: settlement.referenceMasked,
            evidenceReference: settlement.evidenceReference,
            failureCode: settlement.failureCode,
            verifiedByStaffId: settlement.verifiedByStaffId,
            approvalRequestId: settlement.approvalRequestId,
            settledAt: isoTs(settlement.createdAt)!,
          }
        : null,
      payoutBankDetails: payout ? { bankDetailsId: payout.id, bankName: payout.bankName, accountNumberMasked: `******${payout.accountNumberLast4}` } : null,
      reservation: reservation ? { reservationId: reservation.id, status: reservation.status, amountMinor: minor(reservation.amountMinor)! } : null,
      journal: journal ? { journalId: journal.id, journalReference: journal.journalReference, postedAt: isoTs(journal.postedAt)! } : null,
      reversal: reversal && t.reversedAt && t.reversalApprovalId ? { journalId: reversal.id, journalReference: reversal.journalReference, reversedAt: isoTs(t.reversedAt)!, approvalRequestId: t.reversalApprovalId } : null,
      history,
      ...acts,
    };
  }

  async createTransaction(call: GovernanceCall, b: Record<string, unknown>) {
    this.handler.assertFeature('A5');
    const key = requireIdempotencyKey(call.idempotencyKey);
    onlyKeys(b, ['accountId', 'type', 'amountMinor', 'currency', 'note']);
    const accountId = uuidOf(b.accountId, 'accountId');
    const type = oneOf(b.type, TRANSACTION_TYPES, 'type');
    const amount = parseMinor(b.amountMinor, 'amountMinor');
    if (typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency)) throw validationFailed('currency must be a 3-letter ISO code.');
    const currency = b.currency;
    let note: string | null = null;
    if (b.note !== undefined && b.note !== null) {
      if (typeof b.note !== 'string' || b.note.length > 500) throw validationFailed('note must be at most 500 characters.');
      note = b.note.trim() || null;
    }
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, TX_DIRECT, call.contentSha256);
    if (replay) return this.getTransaction(call.session.staffId, replay);
    const id = randomUUID();
    let target: string = id;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        const again = await findDirectReplay(tx, call.session.staffId, key, TX_DIRECT, call.contentSha256);
        if (again) {
          target = again;
          return;
        }
        await this.requireActor(tx, call.session.staffId, 'transactions.prepare');
        const account = await tx.investmentAccount.findUnique({ where: { id: accountId }, select: { id: true } });
        if (!account) throw notFound('The account');
        const elig = await accountEligibility(tx, accountId, { currency, lockSource: true });
        const blockers: Blocker[] = [...elig.blockers];
        if (type === 'WITHDRAWAL') {
          const pos = await positionOf(tx, accountId, currency);
          if (pos.available < amount) blockers.push(BLOCKERS.INSUFFICIENT_AVAILABLE_BALANCE);
        }
        if (blockers.length) throw blockedError(blockers, 'This transaction cannot be prepared.');
        const v: TransactionValues = {
          transactionReference: newReference('SFT'),
          investmentAccountId: accountId,
          type,
          status: 'DRAFT',
          amountMinor: amount,
          currency,
          note,
          approvalRequestId: null,
          payoutBankRecordId: null,
          payoutBankRecordVersion: null,
          settlementApprovalId: null,
          occurredAt: null,
          journalId: null,
          reversalApprovalId: null,
          reversalJournalId: null,
          reversedAt: null,
          createdByStaffId: call.session.staffId,
          version: 1,
        };
        await tx.financialTransaction.create({ data: { id, ...v, authzEvidence: this.evidence.seal('financial_transactions', 'I', id, transactionClaims(v), { session: call.session.sessionId }) } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'TRANSACTION_DRAFT_CREATED',
          targetType: 'financial_transaction',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { transactionReference: v.transactionReference, transactionType: type, toStatus: 'DRAFT', amountMinor: amount.toString(), currency, version: 1, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapDirectWriteError(e, BLOCKERS.ACCOUNT_NOT_ACTIVE);
    }
    return this.getTransaction(call.session.staffId, target);
  }

  /** Reference digests: the chosen key's digest + the digests under every other configured key (CC-17). */
  private digestsOf(reference: string, keyId: string) {
    const k = this.keyring.find((x) => x.keyId === keyId)!;
    return {
      referenceKeyId: k.keyId,
      referenceDigest: referenceDigest(k, reference),
      priorReferenceDigests: this.keyring.filter((x) => x.keyId !== keyId).map((x) => ({ keyId: x.keyId, digest: referenceDigest(x, reference) })),
    };
  }

  async requestTransactionChange(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const action = oneOf(b.action, A4A5_ROUTE_ACTIONS.transaction, 'action');
    const reason = requireReason(b.reason);
    const t = await this.prisma.financialTransaction.findUnique({ where: { id } });
    if (!t) throw notFound('The transaction');
    const [item] = await this.transactionItems([t]);
    const base: Record<string, unknown> = {
      transactionReference: t.transactionReference,
      accountReference: item.accountReference,
      transactionType: t.type,
      amountMinor: t.amountMinor.toString(),
      currency: t.currency,
      fromStatus: t.status,
    };
    let payload: Record<string, unknown>;
    if (action === 'TRANSACTION_APPROVE') {
      onlyKeys(b, ['action', 'reason']);
      payload = { ...base, toStatus: 'AWAITING_SETTLEMENT' };
    } else if (action === 'TRANSACTION_REVERSE') {
      onlyKeys(b, ['action', 'reason', 'reasonCode']);
      payload = { ...base, toStatus: 'REVERSED', reasonCode: oneOf(b.reasonCode, REVERSAL_REASONS, 'reasonCode') };
    } else {
      const outcome = oneOf(b.outcome, ['SETTLED', 'FAILED'] as const, 'outcome');
      if (outcome === 'FAILED') {
        onlyKeys(b, ['action', 'reason', 'outcome', 'failureCode', 'evidenceReference']);
        payload = { ...base, toStatus: 'FAILED', outcome, failureCode: oneOf(b.failureCode, SETTLEMENT_FAILURE_CODES, 'failureCode'), evidenceReference: safeRef(b.evidenceReference, 'evidenceReference') };
      } else {
        onlyKeys(b, ['action', 'reason', 'outcome', 'evidence']);
        const ev = objectOf(b.evidence, 'evidence');
        onlyKeys(ev, ['method', 'settlementReference', 'valueDate', 'amountMinor', 'currency', 'evidenceReference', 'counterpartyMatchesVerifiedBankRecord', 'statementLineId'], 'evidence');
        const method = oneOf(ev.method, SETTLEMENT_METHODS, 'evidence.method');
        const reference = safeRef(ev.settlementReference, 'evidence.settlementReference');
        const valueDate = isoDate(parseDate(ev.valueDate, 'evidence.valueDate'))!;
        const amountMinor = parseMinor(ev.amountMinor, 'evidence.amountMinor').toString();
        if (typeof ev.currency !== 'string' || !/^[A-Z]{3}$/.test(ev.currency)) throw validationFailed('evidence.currency must be a 3-letter ISO code.');
        const evidenceReference = safeRef(ev.evidenceReference, 'evidence.evidenceReference');
        if (ev.counterpartyMatchesVerifiedBankRecord !== true) throw validationFailed('evidence.counterpartyMatchesVerifiedBankRecord must be true.');
        const statementLineId = ev.statementLineId === undefined || ev.statementLineId === null ? null : uuidOf(ev.statementLineId, 'evidence.statementLineId');
        if (this.keyring.length === 0) throw blockedError([BLOCKERS.REFERENCE_KEY_ROTATED], 'Settlement evidence cannot be recorded: no reference-digest key is configured.');
        // Key choice: the current key, or — when bound to an imported line digested under a previous (still configured)
        // key with the same reference — that line's key, so the line still reconciles after a rotation.
        let keyId = this.keyring[0].keyId;
        if (statementLineId) {
          const line = await this.prisma.bankStatementLine.findUnique({ where: { id: statementLineId }, select: { referenceKeyId: true, referenceDigest: true } });
          const k = line ? this.keyring.find((x) => x.keyId === line.referenceKeyId) : undefined;
          if (line && k && referenceDigest(k, reference) === line.referenceDigest) keyId = k.keyId;
        }
        const elig = await accountEligibility(this.prisma as unknown as Tx, t.investmentAccountId, {});
        const bank = verifiedBank(elig.facts);
        payload = {
          ...base,
          toStatus: 'POSTED',
          outcome,
          settlementMethod: method,
          ...this.digestsOf(reference, keyId),
          settlementReferenceMasked: maskReference(reference),
          valueDate,
          amountMinor,
          currency: ev.currency,
          evidenceReference,
          counterpartyAttested: true,
          statementLineId,
          bankRecordId: bank?.id ?? null,
          bankRecordVersion: bank?.version ?? null,
        };
        // `amountMinor` of a SETTLED request is the EVIDENCE amount (spread above, after `base`): the blockers compare it with
        // the stored transaction amount (SETTLEMENT_AMOUNT_MISMATCH); the stored amount is never taken from the request.
      }
    }
    return this.approvals.createTargeted(call, { action, targetId: id, payload, reason });
  }

  // ── Ledger ────────────────────────────────────────────────────────────────

  async summary(viewerId: string) {
    const [journals, sums, positions, recon, currencies, perms] = await Promise.all([
      this.prisma.ledgerJournal.groupBy({ by: ['currency'], _count: { _all: true } }),
      this.prisma.ledgerEntry.groupBy({ by: ['currency', 'ledgerAccountCode', 'direction'], _sum: { amountMinor: true } }),
      this.prisma.ledgerPosition.groupBy({ by: ['currency'], _sum: { cashMinor: true, principalMinor: true, reservedMinor: true } }),
      this.prisma.reconciliationItem.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.ledgerCurrency.findMany({ where: { code: { in: [...SUPPORTED_CURRENCIES] } }, orderBy: { code: 'asc' } }),
      this.resolver.resolve(viewerId),
    ]);
    const now = this.clock.now();
    const codes = [...new Set<string>([...SUPPORTED_CURRENCIES, ...journals.map((j) => j.currency)])].sort();
    const totalsByCurrency = codes.map((c) => {
      const accounts = Object.entries(LEDGER_ACCOUNTS).map(([code, a]) => {
        const d = BigInt(sums.find((s) => s.currency === c && s.ledgerAccountCode === code && s.direction === 'DEBIT')?._sum.amountMinor ?? 0n);
        const cr = BigInt(sums.find((s) => s.currency === c && s.ledgerAccountCode === code && s.direction === 'CREDIT')?._sum.amountMinor ?? 0n);
        return { ledgerAccountCode: code, name: a.name, class: a.class, normalBalance: a.normalBalance, debitMinor: d.toString(), creditMinor: cr.toString(), balanceMinor: (a.normalBalance === 'DEBIT' ? d - cr : cr - d).toString() };
      });
      const p = positions.find((x) => x.currency === c)?._sum;
      const cash = BigInt(p?.cashMinor ?? 0n);
      const reserved = BigInt(p?.reservedMinor ?? 0n);
      return {
        currency: c,
        journalCount: journals.find((j) => j.currency === c)?._count._all ?? 0,
        postedDebitMinor: accounts.reduce((s, a) => s + BigInt(a.debitMinor), 0n).toString(),
        postedCreditMinor: accounts.reduce((s, a) => s + BigInt(a.creditMinor), 0n).toString(),
        accounts,
        investorCashMinor: cash.toString(),
        investorPrincipalMinor: BigInt(p?.principalMinor ?? 0n).toString(),
        reservedMinor: reserved.toString(),
        availableInvestorCashMinor: (cash - reserved).toString(),
      };
    });
    const count = (s: string) => recon.find((r) => r.status === s)?._count._all ?? 0;
    const adjustments: Array<Record<string, unknown>> = [];
    for (const c of currencies) {
      const acts = await actionsFor(this.handler, this.prisma, {
        actions: A4A5_ROUTE_ACTIONS.adjustment,
        targetType: 'ledger_currency',
        targetId: c.code,
        version: c.adjustmentVersion,
        perms: perms.permissions,
        applicable: () => true,
        now,
      });
      adjustments.push({ currency: c.code, version: c.adjustmentVersion, etag: etag(c.adjustmentVersion), ...acts });
    }
    return {
      asOf: isoTs(now)!,
      policyMode: this.config.a4a5.syntheticPolicies ? 'SYNTHETIC_TEST_ONLY' : 'PRODUCTION',
      totalsByCurrency,
      reconciliationCounts: { unmatched: count('UNMATCHED'), candidate: count('CANDIDATE'), exceptions: count('EXCEPTION'), matched: count('MATCHED'), resolved: count('RESOLVED') },
      adjustments,
      pendingPolicies: Object.entries(A4A5_POLICY_REGISTER).map(([pid, v]) => ({ id: pid, status: v.status, owner: v.owner, source: v.source === '' ? null : v.source, title: v.title })),
    };
  }

  async listJournals(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const accountId = optUuid(q.accountId, 'accountId');
    const currency = optCurrency(q.currency);
    const dateFrom = optDate(q.dateFrom, 'dateFrom');
    const dateTo = optDate(q.dateTo, 'dateTo');
    const sourceType = optEnum(q.sourceType, JOURNAL_SOURCE_TYPES, 'sourceType');
    let ref: string | undefined;
    if (q.journalReference !== undefined) {
      ref = q.journalReference.trim().toUpperCase();
      if (ref.length < 3 || ref.length > 40) throw validationFailed('journalReference must be 3–40 characters.');
    }
    const where: Prisma.LedgerJournalWhereInput = {
      ...(currency ? { currency } : {}),
      ...(sourceType ? { sourceType } : {}),
      ...(ref ? { journalReference: ref } : {}),
      ...(dateFrom || dateTo ? { postedAt: { ...(dateFrom ? { gte: dateFrom } : {}), ...(dateTo ? { lt: new Date(dateTo.getTime() + 86_400_000) } : {}) } } : {}),
    };
    if (accountId) {
      const ids = await this.prisma.ledgerEntry.findMany({ where: { investmentAccountId: accountId }, select: { journalId: true }, distinct: ['journalId'] });
      where.id = { in: ids.map((x) => x.journalId) };
    }
    const [total, rows] = await Promise.all([
      this.prisma.ledgerJournal.count({ where }),
      this.prisma.ledgerJournal.findMany({ where, orderBy: [{ postedAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { items: await this.journalItems(rows), page, pageSize, total };
  }

  private async journalItems(rows: JournalRow[]) {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const [sums, counts, reversedBy, txs, invs, mats] = await Promise.all([
      this.prisma.ledgerEntry.groupBy({ by: ['journalId', 'direction'], where: { journalId: { in: ids } }, _sum: { amountMinor: true } }),
      this.prisma.ledgerEntry.groupBy({ by: ['journalId'], where: { journalId: { in: ids } }, _count: { _all: true } }),
      this.prisma.ledgerJournal.findMany({ where: { reversalOfJournalId: { in: ids } }, select: { id: true, reversalOfJournalId: true } }),
      this.prisma.financialTransaction.findMany({ where: { id: { in: rows.filter((r) => ['FINANCIAL_TRANSACTION', 'REVERSAL'].includes(r.sourceType)).map((r) => r.sourceId) } }, select: { id: true, transactionReference: true } }),
      this.prisma.investment.findMany({ where: { id: { in: rows.filter((r) => r.sourceType === 'INVESTMENT_BOOKING').map((r) => r.sourceId) } }, select: { id: true, investmentReference: true } }),
      this.prisma.investmentMaturity.findMany({ where: { id: { in: rows.filter((r) => r.sourceType === 'MATURITY_SETTLEMENT').map((r) => r.sourceId) } }, select: { id: true, investmentId: true } }),
    ]);
    const matInv = mats.length ? await this.prisma.investment.findMany({ where: { id: { in: mats.map((m) => m.investmentId) } }, select: { id: true, investmentReference: true } }) : [];
    const ref = new Map<string, string>([...txs.map((t) => [t.id, t.transactionReference] as const), ...invs.map((i) => [i.id, i.investmentReference] as const)]);
    for (const m of mats) ref.set(m.id, matInv.find((i) => i.id === m.investmentId)?.investmentReference ?? '');
    return rows.map((j) => ({
      journalId: j.id,
      journalReference: j.journalReference,
      sourceType: j.sourceType,
      sourceId: j.sourceId,
      sourceReference: ref.get(j.sourceId) ?? null,
      postingTemplate: j.postingTemplate,
      currency: j.currency,
      totalDebitMinor: BigInt(sums.find((s) => s.journalId === j.id && s.direction === 'DEBIT')?._sum.amountMinor ?? 0n).toString(),
      totalCreditMinor: BigInt(sums.find((s) => s.journalId === j.id && s.direction === 'CREDIT')?._sum.amountMinor ?? 0n).toString(),
      entryCount: counts.find((c) => c.journalId === j.id)?._count._all ?? 0,
      postedAt: isoTs(j.postedAt)!,
      reversalOfJournalId: j.reversalOfJournalId,
      reversedByJournalId: reversedBy.find((r) => r.reversalOfJournalId === j.id)?.id ?? null,
    }));
  }

  async getJournal(id: string) {
    const j = await this.prisma.ledgerJournal.findUnique({ where: { id } });
    if (!j) throw notFound('The journal');
    const [[item], entries] = await Promise.all([this.journalItems([j]), this.prisma.ledgerEntry.findMany({ where: { journalId: id }, orderBy: { lineNo: 'asc' } })]);
    const A = await this.accountRefs(entries.map((e) => e.investmentAccountId).filter((x): x is string => !!x));
    return {
      ...item,
      approvalRequestId: j.approvalRequestId,
      entries: entries.map((e) => ({
        entryId: e.id,
        lineNo: e.lineNo,
        ledgerAccountCode: e.ledgerAccountCode,
        ledgerAccountName: LEDGER_ACCOUNTS[e.ledgerAccountCode as keyof typeof LEDGER_ACCOUNTS]?.name ?? e.ledgerAccountCode,
        direction: e.direction,
        amountMinor: e.amountMinor.toString(),
        investmentAccountId: e.investmentAccountId,
        accountReference: e.investmentAccountId ? (A.get(e.investmentAccountId) ?? null) : null,
        investmentId: e.investmentId,
      })),
    };
  }

  // ── Statements ────────────────────────────────────────────────────────────

  private async statementItems(rows: StatementRow[]) {
    if (!rows.length) return [];
    const open = await this.prisma.$queryRaw<Array<{ sid: string; n: bigint }>>`
      SELECT l."statementId"::text AS sid, count(*) AS n FROM "reconciliation_items" r JOIN "bank_statement_lines" l ON l."id" = r."statementLineId"
       WHERE l."statementId" = ANY(${rows.map((r) => r.id)}::uuid[]) AND r."status" IN ('UNMATCHED', 'CANDIDATE', 'EXCEPTION') GROUP BY 1`;
    const O = new Map(open.map((o) => [o.sid, Number(o.n)]));
    return rows.map((s) => ({
      statementId: s.id,
      statementReference: s.statementReference,
      currency: s.currency,
      sourceLabel: s.sourceLabel,
      periodFrom: isoDate(s.periodFrom)!,
      periodTo: isoDate(s.periodTo)!,
      importedAt: isoTs(s.importedAt)!,
      importedByStaffId: s.importedByStaffId,
      lineCount: s.lineCount,
      duplicateLineCount: s.duplicateLineCount,
      openItemCount: O.get(s.id) ?? 0,
      status: (O.get(s.id) ?? 0) === 0 ? 'RECONCILED' : 'IMPORTED',
      version: 1,
    }));
  }

  async listStatements(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const status = optEnum(q.status, STATEMENT_STATUSES, 'status');
    const currency = optCurrency(q.currency);
    const dateFrom = optDate(q.dateFrom, 'dateFrom');
    const dateTo = optDate(q.dateTo, 'dateTo');
    const conds: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (currency) conds.push(Prisma.sql`s."currency" = ${currency}`);
    if (dateFrom) conds.push(Prisma.sql`s."periodTo" >= ${isoDate(dateFrom)}::date`);
    if (dateTo) conds.push(Prisma.sql`s."periodFrom" <= ${isoDate(dateTo)}::date`);
    if (status) {
      const openExists = Prisma.sql`EXISTS (SELECT 1 FROM "reconciliation_items" r JOIN "bank_statement_lines" l ON l."id" = r."statementLineId" WHERE l."statementId" = s."id" AND r."status" IN ('UNMATCHED', 'CANDIDATE', 'EXCEPTION'))`;
      conds.push(status === 'IMPORTED' ? openExists : Prisma.sql`NOT ${openExists}`);
    }
    const where = Prisma.join(conds, ' AND ');
    const [cnt, ids] = await Promise.all([
      this.prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "bank_statements" s WHERE ${where}`,
      this.prisma.$queryRaw<Array<{ id: string }>>`SELECT s."id"::text AS id FROM "bank_statements" s WHERE ${where} ORDER BY s."importedAt" DESC, s."id" ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    ]);
    const rows = await this.prisma.bankStatement.findMany({ where: { id: { in: ids.map((i) => i.id) } } });
    const order = new Map(ids.map((r, i) => [r.id, i]));
    rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    return { items: await this.statementItems(rows), page, pageSize, total: Number(cnt[0]?.n ?? 0) };
  }

  async getStatement(id: string, q: Record<string, string | undefined>) {
    const s = await this.prisma.bankStatement.findUnique({ where: { id } });
    if (!s) throw notFound('The statement');
    const { page, pageSize } = pageOf(q);
    const [[item], lines] = await Promise.all([
      this.statementItems([s]),
      this.prisma.bankStatementLine.findMany({ where: { statementId: id }, orderBy: { lineNo: 'asc' }, skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    const items = lines.length ? await this.prisma.reconciliationItem.findMany({ where: { statementLineId: { in: lines.map((l) => l.id) } } }) : [];
    const R = new Map(items.map((r) => [r.statementLineId, r]));
    return {
      ...item,
      lines: {
        items: lines.map((l) => {
          const r = R.get(l.id);
          const closed = r && (r.status === 'MATCHED' || r.status === 'RESOLVED');
          return {
            statementLineId: l.id,
            lineNo: l.lineNo,
            occurredAt: isoDate(l.valueDate)!,
            currency: l.currency,
            direction: l.direction,
            amountMinor: l.amountMinor.toString(),
            referenceMasked: l.referenceMasked,
            matchStatus: closed ? r!.status : l.duplicateOfLineId ? 'DUPLICATE' : (r?.status ?? l.initialMatchStatus),
            matchedTransactionId: r?.matchedTransactionId ?? null,
            reconciliationItemId: r?.id ?? '',
          };
        }),
        page,
        pageSize,
        total: s.lineCount,
      },
    };
  }

  private parseStatement(b: Record<string, unknown>) {
    onlyKeys(b, ['sourceLabel', 'currency', 'periodFrom', 'periodTo', 'lines']);
    if (typeof b.sourceLabel !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.()-]*$/.test(b.sourceLabel.trim()) || b.sourceLabel.trim().length < 3 || b.sourceLabel.trim().length > 60) {
      throw validationFailed('sourceLabel must be 3–60 characters (letters, digits, space, _ . ( ) -); no account numbers.');
    }
    if (typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency)) throw validationFailed('currency must be a 3-letter ISO code.');
    const periodFrom = isoDate(parseDate(b.periodFrom, 'periodFrom'))!;
    const periodTo = isoDate(parseDate(b.periodTo, 'periodTo'))!;
    if (periodFrom > periodTo) throw validationFailed('periodFrom must be on or before periodTo.');
    if (!Array.isArray(b.lines) || b.lines.length < 1 || b.lines.length > A4A5_LIMITS.statementMaxLines) throw validationFailed(`lines must hold 1–${A4A5_LIMITS.statementMaxLines} lines.`);
    const lines: ParsedLine[] = b.lines.map((raw, i) => {
      const l = objectOf(raw, `lines[${i}]`);
      onlyKeys(l, ['lineNo', 'valueDate', 'direction', 'amountMinor', 'reference'], `lines[${i}]`);
      if (l.lineNo !== i + 1) throw validationFailed(`lines[${i}].lineNo must be ${i + 1} (lines are numbered 1..n in order).`);
      const valueDate = isoDate(parseDate(l.valueDate, `lines[${i}].valueDate`))!;
      if (valueDate < periodFrom || valueDate > periodTo) throw validationFailed(`lines[${i}].valueDate must fall within the statement period.`);
      return {
        lineNo: i + 1,
        valueDate,
        direction: oneOf(l.direction, LINE_DIRECTIONS, `lines[${i}].direction`),
        amount: parseMinor(l.amountMinor, `lines[${i}].amountMinor`),
        reference: safeRef(l.reference, `lines[${i}].reference`),
      };
    });
    return { sourceLabel: b.sourceLabel.trim(), currency: b.currency, periodFrom, periodTo, lines };
  }

  /**
   * POST /finance/statements — stage a statement (never posts). In ONE transaction: the evidence-sealed statement (its
   * fingerprint, line count, duplicate count and canonical lines digest), every line, and one reconciliation item per
   * line in its initial state. The database re-derives count / digest / coverage at COMMIT (STATEMENT_*).
   */
  async importStatement(call: GovernanceCall, b: Record<string, unknown>) {
    this.handler.assertFeature('A5');
    const key = requireIdempotencyKey(call.idempotencyKey);
    const st = this.parseStatement(b);
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, STATEMENT_DIRECT, call.contentSha256);
    if (replay) return this.getStatement(replay, {});
    if (!(SUPPORTED_CURRENCIES as readonly string[]).includes(st.currency)) throw blockedError([BLOCKERS.CURRENCY_NOT_SUPPORTED]);
    const keyring = this.keyring;
    if (keyring.length === 0) throw blockedError([BLOCKERS.REFERENCE_KEY_ROTATED], 'No reference-digest key is configured.');
    const current = keyring[0];
    const fps = keyring.map((k) => statementFingerprint(k, st.currency, st.periodFrom, st.periodTo, st.lines));
    const id = randomUUID();
    let target: string = id;
    let already: string | null = null;
    try {
      await this.prisma.$transaction(
        async (tx) => {
          await lockIdempotencyKey(tx, call.session.staffId, key);
          const again = await findDirectReplay(tx, call.session.staffId, key, STATEMENT_DIRECT, call.contentSha256);
          if (again) {
            target = again;
            return;
          }
          await this.requireActor(tx, call.session.staffId, 'finance.statement-import');
          // Imports are serialised: duplicate detection spans statements and keys.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('a4a5-statement-import', 0))`;
          const keyBlockers = await referenceKeyBlockers(tx, keyring);
          if (keyBlockers.length) throw blockedError(keyBlockers, 'The reference-digest keyring does not match the registered keys.');
          const prev = await tx.bankStatement.findFirst({ where: { fingerprint: { in: fps } }, select: { id: true } });
          if (prev) {
            already = prev.id;
            return;
          }
          const stored = await this.classifyLines(tx, keyring, st.currency, st.lines);
          const dupCount = stored.filter((l) => l.duplicateOfLineId).length;
          const sv = {
            statementReference: newReference('SFS'),
            currency: st.currency,
            sourceLabel: st.sourceLabel,
            periodFrom: st.periodFrom,
            periodTo: st.periodTo,
            fingerprint: fps[0],
            referenceKeyId: current.keyId,
            linesDigest: statementLinesDigest(stored),
            lineCount: stored.length,
            duplicateLineCount: dupCount,
            importedByStaffId: call.session.staffId,
          };
          await tx.bankStatement.create({
            data: {
              id,
              ...sv,
              periodFrom: new Date(`${sv.periodFrom}T00:00:00.000Z`),
              periodTo: new Date(`${sv.periodTo}T00:00:00.000Z`),
              authzEvidence: this.evidence.seal('bank_statements', 'I', id, { ...sv }, { session: call.session.sessionId }),
            },
          });
          await tx.bankStatementLine.createMany({
            data: stored.map((l) => ({
              id: l.id,
              statementId: id,
              lineNo: l.lineNo,
              valueDate: new Date(`${l.valueDate}T00:00:00.000Z`),
              direction: l.direction,
              amountMinor: l.amount,
              currency: l.currency,
              referenceDigest: l.referenceDigest,
              referenceMasked: l.referenceMasked,
              referenceKeyId: l.referenceKeyId,
              lineFingerprint: l.lineFingerprint,
              duplicateOfLineId: l.duplicateOfLineId,
              initialMatchStatus: l.initialMatchStatus,
            })),
          });
          for (const l of stored) {
            const rid = randomUUID();
            const rv: ReconValues = {
              statementLineId: l.id,
              status: l.initialMatchStatus === 'DUPLICATE' ? 'EXCEPTION' : l.initialMatchStatus,
              candidateTransactionId: l.candidate,
              matchedTransactionId: null,
              mismatchReasonCode: l.reason,
              resolutionCode: null,
              resolutionApprovalId: null,
              resolvedAt: null,
              version: 1,
            };
            await tx.reconciliationItem.create({
              data: { id: rid, ...rv, authzEvidence: this.evidence.seal('reconciliation_items', 'I', rid, reconClaims(rv), { session: call.session.sessionId, actor: call.session.staffId }) },
            });
          }
          const tally = (s: string) => stored.filter((l) => l.initialMatchStatus === s).length;
          await this.audit.record(tx, {
            actorKind: 'STAFF',
            actorStaffId: call.session.staffId,
            sessionId: call.session.sessionId,
            action: 'STATEMENT_IMPORTED',
            targetType: 'bank_statement',
            targetId: id,
            outcome: 'SUCCESS',
            requestId: call.meta.requestId ?? null,
            details: {
              statementReference: sv.statementReference,
              currency: sv.currency,
              lineCount: sv.lineCount,
              duplicateLineCount: dupCount,
              candidateCount: tally('CANDIDATE'),
              exceptionCount: tally('EXCEPTION'),
              unmatchedCount: tally('UNMATCHED'),
              requestDigest: keyDigest(key),
              bodyDigest: call.contentSha256,
            },
          });
          await this.outbox.statementImported(
            tx,
            { id, statementReference: sv.statementReference, exceptionCount: tally('EXCEPTION') + tally('UNMATCHED') + tally('DUPLICATE'), importedByStaffId: call.session.staffId },
            this.clock.now(),
          );
        },
        { timeout: 30_000 },
      );
    } catch (e) {
      if (e instanceof Error && 'getStatus' in e) throw e;
      if (isStatementFingerprintViolation(e)) {
        const prev = await this.prisma.bankStatement.findFirst({ where: { fingerprint: { in: fps } }, select: { id: true } });
        throw adminError(HttpStatus.CONFLICT, A4A5_ERROR.STATEMENT_ALREADY_IMPORTED, 'This statement was already imported.', prev ? { statementId: prev.id } : undefined);
      }
      mapDirectWriteError(e, BLOCKERS.STATEMENT_CONTENT_MISMATCH);
    }
    if (already) throw adminError(HttpStatus.CONFLICT, A4A5_ERROR.STATEMENT_ALREADY_IMPORTED, 'This statement was already imported.', { statementId: already });
    return this.getStatement(target, {});
  }

  /**
   * Initial state of each line: DUPLICATE (a first line with the same fingerprint under any configured key exists, in
   * an earlier statement or earlier in this one) → EXCEPTION DUPLICATE_STATEMENT_LINE; exactly one POSTED transaction
   * with a SETTLED settlement of the same reference / amount / currency / direction (not yet matched) → CANDIDATE;
   * several → EXCEPTION RECONCILIATION_AMBIGUOUS; none, but evidence retained on a FAILED / ACCOUNT_NOT_TRANSACTABLE
   * settlement → EXCEPTION SETTLEMENT_NOT_POSTED (CC-15); otherwise UNMATCHED NO_CANDIDATE. A line is digested under the
   * key its match / duplicate uses (so it still reconciles across a key rotation, CC-17), else the current key.
   */
  private async classifyLines(tx: Tx, keyring: readonly ReferenceDigestKey[], currency: string, lines: ParsedLine[]) {
    const per = lines.map((l) => keyring.map((k) => ({ k, digest: referenceDigest(k, l.reference), fp: lineFingerprint(k, currency, l) })));
    const allFps = per.flatMap((x) => x.map((y) => y.fp));
    const firsts = await tx.bankStatementLine.findMany({ where: { lineFingerprint: { in: allFps }, duplicateOfLineId: null }, select: { id: true, lineFingerprint: true, referenceKeyId: true } });
    const pairs = per.flatMap((x) => x.map((y) => ({ referenceKeyId: y.k.keyId, referenceDigest: y.digest })));
    const settlements = pairs.length
      ? await tx.financialSettlement.findMany({
          where: { OR: pairs, currency },
          select: { transactionId: true, outcome: true, failureCode: true, referenceKeyId: true, referenceDigest: true, amountMinor: true },
        })
      : [];
    const txIds = [...new Set(settlements.map((s) => s.transactionId))];
    const txs = txIds.length ? await tx.financialTransaction.findMany({ where: { id: { in: txIds } }, select: { id: true, type: true, status: true, amountMinor: true, currency: true } }) : [];
    const matched = txIds.length ? await tx.reconciliationItem.findMany({ where: { matchedTransactionId: { in: txIds }, status: 'MATCHED' }, select: { matchedTransactionId: true } }) : [];
    const T = new Map(txs.map((t) => [t.id, t]));
    const M = new Set(matched.map((m) => m.matchedTransactionId));
    const seen = new Map<string, string>(); // fingerprint → first line id in THIS statement
    const out: Array<StoredLine & { candidate: string | null; reason: string | null }> = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const id = randomUUID();
      const opts = per[i];
      const base = { id, lineNo: l.lineNo, valueDate: l.valueDate, direction: l.direction, amount: l.amount, currency, referenceMasked: maskReference(l.reference) };
      const pick = (keyId: string) => opts.find((o) => o.k.keyId === keyId) ?? opts[0];
      // 1) duplicates
      const inStatement = opts.map((o) => ({ o, first: seen.get(o.fp) })).find((x) => x.first);
      const earlier = inStatement ? null : opts.map((o) => ({ o, first: firsts.find((f) => f.lineFingerprint === o.fp) })).find((x) => x.first);
      const dup = inStatement ? { o: inStatement.o, firstId: inStatement.first! } : earlier ? { o: earlier.o, firstId: earlier.first!.id } : null;
      if (dup) {
        out.push({ ...base, referenceDigest: dup.o.digest, referenceKeyId: dup.o.k.keyId, lineFingerprint: dup.o.fp, duplicateOfLineId: dup.firstId, initialMatchStatus: 'DUPLICATE', candidate: null, reason: 'DUPLICATE_STATEMENT_LINE' });
        continue;
      }
      // 2) exact candidates (per key)
      const fits = (s: (typeof settlements)[number], o: (typeof opts)[number]) => {
        const t = T.get(s.transactionId);
        return s.referenceKeyId === o.k.keyId && s.referenceDigest === o.digest && !!t && BigInt(t.amountMinor) === l.amount && t.currency === currency && lineDirectionOf(t.type) === l.direction;
      };
      let chosen = opts[0];
      let status = 'UNMATCHED';
      let candidate: string | null = null;
      let reason: string | null = 'NO_CANDIDATE';
      const posted = opts.flatMap((o) => settlements.filter((s) => s.outcome === 'SETTLED' && fits(s, o) && T.get(s.transactionId)!.status === 'POSTED' && !M.has(s.transactionId)).map((s) => ({ o, s })));
      if (posted.length === 1) {
        chosen = posted[0].o;
        status = 'CANDIDATE';
        candidate = posted[0].s.transactionId;
        reason = null;
      } else if (posted.length > 1) {
        chosen = posted[0].o;
        status = 'EXCEPTION';
        reason = 'RECONCILIATION_AMBIGUOUS';
      } else {
        const retained = opts.flatMap((o) => settlements.filter((s) => s.outcome === 'FAILED' && s.failureCode === SETTLEMENT_FAILURE_ACCOUNT_NOT_TRANSACTABLE && fits(s, o)).map((s) => ({ o, s })));
        if (retained.length) {
          chosen = retained[0].o;
          status = 'EXCEPTION';
          candidate = retained.length === 1 ? retained[0].s.transactionId : null;
          reason = 'SETTLEMENT_NOT_POSTED';
        }
      }
      const c = pick(chosen.k.keyId);
      seen.set(c.fp, id);
      out.push({ ...base, referenceDigest: c.digest, referenceKeyId: c.k.keyId, lineFingerprint: c.fp, duplicateOfLineId: null, initialMatchStatus: status, candidate, reason });
    }
    return out;
  }

  // ── Reconciliation ────────────────────────────────────────────────────────

  private reconWhere(q: Record<string, string | undefined>): Prisma.Sql {
    const status = optEnum(q.status, RECONCILIATION_STATUSES, 'status');
    const currency = optCurrency(q.currency);
    const statementId = optUuid(q.statementId, 'statementId');
    const dateFrom = optDate(q.dateFrom, 'dateFrom');
    const dateTo = optDate(q.dateTo, 'dateTo');
    const c: Prisma.Sql[] = [Prisma.sql`TRUE`];
    if (status) c.push(Prisma.sql`r."status" = ${status}`);
    if (currency) c.push(Prisma.sql`l."currency" = ${currency}`);
    if (statementId) c.push(Prisma.sql`l."statementId" = ${statementId}::uuid`);
    if (dateFrom) c.push(Prisma.sql`l."valueDate" >= ${isoDate(dateFrom)}::date`);
    if (dateTo) c.push(Prisma.sql`l."valueDate" <= ${isoDate(dateTo)}::date`);
    return Prisma.join(c, ' AND ');
  }

  async listReconciliation(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const where = this.reconWhere(q);
    const [cnt, ids] = await Promise.all([
      this.prisma.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM "reconciliation_items" r JOIN "bank_statement_lines" l ON l."id" = r."statementLineId" WHERE ${where}`,
      this.prisma.$queryRaw<Array<{ id: string }>>`SELECT r."id"::text AS id FROM "reconciliation_items" r JOIN "bank_statement_lines" l ON l."id" = r."statementLineId"
        WHERE ${where} ORDER BY r."createdAt" DESC, l."lineNo" ASC, r."id" ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    ]);
    return { items: await this.reconItems(ids.map((i) => i.id)), page, pageSize, total: Number(cnt[0]?.n ?? 0) };
  }

  private async reconItems(ids: string[]) {
    if (!ids.length) return [];
    const items = await this.prisma.reconciliationItem.findMany({ where: { id: { in: ids } } });
    const lines = await this.prisma.bankStatementLine.findMany({ where: { id: { in: items.map((r) => r.statementLineId) } } });
    const stmts = await this.prisma.bankStatement.findMany({ where: { id: { in: [...new Set(lines.map((l) => l.statementId))] } }, select: { id: true, statementReference: true } });
    const L = new Map(lines.map((l) => [l.id, l]));
    const S = new Map(stmts.map((s) => [s.id, s.statementReference]));
    const order = new Map(ids.map((x, i) => [x, i]));
    return items
      .sort((a, b) => order.get(a.id)! - order.get(b.id)!)
      .map((r) => {
        const l = L.get(r.statementLineId)!;
        return {
          itemId: r.id,
          status: r.status,
          statementId: l.statementId,
          statementReference: S.get(l.statementId) ?? '',
          statementLineId: l.id,
          lineDate: isoDate(l.valueDate)!,
          direction: l.direction,
          amountMinor: l.amountMinor.toString(),
          currency: l.currency,
          referenceMasked: l.referenceMasked,
          candidateTransactionId: r.candidateTransactionId,
          matchedTransactionId: r.matchedTransactionId,
          mismatchReasonCode: r.mismatchReasonCode,
          resolutionCode: r.resolutionCode,
          version: r.version,
          etag: etag(r.version),
          createdAt: isoTs(r.createdAt)!,
          resolvedAt: isoTs(r.resolvedAt),
        };
      });
  }

  async getReconciliationItem(viewerId: string, id: string) {
    const r = await this.prisma.reconciliationItem.findUnique({ where: { id } });
    if (!r) throw notFound('The reconciliation item');
    const line = await this.prisma.bankStatementLine.findUniqueOrThrow({ where: { id: r.statementLineId } });
    const [[item], perms, history, cands] = await Promise.all([
      this.reconItems([id]),
      this.resolver.resolve(viewerId),
      historyOf(this.prisma, 'reconciliation_item', id, RECON_HISTORY),
      this.prisma.$queryRaw<Array<{ id: string; ref: string; amount: bigint; currency: string; status: string }>>`
        SELECT t."id"::text AS id, t."transactionReference" AS ref, t."amountMinor" AS amount, t."currency", t."status"
          FROM "financial_settlements" s JOIN "financial_transactions" t ON t."id" = s."transactionId"
         WHERE s."outcome" = 'SETTLED' AND s."referenceKeyId" = ${line.referenceKeyId} AND s."referenceDigest" = ${line.referenceDigest}
           AND t."amountMinor" = ${line.amountMinor} AND t."currency" = ${line.currency}
           AND (CASE t."type" WHEN 'DEPOSIT' THEN 'CREDIT' ELSE 'DEBIT' END) = ${line.direction}
         ORDER BY t."createdAt" ASC, t."id" ASC LIMIT 10`,
    ]);
    const open = ['UNMATCHED', 'CANDIDATE', 'EXCEPTION'].includes(r.status);
    const acts = await actionsFor(this.handler, this.prisma, {
      actions: A4A5_ROUTE_ACTIONS.reconciliation,
      targetType: 'reconciliation_item',
      targetId: id,
      version: r.version,
      perms: perms.permissions,
      applicable: (a) => (a === 'RECONCILIATION_RESOLVE' ? open : ['UNMATCHED', 'CANDIDATE'].includes(r.status) || (r.status === 'EXCEPTION' && r.mismatchReasonCode === 'SETTLEMENT_NOT_POSTED')),
      now: this.clock.now(),
    });
    return {
      ...item,
      candidates: cands.map((c) => ({ transactionId: c.id, transactionReference: c.ref, amountMinor: BigInt(c.amount).toString(), currency: c.currency, status: c.status })),
      history,
      ...acts,
    };
  }

  async requestReconciliationChange(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const action = oneOf(b.action, A4A5_ROUTE_ACTIONS.reconciliation, 'action');
    const reason = requireReason(b.reason);
    const r = await this.prisma.reconciliationItem.findUnique({ where: { id } });
    if (!r) throw notFound('The reconciliation item');
    const line = await this.prisma.bankStatementLine.findUniqueOrThrow({ where: { id: r.statementLineId } });
    const st = await this.prisma.bankStatement.findUniqueOrThrow({ where: { id: line.statementId }, select: { statementReference: true } });
    const base = { statementReference: st.statementReference, lineNo: line.lineNo, statementLineId: line.id, amountMinor: line.amountMinor.toString(), currency: line.currency, fromStatus: r.status };
    let payload: Record<string, unknown>;
    if (action === 'RECONCILIATION_MATCH') {
      onlyKeys(b, ['action', 'reason', 'transactionId']);
      const transactionId = uuidOf(b.transactionId, 'transactionId');
      const t = await this.prisma.financialTransaction.findUnique({ where: { id: transactionId }, select: { transactionReference: true } });
      if (!t) throw notFound('The transaction');
      payload = { ...base, toStatus: 'MATCHED', transactionId, matchTransactionReference: t.transactionReference };
    } else {
      onlyKeys(b, ['action', 'reason', 'resolutionCode']);
      payload = { ...base, toStatus: 'RESOLVED', resolutionCode: oneOf(b.resolutionCode, RECONCILIATION_RESOLUTIONS, 'resolutionCode') };
    }
    return this.approvals.createTargeted(call, { action, targetId: id, payload, reason });
  }

  // ── Adjustments ───────────────────────────────────────────────────────────

  // ── 0.5.0 independent money-flow verification (DEC-2 #6 design direction, POL-27) ─────────────────────────────

  private verificationView(v: Prisma.MoneyFlowVerificationGetPayload<object>, req: { targetType: string; targetId: string }) {
    return {
      verificationId: v.id,
      approvalRequestId: v.approvalRequestId,
      action: v.action,
      targetType: req.targetType,
      targetId: req.targetId,
      targetVersion: v.requestVersion,
      requestPayloadHash: v.requestPayloadHash,
      outcome: 'VERIFIED',
      verifiedByStaffId: v.verifierStaffId,
      makerStaffId: v.makerStaffId,
      reason: v.reason,
      verifiedAt: isoTs(v.verifiedAt)!,
    };
  }

  /** Why `staffId` cannot record a verification of `req` now (empty = may verify, given the permission). */
  private verificationBlockers(
    req: { action: string; status: string; makerStaffId: string | null; targetStaffId: string | null; authorizationMode: string },
    existing: boolean,
    staffId: string,
    activeRoles: readonly string[],
  ): Blocker[] {
    if (!(A4A5_THREE_PERSON_ACTIONS as readonly string[]).includes(req.action)) return [BLOCKERS.VERIFICATION_NOT_APPLICABLE];
    const out: Blocker[] = [];
    if (existing) out.push(BLOCKERS.VERIFICATION_ALREADY_RECORDED);
    const singleActor = isSuperAdminSingleActorRequest(req, staffId, activeRoles, this.config.superAdminFullAuthorityEnabled);
    if (req.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && !singleActor) out.push(BLOCKERS.VERIFIER_NOT_INDEPENDENT);
    else if (!singleActor && (req.makerStaffId === staffId || req.targetStaffId === staffId)) out.push(BLOCKERS.VERIFIER_NOT_INDEPENDENT);
    return out;
  }

  /** GET /money-flow-verifications/{approvalRequestId}: whether a verification is required / recorded and whether the viewer may verify. */
  async getMoneyFlowVerification(viewerId: string, approvalRequestId: string) {
    this.handler.assertFeature('A5');
    const req = await this.prisma.adminApprovalRequest.findUnique({ where: { id: approvalRequestId } });
    if (!req || !this.handler.actionEnabled(req.action as never) || !(A4A5_ROUTE_ACTIONS_ALL as readonly string[]).includes(req.action)) throw notFound('The approval request');
    const [v, perms] = await Promise.all([this.prisma.moneyFlowVerification.findUnique({ where: { approvalRequestId } }), this.resolver.resolve(viewerId)]);
    const blockers = this.verificationBlockers(req, !!v, viewerId, perms.roles);
    const required = (A4A5_THREE_PERSON_ACTIONS as readonly string[]).includes(req.action);
    const canVerify = required && req.status === 'PENDING' && !blockers.length && perms.permissions.includes(MONEY_FLOW_VERIFY_PERMISSION);
    return {
      approvalRequestId: req.id,
      action: req.action,
      required,
      requestStatus: req.status,
      requestVersion: req.version,
      requestPayloadHash: req.payloadHash,
      verification: v ? this.verificationView(v, req) : null,
      canVerify,
      blockers,
      requiredPermission: MONEY_FLOW_VERIFY_PERMISSION,
      stepUp: required && req.status === 'PENDING' && !v ? { operation: MONEY_FLOW_VERIFY_STEP_UP.operation, targetType: MONEY_FLOW_VERIFY_STEP_UP.targetType, targetId: req.id, targetVersion: req.version } : null,
    };
  }

  /**
   * POST /money-flow-verifications: the second of three distinct people records that they independently checked a pending
   * three-person money-flow request (bound to its id, version and payload hash). Never moves money; insert-only; the
   * database refuses the later approval without it (and refuses an approver who is the verifier).
   */
  async verifyMoneyFlow(call: GovernanceCall, b: Record<string, unknown>) {
    this.handler.assertFeature('A5');
    const key = requireIdempotencyKey(call.idempotencyKey);
    onlyKeys(b, ['approvalRequestId', 'requestPayloadHash', 'reason']);
    const approvalRequestId = uuidOf(b.approvalRequestId, 'approvalRequestId');
    if (typeof b.requestPayloadHash !== 'string' || !/^[0-9a-f]{64}$/.test(b.requestPayloadHash)) throw validationFailed('requestPayloadHash must be a lowercase hex SHA-256.');
    const presentedHash = b.requestPayloadHash;
    const reason = requireReason(b.reason);
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, VERIFY_DIRECT, call.contentSha256);
    if (replay) return this.verificationById(replay);
    const id = randomUUID();
    let target: string = id;
    let denial: string | null = null;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        const again = await findDirectReplay(tx, call.session.staffId, key, VERIFY_DIRECT, call.contentSha256);
        if (again) {
          target = again;
          return;
        }
        const actorPermissions = await this.requireActor(tx, call.session.staffId, MONEY_FLOW_VERIFY_PERMISSION);
        // Same lock as an approval decision of this request: verification and decision serialise.
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "admin_approval_requests" WHERE "id" = ${approvalRequestId}::uuid FOR UPDATE`;
        if (!rows.length) throw notFound('The approval request');
        const req = await tx.adminApprovalRequest.findUniqueOrThrow({ where: { id: approvalRequestId } });
        if (!(A4A5_ROUTE_ACTIONS_ALL as readonly string[]).includes(req.action) || !this.handler.actionEnabled(req.action as never)) throw notFound('The approval request');
        if (!(A4A5_THREE_PERSON_ACTIONS as readonly string[]).includes(req.action)) throw blockedError([BLOCKERS.VERIFICATION_NOT_APPLICABLE], 'This request does not use a separate money-flow verification.');
        // Operational closeout: release activation is checked at verification too (pending, absent, stale or mismatched → blocked).
        const pb = policyBlockers(req.action as A4A5ApprovalAction, this.handler.synthetic, this.handler.synthetic ? EMPTY_RELEASE_STATE : await loadReleaseState(tx));
        if (pb.length) throw blockedError(pb, 'This request cannot be verified: its policies are not released.');
        if (req.status !== 'PENDING' || req.expiresAt <= this.clock.now()) {
          throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_NOT_PENDING, 'This request is no longer pending.', { status: req.status });
        }
        const existing = await tx.moneyFlowVerification.findUnique({ where: { approvalRequestId } });
        if (existing) throw adminError(HttpStatus.CONFLICT, 'VERIFICATION_ALREADY_RECORDED', 'This request has already been verified.', { verificationId: existing.id });
        const singleActor = isSuperAdminSingleActorRequest(req, call.session.staffId, actorPermissions.roles, this.config.superAdminFullAuthorityEnabled);
        if (req.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && !singleActor) {
          denial = 'SUPER_ADMIN_SINGLE_ACTOR_REQUIRED';
          throw forbidden('This verification is bound to its active Super Admin maker under the management-approved single-actor policy.');
        }
        if (!singleActor && (req.makerStaffId === call.session.staffId || req.targetStaffId === call.session.staffId)) {
          denial = 'VERIFIER_NOT_INDEPENDENT';
          throw adminError(HttpStatus.FORBIDDEN, 'VERIFIER_NOT_INDEPENDENT', 'The verifier must be a different person from the initiator and the approver.', { blockers: [BLOCKERS.VERIFIER_NOT_INDEPENDENT] });
        }
        if (presentedHash !== req.payloadHash) throw resourceVersionStale(req.version);
        await this.stepUp.consumeGrant(tx, call.session, call.stepUp, {
          operation: MONEY_FLOW_VERIFY_STEP_UP.operation,
          targetType: MONEY_FLOW_VERIFY_STEP_UP.targetType,
          targetId: req.id,
          targetVersion: req.version,
          payloadHash: call.contentSha256,
        });
        const now = this.clock.now();
        const v: VerificationValues = {
          approvalRequestId: req.id,
          action: req.action,
          requestVersion: req.version,
          requestPayloadHash: req.payloadHash,
          makerStaffId: req.makerStaffId!,
          verifierStaffId: call.session.staffId,
          verifierSessionId: call.session.sessionId,
          reason,
          verifiedAt: now,
        };
        await tx.moneyFlowVerification.create({ data: { id, ...v, authzEvidence: this.evidence.seal('money_flow_verifications', 'I', id, verificationClaims(v), { session: call.session.sessionId }) } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'MONEY_FLOW_VERIFIED',
          targetType: 'money_flow_verification',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { approvalRequestId: req.id, approvalAction: req.action, requestVersion: req.version, targetType: req.targetType, targetId: req.targetId, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      if (denial) {
        await this.audit.recordDenial({
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'MONEY_FLOW_VERIFICATION_DENIED',
          targetType: 'admin_approval_request',
          targetId: approvalRequestId,
          outcome: 'DENIED',
          reasonCode: denial,
          requestId: call.meta.requestId ?? null,
        });
      }
      if (e instanceof Error && 'getStatus' in e) throw e;
      // The database's verifier rules (insufficient_privilege, 42501) surface as the same independence refusal.
      const meta = e instanceof Prisma.PrismaClientKnownRequestError ? ((e.meta as { code?: string } | undefined)?.code ?? '') : '';
      if (meta === '42501' || (e instanceof Error && /\b42501\b|money-flow verification is recorded only/.test(e.message))) {
        throw adminError(HttpStatus.FORBIDDEN, 'VERIFIER_NOT_INDEPENDENT', 'The verifier must be a different person from the initiator and the approver.', { blockers: [BLOCKERS.VERIFIER_NOT_INDEPENDENT] });
      }
      mapDirectWriteError(e, BLOCKERS.INDEPENDENT_VERIFICATION_REQUIRED);
    }
    return this.verificationById(target);
  }

  private async verificationById(id: string) {
    const v = await this.prisma.moneyFlowVerification.findUniqueOrThrow({ where: { id } });
    const req = await this.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: v.approvalRequestId }, select: { targetType: true, targetId: true } });
    return this.verificationView(v, req);
  }

  async requestAdjustment(call: GovernanceCall, b: Record<string, unknown>) {
    onlyKeys(b, ['currency', 'reason', 'reasonCode', 'evidenceReference', 'lines']);
    if (typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency)) throw validationFailed('currency must be a 3-letter ISO code.');
    const currency = b.currency;
    const reason = requireReason(b.reason);
    const reasonCode = oneOf(b.reasonCode, ADJUSTMENT_REASONS, 'reasonCode');
    const evidenceReference = safeRef(b.evidenceReference, 'evidenceReference');
    if (!Array.isArray(b.lines) || b.lines.length < 2 || b.lines.length > 10) throw validationFailed('lines must hold 2–10 lines.');
    const journalLines = b.lines.map((raw, i) => {
      const l = objectOf(raw, `lines[${i}]`);
      onlyKeys(l, ['ledgerAccountCode', 'direction', 'amountMinor'], `lines[${i}]`);
      return {
        ledgerAccountCode: oneOf(l.ledgerAccountCode, ADJUSTMENT_ALLOWED_ACCOUNTS, `lines[${i}].ledgerAccountCode`),
        direction: oneOf(l.direction, ENTRY_DIRECTIONS, `lines[${i}].direction`),
        amountMinor: parseMinor(l.amountMinor, `lines[${i}].amountMinor`).toString(),
      };
    });
    return this.approvals.createTargeted(call, {
      action: 'LEDGER_ADJUSTMENT',
      targetId: currency,
      payload: { currency, reasonCode, evidenceReference, journalLines },
      reason,
    });
  }
}

/** Unique violation on the statement fingerprint (concurrent identical import). */
function isStatementFingerprintViolation(e: unknown): boolean {
  const s = e instanceof Error ? e.message : String(e);
  return /bank_statements_fingerprint_key|fingerprint/.test(s) && /Unique constraint|23505|unique/i.test(s);
}
