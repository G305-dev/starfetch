import { HttpStatus, Injectable, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { AdminAuditService } from '../audit/admin-audit.service';
import { ts } from '../authz/authz-evidence';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { governanceUnavailable } from '../core/admin-errors';
import { ApprovalService, ApprovalTargetHandler } from '../governance/approval.service';
import { PreconditionFailed } from '../governance/governance-executor';
import {
  AccountFacts,
  accountBlockers,
  bankChangeBlockers,
  deactivationBlockers,
  investorVersion,
  loadAccountFacts,
  loadInvestorFacts,
  ownerHasOpenQuarantine,
  ownerIsValid,
  OwnerRef,
} from './account-rules';
import {
  A3_APPROVAL_ACTION_NAMES,
  A3_APPROVAL_ACTIONS,
  A3_ERROR,
  A3ApprovalAction,
  BACKFILL_LOCK_KEY,
  Blocker,
  BLOCKERS,
  BANK_VERIFY_STEP_UP,
  isA3Action,
} from './investor-accounts.constants';

type Tx = Prisma.TransactionClient;
type RequestRow = Prisma.AdminApprovalRequestGetPayload<object>;
type Actor = { staffId: string; sessionId: string; requestId?: string };

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** SF{I|J|C}-XXXXXXXXXX (Crockford base32, 50 random bits). Matches the DB CHECK. */
/** Links a portfolio to an account, writing only "investmentAccountId" + "authzEvidence" (both column-granted). */
export async function linkPortfolio(tx: Tx, portfolioId: string, accountId: string, evidence: string): Promise<void> {
  const n = await tx.$executeRaw`
    UPDATE "portfolios" SET "investmentAccountId" = ${accountId}::uuid, "authzEvidence" = ${evidence}
     WHERE "id" = ${portfolioId}::uuid AND "investmentAccountId" IS NULL`;
  if (n !== 1) throw new Error(`portfolio ${portfolioId} was linked concurrently`);
}

export function newAccountReference(kind: 'INDIVIDUAL' | 'JOINT' | 'CORPORATE'): string {
  const b = randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i += 1) s += CROCKFORD[b[i] & 31];
  return `SF${kind[0]}-${s}`;
}

export function blocked(blockers: Blocker[], message = 'This action is blocked.'): PreconditionFailed {
  return new PreconditionFailed(A3_ERROR.ACCOUNT_ACTION_BLOCKED, HttpStatus.UNPROCESSABLE_ENTITY, message, { blockers }, blockers[0]);
}

/** The full evidence claim set of an investment account write (every lifecycle column, exactly as stored). */
export function accountClaims(a: AccountFacts['account']): Record<string, string | number | null> {
  return {
    status: a.status,
    version: a.version,
    displayName: a.displayName,
    kycClearedAt: ts(a.kycClearedAt),
    activatedAt: ts(a.activatedAt),
    activationApprovalId: a.activationApprovalId,
    suspendedAt: ts(a.suspendedAt),
    suspensionApprovalId: a.suspensionApprovalId,
    closedAt: ts(a.closedAt),
    closureApprovalId: a.closureApprovalId,
    lastChangeApprovalId: a.lastChangeApprovalId,
  };
}

/**
 * Phase A3 approval target handler: investor deactivation, investment-account lifecycle, bank-details change and
 * quarantine resolution. Plugged into the A2 ApprovalService (same table, Approval Center, step-up, idempotency,
 * If-Match, maker-checker, audit). Every effect is written with verifier evidence bound to the APPROVED request; the
 * custody guards (ADMIN_A3_AUTHZ_GUARDS.sql) verify it, the integrity triggers re-check transitions and activation
 * prerequisites for every role.
 */
