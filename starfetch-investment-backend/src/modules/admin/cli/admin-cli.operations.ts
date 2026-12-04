import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuthzEvidenceSealer } from '../authz/authz-evidence';
import { ADMIN_POLICY } from '../admin.constants';
import { StaffAccountFlowsService, IssuedInvitation } from '../auth/services/staff-account-flows.service';
import { normalizeStaffEmail } from '../auth/services/staff-auth.service';
import { ADMIN_ADVISORY_LOCKS, advisoryXactLock, lockStaff, lockStaffSet } from '../core/staff-locks';
import { RecoveryCodeHasher } from '../crypto/recovery-code.hasher';
import { SUPER_ADMIN_FORBIDDEN_PERMISSIONS } from '../rbac/permission-catalogue';

/**
 * Operator CLI operations (A1 item 16). Pure functions over a PrismaClient so
 * they are exercised by real-PostgreSQL tests; src/admin-cli/main.ts is only
 * the argument parser. None of these is reachable over HTTP.
 */

type Db = PrismaClient | Prisma.TransactionClient;

/** Hardening H-04 — see core/staff-locks.ts. */
export const CLI_ADVISORY_LOCKS = ADMIN_ADVISORY_LOCKS;

export class AdminCliError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

export interface BootstrapIdentityInput {
  email: string;
  displayName: string;
}

export interface BootstrapInput {
  operatorLabel: string;
  approvalReference: string;
  identities: BootstrapIdentityInput[];
  now?: Date;
  /** A2-FAS: the operator CLI is a verifier for its own effects (bootstrap identities and their SUPER_ADMIN rows). */
  sealer: Pick<AuthzEvidenceSealer, 'seal'>;
}

export interface BootstrapResult {
  staff: Array<{ staffId: string; email: string; displayName: string; invitation: IssuedInvitation }>;
}

function auditCli(tx: Db, action: string, input: { targetType?: string; targetId?: string; reasonCode?: string; details?: Record<string, unknown> }) {
  return tx.adminAuditEvent.create({
    data: {
      actorKind: 'CLI',
      action,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      outcome: 'SUCCESS',
      reasonCode: input.reasonCode ?? null,
      details: (input.details ?? Prisma.JsonNull) as Prisma.InputJsonValue,
    },
  });
}

function validateLabel(name: string, value: string, min: number, max: number) {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max) {
    throw new AdminCliError('INVALID_ARGUMENT', `${name} must be ${min}-${max} characters.`);
  }
}

/**
 * Initial Super Admin bootstrap (D-17). Exactly two distinct identities.
 *
 * Concurrency and finality (hardening H-01/H-04): one READ COMMITTED
 * transaction takes the `starfetch.admin.bootstrap` advisory lock first, so a
 * concurrent run WAITS and then sees the committed staff rows; it refuses if
 * any staff account exists, creates the two identities and inserts the
 * singleton admin_bootstrap_state row (PK id = 1, the backstop: P2002 ⇒
 * BOOTSTRAP_CLOSED). The state row can never be deleted, truncated or moved
 * backwards (trigger), so bootstrap cannot be reopened.
 * On any failure nothing is created — no partial authority (real-PG test L-03).
 *
 * Authority is latent: both Super Admin assignments are PENDING_ACTIVATION and
 * become ACTIVE only when that person completes password + TOTP enrolment.
 * No password, session or MFA secret is ever created or transferred here.
 */
