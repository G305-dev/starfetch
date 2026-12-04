import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../../infrastructure/database/prisma.service';
import { ADMIN_POLICY } from '../../admin.constants';
import { AdminAuditService } from '../../audit/admin-audit.service';
import { ADMIN_CLOCK, AdminClock, addSeconds, utc } from '../../core/admin-clock';
import { AdminCryptoService } from '../../core/admin-crypto.service';
import {
  ADMIN_ERROR,
  adminError,
  challengeExpired,
  challengeInvalid,
  challengeLocked,
  resourceVersionStale,
  stepUpInvalid,
  stepUpRequired,
  unauthenticated,
} from '../../core/admin-errors';
import { AdminSessionContext } from '../../core/admin-request';
import { asConflict, isRecoveryRestricted, LockedStaff, lockStaff } from '../../core/staff-locks';
import { sha256Hex } from '../../crypto/tokens';
import { AdminRateLimiter } from '../../rate-limit/admin-rate-limiter.service';
import { AuthzEvidenceService } from '../../authz/authz-evidence.service';
import { ts } from '../../authz/authz-evidence';
import { StaffChallengeService } from './staff-challenge.service';
import { StaffMfaService } from './staff-mfa.service';
import { RequestMeta } from './staff-auth.service';

type Tx = Prisma.TransactionClient;

export interface StepUpBinding {
  operation: string;
  targetType: string;
  targetId: string;
  targetVersion: number;
  payloadHash: string;
}

class CodeRejected extends Error {}

const STEP_UP_TOKEN_RE = /^[A-Za-z0-9_-]{40,100}$/;

/**
 * Step-up re-authentication (A1 item 12): bound to staff, session, operation,
 * resource (type + id), resource version and payload digest; 5-minute TTL;
 * single use, consumed in the SAME transaction as the protected action, so a
 * rolled-back action leaves the grant usable until expiry.
 *
 * Hardening (H-02): start and verify lock the staff row first and re-check the
 * account and session under the lock before creating a challenge or grant.
 */
