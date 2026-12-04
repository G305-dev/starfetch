import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { StaffAuthChallenge } from '@prisma/client';
import { PrismaService } from '../../../../infrastructure/database/prisma.service';
import { PasswordService } from '../../../auth/services/password.service';
import { ADMIN_POLICY } from '../../admin.constants';
import { AdminAuditService } from '../../audit/admin-audit.service';
import { ADMIN_CLOCK, AdminClock } from '../../core/admin-clock';
import { AdminCryptoService } from '../../core/admin-crypto.service';
import {
  ADMIN_ERROR,
  adminError,
  challengeInvalid,
  invalidCredentials,
  recoveryReviewRequired,
} from '../../core/admin-errors';
import { AdminSessionContext } from '../../core/admin-request';
import { ADMIN_ADVISORY_LOCKS, advisoryXactLock, asConflict, isRecoveryRestricted, lockStaff } from '../../core/staff-locks';
import { constantTimeEqual } from '../../crypto/tokens';
import { AdminRateLimiter } from '../../rate-limit/admin-rate-limiter.service';
import { AuthzEvidenceService } from '../../authz/authz-evidence.service';
import { ChallengeView, StaffChallengeService } from './staff-challenge.service';
import { ProvisioningPayload, StaffMfaService } from './staff-mfa.service';
import { StaffSessionPayload, StaffSessionService } from './staff-session.service';

export function normalizeStaffEmail(email: string): string {
  // D-18: trim + lower-case only. No provider-specific dot or plus folding.
  return email.trim().toLowerCase();
}

/** Thrown inside a transaction to roll it back and convert into a counted failure. */
class CodeRejected extends Error {}

export interface RequestMeta {
  clientIp: string;
  requestId?: string;
}

/**
 * Staff login, MFA challenge, enrolment and session issuance (A1 items 6–8, 10).
 *
 * Invariants:
 * - A correct password NEVER yields a session (only a challenge cookie).
 * - A password-only attempt never revokes or supersedes a session (D-07b).
 * - Enrolment confirmation never yields a session.
 * - A recovery-code login never yields a session (D-20): it yields only a
 *   durable restricted recovery authorization and a mandatory security review.
 * - Hardening H-07: the same transaction restricts the ACCOUNT and revokes every
 *   session, step-up grant, challenge and password reset. A restricted account
 *   cannot sign in again in A1 (correct password → 403, wrong password → the
 *   generic 401), and the restriction cannot be cleared (DB trigger).
 */
