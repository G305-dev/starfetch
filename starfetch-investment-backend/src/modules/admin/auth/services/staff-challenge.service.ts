import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { Prisma, StaffAuthChallenge, StaffChallengePurpose } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../../infrastructure/database/prisma.service';
import { ADMIN_POLICY } from '../../admin.constants';
import { AdminAuditService } from '../../audit/admin-audit.service';
import { ADMIN_CLOCK, AdminClock, addSeconds, utc } from '../../core/admin-clock';
import { AdminCryptoService } from '../../core/admin-crypto.service';
import { challengeExpired, challengeInvalid, challengeLocked, invalidCode } from '../../core/admin-errors';
import { asConflict, lockStaff } from '../../core/staff-locks';
import { sha256Hex } from '../../crypto/tokens';
import { AdminRateLimiter } from '../../rate-limit/admin-rate-limiter.service';
import { AuthzEvidenceService } from '../../authz/authz-evidence.service';
import { ts } from '../../authz/authz-evidence';

type Tx = Prisma.TransactionClient;

/** A pending login never lives longer than this from password verification, however often it is re-issued. */
const MAX_PENDING_LOGIN_SECONDS = 15 * 60;

export interface ChallengeView {
  step: 'MFA_REQUIRED' | 'MFA_ENROLMENT_REQUIRED';
  challengeExpiresAt: string;
  methods: Array<'totp' | 'recovery-code'>;
  attemptsRemaining: number;
}

/**
 * MFA challenges (A1 item 7). 300 s lifetime, 5 failures then locked,
 * 3 locked challenges per staff per hour → 30-minute account lock.
 *
 * Counters are never reset by replacement: a new login or a re-issue inherits
 * the failure count of the live challenge it replaces, and a locked challenge
 * counts towards the hourly account-lock budget.
 *
 * Hardening (H-02): every mutation runs under the staff row lock. A replaced
 * challenge records its successor (`replacedById`); a failure that arrives on a
 * replaced challenge (the re-issue won the race) is CARRIED to the live
 * successor instead of being lost (tests K-04, K-05).
 */