export async function bootstrapSuperAdmins(db: PrismaClient, hasher: RecoveryCodeHasher, input: BootstrapInput): Promise<BootstrapResult> {
  validateLabel('operator', input.operatorLabel, 2, 120);
  validateLabel('approval reference', input.approvalReference, 3, 120);
  if (!Array.isArray(input.identities) || input.identities.length !== 2) {
    throw new AdminCliError('INVALID_ARGUMENT', 'Exactly two identities are required.');
  }
  const identities = input.identities.map((i) => ({
    email: (i.email ?? '').trim(),
    normalized: normalizeStaffEmail(i.email ?? ''),
    displayName: (i.displayName ?? '').trim(),
  }));
  for (const i of identities) {
    if (!EMAIL_RE.test(i.email) || i.email.length > 254) throw new AdminCliError('INVALID_ARGUMENT', 'Each identity needs a valid email.');
    validateLabel('display name', i.displayName, 2, 120);
  }
  if (identities[0].normalized === identities[1].normalized) {
    throw new AdminCliError('INVALID_ARGUMENT', 'The two identities must have distinct emails.');
  }
  const now = input.now ?? new Date();

  try {
    return await db.$transaction(
      async (tx) => {
        await advisoryXactLock(tx, CLI_ADVISORY_LOCKS.bootstrap);
        const existingStaff = await tx.staffAccount.count();
        if (existingStaff > 0) throw new AdminCliError('BOOTSTRAP_CLOSED', 'Staff accounts already exist; bootstrap is closed.');

        const staffIds: string[] = [];
        const created: BootstrapResult['staff'] = [];
        for (const i of identities) {
          const id = randomUUID();
          const staff = await tx.staffAccount.create({
            data: {
              id,
              email: i.email,
              normalizedEmail: i.normalized,
              displayName: i.displayName,
              isBootstrapIdentity: true,
              authzEvidence: input.sealer.seal('staff_accounts', 'I', id, {
                email: i.email,
                normalizedEmail: i.normalized,
                status: 'INVITED',
                passwordHash: null,
                isBootstrapIdentity: true,
              }),
            },
          });
          staffIds.push(staff.id);
          created.push({ staffId: staff.id, email: i.email, displayName: i.displayName, invitation: undefined as unknown as IssuedInvitation });
        }
        // Claim the singleton first-and-only bootstrap. PK conflict ⇒ closed.
        await tx.adminBootstrapState.create({
          data: {
            id: 1,
            status: 'INVITATIONS_ISSUED',
            approvalReference: input.approvalReference.trim(),
            operatorLabel: input.operatorLabel.trim(),
            staffAccountIds: staffIds,
            issuedAt: now,
          },
        });
        for (const c of created) {
          const assignmentId = randomUUID();
          await tx.staffRoleAssignment.create({
            data: {
              id: assignmentId,
              staffAccountId: c.staffId,
              roleKey: 'SUPER_ADMIN',
              status: 'PENDING_ACTIVATION',
              bootstrap: true,
              authzEvidence: input.sealer.seal('staff_role_assignments', 'I', assignmentId, {
                staffAccountId: c.staffId,
                roleKey: 'SUPER_ADMIN',
                status: 'PENDING_ACTIVATION',
                grantedApprovalId: null,
                bootstrap: true,
              }),
            },
          });
          c.invitation = await StaffAccountFlowsService.createInvitation(tx, (id, pin) => hasher.hashEnrolmentPin(id, pin), {
            staffId: c.staffId,
            approvalReference: input.approvalReference.trim(),
            now,
          });
          await auditCli(tx, 'STAFF_BOOTSTRAP_INVITATION_ISSUED', {
            targetType: 'staff_account',
            targetId: c.staffId,
            reasonCode: 'D-17',
            details: { approvalReference: input.approvalReference.trim(), operator: input.operatorLabel.trim(), role: 'SUPER_ADMIN' },
          });
        }
        return { staff: created };
      },
      { maxWait: 5_000, timeout: 30_000 },
    );
  } catch (e) {
    if (e instanceof AdminCliError) throw e;
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw new AdminCliError('BOOTSTRAP_CLOSED', 'Bootstrap has already been performed (or is running concurrently).');
    }
    throw e;
  }
}

export interface ApproveDefinitionResult {
  approvalId: string;
  definitionId: string;
  version: number;
  baselineVersion: number;
  permissionCount: number;
}

/**
 * Hardening H-08 — the ONE-TIME approval of the reviewed Super Admin baseline.
 *
 * Effective permissions come only from an APPROVED, effective definition
 * linked to an insert-only staff_role_approvals row; the seeded baseline
 * confers nothing. This command copies the newest UNAPPROVED_BASELINE Super
 * Admin definition AS-IS (permissions are not an input) into a new APPROVED
 * version, linked to a BOOTSTRAP_SUPER_ADMIN_DEFINITION approval, effective
 * immediately. It refuses when any of the 27 forbidden keys is present (the
 * DB policy trigger refuses independently), and it can succeed exactly once:
 * the `starfetch.admin.role-definitions` advisory lock makes a concurrent run
 * wait and then see the committed approval (ALREADY_APPROVED); the partial
 * unique index is the backstop (P2002 ⇒ ALREADY_APPROVED). Every later change
 * is A2 maker-checker work.
 */
