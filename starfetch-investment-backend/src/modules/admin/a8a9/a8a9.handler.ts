import { Injectable, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ApprovalService, ApprovalTargetHandler } from '../governance/approval.service';
import { isSuperAdminSingleActorRequest, SUPER_ADMIN_AUTHORIZATION_MODE } from '../governance/super-admin-authority';
import { PermissionResolver } from '../rbac/permission.resolver';
import {
  A8A9_APPROVAL_ACTION_NAMES,
  A8A9_APPROVAL_ACTIONS,
  A8A9_AUDIT,
  A8A9_AUDIT_ACTIONS,
  A8A9_BLOCKERS,
  A8A9_LIMITS,
  A8A9ApprovalAction,
  A8A9Blocker,
  isA8A9Action,
  REPORT_CATALOGUE,
  ReportKey,
  SettingsSection,
} from './a8a9.constants';
import { a8a9Blocked, assertA8A9, exportJobClaims, floorMs, grantInsertClaims, rangeDays, settingVersionClaims, Tx, UUID_RE } from './a8a9-common';
import { DocumentSource, documentView, parseDocumentId } from './a8a9-documents.source';
import { A8A9SettingsStore, defaultsOf, parseSectionSettings, sameSettings, SectionSettings } from './a8a9-settings';

type RequestRow = Prisma.AdminApprovalRequestGetPayload<object>;
type Payload = Record<string, unknown>;
const SECTION_OF: Partial<Record<A8A9ApprovalAction, SettingsSection>> = { SETTINGS_GENERAL_CHANGE: 'general', SETTINGS_SECURITY_CHANGE: 'security' };

/**
 * Phase A8/A9 approval handlers (A2 Approval Center; same table, same guards). Every decision is two-person: the maker
 * requests (step-up, If-Match, Idempotency-Key), an independent checker approves; the effect runs in the approving
 * transaction and is re-verified by the database (integrity triggers + ADMIN_A8A9_AUTHZ_GUARDS.sql):
 *  - DOCUMENT_DOWNLOAD (document_download_request, client UUID, version 0): creates ONE download grant for the maker
 *    (window = settings.general.downloadWindowMinutes ≤ 15 min; redeemable once; the URL itself is issued at redemption);
 *  - REPORT_EXPORT / AUDIT_EXPORT (report_export_job, client UUID, version 0): creates the QUEUED job exactly as
 *    approved (the operator-run export worker produces it; nothing is produced here);
 *  - SETTINGS_GENERAL_CHANGE / SETTINGS_SECURITY_CHANGE (admin_settings/<section>, If-Match = versionNo): appends the
 *    typed version. The checker must be a DIFFERENT, ACTIVE Super Admin (checker block SUPER_ADMIN_CHECKER_REQUIRED).
 */
@Injectable()
export class A8A9Approvals implements OnModuleInit {
  constructor(
    private readonly approvals: ApprovalService,
    private readonly config: AdminConfigService,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    private readonly resolver: PermissionResolver,
    private readonly documents: DocumentSource,
    private readonly settings: A8A9SettingsStore,
  ) {}

  onModuleInit(): void {
    for (const action of A8A9_APPROVAL_ACTION_NAMES) {
      const feature = A8A9_APPROVAL_ACTIONS[action].feature;
      const h: ApprovalTargetHandler = {
        actions: [action],
        auditActions: A8A9_AUDIT_ACTIONS,
        enabled: () => this.config.a8a9Enabled(feature),
        spec: (a) => this.spec(a),
        assertEnabled: () => assertA8A9(this.config, feature),
        lock: (tx, a, id) => this.lock(tx, a, id),
        precheck: (tx, a, id, p) => this.precheck(tx, a, id, p),
        execute: (tx, req, actor, now) => this.execute(tx, req, actor, now),
        label: (req) => this.label(req),
        validTargetId: (a, id) => (SECTION_OF[a as A8A9ApprovalAction] ? id === SECTION_OF[a as A8A9ApprovalAction] : UUID_RE.test(id)),
        checkerBlock: (tx, req, staffId) => this.checkerBlock(tx, req, staffId),
        reviewDetails: (tx, req, viewerId, perms) => this.reviewDetails(tx, req, viewerId, perms),
      };
      this.approvals.registerTargetHandler(h);
    }
  }

