import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { forbidden, notFound, validationFailed } from '../core/admin-errors';
import { lockStaffSet } from '../core/staff-locks';
import { ApprovalService, GovernanceCall, requireReason } from '../governance/approval.service';
import { PermissionResolver } from '../rbac/permission.resolver';
import { A6FinanceReadsService } from '../a6/a6-finance-reads.service';
import { maskReference, ReferenceDigestKey, referenceDigest } from './a4a5-config';
import {
  blockedError,
  etag,
  isoDate,
  isoTs,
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
  releasePolicyView,
} from './a4a5-common';
import { EMPTY_RELEASE_STATE, loadReleaseState, releaseBlocker, ReleaseState } from './a4a5-release-policy';
import { actionsFor, findDirectReplay, historyOf, keyDigest, lockIdempotencyKey, mapDirectWriteError, optCurrency, optEnum } from './a4a5-service-kit';
import {
  A4A5_POLICY_REGISTER,
  A4A5_ROUTE_ACTIONS,
  A4A5ApprovalAction,
  Blocker,
  BLOCKERS,
  SUPPORTED_CURRENCIES,
  WHT_BATCH_STATUSES,
  WHT_CANCEL_REASONS,
  WHT_CORRECTION_REASONS,
  WHT_FAILURE_CODES,
  WHT_PREPARE_PERMISSION,
} from './a4a5.constants';
import { A4A5Approvals } from './a4a5.handler';
import { eligibleAllocation, loadWhtCredits, whtBatchClaims, WhtBatchValues, whtLiability, whtReleaseValue, whtScheduleHash, WhtScheduleEntry } from './wht';

export const WHT_DIRECT = ['WHT_REMITTANCE_BATCH_PREPARED'] as const;
export const WHT_HISTORY = [...WHT_DIRECT, 'WHT_REMITTANCE_AUTHORIZED', 'WHT_REMITTANCE_POSTED', 'WHT_REMITTANCE_FAILED', 'WHT_REMITTANCE_CANCELLED', 'WHT_REMITTANCE_CORRECTED'];
const WHT_APPLIES: Record<string, readonly string[]> = {
  WHT_REMITTANCE_AUTHORIZE: ['DRAFT'],
  WHT_REMITTANCE_SETTLE: ['AUTHORIZED'],
  WHT_REMITTANCE_CANCEL: ['DRAFT', 'AUTHORIZED'],
  WHT_REMITTANCE_CORRECTION: ['POSTED'],
};
/** Minor-unit scale of every supported currency (kobo for NGN). */
export const MINOR_UNIT_SCALE: Readonly<Record<string, number>> = { NGN: 2, USD: 2, GBP: 2, EUR: 2 };
/** Opening-state readiness (POL-13), most restrictive first. */
export const OPENING_STATE_READINESS = ['NOT_RECORDED', 'RECORDED_INVALID', 'RECORDED_MISMATCH', 'RECORDED_NOT_RELEASED', 'READY'] as const;
/** Amount state in the balance contract: unknown is never shown as zero. */
export const BALANCE_AMOUNT_STATES = ['VERIFIED', 'VERIFIED_ZERO', 'LEDGER_ONLY', 'UNKNOWN'] as const;

const dateOnly = (v: unknown, field: string) => isoDate(parseDate(v, field))!;
const big = (v: string | bigint | number | null | undefined) => BigInt(v ?? 0);

/**
 * Operational closeout read and write surface (A5 flag; never on the read-only inspection allowlist):
 *   - release-policy activation status (read);
 *   - WHT liability schedule + roll-forward (read), remittance batches (prepare = direct DRAFT; every transition = a targeted
 *     approval request handled by A4A5Approvals);
 *   - POL-13 opening-state comparison and readiness (read-only; no seeding, no import);
 *   - account balance contract with completeness indicators and the funding reservation / release dependencies (read).
 */