export async function approveSuperAdminDefinition(
  db: PrismaClient,
  input: { operatorLabel: string; approvalReference: string; now?: Date; sealer: Pick<AuthzEvidenceSealer, 'seal'> },
): Promise<ApproveDefinitionResult> {
  validateLabel('operator', input.operatorLabel, 2, 120);
  validateLabel('approval reference', input.approvalReference, 3, 120);
  const now = input.now ?? new Date();
  const forbidden = new Set<string>(SUPER_ADMIN_FORBIDDEN_PERMISSIONS);
  try {
    return await db.$transaction(
      async (tx) => {
        await advisoryXactLock(tx, CLI_ADVISORY_LOCKS.roleDefinitions);
        const prior = await tx.staffRoleApproval.count({ where: { kind: 'BOOTSTRAP_SUPER_ADMIN_DEFINITION' } });
        const approvedDefs = await tx.staffRoleDefinition.count({ where: { roleKey: 'SUPER_ADMIN', status: 'APPROVED' } });
        if (prior > 0 || approvedDefs > 0) {
          throw new AdminCliError('ALREADY_APPROVED', 'The Super Admin definition has already been approved; later changes are A2 maker-checker work.');
        }
        const baseline = await tx.staffRoleDefinition.findFirst({
          where: { roleKey: 'SUPER_ADMIN', status: 'UNAPPROVED_BASELINE' },
          orderBy: { version: 'desc' },
        });
        if (!baseline) throw new AdminCliError('NO_BASELINE', 'No Super Admin baseline definition exists.');
        const bad = baseline.permissions.filter((p) => forbidden.has(p)).sort();
        if (bad.length > 0) {
          throw new AdminCliError('FORBIDDEN_PERMISSION', `The Super Admin baseline contains forbidden permission(s): ${bad.join(', ')}.`);
        }
        const latest = await tx.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'SUPER_ADMIN' }, orderBy: { version: 'desc' }, select: { version: true } });
        const approvalId = randomUUID();
        const approval = await tx.staffRoleApproval.create({
          data: {
            id: approvalId,
            kind: 'BOOTSTRAP_SUPER_ADMIN_DEFINITION',
            roleKey: 'SUPER_ADMIN',
            approvalReference: input.approvalReference.trim(),
            operatorLabel: input.operatorLabel.trim(),
            approvedAt: now,
            authzEvidence: input.sealer.seal('staff_role_approvals', 'I', approvalId, {
              kind: 'BOOTSTRAP_SUPER_ADMIN_DEFINITION',
              roleKey: 'SUPER_ADMIN',
              approvalRequestId: null,
              makerStaffId: null,
              checkerStaffId: null,
            }),
          },
        });
        const definition = await tx.staffRoleDefinition.create({
          data: {
            roleKey: 'SUPER_ADMIN',
            version: latest.version + 1,
            permissions: [...baseline.permissions],
            status: 'APPROVED',
            approvalId: approval.id,
            effectiveAt: now,
          },
        });
        // Audit detail names avoid the redactor's sensitive-name pattern (e.g. "key").
        await auditCli(tx, 'STAFF_ROLE_DEFINITION_BOOTSTRAP_APPROVED', {
          targetType: 'staff_role_definition',
          targetId: definition.id,
          reasonCode: 'H-08',
          details: {
            approvalReference: input.approvalReference.trim(),
            operator: input.operatorLabel.trim(),
            role: 'SUPER_ADMIN',
            version: definition.version,
            baselineVersion: baseline.version,
            permissionCount: definition.permissions.length,
            approvalId: approval.id,
          },
        });
        return {
          approvalId: approval.id,
          definitionId: definition.id,
          version: definition.version,
          baselineVersion: baseline.version,
          permissionCount: definition.permissions.length,
        };
      },
      { maxWait: 5_000, timeout: 30_000 },
    );
  } catch (e) {
    if (e instanceof AdminCliError) throw e;
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      throw new AdminCliError('ALREADY_APPROVED', 'The Super Admin definition has already been approved (or is being approved concurrently).');
    }
    if (e instanceof Error && /forbidden permission/.test(e.message)) {
      throw new AdminCliError('FORBIDDEN_PERMISSION', 'The database refused the definition: it contains a forbidden permission.');
    }
    throw e;
  }
}