@Injectable()
export class StaffAuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly crypto: AdminCryptoService,
    private readonly limiter: AdminRateLimiter,
    private readonly challenges: StaffChallengeService,
    private readonly mfa: StaffMfaService,
    private readonly sessions: StaffSessionService,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    private readonly evidence: AuthzEvidenceService,
  ) {}

  // ── POST /auth/login ─────────────────────────────────────────────────────
  async login(email: string, password: string, meta: RequestMeta): Promise<{ view: ChallengeView; token: string; csrfToken: string }> {
    const normalized = normalizeStaffEmail(email);
    await this.limiter.enforce('login-ip', meta.clientIp, ADMIN_POLICY.loginPerIp.limit, ADMIN_POLICY.loginPerIp.windowSeconds);
    await this.limiter.enforce('login-email', normalized, ADMIN_POLICY.loginPerEmail.limit, ADMIN_POLICY.loginPerEmail.windowSeconds);

    const staff = await this.prisma.staffAccount.findUnique({ where: { normalizedEmail: normalized } });
    // Exactly one Argon2id verification on every path (dummy hash when the
    // account or its password does not exist): no timing or response oracle.
    const passwordOk = await this.passwords.verifyOrEqualize(staff?.passwordHash ?? undefined, password);
    const now = this.clock.now();
    const eligible =
      !!staff &&
      passwordOk &&
      (staff.status === 'ACTIVE' || staff.status === 'PENDING_MFA') &&
      !(staff.lockedUntil && staff.lockedUntil > now);
    const factor = eligible && staff!.status === 'ACTIVE' ? await this.mfa.activeFactor(staff!.id) : null;
    if (!eligible || (staff!.status === 'ACTIVE' && !factor)) {
      await this.audit.recordDenial({
        actorKind: 'STAFF',
        actorStaffId: staff?.id ?? null,
        action: 'STAFF_LOGIN_FAILED',
        outcome: 'DENIED',
        reasonCode: 'INVALID_CREDENTIALS',
        requestId: meta.requestId,
      });
      throw invalidCredentials();
    }
    // H-07: only revealed after a correct password (a wrong one is the generic 401 above).
    // A2-05: once the recovery has been independently approved, the person (who has meanwhile set a NEW password
    // through the recovery invitation, hence PENDING_MFA) may open an ENROLMENT challenge — never a LOGIN one.
    const reenrolment = isRecoveryRestricted(staff!) && staff!.status === 'PENDING_MFA' && (await this.recoveryApproved(staff!.recoveryReviewAuthorizationId));
    if (isRecoveryRestricted(staff!) && !reenrolment) {
      await this.audit.recordDenial({
        actorKind: 'STAFF',
        actorStaffId: staff!.id,
        action: 'STAFF_LOGIN_FAILED',
        targetType: 'staff_recovery_authorization',
        targetId: staff!.recoveryReviewAuthorizationId,
        outcome: 'DENIED',
        reasonCode: 'RECOVERY_REVIEW_PENDING',
        requestId: meta.requestId,
      });
      throw recoveryReviewRequired({});
    }

    const purpose = staff!.status === 'PENDING_MFA' ? 'ENROLMENT' : 'LOGIN';
    const opened = await this.prisma.$transaction(async (tx) => {
      const o = await this.challenges.open(tx, { staffId: staff!.id, purpose, clientIp: meta.clientIp, now });
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: staff!.id,
        action: 'STAFF_LOGIN_PASSWORD_VERIFIED',
        targetType: 'staff_auth_challenge',
        targetId: o.challenge.id,
        outcome: 'SUCCESS',
        reasonCode: purpose === 'ENROLMENT' ? 'MFA_ENROLMENT_REQUIRED' : 'MFA_REQUIRED',
        requestId: meta.requestId,
        ipClassHash: o.challenge.ipClassHash,
      });
      return o;
    });
    return {
      view: this.challenges.view(opened.challenge),
      token: opened.token,
      csrfToken: this.crypto.issueCsrf('challenge', opened.challenge.id),
    };
  }

  /** A2-05: the account's recovery record has been approved and awaits re-enrolment. */
  private async recoveryApproved(authorizationId: string | null): Promise<boolean> {
    if (!authorizationId) return false;
    const a = await this.prisma.staffRecoveryAuthorization.findUnique({ where: { id: authorizationId }, select: { status: true } });
    return a?.status === 'RECOVERY_APPROVED_REENROLMENT_PENDING';
  }

  // ── GET /auth/mfa/status ─────────────────────────────────────────────────
  async status(token: string | undefined, meta: RequestMeta): Promise<ChallengeView> {
    const c = await this.challenges.loadPending(token, meta.clientIp, ['LOGIN', 'ENROLMENT']);
    return this.challenges.view(c);
  }

  // ── POST /auth/mfa/challenge ─────────────────────────────────────────────
  async reissue(token: string | undefined, meta: RequestMeta): Promise<{ view: ChallengeView; token: string; csrfToken: string }> {
    const current = await this.challenges.loadPending(token, meta.clientIp, ['LOGIN', 'ENROLMENT']);
    const now = this.clock.now();
    const next = await this.prisma.$transaction(async (tx) => {
      const n = await this.challenges.reissue(tx, current, now);
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: current.staffAccountId,
        action: 'STAFF_MFA_CHALLENGE_REISSUED',
        targetType: 'staff_auth_challenge',
        targetId: n.challenge.id,
        outcome: 'SUCCESS',
        requestId: meta.requestId,
        details: { replacedChallengeId: current.id, attemptsCarried: n.challenge.attempts }, // committed value (H-02)
      });
      return n;
    });
    return {
      view: this.challenges.view(next.challenge),
      token: next.token,
      csrfToken: this.crypto.issueCsrf('challenge', next.challenge.id),
    };
  }

  // ── POST /auth/mfa/verify ────────────────────────────────────────────────
  async verify(
    token: string | undefined,
    method: string,
    code: string,
    meta: RequestMeta,
  ): Promise<{ session: StaffSessionPayload; sessionToken: string; csrfToken: string }> {
    if (method !== 'totp') throw this.methodUnsupported();
    const c = await this.loadLoginChallenge(token, meta);
    const factor = await this.mfa.activeFactor(c.staffAccountId);
    if (!factor) throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.MFA_NOT_ENROLLED, 'No authenticator is enrolled.');
    const now = this.clock.now();
    const step = this.mfa.matchCode(factor, code, now.getTime());
    if (step === null) throw await this.challenges.recordFailure(c.id, c.staffAccountId, meta.requestId);

    let issued: { sessionId: string; token: string; supersededIds: string[] };
    try {
      issued = await this.prisma.$transaction(async (tx) => {
        // H-02: staff row first; every state check repeated under the lock.
        const staff = await lockStaff(tx, c.staffAccountId);
        if (!staff || staff.status !== 'ACTIVE' || (staff.lockedUntil && staff.lockedUntil > now) || isRecoveryRestricted(staff)) {
          throw challengeInvalid();
        }
        if (!(await this.challenges.consume(tx, c.id, now, 'MFA_VERIFIED'))) throw challengeInvalid();
        // Same step can never be used twice (login, step-up, enrolment).
        if (!(await this.mfa.consumeStep(tx, factor.id, step, ['ACTIVE']))) throw new CodeRejected();
        const s = await this.sessions.issue(tx, {
          staffId: staff.id,
          factorId: factor.id,
          amr: ['pwd', 'otp', 'mfa'],
          clientIp: meta.clientIp,
          now,
        });
        await tx.staffAccount.update({ where: { id: staff.id }, data: { lastLoginAt: now } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: staff.id,
          sessionId: s.sessionId,
          action: 'STAFF_SESSION_ISSUED',
          targetType: 'staff_session',
          targetId: s.sessionId,
          outcome: 'SUCCESS',
          requestId: meta.requestId,
          details: { amr: ['pwd', 'otp', 'mfa'], supersededSessions: s.supersededIds },
        });
        return s;
      });
    } catch (e) {
      if (e instanceof CodeRejected) throw await this.challenges.recordFailure(c.id, c.staffAccountId, meta.requestId);
      asConflict(e);
    }
    const ctx = await this.sessions.resolve(issued.token);
    if (!ctx) throw challengeInvalid();
    return {
      session: await this.sessions.payload(ctx),
      sessionToken: issued.token,
      csrfToken: this.crypto.issueCsrf('session', issued.sessionId),
    };
  }

  // ── POST /auth/mfa/recovery (D-20) ───────────────────────────────────────
  async recovery(token: string | undefined, code: string, meta: RequestMeta): Promise<never> {
    const c = await this.loadLoginChallenge(token, meta);
    const now = this.clock.now();
    let outcome: { authorizationId: string; sessionsRevoked: number };
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        // H-02 lock order: staff → sessions → challenges → codes/grants/resets → audit.
        const staff = await lockStaff(tx, c.staffAccountId);
        if (!staff || staff.status !== 'ACTIVE' || (staff.lockedUntil && staff.lockedUntil > now) || isRecoveryRestricted(staff)) {
          throw challengeInvalid();
        }
        const sessions = await tx.staffSession.updateMany({
          where: { staffAccountId: staff.id, revokedAt: null },
          data: { revokedAt: now, revokeReason: 'RECOVERY_RESTRICTED' },
        });
        if (!(await this.challenges.consume(tx, c.id, now, 'RECOVERY_RESTRICTED'))) throw challengeInvalid();
        const otherChallenges = await tx.staffAuthChallenge.updateMany({
          where: { staffAccountId: staff.id, consumedAt: null, id: { not: c.id } },
          data: { consumedAt: now, consumedReason: 'RECOVERY_RESTRICTED' },
        });
        const codeId = await this.mfa.consumeRecoveryCode(tx, staff.id, code, now);
        if (!codeId) throw new CodeRejected();
        const auth = await tx.staffRecoveryAuthorization.create({
          data: {
            staffAccountId: staff.id,
            challengeId: c.id,
            recoveryCodeId: codeId,
            ipClassHash: c.ipClassHash,
            createdAt: now,
          },
        });
        // The restriction (guarded by staff_accounts_recovery_review_guard).
        await tx.staffAccount.update({
          where: { id: staff.id },
          data: { recoveryReviewRequiredAt: now, recoveryReviewAuthorizationId: auth.id, version: { increment: 1 } },
        });
        const grants = await tx.staffStepUpGrant.updateMany({
          where: { staffAccountId: staff.id, consumedAt: null },
          data: { consumedAt: now },
        });
        const resets = await tx.staffPasswordReset.updateMany({
          where: { staffAccountId: staff.id, consumedAt: null, revokedAt: null },
          data: { revokedAt: now },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: staff.id,
          action: 'STAFF_RECOVERY_CODE_LOGIN_RESTRICTED',
          targetType: 'staff_recovery_authorization',
          targetId: auth.id,
          outcome: 'SUCCESS',
          reasonCode: 'SECURITY_REVIEW_REQUIRED',
          requestId: meta.requestId,
          ipClassHash: c.ipClassHash,
          details: {
            sessionIssued: false,
            restriction: 'RECOVERY_REVIEW_PENDING',
            sessionsRevoked: sessions.count,
            stepUpGrantsRevoked: grants.count,
            challengesRevoked: otherChallenges.count,
            resetsRevoked: resets.count,
            completion: 'BLOCKED_UNTIL_A2_INDEPENDENT_APPROVAL',
          },
        });
        return { authorizationId: auth.id, sessionsRevoked: sessions.count };
      });
    } catch (e) {
      if (e instanceof CodeRejected) {
        const ex = await this.challenges.recordFailure(c.id, c.staffAccountId, meta.requestId);
        if (ex.getStatus() === HttpStatus.UNAUTHORIZED) {
          const ctx = (ex.getResponse() as { context?: Record<string, unknown> }).context;
          throw adminError(HttpStatus.UNAUTHORIZED, ADMIN_ERROR.MFA_RECOVERY_CODE_INVALID, 'That recovery code is not valid.', ctx);
        }
        throw ex;
      }
      asConflict(e);
    }
    // No session, no unrestricted authority. The restricted authorization is a
    // durable server-side record awaiting the A2 independent approval.
    throw recoveryReviewRequired({ sessionsRevoked: outcome.sessionsRevoked, recoveryAuthorizationId: outcome.authorizationId });
  }

  // ── POST /auth/mfa/enrol ─────────────────────────────────────────────────
  async enrol(token: string | undefined, method: string, pin: string, meta: RequestMeta): Promise<ProvisioningPayload> {
    if (method !== 'totp') throw this.methodUnsupported();
    const c = await this.challenges.loadPending(token, meta.clientIp, ['ENROLMENT']);
    const now = this.clock.now();
    const staff = await this.prisma.staffAccount.findUniqueOrThrow({ where: { id: c.staffAccountId } });
    const invitation = await this.prisma.staffInvitation.findFirst({
      where: { staffAccountId: staff.id, acceptedAt: { not: null }, revokedAt: null, pinConsumedAt: null, expiresAt: { gt: now } },
    });
    if (!invitation) throw challengeInvalid();

    const expected = this.crypto.hasher.hashEnrolmentPin(invitation.id, pin);
    if (!constantTimeEqual(expected, invitation.enrolmentPinHmac)) {
      // H-02 (K-11): counted under the staff lock, serialised with a concurrent correct PIN.
      const rows = await this.prisma
        .$transaction(async (tx) => {
          await lockStaff(tx, staff.id);
          return tx.$queryRaw<Array<{ pinAttempts: number; revoked: boolean }>>`
            UPDATE "staff_invitations"
               SET "pinAttempts" = LEAST("pinAttempts" + 1, ${ADMIN_POLICY.enrolmentPinMaxFailures}),
                   "revokedAt" = CASE WHEN "pinAttempts" + 1 >= ${ADMIN_POLICY.enrolmentPinMaxFailures} THEN ${now} ELSE NULL END,
                   "revokeReason" = CASE WHEN "pinAttempts" + 1 >= ${ADMIN_POLICY.enrolmentPinMaxFailures} THEN 'PIN_ATTEMPTS_EXCEEDED' ELSE NULL END
             WHERE "id" = ${invitation.id}::uuid AND "revokedAt" IS NULL
         RETURNING "pinAttempts", ("revokedAt" IS NOT NULL) AS revoked`;
        })
        .catch(asConflict);
      const attempts = Number(rows[0]?.pinAttempts ?? ADMIN_POLICY.enrolmentPinMaxFailures);
      await this.audit.recordDenial({
        actorKind: 'STAFF',
        actorStaffId: staff.id,
        action: 'STAFF_ENROLMENT_PIN_REJECTED',
        targetType: 'staff_invitation',
        targetId: invitation.id,
        outcome: 'DENIED',
        reasonCode: rows[0]?.revoked ? 'INVITATION_REVOKED' : 'INVALID_PIN',
        requestId: meta.requestId,
      });
      throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.ENROLMENT_PIN_INVALID, 'The enrolment PIN is not valid.', {
        attemptsRemaining: Math.max(0, ADMIN_POLICY.enrolmentPinMaxFailures - attempts),
      });
    }

    return this.prisma
      .$transaction(async (tx) => {
        // H-02: re-check the invitation under the staff lock (a concurrent wrong PIN may have revoked it).
        await lockStaff(tx, staff.id);
        const still = await tx.staffInvitation.count({
          where: { id: invitation.id, revokedAt: null, pinConsumedAt: null, expiresAt: { gt: now }, pinAttempts: { lt: ADMIN_POLICY.enrolmentPinMaxFailures } },
        });
        if (still !== 1) throw challengeInvalid();
        const payload = await this.mfa.createPendingFactor(tx, staff.id, staff.email, now);
        const bound = await tx.staffAuthChallenge.updateMany({
          where: { id: c.id, consumedAt: null, lockedAt: null, expiresAt: { gt: now } },
          data: { enrolmentFactorId: payload.enrolmentId },
        });
        if (bound.count !== 1) throw challengeInvalid();
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: staff.id,
          action: 'STAFF_MFA_ENROLMENT_STARTED',
          targetType: 'staff_mfa_factor',
          targetId: payload.enrolmentId,
          outcome: 'SUCCESS',
          requestId: meta.requestId,
        });
        return payload;
      })
      .catch(asConflict);
  }

  // ── POST /auth/mfa/enrol/confirm ─────────────────────────────────────────
  async enrolConfirm(
    token: string | undefined,
    enrolmentId: string,
    code: string,
    meta: RequestMeta,
  ): Promise<{ step: 'MFA_REQUIRED'; recoveryCodes: string[] }> {
    const c = await this.challenges.loadPending(token, meta.clientIp, ['ENROLMENT']);
    if (!c.enrolmentFactorId || c.enrolmentFactorId !== enrolmentId) throw challengeInvalid();
    const factor = await this.prisma.staffMfaFactor.findUnique({ where: { id: enrolmentId } });
    if (!factor || factor.staffAccountId !== c.staffAccountId || factor.status !== 'PENDING') throw challengeInvalid();
    const now = this.clock.now();
    const step = this.mfa.matchCode(factor, code, now.getTime());
    if (step === null) throw await this.challenges.recordFailure(c.id, c.staffAccountId, meta.requestId);

    // isBootstrapIdentity is immutable, so it can be read before the transaction.
    const bootstrapIdentity = (
      await this.prisma.staffAccount.findUniqueOrThrow({ where: { id: c.staffAccountId }, select: { isBootstrapIdentity: true } })
    ).isBootstrapIdentity;
    try {
      return await this.prisma.$transaction(async (tx) => {
        // H-04 then H-02: the bootstrap advisory lock (bootstrap identities only) before the staff row.
        if (bootstrapIdentity) await advisoryXactLock(tx, ADMIN_ADVISORY_LOCKS.bootstrap);
        const lockedStaff = await lockStaff(tx, c.staffAccountId);
        if (!lockedStaff) throw challengeInvalid();
        // Records the confirmation step: this exact code can never be replayed
        // for login; /auth/mfa/verify needs the NEXT code.
        if (!(await this.mfa.consumeStep(tx, factor.id, step, ['PENDING']))) throw new CodeRejected();
        // A2-FAS: the TOTP confirmation code was verified above → evidence for the activation.
        await tx.staffMfaFactor.update({
          where: { id: factor.id },
          data: {
            status: 'ACTIVE',
            confirmedAt: now,
            version: { increment: 1 },
            authzEvidence: this.evidence.seal('staff_mfa_factors', 'U', factor.id, { staffAccountId: c.staffAccountId, status: 'ACTIVE' }),
          },
        });
        const pin = await tx.staffInvitation.updateMany({
          where: { staffAccountId: c.staffAccountId, acceptedAt: { not: null }, revokedAt: null, pinConsumedAt: null },
          data: { pinConsumedAt: now },
        });
        if (pin.count !== 1) throw challengeInvalid();
        // A2-05 completion: a recovery-restricted account becomes ACTIVE only together with completing its approved
        // recovery record. The DB guards re-check that the password and the authenticator are both new.
        const recoveryRecord = isRecoveryRestricted(lockedStaff) ? lockedStaff.recoveryReviewAuthorizationId : null;
        if (recoveryRecord) {
          const completed = await tx.staffRecoveryAuthorization.updateMany({
            where: { id: recoveryRecord, staffAccountId: c.staffAccountId, status: 'RECOVERY_APPROVED_REENROLMENT_PENDING' },
            data: { status: 'RECOVERY_COMPLETED', completedAt: now },
          });
          if (completed.count !== 1) throw challengeInvalid();
        }
        const activated = await tx.staffAccount.updateMany({
          where: { id: c.staffAccountId, status: 'PENDING_MFA' },
          data: {
            status: 'ACTIVE',
            activatedAt: now,
            version: { increment: 1 },
            authzEvidence: this.evidence.seal('staff_accounts', 'U', c.staffAccountId, { status: 'ACTIVE' }, { factor: factor.id }),
            ...(recoveryRecord ? { recoveryReviewRequiredAt: null, recoveryReviewAuthorizationId: null } : {}),
          },
        });
        if (activated.count !== 1) throw challengeInvalid();
        await tx.staffRoleAssignment.updateMany({
          where: { staffAccountId: c.staffAccountId, status: 'PENDING_ACTIVATION' },
          data: { status: 'ACTIVE', activatedAt: now },
        });
        const recoveryCodes = await this.mfa.issueRecoveryCodes(tx, c.staffAccountId, now);
        // The same challenge continues as a LOGIN challenge (attempts and
        // expiry unchanged). No session is created here.
        const moved = await tx.staffAuthChallenge.updateMany({
          where: { id: c.id, consumedAt: null, lockedAt: null, expiresAt: { gt: now } },
          data: { purpose: 'LOGIN', authzEvidence: this.evidence.seal('staff_auth_challenges', 'U', c.id, { staffAccountId: c.staffAccountId, purpose: 'LOGIN' }) },
        });
        if (moved.count !== 1) throw challengeInvalid();
        await this.completeBootstrapIfReady(tx, c.staffAccountId, now, meta.requestId);
        if (recoveryRecord) {
          await this.audit.record(tx, {
            actorKind: 'STAFF',
            actorStaffId: c.staffAccountId,
            action: 'STAFF_RECOVERY_COMPLETED',
            targetType: 'staff_recovery_authorization',
            targetId: recoveryRecord,
            outcome: 'SUCCESS',
            requestId: meta.requestId,
            details: { completion: 'NEW_PASSWORD_AND_NEW_AUTHENTICATOR', backupCredentialsIssued: recoveryCodes.length, sessionIssued: false },
          });
        }
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: c.staffAccountId,
          action: 'STAFF_MFA_ENROLLED_AND_ACTIVATED',
          targetType: 'staff_mfa_factor',
          targetId: factor.id,
          outcome: 'SUCCESS',
          requestId: meta.requestId,
          details: { recoveryCodesIssued: recoveryCodes.length, sessionIssued: false },
        });
        return { step: 'MFA_REQUIRED' as const, recoveryCodes };
      });
    } catch (e) {
      if (e instanceof CodeRejected) throw await this.challenges.recordFailure(c.id, c.staffAccountId, meta.requestId);
      asConflict(e);
    }
  }

  // ── POST /auth/logout ────────────────────────────────────────────────────
  async logout(ctx: AdminSessionContext, meta: RequestMeta): Promise<void> {
    const now = this.clock.now();
    await this.prisma.$transaction(async (tx) => {
      await tx.staffSession.updateMany({
        where: { id: ctx.sessionId, revokedAt: null },
        data: { revokedAt: now, revokeReason: 'LOGOUT' },
      });
      await tx.staffStepUpGrant.updateMany({ where: { sessionId: ctx.sessionId, consumedAt: null }, data: { consumedAt: now } });
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: ctx.staffId,
        sessionId: ctx.sessionId,
        action: 'STAFF_LOGOUT',
        targetType: 'staff_session',
        targetId: ctx.sessionId,
        outcome: 'SUCCESS',
        requestId: meta.requestId,
      });
    });
  }

  private async loadLoginChallenge(token: string | undefined, meta: RequestMeta): Promise<StaffAuthChallenge> {
    const c = await this.challenges.loadPending(token, meta.clientIp, ['LOGIN', 'ENROLMENT']);
    if (c.purpose === 'ENROLMENT') {
      throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.MFA_ENROLMENT_REQUIRED, 'Authenticator enrolment is required.');
    }
    return c;
  }

  private methodUnsupported() {
    return adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.MFA_METHOD_UNSUPPORTED, 'Only authenticator-app codes are supported.');
  }

  /** Marks the durable bootstrap state COMPLETED once both bootstrap identities are ACTIVE. */
  private async completeBootstrapIfReady(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    staffId: string,
    now: Date,
    requestId?: string,
  ): Promise<void> {
    const state = await tx.adminBootstrapState.findUnique({ where: { id: 1 } });
    if (!state || state.status !== 'INVITATIONS_ISSUED' || !state.staffAccountIds.includes(staffId)) return;
    const active = await tx.staffAccount.count({ where: { id: { in: state.staffAccountIds }, status: 'ACTIVE' } });
    if (active !== state.staffAccountIds.length) return;
    await tx.adminBootstrapState.update({ where: { id: 1 }, data: { status: 'COMPLETED', completedAt: now } });
    await this.audit.record(tx, {
      actorKind: 'SYSTEM',
      action: 'STAFF_BOOTSTRAP_COMPLETED',
      targetType: 'admin_bootstrap_state',
      targetId: '1',
      outcome: 'SUCCESS',
      requestId,
    });
  }
}
