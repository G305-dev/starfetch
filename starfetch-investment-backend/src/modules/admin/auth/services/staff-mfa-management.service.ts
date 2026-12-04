import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../infrastructure/database/prisma.service';
import { ADMIN_POLICY } from '../../admin.constants';
import { AdminAuditService } from '../../audit/admin-audit.service';
import { ADMIN_CLOCK, AdminClock, utc } from '../../core/admin-clock';
import { ADMIN_ERROR, adminError, challengeInvalid, invalidCode, unauthenticated } from '../../core/admin-errors';
import { AdminSessionContext } from '../../core/admin-request';
import { asConflict, isRecoveryRestricted, LockedStaff, lockStaff } from '../../core/staff-locks';
import { AdminRateLimiter } from '../../rate-limit/admin-rate-limiter.service';
import { RequestMeta } from './staff-auth.service';
import { ProvisioningPayload, StaffMfaService } from './staff-mfa.service';
import { StaffSessionService } from './staff-session.service';
import { StaffStepUpService } from './staff-step-up.service';
import { AuthzEvidenceService } from '../../authz/authz-evidence.service';

type Tx = Prisma.TransactionClient;

class CodeRejected extends Error {}

export const STEP_UP_OPERATIONS = {
  regenerateRecoveryCodes: 'POST /auth/mfa/recovery-codes/regenerate',
  rotateTotp: 'POST /auth/mfa/totp/rotate',
  revokeFactor: 'POST /auth/mfa/factors/{factorId}/revoke',
} as const;

export interface StaffFactorView {
  id: string;
  type: 'totp';
  status: 'ACTIVE' | 'PENDING';
  version: number;
  createdAt: string;
  confirmedAt: string | null;
  isCurrent: boolean;
}

/**
 * Own-account MFA management (A1 item 11). Session-only; recovery
 * authorizations can never reach these routes (they are not sessions).
 * Rotation keeps the old factor ACTIVE until the new one is confirmed.
 *
 * Hardening (H-02): every operation locks the staff row first and re-checks,
 * under the lock, that the account is ACTIVE and unrestricted and that the
 * calling session is still live (a concurrent suspension, recovery
 * restriction or password reset may have committed while it waited). The
 * step-up binding uses the version read under that lock: the account version
 * for account operations, the factor version for factor operations (H-10).
 */
