import { Prisma, PrismaClient } from '@prisma/client';
import { StaffAccountFlowsService, IssuedInvitation } from '../auth/services/staff-account-flows.service';
import { normalizeStaffEmail } from '../auth/services/staff-auth.service';
import { advisoryXactLock, isRecoveryRestricted, lockStaff, LockedStaff } from '../core/staff-locks';
import { RecoveryCodeHasher } from '../crypto/recovery-code.hasher';
import { GOVERNANCE_ADVISORY_LOCK } from '../governance/governance.constants';
import { AdminCliError } from './admin-cli.operations';

/**
 * Phase A2 operator CLI operations (A2-04, A2-14). Pure functions over a PrismaClient, like the A1 operations.
 *
 * `issueProvisionedCredentials` is the ONLY way an approved invitation / MFA reset / recovery becomes usable
 * credentials: the API stores an OPEN provisioning ticket and never returns a token or PIN.
 *
 * Atomic delivery (A2-14): the caller passes `deliver`, which writes and fsyncs BOTH credential files. It runs INSIDE
 * the transaction that creates the invitation and marks the ticket ISSUED. If either write fails (disk full, I/O
 * error, ACL failure, crash), the transaction rolls back: the ticket stays OPEN, no invitation exists, and a
 * STAFF_CREDENTIALS_ISSUE_FAILED audit event is recorded. A ticket is therefore never consumed without both files.
 *
 * `reissueProvisionedCredentials` covers loss AFTER a successful issue (a file deleted before delivery, one channel
 * failed, the 72-hour invitation expired unused): it supersedes the outstanding invitation and issues a new link +
 * PIN for the SAME approved ticket, within the ticket's 14-day window, at most 3 times, with a reason, audited.
 * It never applies once the person has completed enrolment.
 */
export interface IssuedCredentials {
  staffId: string;
  ticketId: string;
  purpose: string;
  invitation: IssuedInvitation;
}

export type Deliver = (c: IssuedCredentials) => void | Promise<void>;

export const CREDENTIAL_REISSUE_LIMIT = 3;
/** File I/O happens inside the transaction: allow more than Prisma's 5 s default, still bounded. */
const TX_OPTIONS = { timeout: 20_000, maxWait: 10_000 } as const;

