import { Prisma } from '@prisma/client';
import { conflict } from './admin-errors';

type Tx = Prisma.TransactionClient;

/**
 * Admin transaction discipline (hardening H-01, H-02, H-03).
 *
 * ISOLATION — every admin transaction runs at the PostgreSQL default, READ
 * COMMITTED. The audit-chain trigger reads the chain head AFTER taking its
 * advisory lock; under REPEATABLE READ / SERIALIZABLE the snapshot predates
 * the lock and two writers could compute the same sequence (found by K-07).
 * The trigger therefore refuses any other isolation level. Never pass an
 * `isolationLevel` option to an admin `$transaction`.
 *
 * LOCK ORDER — a transaction that changes security state of a staff member
 * takes its locks in this order and only in this order:
 *   0. advisory locks, if any      — `advisoryXactLock` (H-04)
 *   1. the staff row               — `lockStaff` (or `lockStaffSet`, id order)
 *   2. sessions
 *   3. auth challenges
 *   4. MFA factors
 *   5. recovery codes / step-up grants / password resets / invitations
 *   6. the audit-chain advisory lock (taken implicitly by the audit INSERT,
 *      which is therefore always the LAST statement of the transaction).
 * Every state check that matters (status, lock, restriction, version) is
 * repeated after `lockStaff`, inside the transaction.
 *
 * CONFLICTS — there is no automatic retry. A serialization failure, deadlock
 * or lock timeout is reported as 409 `CONFLICT` (`asConflict`).
 */

export interface LockedStaff {
  id: string;
  email: string;
  normalizedEmail: string;
  status: string;
  version: number;
  lockedUntil: Date | null;
  recoveryReviewRequiredAt: Date | null;
  recoveryReviewAuthorizationId: string | null;
}

const LOCK_COLUMNS = Prisma.sql`"id", "email", "normalizedEmail", "status", "version", "lockedUntil",
  "recoveryReviewRequiredAt", "recoveryReviewAuthorizationId"`;

/** Step 1 of the lock order: the staff row, FOR UPDATE. Returns null if absent. */
export async function lockStaff(tx: Tx, staffId: string): Promise<LockedStaff | null> {
  const rows = await tx.$queryRaw<LockedStaff[]>`
    SELECT ${LOCK_COLUMNS} FROM "staff_accounts" WHERE "id" = ${staffId}::uuid FOR UPDATE`;
  return rows[0] ?? null;
}

/**
 * The only multi-row staff lock (H-03): locks every listed staff row in id
 * order, so two concurrent multi-row lockers can never deadlock.
 */
export async function lockStaffSet(tx: Tx, staffIds: readonly string[]): Promise<LockedStaff[]> {
  const ids = [...new Set(staffIds)].sort();
  if (ids.length === 0) return [];
  return tx.$queryRaw<LockedStaff[]>`
    SELECT ${LOCK_COLUMNS} FROM "staff_accounts"
     WHERE "id" IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))})
     ORDER BY "id" FOR UPDATE`;
}

/**
 * Transaction-scoped advisory locks (hardening H-04). Always taken BEFORE any
 * staff row lock, and released at commit/rollback. Unique indexes remain the
 * backstop.
 *  - bootstrap: CLI bootstrap / bootstrap-reissue, and enrolment completion of a
 *    bootstrap identity (so the "both identities ACTIVE → COMPLETED" check
 *    cannot be missed by two concurrent completions under READ COMMITTED).
 *  - roleDefinitions: CLI approve-super-admin-definition.
 */
export const ADMIN_ADVISORY_LOCKS = {
  bootstrap: 'starfetch.admin.bootstrap',
  roleDefinitions: 'starfetch.admin.role-definitions',
} as const;

export async function advisoryXactLock(tx: Tx, name: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${name}))::text AS locked`;
}

/** True when the account currently carries the A1 recovery restriction (H-07). */
export function isRecoveryRestricted(staff: { recoveryReviewRequiredAt: Date | null }): boolean {
  return staff.recoveryReviewRequiredAt !== null;
}

const CONFLICT_SQLSTATES = new Set(['40001', '40P01', '55P03']);

/** Serialization failure, deadlock or lock-not-available, from Prisma or the driver. */
export function isTransactionConflict(e: unknown): boolean {
  if (e instanceof Prisma.PrismaClientKnownRequestError) {
    if (e.code === 'P2034') return true;
    const meta = e.meta as { code?: string } | undefined;
    if (meta?.code && CONFLICT_SQLSTATES.has(meta.code)) return true;
  }
  const msg = e instanceof Error ? e.message : '';
  return /\b(40001|40P01|55P03)\b|could not serialize access|deadlock detected/.test(msg);
}

/** Maps a transaction conflict to 409 CONFLICT; rethrows anything else unchanged. */
export function asConflict(e: unknown): never {
  if (isTransactionConflict(e)) throw conflict();
  throw e;
}
