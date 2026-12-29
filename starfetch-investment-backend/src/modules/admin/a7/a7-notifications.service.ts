import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { StaffStepUpService } from '../auth/services/staff-step-up.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { ADMIN_ERROR, adminError, forbidden, notFound, resourceVersionStale, validationFailed } from '../core/admin-errors';
import { lockStaffSet } from '../core/staff-locks';
import { ApprovalService, GovernanceCall, parseIfMatch, requireReason } from '../governance/approval.service';
import { isSuperAdminSingleActorRequest, SUPER_ADMIN_AUTHORIZATION_MODE } from '../governance/super-admin-authority';
import { PermissionResolver } from '../rbac/permission.resolver';
import { findDirectReplay, keyDigest, lockIdempotencyKey } from '../a4a5/a4a5-service-kit';
import { requireIdempotencyKey, onlyKeys, uuidOf } from '../a4a5/a4a5-common';
import { A7Approvals, MAX_DELIVERY_GENERATION } from './a7.handler';
import { a7BlockedError, a7PageOf, isoTs, mapA7WriteError, nameOf, newA7Reference, purposeOf, requestClaims, requestVersionClaims, templateClaims, templateVersionClaims, Tx } from './a7-common';
import { countAudience } from './a7-audience';
import { describeAudience, parseAudience, parseSchedule, parseSettings, parseTemplateContent, parseVariables, renderText } from './a7-rules';
import {
  A7_APPROVAL_ACTIONS,
  A7_AUDIT,
  A7_BLOCKERS,
  A7_LIMITS,
  A7_PERMISSIONS,
  A7_STEP_UP,
  A7Blocker,
  CAMPAIGN_OBJECTIVES,
  CHANNELS,
  D37_CONSENT_STANDARD_APPROVED,
  DELIVERY_STATUS_LABELS,
  DELIVERY_STATUSES,
  DeliveryStatus,
  REQUEST_STATUSES,
  TEMPLATE_AUDIENCES,
  TEMPLATE_CATEGORIES,
  TEMPLATE_VARIABLES,
  UNSUPPORTED_CHANNELS,
} from './a7.constants';

type Kind = 'MANUAL' | 'CAMPAIGN';
type Q = Record<string, string | undefined>;
const TEMPLATE_KEY_RE = /^[a-z][a-z0-9_.-]{2,63}$/;