@Injectable()
export class StaffChallengeService {
  private readonly logger = new Logger('StaffChallenge');

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: AdminCryptoService,
    private readonly limiter: AdminRateLimiter,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    private readonly evidence: AuthzEvidenceService,
  ) {}

  /** A2-FAS: evidence for a LOGIN/ENROLMENT challenge (the record that the password was verified). */
  private sealChallenge(id: string, c: {
    staffAccountId: string;
    purpose: 'LOGIN' | 'ENROLMENT' | StaffChallengePurpose;
    tokenHash: string;
    ipClassHash: string;
    enrolmentFactorId: string | null;
    passwordVerifiedAt: Date;
    expiresAt: Date;
  }): string {
    return this.evidence.seal('staff_auth_challenges', 'I', id, {
      staffAccountId: c.staffAccountId,
      purpose: c.purpose,
      tokenHash: c.tokenHash,
      ipClassHash: c.ipClassHash,
      enrolmentFactorId: c.enrolmentFactorId,
      passwordVerifiedAt: ts(c.passwordVerifiedAt),
      expiresAt: ts(c.expiresAt),
    });
  }

  /** Opens a LOGIN or ENROLMENT challenge after a verified password. Does not touch sessions (D-07b). */
  async open(
    tx: Tx,
    input: { staffId: string; purpose: 'LOGIN' | 'ENROLMENT'; clientIp: string; now: Date },
  ): Promise<{ challenge: StaffAuthChallenge; token: string }> {
    await lockStaff(tx, input.staffId);
    const live = await tx.$queryRaw<Array<{ id: string; attempts: number }>>`
      SELECT "id", "attempts" FROM "staff_auth_challenges"
       WHERE "staffAccountId" = ${input.staffId}::uuid AND "purpose" IN ('LOGIN', 'ENROLMENT')
         AND "consumedAt" IS NULL AND "lockedAt" IS NULL AND "expiresAt" > ${input.now}
       FOR UPDATE`;
    const inherited = live.reduce((m, c) => Math.max(m, Number(c.attempts)), 0);
    const { token, hash } = this.crypto.newToken();
    const id = randomUUID();
    const ipClassHash = this.crypto.ipClass(input.clientIp).hash;
    const expiresAt = addSeconds(input.now, ADMIN_POLICY.challengeTtlSeconds);
    const challenge = await tx.staffAuthChallenge.create({
      data: {
        id,
        staffAccountId: input.staffId,
        purpose: input.purpose,
        tokenHash: hash,
        ipClassHash,
        attempts: inherited,
        expiresAt,
        passwordVerifiedAt: input.now,
        createdAt: input.now,
        authzEvidence: this.sealChallenge(id, {
          staffAccountId: input.staffId,
          purpose: input.purpose,
          tokenHash: hash,
          ipClassHash,
          enrolmentFactorId: null,
          passwordVerifiedAt: input.now,
          expiresAt,
        }),
      },
    });
    if (live.length > 0) {
      await tx.staffAuthChallenge.updateMany({
        where: { id: { in: live.map((l) => l.id) }, consumedAt: null },
        data: { consumedAt: input.now, consumedReason: 'REPLACED', replacedById: challenge.id },
      });
    }
    return { challenge, token };
  }

  /** Re-issue for the same pending login: new token and expiry, attempts preserved, bounded to 15 min overall. */
  async reissue(tx: Tx, current: StaffAuthChallenge, now: Date): Promise<{ challenge: StaffAuthChallenge; token: string }> {
    const origin = current.passwordVerifiedAt;
    if (!origin || now.getTime() >= origin.getTime() + MAX_PENDING_LOGIN_SECONDS * 1000) throw challengeExpired();
    // H-02: staff lock, then re-read the challenge so the attempts carried are the committed ones.
    await lockStaff(tx, current.staffAccountId);
    const fresh = await tx.$queryRaw<Array<{ attempts: number }>>`
      SELECT "attempts" FROM "staff_auth_challenges"
       WHERE "id" = ${current.id}::uuid AND "consumedAt" IS NULL AND "lockedAt" IS NULL AND "expiresAt" > ${now}
       FOR UPDATE`;
    if (fresh.length !== 1) throw challengeInvalid();
    const attempts = Number(fresh[0].attempts);
    const expiry = new Date(Math.min(addSeconds(now, ADMIN_POLICY.challengeTtlSeconds).getTime(), origin.getTime() + MAX_PENDING_LOGIN_SECONDS * 1000));
    const { token, hash } = this.crypto.newToken();
    const id = randomUUID();
    const challenge = await tx.staffAuthChallenge.create({
      data: {
        id,
        staffAccountId: current.staffAccountId,
        purpose: current.purpose,
        tokenHash: hash,
        ipClassHash: current.ipClassHash,
        attempts,
        enrolmentFactorId: current.enrolmentFactorId,
        expiresAt: expiry,
        passwordVerifiedAt: origin,
        createdAt: now,
        authzEvidence: this.sealChallenge(id, {
          staffAccountId: current.staffAccountId,
          purpose: current.purpose,
          tokenHash: hash,
          ipClassHash: current.ipClassHash,
          enrolmentFactorId: current.enrolmentFactorId,
          passwordVerifiedAt: origin,
          expiresAt: expiry,
        }),
      },
    });
    await tx.staffAuthChallenge.update({
      where: { id: current.id },
      data: { consumedAt: now, consumedReason: 'REPLACED', replacedById: challenge.id },
    });
    return { challenge, token };
  }

  /**
   * Loads a LOGIN/ENROLMENT challenge by its cookie token and applies the
   * common checks in a fixed order: unknown/consumed → INVALID, locked → 423,
   * expired → EXPIRED, IP class mismatch → INVALID, staff not eligible → INVALID.
   */
  async loadPending(token: string | undefined, clientIp: string, purposes: StaffChallengePurpose[]): Promise<StaffAuthChallenge> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw challengeInvalid();
    const now = this.clock.now();
    const c = await this.prisma.staffAuthChallenge.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { staffAccount: { select: { status: true, lockedUntil: true } } },
    });
    if (!c || c.consumedAt || !purposes.includes(c.purpose)) throw challengeInvalid();
    if (c.lockedAt) throw challengeLocked();
    if (c.expiresAt <= now) throw challengeExpired();
    if (c.ipClassHash !== this.crypto.ipClass(clientIp).hash) throw challengeInvalid();
    const okStatus = c.purpose === 'ENROLMENT' ? ['PENDING_MFA'] : ['ACTIVE'];
    if (!okStatus.includes(c.staffAccount.status)) throw challengeInvalid();
    if (c.staffAccount.lockedUntil && c.staffAccount.lockedUntil > now) throw challengeLocked();
    // Return the challenge row without the joined account columns.
    const challenge: Omit<typeof c, 'staffAccount'> & { staffAccount?: unknown } = { ...c };
    delete challenge.staffAccount;
    return challenge;
  }

  view(c: StaffAuthChallenge): ChallengeView {
    const enrol = c.purpose === 'ENROLMENT';
    return {
      step: enrol ? 'MFA_ENROLMENT_REQUIRED' : 'MFA_REQUIRED',
      challengeExpiresAt: utc(c.expiresAt),
      methods: enrol ? ['totp'] : ['totp', 'recovery-code'],
      attemptsRemaining: Math.max(0, ADMIN_POLICY.challengeMaxFailures - c.attempts),
    };
  }

  /**
   * Records one failed code atomically and returns the exception to throw:
   * 401 MFA_INVALID_CODE with attemptsRemaining, or 423 on the 5th failure.
   * Locking a challenge consumes the per-staff hourly lock budget; the third
   * locked challenge within an hour locks the account for 30 minutes.
   */
  async recordFailure(challengeId: string, staffId: string, requestId?: string): Promise<HttpException> {
    const now = this.clock.now();
    let counted: { challengeId: string; attempts: number; carried: boolean } | null;
    try {
      counted = await this.prisma.$transaction(async (tx) => {
        await lockStaff(tx, staffId);
        // Follow the replacement chain to the live successor (bounded).
        let id = challengeId;
        let carried = false;
        for (let hop = 0; hop < 32; hop += 1) {
          const rows = await tx.$queryRaw<Array<{ id: string; consumedReason: string | null; replacedById: string | null; consumedAt: Date | null }>>`
            SELECT "id", "consumedReason", "replacedById", "consumedAt" FROM "staff_auth_challenges"
             WHERE "id" = ${id}::uuid AND "staffAccountId" = ${staffId}::uuid FOR UPDATE`;
          const row = rows[0];
          if (!row) return null;
          if (row.consumedAt === null) break;
          if (row.consumedReason !== 'REPLACED' || !row.replacedById) return null;
          id = row.replacedById;
          carried = true;
        }
        const rows = await tx.$queryRaw<Array<{ attempts: number }>>`
          UPDATE "staff_auth_challenges"
             SET "attempts" = LEAST("attempts" + 1, ${ADMIN_POLICY.challengeMaxFailures}),
                 "lockedAt" = CASE WHEN "attempts" + 1 >= ${ADMIN_POLICY.challengeMaxFailures} THEN ${now} ELSE NULL END
           WHERE "id" = ${id}::uuid AND "consumedAt" IS NULL AND "lockedAt" IS NULL
       RETURNING "attempts"`;
        if (rows.length !== 1) return null;
        return { challengeId: id, attempts: Number(rows[0].attempts), carried };
      });
    } catch (e) {
      asConflict(e);
    }
    if (!counted) return challengeInvalid();
    const attempts = counted.attempts;
    // A denial describes no mutation to abort: written after the counter commits, and an
    // audit outage never un-counts the failure (recordDenial logs and swallows).
    await this.audit.recordDenial({
      actorKind: 'STAFF',
      actorStaffId: staffId,
      action: 'STAFF_MFA_CODE_REJECTED',
      targetType: 'staff_auth_challenge',
      targetId: counted.challengeId,
      outcome: 'DENIED',
      reasonCode: attempts >= ADMIN_POLICY.challengeMaxFailures ? 'CHALLENGE_LOCKED' : 'INVALID_CODE',
      requestId,
      ...(counted.carried ? { details: { carriedFromChallengeId: challengeId } } : {}),
    });
    if (attempts < ADMIN_POLICY.challengeMaxFailures) return invalidCode(ADMIN_POLICY.challengeMaxFailures - attempts);

    const budget = ADMIN_POLICY.lockedChallengesBeforeAccountLock;
    const r = await this.limiter.consume('locked-challenges', staffId, budget.limit, budget.windowSeconds);
    if (r.count >= budget.limit) {
      const until = addSeconds(now, ADMIN_POLICY.accountLockSeconds);
      await this.prisma.$transaction(async (tx) => {
        await lockStaff(tx, staffId);
        await tx.staffAccount.update({ where: { id: staffId }, data: { lockedUntil: until } });
        await this.audit.record(tx, {
          actorKind: 'SYSTEM',
          actorStaffId: staffId,
          action: 'STAFF_ACCOUNT_TEMPORARILY_LOCKED',
          targetType: 'staff_account',
          targetId: staffId,
          outcome: 'SUCCESS',
          reasonCode: 'LOCKED_CHALLENGES_THRESHOLD',
          requestId,
          details: { lockedUntil: utc(until), lockedChallengesInWindow: r.count },
        });
      });
      this.logger.warn(`Staff ${staffId} temporarily locked after ${r.count} locked challenges.`);
    }
    return challengeLocked();
  }

  /** Atomically consumes a challenge (single use). */
  async consume(tx: Tx, challengeId: string, now: Date, reason: string): Promise<boolean> {
    const r = await tx.staffAuthChallenge.updateMany({
      where: { id: challengeId, consumedAt: null, lockedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now, consumedReason: reason },
    });
    return r.count === 1;
  }
}
