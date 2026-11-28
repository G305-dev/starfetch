import { Prisma, PrismaClient } from '@prisma/client';
import { lockStaff } from '../core/staff-locks';
import { MfaKeyring, MfaSecretCipher } from '../crypto/mfa-secret.cipher';
import { AdminCliError } from './admin-cli.operations';

/**
 * Hardening T7 (decision H-11, resolves A1-13) — MFA encryption key rotation.
 *
 * Operator-only tooling over a PrismaClient (no HTTP surface):
 *  - mfaKeyUsage: inventory of factor rows per key version (all statuses);
 *  - mfaReencrypt: moves envelopes from an explicit --from key to an explicit
 *    --to key, both of which must be configured; never creates or deletes keys;
 *  - mfaKeyRetirementCheck: the gate before removing a key from the keyring.
 *
 * Re-encryption guarantees (runbook §2):
 *  - same plaintext, fresh IV, AAD (staffId|factorId|keyVersion) re-bound to --to;
 *  - one transaction per row: staff lock (H-02 order), factor row FOR UPDATE,
 *    then a compare-and-swap on the exact old envelope — a concurrent run or a
 *    concurrent factor change makes the CAS miss (skippedConcurrent), so every
 *    row is migrated at most once;
 *  - the factor `version` is NOT changed (storage-only change: sessions and
 *    step-up grants stay valid);
 *  - PENDING, ACTIVE and REVOKED rows are all migrated;
 *  - keyset pagination by id, bounded batches, resumable (progress = keyVersion);
 *  - undecryptable rows are reported by factor id only and left untouched;
 *  - output and audit never contain ciphertext, IVs, tags or key material.
 */

const MAX_BATCH = 500;
const DEFAULT_BATCH = 50;

export interface KeyUsageRow {
  keyVersion: string;
  status: string;
  rows: number;
  configured: boolean;
}

export interface KeyUsageReport {
  current: string;
  usage: KeyUsageRow[];
  /** Rows whose key version is NOT in the keyring (investigate before anything else). */
  rowsOnUnknownKeys: number;
}

export async function mfaKeyUsage(db: PrismaClient, keyring: MfaKeyring): Promise<KeyUsageReport> {
  const groups = await db.staffMfaFactor.groupBy({ by: ['keyVersion', 'status'], _count: { _all: true }, orderBy: [{ keyVersion: 'asc' }, { status: 'asc' }] });
  const usage = groups.map((g) => ({ keyVersion: g.keyVersion, status: String(g.status), rows: g._count._all, configured: keyring.keys.has(g.keyVersion) }));
  return { current: keyring.current, usage, rowsOnUnknownKeys: usage.filter((u) => !u.configured).reduce((n, u) => n + u.rows, 0) };
}

export interface ReencryptInput {
  keyring: MfaKeyring;
  from: string;
  to: string;
  dryRun: boolean;
  batchSize?: number;
  maxBatches?: number;
  operatorLabel: string;
  approvalReference: string;
  now?: Date;
}

export interface ReencryptReport {
  dryRun: boolean;
  from: string;
  to: string;
  batches: number;
  scanned: number;
  migrated: number;
  skippedConcurrent: number;
  /** Factor ids only. */
  failed: string[];
  remainingOnSource: number;
}

function label(name: string, value: string | undefined, min: number, max: number): string {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max) {
    throw new AdminCliError('INVALID_ARGUMENT', `${name} must be ${min}-${max} characters.`);
  }
  return value.trim();
}

function validate(input: ReencryptInput): { batchSize: number; maxBatches: number | null; operator: string; reference: string } {
  const operator = label('operator', input.operatorLabel, 2, 120);
  const reference = label('approval reference', input.approvalReference, 3, 120);
  if (!input.from || !input.to) throw new AdminCliError('INVALID_ARGUMENT', '--from and --to are both required.');
  if (input.from === input.to) throw new AdminCliError('SAME_KEY', '--from and --to must be different keys.');
  for (const k of [input.from, input.to]) {
    if (!input.keyring.keys.has(k)) throw new AdminCliError('KEY_NOT_CONFIGURED', `Key "${k}" is not in ADMIN_MFA_ENCRYPTION_KEYS_JSON.`);
  }
  const batchSize = input.batchSize ?? DEFAULT_BATCH;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH) {
    throw new AdminCliError('INVALID_ARGUMENT', `--batch-size must be an integer from 1 to ${MAX_BATCH}.`);
  }
  const maxBatches = input.maxBatches ?? null;
  if (maxBatches !== null && (!Number.isInteger(maxBatches) || maxBatches < 1)) {
    throw new AdminCliError('INVALID_ARGUMENT', '--max-batches must be a positive integer.');
  }
  return { batchSize, maxBatches, operator, reference };
}

type Row = { id: string; staffAccountId: string; secretCiphertext: string; secretIv: string; secretAuthTag: string; keyVersion: string };