  spec(action: string) {
    if (!isA8A9Action(action)) throw new Error(`Not an A8/A9 action: ${action}`);
    const s = A8A9_APPROVAL_ACTIONS[action];
    return { maker: s.maker, checker: s.checker, targetType: s.targetType };
  }

  label(req: RequestRow): string | null {
    const p = (req.payload ?? {}) as Payload;
    if (req.action === 'DOCUMENT_DOWNLOAD') return 'Document download';
    if (req.action === 'REPORT_EXPORT') return typeof p.reportKey === 'string' ? `Report export ${p.reportKey}` : 'Report export';
    if (req.action === 'AUDIT_EXPORT') return 'Audit log export';
    if (req.action === 'SETTINGS_GENERAL_CHANGE') return 'General settings';
    if (req.action === 'SETTINGS_SECURITY_CHANGE') return 'Security settings';
    return null;
  }

  // ── Locking: new-target actions are version 0 until the approving transaction creates the row ──

  async lock(tx: Tx, action: string, targetId: string): Promise<number | null> {
    switch (action as A8A9ApprovalAction) {
      case 'DOCUMENT_DOWNLOAD': {
        if (!UUID_RE.test(targetId)) return null;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`a8-download:${targetId.toLowerCase()}`}, 0))`;
        const g = await tx.documentAccessGrant.findUnique({ where: { downloadRequestId: targetId.toLowerCase() }, select: { id: true } });
        return g ? 1 : 0;
      }
      case 'REPORT_EXPORT':
      case 'AUDIT_EXPORT': {
        if (!UUID_RE.test(targetId)) return null;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`a8-export:${targetId.toLowerCase()}`}, 0))`;
        const j = await tx.reportExportJob.findUnique({ where: { id: targetId.toLowerCase() }, select: { id: true } });
        return j ? 1 : 0;
      }
      case 'SETTINGS_GENERAL_CHANGE':
      case 'SETTINGS_SECURITY_CHANGE': {
        const section = SECTION_OF[action as A8A9ApprovalAction]!;
        if (targetId !== section) return null;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`a9-admin-settings:${section}`}, 0))`;
        return (await this.settings.current(tx, section)).versionNo;
      }
      default:
        return null;
    }
  }

  // ── Independence ────────────────────────────────────────────────────────

  /** Settings: the checker must hold an ACTIVE SUPER_ADMIN assignment (and is never the maker — A2 rule). */
  async checkerBlock(tx: Tx, req: RequestRow, staffId: string): Promise<string | null> {
    if (!isA8A9Action(req.action)) return A8A9_BLOCKERS.APPROVAL_REVIEW_UNAVAILABLE;
    if (req.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR) {
      const activeRoles = (await tx.staffRoleAssignment.findMany({
        where: { staffAccountId: staffId, status: 'ACTIVE' },
        select: { roleKey: true },
      })).map((a) => a.roleKey);
      if (!isSuperAdminSingleActorRequest(req, staffId, activeRoles, this.config.superAdminFullAuthorityEnabled)) return 'SUPER_ADMIN_SINGLE_ACTOR_REQUIRED';
    }
    const action = req.action;
    if (SECTION_OF[action] && !(await this.hasActiveSuperAdmin(tx, staffId))) return A8A9_BLOCKERS.SUPER_ADMIN_CHECKER_REQUIRED;
    // Feature-off decisions still follow the existing feature-gate path in the engine.
    if (!this.config.a8a9Enabled(A8A9_APPROVAL_ACTIONS[action].feature)) return null;
    const perms = await this.resolver.resolve(staffId, tx);
    const details = await this.reviewDetails(tx, req, staffId, perms.permissions);
    if (!details) return A8A9_BLOCKERS.APPROVAL_REVIEW_UNAVAILABLE;
    const review = details.review as Record<string, unknown>;
    if (action === 'DOCUMENT_DOWNLOAD' && (review.document as { availability: string }).availability !== 'AVAILABLE') return A8A9_BLOCKERS.DOCUMENT_NOT_AVAILABLE;
    return null;
  }

  private async hasActiveSuperAdmin(tx: Tx, staffId: string): Promise<boolean> {
    const sa = await tx.staffRoleAssignment.findFirst({ where: { staffAccountId: staffId, roleKey: 'SUPER_ADMIN', status: 'ACTIVE' }, select: { id: true } });
    return sa !== null;
  }

  /**
   * Review the immutable submitted payload, not a client reconstruction. Only GET the individual approval
   * exposes these fields, and only to a still-authorized maker or checker. Never copy raw payload JSON.
   * Document metadata is LIVE and independently entitlement-checked; settings compare the immutable base
   * version and proposed values with the current version. No provider credentials, URLs or file contents.
   */
  async reviewDetails(tx: Tx, req: RequestRow, viewerId: string, permissions: readonly string[]): Promise<Record<string, unknown> | null> {
    if (!isA8A9Action(req.action)) return null;
    const action = req.action;
    const spec = A8A9_APPROVAL_ACTIONS[action];
    if (req.targetType !== spec.targetType || !this.config.a8a9Enabled(spec.feature)) return null;
    const allowed = (req.makerStaffId === viewerId && permissions.includes(spec.maker)) || permissions.includes(spec.checker);
    if (!allowed) return null;
    const p = (req.payload ?? {}) as Payload;
    if (!req.makerStaffId || p.makerStaffId !== req.makerStaffId) return null;
    const result = (review: Record<string, unknown>) => ({ action, review });
    switch (action) {
      case 'DOCUMENT_DOWNLOAD': {
        if (!permissions.includes('documents.read') || !UUID_RE.test(req.targetId) || typeof p.documentId !== 'string') return null;
        const parsed = parseDocumentId(p.documentId);
        if (!parsed || parsed.family !== p.documentFamily || parsed.uuid !== p.documentUuid) return null;
        const d = await this.documents.findEntitled(tx, viewerId, p.documentId);
        if (!d || d.family !== parsed.family || d.documentUuid !== parsed.uuid) return null;
        return result({ requestId: req.targetId, document: documentView(d), metadataBasis: 'CURRENT_ENTITLED_METADATA' });
      }
      case 'REPORT_EXPORT':
      case 'AUDIT_EXPORT': {
        if (!UUID_RE.test(req.targetId) || !p.parameters || typeof p.parameters !== 'object' || Array.isArray(p.parameters)) return null;
        const pp = p.parameters as Record<string, unknown>;
        const audit = action === 'AUDIT_EXPORT';
        if (Object.keys(pp).some((k) => !(audit ? ['from', 'to', 'action', 'actorStaffId'] : ['from', 'to']).includes(k))) return null;
        const parameters: Record<string, string> = {};
        if (audit || pp.from !== undefined || pp.to !== undefined) {
          if (typeof pp.from !== 'string' || typeof pp.to !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(pp.from) || !/^\d{4}-\d{2}-\d{2}$/.test(pp.to) || pp.from >= pp.to) return null;
          parameters.from = pp.from;
          parameters.to = pp.to;
        }
        if (audit) {
          if (pp.action !== undefined) {
            if (typeof pp.action !== 'string' || !/^[A-Z][A-Z0-9_]{2,79}$/.test(pp.action)) return null;
            parameters.action = pp.action;
          }
          if (pp.actorStaffId !== undefined) {
            if (typeof pp.actorStaffId !== 'string' || !UUID_RE.test(pp.actorStaffId)) return null;
            parameters.actorStaffId = pp.actorStaffId;
          }
          return result({ exportId: req.targetId, parameters });
        }
        if (typeof p.reportKey !== 'string' || !Object.prototype.hasOwnProperty.call(REPORT_CATALOGUE, p.reportKey)) return null;
        return result({ exportId: req.targetId, reportKey: p.reportKey, parameters });
      }
      case 'SETTINGS_GENERAL_CHANGE':
      case 'SETTINGS_SECURITY_CHANGE': {
        const section = SECTION_OF[action]!;
        if (req.targetId !== section || p.section !== section || req.targetVersion < 0) return null;
        const base = req.targetVersion === 0 ? defaultsOf(section) : (await tx.adminSettingVersion.findUnique({
          where: { section_versionNo: { section, versionNo: req.targetVersion } }, select: { settings: true },
        }))?.settings;
        if (!base) return null;
        const current = await this.settings.current(tx, section);
        // Parse exact typed fields, never emit arbitrary settings keys.
        const baseline = parseSectionSettings(section, base);
        const actual = parseSectionSettings(section, current.settings);
        const proposed = parseSectionSettings(section, p.settings);
        if (baseline.blockers.length || actual.blockers.length || proposed.blockers.length) return null;
        return result({
          section,
          baseVersionNo: req.targetVersion,
          baseSettings: baseline.settings,
          currentVersionNo: current.versionNo,
          currentSettings: actual.settings,
          proposedSettings: proposed.settings,
          versionMatches: current.versionNo === req.targetVersion,
          checkerEligibility: {
            hasActiveSuperAdminAssignment: await this.hasActiveSuperAdmin(tx, viewerId),
            hasRequiredApprovalPermission: permissions.includes(spec.checker),
          },
        });
      }
      default:
        return null;
    }
  }

  // ── Preconditions (create AND approve) ──────────────────────────────────

  async precheck(tx: Tx, action: string, targetId: string, payload: Payload): Promise<void> {
    const b = await this.blockersFor(tx, action as A8A9ApprovalAction, targetId, payload);
    if (b.length) throw a8a9Blocked(b);
  }

  async blockersFor(tx: Tx, action: A8A9ApprovalAction, _targetId: string, payload: Payload): Promise<A8A9Blocker[]> {
    const out: A8A9Blocker[] = [];
    switch (action) {
      case 'DOCUMENT_DOWNLOAD': {
        if (!this.documents.signer.configured) out.push(A8A9_BLOCKERS.DOCUMENT_STORAGE_UNAVAILABLE);
        if (!this.documents.entitlement.integrated) return [...out, A8A9_BLOCKERS.SOURCE_ENTITLEMENT_NOT_INTEGRATED];
        const d = await this.documents.findEntitled(tx, String(payload.makerStaffId ?? ''), String(payload.documentId ?? ''));
        if (!d) return [...out, A8A9_BLOCKERS.SOURCE_ENTITLEMENT_NOT_INTEGRATED];
        if (d.availability !== 'AVAILABLE') out.push(A8A9_BLOCKERS.DOCUMENT_NOT_AVAILABLE);
        return out;
      }
      case 'REPORT_EXPORT':
      case 'AUDIT_EXPORT': {
        const params = (payload.parameters ?? {}) as Record<string, string | undefined>;
        if (action === 'REPORT_EXPORT') {
          const spec = REPORT_CATALOGUE[payload.reportKey as ReportKey];
          if (!spec) return [A8A9_BLOCKERS.SOURCE_PERMISSION_REQUIRED];
          const perms = await this.resolver.resolve(String(payload.makerStaffId ?? ''), tx);
          if (!perms.permissions.includes(spec.sourcePermission)) out.push(A8A9_BLOCKERS.SOURCE_PERMISSION_REQUIRED);
          if (params.from && params.to && rangeDays(params.from, params.to) > A8A9_LIMITS.exportRangeDaysMax) out.push(A8A9_BLOCKERS.RANGE_TOO_LARGE);
        } else {
          const g = await this.settings.general(tx);
          if (!params.from || !params.to || rangeDays(params.from, params.to) > g.auditExportMaxRangeDays) out.push(A8A9_BLOCKERS.RANGE_TOO_LARGE);
        }
        return out;
      }
      case 'SETTINGS_GENERAL_CHANGE':
      case 'SETTINGS_SECURITY_CHANGE': {
        const section = SECTION_OF[action]!;
        const cur = await this.settings.current(tx, section);
        const parsed = parseSectionSettings(section, payload.settings);
        out.push(...parsed.blockers);
        // The section version itself is the approval's target version (If-Match on create; STALE on approve when it moved).
        if (sameSettings(parsed.settings, cur.settings)) out.push(A8A9_BLOCKERS.SETTINGS_UNCHANGED);
        return out;
      }
      default:
        return [A8A9_BLOCKERS.FEATURE_OFF];
    }
  }

  // ── Execution (in the approving transaction) ────────────────────────────

  async execute(tx: Tx, req: RequestRow, actor: { staffId: string; sessionId: string; requestId?: string }, now: Date): Promise<Record<string, unknown>> {
    const p = (req.payload ?? {}) as Payload;
    if (p.makerStaffId !== undefined && p.makerStaffId !== req.makerStaffId) throw new Error('A8/A9 payload maker mismatch');
    const at = floorMs(now);
    const audit = (action: string, targetType: string, targetId: string, details: Record<string, unknown>) =>
      this.audit.record(tx, {
        actorKind: 'STAFF',
        actorStaffId: actor.staffId,
        sessionId: actor.sessionId,
        action,
        targetType,
        targetId,
        outcome: 'SUCCESS',
        requestId: actor.requestId ?? null,
        details: { approvalRequestId: req.id, ...details },
      });
    switch (req.action as A8A9ApprovalAction) {
      case 'DOCUMENT_DOWNLOAD': {
        const g = await this.settings.general(tx);
        const id = randomUUID();
        const values = {
          documentFamily: String(p.documentFamily),
          documentId: String(p.documentUuid),
          kind: 'DOWNLOAD',
          staffId: req.makerStaffId!,
          sessionId: req.makerSessionId!,
          downloadRequestId: req.targetId.toLowerCase(),
          approvalRequestId: req.id,
          issuedAt: at,
          expiresAt: new Date(at.getTime() + Math.min(g.downloadWindowMinutes, 15) * 60_000),
          urlExpiresAt: null,
        };
        await tx.documentAccessGrant.create({ data: { id, ...values, authzEvidence: this.evidence.seal('document_access_grants', 'I', id, grantInsertClaims(values), { approval: req.id }) } });
        await audit(A8A9_AUDIT.DOCUMENT_DOWNLOAD_APPROVED, 'document', String(p.documentId), { grantId: id, grantee: values.staffId, expiresAt: values.expiresAt.toISOString() });
        return { grantId: id, documentId: p.documentId, expiresAt: values.expiresAt.toISOString() };
      }
      case 'REPORT_EXPORT':
      case 'AUDIT_EXPORT': {
        const g = await this.settings.general(tx);
        const values = {
          kind: req.action === 'AUDIT_EXPORT' ? 'AUDIT' : 'REPORT',
          reportKey: req.action === 'AUDIT_EXPORT' ? null : String(p.reportKey),
          parameters: (p.parameters ?? {}) as Prisma.InputJsonValue,
          requestedByStaffId: req.makerStaffId!,
          approvalRequestId: req.id,
          approvedByStaffId: actor.staffId,
          retentionHours: g.exportRetentionHours,
        };
        const id = req.targetId.toLowerCase();
        await tx.reportExportJob.create({ data: { id, ...values, createdAt: at, authzEvidence: this.evidence.seal('report_export_jobs', 'I', id, exportJobClaims(values), { approval: req.id }) } });
        await audit(req.action === 'AUDIT_EXPORT' ? A8A9_AUDIT.AUDIT_EXPORT_APPROVED : A8A9_AUDIT.REPORT_EXPORT_APPROVED, 'report_export_job', id, { kind: values.kind, report: values.reportKey, retentionHours: values.retentionHours });
        return { exportId: id, status: 'QUEUED', retentionHours: values.retentionHours };
      }
      case 'SETTINGS_GENERAL_CHANGE':
      case 'SETTINGS_SECURITY_CHANGE': {
        const section = SECTION_OF[req.action as A8A9ApprovalAction]!;
        const cur = await this.settings.current(tx, section);
        const settings: SectionSettings = parseSectionSettings(section, p.settings).settings;
        const id = randomUUID();
        const values = { section, versionNo: cur.versionNo + 1, settings: settings as unknown as Prisma.InputJsonValue, approvalRequestId: req.id, requestedByStaffId: req.makerStaffId!, approvedByStaffId: actor.staffId };
        await tx.adminSettingVersion.create({ data: { id, ...values, createdAt: at, authzEvidence: this.evidence.seal('admin_setting_versions', 'I', id, settingVersionClaims(values), { approval: req.id }) } });
        await audit(A8A9_AUDIT.SETTINGS_CHANGED, 'admin_settings', section, { section, versionNo: values.versionNo });
        if (section === 'security') this.settings.invalidate();
        return { section, versionNo: values.versionNo };
      }
      default:
        throw new Error(`Unhandled A8/A9 action ${req.action}`);
    }
  }
}
