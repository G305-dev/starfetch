import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { verifyAuditChain } from '../cli/admin-cli.operations';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { forbidden, notFound, validationFailed } from '../core/admin-errors';
import { lockStaffSet } from '../core/staff-locks';
import { ApprovalService, GovernanceCall, requireReason } from '../governance/approval.service';
import { auditView } from '../governance/staff-governance.service';
import { PermissionResolver } from '../rbac/permission.resolver';
import { A8A9_AUDIT, A8A9_BLOCKERS, A8A9_LIMITS, A8A9Blocker, REPORT_CATALOGUE, ReportKey } from './a8a9.constants';
import { a8a9BlockedError, available, dateOf, dayStart, floorMs, isoTs, mapA8A9WriteError, oneOf, pageOf, rangeDays, retrievalClaims, Tx, UUID_RE } from './a8a9-common';
import { A8A9SettingsStore } from './a8a9-settings';

type Job = Prisma.ReportExportJobGetPayload<object>;
export type ExportKind = 'REPORT' | 'AUDIT';

const REPORT_KEYS = Object.keys(REPORT_CATALOGUE) as ReportKey[];
const OUTCOMES = ['SUCCESS', 'DENIED', 'FAILED'] as const;

export interface CsvRetrieval {
  content: Buffer;
  contentSha256: string;
  retrievalsRemaining: number;
  filename: string;
}

/**
 * Phase A8 — report catalogue, audit-log read / chain verification, maker-checker exports and bounded retrieval.
 * The API never produces a file: approval creates a QUEUED job; the operator-run export worker (`exports-run --once`,
 * its own DB role) writes the CSV; retrieval streams it at most 3 times to the requester, before expiry, re-checking
 * permissions every time. Amounts, balances, journals and WHT are never exported here (A6 owns finance reads).
 */
