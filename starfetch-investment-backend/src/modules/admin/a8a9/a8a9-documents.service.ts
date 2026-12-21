import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { forbidden, notFound, validationFailed } from '../core/admin-errors';
import { lockStaffSet } from '../core/staff-locks';
import { ApprovalService, GovernanceCall, requireReason } from '../governance/approval.service';
import { PermissionResolver } from '../rbac/permission.resolver';
import { A8A9_AUDIT, A8A9_BLOCKERS, A8A9_LIMITS, A8A9Blocker, DOCUMENT_AVAILABILITY, DOCUMENT_FAMILIES } from './a8a9.constants';
import { a8a9BlockedError, a8a9Unavailable, floorMs, grantInsertClaims, grantRedeemClaims, isoTs, makerAvailable, available, mapA8A9WriteError, oneOf, pageOf, Tx, UUID_RE } from './a8a9-common';
import { Availability, DocumentRow, documentView, DocumentSource } from './a8a9-documents.source';

type GrantRow = {
  id: string;
  kind: string;
  staffId: string;
  approvalRequestId: string | null;
  issuedAt: Date;
  expiresAt: Date;
  redeemedAt: Date | null;
  urlExpiresAt: Date | null;
};

export function grantView(g: GrantRow, now: Date) {
  const state = g.kind === 'VIEW' || g.redeemedAt ? 'URL_ISSUED' : g.expiresAt.getTime() > now.getTime() ? 'AWAITING_REDEMPTION' : 'EXPIRED_UNREDEEMED';
  return {
    grantId: g.id,
    kind: g.kind,
    state,
    staffId: g.staffId,
    approvalRequestId: g.approvalRequestId,
    issuedAt: g.issuedAt.toISOString(),
    expiresAt: g.expiresAt.toISOString(),
    redeemedAt: isoTs(g.redeemedAt),
    urlExpiresAt: isoTs(g.urlExpiresAt),
  };
}

/**
 * Phase A8 — document register, inline view, access history, maker-checker download and one-time redemption.
 * Every call re-checks the staff member's permission, the SOURCE entitlement and the document's availability; a
 * document the staff member may not see is always 404 (existence is never revealed). Storage keys, file names, version
 * ids and hashes never leave the server. No watermark (D-34), no retention change (D-45).
 */