@Injectable()
export class StaffMfaManagementService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mfa: StaffMfaService,
    private readonly stepUp: StaffStepUpService,
    private readonly sessions: StaffSessionService,
    private readonly limiter: AdminRateLimiter,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    private readonly evidence: AuthzEvidenceService,
  ) {}

  remaining(ctx: AdminSessionContext): Promise<number> {
    return this.mfa.remainingRecoveryCodes(ctx.staffId);
  }

  /**
   * H-10 step-up target discovery: the caller's own non-revoked factors with
   * the `version` a factor step-up must bind to. Explicit field list — no
   * secret material, key version or replay state ever leaves the service.
   */
  async listFactors(ctx: AdminSessionContext): Promise<StaffFactorView[]> {
    const rows = await this.prisma.staffMfaFactor.findMany({
      where: { staffAccountId: ctx.staffId, status: { in: ['ACTIVE', 'PENDING'] } },
      select: { id: true, type: true, status: true, version: true, createdAt: true, confirmedAt: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((f) => ({
      id: f.id,
      type: 'totp' as const,
      status: f.status as 'ACTIVE' | 'PENDING',
      version: f.version,
      createdAt: utc(f.createdAt),
      confirmedAt: f.confirmedAt ? utc(f.confirmedAt) : null,
      isCurrent: f.id === ctx.factorId,
    }));
  }

  /** Step 1 of the lock order plus the in-transaction liveness re-check. */
  private async lockLive(tx: Tx, ctx: AdminSessionContext): Promise<LockedStaff> {
    const staff = await lockStaff(tx, ctx.staffId);
    const session = await tx.staffSession.findUnique({ where: { id: ctx.sessionId }, select: { revokedAt: true } });
    if (!staff || staff.status !== 'ACTIVE' || isRecoveryRestricted(staff) || !session || session.revokedAt) throw unauthenticated();
    return staff;
  }

  async regenerate(ctx: AdminSessionContext, stepUpToken: string | undefined, payloadHash: string, meta: RequestMeta): Promise<string[]> {
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const staff = await this.lockLive(tx, ctx);
      await this.stepUp.consume(tx, ctx, stepUpToken, {
        operation: STEP_UP_OPERATIONS.regenerateRecoveryCodes,
        targetType: 'staff_account',
        targetId: ctx.staffId,
        targetVersion: staff.version,
        payloadHash,
      });
      const codes = await this.mfa.issueRecoveryCodes(tx, ctx.staffId, now);
      await tx.staffAccount.update({ where: { id: ctx.staffId }, data: { version: { increment: 1 } } });
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: ctx.staffId,
        sessionId: ctx.sessionId,
        action: 'STAFF_RECOVERY_CODES_REGENERATED',
        targetType: 'staff_account',
        targetId: ctx.staffId,
        outcome: 'SUCCESS',
        requestId: meta.requestId,
        details: { issued: codes.length },
      });
      return codes;
    }).catch(asConflict);
  }

  async rotate(ctx: AdminSessionContext, stepUpToken: string | undefined, payloadHash: string, meta: RequestMeta): Promise<ProvisioningPayload> {
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const staff = await this.lockLive(tx, ctx);
      await this.stepUp.consume(tx, ctx, stepUpToken, {
        operation: STEP_UP_OPERATIONS.rotateTotp,
        targetType: 'staff_account',
        targetId: ctx.staffId,
        targetVersion: staff.version,
        payloadHash,
      });
      const payload = await this.mfa.createPendingFactor(tx, ctx.staffId, staff.email, now);
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: ctx.staffId,
        sessionId: ctx.sessionId,
        action: 'STAFF_TOTP_ROTATION_STARTED',
        targetType: 'staff_mfa_factor',
        targetId: payload.enrolmentId,
        outcome: 'SUCCESS',
        requestId: meta.requestId,
      });
      return payload;
    }).catch(asConflict);
  }

  async rotateConfirm(ctx: AdminSessionContext, enrolmentId: string, code: string, meta: RequestMeta): Promise<void> {
    // Pending-factor guesses share the step-up budget (10 / session / hour).
    const p = ADMIN_POLICY.stepUpPerSession;
    await this.limiter.enforce('step-up-session', ctx.sessionId, p.limit, p.windowSeconds);
    const pending = await this.prisma.staffMfaFactor.findUnique({ where: { id: enrolmentId } });
    if (!pending || pending.staffAccountId !== ctx.staffId || pending.status !== 'PENDING') throw challengeInvalid();
    const now = this.clock.now();
    const step = this.mfa.matchCode(pending, code, now.getTime());
    if (step === null) throw invalidCode(0);
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.lockLive(tx, ctx);
        if (!(await this.mfa.consumeStep(tx, pending.id, step, ['PENDING']))) throw new CodeRejected();
        const old = await tx.staffMfaFactor.findMany({ where: { staffAccountId: ctx.staffId, status: 'ACTIVE' }, select: { id: true } });
        await tx.staffMfaFactor.updateMany({
          where: { staffAccountId: ctx.staffId, status: 'ACTIVE' },
          data: { status: 'REVOKED', revokedAt: now, version: { increment: 1 } },
        });
        // A2-FAS: the new authenticator's code was verified above (inside a step-up-guarded session) → evidence.
        await tx.staffMfaFactor.update({
          where: { id: pending.id },
          data: {
            status: 'ACTIVE',
            confirmedAt: now,
            version: { increment: 1 },
            authzEvidence: this.evidence.seal('staff_mfa_factors', 'U', pending.id, { staffAccountId: ctx.staffId, status: 'ACTIVE' }),
          },
        });
        // The rotating session continues on the new factor; any other session is revoked.
        await tx.staffSession.update({ where: { id: ctx.sessionId }, data: { factorId: pending.id } });
        await this.sessions.revokeAllForStaff(tx, ctx.staffId, 'FACTOR_CHANGED', now, ctx.sessionId);
        await tx.staffAccount.update({ where: { id: ctx.staffId }, data: { version: { increment: 1 } } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: ctx.staffId,
          sessionId: ctx.sessionId,
          action: 'STAFF_TOTP_ROTATED',
          targetType: 'staff_mfa_factor',
          targetId: pending.id,
          outcome: 'SUCCESS',
          requestId: meta.requestId,
          details: { revokedFactors: old.map((o) => o.id) },
        });
      });
    } catch (e) {
      if (e instanceof CodeRejected) throw invalidCode(0);
      asConflict(e);
    }
  }

  async revokeFactor(
    ctx: AdminSessionContext,
    factorId: string,
    stepUpToken: string | undefined,
    payloadHash: string,
    meta: RequestMeta,
  ): Promise<void> {
    const now = this.clock.now();
    await this.prisma.$transaction(async (tx) => {
      await this.lockLive(tx, ctx);
      // H-10: a factor grant binds the FACTOR's version (read under the staff
      // lock, which serialises every factor change), so it goes stale as soon
      // as that factor changes. A foreign id can never match a grant.
      const factor = await tx.staffMfaFactor.findUnique({ where: { id: factorId } });
      const own = factor !== null && factor.staffAccountId === ctx.staffId;
      await this.stepUp.consume(tx, ctx, stepUpToken, {
        operation: STEP_UP_OPERATIONS.revokeFactor,
        targetType: 'staff_mfa_factor',
        targetId: factorId,
        targetVersion: own ? factor.version : 0,
        payloadHash,
      });
      if (!factor || !own || factor.status === 'REVOKED') {
        throw adminError(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Factor not found.');
      }
      if (factor.status === 'ACTIVE') {
        const active = await tx.staffMfaFactor.count({ where: { staffAccountId: ctx.staffId, status: 'ACTIVE' } });
        // MFA is mandatory: the last active factor can never be removed. The
        // thrown error rolls back the step-up consumption.
        if (active <= 1) throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.LAST_FACTOR, 'The last authenticator cannot be removed.');
      }
      await tx.staffMfaFactor.update({ where: { id: factorId }, data: { status: 'REVOKED', revokedAt: now, version: { increment: 1 } } });
      await tx.staffAccount.update({ where: { id: ctx.staffId }, data: { version: { increment: 1 } } });
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: ctx.staffId,
        sessionId: ctx.sessionId,
        action: 'STAFF_MFA_FACTOR_REVOKED',
        targetType: 'staff_mfa_factor',
        targetId: factorId,
        outcome: 'SUCCESS',
        requestId: meta.requestId,
      });
    }).catch(asConflict);
  }
}
