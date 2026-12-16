/**
 * Phase A4/A5 — service plumbing shared by the products/investments and finance services: direct-write idempotency
 * (Idempotency-Key replay through the audit chain, the A3 pattern), the per-key advisory lock, lifecycle history from the
 * audit chain, availability (AvailableAction + StepUpBinding) and the mapping of database refusals on direct writes.
 */
import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { ADMIN_ERROR, adminError, validationFailed } from '../core/admin-errors';
import { isTransactionConflict, asConflict } from '../core/staff-locks';
import { availableAction, AvailableAction, isoTs, isUniqueViolation, mapDbRefusal, sha256, stepUpBinding, Tx } from './a4a5-common';
import { A4A5_APPROVAL_ACTIONS, A4A5ApprovalAction, Blocker, BLOCKERS } from './a4a5.constants';
import { A4A5Approvals } from './a4a5.handler';

export const keyDigest = (key: string) => sha256(key);

/** Serialises concurrent direct writes with the same Idempotency-Key of the same staff member (transaction-scoped). */
export async function lockIdempotencyKey(tx: Tx, staffId: string, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`a4a5-idem:${staffId}:${key}`}, 0))`;
}

/**
 * Prior direct write with this key (same staff member, one of `actions`): same target kind + same body digest → its
 * target id (replay); a different body → 422 IDEMPOTENCY_KEY_REUSED; none → null.
 */
export async function findDirectReplay(db: Tx | PrismaService, staffId: string, key: string, actions: readonly string[], bodyDigest: string, targetId?: string): Promise<string | null> {
  const prior = await db.adminAuditEvent.findFirst({
    where: { actorStaffId: staffId, action: { in: [...actions] }, details: { path: ['requestDigest'], equals: keyDigest(key) } },
    select: { targetId: true, details: true },
  });
  if (!prior) return null;
  const d = (prior.details ?? {}) as Record<string, unknown>;
  if (d.bodyDigest !== bodyDigest || !prior.targetId || (targetId !== undefined && prior.targetId !== targetId)) {
    throw adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request.');
  }
  return prior.targetId;
}

/** Maps a failure of a direct-write transaction: DB refusals → 422 ACTION_BLOCKED, conflicts → 409, else rethrow. */
export function mapDirectWriteError(e: unknown, fallback: Blocker): never {
  if (e instanceof Error && 'getStatus' in e) throw e; // HttpException from inside the transaction
  if (isTransactionConflict(e)) asConflict(e);
  if (isUniqueViolation(e)) throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.CONFLICT, 'A concurrent change was detected. Reload and try again.');
  return mapDbRefusal(e, fallback);
}

export interface HistoryEvent {
  occurredAt: string;
  event: string;
  approvalRequestId: string | null;
  fromStatus: string | null;
  toStatus: string | null;
}

/** Immutable lifecycle events of a target from the audit chain, oldest first (max 50). */
export async function historyOf(db: PrismaService, targetType: string, targetId: string, actions: readonly string[]): Promise<HistoryEvent[]> {
  const rows = await db.adminAuditEvent.findMany({
    where: { targetType, targetId, action: { in: [...actions] }, outcome: 'SUCCESS' },
    orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    take: 50,
    select: { occurredAt: true, action: true, details: true },
  });
  return rows.map((r) => {
    const d = (r.details ?? {}) as Record<string, unknown>;
    return {
      occurredAt: isoTs(r.occurredAt)!,
      event: r.action,
      approvalRequestId: typeof d.approvalRequestId === 'string' ? d.approvalRequestId : null,
      fromStatus: typeof d.fromStatus === 'string' ? d.fromStatus : null,
      toStatus: typeof d.toStatus === 'string' ? d.toStatus : null,
    };
  });
}

export async function pendingRequests(db: PrismaService, targetType: string, targetId: string) {
  return db.adminApprovalRequest.findMany({ where: { status: 'PENDING', targetType, targetId }, select: { id: true, action: true } });
}

/**
 * availableActions + stepUp of a target: the SAME blockers the request and the approval use (handler.blockersFor in
 * availability mode), the feature gate, the viewer's maker permission and any PENDING request. `applicable(action)` =
 * the step applies to the target's current state (otherwise UNAVAILABLE, no blockers).
 */
export async function actionsFor(
  handler: A4A5Approvals,
  db: PrismaService,
  o: { actions: readonly A4A5ApprovalAction[]; targetType: string; targetId: string; version: number; perms: readonly string[]; applicable: (a: A4A5ApprovalAction) => boolean; now: Date },
): Promise<{ availableActions: Record<string, AvailableAction>; stepUp: Record<string, ReturnType<typeof stepUpBinding>> }> {
  const pending = await pendingRequests(db, o.targetType, o.targetId);
  const availableActions: Record<string, AvailableAction> = {};
  const stepUp: Record<string, ReturnType<typeof stepUpBinding>> = {};
  for (const a of o.actions) {
    const enabled = handler.actionEnabled(a);
    const applicable = o.applicable(a);
    const blockers = enabled && applicable ? await handler.blockersFor(db as unknown as Tx, a, o.targetId, null, o.now) : [];
    availableActions[a] = availableAction(a, { enabled, perms: o.perms, blockers, pending, applicable });
    stepUp[a] = stepUpBinding(a, A4A5_APPROVAL_ACTIONS[a].targetType, o.targetId, o.version);
  }
  return { availableActions, stepUp };
}

/** A direct (non-approval) action button (e.g. EDIT_DRAFT). */
export function directAction(o: { enabled: boolean; permission: string; perms: readonly string[]; blockers: Blocker[]; applicable: boolean }): AvailableAction {
  if (!o.enabled) return { state: 'UNAVAILABLE', requiredPermission: o.permission, blockers: [BLOCKERS.FEATURE_DEPENDENCY_UNAVAILABLE] };
  if (!o.applicable) return { state: 'UNAVAILABLE', requiredPermission: o.permission, blockers: [] };
  if (!o.perms.includes(o.permission)) return { state: 'DENIED', requiredPermission: o.permission, blockers: [] };
  if (o.blockers.length) return { state: 'BLOCKED', requiredPermission: o.permission, blockers: [...new Set(o.blockers)] };
  return { state: 'AVAILABLE', requiredPermission: o.permission, blockers: [] };
}

/** Optional query values. */
export function optEnum<T extends string>(v: string | undefined, allowed: readonly T[], field: string): T | undefined {
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw validationFailed(`${field} must be one of ${allowed.join(', ')}.`);
  return v as T;
}

export function optUuid(v: string | undefined, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw validationFailed(`${field} must be a UUID.`);
  return v.toLowerCase();
}

export function optDate(v: string | undefined, field: string): Date | undefined {
  if (v === undefined) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw validationFailed(`${field} must be a date (YYYY-MM-DD).`);
  const d = new Date(`${v}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw validationFailed(`${field} is not a valid date.`);
  return d;
}

export function optCurrency(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (!/^[A-Z]{3}$/.test(v)) throw validationFailed('currency must be a 3-letter ISO code.');
  return v;
}

export function optSearch(v: string | undefined): string | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  if (t.length < 2 || t.length > 80) throw validationFailed('q must be 2–80 characters.');
  return t;
}

export const DAY_MS = 86_400_000;
export type Where<T> = T;
export type JsonPayload = Prisma.InputJsonValue;