@Injectable()
export class A4A5OperationalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalService,
    private readonly handler: A4A5Approvals,
    private readonly resolver: PermissionResolver,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    private readonly config: AdminConfigService,
    private readonly a6: A6FinanceReadsService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  private get keyring(): readonly ReferenceDigestKey[] {
    return this.config.a4a5.referenceKeyring;
  }

  private async release(db: Tx | PrismaService = this.prisma): Promise<ReleaseState> {
    return this.handler.synthetic ? EMPTY_RELEASE_STATE : loadReleaseState(db as unknown as Tx);
  }

  private async requireActor(tx: Tx, staffId: string, permission: string) {
    const [me] = await lockStaffSet(tx, [staffId]);
    if (!me || me.status !== 'ACTIVE' || me.recoveryReviewRequiredAt !== null) throw forbidden();
    const perms = await this.resolver.resolve(staffId, tx);
    if (!perms.permissions.includes(permission)) throw forbidden('You do not have permission for this action.', { requiredPermission: permission });
  }

  // ── Release policy ──────────────────────────────────────────────────────

  async releasePolicy() {
    this.handler.assertFeature('A5');
    const { mode, decisionRecord, entries, actions } = releasePolicyView(await this.release(), this.handler.synthetic);
    return { mode, asOf: isoTs(this.clock.now()), decisionRecord, entries, actions };
  }

  // ── WHT schedule + liability ────────────────────────────────────────────

  private period(q: Record<string, string | undefined>) {
    const currency = optCurrency(q.currency);
    if (!currency || !(SUPPORTED_CURRENCIES as readonly string[]).includes(currency)) throw validationFailed(`currency is required and must be one of ${SUPPORTED_CURRENCIES.join(', ')}.`);
    const periodStart = dateOnly(q.periodStart, 'periodStart');
    const periodEnd = dateOnly(q.periodEnd, 'periodEnd');
    if (periodStart > periodEnd) throw validationFailed('periodStart must be on or before periodEnd.');
    return { currency, periodStart, periodEnd };
  }

  private redactedLine(e: WhtScheduleEntry) {
    // No TIN, no bank details, no investor name: account / investment references only.
    return {
      sourceJournalId: e.sourceJournalId,
      sourceJournalReference: e.journalReference,
      sourceLineNo: e.sourceLineNo,
      sourceType: e.sourceType,
      sourceId: e.sourceId,
      classification: e.classification,
      investmentId: e.investmentId || null,
      investmentReference: e.investmentReference,
      accountId: e.investmentAccountId || null,
      accountReference: e.accountReference,
      currency: e.currency,
      amountMinor: e.amountMinor.toString(),
      sourceTaxMinor: e.sourceTaxMinor,
      taxableBaseMinor: e.state === 'UNCLASSIFIED' ? null : e.taxableBaseMinor.toString(),
      whtPolicyCode: e.whtPolicyCode || null,
      whtRateBps: e.state === 'UNCLASSIFIED' ? null : e.whtRateBps,
      creditPostedOn: e.creditPostedOn,
      state: e.state,
      batchId: e.batchId,
      batchReference: e.batchReference,
      batchStatus: e.batchStatus,
    };
  }

  async whtSchedule(q: Record<string, string | undefined>) {
    this.handler.assertFeature('A5');
    const { currency, periodStart, periodEnd } = this.period(q);
    const policy = q.whtPolicyCode;
    const db = this.prisma as unknown as Tx;
    const [entries, liability, release] = await Promise.all([loadWhtCredits(db, currency, periodStart, periodEnd), whtLiability(db, currency, periodStart, periodEnd), this.release()]);
    const sum = (s: string) => entries.filter((e) => e.state === s).reduce((a, e) => a + e.amountMinor, 0n).toString();
    const blockers = new Set<Blocker>(policyBlockers('WHT_REMITTANCE_AUTHORIZE', this.handler.synthetic, release));
    if (entries.some((e) => e.state === 'UNCLASSIFIED')) blockers.add(BLOCKERS.WHT_SOURCE_UNCLASSIFIED);
    if (entries.some((e) => e.state === 'SOURCE_MISMATCH')) blockers.add(BLOCKERS.WHT_SOURCE_MISMATCH);
    if (liability.negative) blockers.add(BLOCKERS.WHT_LIABILITY_NEGATIVE);
    if (!liability.identityHolds || big(liability.otherDebitsMinor) !== 0n || big(liability.otherCreditsMinor) !== 0n) blockers.add(BLOCKERS.WHT_SCHEDULE_MISMATCH);
    if (periodEnd >= isoDate(this.clock.now())!) blockers.add(BLOCKERS.WHT_PERIOD_NOT_CLOSED);
    const proposal = policy ? eligibleAllocation(entries, policy) : [];
    if (policy && proposal.length === 0) blockers.add(BLOCKERS.WHT_SCHEDULE_EMPTY);
    return {
      currency,
      periodStart,
      periodEnd,
      unit: 'MINOR',
      minorUnitScale: MINOR_UNIT_SCALE[currency] ?? null,
      liability,
      totals: {
        creditCount: entries.length,
        eligibleMinor: sum('ELIGIBLE'),
        allocatedMinor: sum('ALLOCATED'),
        remittedMinor: sum('REMITTED'),
        unclassifiedMinor: sum('UNCLASSIFIED'),
        sourceMismatchMinor: sum('SOURCE_MISMATCH'),
      },
      complete: !entries.some((e) => e.state === 'UNCLASSIFIED' || e.state === 'SOURCE_MISMATCH') && liability.identityHolds && !liability.negative,
      proposal: policy
        ? { whtPolicyCode: policy, allocationCount: proposal.length, amountMinor: proposal.reduce((a, l) => a + l.amountMinor, 0n).toString(), scheduleHash: proposal.length ? whtScheduleHash(proposal) : null }
        : null,
      blockers: [...blockers],
      lines: entries.map((e) => this.redactedLine(e)),
    };
  }

  // ── WHT batches ─────────────────────────────────────────────────────────

  async listWhtBatches(q: Record<string, string | undefined>) {
    this.handler.assertFeature('A5');
    const { page, pageSize } = pageOf(q);
    const status = optEnum(q.status, WHT_BATCH_STATUSES, 'status');
    const currency = optCurrency(q.currency);
    const where = { ...(status ? { status } : {}), ...(currency ? { currency } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.whtRemittanceBatch.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
      this.prisma.whtRemittanceBatch.count({ where }),
    ]);
    return { items: rows.map((b) => this.batchItem(b)), page, pageSize, total };
  }

  private batchItem(b: Awaited<ReturnType<PrismaService['whtRemittanceBatch']['findUniqueOrThrow']>>) {
    return {
      id: b.id,
      batchReference: b.batchReference,
      status: b.status,
      version: b.version,
      etag: etag(b.version),
      currency: b.currency,
      authorityCode: b.authorityCode,
      periodStart: isoDate(b.periodStart),
      periodEnd: isoDate(b.periodEnd),
      amountMinor: b.amountMinor.toString(),
      allocationCount: b.allocationCount,
      scheduleHash: b.scheduleHash,
      whtPolicyCode: b.whtPolicyCode,
      policyBasis: b.policyBasis,
      releaseDecisionId: b.releaseDecisionId,
      clearingAccountCode: b.clearingAccountCode,
      preparedByStaffId: b.preparedByStaffId,
      createdAt: isoTs(b.createdAt),
      authorizedAt: isoTs(b.authorizedAt),
      settledAt: isoTs(b.settledAt),
      failureCode: b.failureCode,
      referenceMasked: b.referenceMasked,
      valueDate: isoDate(b.valueDate),
      journalId: b.journalId,
      cancelReasonCode: b.cancelReasonCode,
      cancelledAt: isoTs(b.cancelledAt),
      correctionReasonCode: b.correctionReasonCode,
      correctionJournalId: b.correctionJournalId,
      correctedAt: isoTs(b.correctedAt),
    };
  }

  async getWhtBatch(viewerId: string, id: string) {
    this.handler.assertFeature('A5');
    const b = await this.prisma.whtRemittanceBatch.findUnique({ where: { id } });
    if (!b) throw notFound('The WHT remittance batch');
    const [allocations, perms, history, journals] = await Promise.all([
      this.prisma.whtRemittanceAllocation.findMany({ where: { batchId: id }, orderBy: { lineNo: 'asc' } }),
      this.resolver.resolve(viewerId),
      historyOf(this.prisma, 'wht_remittance_batch', id, WHT_HISTORY),
      this.prisma.ledgerJournal.findMany({ where: { id: { in: [b.journalId, b.correctionJournalId].filter((x): x is string => !!x) } }, select: { id: true, journalReference: true, postingTemplate: true, postedAt: true } }),
    ]);
    const acts = await actionsFor(this.handler, this.prisma, {
      actions: A4A5_ROUTE_ACTIONS.wht,
      targetType: 'wht_remittance_batch',
      targetId: id,
      version: b.version,
      perms: perms.permissions,
      applicable: (a) => (WHT_APPLIES[a] ?? []).includes(b.status),
      now: this.clock.now(),
    });
    return {
      ...this.batchItem(b),
      allocations: allocations.map((a) => ({
        lineNo: a.lineNo,
        sourceJournalId: a.sourceJournalId,
        sourceLineNo: a.sourceLineNo,
        sourceType: a.sourceType,
        classification: a.classification,
        investmentId: a.investmentId,
        accountId: a.investmentAccountId,
        currency: a.currency,
        amountMinor: a.amountMinor.toString(),
        whtPolicyCode: a.whtPolicyCode,
        whtRateBps: a.whtRateBps,
        taxableBaseMinor: a.taxableBaseMinor.toString(),
        creditPostedOn: isoDate(a.creditPostedOn),
        active: a.active,
        releasedAt: isoTs(a.releasedAt),
        releaseReason: a.releaseReason,
      })),
      journals: journals.map((j) => ({ id: j.id, journalReference: j.journalReference, postingTemplate: j.postingTemplate, postedAt: isoTs(j.postedAt) })),
      history,
      ...acts,
    };
  }

  /**
   * Direct write: a DRAFT batch pinning the ELIGIBLE credits of one WHT policy in a closed period. The maker states the amount
   * and schedule hash they reviewed (GET /finance/wht/schedule); a different current schedule is WHT_SCHEDULE_STALE. Policy
   * release is checked here as at every later step; in production (no release) preparation is refused.
   */
  async prepareWhtBatch(call: GovernanceCall, b: Record<string, unknown>) {
    this.handler.assertFeature('A5');
    const key = requireIdempotencyKey(call.idempotencyKey);
    onlyKeys(b, ['currency', 'periodStart', 'periodEnd', 'whtPolicyCode', 'authorityCode', 'clearingAccountCode', 'expectedAmountMinor', 'expectedScheduleHash']);
    const { currency, periodStart, periodEnd } = this.period({ currency: b.currency as string, periodStart: b.periodStart as string, periodEnd: b.periodEnd as string });
    const whtPolicyCode = safeRef(b.whtPolicyCode, 'whtPolicyCode', 40);
    if (typeof b.authorityCode !== 'string' || !/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(b.authorityCode)) throw validationFailed('authorityCode must be 2-40 characters A-Z, 0-9, _ or -.');
    const authorityCode = b.authorityCode;
    if (typeof b.clearingAccountCode !== 'string' || !/^[0-9]{4}$/.test(b.clearingAccountCode)) throw validationFailed('clearingAccountCode must be a 4-digit ledger account code.');
    const clearingAccountCode = b.clearingAccountCode;
    const expectedAmount = parseMinor(b.expectedAmountMinor, 'expectedAmountMinor');
    if (typeof b.expectedScheduleHash !== 'string' || !/^[0-9a-f]{64}$/.test(b.expectedScheduleHash)) throw validationFailed('expectedScheduleHash must be 64 lowercase hex characters.');
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, WHT_DIRECT, call.contentSha256);
    if (replay) return this.getWhtBatch(call.session.staffId, replay);
    const id = randomUUID();
    let target: string = id;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        const again = await findDirectReplay(tx, call.session.staffId, key, WHT_DIRECT, call.contentSha256);
        if (again) {
          target = again;
          return;
        }
        await this.requireActor(tx, call.session.staffId, WHT_PREPARE_PERMISSION);
        // One preparation per currency at a time: concurrent batches cannot claim the same credit (the partial unique index is the backstop).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`wht-prepare:${currency}`}, 0))`;
        const release = await this.release(tx);
        const blockers = new Set<Blocker>(policyBlockers('WHT_REMITTANCE_AUTHORIZE', this.handler.synthetic, release));
        let releaseDecisionId: string | null = null;
        if (!this.handler.synthetic) {
          const d = release.get('POL-26');
          const v = d ? whtReleaseValue(d.approvedValue) : null;
          if (!d || releaseBlocker('POL-26', release) !== null) blockers.add(BLOCKERS.RELEASE_POLICY_NOT_ACTIVE);
          else if (!v) blockers.add(BLOCKERS.RELEASE_POLICY_MISMATCH);
          else {
            releaseDecisionId = d.id;
            if (!v.authorityCodes.includes(authorityCode)) blockers.add(BLOCKERS.WHT_AUTHORITY_NOT_CONFIGURED);
            if (v.clearingAccountCode !== clearingAccountCode) blockers.add(BLOCKERS.WHT_CLEARING_ACCOUNT_NOT_APPROVED);
            if (!v.whtPolicyCodes.includes(whtPolicyCode)) blockers.add(BLOCKERS.WHT_SOURCE_UNCLASSIFIED);
          }
        }
        if (periodEnd >= isoDate(this.clock.now())!) blockers.add(BLOCKERS.WHT_PERIOD_NOT_CLOSED);
        const acct = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT ("class" = 'ASSET' AND NOT "perInvestmentAccount") AS ok FROM "ledger_accounts" WHERE "code" = ${clearingAccountCode}`;
        if (!acct[0]?.ok) blockers.add(BLOCKERS.WHT_CLEARING_ACCOUNT_NOT_APPROVED);
        const entries = await loadWhtCredits(tx, currency, periodStart, periodEnd);
        const ofPolicy = entries.filter((e) => e.whtPolicyCode === whtPolicyCode || e.state === 'UNCLASSIFIED');
        if (ofPolicy.some((e) => e.state === 'UNCLASSIFIED')) blockers.add(BLOCKERS.WHT_SOURCE_UNCLASSIFIED);
        if (ofPolicy.some((e) => e.state === 'SOURCE_MISMATCH')) blockers.add(BLOCKERS.WHT_SOURCE_MISMATCH);
        const liability = await whtLiability(tx, currency, periodStart, periodEnd);
        if (liability.negative) blockers.add(BLOCKERS.WHT_LIABILITY_NEGATIVE);
        const lines = eligibleAllocation(entries, whtPolicyCode);
        if (lines.length === 0) blockers.add(BLOCKERS.WHT_SCHEDULE_EMPTY);
        const amount = lines.reduce((a, l) => a + l.amountMinor, 0n);
        const hash = whtScheduleHash(lines);
        if (lines.length && (amount !== expectedAmount || hash !== b.expectedScheduleHash)) blockers.add(BLOCKERS.WHT_SCHEDULE_STALE);
        if (blockers.size) throw blockedError([...blockers], 'This WHT remittance batch cannot be prepared.');
        const v: WhtBatchValues = {
          batchReference: newReference('SFW'),
          currency,
          authorityCode,
          periodStart: new Date(`${periodStart}T00:00:00.000Z`),
          periodEnd: new Date(`${periodEnd}T00:00:00.000Z`),
          amountMinor: amount,
          allocationCount: lines.length,
          scheduleHash: hash,
          whtPolicyCode,
          policyBasis: this.handler.synthetic ? 'SYNTHETIC_TEST_ONLY' : 'RELEASE_DECISION',
          releaseDecisionId,
          clearingAccountCode,
          status: 'DRAFT',
          version: 1,
          preparedByStaffId: call.session.staffId,
          preparedSessionId: call.session.sessionId,
          authorizeApprovalId: null,
          settleApprovalId: null,
          failureCode: null,
          statementLineId: null,
          referenceKeyId: null,
          referenceDigest: null,
          valueDate: null,
          journalId: null,
          cancelApprovalId: null,
          cancelReasonCode: null,
          correctionApprovalId: null,
          correctionReasonCode: null,
          correctionJournalId: null,
        };
        await tx.whtRemittanceBatch.create({ data: { id, ...v, authzEvidence: this.evidence.seal('wht_remittance_batches', 'I', id, whtBatchClaims(v), { session: call.session.sessionId }) } });
        await tx.whtRemittanceAllocation.createMany({ data: lines.map((l) => ({ id: randomUUID(), batchId: id, ...l, creditPostedOn: new Date(`${l.creditPostedOn}T00:00:00.000Z`) })) });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'WHT_REMITTANCE_BATCH_PREPARED',
          targetType: 'wht_remittance_batch',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { batchReference: v.batchReference, currency, amountMinor: amount.toString(), allocationCount: lines.length, scheduleHash: hash, policyBasis: v.policyBasis, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapDirectWriteError(e, BLOCKERS.WHT_SCHEDULE_STALE);
    }
    return this.getWhtBatch(call.session.staffId, target);
  }

  /** Reference digests: the current key + every other configured key (CC-17), as for settlement evidence. */
  private digestsOf(reference: string, keyId: string) {
    const k = this.keyring.find((x) => x.keyId === keyId)!;
    return {
      referenceKeyId: k.keyId,
      referenceDigest: referenceDigest(k, reference),
      priorReferenceDigests: this.keyring.filter((x) => x.keyId !== keyId).map((x) => ({ keyId: x.keyId, digest: referenceDigest(x, reference) })),
    };
  }

  async requestWhtChange(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const action = oneOf(b.action, A4A5_ROUTE_ACTIONS.wht, 'action');
    const reason = requireReason(b.reason);
    const batch = await this.prisma.whtRemittanceBatch.findUnique({ where: { id } });
    if (!batch) throw notFound('The WHT remittance batch');
    const base: Record<string, unknown> = {
      batchReference: batch.batchReference,
      currency: batch.currency,
      amountMinor: batch.amountMinor.toString(),
      allocationCount: batch.allocationCount,
      scheduleHash: batch.scheduleHash,
      authorityCode: batch.authorityCode,
      periodStart: isoDate(batch.periodStart),
      periodEnd: isoDate(batch.periodEnd),
      whtPolicyCode: batch.whtPolicyCode,
      clearingAccountCode: batch.clearingAccountCode,
      fromStatus: batch.status,
    };
    let payload: Record<string, unknown>;
    if (action === 'WHT_REMITTANCE_AUTHORIZE') {
      onlyKeys(b, ['action', 'reason']);
      payload = { ...base, toStatus: 'AUTHORIZED' };
    } else if (action === 'WHT_REMITTANCE_CANCEL') {
      onlyKeys(b, ['action', 'reason', 'reasonCode']);
      payload = { ...base, toStatus: 'CANCELLED', reasonCode: oneOf(b.reasonCode, WHT_CANCEL_REASONS, 'reasonCode') };
    } else if (action === 'WHT_REMITTANCE_CORRECTION') {
      onlyKeys(b, ['action', 'reason', 'reasonCode']);
      payload = { ...base, toStatus: 'CORRECTED', reasonCode: oneOf(b.reasonCode, WHT_CORRECTION_REASONS, 'reasonCode'), journalId: batch.journalId };
    } else {
      const outcome = oneOf(b.outcome, ['POSTED', 'FAILED'] as const, 'outcome');
      if (outcome === 'FAILED') {
        onlyKeys(b, ['action', 'reason', 'outcome', 'failureCode', 'evidenceReference']);
        payload = { ...base, toStatus: 'FAILED', outcome, failureCode: oneOf(b.failureCode, WHT_FAILURE_CODES, 'failureCode'), evidenceReference: safeRef(b.evidenceReference, 'evidenceReference') };
      } else {
        onlyKeys(b, ['action', 'reason', 'outcome', 'evidence']);
        const ev = objectOf(b.evidence, 'evidence');
        onlyKeys(ev, ['statementLineId', 'bankReference', 'valueDate', 'evidenceReference'], 'evidence');
        const statementLineId = uuidOf(ev.statementLineId, 'evidence.statementLineId');
        const reference = safeRef(ev.bankReference, 'evidence.bankReference');
        const valueDate = dateOnly(ev.valueDate, 'evidence.valueDate');
        const evidenceReference = safeRef(ev.evidenceReference, 'evidence.evidenceReference', 200);
        if (this.keyring.length === 0) throw blockedError([BLOCKERS.REFERENCE_KEY_ROTATED], 'Remittance evidence cannot be recorded: no reference-digest key is configured.');
        // The debit must already be on an imported statement: digest the reference under that line's key when it is configured.
        let keyId = this.keyring[0].keyId;
        const line = await this.prisma.bankStatementLine.findUnique({ where: { id: statementLineId }, select: { referenceKeyId: true, referenceDigest: true } });
        const k = line ? this.keyring.find((x) => x.keyId === line.referenceKeyId) : undefined;
        if (line && k && referenceDigest(k, reference) === line.referenceDigest) keyId = k.keyId;
        payload = { ...base, toStatus: 'POSTED', outcome, statementLineId, ...this.digestsOf(reference, keyId), referenceMasked: maskReference(reference), valueDate, evidenceReference };
      }
    }
    return this.approvals.createTargeted(call, { action, targetId: id, payload, reason });
  }

  // ── POL-13 opening state (read-only) ────────────────────────────────────

  /**
   * Compares Finance's recorded opening position (the POL-13 release decision value: per currency and ledger account, the
   * reconciled balance at a cut-off date) with the ledger at that date. No decision = NOT_RECORDED and every figure is null
   * (unknown, never zero). Nothing is written: no seeding, no import, no journal.
   */
  async openingState(q: Record<string, string | undefined>) {
    this.handler.assertFeature('A5');
    const only = optCurrency(q.currency);
    if (only && !(SUPPORTED_CURRENCIES as readonly string[]).includes(only)) throw validationFailed(`currency must be one of ${SUPPORTED_CURRENCIES.join(', ')}.`);
    const release = await loadReleaseState(this.prisma as unknown as Tx); // read even in synthetic mode: this is a comparison, not a gate
    const d = release.get('POL-13') ?? null;
    const value = d ? openingValue(d.approvedValue) : null;
    const currencies = only ? [only] : [...SUPPORTED_CURRENCIES];
    const ledger = await this.prisma.$queryRaw<Array<{ currency: string; code: string; bal: string; first: Date | null }>>`
      SELECT e."currency"::text AS currency, e."ledgerAccountCode" AS code,
             sum(CASE e."direction" WHEN 'CREDIT' THEN e."amountMinor" ELSE -e."amountMinor" END)::text AS bal, min(j."postedAt") AS first
        FROM "ledger_entries" e JOIN "ledger_journals" j ON j."id" = e."journalId"
       WHERE e."currency" = ANY(${currencies}::text[])
         AND (${value?.cutoffDate ?? null}::date IS NULL OR (j."postedAt" AT TIME ZONE 'UTC')::date <= ${value?.cutoffDate ?? null}::date)
       GROUP BY 1, 2 ORDER BY 1, 2`;
    const recorded = value ? value.positions.filter((p) => currencies.includes(p.currency)) : [];
    const keys = new Set([...ledger.map((r) => `${r.currency}|${r.code}`), ...recorded.map((p) => `${p.currency}|${p.ledgerAccountCode}`)]);
    const rows = [...keys].sort().map((k) => {
      const [currency, code] = k.split('|');
      const l = ledger.find((r) => r.currency === currency && r.code === code);
      const r = recorded.find((p) => p.currency === currency && p.ledgerAccountCode === code);
      const ledgerMinor = l ? l.bal : d ? '0' : null;
      const recordedMinor = r ? r.balanceMinor : null;
      return {
        currency,
        ledgerAccountCode: code,
        recordedMinor,
        ledgerMinor,
        status: !d || !value ? 'NOT_RECORDED' : recordedMinor === null ? 'NOT_IN_RECORD' : ledgerMinor === recordedMinor ? 'MATCH' : 'MISMATCH',
      };
    });
    const released = !this.handler.synthetic && releaseBlocker('POL-13', release) === null;
    let readiness: (typeof OPENING_STATE_READINESS)[number];
    if (!d) readiness = 'NOT_RECORDED';
    else if (!value || !d.intact) readiness = 'RECORDED_INVALID';
    else if (rows.some((r) => r.status !== 'MATCH')) readiness = 'RECORDED_MISMATCH';
    else readiness = released ? 'READY' : 'RECORDED_NOT_RELEASED';
    const firstActivity = ledger.reduce<Date | null>((a, r) => (r.first && (!a || r.first < a) ? r.first : a), null);
    return {
      policyId: 'POL-13',
      registerStatus: A4A5_POLICY_REGISTER['POL-13'].status,
      scope: 'New business only. Balances that pre-date the ledger are never seeded or imported; Finance records a reconciled position and this read compares it.',
      readiness,
      blocker: readiness === 'READY' ? null : BLOCKERS.OPENING_STATE_NOT_RECORDED,
      decision: d ? { decisionId: d.id, effectiveVersion: d.effectiveVersion, approverName: d.approverName, approverRole: d.approverRole, decidedOn: d.decidedOn, evidenceReference: d.evidenceReference, intact: d.intact } : null,
      cutoffDate: value?.cutoffDate ?? null,
      firstLedgerActivityAt: isoTs(firstActivity),
      unit: 'MINOR',
      rows,
      checklist: OPENING_STATE_CHECKLIST.map((c) => ({ ...c, satisfied: c.id === 'OS-1' ? !!d : c.id === 'OS-2' ? !!value && !!d?.intact : c.id === 'OS-3' ? readiness === 'READY' || readiness === 'RECORDED_NOT_RELEASED' : c.id === 'OS-4' ? released : null })),
    };
  }

  // ── Account balance contract ────────────────────────────────────────────

  /**
   * The A6 projection (unchanged) plus the contract the screens rely on: unit / scale, completeness per currency, the state
   * of every amount (verified, verified zero, ledger-only while the opening state is not released, unknown when inconsistent)
   * and each active reservation with the action that consumes it and the action that releases it (with their blockers).
   */
  async balanceContract(viewerId: string, accountId: string, q: Record<string, string | undefined>) {
    this.handler.assertFeature('A5');
    const base = await this.a6.accountBalances(accountId, q);
    const [release, perms] = await Promise.all([this.release(), this.resolver.resolve(viewerId)]);
    const openingReleased = !this.handler.synthetic && releaseBlocker('POL-13', release) === null;
    const reservations = await this.prisma.$queryRaw<Array<{ id: string; sourceType: string; sourceId: string; currency: string; amountMinor: string; createdAt: Date; ref: string | null; st: string | null }>>`
      SELECT r."id"::text AS id, r."sourceType", r."sourceId"::text AS "sourceId", r."currency"::text AS currency, r."amountMinor"::text AS "amountMinor", r."createdAt",
             COALESCE(i."investmentReference", t."transactionReference") AS ref, COALESCE(i."status", t."status") AS st
        FROM "ledger_reservations" r
        LEFT JOIN "investments" i ON r."sourceType" = 'INVESTMENT' AND i."id" = r."sourceId"
        LEFT JOIN "financial_transactions" t ON r."sourceType" = 'WITHDRAWAL' AND t."id" = r."sourceId"
       WHERE r."investmentAccountId" = ${accountId}::uuid AND r."status" = 'ACTIVE' ORDER BY r."createdAt", r."id"`;
    const state = (v: string | null, status: string): (typeof BALANCE_AMOUNT_STATES)[number] => {
      if (v === null || status === 'INCONSISTENT') return 'UNKNOWN';
      if (!openingReleased) return 'LEDGER_ONLY';
      return v === '0' ? 'VERIFIED_ZERO' : 'VERIFIED';
    };
    return {
      accountId: base.accountId,
      accountReference: base.accountReference,
      accountStatus: base.accountStatus,
      asOf: base.asOf,
      contractVersion: 'balance-contract/1',
      unit: 'MINOR',
      openingState: openingReleased ? 'RELEASED' : 'NOT_RELEASED',
      balances: base.balances.map((x) => {
        const reasons: string[] = [];
        if (x.status === 'INCONSISTENT') reasons.push('PROJECTION_INCONSISTENT');
        if (!openingReleased) reasons.push('OPENING_STATE_NOT_RELEASED');
        const pending = x.excludedPending.depositsAwaitingPosting + x.excludedPending.withdrawalsAwaitingPosting + x.excludedPending.investmentsNotYetReserved;
        return {
          currency: x.currency,
          minorUnitScale: MINOR_UNIT_SCALE[x.currency] ?? null,
          projectionStatus: x.status,
          completeness: x.status === 'INCONSISTENT' ? 'UNKNOWN' : reasons.length ? 'INCOMPLETE' : 'COMPLETE',
          completenessReasons: reasons,
          pendingMovementsExcluded: pending,
          available: { minor: x.availableMinor, state: state(x.availableMinor, x.status) },
          posted: { minor: x.postedCashMinor, state: state(x.postedCashMinor, x.status) },
          reserved: { minor: x.reservedMinor, state: state(x.reservedMinor, x.status) },
          postedPrincipal: { minor: x.postedPrincipalMinor, state: state(x.postedPrincipalMinor, x.status) },
          identity: 'available + reserved = posted (cash, ledger account 2010); principal (2020) is disjoint',
          mismatches: x.mismatches,
        };
      }),
      reservations: reservations.map((r) => {
        const consume: A4A5ApprovalAction = r.sourceType === 'INVESTMENT' ? 'INVESTMENT_BOOK' : 'TRANSACTION_SETTLE';
        const releaseBy = r.sourceType === 'INVESTMENT' ? 'INVESTMENT_FUNDING_RELEASE' : 'TRANSACTION_SETTLE (outcome FAILED)';
        return {
          reservationId: r.id,
          sourceType: r.sourceType,
          sourceId: r.sourceId,
          sourceReference: r.ref,
          sourceStatus: r.st,
          currency: r.currency,
          amountMinor: r.amountMinor,
          reservedAt: isoTs(r.createdAt),
          consumedBy: consume,
          consumeBlockers: policyBlockers(consume, this.handler.synthetic, release),
          releasedBy: releaseBy,
          releaseBlockers: r.sourceType === 'INVESTMENT' ? policyBlockers('INVESTMENT_FUNDING_RELEASE', this.handler.synthetic, release) : policyBlockers('TRANSACTION_SETTLE', this.handler.synthetic, release),
          ledgerEffectOnRelease: r.sourceType === 'INVESTMENT' ? 'none (cash never left 2010; reservation RELEASED, available restored)' : 'none (no journal on a FAILED settlement; reservation RELEASED)',
        };
      }),
      viewerCanReadReservations: perms.permissions.includes('finance.read'),
    };
  }
}

/** POL-13 decision value: { cutoffDate: 'YYYY-MM-DD', positions: [{ currency, ledgerAccountCode, balanceMinor }] }. Anything else = invalid. */
export function openingValue(v: unknown): { cutoffDate: string; positions: Array<{ currency: string; ledgerAccountCode: string; balanceMinor: string }> } | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.cutoffDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.cutoffDate) || !Array.isArray(o.positions)) return null;
  const positions: Array<{ currency: string; ledgerAccountCode: string; balanceMinor: string }> = [];
  for (const p of o.positions) {
    if (!p || typeof p !== 'object') return null;
    const x = p as Record<string, unknown>;
    if (typeof x.currency !== 'string' || !/^[A-Z]{3}$/.test(x.currency) || typeof x.ledgerAccountCode !== 'string' || !/^[0-9]{4}$/.test(x.ledgerAccountCode)) return null;
    if (typeof x.balanceMinor !== 'string' || !/^-?[0-9]{1,18}$/.test(x.balanceMinor)) return null;
    positions.push({ currency: x.currency, ledgerAccountCode: x.ledgerAccountCode, balanceMinor: BigInt(x.balanceMinor).toString() });
  }
  return { cutoffDate: o.cutoffDate, positions };
}

/** The signed opening-state checklist (POL-13); each item names the evidence Finance must hold. */
export const OPENING_STATE_CHECKLIST = [
  { id: 'OS-1', item: 'Finance (named owner) recorded the reconciled opening position as a POL-13 release decision (owner script; insert-only).' },
  { id: 'OS-2', item: 'The decision value is well-formed (cut-off date; per currency and ledger account, signed minor-unit balances) and its hashes verify.' },
  { id: 'OS-3', item: 'Every recorded position equals the ledger at the cut-off date (no unexplained account, no difference).' },
  { id: 'OS-4', item: 'POL-13 is APPROVED in code and this release pins the recorded version and value hash (A4A5_RELEASE_PINS).' },
  { id: 'OS-5', item: 'Bank statements to the cut-off date are imported and reconciled; no open EXCEPTION items (manual sign-off).' },
  { id: 'OS-6', item: 'WHT payable (2310) roll-forward to the cut-off date reconciles with no UNCLASSIFIED or SOURCE_MISMATCH credits (manual sign-off).' },
] as const;