@Injectable()
export class A8ExportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AdminConfigService,
    private readonly approvals: ApprovalService,
    private readonly resolver: PermissionResolver,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    private readonly settings: A8A9SettingsStore,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  private async requireActor(tx: Tx, staffId: string, permissions: string[]): Promise<void> {
    const [me] = await lockStaffSet(tx, [staffId]);
    if (!me || me.status !== 'ACTIVE' || me.recoveryReviewRequiredAt !== null) throw forbidden();
    const perms = await this.resolver.resolve(staffId, tx);
    for (const p of permissions) if (!perms.permissions.includes(p)) throw forbidden('You do not have permission for this action.', { requiredPermission: p });
  }

  // ── Catalogue ───────────────────────────────────────────────────────────

  async catalogue(staffId: string) {
    const perms = (await this.resolver.resolve(staffId)).permissions;
    const g = await this.settings.general();
    return {
      items: REPORT_KEYS.map((k) => ({
        reportKey: k,
        columns: [...REPORT_CATALOGUE[k].columns],
        maxRows: REPORT_CATALOGUE[k].maxRows,
        sourcePermission: REPORT_CATALOGUE[k].sourcePermission,
        available: perms.includes(REPORT_CATALOGUE[k].sourcePermission) && perms.includes('reports.export.request'),
        parameters: {},
      })),
      rangeDaysMax: A8A9_LIMITS.exportRangeDaysMax,
      retentionHours: g.exportRetentionHours,
      retrievalsMax: A8A9_LIMITS.exportRetrievalsMax,
      formulaInjection: 'ESCAPED',
    };
  }

  // ── Parameters ──────────────────────────────────────────────────────────

  private window(p: Record<string, unknown>, required: boolean, maxDays: number): { from?: string; to?: string; blockers: A8A9Blocker[] } {
    const has = p.from !== undefined || p.to !== undefined;
    if (!has && !required) return { blockers: [] };
    const from = dateOf(p.from, 'parameters.from');
    const to = dateOf(p.to, 'parameters.to');
    const days = rangeDays(from, to);
    if (days < 1) throw validationFailed('parameters.to must be after parameters.from (to is exclusive).');
    const tomorrow = new Date(dayStart(this.clock.now().toISOString().slice(0, 10)).getTime() + 86_400_000);
    if (dayStart(to).getTime() > tomorrow.getTime()) throw validationFailed('parameters.to must not be in the future.');
    return { from, to, blockers: days > maxDays ? [A8A9_BLOCKERS.RANGE_TOO_LARGE] : [] };
  }

  /** POST /reports/exports (202). */
  async requestReport(call: GovernanceCall, b: Record<string, unknown>) {
    for (const k of Object.keys(b)) if (!['exportId', 'reportKey', 'parameters', 'reason'].includes(k)) throw validationFailed(`Unexpected field ${k}.`);
    if (typeof b.exportId !== 'string' || !UUID_RE.test(b.exportId)) throw validationFailed('exportId must be a client-generated UUID.');
    const reportKey = oneOf(typeof b.reportKey === 'string' ? b.reportKey : '?', REPORT_KEYS, 'reportKey')!;
    const p = b.parameters;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw validationFailed('parameters must be an object.');
    for (const k of Object.keys(p)) if (!['from', 'to'].includes(k)) throw validationFailed(`Unexpected field parameters.${k}.`);
    const w = this.window(p as Record<string, unknown>, false, A8A9_LIMITS.exportRangeDaysMax);
    const reason = requireReason(b.reason);
    if (w.blockers.length) throw a8a9BlockedError(w.blockers, 'The date range is too large.');
    const parameters = w.from ? { from: w.from, to: w.to } : {};
    return this.approvals.createTargeted(call, { action: 'REPORT_EXPORT', targetId: b.exportId.toLowerCase(), payload: { reportKey, parameters, makerStaffId: call.session.staffId }, reason });
  }

  /** POST /audit-logs/exports (202). */
  async requestAudit(call: GovernanceCall, b: Record<string, unknown>) {
    for (const k of Object.keys(b)) if (!['exportId', 'parameters', 'reason'].includes(k)) throw validationFailed(`Unexpected field ${k}.`);
    if (typeof b.exportId !== 'string' || !UUID_RE.test(b.exportId)) throw validationFailed('exportId must be a client-generated UUID.');
    const p = b.parameters;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw validationFailed('parameters must be an object.');
    const pp = p as Record<string, unknown>;
    for (const k of Object.keys(pp)) if (!['from', 'to', 'action', 'actorStaffId'].includes(k)) throw validationFailed(`Unexpected field parameters.${k}.`);
    const g = await this.settings.general();
    const w = this.window(pp, true, g.auditExportMaxRangeDays);
    const parameters: Record<string, string> = { from: w.from!, to: w.to! };
    if (pp.action !== undefined) {
      if (typeof pp.action !== 'string' || !/^[A-Z][A-Z0-9_]{2,79}$/.test(pp.action)) throw validationFailed('parameters.action must be an audit action name.');
      parameters.action = pp.action;
    }
    if (pp.actorStaffId !== undefined) {
      if (typeof pp.actorStaffId !== 'string' || !UUID_RE.test(pp.actorStaffId)) throw validationFailed('parameters.actorStaffId must be a UUID.');
      parameters.actorStaffId = pp.actorStaffId.toLowerCase();
    }
    const reason = requireReason(b.reason);
    if (w.blockers.length) throw a8a9BlockedError(w.blockers, 'The date range is too large.');
    return this.approvals.createTargeted(call, { action: 'AUDIT_EXPORT', targetId: b.exportId.toLowerCase(), payload: { parameters, makerStaffId: call.session.staffId }, reason });
  }

  // ── Jobs ────────────────────────────────────────────────────────────────

  private readPermissions(kind: ExportKind, job: Job | null): string[] {
    if (kind === 'AUDIT') return ['audit.read'];
    const spec = job?.reportKey ? REPORT_CATALOGUE[job.reportKey as ReportKey] : undefined;
    return spec ? ['reports.read', spec.sourcePermission] : ['reports.read'];
  }

  private async retrievalCount(db: Tx | PrismaService, jobId: string): Promise<number> {
    return db.reportExportRetrieval.count({ where: { jobId } });
  }

  private jobView(j: Job, retrievals: number, staffId: string, perms: readonly string[], now: Date) {
    const kind = j.kind as ExportKind;
    const blockers: A8A9Blocker[] = [];
    const expired = j.status === 'EXPIRED' || (j.expiresAt !== null && j.expiresAt.getTime() <= now.getTime());
    if (expired) blockers.push(A8A9_BLOCKERS.EXPORT_EXPIRED);
    else if (j.status !== 'READY') blockers.push(A8A9_BLOCKERS.EXPORT_NOT_READY);
    if (retrievals >= A8A9_LIMITS.exportRetrievalsMax) blockers.push(A8A9_BLOCKERS.RETRIEVALS_EXHAUSTED);
    if (j.requestedByStaffId !== staffId) blockers.push(A8A9_BLOCKERS.NOT_GRANTEE);
    const permission = kind === 'AUDIT' ? 'audit.export.request' : 'reports.export.request';
    return {
      id: j.id,
      kind,
      reportKey: j.reportKey,
      parameters: j.parameters,
      status: expired && j.status === 'READY' ? 'EXPIRED' : j.status,
      requestedByStaffId: j.requestedByStaffId,
      approvalRequestId: j.approvalRequestId,
      approvedByStaffId: j.approvedByStaffId,
      attempts: j.attempts,
      rowCount: j.rowCount,
      byteCount: j.byteCount,
      contentSha256: j.contentSha256,
      failureCode: j.failureCode,
      createdAt: j.createdAt.toISOString(),
      completedAt: isoTs(j.completedAt),
      expiresAt: isoTs(j.expiresAt),
      retrievalsRemaining: Math.max(0, A8A9_LIMITS.exportRetrievalsMax - retrievals),
      availableActions: {
        retrieve: available({ enabled: this.config.a8a9Enabled(kind === 'AUDIT' ? 'AUDIT_LOGS' : 'REPORTS'), permission, perms, blockers }),
      },
    };
  }

  /** GET /reports/exports/{id} and /audit-logs/exports/{id}. Report jobs also need the report's source permission (else 404). */
  async getJob(kind: ExportKind, staffId: string, id: string) {
    const j = await this.prisma.reportExportJob.findUnique({ where: { id } });
    if (!j || j.kind !== kind) throw notFound('The export');
    const perms = (await this.resolver.resolve(staffId)).permissions;
    if (!this.readPermissions(kind, j).every((p) => perms.includes(p))) throw notFound('The export');
    return this.jobView(j, await this.retrievalCount(this.prisma, id), staffId, perms, this.clock.now());
  }

  /** POST …/exports/{id}/retrievals — the CSV bytes (text/csv). Requester only; READY; unexpired; ≤ 3 times. */
  async retrieve(kind: ExportKind, call: GovernanceCall, id: string): Promise<CsvRetrieval> {
    const staffId = call.session.staffId;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const first = await tx.reportExportJob.findUnique({ where: { id } });
        if (!first || first.kind !== kind) throw notFound('The export');
        await this.requireActor(tx, staffId, [...this.readPermissions(kind, first), kind === 'AUDIT' ? 'audit.export.request' : 'reports.export.request']);
        // The runtime role holds no UPDATE on report_export_jobs (row locks need it): serialize retrievals of one export
        // with a transaction-scoped advisory lock; the retrieval trigger still enforces ≤ 3 per job in the database.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`a8-retrieval:${id.toLowerCase()}`}, 0))`;
        const j = await tx.reportExportJob.findUniqueOrThrow({ where: { id } });
        if (j.requestedByStaffId !== staffId) throw notFound('The export');
        const now = floorMs(this.clock.now());
        if (j.status === 'EXPIRED' || (j.expiresAt !== null && j.expiresAt.getTime() <= now.getTime())) throw a8a9BlockedError([A8A9_BLOCKERS.EXPORT_EXPIRED], 'This export has expired.');
        if (j.status !== 'READY') throw a8a9BlockedError([A8A9_BLOCKERS.EXPORT_NOT_READY], 'This export is not ready.');
        const used = await this.retrievalCount(tx, id);
        if (used >= A8A9_LIMITS.exportRetrievalsMax) throw a8a9BlockedError([A8A9_BLOCKERS.RETRIEVALS_EXHAUSTED], 'This export has been retrieved the maximum number of times.');
        const art = await tx.reportExportArtifact.findUnique({ where: { jobId: id } });
        if (!art || !art.content || art.purgedAt) throw a8a9BlockedError([A8A9_BLOCKERS.EXPORT_EXPIRED], 'This export is no longer available.');
        const rid = randomUUID();
        const r = { jobId: id, staffId, sessionId: call.session.sessionId };
        await tx.reportExportRetrieval.create({ data: { id: rid, ...r, createdAt: now, authzEvidence: this.evidence.seal('report_export_retrievals', 'I', rid, retrievalClaims(r), { session: call.session.sessionId }) } });
        const remaining = A8A9_LIMITS.exportRetrievalsMax - used - 1;
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: staffId,
          sessionId: call.session.sessionId,
          action: A8A9_AUDIT.EXPORT_RETRIEVED,
          targetType: 'report_export_job',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { exportKind: kind, report: j.reportKey, retrievalId: rid, remaining, contentDigest: art.contentSha256 },
        });
        const stamp = j.createdAt.toISOString().slice(0, 10);
        return {
          content: Buffer.from(art.content),
          contentSha256: art.contentSha256,
          retrievalsRemaining: remaining,
          filename: kind === 'AUDIT' ? `starfetch-audit-${stamp}-${id.slice(0, 8)}.csv` : `starfetch-${String(j.reportKey).toLowerCase().replace(/_/g, '-')}-${stamp}-${id.slice(0, 8)}.csv`,
        };
      });
    } catch (e) {
      return mapA8A9WriteError(e, A8A9_BLOCKERS.EXPORT_NOT_READY);
    }
  }

  // ── Audit log ───────────────────────────────────────────────────────────

  async auditLogs(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const where: Prisma.AdminAuditEventWhereInput = {};
    if (q.action !== undefined) {
      if (!/^[A-Z][A-Z0-9_]{2,79}$/.test(q.action)) throw validationFailed('action must be an audit action name.');
      where.action = q.action;
    }
    if (q.actorStaffId !== undefined) {
      if (!UUID_RE.test(q.actorStaffId)) throw validationFailed('actorStaffId must be a UUID.');
      where.actorStaffId = q.actorStaffId.toLowerCase();
    }
    if (q.targetType !== undefined) {
      if (q.targetType.length < 1 || q.targetType.length > 60) throw validationFailed('targetType must be 1–60 characters.');
      where.targetType = q.targetType;
    }
    if (q.targetId !== undefined) {
      if (q.targetId.length < 1 || q.targetId.length > 80) throw validationFailed('targetId must be 1–80 characters.');
      where.targetId = q.targetId;
    }
    const outcome = oneOf(q.outcome, OUTCOMES, 'outcome');
    if (outcome) where.outcome = outcome;
    const ts = (v: string | undefined, f: string) => {
      if (v === undefined) return undefined;
      const d = new Date(v);
      if (!/^\d{4}-\d{2}-\d{2}T/.test(v) || Number.isNaN(d.getTime())) throw validationFailed(`${f} must be an ISO-8601 timestamp.`);
      return d;
    };
    const from = ts(q.from, 'from');
    const to = ts(q.to, 'to');
    if (from || to) where.occurredAt = { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) };
    const [total, rows] = await Promise.all([
      this.prisma.adminAuditEvent.count({ where }),
      this.prisma.adminAuditEvent.findMany({ where, orderBy: { sequence: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { items: rows.map(auditView), page, pageSize, total };
  }

  async verifyChain() {
    const broken = await verifyAuditChain(this.prisma);
    return { status: broken === null ? 'INTACT' : 'BROKEN', firstBrokenSequence: broken === null ? null : broken.toString(), checkedAt: this.clock.now().toISOString() };
  }
}
