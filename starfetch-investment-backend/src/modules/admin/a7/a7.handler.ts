import { Injectable, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { governanceUnavailable } from '../core/admin-errors';
import { ApprovalService, ApprovalTargetHandler } from '../governance/approval.service';
import { isSuperAdminSingleActorRequest, SUPER_ADMIN_AUTHORIZATION_MODE } from '../governance/super-admin-authority';
import { a7Blocked, requestClaims, settingsClaims, templateClaims, templateVersionClaims, Tx } from './a7-common';
import { countAudience } from './a7-audience';
import { parseAudience, parseSettings, storedSettings } from './a7-rules';
import { A7_APPROVAL_ACTION_NAMES, A7_APPROVAL_ACTIONS, A7_AUDIT, A7_AUDIT_ACTIONS, A7_BLOCKERS, A7_STEP_UP, A7ApprovalAction, A7Blocker, DEFAULT_SETTINGS, isA7Action, NotificationSettingsV1 } from './a7.constants';

type RequestRow = Prisma.AdminApprovalRequestGetPayload<object>;
type Payload = Record<string, unknown>;
type Feature = 'NOTIFICATIONS' | 'CAMPAIGNS';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Maximum generations of one delivery (the original + 4 approved retries). */
export const MAX_DELIVERY_GENERATION = 5;

/**
 * Phase A7 approval handlers (A2 Approval Center; same table, same guards). Every A7 decision is two-person: the maker
 * requests (step-up, If-Match, Idempotency-Key), an independent checker approves; the effects run in the approving
 * transaction and are re-verified by the database (integrity triggers + ADMIN_A7_AUTHZ_GUARDS.sql):
 *  - NOTIFICATION_TEMPLATE_APPROVE (notification_template_version; If-Match = the template version): the DRAFT version
 *    becomes APPROVED (its author can never approve it), the previous approved version is SUPERSEDED, the template's
 *    active version moves;
 *  - NOTIFICATION_SEND (manual notification) / CAMPAIGN_APPROVE (campaign) (notification_request; If-Match = request
 *    version): binds the CURRENT request version — template version + content hash + variables + audience + channels
 *    + schedule — by its database-derived binding hash. A manual notification becomes SCHEDULED; a campaign becomes
 *    APPROVED and still needs publication (and marketing delivery stays blocked: D-37);
 *  - NOTIFICATION_RETRY (notification_delivery; If-Match = generation): a FAILED e-mail delivery gets a new generation
 *    (never for UNCERTAIN / ACCEPTED: no blind resend);
 *  - NOTIFICATION_SETTINGS_CHANGE (notification_settings/global; If-Match = the current settings version number, 0 =
 *    defaults): appends the typed settings version.
 */
@Injectable()
export class A7Approvals implements OnModuleInit {
  constructor(
    private readonly approvals: ApprovalService,
    private readonly config: AdminConfigService,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
  ) {}

  featureEnabled(f: Feature): boolean {
    return f === 'CAMPAIGNS' ? this.config.campaignsEnabled : this.config.notificationsEnabled;
  }

  assertFeature(f: Feature): void {
    if (!this.config.notificationsEnabled) throw governanceUnavailable('NOTIFICATIONS');
    if (f === 'CAMPAIGNS' && !this.config.campaignsEnabled) throw governanceUnavailable('CAMPAIGNS');
  }

  onModuleInit(): void {
    for (const f of ['NOTIFICATIONS', 'CAMPAIGNS'] as const) {
      const actions = A7_APPROVAL_ACTION_NAMES.filter((a) => A7_APPROVAL_ACTIONS[a].feature === f);
      const h: ApprovalTargetHandler = {
        actions,
        auditActions: A7_AUDIT_ACTIONS,
        enabled: () => this.featureEnabled(f),
        spec: (a) => this.spec(a),
        assertEnabled: () => this.assertFeature(f),
        lock: (tx, a, id) => this.lock(tx, a, id),
        precheck: (tx, a, id, p, now) => this.precheck(tx, a, id, p, now),
        execute: (tx, req, actor, now) => this.execute(tx, req, actor, now),
        label: (req) => this.label(req),
        validTargetId: (a, id) => (a === 'NOTIFICATION_SETTINGS_CHANGE' ? id === 'global' : UUID_RE.test(id)),
        checkerBlock: (tx, req, staffId) => this.checkerBlock(tx, req, staffId),
      };
      this.approvals.registerTargetHandler(h);
    }
    // Direct sensitive transitions (fresh step-up bound to the request and its version).
    this.approvals.registerStepUpOperation(A7_STEP_UP.cancel.operation, {
      permission: 'notifications.schedule',
      targetType: A7_STEP_UP.cancel.targetType,
      assertEnabled: () => this.assertFeature('NOTIFICATIONS'),
      version: async (tx, id) => (UUID_RE.test(id) ? ((await tx.notificationRequest.findUnique({ where: { id }, select: { version: true } }))?.version ?? null) : null),
    });
    this.approvals.registerStepUpOperation(A7_STEP_UP.campaignCancel.operation, {
      permission: 'campaigns.publish',
      targetType: A7_STEP_UP.campaignCancel.targetType,
      assertEnabled: () => this.assertFeature('CAMPAIGNS'),
      version: async (tx, id) => (UUID_RE.test(id) ? ((await tx.notificationRequest.findUnique({ where: { id }, select: { version: true } }))?.version ?? null) : null),
    });
    this.approvals.registerStepUpOperation(A7_STEP_UP.publish.operation, {
      permission: 'campaigns.publish',
      targetType: A7_STEP_UP.publish.targetType,
      assertEnabled: () => this.assertFeature('CAMPAIGNS'),
      version: async (tx, id) => (UUID_RE.test(id) ? ((await tx.notificationRequest.findUnique({ where: { id }, select: { version: true } }))?.version ?? null) : null),
    });
  }

  spec(action: string) {
    if (!isA7Action(action)) throw new Error(`Not an A7 action: ${action}`);
    const s = A7_APPROVAL_ACTIONS[action];
    return { maker: s.maker, checker: s.checker, targetType: s.targetType };
  }

  label(req: RequestRow): string | null {
    const p = (req.payload ?? {}) as Payload;
    for (const k of ['reference', 'templateKey']) if (typeof p[k] === 'string') return p[k] as string;
    if (req.action === 'NOTIFICATION_SETTINGS_CHANGE') return 'Notification settings';
    if (req.action === 'NOTIFICATION_RETRY') return 'Delivery retry';
    return null;
  }

  /** Current settings (latest approved version, or the defaults with versionNo 0). */
  async currentSettings(db: Tx): Promise<{ versionNo: number; settings: NotificationSettingsV1 }> {
    const s = await db.notificationSettingsVersion.findFirst({ orderBy: { versionNo: 'desc' }, select: { versionNo: true, settings: true } });
    return s ? { versionNo: s.versionNo, settings: storedSettings(s.settings) } : { versionNo: 0, settings: DEFAULT_SETTINGS };
  }

  // ── Locking ─────────────────────────────────────────────────────────────

  async lock(tx: Tx, action: string, targetId: string): Promise<number | null> {
    switch (action as A7ApprovalAction) {
      case 'NOTIFICATION_TEMPLATE_APPROVE': {
        if (!UUID_RE.test(targetId)) return null;
        const rows = await tx.$queryRaw<Array<{ v: number }>>`
          SELECT t."version" AS v FROM "notification_template_versions" tv JOIN "notification_templates" t ON t."id" = tv."templateId"
           WHERE tv."id" = ${targetId}::uuid FOR UPDATE OF tv, t`;
        return rows[0]?.v ?? null;
      }
      case 'NOTIFICATION_SEND':
      case 'CAMPAIGN_APPROVE': {
        if (!UUID_RE.test(targetId)) return null;
        const rows = await tx.$queryRaw<Array<{ v: number; kind: string }>>`SELECT "version" AS v, "kind" FROM "notification_requests" WHERE "id" = ${targetId}::uuid FOR UPDATE`;
        const r = rows[0];
        if (!r || (action === 'NOTIFICATION_SEND') !== (r.kind === 'MANUAL')) return null;
        return r.v;
      }
      case 'NOTIFICATION_RETRY': {
        if (!UUID_RE.test(targetId)) return null;
        const rows = await tx.$queryRaw<Array<{ g: number }>>`SELECT "generation" AS g FROM "notification_deliveries" WHERE "id" = ${targetId}::uuid FOR UPDATE`;
        return rows[0]?.g ?? null;
      }
      case 'NOTIFICATION_SETTINGS_CHANGE': {
        if (targetId !== 'global') return null;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('a7-notification-settings', 0))`;
        return (await this.currentSettings(tx)).versionNo;
      }
      default:
        return null;
    }
  }

  // ── Independence ────────────────────────────────────────────────────────

  async checkerBlock(tx: Tx, req: RequestRow, staffId: string): Promise<string | null> {
    if (req.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR) {
      const roles = (await tx.staffRoleAssignment.findMany({
        where: { staffAccountId: staffId, status: 'ACTIVE' },
        select: { roleKey: true },
      })).map((a) => a.roleKey);
      if (!isSuperAdminSingleActorRequest(req, staffId, roles, this.config.superAdminFullAuthorityEnabled)) {
        return 'SUPER_ADMIN_SINGLE_ACTOR_REQUIRED';
      }
      // In A7 the authored draft and its immutable current version are also workflow stages. Keep a single
      // management-approved actor across those stages, the approval request, and any later campaign publication.
      if (req.action === 'NOTIFICATION_TEMPLATE_APPROVE') {
        const v = await tx.notificationTemplateVersion.findUnique({ where: { id: req.targetId }, select: { createdByStaffId: true } });
        return v?.createdByStaffId === req.makerStaffId ? null : 'SUPER_ADMIN_SINGLE_ACTOR_INITIATOR_MISMATCH';
      }
      if (req.action === 'NOTIFICATION_SEND' || req.action === 'CAMPAIGN_APPROVE') {
        const r = await tx.notificationRequest.findUnique({ where: { id: req.targetId }, select: { createdByStaffId: true, currentVersionId: true } });
        if (!r) return null;
        const v = r.currentVersionId
          ? await tx.notificationRequestVersion.findUnique({ where: { id: r.currentVersionId }, select: { createdByStaffId: true } })
          : null;
        return r.createdByStaffId === req.makerStaffId && v?.createdByStaffId === req.makerStaffId
          ? null
          : 'SUPER_ADMIN_SINGLE_ACTOR_INITIATOR_MISMATCH';
      }
      return null;
    }
    if (req.action === 'NOTIFICATION_TEMPLATE_APPROVE') {
      const v = await tx.notificationTemplateVersion.findUnique({ where: { id: req.targetId }, select: { createdByStaffId: true } });
      return v?.createdByStaffId === staffId ? 'INDEPENDENT_ACTOR_REQUIRED' : null;
    }
    if (req.action === 'NOTIFICATION_SEND' || req.action === 'CAMPAIGN_APPROVE') {
      const r = await tx.notificationRequest.findUnique({ where: { id: req.targetId }, select: { createdByStaffId: true, currentVersionId: true } });
      if (!r) return null;
      if (r.createdByStaffId === staffId) return 'INDEPENDENT_ACTOR_REQUIRED';
      const v = r.currentVersionId ? await tx.notificationRequestVersion.findUnique({ where: { id: r.currentVersionId }, select: { createdByStaffId: true } }) : null;
      return v?.createdByStaffId === staffId ? 'INDEPENDENT_ACTOR_REQUIRED' : null;
    }
    return null;
  }

  // ── Preconditions ───────────────────────────────────────────────────────

  async precheck(tx: Tx, action: string, targetId: string, payload: Payload, now: Date): Promise<void> {
    const b = await this.blockersFor(tx, action as A7ApprovalAction, targetId, payload, now);
    if (b.length) throw a7Blocked(b);
  }

  async blockersFor(tx: Tx, action: A7ApprovalAction, targetId: string, payload: Payload, now: Date): Promise<A7Blocker[]> {
    const out: A7Blocker[] = [];
    switch (action) {
      case 'NOTIFICATION_TEMPLATE_APPROVE': {
        const v = await tx.notificationTemplateVersion.findUnique({ where: { id: targetId } });
        if (!v) return [A7_BLOCKERS.TEMPLATE_VERSION_NOT_DRAFT];
        const t = await tx.notificationTemplate.findUniqueOrThrow({ where: { id: v.templateId } });
        if (v.status !== 'DRAFT') out.push(A7_BLOCKERS.TEMPLATE_VERSION_NOT_DRAFT);
        if (t.status !== 'ACTIVE') out.push(A7_BLOCKERS.TEMPLATE_RETIRED);
        if (payload.contentHash !== undefined && payload.contentHash !== v.contentHash) out.push(A7_BLOCKERS.BINDING_CHANGED);
        if (v.ctaUrl) {
          const { settings } = await this.currentSettings(tx);
          let host = '';
          try {
            host = new URL(v.ctaUrl).hostname.toLowerCase();
          } catch {
            /* refused below */
          }
          if (!settings.allowedLinkHosts.includes(host)) out.push(A7_BLOCKERS.BINDING_CHANGED);
        }
        return out;
      }
      case 'NOTIFICATION_SEND':
      case 'CAMPAIGN_APPROVE': {
        const r = await tx.notificationRequest.findUnique({ where: { id: targetId } });
        if (!r) return [A7_BLOCKERS.REQUEST_NOT_DRAFT];
        if (r.status !== 'DRAFT') out.push(A7_BLOCKERS.REQUEST_NOT_DRAFT);
        const v = r.currentVersionId ? await tx.notificationRequestVersion.findUnique({ where: { id: r.currentVersionId } }) : null;
        if (!v) return [...out, A7_BLOCKERS.REQUEST_VERSION_MISSING];
        if (payload.bindingHash !== undefined && payload.bindingHash !== v.bindingHash) out.push(A7_BLOCKERS.BINDING_CHANGED);
        const tv = await tx.notificationTemplateVersion.findUnique({ where: { id: v.templateVersionId } });
        const t = tv ? await tx.notificationTemplate.findUnique({ where: { id: tv.templateId } }) : null;
        if (!tv || tv.status !== 'APPROVED' || tv.contentHash !== v.contentHash) out.push(A7_BLOCKERS.TEMPLATE_VERSION_NOT_APPROVED);
        if (!t || t.status !== 'ACTIVE') out.push(A7_BLOCKERS.TEMPLATE_RETIRED);
        if (v.scheduledFor && v.scheduledFor.getTime() <= now.getTime()) out.push(A7_BLOCKERS.SCHEDULE_IN_PAST);
        if (v.channels.includes('EMAIL') && !this.config.a7.email) out.push(A7_BLOCKERS.CHANNEL_UNAVAILABLE);
        if (v.productId) {
          const p = await tx.product.findUnique({ where: { id: v.productId }, select: { status: true } });
          if (p?.status !== 'PUBLISHED') out.push(A7_BLOCKERS.PRODUCT_REFERENCE_INVALID);
        }
        const { settings } = await this.currentSettings(tx);
        const n = await countAudience(tx, parseAudience(v.audience));
        if (n === 0) out.push(A7_BLOCKERS.AUDIENCE_EMPTY);
        if (n > settings.recipientCap) out.push(A7_BLOCKERS.AUDIENCE_EXCEEDS_CAP);
        return out;
      }
      case 'NOTIFICATION_RETRY': {
        const d = await tx.notificationDelivery.findUnique({ where: { id: targetId } });
        if (!d || d.status !== 'FAILED' || d.channel !== 'EMAIL' || d.generation >= MAX_DELIVERY_GENERATION) return [A7_BLOCKERS.DELIVERY_NOT_RETRYABLE];
        const live = await tx.notificationDelivery.findFirst({ where: { messageId: d.messageId, channel: d.channel, status: { notIn: ['FAILED', 'SUPPRESSED', 'CANCELLED'] } }, select: { id: true } });
        if (live) out.push(A7_BLOCKERS.DELIVERY_NOT_RETRYABLE);
        const m = await tx.notificationMessage.findUniqueOrThrow({ where: { id: d.messageId }, select: { requestId: true, category: true } });
        if (m.category === 'MARKETING') out.push(A7_BLOCKERS.MARKETING_DELIVERY_BLOCKED);
        if (m.requestId) {
          const r = await tx.notificationRequest.findUnique({ where: { id: m.requestId }, select: { status: true } });
          if (r?.status === 'CANCELLED') out.push(A7_BLOCKERS.DELIVERY_NOT_RETRYABLE);
        }
        if (!this.config.a7.email) out.push(A7_BLOCKERS.CHANNEL_UNAVAILABLE);
        return out;
      }
      case 'NOTIFICATION_SETTINGS_CHANGE': {
        const cur = await this.currentSettings(tx);
        if (payload.baseVersionNo !== cur.versionNo) out.push(A7_BLOCKERS.SETTINGS_VERSION_CHANGED);
        parseSettings(payload.settings);
        return out;
      }
      default:
        return [A7_BLOCKERS.FEATURE_DEPENDENCY_UNAVAILABLE];
    }
  }

  // ── Execution ───────────────────────────────────────────────────────────

  async execute(tx: Tx, req: RequestRow, actor: { staffId: string; sessionId: string; requestId?: string }, now: Date): Promise<Record<string, unknown>> {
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
    const ev = (table: Parameters<AuthzEvidenceService['seal']>[0], op: 'I' | 'U', id: string, claims: Parameters<AuthzEvidenceService['seal']>[3]) =>
      this.evidence.seal(table, op, id, claims, { approval: req.id });
    const at = new Date(Math.floor(now.getTime()));
    switch (req.action as A7ApprovalAction) {
      case 'NOTIFICATION_TEMPLATE_APPROVE': {
        const v = await tx.notificationTemplateVersion.findUniqueOrThrow({ where: { id: req.targetId } });
        const t = await tx.notificationTemplate.findUniqueOrThrow({ where: { id: v.templateId } });
        let superseded: string | null = null;
        const prev = await tx.notificationTemplateVersion.findFirst({ where: { templateId: t.id, status: 'APPROVED' } });
        if (prev) {
          await tx.notificationTemplateVersion.update({ where: { id: prev.id }, data: { status: 'SUPERSEDED', authzEvidence: ev('notification_template_versions', 'U', prev.id, templateVersionClaims({ ...prev, status: 'SUPERSEDED' })) } });
          superseded = prev.id;
        }
        const nv = { ...v, status: 'APPROVED', approvalRequestId: req.id, approvedByStaffId: actor.staffId, approvedAt: at };
        await tx.notificationTemplateVersion.update({
          where: { id: v.id },
          data: { status: 'APPROVED', approvalRequestId: req.id, approvedByStaffId: actor.staffId, approvedAt: at, authzEvidence: ev('notification_template_versions', 'U', v.id, templateVersionClaims(nv)) },
        });
        const nt = { ...t, activeVersionId: v.id, version: t.version + 1 };
        await tx.notificationTemplate.update({ where: { id: t.id }, data: { activeVersionId: v.id, version: nt.version, authzEvidence: ev('notification_templates', 'U', t.id, templateClaims(nt)) } });
        await audit(A7_AUDIT.TEMPLATE_VERSION_APPROVED, 'notification_template_version', v.id, { templateId: t.id, templateKey: t.templateKey, versionNo: v.versionNo, contentHash: v.contentHash, superseded });
        return { templateId: t.id, templateVersionId: v.id, versionNo: v.versionNo, contentHash: v.contentHash, supersededVersionId: superseded, templateVersion: nt.version };
      }
      case 'NOTIFICATION_SEND':
      case 'CAMPAIGN_APPROVE': {
        const r = await tx.notificationRequest.findUniqueOrThrow({ where: { id: req.targetId } });
        const v = await tx.notificationRequestVersion.findUniqueOrThrow({ where: { id: r.currentVersionId! } });
        const status = req.action === 'NOTIFICATION_SEND' ? 'SCHEDULED' : 'APPROVED';
        const next = { ...r, status, approvalRequestId: req.id, approvedVersionId: v.id, approvedBindingHash: v.bindingHash, approvedAt: at, scheduledFor: v.scheduledFor, version: r.version + 1 };
        await tx.notificationRequest.update({
          where: { id: r.id },
          data: {
            status,
            approvalRequestId: req.id,
            approvedVersionId: v.id,
            approvedBindingHash: v.bindingHash,
            approvedAt: at,
            scheduledFor: v.scheduledFor,
            version: next.version,
            authzEvidence: ev('notification_requests', 'U', r.id, requestClaims(next)),
          },
        });
        await audit(A7_AUDIT.REQUEST_APPROVED, 'notification_request', r.id, { reference: r.reference, kind: r.kind, toStatus: status, versionNo: v.versionNo, bindingHash: v.bindingHash });
        return { requestId: r.id, reference: r.reference, status, approvedVersionId: v.id, bindingHash: v.bindingHash, scheduledFor: v.scheduledFor?.toISOString() ?? null, version: next.version };
      }
      case 'NOTIFICATION_RETRY': {
        const d = await tx.notificationDelivery.findUniqueOrThrow({ where: { id: req.targetId } });
        const id = randomUUID();
        await tx.notificationDelivery.create({ data: { id, messageId: d.messageId, channel: d.channel, generation: d.generation + 1, status: 'QUEUED', nextAttemptAt: at, retryOfDeliveryId: d.id, retryApprovalId: req.id } });
        await audit(A7_AUDIT.RETRY_QUEUED, 'notification_delivery', d.id, { newDeliveryId: id, generation: d.generation + 1, channel: d.channel });
        return { retryOfDeliveryId: d.id, deliveryId: id, generation: d.generation + 1, status: 'QUEUED' };
      }
      case 'NOTIFICATION_SETTINGS_CHANGE': {
        const p = (req.payload ?? {}) as Payload;
        const settings = parseSettings(p.settings);
        const cur = await this.currentSettings(tx);
        const id = randomUUID();
        const values = { versionNo: cur.versionNo + 1, settings: settings as unknown as Prisma.InputJsonValue, approvalRequestId: req.id, requestedByStaffId: req.makerStaffId!, approvedByStaffId: actor.staffId };
        await tx.notificationSettingsVersion.create({ data: { id, ...values, settingsHash: '0'.repeat(64), authzEvidence: ev('notification_settings_versions', 'I', id, settingsClaims(values)) } });
        await audit(A7_AUDIT.SETTINGS_CHANGED, 'notification_settings', 'global', { versionNo: values.versionNo });
        return { settingsVersionId: id, versionNo: values.versionNo };
      }
      default:
        throw new Error(`Unhandled A7 action ${req.action}`);
    }
  }
}
