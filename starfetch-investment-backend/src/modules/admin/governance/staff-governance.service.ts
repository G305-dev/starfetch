import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock, utc } from '../core/admin-clock';
import { ADMIN_ERROR, adminError, governanceUnavailable, invalidState, notFound, validationFailed } from '../core/admin-errors';
import { normalizeStaffEmail } from '../auth/services/staff-auth.service';
import { LockedStaff } from '../core/staff-locks';
import { ALL_PERMISSION_KEYS, NON_GRANTABLE_PERMISSION_KEYS, STAFF_ROLE_KEYS, SUPER_ADMIN_FORBIDDEN_PERMISSIONS } from '../rbac/permission-catalogue';
import { PermissionResolver } from '../rbac/permission.resolver';
import { DraftRequest, requireReason } from './approval.service';
import { GovernanceExecutor, isRoleKey, PreconditionFailed } from './governance-executor';
import {
  APPROVAL_ACTIONS,
  ApprovalAction,
  GOVERNANCE_POLICY,
  GOVERNANCE_STEP_UP,
  IDENTITY_VERIFICATION_METHODS,
  INDEPENDENT_RECOVERY,
  SAFE_AUDIT_DETAIL_FIELDS,
} from './governance.constants';
import { countIndependentRecoveryAuthorizers, independentAuthorizerGap } from './independent-recovery';

const STAFF_STATUSES = ['INVITED', 'PENDING_MFA', 'ACTIVE', 'SUSPENDED', 'OFFBOARDED'] as const;
const NON_GRANTABLE = new Set<string>(NON_GRANTABLE_PERMISSION_KEYS);
const SA_FORBIDDEN = new Set<string>(SUPER_ADMIN_FORBIDDEN_PERMISSIONS);

/** Actions offered on a staff record and the route that creates each request. */
/** A2-IR: availableActions key of the independent recovery authorization (POST staff/:id/recovery-authorization). */
export const INDEPENDENT_RECOVERY_ACTION_KEY = 'STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION';

const STAFF_ACTIONS: ApprovalAction[] = [
  'STAFF_INVITATION_REISSUE',
  'STAFF_INVITATION_REVOKE',
  'STAFF_SUSPEND',
  'STAFF_REINSTATE',
  'STAFF_OFFBOARD',
  'STAFF_SESSIONS_REVOKE',
  'STAFF_MFA_RESET',
  'STAFF_RECOVERY_COMPLETE',
];

export type ActionAvailability = 'AVAILABLE' | 'DENIED' | 'PENDING_APPROVAL' | 'UNAVAILABLE' | 'RECOVERY_RESTRICTED';

export function page(q: { page?: unknown; pageSize?: unknown }) {
  const p = q.page === undefined ? 1 : Number(q.page);
  const s = q.pageSize === undefined ? GOVERNANCE_POLICY.pageSizeDefault : Number(q.pageSize);
  if (!Number.isInteger(p) || p < 1 || p > 10_000 || !Number.isInteger(s) || s < 1 || s > GOVERNANCE_POLICY.pageSizeMax) {
    throw validationFailed(`page must be ≥ 1 and pageSize 1–${GOVERNANCE_POLICY.pageSizeMax}.`);
  }
  return { page: p, pageSize: s };
}

/** Audit details filtered to the allow-list (values were already redacted at write time). */
export function safeDetails(details: Prisma.JsonValue | null): Record<string, unknown> | null {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) if (SAFE_AUDIT_DETAIL_FIELDS.has(k)) out[k] = v;
  return out;
}

/**
 * Staff directory, staff records, role/permission catalogue and the builders that turn API bodies into
 * maker-checker drafts (A2 §2, §4). Reads never return password hashes, ciphertext, token hashes, PIN HMACs,
 * recovery-code HMACs, ipClassHash or audit hashes.
 */
@Injectable()
export class StaffGovernanceService {
  private readonly executor: GovernanceExecutor;

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: PermissionResolver,
    private readonly config: AdminConfigService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {
    this.executor = new GovernanceExecutor({ record: async () => undefined });
  }

