import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { NotificationOutboxService } from '../a7/notification-outbox.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { ADMIN_ERROR, adminError, forbidden, notFound, resourceVersionStale, validationFailed } from '../core/admin-errors';
import { lockStaffSet } from '../core/staff-locks';
import { GovernanceCall, parseIfMatch, requireReason } from '../governance/approval.service';
import { PermissionResolver } from '../rbac/permission.resolver';
import { A8A9_AUDIT, A8A9_BLOCKERS, A8A9_LIMITS, A8A9Blocker, SUPPORT_ESCALATION_LEVELS, SUPPORT_RESPONSE_STATUSES, SUPPORT_SLA_STATUS, SUPPORT_TICKET_STATUSES } from './a8a9.constants';
import { a8a9BlockedError, a8a9Unavailable, available, etagOf, floorMs, mapA8A9WriteError, messageClaims, noteClaims, oneOf, pageOf, textOf, ticketClaims, ticketEventClaims, Tx, UUID_RE } from './a8a9-common';

type Ticket = {
  id: string;
  reference: string;
  investorUserId: string;
  subject: string;
  status: string;
  assigneeStaffId: string | null;
  escalationLevel: string | null;
  intakeChannel: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
  lastMessageAt: Date;
};

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{16,64}$/;
const LEVEL_RANK: Record<string, number> = { TIER_2: 1, COMPLIANCE: 2 };

function requireKey(key: string | undefined): string {
  if (!key || !IDEMPOTENCY_RE.test(key)) throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.IDEMPOTENCY_KEY_REQUIRED, 'An Idempotency-Key header (16–64 characters, A–Z a–z 0–9 _ -) is required.');
  return key;
}