@Injectable()
export class InvestorAccountApprovals implements ApprovalTargetHandler, OnModuleInit {
  readonly actions = A3_APPROVAL_ACTION_NAMES;
  readonly auditActions = [
    'INVESTOR_DEACTIVATED',
    'INVESTMENT_ACCOUNT_ACTIVATED',
    'INVESTMENT_ACCOUNT_SUSPENDED',
    'INVESTMENT_ACCOUNT_CLOSED',
    'INVESTMENT_ACCOUNT_AMENDED',
    'BANK_DETAILS_RECORDED',
    'ACCOUNT_QUARANTINE_RESOLVED',
  ] as const;

  enabled(): boolean {
    return this.config.governanceEnabled && this.config.investorAccountsEnabled;
  }

  constructor(
    private readonly approvals: ApprovalService,
    private readonly config: AdminConfigService,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
  ) {}

  onModuleInit(): void {
    this.approvals.registerTargetHandler(this);
    this.approvals.registerStepUpOperation(BANK_VERIFY_STEP_UP.operation, {
      permission: 'bank-details.verify',
      targetType: BANK_VERIFY_STEP_UP.targetType,
      assertEnabled: () => this.assertEnabled(),
      version: async (tx, id) => (await tx.bankAccountRecord.findUnique({ where: { id }, select: { version: true } }))?.version ?? null,
    });
  }

  assertEnabled(): void {
    if (!this.config.governanceEnabled || !this.config.investorAccountsEnabled) throw governanceUnavailable('INVESTOR_ACCOUNTS');
  }

  spec(action: string) {
    if (!isA3Action(action)) throw new Error(`Not an A3 action: ${action}`);
    return A3_APPROVAL_ACTIONS[action];
  }

  label(req: RequestRow): string | null {
    const p = (req.payload ?? {}) as Record<string, unknown>;
    if (typeof p.accountReference === 'string') return p.accountReference;
    if (typeof p.investorLabel === 'string') return p.investorLabel;
    if (typeof p.subjectLabel === 'string') return p.subjectLabel;
    return null;
  }

  // ── Locking / versions ──────────────────────────────────────────────────

