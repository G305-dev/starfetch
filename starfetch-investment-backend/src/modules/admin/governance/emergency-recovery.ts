/**
 * A2-06 — emergency recovery through independent, offline recovery authorities (operator CLI side).
 *
 * Two scenarios (both DISABLED unless ADMIN_EMERGENCY_RECOVERY_ENABLED=approved-v1 and valid public keys are set):
 *
 *  E1  Last accessible Super Admin. The remaining unrestricted Super Admin creates the emergency recovery request
 *      through the API (step-up, Idempotency-Key, If-Match; `emergency: true`). After the mandatory cool-off ONE
 *      recovery authority signs the APPROVE statement offline; the operator only transports the signature.
 *  E2  Total Super Admin lockout (no staff member can make or check the request). Authority A signs a REQUEST
 *      statement; after the cool-off a DIFFERENT authority B signs the APPROVE statement.
 *
 * Every statement binds the exact request id and version, action, target staff id and version, recovery record,
 * payload digest, maker, validity window and key id. The database independently enforces: one decision per request,
 * forward-only status, maker key ≠ checker key, a unique signature digest (no replay), and the cool-off against the
 * DATABASE clock (`admin_approval_requests_guard`). Approval runs the same GovernanceExecutor as the API: every
 * session, challenge, authenticator, recovery code, reset and invitation is revoked, the account returns to INVITED
 * without a password, and a RECOVERY credential ticket is opened; the restriction clears only after a NEW password
 * and a NEW authenticator are enrolled (A2-05). There is no SQL unlock and no single-person path.
 */
import { Prisma, PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AdminAuditInput } from '../audit/admin-audit.service';
import { normalizeStaffEmail } from '../auth/services/staff-auth.service';
import { addSeconds, utc } from '../core/admin-clock';
import { advisoryXactLock, lockStaff, lockStaffSet } from '../core/staff-locks';
import { PermissionResolver } from '../rbac/permission.resolver';
import { GovernanceExecutor, PreconditionFailed } from './governance-executor';
import { countIndependentRecoveryAuthorizers } from './independent-recovery';
import { SUPER_ADMIN_AUTHORIZATION_MODE } from './super-admin-authority';
import { AuthzEvidenceSealer, ts } from '../authz/authz-evidence';
import { APPROVAL_ACTIONS, GOVERNANCE_ADVISORY_LOCK, GOVERNANCE_POLICY, IDENTITY_VERIFICATION_METHODS } from './governance.constants';
import {
  AUTHORITY_STATEMENT_MAX_VALIDITY_SECONDS,
  AuthorityStatementFields,
  canonicalAuthorityStatement,
  decodeSignature,
  parseAuthorityStatement,
  RecoveryAuthorityConfig,
  RecoveryAuthorityKey,
  recoveryPayloadDigest,
  signatureDigest,
  statementDigest,
  verifyAuthoritySignature,
} from './recovery-authority';

type Tx = Prisma.TransactionClient;

export class EmergencyRecoveryError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly context?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface EmergencyDeps {
  db: PrismaClient;
  authority: RecoveryAuthorityConfig;
  audit: { record(tx: Tx | PrismaClient, input: AdminAuditInput): Promise<void> };
  resolver: Pick<PermissionResolver, 'resolve'>;
  now: () => Date;
  /** A2-FAS: the CLI verifies the authority signature, then seals the request / decision and the executor's effects. */
  sealer: Pick<AuthzEvidenceSealer, 'seal'>;
}

export interface OperatorContext {
  operator: string;
  approvalReference: string;
}

const RECOVERY_SPEC = APPROVAL_ACTIONS.STAFF_RECOVERY_COMPLETE;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const err = (code: string, message: string, context?: Record<string, unknown>) => new EmergencyRecoveryError(code, message, context);

function label(name: string, v: string | undefined, min: number, max: number): string {
  const t = (v ?? '').trim();
  const printable = [...t].every((ch) => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7f);
  if (t.length < min || t.length > max || !printable) throw err('INVALID_ARGUMENT', `The ${name} must be ${min}–${max} printable characters.`);
  return t;
}

