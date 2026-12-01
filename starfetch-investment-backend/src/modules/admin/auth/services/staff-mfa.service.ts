import { Injectable } from '@nestjs/common';
import { Prisma, StaffMfaFactor } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../../infrastructure/database/prisma.service';
import { ADMIN_POLICY, TOTP_PARAMS } from '../../admin.constants';
import { AdminCryptoService } from '../../core/admin-crypto.service';
import { RecoveryCodeHasher } from '../../crypto/recovery-code.hasher';
import { matchTotpStep, newTotpSecret, otpauthUri } from '../../crypto/totp';

type Tx = Prisma.TransactionClient;

export interface ProvisioningPayload {
  enrolmentId: string;
  otpauthUri: string;
  issuer: string;
  accountLabel: string;
  digits: number;
  period: number;
  algorithm: string;
}

/**
 * TOTP factors and recovery codes (A1 items 6 and 11).
 *
 * Single-step use is enforced in SQL: a code is accepted only if its step is
 * strictly greater than lastUsedStep, via a conditional UPDATE. Enrolment
 * confirmation records its step too, so the confirmation code cannot be
 * replayed for login — the user must wait for the NEXT code (documented for
 * the frontend as "new code required").
 */
@Injectable()
export class StaffMfaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: AdminCryptoService,
  ) {}

  /** Creates a PENDING TOTP factor (replacing any other PENDING one). The secret is returned once. */
  async createPendingFactor(tx: Tx, staffId: string, accountLabel: string, now: Date): Promise<ProvisioningPayload> {
    await tx.staffMfaFactor.updateMany({
      where: { staffAccountId: staffId, status: 'PENDING' },
      data: { status: 'REVOKED', revokedAt: now, version: { increment: 1 } }, // H-10: every status change bumps the factor version
    });
    const factorId = randomUUID();
    const secret = newTotpSecret();
    try {
      const enc = this.crypto.cipher.encrypt(secret, staffId, factorId);
      await tx.staffMfaFactor.create({
        data: {
          id: factorId,
          staffAccountId: staffId,
          type: 'TOTP',
          status: 'PENDING',
          secretCiphertext: enc.ciphertext,
          secretIv: enc.iv,
          secretAuthTag: enc.authTag,
          keyVersion: enc.keyVersion,
          createdAt: now,
        },
      });
      return {
        enrolmentId: factorId,
        otpauthUri: otpauthUri(secret, accountLabel),
        issuer: TOTP_PARAMS.issuer,
        accountLabel,
        digits: TOTP_PARAMS.digits,
        period: TOTP_PARAMS.periodSeconds,
        algorithm: TOTP_PARAMS.algorithm,
      };
    } finally {
      secret.fill(0);
    }
  }

  /** Returns the matching step or null. Never consumes anything by itself. */
  matchCode(factor: StaffMfaFactor, code: string, atMs: number): bigint | null {
    let secret: Buffer | null = null;
    try {
      secret = this.crypto.cipher.decrypt(
        { ciphertext: factor.secretCiphertext, iv: factor.secretIv, authTag: factor.secretAuthTag, keyVersion: factor.keyVersion },
        factor.staffAccountId,
        factor.id,
      );
      return matchTotpStep(secret, code, atMs);
    } catch {
      return null;
    } finally {
      secret?.fill(0);
    }
  }

  /** Atomic single-step use: true only for the first use of a step greater than any used before. */
  async consumeStep(tx: Tx, factorId: string, step: bigint, statuses: Array<'PENDING' | 'ACTIVE'>): Promise<boolean> {
    const r = await tx.staffMfaFactor.updateMany({
      where: { id: factorId, status: { in: statuses }, lastUsedStep: { lt: step } },
      data: { lastUsedStep: step },
    });
    return r.count === 1;
  }

  activeFactor(staffId: string, tx: Tx | PrismaService = this.prisma) {
    return tx.staffMfaFactor.findFirst({ where: { staffAccountId: staffId, status: 'ACTIVE', type: 'TOTP' } });
  }

  /** Invalidates the previous batch and returns 10 new codes (formatted, shown once). */
  async issueRecoveryCodes(tx: Tx, staffId: string, now: Date): Promise<string[]> {
    await tx.staffRecoveryCode.updateMany({
      where: { staffAccountId: staffId, usedAt: null, invalidatedAt: null },
      data: { invalidatedAt: now },
    });
    const batchId = randomUUID();
    const codes: string[] = [];
    const seen = new Set<string>();
    while (codes.length < ADMIN_POLICY.recoveryCodeCount) {
      const c = RecoveryCodeHasher.generateCode();
      if (seen.has(c)) continue;
      seen.add(c);
      codes.push(c);
    }
    await tx.staffRecoveryCode.createMany({
      data: codes.map((c) => ({
        staffAccountId: staffId,
        batchId,
        codeHmac: this.crypto.hasher.hashRecoveryCode(staffId, c),
        createdAt: now,
      })),
    });
    return codes.map((c) => RecoveryCodeHasher.format(c));
  }

  /** Atomically consumes one unused code of the current batch. Returns its id, or null. */
  async consumeRecoveryCode(tx: Tx, staffId: string, code: string, now: Date): Promise<string | null> {
    const hmac = this.crypto.hasher.hashRecoveryCode(staffId, code);
    const row = await tx.staffRecoveryCode.findUnique({ where: { codeHmac: hmac }, select: { id: true, staffAccountId: true } });
    if (!row || row.staffAccountId !== staffId) return null;
    const r = await tx.staffRecoveryCode.updateMany({
      where: { id: row.id, usedAt: null, invalidatedAt: null },
      data: { usedAt: now },
    });
    return r.count === 1 ? row.id : null;
  }

  remainingRecoveryCodes(staffId: string): Promise<number> {
    return this.prisma.staffRecoveryCode.count({ where: { staffAccountId: staffId, usedAt: null, invalidatedAt: null } });
  }
}