  async lock(tx: Tx, action: string, targetId: string): Promise<number | null> {
    if (!/^[0-9a-f-]{36}$/i.test(targetId)) return null;
    const type = this.spec(action).targetType;
    if (type === 'investor_user') {
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "users" WHERE "id" = ${targetId}::uuid AND "role" = 'INVESTOR' FOR UPDATE`;
      if (rows.length === 0) return null;
      const d = await tx.investorDeactivation.findUnique({ where: { userId: targetId }, select: { id: true } });
      return investorVersion({ deactivated: !!d });
    }
    if (type === 'investment_account') {
      const rows = await tx.$queryRaw<Array<{ version: number }>>`SELECT "version" FROM "investment_accounts" WHERE "id" = ${targetId}::uuid FOR UPDATE`;
      return rows[0]?.version ?? null;
    }
    const rows = await tx.$queryRaw<Array<{ version: number }>>`SELECT "version" FROM "investment_account_quarantine" WHERE "id" = ${targetId}::uuid FOR UPDATE`;
    return rows[0]?.version ?? null;
  }

  // ── Preconditions ───────────────────────────────────────────────────────

  async precheck(tx: Tx, action: string, targetId: string, payload: Record<string, unknown>): Promise<void> {
    const a = action as A3ApprovalAction;
    if (a === 'INVESTOR_DEACTIVATE') {
      const f = await loadInvestorFacts(tx, targetId);
      const b = f ? deactivationBlockers(f) : [BLOCKERS.NOT_AN_INVESTOR];
      if (b.length) throw blocked(b, 'This investor cannot be deactivated now.');
      return;
    }
    if (a === 'ACCOUNT_QUARANTINE_RESOLVE') {
      const b = await this.quarantineBlockers(tx, targetId, payload);
      if (b.length) throw blocked(b, 'This quarantine record cannot be resolved this way.');
      return;
    }
    // The account row is already locked FOR UPDATE by lock(); the owner's bank source rows are locked FOR SHARE so
    // the source identity checked here is the one in force when this transaction commits.
    const f = await loadAccountFacts(tx, targetId, { lockSource: true });
    if (!f) throw blocked([BLOCKERS.OWNERSHIP_INVALID]);
    const b = accountBlockers(a, f, payload);
    if (a === 'BANK_DETAILS_CHANGE' && b.length === 0) b.push(...bankChangeBlockers(f, payload));
    if (b.length) throw blocked(b);
  }

  async quarantineBlockers(tx: Tx, id: string, payload: Record<string, unknown>): Promise<Blocker[]> {
    const q = await tx.investmentAccountQuarantine.findUnique({ where: { id } });
    if (!q || q.status !== 'OPEN') return [BLOCKERS.QUARANTINE_NOT_OPEN];
    const resolution = payload.resolution;
    if (resolution === 'NO_ACCOUNT') return [];
    if (resolution === 'LINK_EXISTING_ACCOUNT') {
      if (q.subjectKind !== 'PORTFOLIO' || !q.portfolioId || typeof payload.accountId !== 'string') return [BLOCKERS.QUARANTINE_TARGET_INVALID];
      const p = await tx.portfolio.findUnique({ where: { id: q.portfolioId }, select: { userId: true, jointAccountId: true, investmentAccountId: true } });
      if (!p) return [BLOCKERS.QUARANTINE_TARGET_INVALID];
      if (p.investmentAccountId) return [BLOCKERS.PORTFOLIO_ALREADY_LINKED];
      const acct = await tx.investmentAccount.findUnique({ where: { id: payload.accountId }, select: { id: true, status: true, ownerKind: true, ownerUserId: true, ownerJointAccountId: true, ownerCorporateAccountId: true } });
      if (!acct) return [BLOCKERS.QUARANTINE_TARGET_INVALID];
      if (acct.status === 'CLOSED') return [BLOCKERS.ACCOUNT_CLOSED];
      if ((await tx.portfolio.count({ where: { investmentAccountId: acct.id } })) > 0) return [BLOCKERS.ACCOUNT_ALREADY_HAS_PORTFOLIO];
      const matches =
        (acct.ownerKind === 'INDIVIDUAL' && p.userId !== null && p.userId === acct.ownerUserId) ||
        (acct.ownerKind === 'JOINT' && p.jointAccountId !== null && p.jointAccountId === acct.ownerJointAccountId) ||
        (acct.ownerKind === 'CORPORATE' &&
          p.userId !== null &&
          (await tx.onboardingApplication.count({ where: { kind: 'CORPORATE', ownerCorporateAccountId: acct.ownerCorporateAccountId, initiatingUserId: p.userId } })) > 0);
      return matches ? [] : [BLOCKERS.QUARANTINE_TARGET_INVALID];
    }
    if (resolution === 'CREATE_ACCOUNT') {
      // Serialized with backfill/reconciliation runs (same transaction-scoped advisory lock, taken before the
      // "owner has no account yet" check): a run and this account creation never race.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${BACKFILL_LOCK_KEY}))`;
      const owner = quarantineOwner(q);
      if (!owner) return [BLOCKERS.QUARANTINE_TARGET_INVALID];
      if (!(await ownerIsValid(tx, owner))) return [BLOCKERS.QUARANTINE_TARGET_INVALID];
      const existing = await tx.investmentAccount.count({
        where: owner.kind === 'INDIVIDUAL' ? { ownerUserId: owner.userId } : owner.kind === 'JOINT' ? { ownerJointAccountId: owner.jointAccountId } : { ownerCorporateAccountId: owner.corporateAccountId },
      });
      return existing > 0 ? [BLOCKERS.OWNER_ALREADY_HAS_ACCOUNT] : [];
    }
    return [BLOCKERS.QUARANTINE_TARGET_INVALID];
  }


  // ── Effects ─────────────────────────────────────────────────────────────