  // ── Directory ─────────────────────────────────────────────────────────────

  async directory(q: { search?: string; status?: string; role?: string; page?: unknown; pageSize?: unknown }) {
    const { page: p, pageSize } = page(q);
    if (q.status && !(STAFF_STATUSES as readonly string[]).includes(q.status)) throw validationFailed('Unknown status filter.');
    if (q.role && !isRoleKey(q.role)) throw validationFailed('Unknown role filter.');
    const search = q.search?.trim();
    if (search && search.length > 120) throw validationFailed('search is too long.');
    const where: Prisma.StaffAccountWhereInput = {
      ...(q.status ? { status: q.status as (typeof STAFF_STATUSES)[number] } : {}),
      ...(q.role ? { roleAssignments: { some: { roleKey: q.role, status: { not: 'REVOKED' } } } } : {}),
      ...(search
        ? { OR: [{ displayName: { contains: search, mode: 'insensitive' } }, { normalizedEmail: { contains: search.toLowerCase() } }] }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.staffAccount.count({ where }),
      this.prisma.staffAccount.findMany({
        where,
        orderBy: [{ displayName: 'asc' }, { id: 'asc' }],
        skip: (p - 1) * pageSize,
        take: pageSize,
        select: {
          id: true,
          email: true,
          displayName: true,
          status: true,
          version: true,
          lastLoginAt: true,
          activatedAt: true,
          createdAt: true,
          isBootstrapIdentity: true,
          recoveryReviewRequiredAt: true,
          roleAssignments: { where: { status: { not: 'REVOKED' } }, select: { roleKey: true, status: true } },
          mfaFactors: { where: { status: 'ACTIVE' }, select: { id: true } },
        },
      }),
    ]);
    return {
      items: rows.map((s) => ({
        id: s.id,
        displayName: s.displayName,
        email: s.email,
        status: s.status,
        version: s.version,
        roles: s.roleAssignments.map((a) => ({ roleKey: a.roleKey, status: a.status })),
        mfaEnrolled: s.mfaFactors.length > 0,
        recoveryRestricted: s.recoveryReviewRequiredAt !== null,
        bootstrapIdentity: s.isBootstrapIdentity,
        lastLoginAt: s.lastLoginAt ? utc(s.lastLoginAt) : null,
        activatedAt: s.activatedAt ? utc(s.activatedAt) : null,
        createdAt: utc(s.createdAt),
      })),
      page: p,
      pageSize,
      total,
    };
  }

