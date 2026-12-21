/**
 * Phases A8 / A9 — shared plumbing: feature guards, claim builders (exactly the columns ADMIN_A8A9_AUTHZ_GUARDS.sql
 * binds), errors, paging, availability and the CSV writer used by the export worker.
 */
import { CanActivate, HttpStatus, Injectable, Type } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { ClaimJson, ClaimValue, ts } from '../authz/authz-evidence';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_ERROR, adminError, validationFailed } from '../core/admin-errors';
import { isTransactionConflict, asConflict } from '../core/staff-locks';
import { PreconditionFailed } from '../governance/governance-executor';
import { A8A9_APPROVAL_ACTIONS, A8A9_BLOCKERS, A8A9_FLAGS, A8A9_LIMITS, A8A9ApprovalAction, A8A9Blocker, A8A9Feature, D35_SUPPORT_INTAKE_APPROVED } from './a8a9.constants';

export type Tx = Prisma.TransactionClient;
type Row = Record<string, unknown>;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isoTs = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
export const floorMs = (d: Date): Date => new Date(Math.floor(d.getTime()));
export const sha256Hex = (b: string | Buffer): string => createHash('sha256').update(b).digest('hex');
export const etagOf = (version: number): string => `"${version}"`;

// ── Feature gates ───────────────────────────────────────────────────────────

/** The 503 every gated route answers while its gate is off: FEATURE_UNAVAILABLE {feature, blockers}. "Unavailable" dominates "denied". */
export function a8a9Unavailable(feature: A8A9Feature, blockers: A8A9Blocker[] = [A8A9_BLOCKERS.FEATURE_OFF]) {
  return adminError(HttpStatus.SERVICE_UNAVAILABLE, ADMIN_ERROR.FEATURE_UNAVAILABLE, 'This feature is not available.', { feature, blockers });
}

export function assertA8A9(config: AdminConfigService, feature: A8A9Feature): void {
  if (feature === 'SUPPORT_MANUAL_INTAKE' && !D35_SUPPORT_INTAKE_APPROVED) throw a8a9Unavailable(feature, [A8A9_BLOCKERS.D35_INTAKE_NOT_APPROVED]);
  if (!config.a8a9Enabled(feature)) throw a8a9Unavailable(feature);
}

/** Marker read by the parity spec: the guard's feature (rendered `A8A9FeatureGuard(<feature>)`). */
export const A8A9_GUARD_FEATURE = Symbol('A8A9_GUARD_FEATURE');

function featureGuard(feature: A8A9Feature): Type<CanActivate> {
  @Injectable()
  class G implements CanActivate {
    static readonly [A8A9_GUARD_FEATURE] = feature;
    constructor(readonly config: AdminConfigService) {}
    canActivate(): boolean {
      assertA8A9(this.config, feature);
      return true;
    }
  }
  Object.defineProperty(G, 'name', { value: `A8A9${feature.toLowerCase().replace(/(^|_)([a-z])/g, (_m, _u, c: string) => c.toUpperCase())}FeatureGuard` });
  return G;
}

export const A8A9_FEATURE_GUARDS = Object.fromEntries((Object.keys(A8A9_FLAGS) as A8A9Feature[]).map((f) => [f, featureGuard(f)])) as Record<A8A9Feature, Type<CanActivate>>;

// ── Errors ──────────────────────────────────────────────────────────────────

export const A8A9_ERROR = { ACTION_BLOCKED: 'ACTION_BLOCKED' } as const;

export function a8a9Blocked(blockers: A8A9Blocker[], message = 'This action is blocked.'): PreconditionFailed {
  const list = [...new Set(blockers)];
  return new PreconditionFailed(A8A9_ERROR.ACTION_BLOCKED, HttpStatus.UNPROCESSABLE_ENTITY, message, { blockers: list }, list[0]);
}

export function a8a9BlockedError(blockers: A8A9Blocker[], message = 'This action is blocked.', status: number = HttpStatus.UNPROCESSABLE_ENTITY) {
  const list = [...new Set(blockers)];
  return adminError(status, status === HttpStatus.CONFLICT ? ADMIN_ERROR.CONFLICT : A8A9_ERROR.ACTION_BLOCKED, message, { blockers: list });
}

const BLOCKER_CODES = new Set<string>(Object.values(A8A9_BLOCKERS));

