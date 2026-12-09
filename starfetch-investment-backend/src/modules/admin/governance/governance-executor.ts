/**
 * A2 — effects of an approved maker-checker request, and the preconditions that guard them.
 *
 * Plain class (no Nest DI) so the operator CLI (recovery-authority approval) runs exactly the same code as the API.
 * Every method runs inside the caller's READ COMMITTED transaction (H-01), AFTER the approval row has been moved to
 * APPROVED in that same transaction (the DB triggers check that), and after the target staff row is locked.
 * Lock order (A2-07): governance advisory → approval request → staff rows (id order) → sessions → challenges →
 * factors → codes / grants / resets / invitations → provisioning tickets → audit (last).
 */
import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AdminAuditInput } from '../audit/admin-audit.service';
import { addSeconds } from '../core/admin-clock';
import { ADMIN_ERROR } from '../core/admin-errors';
import { LockedStaff } from '../core/staff-locks';
import { AuthzEvidenceSealer } from '../authz/authz-evidence';
import { ALL_PERMISSION_KEYS, NON_GRANTABLE_PERMISSION_KEYS, STAFF_ROLE_KEYS, SUPER_ADMIN_FORBIDDEN_PERMISSIONS } from '../rbac/permission-catalogue';
import { ApprovalAction, GOVERNANCE_POLICY, roleConflicts } from './governance.constants';

type Tx = Prisma.TransactionClient;

export interface AuditWriter {
  record(tx: Tx, input: AdminAuditInput): Promise<void>;
}

/** Who executes: the staff checker (API) or the operator CLI on behalf of a recovery authority. */
export type ExecutionActor =
  | { kind: 'STAFF'; staffId: string; sessionId: string; requestId?: string }
  | { kind: 'CLI'; operator: string; approvalReference: string; requestId?: string };

export interface ApprovalRow {
  id: string;
  action: string;
  targetType: string;
  targetId: string;
  targetStaffId: string | null;
  targetVersion: number;
  payload: Prisma.JsonValue;
  makerStaffId: string | null;
  emergency: boolean;
  /** A2-IR: 'SINGLE_AUTHORIZER' for an independent recovery authorization (optional for older callers). */
  checkerKind?: string | null;
}

/** A precondition failure: an HTTP error at request time, a STALE request at decision time. */
export class PreconditionFailed extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
    readonly context?: Record<string, unknown>,
    /** Phase A3: the reason recorded when this failure closes a request at decision time (default: code). */
    readonly staleReason?: string,
  ) {
    super(message);
  }
}

const invalid = (message: string, context?: Record<string, unknown>) =>
  new PreconditionFailed(ADMIN_ERROR.INVALID_STATE, HttpStatus.UNPROCESSABLE_ENTITY, message, context);

const GRANTABLE = new Set(ALL_PERMISSION_KEYS.filter((k) => !(NON_GRANTABLE_PERMISSION_KEYS as readonly string[]).includes(k)));
const SA_FORBIDDEN = new Set<string>(SUPER_ADMIN_FORBIDDEN_PERMISSIONS);
const ROLES = new Set<string>(STAFF_ROLE_KEYS);

export function isRoleKey(v: unknown): v is string {
  return typeof v === 'string' && ROLES.has(v);
}

function obj(p: Prisma.JsonValue): Record<string, unknown> {
  return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
}

export class GovernanceExecutor {
  /**
   * A2-FAS: `sealer` signs the governance EFFECTS this executor writes (staff creation, reactivation, role
   * assignments, role-definition approvals). It is required for `execute`; read-only users (directory/controller)
   * construct the executor without it.
   */
  constructor(
    private readonly audit: AuditWriter,
    private readonly sealer?: Pick<AuthzEvidenceSealer, 'seal'>,
  ) {}

  private seal(...args: Parameters<AuthzEvidenceSealer['seal']>): string {
    if (!this.sealer) throw new Error('GovernanceExecutor: authorization evidence sealer is not configured');
    return this.sealer.seal(...args);
  }

  // ── Shared reads ──────────────────────────────────────────────────────────