function enabledKeys(deps: EmergencyDeps): { keys: ReadonlyMap<string, RecoveryAuthorityKey>; coolOffSeconds: number } {
  if (deps.authority.state !== 'enabled') {
    throw err('EMERGENCY_RECOVERY_DISABLED', 'Emergency recovery is disabled (ADMIN_EMERGENCY_RECOVERY_ENABLED / ADMIN_RECOVERY_AUTHORITY_KEYS_JSON).', {
      problems: deps.authority.problems,
    });
  }
  return { keys: deps.authority.keys, coolOffSeconds: deps.authority.coolOffSeconds };
}

function requireKey(deps: EmergencyDeps, keyId: string): RecoveryAuthorityKey {
  const key = enabledKeys(deps).keys.get(keyId);
  if (!key) throw err('UNKNOWN_AUTHORITY', 'No configured recovery authority has that key id.');
  return key;
}

function validityHours(v: number | undefined): number {
  const h = v ?? 24;
  if (!Number.isInteger(h) || h < 1 || h * 3600 > AUTHORITY_STATEMENT_MAX_VALIDITY_SECONDS) throw err('INVALID_ARGUMENT', 'The statement validity must be 1–72 hours.');
  return h;
}

function identity(method: string | undefined, reference: string | undefined) {
  if (!method || !(IDENTITY_VERIFICATION_METHODS as readonly string[]).includes(method)) {
    throw err('INVALID_ARGUMENT', `The identity verification method must be one of ${IDENTITY_VERIFICATION_METHODS.join(', ')}.`);
  }
  return { method, reference: label('identity verification reference', reference, 3, 120) };
}

/** Staff who could act in a role on this request: ACTIVE, unrestricted, with an active factor and the permission. */
async function eligibleStaff(deps: EmergencyDeps, tx: Tx, permission: string, exclude: string[]): Promise<number> {
  const candidates = await tx.staffAccount.findMany({
    where: { id: { notIn: exclude }, status: 'ACTIVE', recoveryReviewRequiredAt: null, mfaFactors: { some: { status: 'ACTIVE' } } },
    select: { id: true },
  });
  let n = 0;
  for (const c of candidates) if ((await deps.resolver.resolve(c.id, tx as never)).permissions.includes(permission)) n += 1;
  return n;
}