@Injectable()
export class A8DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AdminConfigService,
    private readonly source: DocumentSource,
    private readonly approvals: ApprovalService,
    private readonly resolver: PermissionResolver,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  private async requireActor(tx: Tx, staffId: string, permission: string): Promise<void> {
    const [me] = await lockStaffSet(tx, [staffId]);
    if (!me || me.status !== 'ACTIVE' || me.recoveryReviewRequiredAt !== null) throw forbidden();
    const perms = await this.resolver.resolve(staffId, tx);
    if (!perms.permissions.includes(permission)) throw forbidden('You do not have permission for this action.', { requiredPermission: permission });
  }

  private storageUnavailable() {
    return a8a9Unavailable('DOCUMENTS', [A8A9_BLOCKERS.DOCUMENT_STORAGE_UNAVAILABLE]);
  }

  async list(staffId: string, q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const family = oneOf(q.family, DOCUMENT_FAMILIES, 'family');
    const availability = oneOf(q.availability, DOCUMENT_AVAILABILITY, 'availability') as Availability | undefined;
    if (q.subjectId !== undefined && !UUID_RE.test(q.subjectId)) throw validationFailed('subjectId must be a UUID.');
    const r = await this.source.page(staffId, { family, availability, subjectId: q.subjectId?.toLowerCase() }, page, pageSize);
    return { items: r.items.map(documentView), page, pageSize, hasMore: r.hasMore };
  }

  private async entitled(staffId: string, documentId: string): Promise<DocumentRow & { objectKey: string; objectVersionId: string | null }> {
    const d = await this.source.findEntitled(this.prisma, staffId, documentId);
    if (!d) throw notFound('The document');
    return d;
  }

  async get(staffId: string, documentId: string) {
    const d = await this.entitled(staffId, documentId);
    const now = this.clock.now();
    const perms = (await this.resolver.resolve(staffId)).permissions;
    const grants = await this.prisma.documentAccessGrant.findMany({
      where: { documentFamily: d.family, documentId: d.documentUuid, staffId, kind: 'DOWNLOAD' },
      orderBy: { issuedAt: 'desc' },
      take: 20,
    });
    const pending = await this.prisma.adminApprovalRequest.findFirst({
      where: { action: 'DOCUMENT_DOWNLOAD', status: 'PENDING', makerStaffId: staffId, payload: { path: ['documentId'], equals: d.id } },
      select: { id: true },
    });
    const blockers: A8A9Blocker[] = [];
    if (!this.source.signer.configured) blockers.push(A8A9_BLOCKERS.DOCUMENT_STORAGE_UNAVAILABLE);
    if (d.availability !== 'AVAILABLE') blockers.push(A8A9_BLOCKERS.DOCUMENT_NOT_AVAILABLE);
    return {
      ...documentView(d),
      sourceEntitlement: 'GRANTED',
      myDownloadGrants: grants.map((g) => grantView(g, now)),
      watermark: 'NOT_APPLIED',
      retention: 'NOT_CONFIGURED',
      availableActions: {
        view: available({ enabled: this.config.a8a9Enabled('DOCUMENTS'), permission: 'documents.view', perms, blockers }),
        requestDownload: makerAvailable('DOCUMENT_DOWNLOAD', {
          enabled: this.config.a8a9Enabled('DOCUMENT_DOWNLOADS'),
          perms,
          pendingId: pending?.id ?? null,
          blockers,
          targetId: '{requestId}', // placeholder: the client substitutes its generated body.requestId
          targetVersion: 0,
        }),
      },
    };
  }

  async accessHistory(staffId: string, documentId: string, q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const d = await this.entitled(staffId, documentId);
    const now = this.clock.now();
    const rows = await this.prisma.documentAccessGrant.findMany({
      where: { documentFamily: d.family, documentId: d.documentUuid },
      orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize + 1,
    });
    return { items: rows.slice(0, pageSize).map((g) => grantView(g, now)), page, pageSize, hasMore: rows.length > pageSize };
  }

  /** POST /documents/{id}/view — VIEW grant + ≤ 60 s inline URL. No idempotency key: each call is a new, audited view. */
  async view(call: GovernanceCall, documentId: string) {
    const staffId = call.session.staffId;
    await this.entitled(staffId, documentId);
    if (!this.source.signer.configured) throw this.storageUnavailable();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.requireActor(tx, staffId, 'documents.view');
        const d = await this.source.findEntitled(tx, staffId, documentId);
        if (!d) throw notFound('The document');
        if (d.availability !== 'AVAILABLE') throw a8a9BlockedError([A8A9_BLOCKERS.DOCUMENT_NOT_AVAILABLE], 'This document is not available.');
        const now = floorMs(this.clock.now());
        const ttl = A8A9_LIMITS.signedUrlSecondsMax;
        const expiresAt = new Date(now.getTime() + ttl * 1000);
        const id = randomUUID();
        const values = {
          documentFamily: d.family,
          documentId: d.documentUuid,
          kind: 'VIEW',
          staffId,
          sessionId: call.session.sessionId,
          downloadRequestId: null,
          approvalRequestId: null,
          issuedAt: now,
          expiresAt,
          urlExpiresAt: expiresAt,
        };
        await tx.documentAccessGrant.create({ data: { id, ...values, authzEvidence: this.evidence.seal('document_access_grants', 'I', id, grantInsertClaims(values), { session: call.session.sessionId }) } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: staffId,
          sessionId: call.session.sessionId,
          action: A8A9_AUDIT.DOCUMENT_VIEW_GRANTED,
          targetType: 'document',
          targetId: d.id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { grantId: id, family: d.family, expiresInSeconds: ttl },
        });
        const url = await this.source.signer.sign({ family: d.family, objectKey: d.objectKey, objectVersionId: d.objectVersionId, contentType: d.contentType, disposition: 'inline', ttlSeconds: ttl });
        return { grantId: id, url, expiresAt: expiresAt.toISOString(), expiresInSeconds: ttl, disposition: 'inline', watermark: 'NOT_APPLIED' };
      });
    } catch (e) {
      return mapA8A9WriteError(e, A8A9_BLOCKERS.DOCUMENT_NOT_AVAILABLE);
    }
  }

  /** POST /documents/{id}/download-requests — maker request (202). The document must be visible to the maker now. */
  async requestDownload(call: GovernanceCall, documentId: string, b: Record<string, unknown>) {
    for (const k of Object.keys(b)) if (!['requestId', 'reason'].includes(k)) throw validationFailed(`Unexpected field ${k}.`);
    if (typeof b.requestId !== 'string' || !UUID_RE.test(b.requestId)) throw validationFailed('requestId must be a client-generated UUID.');
    const reason = requireReason(b.reason);
    const d = await this.entitled(call.session.staffId, documentId);
    return this.approvals.createTargeted(call, {
      action: 'DOCUMENT_DOWNLOAD',
      targetId: b.requestId.toLowerCase(),
      payload: { documentId: d.id, documentFamily: d.family, documentUuid: d.documentUuid, makerStaffId: call.session.staffId },
      reason,
    });
  }

  /** POST /documents/{id}/download-grants/{grantId}/redeem — once, by the grantee, before expiry; ≤ 60 s attachment URL. */
  async redeem(call: GovernanceCall, documentId: string, grantId: string) {
    const staffId = call.session.staffId;
    await this.entitled(staffId, documentId);
    if (!this.source.signer.configured) throw this.storageUnavailable();
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.requireActor(tx, staffId, 'documents.download.request');
        const d = await this.source.findEntitled(tx, staffId, documentId);
        if (!d) throw notFound('The document');
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "document_access_grants" WHERE "id" = ${grantId}::uuid FOR UPDATE`;
        const g = rows.length ? await tx.documentAccessGrant.findUnique({ where: { id: grantId } }) : null;
        if (!g || g.kind !== 'DOWNLOAD' || g.documentFamily !== d.family || g.documentId !== d.documentUuid) throw notFound('The download grant');
        if (g.staffId !== staffId) throw forbidden('Only the person who requested this download can redeem it.', { blockers: [A8A9_BLOCKERS.NOT_GRANTEE] });
        const now = floorMs(this.clock.now());
        if (g.redeemedAt) throw a8a9BlockedError([A8A9_BLOCKERS.GRANT_ALREADY_REDEEMED], 'This download grant has already been used.', HttpStatus.CONFLICT);
        if (g.expiresAt.getTime() <= now.getTime()) throw a8a9BlockedError([A8A9_BLOCKERS.GRANT_EXPIRED], 'This download grant has expired.', HttpStatus.CONFLICT);
        if (d.availability !== 'AVAILABLE') throw a8a9BlockedError([A8A9_BLOCKERS.DOCUMENT_NOT_AVAILABLE], 'This document is not available.');
        const ttl = A8A9_LIMITS.signedUrlSecondsMax;
        const urlExpiresAt = new Date(now.getTime() + ttl * 1000);
        const next = { redeemedAt: now, redeemedSessionId: call.session.sessionId, urlExpiresAt };
        await tx.documentAccessGrant.update({
          where: { id: g.id },
          data: { ...next, authzEvidence: this.evidence.seal('document_access_grants', 'U', g.id, grantRedeemClaims(next), { session: call.session.sessionId }) },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: staffId,
          sessionId: call.session.sessionId,
          action: A8A9_AUDIT.DOCUMENT_DOWNLOAD_URL_ISSUED,
          targetType: 'document',
          targetId: d.id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { grantId: g.id, approvalRequestId: g.approvalRequestId, family: d.family, expiresInSeconds: ttl },
        });
        const url = await this.source.signer.sign({ family: d.family, objectKey: d.objectKey, objectVersionId: d.objectVersionId, contentType: d.contentType, disposition: 'attachment', ttlSeconds: ttl });
        return { grantId: g.id, url, expiresAt: urlExpiresAt.toISOString(), expiresInSeconds: ttl, disposition: 'attachment', watermark: 'NOT_APPLIED' };
      });
    } catch (e) {
      return mapA8A9WriteError(e, A8A9_BLOCKERS.GRANT_EXPIRED);
    }
  }
}