  /** Open (non-revoked) role assignments of a staff member. */
  async openRoles(tx: Tx, staffId: string): Promise<string[]> {
    const rows = await tx.staffRoleAssignment.findMany({ where: { staffAccountId: staffId, status: { not: 'REVOKED' } }, select: { roleKey: true } });
    return rows.map((r) => r.roleKey).sort();
  }

  /** Latest definition version of a role (the version a role-definition change binds to). */
  async latestRoleVersion(tx: Tx, roleKey: string): Promise<number> {
    const d = await tx.staffRoleDefinition.findFirst({ where: { roleKey }, orderBy: { version: 'desc' }, select: { version: true } });
    return d?.version ?? 0;
  }

  /** Newest APPROVED + effective definition (what currently confers permissions). */
  async effectiveDefinition(tx: Tx, roleKey: string, now: Date) {
    return tx.staffRoleDefinition.findFirst({
      where: { roleKey, status: 'APPROVED', approvalId: { not: null }, effectiveAt: { lte: now } },
      orderBy: { version: 'desc' },
    });
  }

  /**
   * A2-09: number of ACTIVE, unrestricted staff with an ACTIVE SUPER_ADMIN assignment, excluding `excludeStaffId`.
   * Reads committed state; the governance advisory lock serialises every change that could lower it.
   */
  async otherActiveSuperAdmins(tx: Tx, excludeStaffId: string): Promise<number> {
    return tx.staffAccount.count({
      where: {
        id: { not: excludeStaffId },
        status: 'ACTIVE',
        recoveryReviewRequiredAt: null,
        roleAssignments: { some: { roleKey: 'SUPER_ADMIN', status: 'ACTIVE' } },
      },
    });
  }

  private async assertNotLastSuperAdmin(tx: Tx, target: LockedStaff): Promise<void> {
    const holds = (await tx.staffRoleAssignment.count({ where: { staffAccountId: target.id, roleKey: 'SUPER_ADMIN', status: 'ACTIVE' } })) > 0;
    if (!holds || target.status !== 'ACTIVE' || target.recoveryReviewRequiredAt !== null) return;
    if ((await this.otherActiveSuperAdmins(tx, target.id)) === 0) {
      throw new PreconditionFailed(
        ADMIN_ERROR.LAST_SUPER_ADMIN_PROTECTED,
        HttpStatus.CONFLICT,
        'This would leave no active Super Admin. Restore another Super Admin first.',
      );
    }
  }

  // ── Preconditions (request time AND execution time) ──────────────────────

