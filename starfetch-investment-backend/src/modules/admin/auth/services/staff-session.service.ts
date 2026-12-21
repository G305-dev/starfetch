import { Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../../infrastructure/database/prisma.service';
import { ADMIN_POLICY } from '../../admin.constants';
import { ADMIN_CLOCK, AdminClock, addSeconds, utc } from '../../core/admin-clock';
import { AdminCryptoService } from '../../core/admin-crypto.service';
import { AdminSessionContext } from '../../core/admin-request';
import { sha256Hex } from '../../crypto/tokens';
import { PermissionResolver } from '../../rbac/permission.resolver';
import { AuthzEvidenceService } from '../../authz/authz-evidence.service';
import { ts } from '../../authz/authz-evidence';
import { A8A9_SESSION_LIMITS, SessionLimitsProvider } from '../../a8a9/a8a9-session-limits';

type Tx = Prisma.TransactionClient;

export type SessionRevokeReason =
  | 'LOGOUT'
  | 'SUPERSEDED'
  | 'IDLE_EXPIRED'
  | 'ABSOLUTE_EXPIRED'
  | 'SUSPENDED'
  | 'OFFBOARDED'
  | 'FACTOR_CHANGED'
  | 'PASSWORD_RESET'
  | 'ADMIN_REVOKED'
  | 'ACCOUNT_LOCKED'
  | 'RECOVERY_RESTRICTED';

export interface StaffSessionPayload {
  staffId: string;
  displayName: string;
  role: 'STAFF';
  roles: string[];
  permissions: string[];
  mfaVerified: true;
  amr: string[];
  sessionExpiresAt: string;
  idleExpiresAt: string;
  absoluteExpiresAt: string;
  /** Hardening: `REVIEW_MFA` no longer exists — a recovery-restricted account cannot hold a session (H-07). */
  securityActionRequired: 'LOW_RECOVERY_CODES' | null;
  /** H-10: the account version an account-level step-up must bind to (`targetVersion`). */
  accountVersion: number;
}

/**
 * Staff sessions (A1 item 8). Opaque 256-bit tokens, SHA-256 at rest;
 * 15-minute idle / 8-hour absolute; one live session per staff member (D-07b).
 */
@Injectable()
export class StaffSessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: AdminCryptoService,
    private readonly permissions: PermissionResolver,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    private readonly evidence: AuthzEvidenceService,
    /** Phase A9: approved security settings (cached ≤ 30 s). Absent → the code floors. Can only SHORTEN the limits. */
    @Optional() @Inject(A8A9_SESSION_LIMITS) private readonly limitsProvider?: SessionLimitsProvider,
  ) {}

  /** min(code floor, approved A9 security setting) in seconds; any failure → the floors (fail safe = never longer). */
  private async limits(): Promise<{ idleSeconds: number; absoluteSeconds: number }> {
    const floors = { idleSeconds: ADMIN_POLICY.sessionIdleSeconds, absoluteSeconds: ADMIN_POLICY.sessionAbsoluteSeconds };
    if (!this.limitsProvider) return floors;
    try {
      const l = await this.limitsProvider.limits();
      return { idleSeconds: Math.min(floors.idleSeconds, l.idleSeconds), absoluteSeconds: Math.min(floors.absoluteSeconds, l.absoluteSeconds) };
    } catch {
      return floors;
    }
  }

  /**
   * Issues a session INSIDE the caller's transaction. The staff row is locked
   * first so two concurrent MFA completions serialise: the second supersedes
   * the first atomically (revoke + insert in one transaction), and the partial
   * unique index guarantees at most one live row.
   */
  async issue(
    tx: Tx,
    input: { staffId: string; factorId: string; amr: string[]; clientIp: string; now: Date },
  ): Promise<{ sessionId: string; token: string; supersededIds: string[] }> {
    await tx.$queryRaw`SELECT "id" FROM "staff_accounts" WHERE "id" = ${input.staffId}::uuid FOR UPDATE`;
    const live = await tx.staffSession.findMany({
      where: { staffAccountId: input.staffId, revokedAt: null },
      select: { id: true },
    });
    if (live.length > 0) {
      await tx.staffSession.updateMany({
        where: { staffAccountId: input.staffId, revokedAt: null },
        data: { revokedAt: input.now, revokeReason: 'SUPERSEDED' },
      });
    }
    const { token, hash } = this.crypto.newToken();
    const ip = this.crypto.ipClass(input.clientIp);
    const lim = await this.limits();
    const absolute = addSeconds(input.now, lim.absoluteSeconds);
    const idle = addSeconds(input.now, lim.idleSeconds);
    const sessionId = randomUUID();
    // A2-FAS: callers reach issue() only after password + TOTP verification; the evidence states exactly that.
    const authzEvidence = this.evidence.seal('staff_sessions', 'I', sessionId, {
      staffAccountId: input.staffId,
      tokenHash: hash,
      factorId: input.factorId,
      amr: input.amr,
      recoveryCodeUsed: false,
      mfaVerifiedAt: ts(input.now),
      createdAt: ts(input.now),
      absoluteExpiresAt: ts(absolute),
      ipClassHash: ip.hash,
    });
    const session = await tx.staffSession.create({
      data: {
        id: sessionId,
        authzEvidence,
        staffAccountId: input.staffId,
        tokenHash: hash,
        factorId: input.factorId,
        amr: input.amr,
        recoveryCodeUsed: false,
        mfaVerifiedAt: input.now,
        createdAt: input.now,
        lastActivityAt: input.now,
        idleExpiresAt: idle < absolute ? idle : absolute,
        absoluteExpiresAt: absolute,
        ipClassHash: ip.hash,
        ipClassLabel: ip.label,
      },
      select: { id: true },
    });
    return { sessionId: session.id, token, supersededIds: live.map((l) => l.id) };
  }

  /**
   * Resolves a presented session cookie. Returns null for anything that is not
   * a live, MFA-assured session of an ACTIVE staff member whose factor is still
   * active. Expired rows are revoked lazily with the matching reason.
   */
  async resolve(token: string | undefined): Promise<AdminSessionContext | null> {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const now = this.clock.now();
    const row = await this.prisma.staffSession.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { staffAccount: { select: { status: true, recoveryReviewRequiredAt: true } }, factor: { select: { status: true } } },
    });
    if (!row || row.revokedAt) return null;
    if (row.absoluteExpiresAt <= now || row.idleExpiresAt <= now) {
      const reason: SessionRevokeReason = row.absoluteExpiresAt <= now ? 'ABSOLUTE_EXPIRED' : 'IDLE_EXPIRED';
      await this.prisma.staffSession.updateMany({
        where: { id: row.id, revokedAt: null },
        data: { revokedAt: now, revokeReason: reason },
      });
      return null;
    }
    const amrOk = row.amr.length > 0 && row.amr.includes('mfa') && (row.amr.includes('otp') || row.amr.includes('webauthn'));
    // H-07 defence in depth: the restriction transaction revokes every session, but a
    // restricted account is refused here as well.
    if (
      row.staffAccount.status !== 'ACTIVE' ||
      row.staffAccount.recoveryReviewRequiredAt !== null ||
      row.factor.status !== 'ACTIVE' ||
      !amrOk ||
      row.recoveryCodeUsed
    ) {
      return null;
    }
    return {
      sessionId: row.id,
      staffId: row.staffAccountId,
      factorId: row.factorId,
      amr: row.amr,
      recoveryCodeUsed: row.recoveryCodeUsed,
      createdAt: row.createdAt,
      idleExpiresAt: row.idleExpiresAt,
      absoluteExpiresAt: row.absoluteExpiresAt,
    };
  }

  /**
   * Slides the idle window: idle = min(now + 15 min, absolute). Conditional and
   * monotonic, so concurrent requests can never move it backwards and the
   * absolute expiry never moves.
   */
  async touch(ctx: AdminSessionContext): Promise<void> {
    const now = this.clock.now();
    const target = addSeconds(now, (await this.limits()).idleSeconds);
    const idle = target < ctx.absoluteExpiresAt ? target : ctx.absoluteExpiresAt;
    const updated = await this.prisma.staffSession.updateMany({
      where: { id: ctx.sessionId, revokedAt: null, idleExpiresAt: { gt: now, lt: idle } },
      data: { lastActivityAt: now, idleExpiresAt: idle },
    });
    if (updated.count === 1) ctx.idleExpiresAt = idle;
  }

  async revokeAllForStaff(tx: Tx, staffId: string, reason: SessionRevokeReason, now: Date, exceptSessionId?: string): Promise<number> {
    const r = await tx.staffSession.updateMany({
      where: { staffAccountId: staffId, revokedAt: null, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) },
      data: { revokedAt: now, revokeReason: reason },
    });
    // Step-up grants die with their sessions.
    await tx.staffStepUpGrant.updateMany({
      where: { staffAccountId: staffId, consumedAt: null, ...(exceptSessionId ? { sessionId: { not: exceptSessionId } } : {}) },
      data: { consumedAt: now },
    });
    return r.count;
  }

  async payload(ctx: AdminSessionContext): Promise<StaffSessionPayload> {
    const staff = await this.prisma.staffAccount.findUniqueOrThrow({
      where: { id: ctx.staffId },
      select: { id: true, displayName: true, version: true },
    });
    const resolved = await this.permissions.resolve(ctx.staffId);
    const securityActionRequired = await this.securityActionRequired(ctx.staffId);
    const sessionExpiresAt = ctx.idleExpiresAt < ctx.absoluteExpiresAt ? ctx.idleExpiresAt : ctx.absoluteExpiresAt;
    return {
      staffId: staff.id,
      displayName: staff.displayName,
      role: 'STAFF',
      roles: resolved.roles,
      permissions: resolved.permissions,
      mfaVerified: true,
      amr: [...ctx.amr],
      sessionExpiresAt: utc(sessionExpiresAt),
      idleExpiresAt: utc(ctx.idleExpiresAt),
      absoluteExpiresAt: utc(ctx.absoluteExpiresAt),
      securityActionRequired,
      accountVersion: staff.version,
    };
  }

  /** LOW_RECOVERY_CODES when ≤ 2 unused recovery codes remain (advisory banner). */
  async securityActionRequired(staffId: string): Promise<'LOW_RECOVERY_CODES' | null> {
    const remaining = await this.prisma.staffRecoveryCode.count({ where: { staffAccountId: staffId, usedAt: null, invalidatedAt: null } });
    return remaining <= ADMIN_POLICY.lowRecoveryCodesThreshold ? 'LOW_RECOVERY_CODES' : null;
  }

  async history(ctx: AdminSessionContext) {
    const rows = await this.prisma.staffSession.findMany({
      where: { staffAccountId: ctx.staffId, OR: [{ id: ctx.sessionId }, { revokedAt: { not: null } }] },
      orderBy: { createdAt: 'desc' },
      take: ADMIN_POLICY.sessionHistory + 1,
    });
    const current = rows.find((r) => r.id === ctx.sessionId);
    const ended = rows.filter((r) => r.id !== ctx.sessionId).slice(0, ADMIN_POLICY.sessionHistory);
    return [...(current ? [current] : []), ...ended].map((r) => ({
      current: r.id === ctx.sessionId,
      createdAt: utc(r.createdAt),
      endedAt: r.revokedAt ? utc(r.revokedAt) : null,
      endReason: r.revokeReason ?? null,
      ipClass: r.ipClassLabel,
      // The BFF does not forward the browser user agent (by design); nothing is invented.
      userAgentFamily: 'unavailable',
    }));
  }
}