  async details(viewerId: string, staffId: string) {
    const s = await this.prisma.staffAccount.findUnique({
      where: { id: staffId },
      include: {
        roleAssignments: { orderBy: { createdAt: 'asc' } },
        mfaFactors: { where: { status: { in: ['ACTIVE', 'PENDING'] } }, select: { id: true, type: true, status: true, confirmedAt: true, createdAt: true } },
        invitations: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, expiresAt: true, acceptedAt: true, revokedAt: true, revokeReason: true, pinConsumedAt: true, createdAt: true } },
        provisioningTickets: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, purpose: true, status: true, expiresAt: true, issuedAt: true, createdAt: true } },
        recoveryReviewAuthorization: { select: { id: true, status: true, createdAt: true, approvedAt: true, approvalRequestId: true } },
      },
    });
    if (!s) throw notFound('The staff member');
    const now = this.clock.now();
    const [liveSessions, unusedCodes, pending] = await Promise.all([
      this.prisma.staffSession.count({ where: { staffAccountId: staffId, revokedAt: null, absoluteExpiresAt: { gt: now }, idleExpiresAt: { gt: now } } }),
      this.prisma.staffRecoveryCode.count({ where: { staffAccountId: staffId, usedAt: null, invalidatedAt: null } }),
      this.prisma.adminApprovalRequest.findMany({ where: { targetStaffId: staffId, status: 'PENDING' }, select: { id: true, action: true, createdAt: true, expiresAt: true } }),
    ]);
    const inv = s.invitations[0];
    const ticket = s.provisioningTickets[0];
    const viewer = await this.resolver.resolve(viewerId);
    const locked: LockedStaff = {
      id: s.id,
      email: s.email,
      normalizedEmail: s.normalizedEmail,
      status: s.status,
      version: s.version,
      lockedUntil: s.lockedUntil,
      recoveryReviewRequiredAt: s.recoveryReviewRequiredAt,
      recoveryReviewAuthorizationId: s.recoveryReviewAuthorizationId,
    };
    const availableActions: Record<
      string,
      { state: ActionAvailability; reason?: string; approvalRequestId?: string; requiredPermission: string; requiredPermissions?: string[]; decisionMode?: string; stepUp?: Record<string, unknown> }
    > = {};
    for (const action of STAFF_ACTIONS) {
      const spec = APPROVAL_ACTIONS[action];
      const base = { requiredPermission: spec.maker };
      const p = pending.find((r) => r.action === action);
      if (staffId === viewerId) availableActions[action] = { ...base, state: 'DENIED', reason: 'OWN_ACCOUNT' };
      else if (!viewer.permissions.includes(spec.maker)) availableActions[action] = { ...base, state: 'DENIED', reason: 'MISSING_PERMISSION' };
      else if (p) availableActions[action] = { ...base, state: 'PENDING_APPROVAL', approvalRequestId: p.id };
      else {
        const payload = action === 'STAFF_RECOVERY_COMPLETE' ? { recoveryAuthorizationId: s.recoveryReviewAuthorizationId } : {};
        try {
          await this.executor.precheck(this.prisma as unknown as Prisma.TransactionClient, action, locked, payload, now);
          availableActions[action] = {
            ...base,
            state: 'AVAILABLE',
            stepUp: { operation: GOVERNANCE_STEP_UP.request(action), targetType: 'staff_account', targetId: s.id, targetVersion: s.version },
          };
        } catch (e) {
          if (!(e instanceof PreconditionFailed)) throw e;
          const restricted = (e.context as { restriction?: string } | undefined)?.restriction === 'RECOVERY_REVIEW_PENDING';
          availableActions[action] = { ...base, state: restricted ? 'RECOVERY_RESTRICTED' : 'UNAVAILABLE', reason: e.code };
        }
      }
    }
    availableActions[INDEPENDENT_RECOVERY_ACTION_KEY] = this.independentRecoveryAvailability(viewerId, viewer, s, pending);
    const authorizedBy = s.recoveryReviewAuthorization?.approvalRequestId
      ? await this.prisma.adminApprovalRequest.findUnique({ where: { id: s.recoveryReviewAuthorization.approvalRequestId }, select: { id: true, checkerKind: true, emergency: true } })
      : null;
    return {
      id: s.id,
      displayName: s.displayName,
      email: s.email,
      status: s.status,
      version: s.version,
      etag: `"${s.version}"`,
      bootstrapIdentity: s.isBootstrapIdentity,
      createdAt: utc(s.createdAt),
      activatedAt: s.activatedAt ? utc(s.activatedAt) : null,
      suspendedAt: s.suspendedAt ? utc(s.suspendedAt) : null,
      offboardedAt: s.offboardedAt ? utc(s.offboardedAt) : null,
      lastLoginAt: s.lastLoginAt ? utc(s.lastLoginAt) : null,
      passwordChangedAt: s.passwordChangedAt ? utc(s.passwordChangedAt) : null,
      temporarilyLocked: !!(s.lockedUntil && s.lockedUntil > now),
      roles: s.roleAssignments.map((a) => ({
        roleKey: a.roleKey,
        status: a.status,
        bootstrap: a.bootstrap,
        grantedApprovalId: a.grantedApprovalId,
        revokedApprovalId: a.revokedApprovalId,
        activatedAt: a.activatedAt ? utc(a.activatedAt) : null,
        revokedAt: a.revokedAt ? utc(a.revokedAt) : null,
      })),
      mfa: {
        enrolled: s.mfaFactors.some((f) => f.status === 'ACTIVE'),
        factors: s.mfaFactors.map((f) => ({ id: f.id, type: f.type, status: f.status, confirmedAt: f.confirmedAt ? utc(f.confirmedAt) : null, createdAt: utc(f.createdAt) })),
        unusedRecoveryCodes: unusedCodes,
      },
      invitation: inv
        ? {
            state: inv.pinConsumedAt ? 'COMPLETED' : inv.revokedAt ? 'REVOKED' : inv.expiresAt <= now ? 'EXPIRED' : inv.acceptedAt ? 'ACCEPTED_PENDING_MFA' : 'OPEN',
            expiresAt: utc(inv.expiresAt),
            revokeReason: inv.revokeReason,
            createdAt: utc(inv.createdAt),
          }
        : null,
      credentialTicket: ticket
        ? { id: ticket.id, purpose: ticket.purpose, status: ticket.status === 'OPEN' && ticket.expiresAt <= now ? 'EXPIRED' : ticket.status, expiresAt: utc(ticket.expiresAt), issuedAt: ticket.issuedAt ? utc(ticket.issuedAt) : null }
        : null,
      recovery: s.recoveryReviewAuthorization
        ? {
            restricted: true,
            recoveryAuthorizationId: s.recoveryReviewAuthorization.id,
            status: s.recoveryReviewAuthorization.status,
            restrictedAt: utc(s.recoveryReviewAuthorization.createdAt),
            approvedAt: s.recoveryReviewAuthorization.approvedAt ? utc(s.recoveryReviewAuthorization.approvedAt) : null,
            // A2-IR: how the recovery was authorized (null while awaiting review).
            approvalRequestId: authorizedBy?.id ?? null,
            decisionMode: authorizedBy ? (authorizedBy.checkerKind === INDEPENDENT_RECOVERY.checkerKind ? 'INDEPENDENT_AUTHORIZATION' : 'MAKER_CHECKER') : null,
          }
        : { restricted: false },
      liveSessions,
      pendingApprovals: pending.map((r) => ({ id: r.id, action: r.action, createdAt: utc(r.createdAt), expiresAt: utc(r.expiresAt) })),
      availableActions,
    };
  }

  async sessions(staffId: string, q: { page?: unknown; pageSize?: unknown }) {
    const { page: p, pageSize } = page(q);
    await this.requireStaff(staffId);
    const now = this.clock.now();
    const where = { staffAccountId: staffId };
    const [total, rows] = await Promise.all([
      this.prisma.staffSession.count({ where }),
      this.prisma.staffSession.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (p - 1) * pageSize,
        take: pageSize,
        select: { id: true, createdAt: true, lastActivityAt: true, idleExpiresAt: true, absoluteExpiresAt: true, ipClassLabel: true, revokedAt: true, revokeReason: true, amr: true },
      }),
    ]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        state: r.revokedAt ? 'REVOKED' : r.absoluteExpiresAt <= now || r.idleExpiresAt <= now ? 'EXPIRED' : 'ACTIVE',
        createdAt: utc(r.createdAt),
        lastActivityAt: utc(r.lastActivityAt),
        idleExpiresAt: utc(r.idleExpiresAt),
        absoluteExpiresAt: utc(r.absoluteExpiresAt),
        networkClass: r.ipClassLabel,
        authMethods: r.amr,
        revokedAt: r.revokedAt ? utc(r.revokedAt) : null,
        revokeReason: r.revokeReason,
      })),
      page: p,
      pageSize,
      total,
    };
  }

  /** Activity and security history of one staff member (as actor or as target). */
  async history(staffId: string, q: { page?: unknown; pageSize?: unknown }) {
    const { page: p, pageSize } = page(q);
    await this.requireStaff(staffId);
    const where: Prisma.AdminAuditEventWhereInput = { OR: [{ actorStaffId: staffId }, { targetType: 'staff_account', targetId: staffId }] };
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
    return { items: rows.map(auditView), page: p, pageSize, total };
  }

  async effectivePermissions(staffId: string) {
    await this.requireStaff(staffId);
    const resolved = await this.resolver.resolve(staffId);
    const now = this.clock.now();
    const assignments = await this.prisma.staffRoleAssignment.findMany({ where: { staffAccountId: staffId, status: { not: 'REVOKED' } } });
    const sources: Array<Record<string, unknown>> = [];
    for (const a of assignments) {
      const def = await this.executor.effectiveDefinition(this.prisma as unknown as Prisma.TransactionClient, a.roleKey, now);
      sources.push({
        roleKey: a.roleKey,
        assignmentStatus: a.status,
        effectiveDefinitionVersion: def?.version ?? null,
        contributes: a.status === 'ACTIVE' && !!def && resolved.roles.includes(a.roleKey),
        reason: a.status !== 'ACTIVE' ? 'ASSIGNMENT_NOT_ACTIVE' : !def ? 'NO_APPROVED_DEFINITION' : resolved.roles.length === 0 ? 'ACCOUNT_NOT_ACTIVE' : null,
      });
    }
    return { staffId, roles: resolved.roles, permissions: resolved.permissions, sources };
  }

  // ── Roles & permissions catalogue ────────────────────────────────────────

  async roles() {
    const now = this.clock.now();
    const out: Array<Record<string, unknown>> = [];
    for (const roleKey of STAFF_ROLE_KEYS) {
      const [latest, effective, holders, pending] = await Promise.all([
        this.prisma.staffRoleDefinition.findFirst({ where: { roleKey }, orderBy: { version: 'desc' } }),
        this.executor.effectiveDefinition(this.prisma as unknown as Prisma.TransactionClient, roleKey, now),
        this.prisma.staffRoleAssignment.count({ where: { roleKey, status: 'ACTIVE' } }),
        this.prisma.adminApprovalRequest.findFirst({ where: { action: 'ROLE_DEFINITION_CHANGE', targetId: roleKey, status: 'PENDING' }, select: { id: true } }),
      ]);
      out.push({
        roleKey,
        latestVersion: latest?.version ?? 0,
        etag: `"${latest?.version ?? 0}"`,
        latestStatus: latest?.status ?? null,
        effectiveVersion: effective?.version ?? null,
        effectivePermissionCount: effective?.permissions.length ?? 0,
        confersPermissions: !!effective,
        activeHolders: holders,
        pendingChangeRequestId: pending?.id ?? null,
      });
    }
    return { items: out };
  }

  async role(roleKey: string) {
    if (!isRoleKey(roleKey)) throw notFound('The role');
    const defs = await this.prisma.staffRoleDefinition.findMany({ where: { roleKey }, orderBy: { version: 'desc' }, include: { approval: true } });
    const holders = await this.prisma.staffRoleAssignment.findMany({
      where: { roleKey, status: { not: 'REVOKED' } },
      select: { status: true, staffAccount: { select: { id: true, displayName: true, status: true } } },
    });
    const now = this.clock.now();
    const effective = defs.find((d) => d.status === 'APPROVED' && d.approvalId && d.effectiveAt && d.effectiveAt <= now);
    return {
      roleKey,
      latestVersion: defs[0]?.version ?? 0,
      etag: `"${defs[0]?.version ?? 0}"`,
      effectiveVersion: effective?.version ?? null,
      // A4/A5 operational closeout (additive): the permissions conferred NOW and the instant they were read. A role editor
      // must start from exactly this list and send expectedEffectiveVersion = effectiveVersion (null for an initial definition).
      effectivePermissions: effective ? [...effective.permissions].sort() : [],
      readAt: utc(now),
      superAdminForbiddenPermissions: roleKey === 'SUPER_ADMIN' ? [...SUPER_ADMIN_FORBIDDEN_PERMISSIONS] : [],
      definitions: defs.map((d) => ({
        version: d.version,
        status: d.status,
        effective: d.id === effective?.id,
        permissions: [...d.permissions].sort(),
        effectiveAt: d.effectiveAt ? utc(d.effectiveAt) : null,
        createdAt: utc(d.createdAt),
        approval: d.approval
          ? {
              kind: d.approval.kind,
              approvalRequestId: d.approval.approvalRequestId,
              makerStaffId: d.approval.makerStaffId,
              checkerStaffId: d.approval.checkerStaffId,
              approvedAt: utc(d.approval.approvedAt),
            }
          : null,
      })),
      holders: holders.map((h) => ({ staffId: h.staffAccount.id, displayName: h.staffAccount.displayName, staffStatus: h.staffAccount.status, assignmentStatus: h.status })),
    };
  }

  async permissions() {
    const rows = await this.prisma.staffPermission.findMany({ orderBy: { key: 'asc' } });
    const now = this.clock.now();
    const grants = new Map<string, string[]>();
    for (const roleKey of STAFF_ROLE_KEYS) {
      const def = await this.executor.effectiveDefinition(this.prisma as unknown as Prisma.TransactionClient, roleKey, now);
      for (const p of def?.permissions ?? []) grants.set(p, [...(grants.get(p) ?? []), roleKey]);
    }
    return {
      items: rows.map((r) => ({
        key: r.key,
        grantable: !r.nonGrantable,
        source: r.source,
        superAdminForbidden: SA_FORBIDDEN.has(r.key),
        effectivelyGrantedBy: grants.get(r.key) ?? [],
        domain: r.key.split('.')[0],
      })),
      total: rows.length,
    };
  }

  /** A2-IR: whether the viewer can independently authorize this staff member's recovery right now. */
  private independentRecoveryAvailability(
    viewerId: string,
    viewer: { roles: string[]; permissions: string[] },
    s: { id: string; status: string; version: number; recoveryReviewRequiredAt: Date | null; recoveryReviewAuthorizationId: string | null; recoveryReviewAuthorization: { status: string } | null },
    pending: Array<{ id: string; action: string }>,
  ) {
    const base = {
      requiredPermission: INDEPENDENT_RECOVERY.permissions[1] as string,
      requiredPermissions: [...INDEPENDENT_RECOVERY.permissions] as string[],
      decisionMode: INDEPENDENT_RECOVERY.decisionMode as string,
    };
    if (s.id === viewerId) return { ...base, state: 'DENIED' as ActionAvailability, reason: 'OWN_ACCOUNT' };
    const gap = independentAuthorizerGap(viewer);
    if (gap) return { ...base, state: 'DENIED' as ActionAvailability, reason: gap };
    if (s.recoveryReviewRequiredAt === null || !s.recoveryReviewAuthorization) return { ...base, state: 'UNAVAILABLE' as ActionAvailability, reason: 'NOT_UNDER_RECOVERY_REVIEW' };
    if (s.recoveryReviewAuthorization.status !== 'RESTRICTED_PENDING_SECURITY_REVIEW') return { ...base, state: 'UNAVAILABLE' as ActionAvailability, reason: ADMIN_ERROR.RECOVERY_ALREADY_AUTHORIZED };
    if (s.status !== 'ACTIVE') return { ...base, state: 'UNAVAILABLE' as ActionAvailability, reason: 'TARGET_NOT_ACTIVE' };
    const p = pending.find((r) => r.action === INDEPENDENT_RECOVERY.action);
    if (p) return { ...base, state: 'PENDING_APPROVAL' as ActionAvailability, approvalRequestId: p.id };
    return {
      ...base,
      state: 'AVAILABLE' as ActionAvailability,
      stepUp: { operation: GOVERNANCE_STEP_UP.recoveryAuthorize, targetType: 'staff_account', targetId: s.id, targetVersion: s.version },
    };
  }

  private async requireStaff(staffId: string) {
    if (!(await this.prisma.staffAccount.findUnique({ where: { id: staffId }, select: { id: true } }))) throw notFound('The staff member');
  }

  // ── Draft builders (request bodies → maker-checker drafts) ───────────────

  inviteDraft(body: Record<string, unknown>): DraftRequest {
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    if (email.length < 3 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw validationFailed('email is not valid.');
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    if (displayName.length < 1 || displayName.length > 120) throw validationFailed('displayName must be 1–120 characters.');
    const roleKeys = body.roleKeys;
    if (!Array.isArray(roleKeys) || roleKeys.length < 1 || roleKeys.length > GOVERNANCE_POLICY.maxInviteRoles || !roleKeys.every(isRoleKey) || new Set(roleKeys).size !== roleKeys.length) {
      throw validationFailed(`roleKeys must list 1–${GOVERNANCE_POLICY.maxInviteRoles} distinct roles.`);
    }
    return {
      action: 'STAFF_INVITE',
      targetStaffId: null,
      payload: { email, normalizedEmail: normalizeStaffEmail(email), displayName, roleKeys: [...roleKeys].sort() },
      reason: requireReason(body.reason),
    };
  }

  staffDraft(action: ApprovalAction, staffId: string, body: Record<string, unknown>): DraftRequest {
    const reason = requireReason(body.reason);
    switch (action) {
      case 'STAFF_ROLE_GRANT':
      case 'STAFF_ROLE_REVOKE':
        if (!isRoleKey(body.roleKey)) throw validationFailed('roleKey is not a staff role.');
        return { action, targetStaffId: staffId, payload: { roleKey: body.roleKey }, reason };
      case 'STAFF_MFA_RESET':
        return { action, targetStaffId: staffId, payload: { identityVerification: identity(body.identityVerification) }, reason };
      default:
        return { action, targetStaffId: staffId, payload: {}, reason };
    }
  }

  /**
   * Recovery review request (A2-05/06). Refuses early when no independent checker exists: the caller learns whether
   * the emergency (recovery-authority) path is enabled.
   */
  async recoveryDraft(makerId: string, staffId: string, body: Record<string, unknown>): Promise<DraftRequest> {
    const reason = requireReason(body.reason);
    const authId = body.recoveryAuthorizationId;
    if (typeof authId !== 'string' || !/^[0-9a-f-]{36}$/i.test(authId)) throw validationFailed('recoveryAuthorizationId is required.');
    const verification = identity(body.identityVerification);
    const emergency = body.emergency === true;
    const eligible = await this.eligibleCheckers('staff.mfa.reset.approve', [makerId, staffId]);
    // A2-IR: eligible independent authorizers (the maker included) make the emergency path unnecessary.
    const independent = await countIndependentRecoveryAuthorizers(this.prisma as unknown as Prisma.TransactionClient, this.resolver, [staffId]);
    const authority = this.config.recoveryAuthority;
    if (emergency) {
      if (authority.state !== 'enabled') throw governanceUnavailable('EMERGENCY_RECOVERY');
      if (eligible > 0) throw invalidState('An independent staff checker is available; use the standard recovery request.', { eligibleCheckers: eligible });
      if (independent > 0) {
        throw invalidState('A Super Admin can authorize this recovery independently; use the independent recovery authorization.', { independentAuthorizers: independent });
      }
    } else if (eligible === 0) {
      throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.NO_ELIGIBLE_CHECKER, 'No other staff member can independently approve this recovery.', {
        emergencyRecovery: authority.state === 'enabled' ? 'AVAILABLE' : 'DISABLED',
        independentAuthorization: independent > 0 ? 'AVAILABLE' : 'UNAVAILABLE',
        independentAuthorizers: independent,
      });
    }
    return { action: 'STAFF_RECOVERY_COMPLETE', targetStaffId: staffId, payload: { recoveryAuthorizationId: authId, identityVerification: verification }, reason, emergency };
  }

  /** A2-IR: body of POST staff/:id/recovery-authorization. The caller must confirm the identity check explicitly. */
  recoveryAuthorizationInput(body: Record<string, unknown>) {
    const reason = requireReason(body.reason);
    const authId = body.recoveryAuthorizationId;
    if (typeof authId !== 'string' || !/^[0-9a-f-]{36}$/i.test(authId)) throw validationFailed('recoveryAuthorizationId is required.');
    const identityVerification = identity(body.identityVerification);
    if (body.identityVerified !== true) throw validationFailed('Confirm that you independently verified the person\'s identity (identityVerified: true).');
    return { recoveryAuthorizationId: authId.toLowerCase(), identityVerification, reason };
  }

  /** Staff who could act as checker: ACTIVE, unrestricted, with an active factor and the permission. */
  async eligibleCheckers(permission: string, exclude: string[]): Promise<number> {
    const candidates = await this.prisma.staffAccount.findMany({
      where: { id: { notIn: exclude }, status: 'ACTIVE', recoveryReviewRequiredAt: null, mfaFactors: { some: { status: 'ACTIVE' } } },
      select: { id: true },
    });
    let n = 0;
    for (const c of candidates) if ((await this.resolver.resolve(c.id)).permissions.includes(permission)) n += 1;
    return n;
  }

  async roleDefinitionDraft(roleKey: string, body: Record<string, unknown>): Promise<DraftRequest> {
    if (!isRoleKey(roleKey)) throw notFound('The role');
    const reason = requireReason(body.reason);
    const perms = body.permissions;
    if (!Array.isArray(perms) || perms.length > GOVERNANCE_POLICY.maxRolePermissions || !perms.every((p) => typeof p === 'string')) {
      throw validationFailed('permissions must be an array of permission keys.');
    }
    const unique = [...new Set(perms as string[])].sort();
    if (unique.length !== perms.length) throw validationFailed('permissions contains duplicates.');
    const known = new Set(ALL_PERMISSION_KEYS);
    const bad = unique.filter((p) => !known.has(p) || NON_GRANTABLE.has(p));
    if (bad.length) throw validationFailed(`Unknown or non-grantable permissions: ${bad.slice(0, 5).join(', ')}`);
    // A4/A5 operational closeout: optional effective-version binding (see ApprovalService.bindRoleDefinition). Absent =
    // not supplied; null = "this is the role's initial definition"; a positive integer = the effective version the edit
    // was derived from. The server recomputes added / removed / baseVersion under the governance lock.
    let binding: { expectedEffectiveVersion?: number | null } = {};
    if (Object.prototype.hasOwnProperty.call(body, 'expectedEffectiveVersion')) {
      const v = body.expectedEffectiveVersion;
      if (v !== null && !(typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 999_999_999)) {
        throw validationFailed('expectedEffectiveVersion must be null (initial definition) or the positive effective version the edit is based on.');
      }
      binding = { expectedEffectiveVersion: v as number | null };
    }
    const current = await this.executor.effectiveDefinition(this.prisma as unknown as Prisma.TransactionClient, roleKey, this.clock.now());
    const before = new Set(current?.permissions ?? []);
    const added = unique.filter((p) => !before.has(p));
    const removed = [...before].filter((p) => !unique.includes(p)).sort();
    return { action: 'ROLE_DEFINITION_CHANGE', targetStaffId: null, roleKey, payload: { roleKey, permissions: unique, added, removed, baseVersion: current?.version ?? null, ...binding }, reason };
  }
}