  /**
   * Validates the action against the CURRENT state. `target` is the locked target staff row (null for invitations
   * and role-definition changes). Throws PreconditionFailed.
   */
  async precheck(tx: Tx, action: ApprovalAction, target: LockedStaff | null, payload: Record<string, unknown>, now: Date): Promise<void> {
    switch (action) {
      case 'STAFF_INVITE': {
        const email = String(payload.normalizedEmail ?? '');
        if (await tx.staffAccount.findUnique({ where: { normalizedEmail: email }, select: { id: true } })) {
          throw new PreconditionFailed(ADMIN_ERROR.CONFLICT, HttpStatus.CONFLICT, 'A staff account with this email already exists.');
        }
        const roles = payload.roleKeys as string[];
        const conflicts = roleConflicts(roles);
        if (conflicts.length) throw new PreconditionFailed(ADMIN_ERROR.ROLE_CONFLICT, HttpStatus.UNPROCESSABLE_ENTITY, 'These roles cannot be held together.', { conflicts });
        return;
      }
      case 'ROLE_DEFINITION_CHANGE': {
        const permissions = payload.permissions as string[];
        const roleKey = String(payload.roleKey);
        const bad = permissions.filter((p) => !GRANTABLE.has(p));
        if (bad.length) throw invalid('Unknown or non-grantable permissions.', { permissions: bad.slice(0, 10) });
        if (roleKey === 'SUPER_ADMIN') {
          const forbidden = permissions.filter((p) => SA_FORBIDDEN.has(p));
          if (forbidden.length) throw invalid('The Super Admin role may not hold these permissions.', { permissions: forbidden });
        }
        const current = await this.effectiveDefinition(tx, roleKey, now);
        const same = current && current.permissions.length === permissions.length && current.permissions.every((p) => permissions.includes(p));
        if (same) throw invalid('The proposed definition is identical to the current one.');
        return;
      }
      default:
        break;
    }
    if (!target) throw invalid('The staff member does not exist.');
    const restricted = target.recoveryReviewRequiredAt !== null;
    switch (action) {
      case 'STAFF_INVITATION_REISSUE':
      case 'STAFF_INVITATION_REVOKE':
        if (target.status !== 'INVITED' && target.status !== 'PENDING_MFA') throw invalid('Only staff who have not completed activation have an invitation.', { status: target.status });
        if (restricted) throw invalid('This account is under recovery review; use the recovery workflow.', { restriction: 'RECOVERY_REVIEW_PENDING' });
        return;
      case 'STAFF_SUSPEND':
        if (target.status !== 'ACTIVE') throw invalid('Only an active staff member can be suspended.', { status: target.status });
        await this.assertNotLastSuperAdmin(tx, target);
        return;
      case 'STAFF_REINSTATE':
        if (target.status !== 'SUSPENDED') throw invalid('Only a suspended staff member can be reinstated.', { status: target.status });
        if (restricted) throw invalid('This account is under recovery review; complete the recovery first.', { restriction: 'RECOVERY_REVIEW_PENDING' });
        return;
      case 'STAFF_OFFBOARD':
        if (target.status === 'OFFBOARDED') throw invalid('This staff member is already offboarded.');
        await this.assertNotLastSuperAdmin(tx, target);
        return;
      case 'STAFF_SESSIONS_REVOKE': {
        const live = await tx.staffSession.count({ where: { staffAccountId: target.id, revokedAt: null, absoluteExpiresAt: { gt: now } } });
        if (live === 0) throw invalid('This staff member has no active session.');
        return;
      }
      case 'STAFF_MFA_RESET':
        if (target.status !== 'ACTIVE') throw invalid('Only an active staff member can have the authenticator reset.', { status: target.status });
        if (restricted) throw invalid('This account is under recovery review; use the recovery workflow.', { restriction: 'RECOVERY_REVIEW_PENDING' });
        return;
      case 'STAFF_RECOVERY_COMPLETE': {
        if (!restricted || target.recoveryReviewAuthorizationId !== payload.recoveryAuthorizationId) {
          throw invalid('This account has no pending recovery review for that record.');
        }
        if (target.status === 'OFFBOARDED') throw invalid('This staff member is offboarded.');
        const auth = await tx.staffRecoveryAuthorization.findUnique({ where: { id: String(payload.recoveryAuthorizationId) } });
        if (!auth || auth.staffAccountId !== target.id || auth.status !== 'RESTRICTED_PENDING_SECURITY_REVIEW') throw invalid('The recovery record is not awaiting review.');
        return;
      }
      case 'STAFF_ROLE_GRANT': {
        if (target.status === 'OFFBOARDED' || target.status === 'SUSPENDED') throw invalid('Roles can only be granted to active or onboarding staff.', { status: target.status });
        if (restricted) throw invalid('This account is under recovery review.', { restriction: 'RECOVERY_REVIEW_PENDING' });
        const roles = await this.openRoles(tx, target.id);
        const roleKey = String(payload.roleKey);
        if (roles.includes(roleKey)) throw new PreconditionFailed(ADMIN_ERROR.CONFLICT, HttpStatus.CONFLICT, 'The staff member already holds this role.');
        const conflicts = roleConflicts([...roles, roleKey]);
        if (conflicts.length) throw new PreconditionFailed(ADMIN_ERROR.ROLE_CONFLICT, HttpStatus.UNPROCESSABLE_ENTITY, 'These roles cannot be held together.', { conflicts });
        return;
      }
      case 'STAFF_ROLE_REVOKE': {
        const roleKey = String(payload.roleKey);
        if (!(await this.openRoles(tx, target.id)).includes(roleKey)) throw invalid('The staff member does not hold this role.');
        if (roleKey === 'SUPER_ADMIN') await this.assertNotLastSuperAdmin(tx, target);
        return;
      }
      default:
        throw invalid('Unsupported action.');
    }
  }