function optEnum<T extends string>(v: string | undefined, allowed: readonly T[], field: string): T | undefined {
  if (v === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw validationFailed(`${field} must be one of ${allowed.join(', ')}.`);
  return v as T;
}

function requireIfMatch(call: GovernanceCall, what: string): number {
  const v = parseIfMatch(call.ifMatch);
  if (v === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, `An If-Match header with the ${what} is required.`);
  return v;
}

/**
 * Phase A7 — admin notifications and campaigns: channel status, templates (immutable versions), manual notifications,
 * campaigns, delivery history, typed settings and the staff inbox. Staging writes are direct (Idempotency-Key, If-Match,
 * session evidence); decisions are A2 approval requests (see a7.handler.ts); cancellation and publication need a fresh
 * step-up bound to the request version. Nothing here sends anything: delivery is the notification worker's job.
 */
@Injectable()
export class A7NotificationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalService,
    private readonly handler: A7Approvals,
    private readonly resolver: PermissionResolver,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    private readonly config: AdminConfigService,
    private readonly stepUp: StaffStepUpService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  private get db(): Tx {
    return this.prisma as unknown as Tx;
  }

  private async requireActor(tx: Tx, staffId: string, permission: string): Promise<void> {
    const [me] = await lockStaffSet(tx, [staffId]);
    if (!me || me.status !== 'ACTIVE' || me.recoveryReviewRequiredAt !== null) throw forbidden();
    const perms = await this.resolver.resolve(staffId, tx);
    if (!perms.permissions.includes(permission)) throw forbidden('You do not have permission for this action.', { requiredPermission: permission });
  }

  private kindFeature(kind: Kind): void {
    this.handler.assertFeature(kind === 'CAMPAIGN' ? 'CAMPAIGNS' : 'NOTIFICATIONS');
  }

  // ── Channels ────────────────────────────────────────────────────────────

  /** Honest channel status. No host names, ports, user names or secrets — only states. */
  async channels() {
    const now = this.clock.now();
    const last = await this.prisma.notificationDeliveryAttempt.findFirst({ orderBy: { startedAt: 'desc' }, select: { startedAt: true } });
    const a7 = this.config.a7;
    return {
      asOf: now.toISOString(),
      channels: [
        { channel: 'IN_APP', status: 'AVAILABLE', strongestState: 'READ', providerConfirmation: false, note: 'Stored in the recipient inbox when the message is created (DELIVERED); READ when opened.' },
        {
          channel: 'EMAIL',
          status: a7.email ? 'AVAILABLE' : a7.smtpInvalid ? 'MISCONFIGURED' : a7.smtpConfigured ? 'DISABLED' : 'NOT_CONFIGURED',
          strongestState: 'ACCEPTED',
          providerConfirmation: false,
          note: 'Sent through the existing SMTP relay by the notification worker. ACCEPTED means the relay accepted the message; delivery to the mailbox is never confirmed.',
        },
        ...UNSUPPORTED_CHANNELS.map((c) => ({ channel: c, status: 'UNSUPPORTED', strongestState: null, providerConfirmation: false, note: 'No provider is integrated.' })),
      ],
      features: {
        notifications: this.config.notificationsEnabled,
        campaigns: this.config.campaignsEnabled,
        events: this.config.notificationEventsEnabled,
        investorInbox: a7.investorInbox,
        marketingDelivery: a7.marketingDelivery ? 'ENABLED' : 'BLOCKED',
        marketingBlocker: D37_CONSENT_STANDARD_APPROVED ? null : 'D-37_CONSENT_STANDARD_UNRESOLVED',
      },
      dispatcher: { configuredIn: 'NOTIFICATION_WORKER', lastAttemptAt: isoTs(last?.startedAt ?? null) },
    };
  }

  // ── Templates ───────────────────────────────────────────────────────────

  private versionView(v: Prisma.NotificationTemplateVersionGetPayload<object>) {
    return {
      id: v.id,
      templateId: v.templateId,
      versionNo: v.versionNo,
      status: v.status,
      channels: v.channels,
      subject: v.subject,
      bodyText: v.bodyText,
      inAppTitle: v.inAppTitle,
      inAppBody: v.inAppBody,
      ctaUrl: v.ctaUrl,
      variables: v.variables,
      contentHash: v.contentHash,
      createdByStaffId: v.createdByStaffId,
      approvalRequestId: v.approvalRequestId,
      approvedByStaffId: v.approvedByStaffId,
      approvedAt: isoTs(v.approvedAt),
      createdAt: v.createdAt.toISOString(),
    };
  }

  private templateView(t: Prisma.NotificationTemplateGetPayload<object>, active: Prisma.NotificationTemplateVersionGetPayload<object> | null) {
    return {
      id: t.id,
      templateKey: t.templateKey,
      name: t.name,
      category: t.category,
      audience: t.audience,
      eventType: t.eventType,
      system: t.eventType !== null,
      status: t.status,
      version: t.version,
      etag: `"${t.version}"`,
      activeVersion: active ? { id: active.id, versionNo: active.versionNo, contentHash: active.contentHash, channels: active.channels, approvedAt: isoTs(active.approvedAt) } : null,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
    };
  }

  async listTemplates(q: Q) {
    const { page, pageSize } = a7PageOf(q);
    const category = optEnum(q.category, TEMPLATE_CATEGORIES, 'category');
    const audience = optEnum(q.audience, TEMPLATE_AUDIENCES, 'audience');
    const status = optEnum(q.status, ['ACTIVE', 'RETIRED'] as const, 'status');
    const where: Prisma.NotificationTemplateWhereInput = { ...(category ? { category } : {}), ...(audience ? { audience } : {}), ...(status ? { status } : {}) };
    const [total, rows] = await Promise.all([
      this.prisma.notificationTemplate.count({ where }),
      this.prisma.notificationTemplate.findMany({ where, orderBy: [{ templateKey: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    const ids = rows.map((r) => r.activeVersionId).filter((x): x is string => !!x);
    const act = new Map((await this.prisma.notificationTemplateVersion.findMany({ where: { id: { in: ids } } })).map((v) => [v.id, v]));
    return { items: rows.map((t) => this.templateView(t, t.activeVersionId ? (act.get(t.activeVersionId) ?? null) : null)), page, pageSize, total };
  }

  async getTemplate(viewerId: string, id: string) {
    const t = await this.prisma.notificationTemplate.findUnique({ where: { id } });
    if (!t) throw notFound('The template');
    const versions = await this.prisma.notificationTemplateVersion.findMany({ where: { templateId: id }, orderBy: { versionNo: 'desc' }, take: 50 });
    const active = versions.find((v) => v.id === t.activeVersionId) ?? null;
    const perms = (await this.resolver.resolve(viewerId)).permissions;
    const pending = await this.prisma.adminApprovalRequest.findMany({
      where: { status: 'PENDING', action: 'NOTIFICATION_TEMPLATE_APPROVE', targetId: { in: versions.map((v) => v.id) } },
      select: { id: true, targetId: true },
    });
    const draft = versions.find((v) => v.status === 'DRAFT') ?? null;
    return {
      ...this.templateView(t, active),
      versions: versions.map((v) => ({ ...this.versionView(v), pendingApprovalRequestId: pending.find((p) => p.targetId === v.id)?.id ?? null })),
      variableCatalogue: TEMPLATE_VARIABLES,
      availableActions: {
        draftVersion: { state: !perms.includes(A7_PERMISSIONS.templatesManage) ? 'DENIED' : draft ? 'BLOCKED' : t.status !== 'ACTIVE' ? 'BLOCKED' : 'AVAILABLE', blockers: draft ? [A7_BLOCKERS.TEMPLATE_VERSION_NOT_DRAFT] : [] },
        requestApproval: {
          state: !draft ? 'UNAVAILABLE' : pending.some((p) => p.targetId === draft.id) ? 'PENDING_APPROVAL' : !perms.includes(A7_PERMISSIONS.templatesManage) ? 'DENIED' : 'AVAILABLE',
          requiredPermission: A7_APPROVAL_ACTIONS.NOTIFICATION_TEMPLATE_APPROVE.maker,
          checkerPermission: A7_APPROVAL_ACTIONS.NOTIFICATION_TEMPLATE_APPROVE.checker,
          targetId: draft?.id ?? null,
          stepUp: draft ? { operation: 'governance.request.NOTIFICATION_TEMPLATE_APPROVE', targetType: 'notification_template_version', targetId: draft.id, targetVersion: t.version } : null,
          blockers: [],
        },
      },
    };
  }

  /** POST /notifications/templates — a new investor template (TRANSACTIONAL or MARKETING) with its first DRAFT version. */
  async createTemplate(call: GovernanceCall, b: Record<string, unknown>) {
    this.handler.assertFeature('NOTIFICATIONS');
    const key = requireIdempotencyKey(call.idempotencyKey);
    onlyKeys(b, ['templateKey', 'name', 'category', 'content']);
    if (typeof b.templateKey !== 'string' || !TEMPLATE_KEY_RE.test(b.templateKey)) throw validationFailed('templateKey must match ^[a-z][a-z0-9_.-]{2,63}$.');
    const templateKey = b.templateKey;
    const name = nameOf(b.name);
    if (b.category !== 'TRANSACTIONAL' && b.category !== 'MARKETING') throw validationFailed('category must be TRANSACTIONAL or MARKETING (SECURITY and INTERNAL templates are system templates).');
    const category = b.category;
    const { settings } = await this.handler.currentSettings(this.db);
    const content = parseTemplateContent(objectOrEmpty(b.content, 'content'), { audience: 'INVESTOR', category, allowedHosts: settings.allowedLinkHosts });
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, [A7_AUDIT.TEMPLATE_CREATED], call.contentSha256);
    if (replay) return this.getTemplate(call.session.staffId, replay);
    const id = randomUUID();
    const vid = randomUUID();
    let target: string = id;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        const again = await findDirectReplay(tx, call.session.staffId, key, [A7_AUDIT.TEMPLATE_CREATED], call.contentSha256);
        if (again) {
          target = again;
          return;
        }
        await this.requireActor(tx, call.session.staffId, A7_PERMISSIONS.templatesManage);
        if (await tx.notificationTemplate.findUnique({ where: { templateKey }, select: { id: true } })) throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.CONFLICT, 'A template with this key already exists.');
        const tv = { templateKey, name, category, audience: 'INVESTOR', eventType: null, status: 'ACTIVE', activeVersionId: null, version: 1, createdByStaffId: call.session.staffId };
        await tx.notificationTemplate.create({ data: { id, ...tv, authzEvidence: this.evidence.seal('notification_templates', 'I', id, templateClaims(tv), { session: call.session.sessionId }) } });
        const vv = { templateId: id, versionNo: 1, status: 'DRAFT', ...content, createdByStaffId: call.session.staffId, approvalRequestId: null, approvedByStaffId: null, approvedAt: null };
        await tx.notificationTemplateVersion.create({ data: { id: vid, ...vv, contentHash: '0'.repeat(64), authzEvidence: this.evidence.seal('notification_template_versions', 'I', vid, templateVersionClaims(vv), { session: call.session.sessionId }) } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: A7_AUDIT.TEMPLATE_CREATED,
          targetType: 'notification_template',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { templateKey, category, versionNo: 1, templateVersionId: vid, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapA7WriteError(e, A7_BLOCKERS.TEMPLATE_VERSION_NOT_DRAFT);
    }
    return this.getTemplate(call.session.staffId, target);
  }

  /** POST /notifications/templates/{id}/versions — a new DRAFT version (content only; one open draft per template). */
  async createTemplateVersion(call: GovernanceCall, templateId: string, b: Record<string, unknown>) {
    this.handler.assertFeature('NOTIFICATIONS');
    const key = requireIdempotencyKey(call.idempotencyKey);
    onlyKeys(b, ['content']);
    const t0 = await this.prisma.notificationTemplate.findUnique({ where: { id: templateId } });
    if (!t0) throw notFound('The template');
    const { settings } = await this.handler.currentSettings(this.db);
    const content = parseTemplateContent(objectOrEmpty(b.content, 'content'), { audience: t0.audience as 'INVESTOR' | 'STAFF', category: t0.category as never, allowedHosts: settings.allowedLinkHosts });
    if (t0.eventType) {
      // System event templates: the variables are fixed by the event (only the wording changes).
      const active = t0.activeVersionId ? await this.prisma.notificationTemplateVersion.findUnique({ where: { id: t0.activeVersionId } }) : await this.prisma.notificationTemplateVersion.findFirst({ where: { templateId, versionNo: 1 } });
      const allowed = new Set(active?.variables ?? []);
      for (const v of content.variables) if (!allowed.has(v)) throw validationFailed(`Variable ${v} is not provided by event ${t0.eventType}.`);
    }
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, [A7_AUDIT.TEMPLATE_VERSION_DRAFTED], call.contentSha256, templateId);
    if (replay) return this.getTemplate(call.session.staffId, replay);
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        if (await findDirectReplay(tx, call.session.staffId, key, [A7_AUDIT.TEMPLATE_VERSION_DRAFTED], call.contentSha256, templateId)) return;
        await this.requireActor(tx, call.session.staffId, A7_PERMISSIONS.templatesManage);
        await tx.$queryRaw`SELECT 1 FROM "notification_templates" WHERE "id" = ${templateId}::uuid FOR UPDATE`;
        const t = await tx.notificationTemplate.findUniqueOrThrow({ where: { id: templateId } });
        if (t.status !== 'ACTIVE') throw a7BlockedError([A7_BLOCKERS.TEMPLATE_RETIRED]);
        if (await tx.notificationTemplateVersion.findFirst({ where: { templateId, status: 'DRAFT' }, select: { id: true } })) {
          throw a7BlockedError([A7_BLOCKERS.TEMPLATE_VERSION_NOT_DRAFT], 'This template already has an open DRAFT version.');
        }
        const last = await tx.notificationTemplateVersion.findFirst({ where: { templateId }, orderBy: { versionNo: 'desc' }, select: { versionNo: true } });
        const vid = randomUUID();
        const vv = { templateId, versionNo: (last?.versionNo ?? 0) + 1, status: 'DRAFT', ...content, createdByStaffId: call.session.staffId, approvalRequestId: null, approvedByStaffId: null, approvedAt: null };
        await tx.notificationTemplateVersion.create({ data: { id: vid, ...vv, contentHash: '0'.repeat(64), authzEvidence: this.evidence.seal('notification_template_versions', 'I', vid, templateVersionClaims(vv), { session: call.session.sessionId }) } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: A7_AUDIT.TEMPLATE_VERSION_DRAFTED,
          targetType: 'notification_template',
          targetId: templateId,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { templateVersionId: vid, versionNo: vv.versionNo, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapA7WriteError(e, A7_BLOCKERS.TEMPLATE_VERSION_NOT_DRAFT);
    }
    return this.getTemplate(call.session.staffId, templateId);
  }

  /** POST /notifications/template-versions/{id}/approval-requests — NOTIFICATION_TEMPLATE_APPROVE (If-Match = template version). */
  async requestTemplateApproval(call: GovernanceCall, versionId: string, b: Record<string, unknown>) {
    onlyKeys(b, ['reason']);
    const reason = requireReason(b.reason);
    const v = await this.prisma.notificationTemplateVersion.findUnique({ where: { id: versionId } });
    if (!v) throw notFound('The template version');
    const t = await this.prisma.notificationTemplate.findUniqueOrThrow({ where: { id: v.templateId } });
    return this.approvals.createTargeted(call, {
      action: 'NOTIFICATION_TEMPLATE_APPROVE',
      targetId: versionId,
      payload: { templateId: t.id, templateKey: t.templateKey, category: t.category, versionNo: v.versionNo, contentHash: v.contentHash, channels: v.channels },
      reason,
    });
  }

  // ── Manual notifications and campaigns ─────────────────────────────────────

  private async requestVersionView(v: Prisma.NotificationRequestVersionGetPayload<object> | null) {
    if (!v) return null;
    return {
      id: v.id,
      versionNo: v.versionNo,
      templateVersionId: v.templateVersionId,
      contentHash: v.contentHash,
      purpose: v.purpose,
      productId: v.productId,
      variables: v.variables,
      audience: v.audience,
      audienceDescription: describeAudience(parseAudience(v.audience)),
      channels: v.channels,
      scheduledFor: isoTs(v.scheduledFor),
      bindingHash: v.bindingHash,
      createdByStaffId: v.createdByStaffId,
      createdAt: v.createdAt.toISOString(),
    };
  }

  private requestSummary(r: Prisma.NotificationRequestGetPayload<object>) {
    return {
      id: r.id,
      kind: r.kind,
      reference: r.reference,
      name: r.name,
      objective: r.objective,
      status: r.status,
      version: r.version,
      etag: `"${r.version}"`,
      createdByStaffId: r.createdByStaffId,
      approvalRequestId: r.approvalRequestId,
      approvedAt: isoTs(r.approvedAt),
      publishedAt: isoTs(r.publishedAt),
      publishedByStaffId: r.publishedByStaffId,
      scheduledFor: isoTs(r.scheduledFor),
      cancelledAt: isoTs(r.cancelledAt),
      cancelledByStaffId: r.cancelledByStaffId,
      cancelReason: r.cancelReason,
      // Fan-out progress (read-only): the recipient limit frozen at start and, when the dispatcher refused to widen the
      // audience (AUDIENCE_EXCEEDS_CAP / RECIPIENT_CAP_REDUCED / REQUEST_VERSION_MISSING), the persisted hold.
      dispatch: {
        startedAt: isoTs(r.fanoutStartedAt),
        completedAt: isoTs(r.fanoutCompletedAt),
        recipientCount: r.recipientCount,
        recipientLimit: r.fanoutRecipientLimit,
        hold: r.fanoutHoldReason ? { reason: r.fanoutHoldReason, heldAt: isoTs(r.fanoutHeldAt) } : null,
      },
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  async listRequests(kind: Kind, q: Q) {
    this.kindFeature(kind);
    const { page, pageSize } = a7PageOf(q);
    const status = optEnum(q.status, REQUEST_STATUSES, 'status');
    const where: Prisma.NotificationRequestWhereInput = { kind, ...(status ? { status } : {}) };
    const [total, rows] = await Promise.all([
      this.prisma.notificationRequest.count({ where }),
      this.prisma.notificationRequest.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { items: rows.map((r) => this.requestSummary(r)), page, pageSize, total };
  }

  private async deliveryCounts(requestId: string): Promise<Record<DeliveryStatus, number>> {
    const rows = await this.prisma.$queryRaw<Array<{ status: string; n: bigint }>>`
      SELECT d."status", count(*)::bigint AS n FROM "notification_deliveries" d JOIN "notification_messages" m ON m."id" = d."messageId"
       WHERE m."requestId" = ${requestId}::uuid GROUP BY d."status"`;
    const out = Object.fromEntries(DELIVERY_STATUSES.map((s) => [s, 0])) as Record<DeliveryStatus, number>;
    for (const r of rows) out[r.status as DeliveryStatus] = Number(r.n);
    return out;
  }

  async getRequest(kind: Kind, viewerId: string, id: string) {
    this.kindFeature(kind);
    const r = await this.prisma.notificationRequest.findUnique({ where: { id } });
    if (!r || r.kind !== kind) throw notFound(kind === 'CAMPAIGN' ? 'The campaign' : 'The notification');
    const [cur, appr] = await Promise.all([
      r.currentVersionId ? this.prisma.notificationRequestVersion.findUnique({ where: { id: r.currentVersionId } }) : null,
      r.approvedVersionId ? this.prisma.notificationRequestVersion.findUnique({ where: { id: r.approvedVersionId } }) : null,
    ]);
    const resolved = await this.resolver.resolve(viewerId);
    const perms = resolved.permissions;
    const action = kind === 'CAMPAIGN' ? 'CAMPAIGN_APPROVE' : 'NOTIFICATION_SEND';
    const [pending, approval] = await Promise.all([
      this.prisma.adminApprovalRequest.findFirst({ where: { status: 'PENDING', action, targetId: id }, select: { id: true } }),
      r.approvalRequestId
        ? this.prisma.adminApprovalRequest.findUnique({
            where: { id: r.approvalRequestId },
            select: { makerStaffId: true, checkerStaffId: true, authorizationMode: true, action: true, targetType: true, targetId: true },
          })
        : Promise.resolve(null),
    ]);
    const singleActorPublish = !!approval && approval.checkerStaffId === viewerId && approval.action === 'CAMPAIGN_APPROVE' &&
      approval.targetType === 'notification_request' && approval.targetId === id &&
      approval.makerStaffId === r.createdByStaffId && appr?.createdByStaffId === r.createdByStaffId &&
      isSuperAdminSingleActorRequest(approval, viewerId, resolved.roles, this.config.superAdminFullAuthorityEnabled);
    const publisherActorBlocked = (approval?.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && !singleActorPublish) ||
      (r.createdByStaffId === viewerId && !singleActorPublish);
    const editPerm = kind === 'CAMPAIGN' ? A7_PERMISSIONS.campaignsDraft : A7_PERMISSIONS.compose;
    const cancelPerm = kind === 'CAMPAIGN' ? A7_PERMISSIONS.campaignsPublish : A7_PERMISSIONS.schedule;
    const cancelOp = kind === 'CAMPAIGN' ? A7_STEP_UP.campaignCancel : A7_STEP_UP.cancel;
    const marketingBlocked = !this.config.a7.marketingDelivery;
    return {
      ...this.requestSummary(r),
      currentVersion: await this.requestVersionView(cur),
      approvedVersion: await this.requestVersionView(appr),
      deliveryCounts: await this.deliveryCounts(id),
      pendingApprovalRequestId: pending?.id ?? null,
      availableActions: {
        edit: { state: !perms.includes(editPerm) ? 'DENIED' : r.status !== 'DRAFT' ? 'UNAVAILABLE' : pending ? 'PENDING_APPROVAL' : 'AVAILABLE', requiredPermission: editPerm, blockers: [] },
        submit: {
          state: r.status !== 'DRAFT' ? 'UNAVAILABLE' : pending ? 'PENDING_APPROVAL' : !perms.includes(editPerm) ? 'DENIED' : 'AVAILABLE',
          requiredPermission: A7_APPROVAL_ACTIONS[action].maker,
          checkerPermission: A7_APPROVAL_ACTIONS[action].checker,
          stepUp: r.status === 'DRAFT' ? { operation: `governance.request.${action}`, targetType: 'notification_request', targetId: id, targetVersion: r.version } : null,
          blockers: [],
        },
        cancel: {
          state: ['COMPLETED', 'CANCELLED'].includes(r.status) ? 'UNAVAILABLE' : !perms.includes(cancelPerm) ? 'DENIED' : 'AVAILABLE',
          requiredPermission: cancelPerm,
          stepUp: ['COMPLETED', 'CANCELLED'].includes(r.status) ? null : { operation: cancelOp.operation, targetType: 'notification_request', targetId: id, targetVersion: r.version },
          blockers: [],
        },
        ...(kind === 'CAMPAIGN'
          ? {
              publish: {
                state: r.status !== 'APPROVED' ? 'UNAVAILABLE' : !perms.includes(A7_PERMISSIONS.campaignsPublish) ? 'DENIED' : marketingBlocked || publisherActorBlocked ? 'BLOCKED' : 'AVAILABLE',
                requiredPermission: A7_PERMISSIONS.campaignsPublish,
                stepUp: r.status === 'APPROVED' ? { operation: A7_STEP_UP.publish.operation, targetType: 'notification_request', targetId: id, targetVersion: r.version } : null,
                blockers: [...(marketingBlocked ? [A7_BLOCKERS.MARKETING_DELIVERY_BLOCKED] : []), ...(publisherActorBlocked ? [A7_BLOCKERS.PUBLISHER_NOT_INDEPENDENT] : [])],
              },
            }
          : {}),
      },
    };
  }

  /** Validated content of a new request version (template binding, variables, audience, channels, schedule, product). */
  private async parseVersionInput(kind: Kind, b: Record<string, unknown>, now: Date) {
    const templateVersionId = uuidOf(b.templateVersionId, 'templateVersionId');
    const tv = await this.prisma.notificationTemplateVersion.findUnique({ where: { id: templateVersionId } });
    if (!tv) throw notFound('The template version');
    const t = await this.prisma.notificationTemplate.findUniqueOrThrow({ where: { id: tv.templateId } });
    if (tv.status !== 'APPROVED') throw a7BlockedError([A7_BLOCKERS.TEMPLATE_VERSION_NOT_APPROVED], 'Only an APPROVED template version can be used.');
    if (t.status !== 'ACTIVE') throw a7BlockedError([A7_BLOCKERS.TEMPLATE_RETIRED]);
    const okCategory = t.audience === 'INVESTOR' && t.eventType === null && (kind === 'CAMPAIGN' ? t.category === 'MARKETING' : t.category === 'TRANSACTIONAL');
    if (!okCategory) throw a7BlockedError([A7_BLOCKERS.TEMPLATE_CATEGORY_MISMATCH], kind === 'CAMPAIGN' ? 'A campaign uses a MARKETING investor template.' : 'A manual notification uses a TRANSACTIONAL investor template (not a system event template).');
    const variables = parseVariables(b.variables, tv.variables);
    const audience = parseAudience(b.audience);
    if (!Array.isArray(b.channels) || b.channels.length < 1) throw validationFailed('channels must list IN_APP and/or EMAIL.');
    const channels = [...new Set(b.channels as unknown[])].map((c) => {
      if (typeof c !== 'string' || !(CHANNELS as readonly string[]).includes(c)) throw validationFailed('channels must list IN_APP and/or EMAIL (SMS and PUSH are unsupported).');
      if (!tv.channels.includes(c)) throw validationFailed(`The template version does not support ${c}.`);
      return c;
    });
    channels.sort((a, c) => CHANNELS.indexOf(a as never) - CHANNELS.indexOf(c as never));
    const scheduledFor = parseSchedule(b.scheduledFor, now);
    const purpose = purposeOf(b.purpose);
    let productId: string | null = null;
    if (b.productId !== undefined && b.productId !== null) {
      if (kind !== 'CAMPAIGN') throw validationFailed('productId is only allowed on campaigns.');
      productId = uuidOf(b.productId, 'productId');
      const p = await this.prisma.product.findUnique({ where: { id: productId }, select: { status: true } });
      if (p?.status !== 'PUBLISHED') throw a7BlockedError([A7_BLOCKERS.PRODUCT_REFERENCE_INVALID], 'A campaign may only reference a PUBLISHED product.');
    }
    return { templateVersionId, contentHash: tv.contentHash, purpose, productId, variables, audience, channels, scheduledFor };
  }

  /** POST /notifications/requests | /campaigns — a DRAFT with its first version. */
  async createRequest(kind: Kind, call: GovernanceCall, b: Record<string, unknown>) {
    this.kindFeature(kind);
    const key = requireIdempotencyKey(call.idempotencyKey);
    onlyKeys(b, kind === 'CAMPAIGN' ? ['name', 'objective', 'templateVersionId', 'purpose', 'productId', 'variables', 'audience', 'channels', 'scheduledFor'] : ['name', 'templateVersionId', 'purpose', 'variables', 'audience', 'channels', 'scheduledFor']);
    const name = nameOf(b.name);
    let objective: string | null = null;
    if (kind === 'CAMPAIGN') {
      if (typeof b.objective !== 'string' || !(CAMPAIGN_OBJECTIVES as readonly string[]).includes(b.objective)) throw validationFailed(`objective must be one of ${CAMPAIGN_OBJECTIVES.join(', ')}.`);
      objective = b.objective;
    }
    const content = await this.parseVersionInput(kind, b, this.clock.now());
    const auditAction = A7_AUDIT.REQUEST_CREATED;
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, [auditAction], call.contentSha256);
    if (replay) return this.getRequest(kind, call.session.staffId, replay);
    const id = randomUUID();
    const vid = randomUUID();
    let target: string = id;
    const perm = kind === 'CAMPAIGN' ? A7_PERMISSIONS.campaignsDraft : A7_PERMISSIONS.compose;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        const again = await findDirectReplay(tx, call.session.staffId, key, [auditAction], call.contentSha256);
        if (again) {
          target = again;
          return;
        }
        await this.requireActor(tx, call.session.staffId, perm);
        const base = {
          kind,
          reference: newA7Reference(kind === 'CAMPAIGN' ? 'SFC' : 'SFN'),
          name,
          objective,
          status: 'DRAFT',
          currentVersionId: null as string | null,
          version: 1,
          createdByStaffId: call.session.staffId,
          approvalRequestId: null,
          approvedVersionId: null,
          approvedBindingHash: null,
          approvedAt: null,
          publishedAt: null,
          publishedByStaffId: null,
          scheduledFor: null,
          cancelledAt: null,
          cancelledByStaffId: null,
          cancelReason: null,
        };
        await tx.notificationRequest.create({ data: { id, ...base, authzEvidence: this.evidence.seal('notification_requests', 'I', id, requestClaims(base), { session: call.session.sessionId }) } });
        await this.insertVersion(tx, call, id, vid, 1, content);
        const next = { ...base, currentVersionId: vid, version: 2 };
        await tx.notificationRequest.update({
          where: { id },
          data: { currentVersionId: vid, version: 2, authzEvidence: this.evidence.seal('notification_requests', 'U', id, requestClaims(next), { session: call.session.sessionId, actor: call.session.staffId }) },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: auditAction,
          targetType: 'notification_request',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { kind, reference: base.reference, versionNo: 1, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapA7WriteError(e, A7_BLOCKERS.REQUEST_NOT_DRAFT);
    }
    return this.getRequest(kind, call.session.staffId, target);
  }

  private async insertVersion(tx: Tx, call: GovernanceCall, requestId: string, vid: string, versionNo: number, c: Awaited<ReturnType<A7NotificationsService['parseVersionInput']>>) {
    const vv = {
      requestId,
      versionNo,
      templateVersionId: c.templateVersionId,
      contentHash: c.contentHash,
      purpose: c.purpose,
      productId: c.productId,
      variables: c.variables,
      audience: c.audience as unknown as Record<string, unknown>,
      channels: c.channels,
      scheduledFor: c.scheduledFor,
      createdByStaffId: call.session.staffId,
    };
    await tx.notificationRequestVersion.create({
      data: {
        id: vid,
        ...vv,
        variables: vv.variables as Prisma.InputJsonValue,
        audience: vv.audience as Prisma.InputJsonValue,
        bindingHash: '0'.repeat(64),
        authzEvidence: this.evidence.seal('notification_request_versions', 'I', vid, requestVersionClaims(vv), { session: call.session.sessionId }),
      },
    });
  }

  /** PATCH /notifications/requests/{id} | /campaigns/{id} — a new immutable version of a DRAFT (If-Match = request version). */
  async updateRequest(kind: Kind, call: GovernanceCall, id: string, b: Record<string, unknown>) {
    this.kindFeature(kind);
    const key = requireIdempotencyKey(call.idempotencyKey);
    const ifMatch = requireIfMatch(call, 'request version');
    onlyKeys(b, kind === 'CAMPAIGN' ? ['name', 'templateVersionId', 'purpose', 'productId', 'variables', 'audience', 'channels', 'scheduledFor'] : ['name', 'templateVersionId', 'purpose', 'variables', 'audience', 'channels', 'scheduledFor']);
    const name = b.name === undefined ? undefined : nameOf(b.name);
    const content = await this.parseVersionInput(kind, b, this.clock.now());
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, [A7_AUDIT.REQUEST_UPDATED], call.contentSha256, id);
    if (replay) return this.getRequest(kind, call.session.staffId, replay);
    const perm = kind === 'CAMPAIGN' ? A7_PERMISSIONS.campaignsDraft : A7_PERMISSIONS.compose;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        if (await findDirectReplay(tx, call.session.staffId, key, [A7_AUDIT.REQUEST_UPDATED], call.contentSha256, id)) return;
        await this.requireActor(tx, call.session.staffId, perm);
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "notification_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
        if (!rows.length) throw notFound('The request');
        const r = await tx.notificationRequest.findUniqueOrThrow({ where: { id } });
        if (r.kind !== kind) throw notFound('The request');
        if (r.version !== ifMatch) throw resourceVersionStale(r.version);
        if (r.status !== 'DRAFT') throw a7BlockedError([A7_BLOCKERS.REQUEST_NOT_DRAFT], 'Only a DRAFT can be edited.');
        const pending = await tx.adminApprovalRequest.findFirst({ where: { status: 'PENDING', targetType: 'notification_request', targetId: id }, select: { id: true } });
        if (pending) throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_ALREADY_PENDING, 'An approval request for this draft is pending; it must be decided or cancelled first.', { approvalRequestId: pending.id });
        const last = await tx.notificationRequestVersion.findFirst({ where: { requestId: id }, orderBy: { versionNo: 'desc' }, select: { versionNo: true } });
        const vid = randomUUID();
        const versionNo = (last?.versionNo ?? 0) + 1;
        await this.insertVersion(tx, call, id, vid, versionNo, content);
        const next = { ...r, name: name ?? r.name, currentVersionId: vid, version: r.version + 1 };
        await tx.notificationRequest.update({
          where: { id },
          data: { name: next.name, currentVersionId: vid, version: next.version, authzEvidence: this.evidence.seal('notification_requests', 'U', id, requestClaims(next), { session: call.session.sessionId, actor: call.session.staffId }) },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: A7_AUDIT.REQUEST_UPDATED,
          targetType: 'notification_request',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { kind, versionNo, version: next.version, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapA7WriteError(e, A7_BLOCKERS.REQUEST_NOT_DRAFT);
    }
    return this.getRequest(kind, call.session.staffId, id);
  }

  /** GET …/audience-preview — server-side count of eligible recipients now (no recipient list is ever returned). */
  async audiencePreview(kind: Kind, id: string) {
    this.kindFeature(kind);
    const r = await this.prisma.notificationRequest.findUnique({ where: { id } });
    if (!r || r.kind !== kind || !r.currentVersionId) throw notFound('The request');
    const v = await this.prisma.notificationRequestVersion.findUniqueOrThrow({ where: { id: r.currentVersionId } });
    const audience = parseAudience(v.audience);
    const { settings } = await this.handler.currentSettings(this.db);
    const asOf = this.clock.now();
    const count = await countAudience(this.prisma, audience);
    return {
      requestId: id,
      versionNo: v.versionNo,
      audience,
      description: describeAudience(audience),
      eligibleCount: count,
      asOf: asOf.toISOString(),
      recipientCap: settings.recipientCap,
      exceedsCap: count > settings.recipientCap,
      note: 'Eligibility (role, deactivation, account ownership; marketing consent for campaigns) is re-checked for every recipient at send time; the sent count can be lower.',
    };
  }

  /** POST …/approval-requests — NOTIFICATION_SEND / CAMPAIGN_APPROVE bound to the current version's binding hash. */
  async submitRequest(kind: Kind, call: GovernanceCall, id: string, b: Record<string, unknown>) {
    this.kindFeature(kind);
    onlyKeys(b, ['reason']);
    const reason = requireReason(b.reason);
    const r = await this.prisma.notificationRequest.findUnique({ where: { id } });
    if (!r || r.kind !== kind) throw notFound('The request');
    if (!r.currentVersionId) throw a7BlockedError([A7_BLOCKERS.REQUEST_VERSION_MISSING]);
    const v = await this.prisma.notificationRequestVersion.findUniqueOrThrow({ where: { id: r.currentVersionId } });
    const asOf = this.clock.now();
    const count = await countAudience(this.prisma, parseAudience(v.audience));
    return this.approvals.createTargeted(call, {
      action: kind === 'CAMPAIGN' ? 'CAMPAIGN_APPROVE' : 'NOTIFICATION_SEND',
      targetId: id,
      payload: {
        reference: r.reference,
        kind,
        name: r.name,
        versionNo: v.versionNo,
        requestVersionId: v.id,
        bindingHash: v.bindingHash,
        templateVersionId: v.templateVersionId,
        contentHash: v.contentHash,
        channels: v.channels,
        scheduledFor: isoTs(v.scheduledFor),
        audience: v.audience as Record<string, unknown>,
        audienceCount: count,
        audienceAsOf: asOf.toISOString(),
      },
      reason,
    });
  }

  /** POST …/cancel — DRAFT / APPROVED / SCHEDULED / DISPATCHING → CANCELLED (step-up, If-Match); unsent deliveries are cancelled. */
  async cancelRequest(kind: Kind, call: GovernanceCall, id: string, b: Record<string, unknown>) {
    this.kindFeature(kind);
    const key = requireIdempotencyKey(call.idempotencyKey);
    const ifMatch = requireIfMatch(call, 'request version');
    onlyKeys(b, ['reason']);
    const reason = requireReason(b.reason);
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, [A7_AUDIT.REQUEST_CANCELLED], call.contentSha256, id);
    if (replay) return this.getRequest(kind, call.session.staffId, replay);
    const perm = kind === 'CAMPAIGN' ? A7_PERMISSIONS.campaignsPublish : A7_PERMISSIONS.schedule;
    const op = kind === 'CAMPAIGN' ? A7_STEP_UP.campaignCancel : A7_STEP_UP.cancel;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        if (await findDirectReplay(tx, call.session.staffId, key, [A7_AUDIT.REQUEST_CANCELLED], call.contentSha256, id)) return;
        await this.requireActor(tx, call.session.staffId, perm);
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "notification_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
        if (!rows.length) throw notFound('The request');
        const r = await tx.notificationRequest.findUniqueOrThrow({ where: { id } });
        if (r.kind !== kind) throw notFound('The request');
        if (r.version !== ifMatch) throw resourceVersionStale(r.version);
        if (['COMPLETED', 'CANCELLED'].includes(r.status)) throw a7BlockedError([A7_BLOCKERS.REQUEST_NOT_CANCELLABLE], 'This request can no longer be cancelled.');
        await this.stepUp.consumeGrant(tx, call.session, call.stepUp, { operation: op.operation, targetType: op.targetType, targetId: id, targetVersion: r.version, payloadHash: call.contentSha256 });
        const now = new Date(Math.floor(this.clock.now().getTime()));
        const next = { ...r, status: 'CANCELLED', cancelledAt: now, cancelledByStaffId: call.session.staffId, cancelReason: reason, version: r.version + 1 };
        await tx.notificationRequest.update({
          where: { id },
          data: {
            status: 'CANCELLED',
            cancelledAt: now,
            cancelledByStaffId: call.session.staffId,
            cancelReason: reason,
            version: next.version,
            authzEvidence: this.evidence.seal('notification_requests', 'U', id, requestClaims(next), { session: call.session.sessionId, actor: call.session.staffId }),
          },
        });
        // Not-yet-claimed deliveries of this request stop here (a SENDING one finishes; the worker re-checks the request).
        const cancelled = await tx.$executeRaw`
          UPDATE "notification_deliveries" d SET "status" = 'CANCELLED', "cancelledAt" = ${now}, "nextAttemptAt" = NULL, "updatedAt" = ${now}
            FROM "notification_messages" m WHERE m."id" = d."messageId" AND m."requestId" = ${id}::uuid AND d."status" IN ('QUEUED', 'RETRYING')`;
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: A7_AUDIT.REQUEST_CANCELLED,
          targetType: 'notification_request',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { kind, fromStatus: r.status, toStatus: 'CANCELLED', cancelledDeliveries: cancelled, version: next.version, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapA7WriteError(e, A7_BLOCKERS.REQUEST_NOT_CANCELLABLE);
    }
    return this.getRequest(kind, call.session.staffId, id);
  }

  /** POST /campaigns/{id}/publish — APPROVED → SCHEDULED by a person other than the author. BLOCKED while D-37 is unresolved. */
  async publishCampaign(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    this.kindFeature('CAMPAIGN');
    const key = requireIdempotencyKey(call.idempotencyKey);
    const ifMatch = requireIfMatch(call, 'campaign version');
    onlyKeys(b, []);
    if (!this.config.a7.marketingDelivery) {
      throw a7BlockedError([A7_BLOCKERS.MARKETING_DELIVERY_BLOCKED], 'Marketing delivery is blocked until the marketing consent standard (D-37) is approved and marketing delivery is separately enabled.');
    }
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, [A7_AUDIT.CAMPAIGN_PUBLISHED], call.contentSha256, id);
    if (replay) return this.getRequest('CAMPAIGN', call.session.staffId, replay);
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        if (await findDirectReplay(tx, call.session.staffId, key, [A7_AUDIT.CAMPAIGN_PUBLISHED], call.contentSha256, id)) return;
        await this.requireActor(tx, call.session.staffId, A7_PERMISSIONS.campaignsPublish);
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "notification_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
        if (!rows.length) throw notFound('The campaign');
        const r = await tx.notificationRequest.findUniqueOrThrow({ where: { id } });
        if (r.kind !== 'CAMPAIGN') throw notFound('The campaign');
        if (r.version !== ifMatch) throw resourceVersionStale(r.version);
        if (r.status !== 'APPROVED') throw a7BlockedError([A7_BLOCKERS.REQUEST_NOT_APPROVED]);
        const [approval, actorPermissions, approvedVersion] = await Promise.all([
          r.approvalRequestId
            ? tx.adminApprovalRequest.findUnique({
                where: { id: r.approvalRequestId },
                select: { makerStaffId: true, checkerStaffId: true, authorizationMode: true, action: true, targetType: true, targetId: true },
              })
            : Promise.resolve(null),
          this.resolver.resolve(call.session.staffId, tx),
          r.approvedVersionId
            ? tx.notificationRequestVersion.findUnique({ where: { id: r.approvedVersionId }, select: { createdByStaffId: true } })
            : Promise.resolve(null),
        ]);
        const singleActor = !!approval && approval.checkerStaffId === call.session.staffId && approval.action === 'CAMPAIGN_APPROVE' &&
          approval.targetType === 'notification_request' && approval.targetId === id &&
          approval.makerStaffId === r.createdByStaffId && approvedVersion?.createdByStaffId === r.createdByStaffId &&
          isSuperAdminSingleActorRequest(approval, call.session.staffId, actorPermissions.roles, this.config.superAdminFullAuthorityEnabled);
        if (approval?.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && !singleActor) {
          throw a7BlockedError([A7_BLOCKERS.PUBLISHER_NOT_INDEPENDENT], 'This campaign is bound to one active Super Admin across draft authoring, approval and publication.');
        }
        if (r.createdByStaffId === call.session.staffId && !singleActor) throw a7BlockedError([A7_BLOCKERS.PUBLISHER_NOT_INDEPENDENT], 'A campaign is published by a person other than its author unless the signed Super Admin single-actor policy applies.');
        const now = new Date(Math.floor(this.clock.now().getTime()));
        if (r.scheduledFor && r.scheduledFor.getTime() <= now.getTime()) throw a7BlockedError([A7_BLOCKERS.SCHEDULE_IN_PAST]);
        await this.stepUp.consumeGrant(tx, call.session, call.stepUp, { operation: A7_STEP_UP.publish.operation, targetType: A7_STEP_UP.publish.targetType, targetId: id, targetVersion: r.version, payloadHash: call.contentSha256 });
        const next = { ...r, status: 'SCHEDULED', publishedAt: now, publishedByStaffId: call.session.staffId, version: r.version + 1 };
        await tx.notificationRequest.update({
          where: { id },
          data: { status: 'SCHEDULED', publishedAt: now, publishedByStaffId: call.session.staffId, version: next.version, authzEvidence: this.evidence.seal('notification_requests', 'U', id, requestClaims(next), { session: call.session.sessionId, actor: call.session.staffId }) },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: A7_AUDIT.CAMPAIGN_PUBLISHED,
          targetType: 'notification_request',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: {
            fromStatus: 'APPROVED',
            toStatus: 'SCHEDULED',
            version: next.version,
            requestDigest: keyDigest(key),
            bodyDigest: call.contentSha256,
            approvalRequestId: r.approvalRequestId,
            decisionMode: singleActor ? 'SUPER_ADMIN_SINGLE_ACTOR' : 'MAKER_CHECKER',
          },
        });
      });
    } catch (e) {
      mapA7WriteError(e, A7_BLOCKERS.REQUEST_NOT_APPROVED);
    }
    return this.getRequest('CAMPAIGN', call.session.staffId, id);
  }

  // ── Deliveries ──────────────────────────────────────────────────────────

  private deliveryView(d: Prisma.NotificationDeliveryGetPayload<object>, m?: { requestId: string | null; eventId: string | null; recipientKind: string; recipientUserId: string | null; recipientStaffId: string | null; category: string }) {
    return {
      id: d.id,
      messageId: d.messageId,
      channel: d.channel,
      generation: d.generation,
      status: d.status,
      statusLabel: DELIVERY_STATUS_LABELS[d.status as DeliveryStatus] ?? d.status,
      attemptCount: d.attemptCount,
      nextAttemptAt: isoTs(d.nextAttemptAt),
      lastErrorCode: d.lastErrorCode,
      suppressionReason: d.suppressionReason,
      retryOfDeliveryId: d.retryOfDeliveryId,
      retryApprovalId: d.retryApprovalId,
      queuedAt: d.queuedAt.toISOString(),
      acceptedAt: isoTs(d.acceptedAt),
      deliveredAt: isoTs(d.deliveredAt),
      readAt: isoTs(d.readAt),
      failedAt: isoTs(d.failedAt),
      cancelledAt: isoTs(d.cancelledAt),
      updatedAt: d.updatedAt.toISOString(),
      ...(m
        ? { source: m.requestId ? { type: 'REQUEST', id: m.requestId } : { type: 'EVENT', id: m.eventId }, recipient: { kind: m.recipientKind, id: m.recipientUserId ?? m.recipientStaffId }, category: m.category }
        : {}),
    };
  }

  async listDeliveries(q: Q) {
    this.handler.assertFeature('NOTIFICATIONS');
    const { page, pageSize } = a7PageOf(q);
    const status = optEnum(q.status, DELIVERY_STATUSES, 'status');
    const channel = optEnum(q.channel, CHANNELS, 'channel');
    const requestId = q.requestId === undefined ? undefined : uuidOf(q.requestId, 'requestId');
    const where: Prisma.NotificationDeliveryWhereInput = {
      ...(status ? { status } : {}),
      ...(channel ? { channel } : {}),
      ...(requestId ? { messageId: { in: (await this.prisma.notificationMessage.findMany({ where: { requestId }, select: { id: true }, take: 100000 })).map((m) => m.id) } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.notificationDelivery.count({ where }),
      this.prisma.notificationDelivery.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    const msgs = new Map((await this.prisma.notificationMessage.findMany({ where: { id: { in: rows.map((r) => r.messageId) } } })).map((m) => [m.id, m]));
    return { items: rows.map((d) => this.deliveryView(d, msgs.get(d.messageId))), page, pageSize, total };
  }

  async getDelivery(viewerId: string, id: string) {
    this.handler.assertFeature('NOTIFICATIONS');
    const d = await this.prisma.notificationDelivery.findUnique({ where: { id } });
    if (!d) throw notFound('The delivery');
    const m = await this.prisma.notificationMessage.findUniqueOrThrow({ where: { id: d.messageId } });
    const attempts = await this.prisma.notificationDeliveryAttempt.findMany({ where: { deliveryId: id }, orderBy: { attemptNo: 'asc' } });
    const perms = (await this.resolver.resolve(viewerId)).permissions;
    const pending = await this.prisma.adminApprovalRequest.findFirst({ where: { status: 'PENDING', action: 'NOTIFICATION_RETRY', targetId: id }, select: { id: true } });
    const retryable = d.status === 'FAILED' && d.channel === 'EMAIL' && d.generation < MAX_DELIVERY_GENERATION && m.category !== 'MARKETING';
    return {
      ...this.deliveryView(d, m),
      attempts: attempts.map((a) => ({ attemptNo: a.attemptNo, startedAt: a.startedAt.toISOString(), finishedAt: isoTs(a.finishedAt), outcome: a.outcome, errorCode: a.errorCode })),
      availableActions: {
        requestRetry: {
          state: pending ? 'PENDING_APPROVAL' : !retryable ? 'UNAVAILABLE' : !perms.includes(A7_APPROVAL_ACTIONS.NOTIFICATION_RETRY.maker) ? 'DENIED' : 'AVAILABLE',
          requiredPermission: A7_APPROVAL_ACTIONS.NOTIFICATION_RETRY.maker,
          checkerPermission: A7_APPROVAL_ACTIONS.NOTIFICATION_RETRY.checker,
          approvalRequestId: pending?.id ?? null,
          stepUp: retryable ? { operation: 'governance.request.NOTIFICATION_RETRY', targetType: 'notification_delivery', targetId: id, targetVersion: d.generation } : null,
          blockers: d.status === 'UNCERTAIN' ? [A7_BLOCKERS.DELIVERY_NOT_RETRYABLE] : [],
        },
      },
    };
  }

  /** POST /notifications/deliveries/{id}/retry-requests — NOTIFICATION_RETRY (If-Match = generation). FAILED e-mail only. */
  async requestRetry(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    onlyKeys(b, ['reason']);
    const reason = requireReason(b.reason);
    const d = await this.prisma.notificationDelivery.findUnique({ where: { id } });
    if (!d) throw notFound('The delivery');
    return this.approvals.createTargeted(call, {
      action: 'NOTIFICATION_RETRY',
      targetId: id,
      payload: { deliveryId: id, messageId: d.messageId, channel: d.channel, generation: d.generation, status: d.status, lastErrorCode: d.lastErrorCode },
      reason,
    });
  }

  // ── Settings ────────────────────────────────────────────────────────────

  async getSettings(viewerId: string) {
    this.handler.assertFeature('NOTIFICATIONS');
    const cur = await this.handler.currentSettings(this.db);
    const history = await this.prisma.notificationSettingsVersion.findMany({ orderBy: { versionNo: 'desc' }, take: 20 });
    const perms = (await this.resolver.resolve(viewerId)).permissions;
    const pending = await this.prisma.adminApprovalRequest.findFirst({ where: { status: 'PENDING', action: 'NOTIFICATION_SETTINGS_CHANGE', targetId: 'global' }, select: { id: true } });
    return {
      versionNo: cur.versionNo,
      etag: `"${cur.versionNo}"`,
      isDefault: cur.versionNo === 0,
      settings: cur.settings,
      history: history.map((h) => ({ versionNo: h.versionNo, settingsHash: h.settingsHash, approvalRequestId: h.approvalRequestId, requestedByStaffId: h.requestedByStaffId, approvedByStaffId: h.approvedByStaffId, createdAt: h.createdAt.toISOString() })),
      availableActions: {
        requestChange: {
          state: pending ? 'PENDING_APPROVAL' : !perms.includes(A7_PERMISSIONS.settingsManage) ? 'DENIED' : 'AVAILABLE',
          requiredPermission: A7_APPROVAL_ACTIONS.NOTIFICATION_SETTINGS_CHANGE.maker,
          checkerPermission: A7_APPROVAL_ACTIONS.NOTIFICATION_SETTINGS_CHANGE.checker,
          approvalRequestId: pending?.id ?? null,
          stepUp: { operation: 'governance.request.NOTIFICATION_SETTINGS_CHANGE', targetType: 'notification_settings', targetId: 'global', targetVersion: cur.versionNo },
          blockers: [],
        },
      },
    };
  }

  /** POST /notifications/settings/change-requests — NOTIFICATION_SETTINGS_CHANGE (If-Match = current settings version number). */
  async requestSettingsChange(call: GovernanceCall, b: Record<string, unknown>) {
    onlyKeys(b, ['settings', 'reason']);
    const reason = requireReason(b.reason);
    const settings = parseSettings(b.settings);
    const cur = await this.handler.currentSettings(this.db);
    return this.approvals.createTargeted(call, { action: 'NOTIFICATION_SETTINGS_CHANGE', targetId: 'global', payload: { baseVersionNo: cur.versionNo, settings: settings as unknown as Record<string, unknown> }, reason });
  }

  // ── Staff inbox (owner-scoped: the signed-in staff member only) ──────────────

  async staffInbox(staffId: string, q: Q) {
    this.handler.assertFeature('NOTIFICATIONS');
    return inboxPage(this.prisma, { recipientStaffId: staffId }, q, (await this.handler.currentSettings(this.db)).settings.allowedLinkHosts);
  }

  async staffUnread(staffId: string) {
    this.handler.assertFeature('NOTIFICATIONS');
    return { unread: await inboxUnread(this.prisma, { recipientStaffId: staffId }), asOf: this.clock.now().toISOString() };
  }

  async staffMarkRead(staffId: string, messageId: string) {
    this.handler.assertFeature('NOTIFICATIONS');
    return inboxMarkRead(this.prisma, { recipientStaffId: staffId }, messageId, this.clock.now());
  }
}

function objectOrEmpty(v: unknown, field: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw validationFailed(`${field} must be an object.`);
  return v as Record<string, unknown>;
}

// ── Inbox helpers (shared with the investor inbox) ──────────────────────────────

type InboxOwner = { recipientStaffId: string } | { recipientUserId: string };
type InboxDb = Pick<PrismaService, 'notificationMessage' | 'notificationDelivery' | 'notificationTemplateVersion' | '$queryRaw'>;

function ownerSql(o: InboxOwner): Prisma.Sql {
  return 'recipientStaffId' in o ? Prisma.sql`m."recipientStaffId" = ${o.recipientStaffId}::uuid` : Prisma.sql`m."recipientUserId" = ${o.recipientUserId}::uuid`;
}

export async function inboxPage(db: InboxDb, owner: InboxOwner, q: Q, allowedHosts: readonly string[]) {
  const { page, pageSize } = a7PageOf(q, A7_LIMITS.inboxPageSizeMax);
  if (q.unreadOnly !== undefined && q.unreadOnly !== 'true' && q.unreadOnly !== 'false') throw validationFailed('unreadOnly must be true or false.');
  const statuses = q.unreadOnly === 'true' ? ['DELIVERED'] : ['DELIVERED', 'READ'];
  const totalRows = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*)::bigint AS n FROM "notification_messages" m JOIN "notification_deliveries" d ON d."messageId" = m."id" AND d."channel" = 'IN_APP'
     WHERE ${ownerSql(owner)} AND d."status" IN (${Prisma.join(statuses)})`;
  const rows = await db.$queryRaw<Array<{ id: string; category: string; templateVersionId: string; variables: unknown; createdAt: Date; status: string; readAt: Date | null }>>`
    SELECT m."id"::text AS id, m."category", m."templateVersionId"::text AS "templateVersionId", m."variables", m."createdAt", d."status", d."readAt"
      FROM "notification_messages" m JOIN "notification_deliveries" d ON d."messageId" = m."id" AND d."channel" = 'IN_APP'
     WHERE ${ownerSql(owner)} AND d."status" IN (${Prisma.join(statuses)})
     ORDER BY m."createdAt" DESC, m."id" DESC OFFSET ${(page - 1) * pageSize} LIMIT ${pageSize}`;
  const tvs = new Map((await db.notificationTemplateVersion.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.templateVersionId))] } } })).map((v) => [v.id, v]));
  return {
    items: rows.map((r) => {
      const tv = tvs.get(r.templateVersionId);
      const vars = (r.variables ?? {}) as Record<string, unknown>;
      let cta: string | null = tv?.ctaUrl ?? null;
      if (cta) {
        try {
          if (!allowedHosts.includes(new URL(cta).hostname.toLowerCase())) cta = null;
        } catch {
          cta = null;
        }
      }
      return {
        id: r.id,
        category: r.category,
        title: tv ? renderText(tv.inAppTitle, vars) : '',
        body: tv ? renderText(tv.inAppBody, vars) : '',
        ctaUrl: cta,
        createdAt: r.createdAt.toISOString(),
        read: r.status === 'READ',
        readAt: isoTs(r.readAt),
      };
    }),
    page,
    pageSize,
    total: Number(totalRows[0]?.n ?? 0n),
  };
}

export async function inboxUnread(db: InboxDb, owner: InboxOwner): Promise<number> {
  const rows = await db.$queryRaw<Array<{ n: bigint }>>`
    SELECT count(*)::bigint AS n FROM "notification_messages" m JOIN "notification_deliveries" d ON d."messageId" = m."id" AND d."channel" = 'IN_APP'
     WHERE ${ownerSql(owner)} AND d."status" = 'DELIVERED'`;
  return Number(rows[0]?.n ?? 0n);
}

/** Marks the caller's own in-app message read (idempotent). Someone else's message → 404 (no existence oracle). */
export async function inboxMarkRead(db: InboxDb, owner: InboxOwner, messageId: string, now: Date) {
  const m = await db.notificationMessage.findUnique({ where: { id: messageId }, select: { id: true, recipientStaffId: true, recipientUserId: true } });
  const mine = m && ('recipientStaffId' in owner ? m.recipientStaffId === owner.recipientStaffId : m.recipientUserId === owner.recipientUserId);
  if (!m || !mine) throw notFound('The notification');
  const d = await db.notificationDelivery.findFirst({ where: { messageId, channel: 'IN_APP', status: { in: ['DELIVERED', 'READ'] } } });
  if (!d) throw notFound('The notification');
  if (d.status === 'READ') return { id: messageId, read: true, readAt: isoTs(d.readAt) };
  const at = new Date(Math.floor(now.getTime()));
  const n = await db.notificationDelivery.updateMany({ where: { id: d.id, status: 'DELIVERED' }, data: { status: 'READ', readAt: at } });
  if (n.count === 0) {
    const again = await db.notificationDelivery.findUniqueOrThrow({ where: { id: d.id } });
    return { id: messageId, read: again.status === 'READ', readAt: isoTs(again.readAt) };
  }
  return { id: messageId, read: true, readAt: at.toISOString() };
}

export type { A7Blocker };
