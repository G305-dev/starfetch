/**
 * Phase A7 — shared plumbing: claim builders (exactly the columns ADMIN_A7_AUTHZ_GUARDS.sql binds; derived hashes are
 * never claimed), error helpers, database-refusal mapping, references and view helpers.
 */
import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { ClaimJson, ClaimValue, ts } from '../authz/authz-evidence';
import { ADMIN_ERROR, adminError } from '../core/admin-errors';
import { isTransactionConflict, asConflict } from '../core/staff-locks';
import { PreconditionFailed } from '../governance/governance-executor';
import { A7_BLOCKERS, A7_LIMITS, A7Blocker } from './a7.constants';
import { validationFailed } from '../core/admin-errors';

export type Tx = Prisma.TransactionClient;
type Row = Record<string, unknown>;

const json = (v: unknown) => v as { [key: string]: ClaimJson };

export function templateClaims(t: Row): Record<string, ClaimValue> {
  return {
    templateKey: t.templateKey as string,
    name: t.name as string,
    category: t.category as string,
    audience: t.audience as string,
    eventType: (t.eventType as string | null) ?? null,
    status: t.status as string,
    activeVersionId: (t.activeVersionId as string | null) ?? null,
    version: t.version as number,
    createdByStaffId: (t.createdByStaffId as string | null) ?? null,
  };
}

export function templateVersionClaims(v: Row): Record<string, ClaimValue> {
  return {
    templateId: v.templateId as string,
    versionNo: v.versionNo as number,
    status: v.status as string,
    channels: v.channels as string[],
    subject: (v.subject as string | null) ?? null,
    bodyText: (v.bodyText as string | null) ?? null,
    inAppTitle: v.inAppTitle as string,
    inAppBody: v.inAppBody as string,
    ctaUrl: (v.ctaUrl as string | null) ?? null,
    variables: v.variables as string[],
    createdByStaffId: (v.createdByStaffId as string | null) ?? null,
    approvalRequestId: (v.approvalRequestId as string | null) ?? null,
    approvedByStaffId: (v.approvedByStaffId as string | null) ?? null,
    approvedAt: ts(v.approvedAt as Date | null),
  };
}

export function requestClaims(r: Row): Record<string, ClaimValue> {
  return {
    kind: r.kind as string,
    reference: r.reference as string,
    name: r.name as string,
    objective: (r.objective as string | null) ?? null,
    status: r.status as string,
    currentVersionId: (r.currentVersionId as string | null) ?? null,
    version: r.version as number,
    createdByStaffId: r.createdByStaffId as string,
    approvalRequestId: (r.approvalRequestId as string | null) ?? null,
    approvedVersionId: (r.approvedVersionId as string | null) ?? null,
    approvedBindingHash: (r.approvedBindingHash as string | null) ?? null,
    approvedAt: ts(r.approvedAt as Date | null),
    publishedAt: ts(r.publishedAt as Date | null),
    publishedByStaffId: (r.publishedByStaffId as string | null) ?? null,
    scheduledFor: ts(r.scheduledFor as Date | null),
    cancelledAt: ts(r.cancelledAt as Date | null),
    cancelledByStaffId: (r.cancelledByStaffId as string | null) ?? null,
    cancelReason: (r.cancelReason as string | null) ?? null,
  };
}

export function requestVersionClaims(v: Row): Record<string, ClaimValue> {
  return {
    requestId: v.requestId as string,
    versionNo: v.versionNo as number,
    templateVersionId: v.templateVersionId as string,
    contentHash: v.contentHash as string,
    purpose: v.purpose as string,
    productId: (v.productId as string | null) ?? null,
    variables: json(v.variables),
    audience: json(v.audience),
    channels: v.channels as string[],
    scheduledFor: ts(v.scheduledFor as Date | null),
    createdByStaffId: v.createdByStaffId as string,
  };
}

export function settingsClaims(s: Row): Record<string, ClaimValue> {
  return {
    versionNo: s.versionNo as number,
    settings: json(s.settings),
    approvalRequestId: s.approvalRequestId as string,
    requestedByStaffId: s.requestedByStaffId as string,
    approvedByStaffId: s.approvedByStaffId as string,
  };
}