  // ── Execution ─────────────────────────────────────────────────────────────

  /** Runs the effects of an APPROVED request. Returns a non-secret execution summary. */
  async execute(tx: Tx, req: ApprovalRow, target: LockedStaff | null, actor: ExecutionActor, now: Date): Promise<Record<string, unknown>> {
    const payload = obj(req.payload);
    const action = req.action as ApprovalAction;
    switch (action) {
      case 'STAFF_INVITE':
        return this.invite(tx, req, payload, actor, now);
      case 'ROLE_DEFINITION_CHANGE':
        return this.changeRoleDefinition(tx, req, payload, actor, now);
      default:
        break;
    }
    if (!target) throw invalid('The staff member does not exist.');
    const staffId = target.id;
    switch (action) {
      case 'STAFF_INVITATION_REISSUE': {
        const revoked = await this.revokeInvitations(tx, staffId, now, 'REISSUED');
        const cancelled = await this.cancelTickets(tx, staffId, now, 'SUPERSEDED');
        const ticketId = await this.openTicket(tx, staffId, target.status === 'PENDING_MFA' ? 'MFA_RESET' : 'ONBOARDING', req.id, now);
        await this.bump(tx, staffId);
        await this.effect(tx, actor, 'STAFF_INVITATION_REISSUE_APPROVED', staffId, req.id, { ticketId, invitationsRevoked: revoked, ticketsCancelled: cancelled });
        return { ticketId, invitationsRevoked: revoked, credentialDelivery: 'OPERATOR_CLI' };
      }
      case 'STAFF_INVITATION_REVOKE': {
        const revoked = await this.revokeInvitations(tx, staffId, now, 'REVOKED_BY_APPROVAL');
        const cancelled = await this.cancelTickets(tx, staffId, now, 'REVOKED');
        await this.revokeChallenges(tx, staffId, now, 'INVITATION_REVOKED');
        await this.bump(tx, staffId);
        await this.effect(tx, actor, 'STAFF_INVITATION_REVOKED', staffId, req.id, { invitationsRevoked: revoked, ticketsCancelled: cancelled });
        return { invitationsRevoked: revoked, ticketsCancelled: cancelled };
      }
      case 'STAFF_SUSPEND': {
        await tx.staffAccount.update({
          where: { id: staffId },
          data: { status: 'SUSPENDED', suspendedAt: now, suspendReason: 'APPROVED_SUSPENSION', version: { increment: 1 } },
        });
        const sessions = await this.revokeSessions(tx, staffId, now, 'SUSPENDED');
        await this.revokeChallenges(tx, staffId, now, 'SUSPENDED');
        await this.revokeResets(tx, staffId, now);
        await this.effect(tx, actor, 'STAFF_SUSPENDED', staffId, req.id, { sessionsRevoked: sessions, previousStatus: target.status });
        return { status: 'SUSPENDED', sessionsRevoked: sessions };
      }
      case 'STAFF_REINSTATE': {
        // Credentials are unchanged by a suspension; the staff member signs in again with password + TOTP.
        await tx.staffAccount.update({
          where: { id: staffId },
          data: {
            status: 'ACTIVE',
            suspendedAt: null,
            suspendReason: null,
            version: { increment: 1 },
            authzEvidence: this.seal('staff_accounts', 'U', staffId, { status: 'ACTIVE' }, { approval: req.id }),
          },
        });
        await this.effect(tx, actor, 'STAFF_REINSTATED', staffId, req.id, { previousStatus: target.status });
        return { status: 'ACTIVE' };
      }
      case 'STAFF_OFFBOARD': {
        await tx.staffAccount.update({
          where: { id: staffId },
          data: { status: 'OFFBOARDED', offboardedAt: now, passwordHash: null, version: { increment: 1 } },
        });
        const sessions = await this.revokeSessions(tx, staffId, now, 'OFFBOARDED');
        await this.revokeChallenges(tx, staffId, now, 'OFFBOARDED');
        const factors = await this.revokeFactors(tx, staffId, now);
        const codes = await this.invalidateRecoveryCodes(tx, staffId, now);
        await this.revokeResets(tx, staffId, now);
        await this.revokeInvitations(tx, staffId, now, 'OFFBOARDED');
        await this.cancelTickets(tx, staffId, now, 'OFFBOARDED');
        const roles = await tx.staffRoleAssignment.updateMany({
          where: { staffAccountId: staffId, status: { not: 'REVOKED' } },
          data: { status: 'REVOKED', revokedAt: now, revokedApprovalId: req.id },
        });
        await this.effect(tx, actor, 'STAFF_OFFBOARDED', staffId, req.id, {
          sessionsRevoked: sessions,
          factorsRevoked: factors,
          backupCredentialsInvalidated: codes,
          rolesRevoked: roles.count,
          previousStatus: target.status,
        });
        return { status: 'OFFBOARDED', sessionsRevoked: sessions, rolesRevoked: roles.count };
      }
      case 'STAFF_SESSIONS_REVOKE': {
        const sessions = await this.revokeSessions(tx, staffId, now, 'ADMIN_REVOKED');
        await this.effect(tx, actor, 'STAFF_SESSIONS_REVOKED_BY_APPROVAL', staffId, req.id, { sessionsRevoked: sessions });
        return { sessionsRevoked: sessions };
      }
      case 'STAFF_MFA_RESET': {
        // The password is kept (knowledge factor); the authenticator and recovery codes are replaced.
        const sessions = await this.revokeSessions(tx, staffId, now, 'MFA_RESET');
        await this.revokeChallenges(tx, staffId, now, 'MFA_RESET');
        const factors = await this.revokeFactors(tx, staffId, now);
        const codes = await this.invalidateRecoveryCodes(tx, staffId, now);
        await this.revokeResets(tx, staffId, now);
        await this.revokeInvitations(tx, staffId, now, 'MFA_RESET');
        await this.cancelTickets(tx, staffId, now, 'SUPERSEDED');
        await tx.staffAccount.update({
          where: { id: staffId },
          data: {
            status: 'PENDING_MFA',
            version: { increment: 1 },
            authzEvidence: this.seal('staff_accounts', 'U', staffId, { status: 'PENDING_MFA' }, { approval: req.id }),
          },
        });
        await tx.staffRoleAssignment.updateMany({ where: { staffAccountId: staffId, status: 'ACTIVE' }, data: { status: 'PENDING_ACTIVATION', activatedAt: null } });
        const ticketId = await this.openTicket(tx, staffId, 'MFA_RESET', req.id, now);
        await this.effect(tx, actor, 'STAFF_MFA_RESET_APPROVED', staffId, req.id, {
          sessionsRevoked: sessions,
          factorsRevoked: factors,
          backupCredentialsInvalidated: codes,
          ticketId,
          identityMethod: obj(payload.identityVerification as Prisma.JsonValue).method ?? null,
        });
        return { status: 'PENDING_MFA', ticketId, credentialDelivery: 'OPERATOR_CLI', sessionsRevoked: sessions };
      }
      case 'STAFF_RECOVERY_COMPLETE':
        return this.approveRecovery(tx, req, target, payload, actor, now);
      case 'STAFF_ROLE_GRANT': {
        const roleKey = String(payload.roleKey);
        const active = target.status === 'ACTIVE';
        const assignmentId = randomUUID();
        const status = active ? 'ACTIVE' : 'PENDING_ACTIVATION';
        await tx.staffRoleAssignment.create({
          data: {
            id: assignmentId,
            staffAccountId: staffId,
            roleKey,
            status,
            grantedApprovalId: req.id,
            activatedAt: active ? now : null,
            createdAt: now,
            authzEvidence: this.seal('staff_role_assignments', 'I', assignmentId, { staffAccountId: staffId, roleKey, status, grantedApprovalId: req.id, bootstrap: false }),
          },
        });
        await this.bump(tx, staffId);
        await this.consumeStepUpGrants(tx, staffId, now);
        await this.effect(tx, actor, 'STAFF_ROLE_GRANTED', staffId, req.id, { role: roleKey, status: active ? 'ACTIVE' : 'PENDING_ACTIVATION' });
        return { role: roleKey, assignmentStatus: active ? 'ACTIVE' : 'PENDING_ACTIVATION' };
      }
      case 'STAFF_ROLE_REVOKE': {
        const roleKey = String(payload.roleKey);
        const r = await tx.staffRoleAssignment.updateMany({
          where: { staffAccountId: staffId, roleKey, status: { not: 'REVOKED' } },
          data: { status: 'REVOKED', revokedAt: now, revokedApprovalId: req.id },
        });
        if (r.count !== 1) throw invalid('The staff member does not hold this role.');
        await this.bump(tx, staffId);
        // Permissions are resolved per request (no cache), so the revocation is effective on the next request.
        // Outstanding step-up grants are consumed as well so no prepared privileged action survives the change.
        const grants = await this.consumeStepUpGrants(tx, staffId, now);
        await this.effect(tx, actor, 'STAFF_ROLE_REVOKED', staffId, req.id, { role: roleKey, stepUpGrantsConsumed: grants });
        return { role: roleKey, assignmentStatus: 'REVOKED' };
      }
      default:
        throw invalid('Unsupported action.');
    }
  }

