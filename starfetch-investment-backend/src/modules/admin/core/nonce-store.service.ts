import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { ADMIN_POLICY } from '../admin.constants';
import { ADMIN_CLOCK, AdminClock, addSeconds } from './admin-clock';

export type NonceOutcome = 'accepted' | 'replay' | 'unavailable';

/**
 * PostgreSQL-only nonce store for the BFF signature (A1 amendment to item 3).
 *
 * - Called ONLY after the signature and timestamp verified, so unauthenticated
 *   traffic cannot write rows.
 * - UNIQUE (keyId, nonce): the INSERT itself is the atomic replay check.
 * - Retention = request timestamp + window (60 s) + margin (300 s). A nonce is
 *   never purged while its timestamp could still pass the ±60 s check.
 * - Any database error → 'unavailable' → the request is rejected (503).
 *   There is no Redis or in-memory fallback.
 */
@Injectable()
export class AdminNonceStore {
  private readonly logger = new Logger('AdminNonceStore');
  private lastPurgeMs = 0;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  static retentionUntil(requestTimestamp: Date): Date {
    return addSeconds(requestTimestamp, ADMIN_POLICY.hmacWindowSeconds + ADMIN_POLICY.nonceRetentionMarginSeconds);
  }

  async consume(keyId: string, nonce: string, requestTimestamp: Date): Promise<NonceOutcome> {
    try {
      // INSERT … ON CONFLICT DO NOTHING: atomic; 0 rows inserted ⇔ replay.
      const r = await this.prisma.adminServiceNonce.createMany({
        data: [{ keyId, nonce, requestTimestamp, expiresAt: AdminNonceStore.retentionUntil(requestTimestamp) }],
        skipDuplicates: true,
      });
      if (r.count !== 1) return 'replay';
    } catch {
      this.logger.warn('Admin nonce store unavailable; rejecting request.');
      return 'unavailable';
    }
    await this.purgeExpired();
    return 'accepted';
  }

  /** Opportunistic purge, at most once a minute per instance. Never affects the verdict. */
  private async purgeExpired(): Promise<void> {
    const now = this.clock.now();
    if (now.getTime() - this.lastPurgeMs < 60_000) return;
    this.lastPurgeMs = now.getTime();
    try {
      await this.prisma.adminServiceNonce.deleteMany({ where: { expiresAt: { lt: now } } });
    } catch {
      /* purge is best-effort */
    }
  }
}