/**
 * Re-issues the invitation of ONE bootstrap identity while bootstrap is not
 * completed (e.g. the 72-hour invitation expired). Same identity, new token +
 * new PIN; the previous invitation is superseded. Never usable after
 * completion and never for a non-bootstrap identity.
 */
export async function reissueBootstrapInvitation(
  db: PrismaClient,
  hasher: RecoveryCodeHasher,
  input: { email: string; operatorLabel: string; approvalReference: string; now?: Date },
): Promise<{ staffId: string; invitation: IssuedInvitation }> {
  validateLabel('operator', input.operatorLabel, 2, 120);
  validateLabel('approval reference', input.approvalReference, 3, 120);
  const now = input.now ?? new Date();
  return db.$transaction(async (tx) => {
    await advisoryXactLock(tx, CLI_ADVISORY_LOCKS.bootstrap);
    const state = await tx.adminBootstrapState.findUnique({ where: { id: 1 } });
    if (!state || state.status !== 'INVITATIONS_ISSUED') throw new AdminCliError('BOOTSTRAP_CLOSED', 'No open bootstrap to re-issue.');
    const found = await tx.staffAccount.findUnique({ where: { normalizedEmail: normalizeStaffEmail(input.email) } });
    if (!found || !state.staffAccountIds.includes(found.id) || !found.isBootstrapIdentity) {
      throw new AdminCliError('NOT_A_BOOTSTRAP_IDENTITY', 'That email is not one of the two bootstrap identities.');
    }
    // H-02: lock the staff row and re-check its status under the lock.
    const staff = (await lockStaff(tx, found.id))!;
    if (staff.status !== 'INVITED' && staff.status !== 'PENDING_MFA') {
      throw new AdminCliError('INVALID_STATE', 'This identity has already completed enrolment.');
    }
    const invitation = await StaffAccountFlowsService.createInvitation(tx, (id, pin) => hasher.hashEnrolmentPin(id, pin), {
      staffId: staff.id,
      approvalReference: input.approvalReference.trim(),
      now,
      // A PENDING_MFA identity already chose its password; it only needs a new PIN.
      preAccepted: staff.status === 'PENDING_MFA',
    });
    await tx.adminBootstrapState.update({ where: { id: 1 }, data: { reissueCount: { increment: 1 } } });
    await auditCli(tx, 'STAFF_BOOTSTRAP_INVITATION_REISSUED', {
      targetType: 'staff_account',
      targetId: staff.id,
      details: { approvalReference: input.approvalReference.trim(), operator: input.operatorLabel.trim() },
    });
    return { staffId: staff.id, invitation };
  });
}

export interface SuspendResult {
  staffId: string;
  sessionsRevoked: number;
  wasLastActiveSuperAdmin: boolean;
}

/**
 * Emergency suspension. Revokes every session, open challenge, step-up grant,
 * password reset and open invitation in the same transaction as the status
 * change. When the target is the last ACTIVE Super Admin the operator must
 * acknowledge it explicitly; the CLI never creates, promotes or unlocks anyone
 * to compensate (no bypass).
 *
 * Concurrency (hardening H-01/H-03): READ COMMITTED. The target and EVERY
 * Super Admin holder are locked together in id order (`lockStaffSet`, the only
 * multi-row staff lock), and the last-Super-Admin check is computed from the
 * locked rows, so two concurrent suspensions of the last two Super Admins can
 * never both succeed without acknowledgement (test K-08) and cannot deadlock.
 */