  private async invite(tx: Tx, req: ApprovalRow, payload: Record<string, unknown>, actor: ExecutionActor, now: Date) {
    const staffId = req.targetId;
    const roleKeys = payload.roleKeys as string[];
    const email = String(payload.email);
    const normalizedEmail = String(payload.normalizedEmail);
    await tx.staffAccount.create({
      data: {
        id: staffId,
        email,
        normalizedEmail,
        displayName: String(payload.displayName),
        status: 'INVITED',
        createdAt: now,
        authzEvidence: this.seal(
          'staff_accounts',
          'I',
          staffId,
          { email, normalizedEmail, status: 'INVITED', passwordHash: null, isBootstrapIdentity: false },
          { approval: req.id },
        ),
      },
    });
    for (const roleKey of roleKeys) {
      const assignmentId = randomUUID();
      await tx.staffRoleAssignment.create({
        data: {
          id: assignmentId,
          staffAccountId: staffId,
          roleKey,
          status: 'PENDING_ACTIVATION',
          grantedApprovalId: req.id,
          createdAt: now,
          authzEvidence: this.seal('staff_role_assignments', 'I', assignmentId, {
            staffAccountId: staffId,
            roleKey,
            status: 'PENDING_ACTIVATION',
            grantedApprovalId: req.id,
            bootstrap: false,
          }),
        },
      });
    }
    const ticketId = await this.openTicket(tx, staffId, 'ONBOARDING', req.id, now);
    await this.effect(tx, actor, 'STAFF_INVITED', staffId, req.id, { roles: roleKeys, ticketId });
    return { staffId, roles: roleKeys, ticketId, credentialDelivery: 'OPERATOR_CLI' };
  }