function identity(v: unknown): { method: string; reference: string } {
  const o = (v ?? {}) as { method?: unknown; reference?: unknown };
  if (typeof o.method !== 'string' || !(IDENTITY_VERIFICATION_METHODS as readonly string[]).includes(o.method)) {
    throw validationFailed(`identityVerification.method must be one of ${IDENTITY_VERIFICATION_METHODS.join(', ')}.`);
  }
  const ref = typeof o.reference === 'string' ? o.reference.trim() : '';
  if (ref.length < 3 || ref.length > 120) throw validationFailed('identityVerification.reference must be 3–120 characters (a ticket or case reference, not personal data).');
  return { method: o.method, reference: ref };
}

export function auditView(r: {
  sequence: bigint;
  occurredAt: Date;
  actorKind: string;
  actorStaffId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  outcome: string;
  reasonCode: string | null;
  details: Prisma.JsonValue | null;
}) {
  return {
    sequence: r.sequence.toString(),
    occurredAt: utc(r.occurredAt),
    actorKind: r.actorKind,
    actorStaffId: r.actorStaffId,
    action: r.action,
    targetType: r.targetType,
    targetId: r.targetId,
    outcome: r.outcome,
    reasonCode: r.reasonCode,
    details: safeDetails(r.details),
  };
}