export async function emergencySuspend(
  db: PrismaClient,
  input: { email: string; reason: string; operatorLabel: string; approvalReference: string; acknowledgeLastSuperAdmin: boolean; now?: Date },
): Promise<SuspendResult> {
  validateLabel('operator', input.operatorLabel, 2, 120);
  validateLabel('approval reference', input.approvalReference, 3, 120);
  validateLabel('reason', input.reason, 3, 200);
  const now = input.now ?? new Date();
  return db.$transaction(async (tx) => {
    const target = await tx.staffAccount.findUnique({ where: { normalizedEmail: normalizeStaffEmail(input.email) }, select: { id: true } });
    if (!target) throw new AdminCliError('NOT_FOUND', 'No staff account with that email.');
    const saHolders = await tx.staffRoleAssignment.findMany({ where: { roleKey: 'SUPER_ADMIN' }, select: { staffAccountId: true } });
    const locked = await lockStaffSet(tx, [target.id, ...saHolders.map((a) => a.staffAccountId)]);
    const staff = locked.find((r) => r.id === target.id)!;
    if (staff.status === 'SUSPENDED' || staff.status === 'OFFBOARDED') throw new AdminCliError('INVALID_STATE', `Account is already ${staff.status}.`);
    // Recomputed under the locks: ACTIVE assignment AND ACTIVE account.
    const activeAssignments = await tx.staffRoleAssignment.findMany({
      where: { roleKey: 'SUPER_ADMIN', status: 'ACTIVE', staffAccountId: { in: locked.map((r) => r.id) } },
      select: { staffAccountId: true },
    });
    const activeSa = new Set(activeAssignments.map((a) => a.staffAccountId).filter((id) => locked.find((r) => r.id === id)?.status === 'ACTIVE'));
    const last = activeSa.has(staff.id) && activeSa.size === 1;
    if (last && !input.acknowledgeLastSuperAdmin) {
      throw new AdminCliError(
        'LAST_SUPER_ADMIN',
        'This is the last active Super Admin. Re-run with --acknowledge-last-super-admin to proceed; no automatic replacement or bypass will be created.',
      );
    }
    await tx.staffAccount.update({
      where: { id: staff.id },
      data: { status: 'SUSPENDED', suspendedAt: now, suspendReason: input.reason.trim(), version: { increment: 1 } },
    });
    const revoked = await tx.staffSession.updateMany({
      where: { staffAccountId: staff.id, revokedAt: null },
      data: { revokedAt: now, revokeReason: 'SUSPENDED' },
    });
    await tx.staffAuthChallenge.updateMany({ where: { staffAccountId: staff.id, consumedAt: null }, data: { consumedAt: now, consumedReason: 'SUSPENDED' } });
    await tx.staffStepUpGrant.updateMany({ where: { staffAccountId: staff.id, consumedAt: null }, data: { consumedAt: now } });
    await tx.staffPasswordReset.updateMany({ where: { staffAccountId: staff.id, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
    await tx.staffInvitation.updateMany({
      where: { staffAccountId: staff.id, revokedAt: null, pinConsumedAt: null },
      data: { revokedAt: now, revokeReason: 'SUSPENDED' },
    });
    await auditCli(tx, 'STAFF_EMERGENCY_SUSPENDED', {
      targetType: 'staff_account',
      targetId: staff.id,
      reasonCode: last ? 'LAST_SUPER_ADMIN_ACKNOWLEDGED' : 'EMERGENCY',
      details: {
        reason: input.reason.trim(),
        approvalReference: input.approvalReference.trim(),
        operator: input.operatorLabel.trim(),
        sessionsRevoked: revoked.count,
        recoveryRestricted: staff.recoveryReviewRequiredAt !== null,
      },
    });
    return { staffId: staff.id, sessionsRevoked: revoked.count, wasLastActiveSuperAdmin: last };
  });
}

/** Deletes nonces whose retention (timestamp + 60 s + 300 s) has passed. */
export async function purgeExpiredNonces(db: Db, now: Date = new Date()): Promise<number> {
  const r = await db.adminServiceNonce.deleteMany({ where: { expiresAt: { lt: now } } });
  return r.count;
}

export async function verifyAuditChain(db: Db): Promise<bigint | null> {
  const rows = await db.$queryRaw<Array<{ broken: bigint | null }>>`SELECT admin_audit_chain_first_break() AS broken`;
  return rows[0]?.broken ?? null;
}

export const CLI_POLICY = { invitationTtlHours: ADMIN_POLICY.invitationTtlSeconds / 3600 };