  async execute(tx: Tx, req: RequestRow, actor: Actor, now: Date): Promise<Record<string, unknown>> {
    const payload = (req.payload ?? {}) as Record<string, unknown>;
    switch (req.action as A3ApprovalAction) {
      case 'INVESTOR_DEACTIVATE':
        return this.deactivate(tx, req, payload, actor, now);
      case 'ACCOUNT_ACTIVATE':
      case 'ACCOUNT_SUSPEND':
      case 'ACCOUNT_CLOSE':
      case 'ACCOUNT_AMEND':
        return this.lifecycle(tx, req, payload, actor, now);
      case 'BANK_DETAILS_CHANGE':
        return this.recordBankDetails(tx, req, payload, actor, now);
      case 'ACCOUNT_QUARANTINE_RESOLVE':
        return this.resolveQuarantine(tx, req, payload, actor, now);
      default:
        throw new Error(`Unhandled A3 action ${req.action}`);
    }
  }

  private async deactivate(tx: Tx, req: RequestRow, payload: Record<string, unknown>, actor: Actor, now: Date) {
    const userId = req.targetId;
    const reasonCode = String(payload.reasonCode);
    // Every investor session and refresh credential ends now (login, refresh and the access guard refuse the marker).
    const sessions = await tx.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now, revokeReason: 'INVESTOR_DEACTIVATED' } });
    await tx.refreshToken.updateMany({ where: { session: { userId }, revokedAt: null }, data: { revokedAt: now } });
    const id = randomUUID();
    await tx.investorDeactivation.create({
      data: {
        id,
        userId,
        approvalId: req.id,
        reasonCode,
        deactivatedAt: now,
        sessionsRevoked: sessions.count,
        authzEvidence: this.evidence.seal('investor_deactivations', 'I', id, { userId, approvalId: req.id, reasonCode, deactivatedAt: ts(now) }, { approval: req.id }),
      },
    });
    await this.audit.record(tx, {
      actorKind: 'STAFF',
      actorStaffId: actor.staffId,
      sessionId: actor.sessionId,
      action: 'INVESTOR_DEACTIVATED',
      targetType: 'investor_user',
      targetId: userId,
      outcome: 'SUCCESS',
      reasonCode,
      requestId: actor.requestId ?? null,
      details: { approvalRequestId: req.id, sessionsRevoked: sessions.count },
    });
    return { deactivated: true, sessionsRevoked: sessions.count, deactivatedAt: now.toISOString() };
  }

  private async lifecycle(tx: Tx, req: RequestRow, payload: Record<string, unknown>, actor: Actor, now: Date) {
    const f = await loadAccountFacts(tx, req.targetId);
    if (!f) throw new Error('investment account vanished under lock');
    const before = f.account;
    const next = { ...before, version: before.version + 1 };
    let auditAction: string;
    switch (req.action as A3ApprovalAction) {
      case 'ACCOUNT_ACTIVATE':
        Object.assign(next, { status: 'ACTIVE', kycClearedAt: now, activatedAt: now, activationApprovalId: req.id });
        auditAction = 'INVESTMENT_ACCOUNT_ACTIVATED';
        break;
      case 'ACCOUNT_SUSPEND':
        Object.assign(next, { status: 'SUSPENDED', suspendedAt: now, suspensionApprovalId: req.id });
        auditAction = 'INVESTMENT_ACCOUNT_SUSPENDED';
        break;
      case 'ACCOUNT_CLOSE':
        Object.assign(next, { status: 'CLOSED', closedAt: now, closureApprovalId: req.id });
        auditAction = 'INVESTMENT_ACCOUNT_CLOSED';
        break;
      default:
        Object.assign(next, { displayName: (payload.displayName as string | null) ?? null, lastChangeApprovalId: req.id });
        auditAction = 'INVESTMENT_ACCOUNT_AMENDED';
    }
    await tx.investmentAccount.update({
      where: { id: before.id },
      data: {
        status: next.status,
        version: next.version,
        displayName: next.displayName,
        kycClearedAt: next.kycClearedAt,
        activatedAt: next.activatedAt,
        activationApprovalId: next.activationApprovalId,
        suspendedAt: next.suspendedAt,
        suspensionApprovalId: next.suspensionApprovalId,
        closedAt: next.closedAt,
        closureApprovalId: next.closureApprovalId,
        lastChangeApprovalId: next.lastChangeApprovalId,
        authzEvidence: this.evidence.seal('investment_accounts', 'U', before.id, accountClaims(next), { approval: req.id }),
      },
    });
    await this.audit.record(tx, {
      actorKind: 'STAFF',
      actorStaffId: actor.staffId,
      sessionId: actor.sessionId,
      action: auditAction,
      targetType: 'investment_account',
      targetId: before.id,
      outcome: 'SUCCESS',
      reasonCode: typeof payload.reasonCode === 'string' ? payload.reasonCode : null,
      requestId: actor.requestId ?? null,
      details: { approvalRequestId: req.id, previousStatus: before.status, newStatus: next.status, version: next.version },
    });
    return { accountId: before.id, accountReference: before.accountReference, previousStatus: before.status, status: next.status, version: next.version };
  }

  private async recordBankDetails(tx: Tx, req: RequestRow, payload: Record<string, unknown>, actor: Actor, now: Date) {
    const accountId = req.targetId;
    const current = await tx.bankAccountRecord.findFirst({ where: { investmentAccountId: accountId, status: { in: ['PENDING_VERIFICATION', 'VERIFIED'] } } });
    if (current) {
      const v = current.version + 1;
      await tx.bankAccountRecord.update({
        where: { id: current.id },
        data: {
          status: 'SUPERSEDED',
          version: v,
          supersededAt: now,
          supersededByApprovalId: req.id,
          authzEvidence: this.evidence.seal(
            'bank_account_records',
            'U',
            current.id,
            {
              status: 'SUPERSEDED',
              version: v,
              verifiedAt: ts(current.verifiedAt),
              verifiedByStaffId: current.verifiedByStaffId,
              verificationMethod: current.verificationMethod,
              verificationReference: current.verificationReference,
              verificationNote: current.verificationNote,
              supersededAt: ts(now),
              supersededByApprovalId: req.id,
            },
            { approval: req.id },
          ),
        },
      });
    }
    const id = randomUUID();
    const row = {
      investmentAccountId: accountId,
      source: String(payload.source),
      sourceRecordId: String(payload.sourceRecordId),
      sourceVersion: Number(payload.sourceVersion),
      bankName: String(payload.bankName),
      accountNumberLast4: String(payload.last4),
      status: 'PENDING_VERIFICATION',
      changeApprovalId: req.id,
    };
    await tx.bankAccountRecord.create({
      data: { id, ...row, authzEvidence: this.evidence.seal('bank_account_records', 'I', id, row, { approval: req.id }) },
    });
    await this.audit.record(tx, {
      actorKind: 'STAFF',
      actorStaffId: actor.staffId,
      sessionId: actor.sessionId,
      action: 'BANK_DETAILS_RECORDED',
      targetType: 'investment_account',
      targetId: accountId,
      outcome: 'SUCCESS',
      requestId: actor.requestId ?? null,
      details: { approvalRequestId: req.id, bankRecord: id, superseded: current?.id ?? null, status: 'PENDING_VERIFICATION' },
    });
    return { bankDetailsId: id, status: 'PENDING_VERIFICATION', supersededBankDetailsId: current?.id ?? null };
  }

  private async resolveQuarantine(tx: Tx, req: RequestRow, payload: Record<string, unknown>, actor: Actor, now: Date) {
    const q = await tx.investmentAccountQuarantine.findUniqueOrThrow({ where: { id: req.targetId } });
    let resolution: 'LINKED_EXISTING' | 'CREATED_ACCOUNT' | 'NO_ACCOUNT' = 'NO_ACCOUNT';
    let resolvedAccountId: string | null = null;
    let accountReference: string | null = null;
    if (payload.resolution === 'LINK_EXISTING_ACCOUNT') {
      resolvedAccountId = String(payload.accountId);
      // Only the two column-granted columns (a Prisma update would also write "updatedAt", which the runtime role
      // may not update — acceptance correction finding: this path failed under the restricted runtime credential).
      await linkPortfolio(tx, q.portfolioId!, resolvedAccountId, this.evidence.seal('portfolios', 'U', q.portfolioId!, { investmentAccountId: resolvedAccountId }, { approval: req.id, quarantine: q.id }));
      resolution = 'LINKED_EXISTING';
      accountReference = (await tx.investmentAccount.findUnique({ where: { id: resolvedAccountId }, select: { accountReference: true } }))?.accountReference ?? null;
    } else if (payload.resolution === 'CREATE_ACCOUNT') {
      const owner = quarantineOwner(q)!;
      resolvedAccountId = randomUUID();
      accountReference = newAccountReference(owner.kind);
      const claims = {
        accountReference,
        ownerKind: owner.kind,
        ownerUserId: owner.kind === 'INDIVIDUAL' ? owner.userId : null,
        ownerJointAccountId: owner.kind === 'JOINT' ? owner.jointAccountId : null,
        ownerCorporateAccountId: owner.kind === 'CORPORATE' ? owner.corporateAccountId : null,
        status: 'PENDING_ACTIVATION',
        origin: 'QUARANTINE_RESOLUTION',
        backfillRunId: null,
        creationApprovalId: req.id,
        version: 1,
      };
      await tx.investmentAccount.create({
        data: { id: resolvedAccountId, ...claims, authzEvidence: this.evidence.seal('investment_accounts', 'I', resolvedAccountId, claims, { approval: req.id, quarantine: q.id }) },
      });
      resolution = 'CREATED_ACCOUNT';
    }
    const v = q.version + 1;
    await tx.investmentAccountQuarantine.update({
      where: { id: q.id },
      data: {
        status: 'RESOLVED',
        resolution,
        resolvedAccountId,
        resolutionApprovalId: req.id,
        resolvedAt: now,
        version: v,
        authzEvidence: this.evidence.seal(
          'investment_account_quarantine',
          'U',
          q.id,
          { status: 'RESOLVED', resolution, resolvedAccountId, resolutionApprovalId: req.id, resolvedAt: ts(now), version: v },
          { approval: req.id },
        ),
      },
    });
    await this.audit.record(tx, {
      actorKind: 'STAFF',
      actorStaffId: actor.staffId,
      sessionId: actor.sessionId,
      action: 'ACCOUNT_QUARANTINE_RESOLVED',
      targetType: 'account_quarantine',
      targetId: q.id,
      outcome: 'SUCCESS',
      requestId: actor.requestId ?? null,
      details: { approvalRequestId: req.id, completion: resolution, status: 'RESOLVED' },
    });
    return { quarantineId: q.id, resolution, accountId: resolvedAccountId, accountReference };
  }

  /** Whether any owner of an account has an OPEN quarantine record (exposed for reads). */
  openQuarantine(tx: Tx, owner: OwnerRef): Promise<boolean> {
    return ownerHasOpenQuarantine(tx, owner);
  }
}

export function quarantineOwner(q: { subjectKind: string; subjectUserId: string | null; subjectJointAccountId: string | null; subjectCorporateAccountId: string | null }): OwnerRef | null {
  if (q.subjectKind === 'USER' && q.subjectUserId) return { kind: 'INDIVIDUAL', userId: q.subjectUserId, jointAccountId: null, corporateAccountId: null };
  if (q.subjectKind === 'JOINT_ACCOUNT' && q.subjectJointAccountId) return { kind: 'JOINT', userId: null, jointAccountId: q.subjectJointAccountId, corporateAccountId: null };
  if (q.subjectKind === 'CORPORATE_ACCOUNT' && q.subjectCorporateAccountId) return { kind: 'CORPORATE', userId: null, jointAccountId: null, corporateAccountId: q.subjectCorporateAccountId };
  return null;
}
