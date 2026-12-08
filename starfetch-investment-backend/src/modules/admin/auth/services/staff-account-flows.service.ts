import { HttpStatus, Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../../infrastructure/database/prisma.service';
import { maskEmail } from '../../../../common/utils/email-mask';
import { PasswordService } from '../../../auth/services/password.service';
import { ADMIN_POLICY } from '../../admin.constants';
import { AdminAuditService } from '../../audit/admin-audit.service';
import { ADMIN_CLOCK, AdminClock, addSeconds, utc } from '../../core/admin-clock';
import { AdminCryptoService } from '../../core/admin-crypto.service';
import { ADMIN_ERROR, adminError, invalidCode } from '../../core/admin-errors';
import { asConflict, isRecoveryRestricted, lockStaff } from '../../core/staff-locks';
import { newOpaqueToken, randomDigits, sha256Hex } from '../../crypto/tokens';
import { AdminRateLimiter } from '../../rate-limit/admin-rate-limiter.service';
import { AuthzEvidenceService } from '../../authz/authz-evidence.service';
import { digest, ts } from '../../authz/authz-evidence';
import { checkStaffPassword } from './password-policy';
import { normalizeStaffEmail, RequestMeta } from './staff-auth.service';
import { ADMIN_STAFF_MAILER, StaffMailer } from './staff-mailer';
import { StaffMfaService } from './staff-mfa.service';
import { StaffSessionService } from './staff-session.service';

type Tx = Prisma.TransactionClient;

class CodeRejected extends Error {}

const invitationNotFound = () => adminError(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'This invitation is invalid or has expired.');
const resetNotFound = () => adminError(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'This reset link is invalid or has expired.');

export interface IssuedInvitation {
  invitationId: string;
  invitationToken: string;
  enrolmentPin: string;
  expiresAt: Date;
}

/**
 * Invitations (A1 item 10) and password reset (item 11).
 * Invitation-only: there is no public staff registration route.
 */
@Injectable()
export class StaffAccountFlowsService implements OnModuleDestroy {
  private readonly logger = new Logger('StaffAccountFlows');
  /** Hardening T10 (H-12): outstanding background jobs (password-reset issuance). */
  private readonly background = new Set<Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly crypto: AdminCryptoService,
    private readonly limiter: AdminRateLimiter,
    private readonly mfa: StaffMfaService,
    private readonly sessions: StaffSessionService,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_STAFF_MAILER) private readonly mailer: StaffMailer,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    private readonly evidence: AuthzEvidenceService,
  ) {}

  /**
   * Creates an invitation inside the caller's transaction (used by the
   * bootstrap CLI; the A2 staff-invite workflow will reuse it). The token and
   * the PIN are returned separately and must travel by different channels.
   */
  static async createInvitation(
    tx: Tx,
    hashPin: (invitationId: string, pin: string) => string,
    input: { staffId: string; approvalReference?: string; invitedByStaffId?: string; now: Date; preAccepted?: boolean },
  ): Promise<IssuedInvitation> {
    await tx.staffInvitation.updateMany({
      where: { staffAccountId: input.staffId, revokedAt: null, pinConsumedAt: null },
      data: { revokedAt: input.now, revokeReason: 'SUPERSEDED' },
    });
    const invitationId = randomUUID();
    const token = newOpaqueToken();
    const pin = randomDigits(ADMIN_POLICY.enrolmentPinDigits);
    const expiresAt = addSeconds(input.now, ADMIN_POLICY.invitationTtlSeconds);
    await tx.staffInvitation.create({
      data: {
        id: invitationId,
        staffAccountId: input.staffId,
        tokenHash: sha256Hex(token),
        enrolmentPinHmac: hashPin(invitationId, pin),
        invitedByStaffId: input.invitedByStaffId ?? null,
        approvalReference: input.approvalReference ?? null,
        expiresAt,
        acceptedAt: input.preAccepted ? input.now : null,
        createdAt: input.now,
      },
    });
    return { invitationId, invitationToken: token, enrolmentPin: pin, expiresAt };
  }

  private async findOpenInvitation(token: string) {
    const now = this.clock.now();
    const inv = await this.prisma.staffInvitation.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { staffAccount: true },
    });
    if (!inv || inv.acceptedAt || inv.revokedAt || inv.expiresAt <= now || inv.staffAccount.status !== 'INVITED') return null;
    return inv;
  }

  async previewInvitation(token: string, meta: RequestMeta) {
    const p = ADMIN_POLICY.invitationPerIp;
    await this.limiter.enforce('invitation-ip', meta.clientIp, p.limit, p.windowSeconds);
    const inv = await this.findOpenInvitation(token);
    if (!inv) throw invitationNotFound();
    return { maskedEmail: maskEmail(inv.staffAccount.email), displayName: inv.staffAccount.displayName, expiresAt: utc(inv.expiresAt) };
  }

  async acceptInvitation(token: string, password: string, meta: RequestMeta): Promise<void> {
    const p = ADMIN_POLICY.invitationPerIp;
    await this.limiter.enforce('invitation-ip', meta.clientIp, p.limit, p.windowSeconds);
    const inv = await this.findOpenInvitation(token);
    if (!inv) throw invitationNotFound();
    const policy = checkStaffPassword(password, inv.staffAccount.email);
    if (!policy.ok) throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.PASSWORD_POLICY, policy.reason);
    const hash = await this.passwords.hash(password);
    const now = this.clock.now();
    await this.prisma.$transaction(async (tx) => {
      await lockStaff(tx, inv.staffAccountId);
      const accepted = await tx.staffInvitation.updateMany({
        where: { id: inv.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
        data: { acceptedAt: now },
      });
      const moved = await tx.staffAccount.updateMany({
        where: { id: inv.staffAccountId, status: 'INVITED' },
        data: {
          status: 'PENDING_MFA',
          passwordHash: hash,
          passwordChangedAt: now,
          version: { increment: 1 },
          // A2-FAS: the invitation token was verified (findOpenInvitation) and the password checked against policy.
          authzEvidence: this.evidence.seal('staff_accounts', 'U', inv.staffAccountId, { status: 'PENDING_MFA', passwordHash: digest(hash) }, { invitation: inv.id }),
        },
      });
      if (accepted.count !== 1 || moved.count !== 1) throw invitationNotFound();
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: inv.staffAccountId,
        action: 'STAFF_INVITATION_ACCEPTED',
        targetType: 'staff_invitation',
        targetId: inv.id,
        outcome: 'SUCCESS',
        requestId: meta.requestId,
        details: { sessionIssued: false },
      });
    });
  }

  /** Always resolves (202). Unknown, inactive and rate-limited emails are indistinguishable. */
  async requestPasswordReset(email: string, meta: RequestMeta): Promise<void> {
    const normalized = normalizeStaffEmail(email);
    const p = ADMIN_POLICY.passwordResetPerEmail;
    const rl = await this.limiter.consume('reset-email', normalized, p.limit, p.windowSeconds);
    const staff = await this.prisma.staffAccount.findUnique({ where: { normalizedEmail: normalized } });
    // H-07: a recovery-restricted account is never offered a reset (same generic 202).
    if (!rl.allowed || !staff || staff.status !== 'ACTIVE' || staff.recoveryReviewRequiredAt !== null || !this.mailer.enabled) {
      if (staff && staff.status === 'ACTIVE' && !this.mailer.enabled) {
        // A1 sends no real email: no token is created when nothing could deliver it.
        this.logger.log('Staff password reset requested while staff email is disabled (no token created).');
      }
      return;
    }
    // H-12: the 202 depends only on the rate-limit call and the indexed lookup that EVERY path performs. Token
    // issuance, its audit records and the mail transport run after the response, in a tracked background job.
    this.track(() => this.issuePasswordReset(staff.id, staff.displayName, meta));
  }

  /**
   * Awaits every outstanding background job (reset issuance). Runs from onModuleDestroy; tests call it (via the
   * kit's drainAdminBackground) before asserting on reset rows, mail or audit events.
   */
  async drainBackgroundWork(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  async onModuleDestroy(): Promise<void> {
    await this.drainBackgroundWork();
  }

  private track(job: () => Promise<void>): void {
    const run: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
      .then(job)
      .catch((error: unknown) => {
        // Class only: never a token, an address or a message that could carry either.
        this.logger.error(`Background staff job failed (${error instanceof Error ? error.name : 'unknown error'}).`);
      })
      .finally(() => this.background.delete(run));
    this.background.add(run);
  }

  /**
   * Background half of the reset request. Re-checks the account under the staff lock (H-02 order: staff → resets →
   * audit), so a suspension or recovery restriction that wins the lock means no token, no mail and no audit event.
   */
  private async issuePasswordReset(staffId: string, displayName: string, meta: RequestMeta): Promise<void> {
    const { token, hash } = this.crypto.newToken();
    const issued = await this.prisma.$transaction(async (tx) => {
      const locked = await lockStaff(tx, staffId);
      if (!locked || locked.status !== 'ACTIVE' || isRecoveryRestricted(locked) || !this.mailer.enabled) return null;
      const now = this.clock.now();
      const expiresAt = addSeconds(now, ADMIN_POLICY.passwordResetTtlSeconds);
      await tx.staffPasswordReset.updateMany({
        where: { staffAccountId: staffId, consumedAt: null, revokedAt: null },
        data: { revokedAt: now },
      });
      const resetId = randomUUID();
      await tx.staffPasswordReset.create({
        data: {
          id: resetId,
          staffAccountId: staffId,
          tokenHash: hash,
          expiresAt,
          createdAt: now,
          authzEvidence: this.evidence.seal('staff_password_resets', 'I', resetId, { staffAccountId: staffId, tokenHash: hash, expiresAt: ts(expiresAt) }),
        },
      });
      await this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: staffId,
        action: 'STAFF_PASSWORD_RESET_REQUESTED',
        targetType: 'staff_account',
        targetId: staffId,
        outcome: 'SUCCESS',
        requestId: meta.requestId,
      });
      return { email: locked.email, expiresAt };
    });
    if (!issued) return;
    const sent = await this.mailer
      .sendPasswordReset({ to: issued.email, displayName, resetToken: token, expiresAt: issued.expiresAt })
      .catch(() => ({ accepted: false }));
    // Transport acceptance is recorded as "accepted", never as "delivered".
    await this.audit.recordDenial({
      actorKind: 'SYSTEM',
      actorStaffId: staffId,
      action: 'STAFF_PASSWORD_RESET_EMAIL',
      targetType: 'staff_account',
      targetId: staffId,
      outcome: sent.accepted ? 'SUCCESS' : 'FAILED',
      reasonCode: sent.accepted ? 'TRANSPORT_ACCEPTED' : 'TRANSPORT_NOT_ACCEPTED',
      requestId: meta.requestId,
    });
  }

  /** Requires the current TOTP code (never a recovery code, D-20). Revokes every session. */
  async completePasswordReset(token: string, newPassword: string, code: string, meta: RequestMeta): Promise<void> {
    const p = ADMIN_POLICY.passwordResetCompletePerIp;
    await this.limiter.enforce('reset-complete-ip', meta.clientIp, p.limit, p.windowSeconds);
    const now = this.clock.now();
    const reset = await this.prisma.staffPasswordReset.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { staffAccount: true },
    });
    if (
      !reset ||
      reset.consumedAt ||
      reset.revokedAt ||
      reset.expiresAt <= now ||
      reset.staffAccount.status !== 'ACTIVE' ||
      reset.staffAccount.recoveryReviewRequiredAt !== null
    ) {
      throw resetNotFound();
    }
    const policy = checkStaffPassword(newPassword, reset.staffAccount.email);
    if (!policy.ok) throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.PASSWORD_POLICY, policy.reason);
    const factor = await this.mfa.activeFactor(reset.staffAccountId);
    const step = factor ? this.mfa.matchCode(factor, code, now.getTime()) : null;

    // H-02: the failure counter is updated under the staff lock, serialised with completion.
    const fail = async () => {
      const rows = await this.prisma
        .$transaction(async (tx) => {
          await lockStaff(tx, reset.staffAccountId);
          return tx.$queryRaw<Array<{ attempts: number }>>`
            UPDATE "staff_password_resets"
               SET "attempts" = LEAST("attempts" + 1, ${ADMIN_POLICY.passwordResetMaxFailures}),
                   "revokedAt" = CASE WHEN "attempts" + 1 >= ${ADMIN_POLICY.passwordResetMaxFailures} THEN ${now} ELSE NULL END
             WHERE "id" = ${reset.id}::uuid AND "consumedAt" IS NULL AND "revokedAt" IS NULL
         RETURNING "attempts"`;
        })
        .catch(asConflict);
      const attempts = Number(rows[0]?.attempts ?? ADMIN_POLICY.passwordResetMaxFailures);
      return invalidCode(Math.max(0, ADMIN_POLICY.passwordResetMaxFailures - attempts));
    };
    if (!factor || step === null) throw await fail();

    const hash = await this.passwords.hash(newPassword);
    try {
      await this.prisma.$transaction(async (tx) => {
        // H-02 lock order: staff → sessions → challenges → factor → reset/grants → audit.
        const staff = await lockStaff(tx, reset.staffAccountId);
        if (!staff || staff.status !== 'ACTIVE' || isRecoveryRestricted(staff)) throw resetNotFound();
        await this.sessions.revokeAllForStaff(tx, reset.staffAccountId, 'PASSWORD_RESET', now);
        await tx.staffAuthChallenge.updateMany({
          where: { staffAccountId: reset.staffAccountId, consumedAt: null },
          data: { consumedAt: now, consumedReason: 'PASSWORD_RESET' },
        });
        if (!(await this.mfa.consumeStep(tx, factor.id, step, ['ACTIVE']))) throw new CodeRejected();
        const consumed = await tx.staffPasswordReset.updateMany({
          where: { id: reset.id, consumedAt: null, revokedAt: null, expiresAt: { gt: now } },
          data: { consumedAt: now },
        });
        if (consumed.count !== 1) throw resetNotFound();
        await tx.staffAccount.update({
          where: { id: reset.staffAccountId },
          data: {
            passwordHash: hash,
            passwordChangedAt: now,
            version: { increment: 1 },
            // A2-FAS: reset token + TOTP code verified above → evidence for the new password hash.
            authzEvidence: this.evidence.seal('staff_accounts', 'U', reset.staffAccountId, { passwordHash: digest(hash) }, { reset: reset.id }),
          },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: reset.staffAccountId,
          action: 'STAFF_PASSWORD_RESET_COMPLETED',
          targetType: 'staff_account',
          targetId: reset.staffAccountId,
          outcome: 'SUCCESS',
          requestId: meta.requestId,
          details: { sessionsRevoked: true, mfaVerified: true },
        });
      });
    } catch (e) {
      if (e instanceof CodeRejected) throw await fail();
      asConflict(e);
    }
  }
}