/** Direct-write failure mapping: HttpException passthrough, conflicts → 409, DB integrity refusals → 422 (or 409) with a blocker. */
export function mapA8A9WriteError(e: unknown, fallback: A8A9Blocker): never {
  if (e instanceof Error && 'getStatus' in e) throw e;
  if (e instanceof PreconditionFailed) throw adminError(e.status, e.code, e.message, e.context);
  if (isTransactionConflict(e)) asConflict(e);
  const msg = e instanceof Error ? e.message : '';
  if (/\b23505\b|duplicate key value violates unique constraint/.test(msg) || (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) {
    throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.CONFLICT, 'A concurrent change was detected. Reload and try again.');
  }
  const meta = e instanceof Prisma.PrismaClientKnownRequestError ? ((e.meta as { code?: string } | undefined)?.code ?? '') : '';
  const integrity = /\b(23514|55000|42501)\b/.test(meta) || /\b(23514|55000|42501)\b/.test(msg) || /check constraint|violates check/i.test(msg);
  if (!integrity || /AUTHZ_|AUTHZ_BOUNDARY/.test(msg)) throw e;
  const m = /([A-Z][A-Z0-9_]{3,}):/.exec(msg);
  const code = m && BLOCKER_CODES.has(m[1]) ? (m[1] as A8A9Blocker) : fallback;
  if (code === 'GRANT_EXPIRED' || code === 'GRANT_ALREADY_REDEEMED') throw a8a9BlockedError([code], 'The database refused this change.', HttpStatus.CONFLICT);
  throw a8a9BlockedError([code], 'The database refused this change.');
}

// ── Request parsing ─────────────────────────────────────────────────────────

export function pageOf(q: Record<string, string | undefined>): { page: number; pageSize: number } {
  const page = q.page === undefined ? 1 : Number(q.page);
  const pageSize = q.pageSize === undefined ? A8A9_LIMITS.pageSizeDefault : Number(q.pageSize);
  if (!Number.isInteger(page) || page < 1 || page > 100000) throw validationFailed('page must be a positive integer.');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > A8A9_LIMITS.pageSizeMax) throw validationFailed(`pageSize must be 1–${A8A9_LIMITS.pageSizeMax}.`);
  return { page, pageSize };
}

export function oneOf<T extends string>(v: string | undefined, allowed: readonly T[], field: string): T | undefined {
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw validationFailed(`${field} must be one of ${allowed.join(', ')}.`);
  return v as T;
}

export function textOf(v: unknown, field: string, max: number, min = 1): string {
  if (typeof v !== 'string') throw validationFailed(`${field} is required.`);
  const t = v.trim();
  if (t.length < min || t.length > max) throw validationFailed(`${field} must be ${min}–${max} characters.`);
  if ([...t].some((ch) => { const c = ch.charCodeAt(0); return c < 0x20 && c !== 0x0a && c !== 0x0d && c !== 0x09; })) throw validationFailed(`${field} contains control characters.`);
  return t;
}

/** YYYY-MM-DD (UTC calendar date). */
export function dateOf(v: unknown, field: string): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) {
    throw validationFailed(`${field} must be a date (YYYY-MM-DD).`);
  }
  return v;
}

export const dayStart = (d: string): Date => new Date(`${d}T00:00:00.000Z`);
/** Days in [from, to) — `to` is EXCLUSIVE (contract ReportExportParameters / AuditExportParameters). */
export const rangeDays = (from: string, to: string): number => Math.round((dayStart(to).getTime() - dayStart(from).getTime()) / 86_400_000);

// ── Availability (contract A8A9AvailableAction) ─────────────────────────────

export type ActionState = 'AVAILABLE' | 'DENIED' | 'BLOCKED' | 'PENDING_APPROVAL' | 'UNAVAILABLE';
export interface StepUpBinding {
  operation: string;
  targetType: string;
  targetId: string;
  targetVersion: number;
}
export interface A8A9AvailableAction {
  state: ActionState;
  requiredPermission: string | null;
  checkerPermission: string | null;
  approvalRequestId: string | null;
  stepUp: StepUpBinding | null;
  blockers: A8A9Blocker[];
}

/** Precedence: UNAVAILABLE > PENDING_APPROVAL > DENIED > BLOCKED > AVAILABLE. */
export function available(o: {
  enabled: boolean;
  unavailableBlockers?: A8A9Blocker[];
  permission: string;
  perms: readonly string[];
  checkerPermission?: string | null;
  pendingId?: string | null;
  blockers?: A8A9Blocker[];
  stepUp?: StepUpBinding | null;
}): A8A9AvailableAction {
  const base = { requiredPermission: o.permission, checkerPermission: o.checkerPermission ?? null, approvalRequestId: null, stepUp: null as StepUpBinding | null };
  if (!o.enabled) return { ...base, state: 'UNAVAILABLE', blockers: o.unavailableBlockers ?? [A8A9_BLOCKERS.FEATURE_OFF] };
  if (o.pendingId) return { ...base, state: 'PENDING_APPROVAL', approvalRequestId: o.pendingId, blockers: [] };
  if (!o.perms.includes(o.permission)) return { ...base, state: 'DENIED', blockers: [] };
  const list = [...new Set(o.blockers ?? [])];
  if (list.length) return { ...base, state: 'BLOCKED', blockers: list };
  return { ...base, state: 'AVAILABLE', stepUp: o.stepUp ?? null, blockers: [] };
}