function requireVersion(call: GovernanceCall): number {
  const v = parseIfMatch(call.ifMatch);
  if (v === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the ticket version is required.');
  return v;
}

const keyReused = () => adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request.');

export function ticketListView(t: Ticket) {
  return {
    id: t.id,
    reference: t.reference,
    status: t.status,
    category: null,
    slaStatus: SUPPORT_SLA_STATUS,
    subject: t.subject,
    investorUserId: t.investorUserId,
    assigneeStaffId: t.assigneeStaffId,
    escalationLevel: t.escalationLevel,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    lastMessageAt: t.lastMessageAt.toISOString(),
    version: t.version,
    etag: etagOf(t.version),
  };
}

/**
 * Phase A8 — support tickets: read, respond (with the SUPPORT_REPLY outbox event in the SAME transaction), assign,
 * escalate and internal notes. Tickets are created ONLY by an approved intake channel (D-35 unresolved → none; the
 * runtime role has no INSERT grant). No refunds, no money, no free-text e-mail. Every write: Idempotency-Key (per staff,
 * stored on the appended row), If-Match on the ticket version (notes excepted — they do not change the ticket),
 * permission re-checked under the staff lock, DB-verified evidence and an audit event.
 */
@Injectable()
export class A8SupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AdminConfigService,
    private readonly resolver: PermissionResolver,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    private readonly outbox: NotificationOutboxService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  private async requireActor(tx: Tx, staffId: string, permission: string): Promise<void> {
    const [me] = await lockStaffSet(tx, [staffId]);
    if (!me || me.status !== 'ACTIVE' || me.recoveryReviewRequiredAt !== null) throw forbidden();
    const perms = await this.resolver.resolve(staffId, tx);
    if (!perms.permissions.includes(permission)) throw forbidden('You do not have permission for this action.', { requiredPermission: permission });
  }

  private async lockTicket(tx: Tx, id: string): Promise<Ticket> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "support_tickets" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (!rows.length) throw notFound('The ticket');
    return tx.supportTicket.findUniqueOrThrow({ where: { id } });
  }

  // ── Reads ───────────────────────────────────────────────────────────────

  async list(staffId: string, q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const status = oneOf(q.status, SUPPORT_TICKET_STATUSES, 'status');
    let assignee: { assigneeStaffId: string | null } | object = {};
    if (q.assignee !== undefined) {
      if (q.assignee === 'me') assignee = { assigneeStaffId: staffId };
      else if (q.assignee === 'unassigned') assignee = { assigneeStaffId: null };
      else if (UUID_RE.test(q.assignee)) assignee = { assigneeStaffId: q.assignee.toLowerCase() };
      else throw validationFailed('assignee must be me, unassigned or a staff id.');
    }
    const rows = await this.prisma.supportTicket.findMany({
      where: { ...(status ? { status } : {}), ...assignee },
      orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize + 1,
    });
    return { items: rows.slice(0, pageSize).map(ticketListView), page, pageSize, hasMore: rows.length > pageSize };
  }

  async get(staffId: string, id: string) {
    const t = await this.prisma.supportTicket.findUnique({ where: { id } });
    if (!t) throw notFound('The ticket');
    return this.detail(staffId, t);
  }

  private async detail(staffId: string, t: Ticket, db: Tx | PrismaService = this.prisma) {
    const [messages, events, perms] = await Promise.all([
      db.supportMessage.findMany({ where: { ticketId: t.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 200 }),
      db.supportTicketEvent.findMany({ where: { ticketId: t.id }, orderBy: [{ createdAt: 'asc' }, { ticketVersion: 'asc' }], take: 200 }),
      this.resolver.resolve(staffId, db as Tx),
    ]);
    const enabled = this.config.a8a9Enabled('SUPPORT');
    const closed: A8A9Blocker[] = t.status === 'CLOSED' ? [A8A9_BLOCKERS.TICKET_CLOSED] : [];
    const p = perms.permissions;
    return {
      ...ticketListView(t),
      messages: messages.map((m) => ({ id: m.id, authorKind: m.authorKind, authorStaffId: m.authorStaffId, body: m.body, createdAt: m.createdAt.toISOString() })),
      events: events.map((e) => ({ id: e.id, action: e.action, actorStaffId: e.actorStaffId, fromValue: e.fromValue, toValue: e.toValue, reason: e.reason, createdAt: e.createdAt.toISOString() })),
      availableActions: {
        respond: available({ enabled, permission: 'support.respond', perms: p, blockers: closed }),
        assign: available({ enabled, permission: 'support.assign', perms: p, blockers: closed }),
        escalate: available({ enabled, permission: 'support.escalate', perms: p, blockers: closed }),
        addInternalNote: available({ enabled, permission: 'support.internal-notes.write', perms: p, blockers: closed }),
        readInternalNotes: available({ enabled, permission: 'support.internal-notes.read', perms: p }),
      },
    };
  }

  async listNotes(id: string, q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const t = await this.prisma.supportTicket.findUnique({ where: { id }, select: { id: true } });
    if (!t) throw notFound('The ticket');
    const [total, rows] = await Promise.all([
      this.prisma.supportInternalNote.count({ where: { ticketId: id } }),
      this.prisma.supportInternalNote.findMany({ where: { ticketId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { items: rows.map((n) => ({ id: n.id, ticketId: n.ticketId, authorStaffId: n.authorStaffId, body: n.body, createdAt: n.createdAt.toISOString() })), page, pageSize, total };
  }

  // ── Writes ──────────────────────────────────────────────────────────────

  private async notificationOf(db: Tx | PrismaService, messageId: string): Promise<'QUEUED' | 'NOT_PRODUCED' | 'TEMPLATE_NOT_APPROVED'> {
    const ev = await db.notificationEvent.findUnique({ where: { dedupeKey: `SUPPORT_REPLY:${messageId}` }, select: { recipientCount: true } });
    if (!ev) return 'NOT_PRODUCED';
    return ev.recipientCount > 0 ? 'QUEUED' : 'TEMPLATE_NOT_APPROVED';
  }

  private async responseReplay(db: Tx | PrismaService, staffId: string, key: string, ticketId: string, digest: string) {
    const prior = await db.supportMessage.findUnique({ where: { authorStaffId_idempotencyKey: { authorStaffId: staffId, idempotencyKey: key } } });
    if (!prior) return null;
    if (prior.requestHash !== digest || prior.ticketId !== ticketId) throw keyReused();
    return prior;
  }

  /** POST /support/tickets/{id}/responses (201). */
  async respond(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const staffId = call.session.staffId;
    const key = requireKey(call.idempotencyKey);
    for (const k of Object.keys(b)) if (!['body', 'status'].includes(k)) throw validationFailed(`Unexpected field ${k}.`);
    const body = textOf(b.body, 'body', A8A9_LIMITS.supportBodyMax);
    const status = b.status === undefined ? undefined : oneOf(typeof b.status === 'string' ? b.status : '?', SUPPORT_RESPONSE_STATUSES, 'status');
    const replay = await this.responseReplay(this.prisma, staffId, key, id, call.contentSha256);
    if (replay) return this.responseResult(staffId, replay.id, id);
    const ifMatch = requireVersion(call);
    let messageId = '';
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.requireActor(tx, staffId, 'support.respond');
        const t = await this.lockTicket(tx, id);
        const again = await this.responseReplay(tx, staffId, key, id, call.contentSha256);
        if (again) {
          messageId = again.id;
          return;
        }
        if (t.version !== ifMatch) throw resourceVersionStale(t.version);
        if (t.status === 'CLOSED') throw a8a9BlockedError([A8A9_BLOCKERS.TICKET_CLOSED], 'This ticket is closed.');
        const now = floorMs(this.clock.now());
        messageId = randomUUID();
        const m = { ticketId: id, authorKind: 'STAFF', authorStaffId: staffId, body, idempotencyKey: key, requestHash: call.contentSha256 };
        await tx.supportMessage.create({ data: { id: messageId, ...m, createdAt: now, authzEvidence: this.evidence.seal('support_messages', 'I', messageId, messageClaims(m), { session: call.session.sessionId }) } });
        const next = { ...t, status: status ?? t.status, version: t.version + 1 };
        await tx.supportTicket.update({
          where: { id },
          data: {
            status: next.status,
            version: next.version,
            updatedAt: now,
            lastMessageAt: now,
            authzEvidence: this.evidence.seal('support_tickets', 'U', id, ticketClaims(next), { session: call.session.sessionId, actor: staffId }),
          },
        });
        const evId = randomUUID();
        const ev = { ticketId: id, action: 'RESPONDED', actorStaffId: staffId, fromValue: t.status, toValue: next.status, reason: null, idempotencyKey: null, requestHash: null, ticketVersion: next.version };
        await tx.supportTicketEvent.create({ data: { id: evId, ...ev, createdAt: now, authzEvidence: this.evidence.seal('support_ticket_events', 'I', evId, ticketEventClaims(ev), { session: call.session.sessionId }) } });
        const notification = await this.outbox.supportReplied(tx, { id: messageId }, t, now);
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: staffId,
          sessionId: call.session.sessionId,
          action: A8A9_AUDIT.SUPPORT_RESPONSE_SENT,
          targetType: 'support_ticket',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { messageId, fromStatus: t.status, toStatus: next.status, version: next.version, notification },
        });
      });
    } catch (e) {
      mapA8A9WriteError(e, A8A9_BLOCKERS.TICKET_CLOSED);
    }
    return this.responseResult(staffId, messageId, id);
  }

  private async responseResult(staffId: string, messageId: string, ticketId: string) {
    const m = await this.prisma.supportMessage.findUniqueOrThrow({ where: { id: messageId } });
    const t = await this.prisma.supportTicket.findUniqueOrThrow({ where: { id: ticketId } });
    return {
      message: { id: m.id, authorKind: m.authorKind, authorStaffId: m.authorStaffId, body: m.body, createdAt: m.createdAt.toISOString() },
      ticket: await this.detail(staffId, t),
      notification: await this.notificationOf(this.prisma, m.id),
    };
  }

  private async eventReplay(db: Tx | PrismaService, staffId: string, key: string, ticketId: string, actions: string[], digest: string): Promise<boolean> {
    const prior = await db.supportTicketEvent.findUnique({ where: { actorStaffId_idempotencyKey: { actorStaffId: staffId, idempotencyKey: key } } });
    if (!prior) return false;
    if (prior.requestHash !== digest || prior.ticketId !== ticketId || !actions.includes(prior.action)) throw keyReused();
    return true;
  }

  /** Shared assign / escalate transaction. */
  private async ticketChange(
    call: GovernanceCall,
    id: string,
    permission: string,
    actions: string[],
    change: (t: Ticket, tx: Tx) => Promise<{ action: string; fromValue: string | null; toValue: string | null; reason: string; next: Partial<Ticket>; audit: string }>,
  ) {
    const staffId = call.session.staffId;
    const key = requireKey(call.idempotencyKey);
    if (await this.eventReplay(this.prisma, staffId, key, id, actions, call.contentSha256)) return this.get(staffId, id);
    const ifMatch = requireVersion(call);
    try {
      await this.prisma.$transaction(async (tx) => {
        await this.requireActor(tx, staffId, permission);
        const t = await this.lockTicket(tx, id);
        if (await this.eventReplay(tx, staffId, key, id, actions, call.contentSha256)) return;
        if (t.version !== ifMatch) throw resourceVersionStale(t.version);
        if (t.status === 'CLOSED') throw a8a9BlockedError([A8A9_BLOCKERS.TICKET_CLOSED], 'This ticket is closed.');
        const c = await change(t, tx);
        const now = floorMs(this.clock.now());
        const next = { ...t, ...c.next, version: t.version + 1 };
        await tx.supportTicket.update({
          where: { id },
          data: {
            status: next.status,
            assigneeStaffId: next.assigneeStaffId,
            escalationLevel: next.escalationLevel,
            version: next.version,
            updatedAt: now,
            authzEvidence: this.evidence.seal('support_tickets', 'U', id, ticketClaims(next), { session: call.session.sessionId, actor: staffId }),
          },
        });
        const evId = randomUUID();
        const ev = { ticketId: id, action: c.action, actorStaffId: staffId, fromValue: c.fromValue, toValue: c.toValue, reason: c.reason, idempotencyKey: key, requestHash: call.contentSha256, ticketVersion: next.version };
        await tx.supportTicketEvent.create({ data: { id: evId, ...ev, createdAt: now, authzEvidence: this.evidence.seal('support_ticket_events', 'I', evId, ticketEventClaims(ev), { session: call.session.sessionId }) } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: staffId,
          sessionId: call.session.sessionId,
          action: c.audit,
          targetType: 'support_ticket',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { event: c.action, fromValue: c.fromValue, toValue: c.toValue, version: next.version },
        });
      });
    } catch (e) {
      mapA8A9WriteError(e, A8A9_BLOCKERS.TICKET_CLOSED);
    }
    return this.get(staffId, id);
  }

  /** POST /support/tickets/{id}/assign (200). Assignee: ACTIVE staff holding support.read; null = unassign. */
  async assign(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    for (const k of Object.keys(b)) if (!['assigneeStaffId', 'reason'].includes(k)) throw validationFailed(`Unexpected field ${k}.`);
    if (!('assigneeStaffId' in b)) throw validationFailed('assigneeStaffId is required (null to unassign).');
    const to = b.assigneeStaffId === null ? null : typeof b.assigneeStaffId === 'string' && UUID_RE.test(b.assigneeStaffId) ? b.assigneeStaffId.toLowerCase() : undefined;
    if (to === undefined) throw validationFailed('assigneeStaffId must be a staff id or null.');
    const reason = requireReason(b.reason);
    return this.ticketChange(call, id, 'support.assign', ['ASSIGNED', 'UNASSIGNED'], async (t, tx) => {
      if (t.assigneeStaffId === to) throw validationFailed(to ? 'The ticket is already assigned to this staff member.' : 'The ticket is not assigned.');
      if (to) {
        const s = await tx.staffAccount.findUnique({ where: { id: to }, select: { status: true } });
        const perms = s?.status === 'ACTIVE' ? (await this.resolver.resolve(to, tx)).permissions : [];
        if (!perms.includes('support.read')) throw validationFailed('assigneeStaffId must be an ACTIVE staff member holding support.read.');
      }
      return { action: to ? 'ASSIGNED' : 'UNASSIGNED', fromValue: t.assigneeStaffId, toValue: to, reason, next: { assigneeStaffId: to }, audit: A8A9_AUDIT.SUPPORT_TICKET_ASSIGNED };
    });
  }

  /** POST /support/tickets/{id}/escalate (200). Never down; status → ESCALATED. */
  async escalate(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    for (const k of Object.keys(b)) if (!['level', 'reason'].includes(k)) throw validationFailed(`Unexpected field ${k}.`);
    const level = oneOf(typeof b.level === 'string' ? b.level : '?', SUPPORT_ESCALATION_LEVELS, 'level')!;
    const reason = requireReason(b.reason);
    return this.ticketChange(call, id, 'support.escalate', ['ESCALATED'], async (t) => {
      if ((LEVEL_RANK[t.escalationLevel ?? ''] ?? 0) >= LEVEL_RANK[level]) throw validationFailed('Escalation only goes up (TIER_2 → COMPLIANCE).');
      return { action: 'ESCALATED', fromValue: t.escalationLevel, toValue: level, reason, next: { escalationLevel: level, status: 'ESCALATED' }, audit: A8A9_AUDIT.SUPPORT_TICKET_ESCALATED };
    });
  }

  /**
   * POST /support/tickets/{id}/internal-notes (201). Needs support.internal-notes.write (catalogued, in NO baseline).
   * A note does not change the ticket (no If-Match, no version bump); it is its own append-only, audited record.
   */
  async addNote(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const staffId = call.session.staffId;
    const key = requireKey(call.idempotencyKey);
    for (const k of Object.keys(b)) if (k !== 'body') throw validationFailed(`Unexpected field ${k}.`);
    const body = textOf(b.body, 'body', A8A9_LIMITS.supportNoteMax);
    const find = async (db: Tx | PrismaService) => {
      const prior = await db.supportInternalNote.findUnique({ where: { authorStaffId_idempotencyKey: { authorStaffId: staffId, idempotencyKey: key } } });
      if (prior && (prior.requestHash !== call.contentSha256 || prior.ticketId !== id)) throw keyReused();
      return prior;
    };
    let note = await find(this.prisma);
    if (!note) {
      try {
        note = await this.prisma.$transaction(async (tx) => {
          await this.requireActor(tx, staffId, 'support.internal-notes.write');
          const t = await this.lockTicket(tx, id);
          const again = await find(tx);
          if (again) return again;
          if (t.status === 'CLOSED') throw a8a9BlockedError([A8A9_BLOCKERS.TICKET_CLOSED], 'This ticket is closed.');
          const now = floorMs(this.clock.now());
          const nid = randomUUID();
          const n = { ticketId: id, authorStaffId: staffId, body, idempotencyKey: key, requestHash: call.contentSha256 };
          const row = await tx.supportInternalNote.create({ data: { id: nid, ...n, createdAt: now, authzEvidence: this.evidence.seal('support_internal_notes', 'I', nid, noteClaims(n), { session: call.session.sessionId }) } });
          await this.audit.record(tx, {
            actorKind: 'STAFF',
            actorStaffId: staffId,
            sessionId: call.session.sessionId,
            action: A8A9_AUDIT.SUPPORT_INTERNAL_NOTE_ADDED,
            targetType: 'support_ticket',
            targetId: id,
            outcome: 'SUCCESS',
            requestId: call.meta.requestId ?? null,
            details: { noteId: nid },
          });
          return row;
        });
      } catch (e) {
        mapA8A9WriteError(e, A8A9_BLOCKERS.TICKET_CLOSED);
      }
    }
    return { id: note!.id, ticketId: note!.ticketId, authorStaffId: note!.authorStaffId, body: note!.body, createdAt: note!.createdAt.toISOString() };
  }

  /** POST /support/manual-intake — always 503 while D-35 is unresolved (the feature guard answers first; this is the backstop). */
  manualIntake(): never {
    // Even with D35_SUPPORT_INTAKE_APPROVED flipped, no intake implementation exists in this release.
    throw a8a9Unavailable('SUPPORT_MANUAL_INTAKE', [A8A9_BLOCKERS.D35_INTAKE_NOT_APPROVED]);
  }
}