@Injectable()
export class StaffStepUpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: AdminCryptoService,
    private readonly limiter: AdminRateLimiter,
    private readonly mfa: StaffMfaService,
    private readonly challenges: StaffChallengeService,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    private readonly evidence: AuthzEvidenceService,
  ) {}

  /**
   * A2 (A2-11): `resolveVersion` supplies the current version of a governance target (another staff member, a role,
   * an approval request). Without it the A1 own-target rules apply unchanged.
   */
  async start(ctx: AdminSessionContext, binding: StepUpBinding, meta: RequestMeta, resolveVersion?: (tx: Tx) => Promise<number | null>) {
    const p = ADMIN_POLICY.stepUpPerSession;
    await this.limiter.enforce('step-up-session', ctx.sessionId, p.limit, p.windowSeconds);
    const factor = await this.mfa.activeFactor(ctx.staffId);
    if (!factor) throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.MFA_NOT_ENROLLED, 'No authenticator is enrolled.');
    const now = this.clock.now();
    const challenge = await this.prisma.$transaction(async (tx) => {
      const staff = await this.lockLive(tx, ctx);
      // H-10: the target version is checked here, under the staff lock, so a
      // stale client learns it now (409 + currentVersion) instead of after a
      // TOTP code has been spent on a grant that could never be used.
      const currentVersion = resolveVersion
        ? await resolveVersion(tx)
        : binding.targetType === 'staff_account'
          ? staff.version
          : ((await tx.staffMfaFactor.findFirst({ where: { id: binding.targetId, staffAccountId: ctx.staffId }, select: { version: true } }))?.version ?? null);
      if (currentVersion === null) throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.VALIDATION_FAILED, 'Step-up target is not valid for this operation.');
      if (currentVersion !== binding.targetVersion) throw resourceVersionStale(currentVersion);
      const c = await tx.staffAuthChallenge.create({
        data: {
          staffAccountId: ctx.staffId,
          purpose: 'STEP_UP',
          tokenHash: null,
          sessionId: ctx.sessionId,
          ipClassHash: this.crypto.ipClass(meta.clientIp).hash,
          expiresAt: addSeconds(now, ADMIN_POLICY.challengeTtlSeconds),
          createdAt: now,
          ...binding,
        },
      });
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: ctx.staffId,
        sessionId: ctx.sessionId,
        action: 'STAFF_STEP_UP_STARTED',
        targetType: binding.targetType,
        targetId: binding.targetId,
        outcome: 'SUCCESS',
        requestId: meta.requestId,
        details: { operation: binding.operation, targetVersion: binding.targetVersion },
      });
      return c;
    }).catch(asConflict);
    return { challengeId: challenge.id, challengeExpiresAt: utc(challenge.expiresAt), methods: ['totp'] as const };
  }

  async verify(ctx: AdminSessionContext, challengeId: string, code: string, meta: RequestMeta) {
    const now = this.clock.now();
    const c = await this.prisma.staffAuthChallenge.findUnique({ where: { id: challengeId } });
    if (!c || c.purpose !== 'STEP_UP' || c.sessionId !== ctx.sessionId || c.staffAccountId !== ctx.staffId || c.consumedAt) {
      throw challengeInvalid();
    }
    if (c.lockedAt) throw challengeLocked();
    if (c.expiresAt <= now) throw challengeExpired();
    if (c.ipClassHash !== this.crypto.ipClass(meta.clientIp).hash) throw challengeInvalid();
    const factor = await this.mfa.activeFactor(ctx.staffId);
    if (!factor) throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.MFA_NOT_ENROLLED, 'No authenticator is enrolled.');
    const step = this.mfa.matchCode(factor, code, now.getTime());
    if (step === null) throw await this.challenges.recordFailure(c.id, ctx.staffId, meta.requestId);

    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockLive(tx, ctx);
        if (!(await this.challenges.consume(tx, c.id, now, 'STEP_UP_VERIFIED'))) throw challengeInvalid();
        if (!(await this.mfa.consumeStep(tx, factor.id, step, ['ACTIVE']))) throw new CodeRejected();
        const { token, hash } = this.crypto.newToken();
        const expiresAt = addSeconds(now, ADMIN_POLICY.stepUpGrantTtlSeconds);
        const grantId = randomUUID();
        // A2-FAS: evidence that the TOTP code above was verified for exactly this binding (see authz-evidence.ts).
        const authzEvidence = this.evidence.seal('staff_step_up_grants', 'I', grantId, {
          staffAccountId: ctx.staffId,
          sessionId: ctx.sessionId,
          challengeId: c.id,
          tokenHash: hash,
          operation: c.operation!,
          targetType: c.targetType!,
          targetId: c.targetId!,
          targetVersion: c.targetVersion!,
          payloadHash: c.payloadHash!,
          expiresAt: ts(expiresAt),
          createdAt: ts(now),
        });
        await tx.staffStepUpGrant.create({
          data: {
            id: grantId,
            authzEvidence,
            staffAccountId: ctx.staffId,
            sessionId: ctx.sessionId,
            challengeId: c.id,
            tokenHash: hash,
            operation: c.operation!,
            targetType: c.targetType!,
            targetId: c.targetId!,
            targetVersion: c.targetVersion!,
            payloadHash: c.payloadHash!,
            expiresAt,
            createdAt: now,
          },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: ctx.staffId,
          sessionId: ctx.sessionId,
          action: 'STAFF_STEP_UP_GRANTED',
          targetType: c.targetType,
          targetId: c.targetId,
          outcome: 'SUCCESS',
          requestId: meta.requestId,
          details: { operation: c.operation, targetVersion: c.targetVersion },
        });
        return { stepUpToken: token, expiresAt: utc(expiresAt) };
      });
    } catch (e) {
      if (e instanceof CodeRejected) throw await this.challenges.recordFailure(c.id, ctx.staffId, meta.requestId);
      asConflict(e);
    }
  }

  /** Staff row lock (H-02) + account/session liveness re-check under the lock. */
  private async lockLive(tx: Tx, ctx: AdminSessionContext): Promise<LockedStaff> {
    const staff = await lockStaff(tx, ctx.staffId);
    const session = await tx.staffSession.findUnique({ where: { id: ctx.sessionId }, select: { revokedAt: true } });
    if (!staff || staff.status !== 'ACTIVE' || isRecoveryRestricted(staff) || !session || session.revokedAt) throw unauthenticated();
    return staff;
  }

  /**
   * Consumes a grant inside the caller's transaction. Exact binding match is
   * required: staff, session, operation, target type/id, version and payload
   * digest. Missing header → STEP_UP_REQUIRED; anything else → STEP_UP_INVALID.
   */
  async consume(tx: Tx, ctx: AdminSessionContext, presented: string | undefined, binding: StepUpBinding): Promise<void> {
    if (presented === undefined || presented === '') throw stepUpRequired();
    if (!STEP_UP_TOKEN_RE.test(presented)) throw stepUpInvalid();
    const now = this.clock.now();
    const r = await tx.staffStepUpGrant.updateMany({
      where: {
        tokenHash: sha256Hex(presented),
        staffAccountId: ctx.staffId,
        sessionId: ctx.sessionId,
        operation: binding.operation,
        targetType: binding.targetType,
        targetId: binding.targetId,
        targetVersion: binding.targetVersion,
        payloadHash: binding.payloadHash,
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });
    if (r.count !== 1) throw stepUpInvalid();
  }

  /**
   * A2-IR: `consume` plus the id of the grant that was consumed, for operations whose database guard re-verifies the
   * grant (independent recovery authorization). Same exact-binding and single-use rules.
   */
  async consumeGrant(tx: Tx, ctx: AdminSessionContext, presented: string | undefined, binding: StepUpBinding): Promise<string> {
    await this.consume(tx, ctx, presented, binding);
    const g = await tx.staffStepUpGrant.findUnique({ where: { tokenHash: sha256Hex(presented!) }, select: { id: true } });
    if (!g) throw stepUpInvalid();
    return g.id;
  }
}
