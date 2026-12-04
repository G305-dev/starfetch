import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { ADMIN_CLOCK, AdminClock, utc } from '../core/admin-clock';
import { validationFailed } from '../core/admin-errors';
import { SECURITY_EVENT_CATEGORIES } from './governance.constants';
import { auditView, page } from './staff-governance.service';

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Security monitoring (A2 §6). Read-only views over the hash-chained admin audit log (never modified here).
 * Responses never include prevHash/eventHash, ipClassHash, request bodies, tokens, PINs, codes or IP addresses;
 * detail fields pass an allow-list on top of the write-time redaction.
 */
@Injectable()
export class SecurityMonitorService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async events(q: { category?: string; outcome?: string; staffId?: string; from?: string; to?: string; page?: unknown; pageSize?: unknown }) {
    const { page: p, pageSize } = page(q);
    if (q.category && !SECURITY_EVENT_CATEGORIES[q.category]) {
      throw validationFailed(`category must be one of ${Object.keys(SECURITY_EVENT_CATEGORIES).join(', ')}.`);
    }
    if (q.outcome && !['SUCCESS', 'DENIED', 'FAILED'].includes(q.outcome)) throw validationFailed('outcome must be SUCCESS, DENIED or FAILED.');
    if (q.staffId && !UUID_RE.test(q.staffId)) throw validationFailed('staffId must be a UUID.');
    for (const [name, v] of [['from', q.from], ['to', q.to]] as const) if (v && !ISO_RE.test(v)) throw validationFailed(`${name} must be an ISO-8601 UTC timestamp.`);
    const actions = q.category ? [...SECURITY_EVENT_CATEGORIES[q.category]] : Object.values(SECURITY_EVENT_CATEGORIES).flat();
    const where: Prisma.AdminAuditEventWhereInput = {
      action: { in: actions },
      ...(q.outcome ? { outcome: q.outcome } : {}),
      ...(q.staffId ? { OR: [{ actorStaffId: q.staffId }, { targetType: 'staff_account', targetId: q.staffId }] } : {}),
      ...(q.from || q.to ? { occurredAt: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lt: new Date(q.to) } : {}) } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.adminAuditEvent.count({ where }),
      this.prisma.adminAuditEvent.findMany({
        where,
        orderBy: { sequence: 'desc' },
        skip: (p - 1) * pageSize,
        take: pageSize,
        select: { sequence: true, occurredAt: true, actorKind: true, actorStaffId: true, action: true, targetType: true, targetId: true, outcome: true, reasonCode: true, details: true },
      }),
    ]);
    return {
      items: rows.map((r) => ({ ...auditView(r), category: Object.entries(SECURITY_EVENT_CATEGORIES).find(([, a]) => a.includes(r.action))?.[0] ?? null })),
      page: p,
      pageSize,
      total,
    };
  }

  /** Dashboard counters (last 24 h and 7 days) plus current restriction / approval state. */
  async summary() {
    const now = this.clock.now();
    const day = new Date(now.getTime() - 24 * 3600 * 1000);
    const week = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
    const categories: Record<string, { last24h: number; last7d: number }> = {};
    for (const [name, actions] of Object.entries(SECURITY_EVENT_CATEGORIES)) {
      const [d, w] = await Promise.all([
        this.prisma.adminAuditEvent.count({ where: { action: { in: [...actions] }, occurredAt: { gte: day } } }),
        this.prisma.adminAuditEvent.count({ where: { action: { in: [...actions] }, occurredAt: { gte: week } } }),
      ]);
      categories[name] = { last24h: d, last7d: w };
    }
    const [restricted, pendingApprovals, pendingEmergency, openTickets, chainBreak] = await Promise.all([
      this.prisma.staffAccount.count({ where: { recoveryReviewRequiredAt: { not: null } } }),
      this.prisma.adminApprovalRequest.count({ where: { status: 'PENDING', expiresAt: { gt: now } } }),
      this.prisma.adminApprovalRequest.count({ where: { status: 'PENDING', emergency: true, expiresAt: { gt: now } } }),
      this.prisma.staffProvisioningTicket.count({ where: { status: 'OPEN', expiresAt: { gt: now } } }),
      this.prisma.$queryRaw<Array<{ broken: bigint | null }>>`SELECT admin_audit_chain_first_break() AS broken`,
    ]);
    return {
      generatedAt: utc(now),
      categories,
      recoveryRestrictedStaff: restricted,
      pendingApprovals,
      pendingEmergencyRecoveries: pendingEmergency,
      openCredentialTickets: openTickets,
      auditChain: chainBreak[0]?.broken === null || chainBreak[0]?.broken === undefined ? 'INTACT' : 'BROKEN',
    };
  }
}