  private async changeRoleDefinition(tx: Tx, req: ApprovalRow, payload: Record<string, unknown>, actor: ExecutionActor, now: Date) {
    if (actor.kind !== 'STAFF' || !req.makerStaffId) throw invalid('Role definitions change only through staff maker-checker.');
    const roleKey = String(payload.roleKey);
    const permissions = [...(payload.permissions as string[])].sort();
    const latest = await this.latestRoleVersion(tx, roleKey);
    const roleApprovalId = randomUUID();
    const approval = await tx.staffRoleApproval.create({
      data: {
        id: roleApprovalId,
        kind: 'A2_MAKER_CHECKER',
        roleKey,
        approvalReference: `approval:${req.id}`,
        makerStaffId: req.makerStaffId,
        checkerStaffId: actor.staffId,
        approvedAt: now,
        approvalRequestId: req.id,
        authzEvidence: this.seal('staff_role_approvals', 'I', roleApprovalId, {
          kind: 'A2_MAKER_CHECKER',
          roleKey,
          approvalRequestId: req.id,
          makerStaffId: req.makerStaffId,
          checkerStaffId: actor.staffId,
        }),
      },
    });
    const def = await tx.staffRoleDefinition.create({
      data: { roleKey, version: latest + 1, permissions, status: 'APPROVED', approvalId: approval.id, effectiveAt: now, createdAt: now },
    });
    // Holders of the role: consume their outstanding step-up grants (permissions re-resolve on the next request).
    const holders = await tx.staffRoleAssignment.findMany({ where: { roleKey, status: 'ACTIVE' }, select: { staffAccountId: true } });
    for (const h of holders) await this.consumeStepUpGrants(tx, h.staffAccountId, now);
    await this.effect(tx, actor, 'STAFF_ROLE_DEFINITION_APPROVED', null, req.id, {
      role: roleKey,
      roleVersion: def.version,
      permissionCount: permissions.length,
      added: payload.added ?? [],
      removed: payload.removed ?? [],
    }, 'staff_role', roleKey);
    return { role: roleKey, roleVersion: def.version, permissionCount: permissions.length, holdersAffected: holders.length };
  }