export function makerAvailable(action: A8A9ApprovalAction, o: { enabled: boolean; perms: readonly string[]; pendingId?: string | null; blockers?: A8A9Blocker[]; targetId: string; targetVersion: number }) {
  const spec = A8A9_APPROVAL_ACTIONS[action];
  return available({
    enabled: o.enabled,
    permission: spec.maker,
    perms: o.perms,
    checkerPermission: spec.checker,
    pendingId: o.pendingId,
    blockers: o.blockers,
    stepUp: { operation: `governance.request.${action}`, targetType: spec.targetType, targetId: o.targetId, targetVersion: o.targetVersion },
  });
}

// ── Claim builders (ADMIN_A8A9_AUTHZ_GUARDS.sql) ────────────────────────────

const json = (v: unknown) => v as { [key: string]: ClaimJson };

export function grantInsertClaims(g: Row): Record<string, ClaimValue> {
  return {
    documentFamily: g.documentFamily as string,
    documentId: g.documentId as string,
    kind: g.kind as string,
    staffId: g.staffId as string,
    sessionId: g.sessionId as string,
    downloadRequestId: (g.downloadRequestId as string | null) ?? null,
    approvalRequestId: (g.approvalRequestId as string | null) ?? null,
    expiresAt: ts(g.expiresAt as Date),
    urlExpiresAt: ts((g.urlExpiresAt as Date | null) ?? null),
  };
}

export function grantRedeemClaims(g: Row): Record<string, ClaimValue> {
  return { redeemedAt: ts(g.redeemedAt as Date), redeemedSessionId: g.redeemedSessionId as string, urlExpiresAt: ts(g.urlExpiresAt as Date) };
}

export function ticketClaims(t: Row): Record<string, ClaimValue> {
  return { status: t.status as string, assigneeStaffId: (t.assigneeStaffId as string | null) ?? null, escalationLevel: (t.escalationLevel as string | null) ?? null, version: t.version as number };
}

export function messageClaims(m: Row): Record<string, ClaimValue> {
  return {
    ticketId: m.ticketId as string,
    authorKind: m.authorKind as string,
    authorStaffId: (m.authorStaffId as string | null) ?? null,
    body: m.body as string,
    idempotencyKey: (m.idempotencyKey as string | null) ?? null,
    requestHash: (m.requestHash as string | null) ?? null,
  };
}

export function noteClaims(n: Row): Record<string, ClaimValue> {
  return { ticketId: n.ticketId as string, authorStaffId: n.authorStaffId as string, body: n.body as string, idempotencyKey: n.idempotencyKey as string, requestHash: n.requestHash as string };
}

export function ticketEventClaims(e: Row): Record<string, ClaimValue> {
  return {
    ticketId: e.ticketId as string,
    action: e.action as string,
    actorStaffId: e.actorStaffId as string,
    fromValue: (e.fromValue as string | null) ?? null,
    toValue: (e.toValue as string | null) ?? null,
    reason: (e.reason as string | null) ?? null,
    idempotencyKey: (e.idempotencyKey as string | null) ?? null,
    requestHash: (e.requestHash as string | null) ?? null,
    ticketVersion: e.ticketVersion as number,
  };
}

export function exportJobClaims(j: Row): Record<string, ClaimValue> {
  return {
    kind: j.kind as string,
    reportKey: (j.reportKey as string | null) ?? null,
    parameters: json(j.parameters),
    requestedByStaffId: j.requestedByStaffId as string,
    approvalRequestId: j.approvalRequestId as string,
    approvedByStaffId: j.approvedByStaffId as string,
    retentionHours: j.retentionHours as number,
  };
}

export function retrievalClaims(r: Row): Record<string, ClaimValue> {
  return { jobId: r.jobId as string, staffId: r.staffId as string, sessionId: r.sessionId as string };
}

export function settingVersionClaims(s: Row): Record<string, ClaimValue> {
  return {
    section: s.section as string,
    versionNo: s.versionNo as number,
    settings: json(s.settings),
    approvalRequestId: s.approvalRequestId as string,
    requestedByStaffId: s.requestedByStaffId as string,
    approvedByStaffId: s.approvedByStaffId as string,
  };
}

// ── CSV (export worker) ─────────────────────────────────────────────────────

/** RFC 4180 cell with formula-injection protection: cells starting with = + - @ TAB CR get a leading apostrophe. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.join(';') : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvLine = (cells: readonly unknown[]): string => `${cells.map(csvCell).join(',')}\r\n`;