async function lockRequest(tx: Tx, id: string) {
  if (!UUID_RE.test(id)) return null;
  await tx.$queryRaw`SELECT 1 FROM "admin_approval_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
  return tx.adminApprovalRequest.findUnique({ where: { id } });
}

type RequestRow = NonNullable<Awaited<ReturnType<typeof lockRequest>>>;

function makerLabel(r: { makerKind: string; makerStaffId: string | null; makerAuthorityKeyId: string | null }): string {
  return r.makerKind === 'STAFF' ? `staff:${r.makerStaffId}` : `authority:${r.makerAuthorityKeyId}`;
}

function approvalFields(req: RequestRow, keyId: string, statementExpiresAt: string): AuthorityStatementFields {
  return {
    purpose: 'APPROVE',
    requestId: req.id,
    requestVersion: req.version,
    action: 'STAFF_RECOVERY_COMPLETE',
    targetStaffId: req.targetStaffId ?? '',
    targetVersion: req.targetVersion,
    recoveryRecordId: String((req.payload as Record<string, unknown>).recoveryAuthorizationId ?? ''),
    payloadDigest: req.payloadHash,
    maker: makerLabel(req),
    notBefore: utc(req.authorityNotBefore!),
    statementExpiresAt,
    keyId,
  };
}

function assertEmergencyPending(req: RequestRow | null): asserts req is RequestRow {
  if (!req || req.action !== 'STAFF_RECOVERY_COMPLETE' || !req.emergency) throw err('NOT_FOUND', 'No emergency recovery request has that id.');
  if (req.status !== 'PENDING') throw err('APPROVAL_NOT_PENDING', 'This request has already been closed.', { status: req.status });
}

// ── Read-only description (what the authority reviews before signing) ───────

export async function describeEmergencyRequest(deps: EmergencyDeps, requestId: string): Promise<Record<string, unknown>> {
  enabledKeys(deps); // fail closed: while disabled no authority command runs, read-only ones included
  const req = UUID_RE.test(requestId) ? await deps.db.adminApprovalRequest.findUnique({ where: { id: requestId } }) : null;
  if (!req || req.action !== 'STAFF_RECOVERY_COMPLETE' || !req.emergency) throw err('NOT_FOUND', 'No emergency recovery request has that id.');
  const target = await deps.db.staffAccount.findUnique({ where: { id: req.targetStaffId! }, select: { id: true, email: true, displayName: true, status: true, version: true } });
  const now = deps.now();
  const payload = req.payload as { recoveryAuthorizationId?: string; identityVerification?: { method?: string; reference?: string } };
  return {
    requestId: req.id,
    status: req.status,
    requestVersion: req.version,
    action: req.action,
    target: target ? { staffId: target.id, email: target.email, displayName: target.displayName, status: target.status, currentVersion: target.version } : null,
    targetVersionAtRequest: req.targetVersion,
    recoveryRecord: payload.recoveryAuthorizationId ?? null,
    identityVerification: payload.identityVerification ?? null,
    reason: req.reason,
    maker: makerLabel(req),
    createdAt: utc(req.createdAt),
    coolOffEndsAt: req.authorityNotBefore ? utc(req.authorityNotBefore) : null,
    coolOffRemainingSeconds: req.authorityNotBefore ? Math.max(0, Math.ceil((req.authorityNotBefore.getTime() - now.getTime()) / 1000)) : null,
    expiresAt: utc(req.expiresAt),
  };
}

// ── APPROVE (E1 and E2) ──────────────────────────────────────────────────────

/** Builds the exact APPROVE statement an authority signs. Refused during the cool-off. */
export async function prepareApprovalStatement(deps: EmergencyDeps, input: { requestId: string; keyId: string; validHours?: number }): Promise<{ statement: string; fields: AuthorityStatementFields }> {
  const key = requireKey(deps, input.keyId);
  const hours = validityHours(input.validHours);
  const now = deps.now();
  const req = UUID_RE.test(input.requestId) ? await deps.db.adminApprovalRequest.findUnique({ where: { id: input.requestId } }) : null;
  assertEmergencyPending(req);
  if (req.expiresAt <= now) throw err('APPROVAL_EXPIRED', 'This request has expired.');
  if (now < req.authorityNotBefore!) {
    throw err('COOLOFF_ACTIVE', 'The mandatory cool-off has not ended; the authority statement cannot be prepared yet.', { coolOffEndsAt: utc(req.authorityNotBefore!) });
  }
  if (req.makerAuthorityKeyId === key.keyId) throw err('SAME_AUTHORITY', 'The authority that requested this recovery cannot approve it; a different authority must sign.');
  const expires = new Date(Math.min(addSeconds(now, hours * 3600).getTime(), req.expiresAt.getTime()));
  const fields = approvalFields(req, key.keyId, utc(expires));
  return { statement: canonicalAuthorityStatement(fields), fields };
}

/**
 * Verifies the authority's signature over the exact statement and, in ONE transaction, approves the request and runs
 * the recovery effects. Every refusal is audited (STAFF_RECOVERY_AUTHORITY_DENIED) without the signature itself.
 */
export async function approveWithAuthority(
  deps: EmergencyDeps,
  input: OperatorContext & { statement: string; signature: string; reason: string; identityVerifiedByAuthority: boolean },
): Promise<Record<string, unknown>> {
  const ctx = { operator: label('operator', input.operator, 2, 120), approvalReference: label('approval reference', input.approvalReference, 3, 120) };
  const reason = label('decision reason', input.reason, GOVERNANCE_POLICY.reasonMin, GOVERNANCE_POLICY.reasonMax);
  enabledKeys(deps);
  const fields = parseAuthorityStatement(input.statement);
  const deny = async (code: string, message: string, extra?: Record<string, unknown>): Promise<never> => {
    await deps.audit
      .record(deps.db, {
        actorKind: 'CLI',
        action: 'STAFF_RECOVERY_AUTHORITY_DENIED',
        targetType: 'admin_approval_request',
        targetId: fields?.requestId && UUID_RE.test(fields.requestId) ? fields.requestId : null,
        outcome: 'DENIED',
        reasonCode: code,
        details: { authorityId: fields?.keyId ?? null, ...ctx },
      })
      .catch(() => undefined);
    throw err(code, message, extra);
  };
  if (!fields || fields.purpose !== 'APPROVE') return deny('STATEMENT_INVALID', 'The statement is not a valid APPROVE statement.');
  if (!input.identityVerifiedByAuthority) {
    return deny('IDENTITY_NOT_CONFIRMED', 'The authority must confirm the independent identity verification (--identity-verified-by-authority).');
  }
  const key = enabledKeys(deps).keys.get(fields.keyId);
  if (!key) return deny('UNKNOWN_AUTHORITY', 'No configured recovery authority has that key id.');
  const sig = decodeSignature(input.signature);
  if (!sig || !verifyAuthoritySignature(key, input.statement, sig)) return deny('SIGNATURE_INVALID', 'The signature does not verify against the statement and the configured public key.');
  const sealDigest = signatureDigest(sig);
  const now = deps.now();
  if (!ISO_RE.test(fields.statementExpiresAt) || new Date(fields.statementExpiresAt) <= now) return deny('STATEMENT_EXPIRED', 'The signed statement has expired; prepare and sign a new one.');
  if (new Date(fields.statementExpiresAt).getTime() > now.getTime() + AUTHORITY_STATEMENT_MAX_VALIDITY_SECONDS * 1000) {
    return deny('STATEMENT_INVALID', 'The statement validity exceeds 72 hours.');
  }

  type Outcome = { ok: Record<string, unknown> } | { fail: EmergencyRecoveryError; commit: boolean };
  let outcome: Outcome;
  try {
    outcome = await deps.db.$transaction(async (tx): Promise<Outcome> => {
      await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
      const req = await lockRequest(tx, fields.requestId);
      try {
        assertEmergencyPending(req);
      } catch (e) {
        return { fail: e as EmergencyRecoveryError, commit: false };
      }
      // Exact bytes: the statement must be the canonical statement for THIS request as it stands now.
      if (input.statement !== canonicalAuthorityStatement(approvalFields(req, key.keyId, fields.statementExpiresAt))) {
        return { fail: err('STATEMENT_MISMATCH', 'The signed statement does not match this request, its version, target or payload.'), commit: false };
      }
      if (req.expiresAt <= now) {
        await close(deps, tx, req, 'EXPIRED', now, ctx, 'EXPIRED');
        return { fail: err('APPROVAL_EXPIRED', 'This request expired before the authority decision (recorded).'), commit: true };
      }
      if (now < req.authorityNotBefore!) {
        return { fail: err('COOLOFF_ACTIVE', 'The mandatory cool-off has not ended.', { coolOffEndsAt: utc(req.authorityNotBefore!) }), commit: false };
      }
      if (req.makerAuthorityKeyId === key.keyId) return { fail: err('SAME_AUTHORITY', 'The requesting authority cannot approve its own request.'), commit: false };
      const used = await tx.adminApprovalRequest.findFirst({ where: { OR: [{ authoritySignatureHash: sealDigest }, { makerSignatureHash: sealDigest }] }, select: { id: true } });
      if (used) return { fail: err('SIGNATURE_REPLAYED', 'This signature has already been used.'), commit: false };

      const ids = [req.targetStaffId!, ...(req.makerStaffId ? [req.makerStaffId] : [])];
      const locked = await lockStaffSet(tx, ids);
      const target = locked.find((s) => s.id === req.targetStaffId) ?? null;
      if (req.makerKind === 'STAFF') {
        const maker = locked.find((s) => s.id === req.makerStaffId);
        const perms = maker ? await deps.resolver.resolve(maker.id, tx as never) : null;
        if (!maker || maker.status !== 'ACTIVE' || maker.recoveryReviewRequiredAt !== null || !perms!.permissions.includes(req.makerPermission)) {
          await close(deps, tx, req, 'STALE', now, ctx, 'MAKER_NO_LONGER_AUTHORISED');
          return { fail: err('APPROVAL_STALE', 'The requester is no longer authorised; the request was closed as STALE.'), commit: true };
        }
      }
      if (!target || target.version !== req.targetVersion) {
        await close(deps, tx, req, 'STALE', now, ctx, 'TARGET_VERSION_CHANGED');
        return { fail: err('APPROVAL_STALE', 'The account changed after the request; it was closed as STALE.'), commit: true };
      }
      const executor = new GovernanceExecutor(deps.audit as never, deps.sealer);
      try {
        await executor.precheck(tx, 'STAFF_RECOVERY_COMPLETE', target, req.payload as Record<string, unknown>, now);
      } catch (e) {
        if (!(e instanceof PreconditionFailed)) throw e;
        await close(deps, tx, req, 'STALE', now, ctx, e.code);
        return { fail: err('APPROVAL_STALE', `The recovery preconditions no longer hold (${e.message}); the request was closed as STALE.`), commit: true };
      }
      // The emergency path exists only while no independent staff checker exists.
      const checkers = await eligibleStaff(deps, tx, RECOVERY_SPEC.checker, ids);
      if (checkers > 0) {
        return { fail: err('INDEPENDENT_CHECKER_AVAILABLE', 'An independent staff checker is now available; cancel this request and use the standard recovery approval.', { eligibleCheckers: checkers }), commit: false };
      }
      // A2-IR: nor while any Super Admin (the staff maker included) can authorize the recovery independently.
      const authorizers = await countIndependentRecoveryAuthorizers(tx, deps.resolver, [target.id]);
      if (authorizers > 0) {
        return {
          fail: err('INDEPENDENT_AUTHORIZATION_AVAILABLE', 'A Super Admin can now authorize this recovery independently; cancel this request and use the independent recovery authorization.', { independentAuthorizers: authorizers }),
          commit: false,
        };
      }

      const approvedAt = now;
      await tx.adminApprovalRequest.update({
        where: { id: req.id },
        data: {
          status: 'APPROVED',
          version: { increment: 1 },
          checkerKind: 'RECOVERY_AUTHORITY',
          authorityKeyId: key.keyId,
          authoritySignatureHash: sealDigest,
          decisionReason: reason,
          decisionDetails: {
            statementDigest: statementDigest(input.statement),
            authorityFingerprint: key.fingerprint,
            authorityHolder: key.holder,
            identityVerified: true,
            operator: ctx.operator,
            approvalReference: ctx.approvalReference,
          },
          decidedAt: approvedAt,
          executedAt: approvedAt,
          // A2-FAS: the authority's Ed25519 signature over the statement was verified above (requireKey + verify).
          authzEvidence: deps.sealer.seal('admin_approval_requests', 'U', req.id, {
            status: 'APPROVED',
            checkerKind: 'RECOVERY_AUTHORITY',
            checkerStaffId: null,
            checkerSessionId: null,
            // M32 binds the immutable authorization mode in every approval decision seal.
            // Emergency authority approvals always retain the separate, standard mode.
            authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
            authorityKeyId: key.keyId,
            authoritySignatureHash: sealDigest,
            decidedAt: ts(approvedAt),
          }),
        },
      });
      await deps.audit.record(tx, {
        actorKind: 'CLI',
        action: 'STAFF_RECOVERY_AUTHORITY_APPROVED',
        targetType: 'staff_account',
        targetId: req.targetStaffId,
        outcome: 'SUCCESS',
        details: {
          approvalRequestId: req.id,
          checkerKind: 'RECOVERY_AUTHORITY',
          makerKind: req.makerKind,
          authorityId: key.keyId,
          authorityFingerprint: key.fingerprint,
          statementDigest: statementDigest(input.statement),
          sealDigest,
          ...ctx,
        },
      });
      const result = await executor.execute(tx, req, target, { kind: 'CLI', ...ctx }, approvedAt);
      await tx.adminApprovalRequest.update({ where: { id: req.id }, data: { executionResult: result as Prisma.InputJsonValue } });
      return { ok: { approvalRequestId: req.id, targetStaffId: req.targetStaffId, authorityId: key.keyId, ...result } };
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return deny('SIGNATURE_REPLAYED', 'This signature has already been used.');
    throw e;
  }
  if ('fail' in outcome) return deny(outcome.fail.code, outcome.fail.message, outcome.fail.context);
  return outcome.ok;
}

async function close(deps: EmergencyDeps, tx: Tx, req: RequestRow, status: 'EXPIRED' | 'STALE', now: Date, ctx: OperatorContext, staleReason: string) {
  await tx.adminApprovalRequest.update({
    where: { id: req.id },
    data: {
      status,
      version: { increment: 1 },
      decidedAt: now,
      decisionReason: status === 'EXPIRED' ? 'Expired before an authority decision.' : `Closed as stale before execution: ${staleReason}.`,
      decisionDetails: { staleReason, ...ctx },
    },
  });
  await deps.audit.record(tx, {
    actorKind: 'CLI',
    action: status === 'EXPIRED' ? 'STAFF_APPROVAL_EXPIRED' : 'STAFF_APPROVAL_STALE',
    targetType: req.targetType,
    targetId: req.targetId,
    outcome: 'SUCCESS',
    reasonCode: staleReason,
    details: { approvalRequestId: req.id, action: req.action, staleReason, ...ctx },
  });
}

// ── REQUEST by an authority (E2: total Super Admin lockout) ──────────────────

interface RequestInput {
  email: string;
  recoveryRecordId: string;
  identityMethod: string;
  identityReference: string;
  reason: string;
}

async function lockoutTarget(deps: EmergencyDeps, tx: Tx, input: RequestInput) {
  const found = await tx.staffAccount.findUnique({ where: { normalizedEmail: normalizeStaffEmail(input.email) }, select: { id: true } });
  if (!found) throw err('NOT_FOUND', 'No staff member has that email.');
  const target = (await lockStaff(tx, found.id))!;
  if (target.recoveryReviewRequiredAt === null || target.recoveryReviewAuthorizationId !== input.recoveryRecordId) {
    throw err('INVALID_STATE', 'That account has no pending recovery review for that record.');
  }
  const auth = await tx.staffRecoveryAuthorization.findUnique({ where: { id: input.recoveryRecordId } });
  if (!auth || auth.staffAccountId !== target.id || auth.status !== 'RESTRICTED_PENDING_SECURITY_REVIEW') throw err('INVALID_STATE', 'The recovery record is not awaiting review.');
  // A2-IR: every eligible independent authorizer (countIndependentRecoveryAuthorizers) is also an eligible staff maker
  // (same ACTIVE / unrestricted / active-factor filter, and staff.mfa.reset.request is required), so this refusal also
  // covers "a Super Admin can authorize this recovery independently"; the approval step re-checks it explicitly.
  const makers = await eligibleStaff(deps, tx, RECOVERY_SPEC.maker, [target.id]);
  if (makers > 0) {
    throw err('STAFF_MAKER_AVAILABLE', 'A staff member can still request this recovery through the Approval Center; authority-made requests are only for a total lockout.', { eligibleMakers: makers });
  }
  const pending = await tx.adminApprovalRequest.findFirst({ where: { status: 'PENDING', action: 'STAFF_RECOVERY_COMPLETE', targetId: target.id }, select: { id: true } });
  if (pending) throw err('APPROVAL_ALREADY_PENDING', 'A recovery request for this account is already pending.', { approvalRequestId: pending.id });
  return target;
}

function requestPayload(input: RequestInput) {
  const identityVerification = identity(input.identityMethod, input.identityReference);
  const reason = label('reason', input.reason, GOVERNANCE_POLICY.reasonMin, GOVERNANCE_POLICY.reasonMax);
  if (!UUID_RE.test(input.recoveryRecordId)) throw err('INVALID_ARGUMENT', 'The recovery record id must be a UUID.');
  return { payload: { recoveryAuthorizationId: input.recoveryRecordId, identityVerification }, reason };
}

export async function prepareRequestStatement(deps: EmergencyDeps, input: RequestInput & { keyId: string; validHours?: number }): Promise<{ statement: string; fields: AuthorityStatementFields }> {
  const { keys } = enabledKeys(deps);
  if (keys.size < 2) throw err('SECOND_AUTHORITY_REQUIRED', 'A total-lockout recovery needs two configured, independent recovery authorities.');
  const key = requireKey(deps, input.keyId);
  const hours = validityHours(input.validHours);
  const { payload, reason } = requestPayload(input);
  const now = deps.now();
  const target = await deps.db.$transaction((tx) => lockoutTarget(deps, tx, input));
  const fields: AuthorityStatementFields = {
    purpose: 'REQUEST',
    requestId: randomUUID(),
    requestVersion: 0,
    action: 'STAFF_RECOVERY_COMPLETE',
    targetStaffId: target.id,
    targetVersion: target.version,
    recoveryRecordId: input.recoveryRecordId,
    payloadDigest: recoveryPayloadDigest({ ...payload, reason }),
    maker: `authority:${key.keyId}`,
    notBefore: utc(now),
    statementExpiresAt: utc(addSeconds(now, hours * 3600)),
    keyId: key.keyId,
  };
  return { statement: canonicalAuthorityStatement(fields), fields };
}

export async function requestWithAuthority(deps: EmergencyDeps, input: RequestInput & OperatorContext & { statement: string; signature: string }): Promise<Record<string, unknown>> {
  const ctx = { operator: label('operator', input.operator, 2, 120), approvalReference: label('approval reference', input.approvalReference, 3, 120) };
  const { keys, coolOffSeconds } = enabledKeys(deps);
  const fields = parseAuthorityStatement(input.statement);
  const deny = async (code: string, message: string, extra?: Record<string, unknown>): Promise<never> => {
    await deps.audit
      .record(deps.db, { actorKind: 'CLI', action: 'STAFF_RECOVERY_AUTHORITY_DENIED', targetType: 'staff_account', targetId: fields?.targetStaffId && UUID_RE.test(fields.targetStaffId) ? fields.targetStaffId : null, outcome: 'DENIED', reasonCode: code, details: { authorityId: fields?.keyId ?? null, ...ctx } })
      .catch(() => undefined);
    throw err(code, message, extra);
  };
  if (!fields || fields.purpose !== 'REQUEST' || !UUID_RE.test(fields.requestId)) return deny('STATEMENT_INVALID', 'The statement is not a valid REQUEST statement.');
  if (keys.size < 2) return deny('SECOND_AUTHORITY_REQUIRED', 'A total-lockout recovery needs two configured, independent recovery authorities.');
  const key = keys.get(fields.keyId);
  if (!key) return deny('UNKNOWN_AUTHORITY', 'No configured recovery authority has that key id.');
  const sig = decodeSignature(input.signature);
  if (!sig || !verifyAuthoritySignature(key, input.statement, sig)) return deny('SIGNATURE_INVALID', 'The signature does not verify against the statement and the configured public key.');
  const sealDigest = signatureDigest(sig);
  const now = deps.now();
  if (!ISO_RE.test(fields.notBefore) || !ISO_RE.test(fields.statementExpiresAt)) return deny('STATEMENT_INVALID', 'The statement validity window is malformed.');
  const nb = new Date(fields.notBefore);
  const exp = new Date(fields.statementExpiresAt);
  if (exp.getTime() - nb.getTime() > AUTHORITY_STATEMENT_MAX_VALIDITY_SECONDS * 1000 || exp <= nb) return deny('STATEMENT_INVALID', 'The statement validity exceeds 72 hours.');
  if (now < nb || now >= exp) return deny('STATEMENT_EXPIRED', 'The signed statement is outside its validity window.');
  let built: { payload: Record<string, unknown>; reason: string };
  try {
    built = requestPayload(input);
  } catch (e) {
    return deny('INVALID_ARGUMENT', (e as Error).message);
  }

  try {
    return await deps.db.$transaction(async (tx) => {
      await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
      const target = await lockoutTarget(deps, tx, input);
      const expected: AuthorityStatementFields = {
        ...fields,
        action: 'STAFF_RECOVERY_COMPLETE',
        requestVersion: 0,
        targetStaffId: target.id,
        targetVersion: target.version,
        recoveryRecordId: input.recoveryRecordId,
        payloadDigest: recoveryPayloadDigest({ ...(built.payload as { recoveryAuthorizationId: string; identityVerification: { method: string; reference: string } }), reason: built.reason }),
        maker: `authority:${key.keyId}`,
      };
      if (input.statement !== canonicalAuthorityStatement(expected)) throw err('STATEMENT_MISMATCH', 'The signed statement does not match this account, its version, the recovery record or the request details.');
      const used = await tx.adminApprovalRequest.findFirst({ where: { OR: [{ id: fields.requestId }, { authoritySignatureHash: sealDigest }, { makerSignatureHash: sealDigest }] }, select: { id: true } });
      if (used) throw err('SIGNATURE_REPLAYED', 'This statement or signature has already been used.');
      const row = await tx.adminApprovalRequest.create({
        data: {
          id: fields.requestId,
          action: 'STAFF_RECOVERY_COMPLETE',
          targetType: 'staff_account',
          targetId: target.id,
          targetStaffId: target.id,
          targetVersion: target.version,
          payload: built.payload as Prisma.InputJsonValue,
          payloadHash: expected.payloadDigest,
          reason: built.reason,
          makerKind: 'RECOVERY_AUTHORITY',
          makerAuthorityKeyId: key.keyId,
          makerSignatureHash: sealDigest,
          makerPermission: RECOVERY_SPEC.maker,
          checkerPermission: RECOVERY_SPEC.checker,
          authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
          idempotencyKey: `ra_${fields.requestId.replace(/-/g, '')}`,
          emergency: true,
          authorityNotBefore: addSeconds(now, coolOffSeconds),
          expiresAt: addSeconds(now, GOVERNANCE_POLICY.emergencyRequestTtlSeconds),
          createdAt: now,
          authzEvidence: deps.sealer.seal('admin_approval_requests', 'I', fields.requestId, {
            action: 'STAFF_RECOVERY_COMPLETE',
            targetType: 'staff_account',
            targetId: target.id,
            targetStaffId: target.id,
            targetVersion: target.version,
            payloadHash: expected.payloadDigest,
            makerKind: 'RECOVERY_AUTHORITY',
            makerStaffId: null,
            makerSessionId: null,
            makerAuthorityKeyId: key.keyId,
            makerSignatureHash: sealDigest,
            makerPermission: RECOVERY_SPEC.maker,
            checkerPermission: RECOVERY_SPEC.checker,
            authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
            emergency: true,
            expiresAt: ts(addSeconds(now, GOVERNANCE_POLICY.emergencyRequestTtlSeconds)),
          }),
        },
      });
      await deps.audit.record(tx, {
        actorKind: 'CLI',
        action: 'STAFF_RECOVERY_EMERGENCY_REQUESTED',
        targetType: 'staff_account',
        targetId: target.id,
        outcome: 'SUCCESS',
        details: { approvalRequestId: row.id, action: row.action, targetVersion: row.targetVersion, emergency: true, makerKind: 'RECOVERY_AUTHORITY', authorityId: key.keyId, authorityFingerprint: key.fingerprint, sealDigest, ...ctx },
      });
      return { approvalRequestId: row.id, targetStaffId: target.id, makerAuthority: key.keyId, coolOffEndsAt: utc(row.authorityNotBefore!), expiresAt: utc(row.expiresAt) };
    });
  } catch (e) {
    if (e instanceof EmergencyRecoveryError) return deny(e.code, e.message, e.context);
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return deny('SIGNATURE_REPLAYED', 'This statement or signature has already been used.');
    throw e;
  }
}