export function eventClaims(e: Row): Record<string, ClaimValue> {
  return {
    eventType: e.eventType as string,
    sourceType: e.sourceType as string,
    sourceId: e.sourceId as string,
    audience: e.audience as string,
    approvalRequestId: (e.approvalRequestId as string | null) ?? null,
    dedupeKey: e.dedupeKey as string,
    data: json(e.data),
    recipientCount: e.recipientCount as number,
    occurredAt: ts(e.occurredAt as Date),
  };
}

// ── Errors ──────────────────────────────────────────────────────────────────

export const A7_ERROR = { ACTION_BLOCKED: 'ACTION_BLOCKED' } as const;

export function a7Blocked(blockers: A7Blocker[], message = 'This action is blocked.'): PreconditionFailed {
  const list = [...new Set(blockers)];
  return new PreconditionFailed(A7_ERROR.ACTION_BLOCKED, HttpStatus.UNPROCESSABLE_ENTITY, message, { blockers: list }, list[0]);
}

export function a7BlockedError(blockers: A7Blocker[], message = 'This action is blocked.') {
  const list = [...new Set(blockers)];
  return adminError(HttpStatus.UNPROCESSABLE_ENTITY, A7_ERROR.ACTION_BLOCKED, message, { blockers: list });
}

const A7_BLOCKER_CODES = new Set<string>(Object.values(A7_BLOCKERS));

/** Direct-write failure mapping: HttpException passthrough, conflicts → 409, DB integrity refusals → 422 with a blocker. */
export function mapA7WriteError(e: unknown, fallback: A7Blocker): never {
  if (e instanceof Error && 'getStatus' in e) throw e;
  if (e instanceof PreconditionFailed) throw adminError(e.status, e.code, e.message, e.context);
  if (isTransactionConflict(e)) asConflict(e);
  const msg = e instanceof Error ? e.message : '';
  if (/\b23505\b|duplicate key value violates unique constraint/.test(msg) || (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) {
    throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.CONFLICT, 'A concurrent change was detected. Reload and try again.');
  }
  const meta = e instanceof Prisma.PrismaClientKnownRequestError ? ((e.meta as { code?: string } | undefined)?.code ?? '') : '';
  const integrity = /\b(23514|55000)\b/.test(meta) || /\b(23514|55000)\b/.test(msg) || /check constraint|violates check/i.test(msg);
  if (!integrity) throw e;
  const m = /([A-Z][A-Z_]{3,}):/.exec(msg);
  const code = m && A7_BLOCKER_CODES.has(m[1]) ? (m[1] as A7Blocker) : fallback;
  throw a7BlockedError([code], 'The database refused this change.');
}

// ── References / parsing ────────────────────────────────────────────────────

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function newA7Reference(prefix: 'SFN' | 'SFC'): string {
  let s = '';
  for (let i = 0; i < 10; i += 1) s += CROCKFORD[randomInt(32)];
  return `${prefix}-${s}`;
}

export function a7PageOf(q: Record<string, string | undefined>, max: number = A7_LIMITS.pageSizeMax): { page: number; pageSize: number } {
  const page = q.page === undefined ? 1 : Number(q.page);
  const pageSize = q.pageSize === undefined ? Math.min(A7_LIMITS.pageSizeDefault, max) : Number(q.pageSize);
  if (!Number.isInteger(page) || page < 1 || page > 100000) throw validationFailed('page must be a positive integer.');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > max) throw validationFailed(`pageSize must be 1–${max}.`);
  return { page, pageSize };
}

export function nameOf(v: unknown, field = 'name'): string {
  if (typeof v !== 'string') throw validationFailed(`${field} is required.`);
  const t = v.trim();
  if (t.length < A7_LIMITS.nameMin || t.length > A7_LIMITS.nameMax || [...t].some((ch) => ch.charCodeAt(0) < 0x20)) throw validationFailed(`${field} must be ${A7_LIMITS.nameMin}–${A7_LIMITS.nameMax} characters on one line.`);
  return t;
}

export function purposeOf(v: unknown): string {
  if (typeof v !== 'string') throw validationFailed('purpose is required.');
  const t = v.trim();
  if (t.length < A7_LIMITS.purposeMin || t.length > A7_LIMITS.purposeMax) throw validationFailed(`purpose must be ${A7_LIMITS.purposeMin}–${A7_LIMITS.purposeMax} characters.`);
  return t;
}

export const isoTs = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