export async function mfaReencrypt(db: PrismaClient, input: ReencryptInput): Promise<ReencryptReport> {
  const { batchSize, maxBatches, operator, reference } = validate(input);
  // Encrypting cipher: `current` = --to, so new envelopes are bound to the destination key.
  const cipher = new MfaSecretCipher({ current: input.to, keys: input.keyring.keys });
  const report: ReencryptReport = { dryRun: input.dryRun, from: input.from, to: input.to, batches: 0, scanned: 0, migrated: 0, skippedConcurrent: 0, failed: [], remainingOnSource: 0 };
  let cursor: string | null = null;

  for (;;) {
    if (maxBatches !== null && report.batches >= maxBatches) break;
    const rows: Row[] = await db.staffMfaFactor.findMany({
      where: { keyVersion: input.from, ...(cursor ? { id: { gt: cursor } } : {}) },
      orderBy: { id: 'asc' },
      take: batchSize,
      select: { id: true, staffAccountId: true, secretCiphertext: true, secretIv: true, secretAuthTag: true, keyVersion: true },
    });
    if (rows.length === 0) break;
    report.batches += 1;
    cursor = rows[rows.length - 1].id;
    const batch = { migrated: 0, skippedConcurrent: 0, failed: [] as string[] };

    for (const row of rows) {
      report.scanned += 1;
      let next;
      try {
        const old = { ciphertext: row.secretCiphertext, iv: row.secretIv, authTag: row.secretAuthTag, keyVersion: row.keyVersion };
        const plain = cipher.decrypt(old, row.staffAccountId, row.id);
        try {
          next = cipher.encrypt(plain, row.staffAccountId, row.id);
        } finally {
          plain.fill(0);
        }
      } catch {
        batch.failed.push(row.id);
        continue;
      }
      if (input.dryRun) continue;
      const swapped = await db.$transaction(async (tx) => {
        await lockStaff(tx, row.staffAccountId);
        await tx.$queryRaw`SELECT "id" FROM "staff_mfa_factors" WHERE "id" = ${row.id}::uuid FOR UPDATE`;
        const r = await tx.staffMfaFactor.updateMany({
          where: { id: row.id, keyVersion: row.keyVersion, secretCiphertext: row.secretCiphertext, secretIv: row.secretIv, secretAuthTag: row.secretAuthTag },
          // Storage-only change: `version` deliberately untouched.
          data: { secretCiphertext: next.ciphertext, secretIv: next.iv, secretAuthTag: next.authTag, keyVersion: next.keyVersion },
        });
        return r.count === 1;
      });
      if (swapped) batch.migrated += 1;
      else batch.skippedConcurrent += 1;
    }

    report.migrated += batch.migrated;
    report.skippedConcurrent += batch.skippedConcurrent;
    report.failed.push(...batch.failed);
    if (!input.dryRun) {
      // One chained CLI event per batch (autocommit = READ COMMITTED, H-01).
      // Detail names avoid the audit redactor's sensitive-name pattern.
      await db.adminAuditEvent.create({
        data: {
          actorKind: 'CLI',
          action: 'STAFF_MFA_SECRETS_REENCRYPTED',
          targetType: 'staff_mfa_factor',
          targetId: null,
          outcome: batch.failed.length > 0 ? 'FAILED' : 'SUCCESS',
          reasonCode: batch.failed.length > 0 ? 'DECRYPT_FAILED' : 'H-11',
          details: {
            source: input.from,
            destination: input.to,
            batch: report.batches,
            scanned: rows.length,
            migrated: batch.migrated,
            skippedConcurrent: batch.skippedConcurrent,
            failedFactorIds: batch.failed,
            operator,
            approvalReference: reference,
          } as Prisma.InputJsonValue,
        },
      });
    }
    if (rows.length < batchSize) break;
  }
  report.remainingOnSource = await db.staffMfaFactor.count({ where: { keyVersion: input.from } });
  return report;
}

export interface RetirementCheck {
  key: string;
  allowed: boolean;
  reason: 'CURRENT_KEY' | 'ROWS_DEPEND_ON_KEY' | null;
  dependentRows: number;
}

/** A key may be removed from the keyring only if it is not current and no row (any status) depends on it. */
export async function mfaKeyRetirementCheck(db: PrismaClient, keyring: MfaKeyring, key: string): Promise<RetirementCheck> {
  if (!key) throw new AdminCliError('INVALID_ARGUMENT', '--key is required.');
  const dependentRows = await db.staffMfaFactor.count({ where: { keyVersion: key } });
  if (key === keyring.current) return { key, allowed: false, reason: 'CURRENT_KEY', dependentRows };
  if (dependentRows > 0) return { key, allowed: false, reason: 'ROWS_DEPEND_ON_KEY', dependentRows };
  return { key, allowed: true, reason: null, dependentRows };
}