  /**
   * A2-05 approval half: every credential is invalidated, the account returns to INVITED (no password), and a
   * RECOVERY ticket lets the operator issue a fresh invitation link + PIN through separate channels. The restriction
   * stays in place until the person has set a NEW password and enrolled a NEW authenticator (see completeRecovery).
   */
  private async approveRecovery(tx: Tx, req: ApprovalRow, target: LockedStaff, payload: Record<string, unknown>, actor: ExecutionActor, now: Date) {
    const staffId = target.id;
    const authId = String(payload.recoveryAuthorizationId);
    const moved = await tx.staffRecoveryAuthorization.updateMany({
      where: { id: authId, staffAccountId: staffId, status: 'RESTRICTED_PENDING_SECURITY_REVIEW' },
      data: { status: 'RECOVERY_APPROVED_REENROLMENT_PENDING', approvalRequestId: req.id, approvedAt: now },
    });
    if (moved.count !== 1) throw invalid('The recovery record is not awaiting review.');
    await tx.staffAccount.update({ where: { id: staffId }, data: { status: 'INVITED', passwordHash: null, activatedAt: null, version: { increment: 1 } } });
    const sessions = await this.revokeSessions(tx, staffId, now, 'RECOVERY_APPROVED');
    await this.revokeChallenges(tx, staffId, now, 'RECOVERY_APPROVED');
    const factors = await this.revokeFactors(tx, staffId, now);
    const codes = await this.invalidateRecoveryCodes(tx, staffId, now);
    await this.revokeResets(tx, staffId, now);
    await this.revokeInvitations(tx, staffId, now, 'RECOVERY_APPROVED');
    await this.cancelTickets(tx, staffId, now, 'SUPERSEDED');
    await tx.staffRoleAssignment.updateMany({ where: { staffAccountId: staffId, status: 'ACTIVE' }, data: { status: 'PENDING_ACTIVATION', activatedAt: null } });
    const ticketId = await this.openTicket(tx, staffId, 'RECOVERY', req.id, now);
    await this.effect(tx, actor, 'STAFF_RECOVERY_APPROVED', staffId, req.id, {
      recoveryRecord: authId,
      emergency: req.emergency,
      decisionMode: req.checkerKind === 'SINGLE_AUTHORIZER' ? 'INDEPENDENT_AUTHORIZATION' : 'MAKER_CHECKER',
      sessionsRevoked: sessions,
      factorsRevoked: factors,
      backupCredentialsInvalidated: codes,
      ticketId,
      identityMethod: obj(payload.identityVerification as Prisma.JsonValue).method ?? null,
    });
    return {
      status: 'INVITED',
      recoveryStatus: 'RECOVERY_APPROVED_REENROLMENT_PENDING',
      ticketId,
      credentialDelivery: 'OPERATOR_CLI',
      decisionMode: req.checkerKind === 'SINGLE_AUTHORIZER' ? 'INDEPENDENT_AUTHORIZATION' : 'MAKER_CHECKER',
    };
  }