function label(name: string, v: string, min: number, max: number): string {
  const t = (v ?? '').trim();
  const printable = [...t].every((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f);
  if (t.length < min || t.length > max || !printable) throw new AdminCliError('INVALID_ARGUMENT', `The ${name} must be ${min}–${max} printable characters.`);
  return t;
}

/** The ticket purpose must still match the account state (an approval could have been overtaken by another one). */
async function purposeState(tx: Prisma.TransactionClient, staff: LockedStaff, purpose: string): Promise<{ preAccepted: boolean }> {
  if (purpose === 'ONBOARDING') {
    if (staff.status !== 'INVITED' && staff.status !== 'PENDING_MFA') throw new AdminCliError('INVALID_STATE', 'The account is no longer awaiting onboarding.');
    return { preAccepted: staff.status === 'PENDING_MFA' };
  }
  if (purpose === 'MFA_RESET') {
    if (staff.status !== 'PENDING_MFA' || isRecoveryRestricted(staff)) throw new AdminCliError('INVALID_STATE', 'The account is no longer awaiting an MFA reset.');
    return { preAccepted: true }; // the person keeps their password; only a new authenticator is enrolled
  }
  const auth = staff.recoveryReviewAuthorizationId
    ? await tx.staffRecoveryAuthorization.findUnique({ where: { id: staff.recoveryReviewAuthorizationId }, select: { status: true } })
    : null;
  if ((staff.status !== 'INVITED' && staff.status !== 'PENDING_MFA') || auth?.status !== 'RECOVERY_APPROVED_REENROLMENT_PENDING') {
    throw new AdminCliError('INVALID_STATE', 'The account is no longer awaiting recovery re-enrolment.');
  }
  // Recovery: a NEW password and a NEW authenticator. PENDING_MFA here means the new password was already set
  // through the first link (reissue after the PIN was lost); it was set after the approval, so it is kept.
  return { preAccepted: staff.status === 'PENDING_MFA' };
}

async function failureAudit(db: PrismaClient, action: string, staffEmail: string, details: Record<string, unknown>, reasonCode: string): Promise<void> {
  try {
    const found = await db.staffAccount.findUnique({ where: { normalizedEmail: normalizeStaffEmail(staffEmail) }, select: { id: true } });
    await db.adminAuditEvent.create({
      data: { actorKind: 'CLI', action, targetType: 'staff_account', targetId: found?.id ?? null, outcome: 'FAILED', reasonCode, details: details as Prisma.InputJsonValue },
    });
  } catch {
    /* the failure is still reported to the operator */
  }
}

function failureCategory(e: unknown): string {
  if (e instanceof AdminCliError) return e.code;
  const code = (e as NodeJS.ErrnoException)?.code;
  return typeof code === 'string' && /^E[A-Z]+$/.test(code) ? `FS_${code}` : 'UNEXPECTED';
}

export async function issueProvisionedCredentials(
  db: PrismaClient,
  hasher: RecoveryCodeHasher,
  input: { email: string; operatorLabel: string; issueReference: string; now?: Date; deliveryMode?: 'LINK' | 'TOKEN' },
  deliver: Deliver = () => undefined,
): Promise<IssuedCredentials> {
  const operator = label('operator', input.operatorLabel, 2, 120);
  const reference = label('issue reference', input.issueReference, 3, 120);
  const now = input.now ?? new Date();
  let r: IssuedCredentials | { expired: true };
  try {
    r = await db.$transaction(async (tx) => {
      await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
      const found = await tx.staffAccount.findUnique({ where: { normalizedEmail: normalizeStaffEmail(input.email) }, select: { id: true } });
      if (!found) throw new AdminCliError('NO_OPEN_TICKET', 'There is no approved credential ticket for that staff member.');
      const staff = (await lockStaff(tx, found.id))!;
      const ticket = await tx.staffProvisioningTicket.findFirst({ where: { staffAccountId: staff.id, status: 'OPEN' } });
      if (!ticket) throw new AdminCliError('NO_OPEN_TICKET', 'There is no approved credential ticket for that staff member.');
      if (ticket.expiresAt <= now) {
        await tx.staffProvisioningTicket.update({ where: { id: ticket.id }, data: { status: 'CANCELLED', cancelledAt: now, cancelReason: 'EXPIRED' } });
        await audit(tx, 'STAFF_CREDENTIALS_TICKET_EXPIRED', staff.id, { ticketId: ticket.id, purpose: ticket.purpose, operator });
        return { expired: true as const };
      }
      const { preAccepted } = await purposeState(tx, staff, ticket.purpose);
      const invitation = await StaffAccountFlowsService.createInvitation(tx, (id, pin) => hasher.hashEnrolmentPin(id, pin), {
        staffId: staff.id,
        approvalReference: reference,
        now,
        preAccepted,
      });
      await tx.staffProvisioningTicket.update({
        where: { id: ticket.id },
        data: { status: 'ISSUED', invitationId: invitation.invitationId, issuedAt: now, issuedByOperator: operator, issueReference: reference },
      });
      await audit(tx, 'STAFF_CREDENTIALS_ISSUED', staff.id, {
        ticketId: ticket.id,
        purpose: ticket.purpose,
        approvalRequestId: ticket.approvalRequestId,
        invitationId: invitation.invitationId,
        operator,
        issueReference: reference,
        deliveryMode: input.deliveryMode ?? 'LINK',
        invitationExpiresAt: invitation.expiresAt.toISOString(),
      });
      const issued = { staffId: staff.id, ticketId: ticket.id, purpose: ticket.purpose, invitation };
      // Both files are written and flushed before COMMIT; a failure here rolls everything above back.
      await deliver(issued);
      return issued;
    }, TX_OPTIONS);
  } catch (e) {
    if (!(e instanceof AdminCliError && (e.code === 'NO_OPEN_TICKET' || e.code === 'INVALID_ARGUMENT'))) {
      await failureAudit(db, 'STAFF_CREDENTIALS_ISSUE_FAILED', input.email, { operator, issueReference: reference, ticketState: 'UNCHANGED_OPEN' }, failureCategory(e));
    }
    throw e;
  }
  if ('expired' in r) throw new AdminCliError('TICKET_EXPIRED', 'The credential ticket expired (recorded). A new approval is required.');
  return r;
}

export async function reissueProvisionedCredentials(
  db: PrismaClient,
  hasher: RecoveryCodeHasher,
  input: { email: string; operatorLabel: string; issueReference: string; reason: string; now?: Date; deliveryMode?: 'LINK' | 'TOKEN' },
  deliver: Deliver = () => undefined,
): Promise<IssuedCredentials & { reissueCount: number }> {
  const operator = label('operator', input.operatorLabel, 2, 120);
  const reference = label('issue reference', input.issueReference, 3, 120);
  const reason = label('reason', input.reason, 8, 500);
  const now = input.now ?? new Date();
  try {
    return await db.$transaction(async (tx) => {
      await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
      const found = await tx.staffAccount.findUnique({ where: { normalizedEmail: normalizeStaffEmail(input.email) }, select: { id: true } });
      if (!found) throw new AdminCliError('NO_ISSUED_TICKET', 'There is no issued credential ticket for that staff member.');
      const staff = (await lockStaff(tx, found.id))!;
      if (await tx.staffProvisioningTicket.findFirst({ where: { staffAccountId: staff.id, status: 'OPEN' }, select: { id: true } })) {
        throw new AdminCliError('TICKET_STILL_OPEN', 'The ticket has not been issued yet; use staff-credentials-issue.');
      }
      const ticket = await tx.staffProvisioningTicket.findFirst({ where: { staffAccountId: staff.id, status: 'ISSUED' }, orderBy: { issuedAt: 'desc' } });
      if (!ticket) throw new AdminCliError('NO_ISSUED_TICKET', 'There is no issued credential ticket for that staff member.');
      // The ticket must still be the CURRENT approval for this account (no later approval superseded it).
      const later = await tx.staffProvisioningTicket.findFirst({ where: { staffAccountId: staff.id, createdAt: { gt: ticket.createdAt } }, select: { id: true } });
      if (later) throw new AdminCliError('TICKET_SUPERSEDED', 'A later approval superseded this ticket.');
      if (ticket.expiresAt <= now) throw new AdminCliError('TICKET_EXPIRED', 'The 14-day window of this approval has ended; a new approval is required.');
      const { preAccepted } = await purposeState(tx, staff, ticket.purpose);
      // Never after enrolment completed: an unconsumed PIN must still be outstanding (or the invitation lapsed unused).
      const consumed = await tx.staffInvitation.findFirst({ where: { staffAccountId: staff.id, createdAt: { gte: ticket.issuedAt! }, pinConsumedAt: { not: null } }, select: { id: true } });
      if (consumed) throw new AdminCliError('INVALID_STATE', 'Enrolment with these credentials is already complete.');
      // Counted per ticket (the audit row names it), never by timestamp: audit rows carry the database clock.
      const previous = await tx.adminAuditEvent.count({ where: { action: 'STAFF_CREDENTIALS_REISSUED', targetId: staff.id, details: { path: ['ticketId'], equals: ticket.id } } });
      if (previous >= CREDENTIAL_REISSUE_LIMIT) throw new AdminCliError('REISSUE_LIMIT_REACHED', `Credentials were already re-issued ${CREDENTIAL_REISSUE_LIMIT} times for this approval; a new approval is required.`);
      const outstanding = await tx.staffInvitation.findFirst({ where: { staffAccountId: staff.id, revokedAt: null, pinConsumedAt: null }, select: { id: true } });
      const invitation = await StaffAccountFlowsService.createInvitation(tx, (id, pin) => hasher.hashEnrolmentPin(id, pin), {
        staffId: staff.id,
        approvalReference: reference,
        now,
        preAccepted,
      });
      // Every earlier credential for this account stops working in this same transaction.
      await tx.staffSession.updateMany({ where: { staffAccountId: staff.id, revokedAt: null }, data: { revokedAt: now, revokeReason: 'CREDENTIALS_REISSUED' } });
      await audit(tx, 'STAFF_CREDENTIALS_REISSUED', staff.id, {
        ticketId: ticket.id,
        purpose: ticket.purpose,
        approvalRequestId: ticket.approvalRequestId,
        previousInvitationId: outstanding?.id ?? null,
        invitationId: invitation.invitationId,
        reissueCount: previous + 1,
        operator,
        issueReference: reference,
        reissueReason: reason,
        deliveryMode: input.deliveryMode ?? 'LINK',
        invitationExpiresAt: invitation.expiresAt.toISOString(),
      });
      const issued = { staffId: staff.id, ticketId: ticket.id, purpose: ticket.purpose, invitation, reissueCount: previous + 1 };
      await deliver(issued);
      return issued;
    }, TX_OPTIONS);
  } catch (e) {
    if (!(e instanceof AdminCliError && e.code === 'INVALID_ARGUMENT')) {
      await failureAudit(db, 'STAFF_CREDENTIALS_ISSUE_FAILED', input.email, { operator, issueReference: reference, mode: 'REISSUE' }, failureCategory(e));
    }
    throw e;
  }
}

function audit(tx: Prisma.TransactionClient, action: string, staffId: string, details: Record<string, unknown>) {
  return tx.adminAuditEvent.create({
    data: { actorKind: 'CLI', action, targetType: 'staff_account', targetId: staffId, outcome: 'SUCCESS', details: details as Prisma.InputJsonValue },
  });
}