  // ── Building blocks ──────────────────────────────────────────────────────

  private async bump(tx: Tx, staffId: string) {
    await tx.staffAccount.update({ where: { id: staffId }, data: { version: { increment: 1 } } });
  }

  async revokeSessions(tx: Tx, staffId: string, now: Date, reason: string): Promise<number> {
    const r = await tx.staffSession.updateMany({ where: { staffAccountId: staffId, revokedAt: null }, data: { revokedAt: now, revokeReason: reason } });
    await this.consumeStepUpGrants(tx, staffId, now);
    return r.count;
  }

  private async consumeStepUpGrants(tx: Tx, staffId: string, now: Date): Promise<number> {
    const r = await tx.staffStepUpGrant.updateMany({ where: { staffAccountId: staffId, consumedAt: null }, data: { consumedAt: now } });
    return r.count;
  }

  private async revokeChallenges(tx: Tx, staffId: string, now: Date, reason: string) {
    await tx.staffAuthChallenge.updateMany({ where: { staffAccountId: staffId, consumedAt: null }, data: { consumedAt: now, consumedReason: reason.slice(0, 24) } });
  }

  private async revokeFactors(tx: Tx, staffId: string, now: Date): Promise<number> {
    const r = await tx.staffMfaFactor.updateMany({
      where: { staffAccountId: staffId, status: { in: ['ACTIVE', 'PENDING'] } },
      data: { status: 'REVOKED', revokedAt: now, version: { increment: 1 } },
    });
    return r.count;
  }

  private async invalidateRecoveryCodes(tx: Tx, staffId: string, now: Date): Promise<number> {
    const r = await tx.staffRecoveryCode.updateMany({ where: { staffAccountId: staffId, usedAt: null, invalidatedAt: null }, data: { invalidatedAt: now } });
    return r.count;
  }

  private async revokeResets(tx: Tx, staffId: string, now: Date) {
    await tx.staffPasswordReset.updateMany({ where: { staffAccountId: staffId, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
  }

  private async revokeInvitations(tx: Tx, staffId: string, now: Date, reason: string): Promise<number> {
    const r = await tx.staffInvitation.updateMany({
      where: { staffAccountId: staffId, revokedAt: null, pinConsumedAt: null },
      data: { revokedAt: now, revokeReason: reason.slice(0, 40) },
    });
    return r.count;
  }

  private async cancelTickets(tx: Tx, staffId: string, now: Date, reason: string): Promise<number> {
    const r = await tx.staffProvisioningTicket.updateMany({ where: { staffAccountId: staffId, status: 'OPEN' }, data: { status: 'CANCELLED', cancelledAt: now, cancelReason: reason } });
    return r.count;
  }

  private async openTicket(tx: Tx, staffId: string, purpose: 'ONBOARDING' | 'RECOVERY' | 'MFA_RESET', approvalRequestId: string, now: Date): Promise<string> {
    const id = randomUUID();
    await tx.staffProvisioningTicket.create({
      data: { id, staffAccountId: staffId, purpose, approvalRequestId, expiresAt: addSeconds(now, GOVERNANCE_POLICY.provisioningTicketTtlSeconds), createdAt: now },
    });
    return id;
  }

  private async effect(
    tx: Tx,
    actor: ExecutionActor,
    action: string,
    staffId: string | null,
    approvalRequestId: string,
    details: Record<string, unknown>,
    targetType = 'staff_account',
    targetId: string | null = staffId,
  ) {
    await this.audit.record(tx, {
      actorKind: actor.kind === 'STAFF' ? 'STAFF' : 'CLI',
      actorStaffId: actor.kind === 'STAFF' ? actor.staffId : null,
      sessionId: actor.kind === 'STAFF' ? actor.sessionId : null,
      action,
      targetType,
      targetId,
      outcome: 'SUCCESS',
      requestId: actor.requestId ?? null,
      details: {
        approvalRequestId,
        ...details,
        ...(actor.kind === 'CLI' ? { operator: actor.operator, approvalReference: actor.approvalReference } : {}),
      },
    });
  }
}
