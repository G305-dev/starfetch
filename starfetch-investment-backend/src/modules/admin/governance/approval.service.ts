import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { RequestMeta } from '../auth/services/staff-auth.service';
import { StaffStepUpService } from '../auth/services/staff-step-up.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ADMIN_CLOCK, AdminClock, addSeconds, utc } from '../core/admin-clock';
import { ADMIN_ERROR, adminError, forbidden, notFound, resourceVersionStale, validationFailed } from '../core/admin-errors';
import { AdminSessionContext } from '../core/admin-request';
import { advisoryXactLock, asConflict, lockStaffSet } from '../core/staff-locks';
import { PermissionResolver } from '../rbac/permission.resolver';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { ts } from '../authz/authz-evidence';
import { GovernanceExecutor, PreconditionFailed } from './governance-executor';
import {
  APPROVAL_ACTIONS,
  ApprovalAction,
  ApprovalStatus,
  GOVERNANCE_ADVISORY_LOCK,
  DecisionMode,
  GOVERNANCE_POLICY,
  GOVERNANCE_STEP_UP,
  INDEPENDENT_RECOVERY,
} from './governance.constants';
import { independentAuthorizerGap } from './independent-recovery';
import { NotificationOutboxService } from '../a7/notification-outbox.service';
import { SUPER_ADMIN_AUTHORIZATION_MODE, isSuperAdminSingleActorRequest } from './super-admin-authority';

type Tx = Prisma.TransactionClient;
type RequestRow = Prisma.AdminApprovalRequestGetPayload<object>;

/** Inputs every governance mutation carries (from the signed BFF request). */
export interface GovernanceCall {
  session: AdminSessionContext;
  meta: RequestMeta;
  /** X-SF-Admin-Content-SHA256: digest of the exact body bytes (step-up payload binding, idempotency). */
  contentSha256: string;
  stepUp?: string;
  ifMatch?: string;
  idempotencyKey?: string;
}

/** What an action-specific builder produces for a new request. */
export interface DraftRequest {
  action: ApprovalAction;
  /** The locked target staff member (null for STAFF_INVITE / ROLE_DEFINITION_CHANGE). */
  targetStaffId: string | null;
  /** Role key for ROLE_DEFINITION_CHANGE. */
  roleKey?: string;
  payload: Record<string, unknown>;
  reason: string;
  emergency?: boolean;
}

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function parseIfMatch(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const m = /^(?:W\/)?"?([0-9]{1,9})"?$/.exec(raw.trim());
  return m ? Number(m[1]) : null;
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Validates a free-text reason (8–2000 characters, not whitespace). */
export function requireReason(v: unknown, field = 'reason'): string {
  if (typeof v !== 'string') throw validationFailed(`${field} is required.`);
  const t = v.trim();
  if (t.length < GOVERNANCE_POLICY.reasonMin || t.length > GOVERNANCE_POLICY.reasonMax) {
    throw validationFailed(`${field} must be ${GOVERNANCE_POLICY.reasonMin}–${GOVERNANCE_POLICY.reasonMax} characters.`);
  }
  return t;
}

/**
 * Phase A3: a non-staff approval target (investor, investment account, quarantine record). The SAME engine creates,
 * decides, expires and audits these requests; the handler only supplies the target-specific parts. Registered by the
 * owning feature module at start-up (no parallel approval engine, no second table).
 */
export interface ApprovalTargetHandler {
  readonly actions: readonly string[];
  /** Audit actions the handler's execute() records (with details.approvalRequestId) — shown in the request history. */
  readonly auditActions?: readonly string[];
  /** Feature state for the capabilities route (never throws). */
  enabled?(): boolean;
  /** Maker / checker permission and target type of an action. */
  spec(action: string): { maker: string; checker: string; targetType: string };
  /** Feature gate: throws (503) when the owning feature is off. Checked on create and on approve. */
  assertEnabled(): void;
  /** Locks the target row(s) FOR UPDATE (after the governance lock and staff rows) and returns the current version (null = not found). */
  lock(tx: Tx, action: string, targetId: string): Promise<number | null>;
  /** Re-checks every precondition; throws PreconditionFailed (on create → error, on approve → request closed STALE). */
  precheck(tx: Tx, action: string, targetId: string, payload: Record<string, unknown>, now: Date): Promise<void>;
  /** Runs the approved effects in the approving transaction and returns the execution summary. */
  execute(tx: Tx, req: RequestRow, actor: { staffId: string; sessionId: string; requestId?: string }, now: Date): Promise<Record<string, unknown>>;
  /** Safe, displayable label of the target (no PII beyond what the target's read permission already shows). */
  label?(req: RequestRow): string | null;
  /**
   * Phase A4/A5 (optional): the exact target-id format of an action, for step-up start validation. Without it the id must
   * be a UUID (unchanged A3 behaviour). A handler may only NARROW what it accepts (e.g. LEDGER_ADJUSTMENT: ^[A-Z]{3}$).
   */
  validTargetId?(action: string, targetId: string): boolean;
  /**
   * Phase A4/A5 (optional): extra checker independence (INDEPENDENT_ACTOR_REQUIRED) — returns a blocker code when this
   * staff member performed an earlier step the action must be independent of (D-03). Checked on APPROVE only, after the
   * checker-permission check (403, request stays PENDING; reject remains possible) and reported as viewer.blockedReason.
   * Can only add restrictions, never remove an A2 rule.
   */
  checkerBlock?(tx: Tx, req: RequestRow, staffId: string): Promise<string | null>;
  /**
   * A8/A9 reviewer-only projection for GET /approvals/:id. Never used by the list or mutation views.
   * An owning handler must enforce its own feature, viewer permission and source entitlement.
   * Null = do not disclose the payload (the original action-only details remain).
   */
  reviewDetails?(tx: Tx, req: RequestRow, viewerId: string, viewerPermissions: readonly string[]): Promise<Record<string, unknown> | null>;
}

/** Phase A3: a direct (non maker-checker) step-up operation owned by a feature module, e.g. bank-detail verification. */
export interface StepUpOperationTarget {
  permission: string;
  targetType: string;
  assertEnabled(): void;
  version(tx: Tx, targetId: string): Promise<number | null>;
}

/** A new request for a handler-owned (A3) action. */
export interface TargetedDraft {
  action: string;
  targetId: string;
  payload: Record<string, unknown>;
  reason: string;
}

/** Result of a transaction that must COMMIT a terminal state (expired / stale) and then report an error. */
class CommitThenThrow {
  constructor(readonly error: HttpException) {}
}

/**
 * Maker-checker Approval Center (A2 §5, decision A2-01).
 *
 * - A request is created PENDING by a maker who holds the action's maker permission, with a fresh step-up bound to
 *   (operation, target, target version, body digest), an Idempotency-Key and If-Match = the target version.
 * - Only PENDING requests can be decided. The checker must hold the action's checker permission at decision time,
 *   must not be the maker, must not be the affected staff member, presents If-Match = request version and a fresh
 *   step-up bound to (approve|reject, request id, request version, body digest).
 * - Approval re-checks the maker's authority, the target version and the action preconditions, then moves the row
 *   to APPROVED and runs the effects IN THE SAME TRANSACTION (no approved-but-unexecuted state; a failure rolls
 *   everything back). A stale or expired request is closed (STALE / EXPIRED) and the caller gets 409.
 * - Every transition is audited in the same transaction; denials are audited separately.
 * - The DB enforces maker ≠ checker ≠ affected party, forward-only status and immutable core fields as well.
 */
@Injectable()
export class ApprovalService {
  readonly executor: GovernanceExecutor;
  private readonly handlers = new Map<string, ApprovalTargetHandler>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly resolver: PermissionResolver,
    private readonly stepUp: StaffStepUpService,
    private readonly audit: AdminAuditService,
    private readonly config: AdminConfigService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    private readonly evidence: AuthzEvidenceService,
    // Phase A7: transactional notification outbox (no-op unless NOTIFICATION_EVENTS_ENABLED=approved-v1).
    private readonly outbox: NotificationOutboxService,
  ) {
    // A2-FAS: governance effects are signed by the executor; the seal call is lazy (the runtime may be disabled).
    this.executor = new GovernanceExecutor(audit, { seal: (...a) => this.evidence.seal(...a) });
  }

  /** A2-FAS: the maker's evidence for a new request (bound to the maker's consumed step-up grant). */
  private sealCreate(row: {
    id: string;
    action: string;
    targetType: string;
    targetId: string;
    targetStaffId: string | null;
    targetVersion: number;
    payloadHash: string;
    makerStaffId: string;
    makerSessionId: string;
    makerPermission: string;
    checkerPermission: string;
    authorizationMode: string;
    emergency: boolean;
    expiresAt: Date;
  }, makerGrant: string): string {
    return this.evidence.seal('admin_approval_requests', 'I', row.id, {
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      targetStaffId: row.targetStaffId,
      targetVersion: row.targetVersion,
      payloadHash: row.payloadHash,
      makerKind: 'STAFF',
      makerStaffId: row.makerStaffId,
      makerSessionId: row.makerSessionId,
      makerAuthorityKeyId: null,
      makerSignatureHash: null,
      makerPermission: row.makerPermission,
      checkerPermission: row.checkerPermission,
      authorizationMode: row.authorizationMode,
      emergency: row.emergency,
      expiresAt: ts(row.expiresAt),
    }, { makerGrant });
  }

  /** Phase A3: registers a target handler for its actions (once, at module start-up). */
  registerTargetHandler(h: ApprovalTargetHandler): void {
    for (const a of h.actions) {
      if (APPROVAL_ACTIONS[a as ApprovalAction] || (this.handlers.has(a) && this.handlers.get(a) !== h)) throw new Error(`Approval action ${a} is already registered`);
      this.handlers.set(a, h);
    }
  }

  handlerFor(action: string): ApprovalTargetHandler | undefined {
    return this.handlers.get(action);
  }

  /** Registered handler actions, in registration order (capabilities). */
  handlerActions(): string[] {
    return [...this.handlers.keys()];
  }

  private readonly stepUpOps = new Map<string, StepUpOperationTarget>();

  registerStepUpOperation(operation: string, target: StepUpOperationTarget): void {
    if (this.stepUpOps.has(operation) && this.stepUpOps.get(operation) !== target) throw new Error(`Step-up operation ${operation} is already registered`);
    this.stepUpOps.set(operation, target);
  }

  stepUpOperation(operation: string): StepUpOperationTarget | undefined {
    return this.stepUpOps.get(operation);
  }

  // ── Create ────────────────────────────────────────────────────────────────

  async create(call: GovernanceCall, draft: DraftRequest): Promise<Record<string, unknown>> {
    const spec = APPROVAL_ACTIONS[draft.action];
    const key = call.idempotencyKey;
    if (!key || !IDEMPOTENCY_RE.test(key)) {
      throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.IDEMPOTENCY_KEY_REQUIRED, 'An Idempotency-Key header (16–64 characters, A–Z a–z 0–9 _ -) is required.');
    }
    const replay = await this.findReplay(call.session.staffId, key, draft.action, call.contentSha256);
    if (replay) return replay;

    const now = this.clock.now();
    const ifMatch = parseIfMatch(call.ifMatch);
    if (draft.action !== 'STAFF_INVITE' && ifMatch === null) {
      throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the current version is required.');
    }
    let result: RequestRow;
    let denial: { code: string; reasonCode: string; details?: Record<string, unknown> } | null = null;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
        // Maker row + target row, id order (H-03).
        const locked = await lockStaffSet(tx, [call.session.staffId, ...(draft.targetStaffId ? [draft.targetStaffId] : [])]);
        const maker = locked.find((s) => s.id === call.session.staffId);
        const target = draft.targetStaffId ? (locked.find((s) => s.id === draft.targetStaffId) ?? null) : null;
        if (!maker || maker.status !== 'ACTIVE' || maker.recoveryReviewRequiredAt !== null) throw forbidden();
        const perms = await this.resolver.resolve(call.session.staffId, tx);
        if (!perms.permissions.includes(spec.maker)) throw forbidden();
        const authorizationMode = this.config.superAdminFullAuthorityEnabled && perms.roles.includes('SUPER_ADMIN') && draft.emergency !== true
          ? SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR
          : SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD;
        if (draft.targetStaffId && !target) throw notFound('The staff member');

        // Binding: target identity + version.
        let targetType: 'staff_account' | 'staff_role';
        let targetId: string;
        let targetVersion: number;
        let stepUpTargetType: string;
        if (draft.action === 'STAFF_INVITE') {
          targetType = 'staff_account';
          targetId = randomUUID(); // the future staff id; created on execution
          targetVersion = 0;
          stepUpTargetType = 'staff_directory';
        } else if (draft.action === 'ROLE_DEFINITION_CHANGE') {
          targetType = 'staff_role';
          targetId = draft.roleKey!;
          targetVersion = await this.executor.latestRoleVersion(tx, targetId);
          stepUpTargetType = 'staff_role';
        } else {
          targetType = 'staff_account';
          targetId = target!.id;
          targetVersion = target!.version;
          stepUpTargetType = 'staff_account';
        }
        if (draft.action !== 'STAFF_INVITE' && ifMatch !== targetVersion) throw resourceVersionStale(targetVersion);
        if (draft.action === 'ROLE_DEFINITION_CHANGE') {
          const refused = await this.bindRoleDefinition(tx, draft, targetVersion, now);
          if (refused) {
            denial = refused.denial;
            throw refused.error;
          }
        }

        try {
          await this.executor.precheck(tx, draft.action, target, draft.payload, now);
        } catch (e) {
          if (e instanceof PreconditionFailed) throw adminError(e.status, e.code, e.message, e.context);
          throw e;
        }

        const pending = await tx.adminApprovalRequest.findFirst({
          where:
            draft.action === 'STAFF_INVITE'
              ? { status: 'PENDING', action: 'STAFF_INVITE', payload: { path: ['normalizedEmail'], equals: String(draft.payload.normalizedEmail) } }
              : { status: 'PENDING', action: draft.action, targetType, targetId },
          select: { id: true },
        });
        if (pending) throw this.alreadyPending(pending.id);

        const makerGrant = await this.stepUp.consumeGrant(tx, call.session, call.stepUp, {
          operation: GOVERNANCE_STEP_UP.request(draft.action),
          targetType: stepUpTargetType,
          targetId: draft.action === 'STAFF_INVITE' ? 'invite' : targetId,
          targetVersion,
          payloadHash: call.contentSha256,
        });

        const emergency = draft.emergency === true;
        const coolOff = this.config.recoveryAuthority.state === 'enabled' ? this.config.recoveryAuthority.coolOffSeconds : 0;
        const requestId = randomUUID();
        const expiresAt = addSeconds(now, emergency ? GOVERNANCE_POLICY.emergencyRequestTtlSeconds : GOVERNANCE_POLICY.requestTtlSeconds);
        const row = await tx.adminApprovalRequest.create({
          data: {
            id: requestId,
            action: draft.action,
            targetType,
            targetId,
            targetStaffId: draft.targetStaffId,
            targetVersion,
            payload: draft.payload as Prisma.InputJsonValue,
            payloadHash: call.contentSha256,
            reason: draft.reason,
            makerKind: 'STAFF',
            makerStaffId: call.session.staffId,
            makerSessionId: call.session.sessionId,
            makerPermission: spec.maker,
            checkerPermission: spec.checker,
            authorizationMode,
            idempotencyKey: key,
            emergency,
            authorityNotBefore: emergency ? addSeconds(now, coolOff) : null,
            expiresAt,
            createdAt: now,
            authzEvidence: this.sealCreate(
              {
                id: requestId,
                action: draft.action,
                targetType,
                targetId,
                targetStaffId: draft.targetStaffId ?? null,
                targetVersion,
                payloadHash: call.contentSha256,
                makerStaffId: call.session.staffId,
                makerSessionId: call.session.sessionId,
                makerPermission: spec.maker,
                checkerPermission: spec.checker,
                authorizationMode,
                emergency,
                expiresAt,
              },
              makerGrant,
            ),
          },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: emergency ? 'STAFF_RECOVERY_EMERGENCY_REQUESTED' : 'STAFF_APPROVAL_REQUESTED',
          targetType,
          targetId,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId,
          details: {
            approvalRequestId: row.id,
            action: draft.action,
            targetVersion,
            emergency,
            decisionMode: authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR ? 'SUPER_ADMIN_SINGLE_ACTOR' : 'MAKER_CHECKER',
          },
        });
        if (!emergency) await this.outbox.approvalRequested(tx, row, now);
        return row;
      });
    } catch (e) {
      if (denial) {
        const d = denial as { code: string; reasonCode: string; details?: Record<string, unknown> };
        await this.audit.recordDenial({
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'STAFF_APPROVAL_REQUEST_DENIED',
          targetType: 'staff_role',
          targetId: draft.roleKey ?? null,
          outcome: 'DENIED',
          reasonCode: d.reasonCode,
          requestId: call.meta.requestId,
          details: { action: draft.action, ...(d.details ?? {}) },
        });
      }
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        // Lost a race: same Idempotency-Key (replay) or another pending request for the same target.
        const again = await this.findReplay(call.session.staffId, key, draft.action, call.contentSha256);
        if (again) return again;
        throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_ALREADY_PENDING, 'A request for this change is already pending.');
      }
      asConflict(e);
    }
    return this.view(result!, call.session.staffId);
  }

  /**
   * A4/A5 operational closeout — role-editor concurrency. Runs inside the create transaction, after the governance
   * advisory lock and the latest-version If-Match check (unchanged), so the effective definition read here is the one
   * the request is bound to (A2 approval writes definitions under the same lock and makes them effective immediately).
   *  1. added / removed / baseVersion are RECOMPUTED from the effective definition read under the lock, so the checker
   *     always sees the true diff (closes the window between the unlocked draft read and the locked insert).
   *  2. An initial definition (no effective definition yet) must list at least one reviewed permission (never empty).
   *  3. expectedEffectiveVersion (body) binds the edit to the effective snapshot it was derived from. REQUIRED when the
   *     proposal removes any currently effective permission or is the role's initial definition (null) — the cases where a
   *     stale snapshot could silently drop newer grants or activate a draft default. Missing → 428, mismatch → 409
   *     ROLE_EFFECTIVE_VERSION_STALE; both are audited as STAFF_APPROVAL_REQUEST_DENIED. Pure additions stay compatible.
   * Returns null (payload updated in place) or the refusal to throw after recording the denial.
   */
  private async bindRoleDefinition(
    tx: Prisma.TransactionClient,
    draft: DraftRequest,
    latestVersion: number,
    now: Date,
  ): Promise<{ denial: { code: string; reasonCode: string; details: Record<string, unknown> }; error: HttpException } | null> {
    const roleKey = draft.roleKey!;
    const effective = await this.executor.effectiveDefinition(tx, roleKey, now);
    const permissions = [...((draft.payload.permissions as string[] | undefined) ?? [])].sort();
    const before = new Set(effective?.permissions ?? []);
    const added = permissions.filter((p) => !before.has(p));
    const removed = [...before].filter((p) => !permissions.includes(p)).sort();
    const currentEffectiveVersion = effective?.version ?? null;
    // Audit details (SAFE_AUDIT_DETAIL_FIELDS): targetVersion = latest definition version, roleVersion = effective version.
    const details = { targetVersion: latestVersion, roleVersion: currentEffectiveVersion };
    draft.payload.added = added;
    draft.payload.removed = removed;
    draft.payload.baseVersion = currentEffectiveVersion;
    if (!effective && permissions.length === 0) {
      return {
        denial: { code: ADMIN_ERROR.INVALID_STATE, reasonCode: 'EMPTY_INITIAL_DEFINITION', details },
        error: adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.INVALID_STATE, 'An initial role definition must list at least one reviewed permission.', {
          reasonCode: 'EMPTY_INITIAL_DEFINITION',
        }),
      };
    }
    const supplied = Object.prototype.hasOwnProperty.call(draft.payload, 'expectedEffectiveVersion');
    const required = removed.length > 0 || !effective;
    if (required && !supplied) {
      const reasonCode = effective ? 'REMOVES_EFFECTIVE_PERMISSIONS' : 'INITIAL_DEFINITION';
      return {
        denial: { code: ADMIN_ERROR.PRECONDITION_REQUIRED, reasonCode: 'EFFECTIVE_VERSION_REQUIRED', details },
        error: adminError(
          HttpStatus.PRECONDITION_REQUIRED,
          ADMIN_ERROR.PRECONDITION_REQUIRED,
          effective
            ? 'This change removes permissions; send expectedEffectiveVersion = the effective version you edited.'
            : 'This is the role\'s initial definition; send expectedEffectiveVersion = null to confirm it.',
          { field: 'expectedEffectiveVersion', reasonCode, currentEffectiveVersion, latestVersion },
        ),
      };
    }
    if (supplied && draft.payload.expectedEffectiveVersion !== currentEffectiveVersion) {
      return {
        denial: { code: ADMIN_ERROR.ROLE_EFFECTIVE_VERSION_STALE, reasonCode: 'ROLE_EFFECTIVE_VERSION_STALE', details },
        error: adminError(HttpStatus.CONFLICT, ADMIN_ERROR.ROLE_EFFECTIVE_VERSION_STALE, 'The role\'s effective permissions changed since you loaded them. Reload the role and re-apply your edit.', {
          currentEffectiveVersion,
          expectedEffectiveVersion: draft.payload.expectedEffectiveVersion as number | null,
          latestVersion,
        }),
      };
    }
    draft.payload.effectiveVersionBinding = supplied ? 'BOUND' : 'NOT_REQUIRED';
    return null;
  }

  /**
   * Phase A3: creates a PENDING request for a handler-owned action with exactly the A2 rules — Idempotency-Key
   * (replay / 422 reuse), If-Match = the target's current version, the maker's permission, the action preconditions
   * (explicit blockers), one pending request per action and target, and the maker's fresh step-up
   * (governance.request.<ACTION>, target type, target id, target version, body digest) consumed here and sealed
   * into the row's verifier evidence.
   */
  async createTargeted(call: GovernanceCall, draft: TargetedDraft): Promise<Record<string, unknown>> {
    const handler = this.handlers.get(draft.action);
    if (!handler) throw validationFailed('Unknown action.');
    handler.assertEnabled();
    const spec = handler.spec(draft.action);
    const key = call.idempotencyKey;
    if (!key || !IDEMPOTENCY_RE.test(key)) {
      throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.IDEMPOTENCY_KEY_REQUIRED, 'An Idempotency-Key header (16–64 characters, A–Z a–z 0–9 _ -) is required.');
    }
    const replay = await this.findReplay(call.session.staffId, key, draft.action, call.contentSha256);
    if (replay) return replay;
    const ifMatch = parseIfMatch(call.ifMatch);
    if (ifMatch === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the current version is required.');
    const now = this.clock.now();
    let result: RequestRow;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
        const [maker] = await lockStaffSet(tx, [call.session.staffId]);
        if (!maker || maker.status !== 'ACTIVE' || maker.recoveryReviewRequiredAt !== null) throw forbidden();
        const perms = await this.resolver.resolve(call.session.staffId, tx);
        if (!perms.permissions.includes(spec.maker)) throw forbidden('You do not have permission for this action.', { requiredPermission: spec.maker });
        const authorizationMode = this.config.superAdminFullAuthorityEnabled && perms.roles.includes('SUPER_ADMIN')
          ? SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR
          : SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD;
        const targetVersion = await handler.lock(tx, draft.action, draft.targetId);
        if (targetVersion === null) throw notFound('The target');
        if (ifMatch !== targetVersion) throw resourceVersionStale(targetVersion);
        try {
          await handler.precheck(tx, draft.action, draft.targetId, draft.payload, now);
        } catch (e) {
          if (e instanceof PreconditionFailed) throw adminError(e.status, e.code, e.message, e.context);
          throw e;
        }
        const pending = await tx.adminApprovalRequest.findFirst({
          where: { status: 'PENDING', action: draft.action, targetType: spec.targetType, targetId: draft.targetId },
          select: { id: true },
        });
        if (pending) throw this.alreadyPending(pending.id);
        const makerGrant = await this.stepUp.consumeGrant(tx, call.session, call.stepUp, {
          operation: `governance.request.${draft.action}`,
          targetType: spec.targetType,
          targetId: draft.targetId,
          targetVersion,
          payloadHash: call.contentSha256,
        });
        const id = randomUUID();
        const expiresAt = addSeconds(now, GOVERNANCE_POLICY.requestTtlSeconds);
        const row = await tx.adminApprovalRequest.create({
          data: {
            id,
            action: draft.action,
            targetType: spec.targetType,
            targetId: draft.targetId,
            targetStaffId: null,
            targetVersion,
            payload: draft.payload as Prisma.InputJsonValue,
            payloadHash: call.contentSha256,
            reason: draft.reason,
            makerKind: 'STAFF',
            makerStaffId: call.session.staffId,
            makerSessionId: call.session.sessionId,
            makerPermission: spec.maker,
            checkerPermission: spec.checker,
            authorizationMode,
            idempotencyKey: key,
            emergency: false,
            authorityNotBefore: null,
            expiresAt,
            createdAt: now,
            authzEvidence: this.sealCreate(
              {
                id,
                action: draft.action,
                targetType: spec.targetType,
                targetId: draft.targetId,
                targetStaffId: null,
                targetVersion,
                payloadHash: call.contentSha256,
                makerStaffId: call.session.staffId,
                makerSessionId: call.session.sessionId,
                makerPermission: spec.maker,
                checkerPermission: spec.checker,
                authorizationMode,
                emergency: false,
                expiresAt,
              },
              makerGrant,
            ),
          },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'STAFF_APPROVAL_REQUESTED',
          targetType: spec.targetType,
          targetId: draft.targetId,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId,
          details: {
            approvalRequestId: id,
            action: draft.action,
            targetVersion,
            emergency: false,
            decisionMode: authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR ? 'SUPER_ADMIN_SINGLE_ACTOR' : 'MAKER_CHECKER',
          },
        });
        await this.outbox.approvalRequested(tx, row, now);
        return row;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const again = await this.findReplay(call.session.staffId, key, draft.action, call.contentSha256);
        if (again) return again;
        throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_ALREADY_PENDING, 'A request for this change is already pending.');
      }
      asConflict(e);
    }
    return this.view(result!, call.session.staffId);
  }

  // ── Independent recovery authorization (A2-IR) ──────────────────────────────

  /**
   * One eligible Super Admin authorizes the recovery of ANOTHER recovery-restricted account and the existing recovery
   * effects run immediately, in the same transaction: every credential, session, challenge, grant, reset token and
   * backup credential is invalidated, the account returns to INVITED, and a RECOVERY credential ticket is opened for
   * the operator CLI. The restriction stays until the person has set a NEW password and enrolled a NEW authenticator.
   *
   * Recorded as an APPROVED STAFF_RECOVERY_COMPLETE request with checkerKind SINGLE_AUTHORIZER and NO checker
   * (decisionMode INDEPENDENT_AUTHORIZATION) — never as a two-person approval. Requires: Idempotency-Key, If-Match =
   * the target's version, and a fresh step-up (governance.recovery.authorize, staff_account, target id, target version,
   * body digest) consumed here. The database re-verifies authorizer, session, grant and target when the row is
   * approved (admin_approval_requests_guard).
   */
  async authorizeRecovery(
    call: GovernanceCall,
    targetStaffId: string,
    input: { recoveryAuthorizationId: string; identityVerification: { method: string; reference: string }; reason: string },
  ): Promise<Record<string, unknown>> {
    const key = call.idempotencyKey;
    if (!key || !IDEMPOTENCY_RE.test(key)) {
      throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.IDEMPOTENCY_KEY_REQUIRED, 'An Idempotency-Key header (16–64 characters, A–Z a–z 0–9 _ -) is required.');
    }
    const replay = await this.findAuthorizationReplay(call.session.staffId, key, call.contentSha256);
    if (replay) return replay;
    const ifMatch = parseIfMatch(call.ifMatch);
    if (ifMatch === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the staff member\'s current version is required.');

    const spec = APPROVAL_ACTIONS[INDEPENDENT_RECOVERY.action];
    const now = this.clock.now();
    let denial: string | null = null;
    let result: RequestRow;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
        const locked = await lockStaffSet(tx, [call.session.staffId, targetStaffId]);
        const actor = locked.find((s) => s.id === call.session.staffId);
        const target = locked.find((s) => s.id === targetStaffId) ?? null;

        // The authorizer: ACTIVE, unrestricted, Super Admin with both recovery permissions, an active authenticator.
        if (!actor || actor.status !== 'ACTIVE' || actor.recoveryReviewRequiredAt !== null) {
          denial = 'AUTHORIZER_NOT_ACTIVE';
          throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.RECOVERY_AUTHORIZER_INELIGIBLE, 'Your account cannot authorize a recovery.', { reason: denial });
        }
        const gap = independentAuthorizerGap(await this.resolver.resolve(actor.id, tx));
        if (gap) {
          denial = gap;
          throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.RECOVERY_AUTHORIZER_INELIGIBLE, 'Only a Super Admin holding both recovery permissions can authorize a recovery.', {
            reason: gap,
            requiredRole: INDEPENDENT_RECOVERY.role,
            requiredPermissions: [...INDEPENDENT_RECOVERY.permissions],
          });
        }
        if (!(await tx.staffMfaFactor.findFirst({ where: { staffAccountId: actor.id, status: 'ACTIVE' }, select: { id: true } }))) {
          denial = 'AUTHORIZER_NO_AUTHENTICATOR';
          throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.RECOVERY_AUTHORIZER_INELIGIBLE, 'Your account cannot authorize a recovery.', { reason: denial });
        }

        // The target: another staff member, at the presented version, ACTIVE and restricted with this pending record.
        if (!target) throw notFound('The staff member');
        if (ifMatch !== target.version) throw resourceVersionStale(target.version);
        const auth = await tx.staffRecoveryAuthorization.findUnique({ where: { id: input.recoveryAuthorizationId } });
        if (auth && auth.staffAccountId === target.id && auth.status !== 'RESTRICTED_PENDING_SECURITY_REVIEW') {
          throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.RECOVERY_ALREADY_AUTHORIZED, 'This recovery has already been authorized; the person is re-enrolling.', {
            recoveryStatus: auth.status,
            approvalRequestId: auth.approvalRequestId,
          });
        }
        try {
          await this.executor.precheck(tx, INDEPENDENT_RECOVERY.action, target, { recoveryAuthorizationId: input.recoveryAuthorizationId }, now);
        } catch (e) {
          if (e instanceof PreconditionFailed) throw adminError(e.status, e.code, e.message, e.context);
          throw e;
        }
        if (target.status !== 'ACTIVE') {
          // A suspended (restricted) account keeps the two-person route: one person must not also lift a suspension.
          throw adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.INVALID_STATE, 'Only an active account under recovery review can be recovered by independent authorization; use the standard recovery request.', {
            status: target.status,
            alternative: 'MAKER_CHECKER',
          });
        }
        const pending = await tx.adminApprovalRequest.findFirst({
          where: { status: 'PENDING', action: INDEPENDENT_RECOVERY.action, targetType: 'staff_account', targetId: target.id },
          select: { id: true },
        });
        if (pending) throw this.alreadyPending(pending.id);

        const grantId = await this.stepUp.consumeGrant(tx, call.session, call.stepUp, {
          operation: GOVERNANCE_STEP_UP.recoveryAuthorize,
          targetType: 'staff_account',
          targetId: target.id,
          targetVersion: target.version,
          payloadHash: call.contentSha256,
        });

        const payload = { recoveryAuthorizationId: input.recoveryAuthorizationId, identityVerification: input.identityVerification };
        const id = randomUUID();
        const expiresAt = addSeconds(now, GOVERNANCE_POLICY.requestTtlSeconds);
        // Inserted with the ordinary PENDING rules, then recorded final in one step by its own maker (no checker).
        await tx.adminApprovalRequest.create({
          data: {
            id,
            action: INDEPENDENT_RECOVERY.action,
            targetType: 'staff_account',
            targetId: target.id,
            targetStaffId: target.id,
            targetVersion: target.version,
            payload: payload as Prisma.InputJsonValue,
            payloadHash: call.contentSha256,
            reason: input.reason,
            makerKind: 'STAFF',
            makerStaffId: actor.id,
            makerSessionId: call.session.sessionId,
            makerPermission: spec.maker,
            checkerPermission: spec.checker,
            authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
            idempotencyKey: key,
            emergency: false,
            authorityNotBefore: null,
            expiresAt,
            createdAt: now,
            authzEvidence: this.sealCreate(
              {
                id,
                action: INDEPENDENT_RECOVERY.action,
                targetType: 'staff_account',
                targetId: target.id,
                targetStaffId: target.id,
                targetVersion: target.version,
                payloadHash: call.contentSha256,
                makerStaffId: actor.id,
                makerSessionId: call.session.sessionId,
                makerPermission: spec.maker,
                checkerPermission: spec.checker,
                authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
                emergency: false,
                expiresAt,
              },
              grantId,
            ),
          },
        });
        const approved = await tx.adminApprovalRequest.update({
          where: { id },
          data: {
            status: 'APPROVED',
            version: { increment: 1 },
            checkerKind: INDEPENDENT_RECOVERY.checkerKind,
            decisionReason: input.reason,
            decisionDetails: {
              decisionMode: INDEPENDENT_RECOVERY.decisionMode,
              requestDigest: sha256(key),
              bodyDigest: call.contentSha256,
              identityVerified: true,
              authorizerStepUpGrantId: grantId,
            },
            decidedAt: now,
            executedAt: now,
            // A2-FAS: the independent authorizer's own fresh step-up (re-verified by the IR guard) is the evidence.
            authzEvidence: this.evidence.seal(
              'admin_approval_requests',
              'U',
              id,
              {
                status: 'APPROVED',
                checkerKind: INDEPENDENT_RECOVERY.checkerKind,
                checkerStaffId: null,
                checkerSessionId: null,
                authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
                authorityKeyId: null,
                authoritySignatureHash: null,
                decidedAt: ts(now),
              },
              { authorizerGrant: grantId },
            ),
          },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: actor.id,
          sessionId: call.session.sessionId,
          action: 'STAFF_RECOVERY_INDEPENDENTLY_AUTHORIZED',
          targetType: 'staff_account',
          targetId: target.id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId,
          details: {
            approvalRequestId: id,
            decisionMode: INDEPENDENT_RECOVERY.decisionMode,
            checkerKind: INDEPENDENT_RECOVERY.checkerKind,
            recoveryRecord: input.recoveryAuthorizationId,
            targetVersion: target.version,
            identityMethod: input.identityVerification.method,
            identityReference: input.identityVerification.reference,
            reason: input.reason,
          },
        });
        const effects = await this.executor.execute(tx, approved, target, { kind: 'STAFF', staffId: actor.id, sessionId: call.session.sessionId, requestId: call.meta.requestId }, now);
        return tx.adminApprovalRequest.update({ where: { id }, data: { executionResult: effects as Prisma.InputJsonValue } });
      });
    } catch (e) {
      if (denial) {
        await this.audit.recordDenial({
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'STAFF_RECOVERY_AUTHORIZATION_DENIED',
          targetType: 'staff_account',
          targetId: targetStaffId,
          outcome: 'DENIED',
          reasonCode: denial,
          requestId: call.meta.requestId,
          details: { decisionMode: INDEPENDENT_RECOVERY.decisionMode },
        });
      }
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        // Lost a race: the same Idempotency-Key (replay), or another request/authorization for this target.
        const again = await this.findAuthorizationReplay(call.session.staffId, key, call.contentSha256);
        if (again) return again;
        throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_ALREADY_PENDING, 'A recovery for this account is already being processed.');
      }
      asConflict(e);
    }
    return { ...(await this.view(result!, call.session.staffId)), authorization: 'INDEPENDENT' };
  }

  /** Same authorizer + same Idempotency-Key: the same body returns the original authorization; anything else is 422. */
  private async findAuthorizationReplay(makerId: string, key: string, contentSha256: string): Promise<Record<string, unknown> | null> {
    const prior = await this.prisma.adminApprovalRequest.findUnique({ where: { makerStaffId_idempotencyKey: { makerStaffId: makerId, idempotencyKey: key } } });
    if (!prior) return null;
    if (prior.checkerKind !== INDEPENDENT_RECOVERY.checkerKind || prior.payloadHash !== contentSha256) {
      throw adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request.');
    }
    return { ...(await this.view(prior, makerId)), authorization: 'INDEPENDENT', idempotentReplay: true };
  }

  private alreadyPending(id: string) {
    return adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_ALREADY_PENDING, 'A request for this change is already pending.', { approvalRequestId: id });
  }

  /** Same maker + same Idempotency-Key: the same body returns the original request; a different body is 422. */
  private async findReplay(makerId: string, key: string, action: string, contentSha256: string): Promise<Record<string, unknown> | null> {
    const prior = await this.prisma.adminApprovalRequest.findUnique({ where: { makerStaffId_idempotencyKey: { makerStaffId: makerId, idempotencyKey: key } } });
    if (!prior) return null;
    if (prior.action !== action || prior.payloadHash !== contentSha256 || prior.checkerKind === INDEPENDENT_RECOVERY.checkerKind) {
      throw adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request.');
    }
    return { ...(await this.view(prior, makerId)), idempotentReplay: true };
  }

  // ── Decide ────────────────────────────────────────────────────────────────

  async decide(call: GovernanceCall, id: string, decision: 'APPROVE' | 'REJECT', body: { reason: unknown; identityVerified?: unknown }): Promise<Record<string, unknown>> {
    const reason = requireReason(body.reason);
    const key = call.idempotencyKey;
    if (!key || !IDEMPOTENCY_RE.test(key)) {
      throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.IDEMPOTENCY_KEY_REQUIRED, 'An Idempotency-Key header (16–64 characters) is required.');
    }
    const ifMatch = parseIfMatch(call.ifMatch);
    if (ifMatch === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the request version is required.');
    const keyDigest = sha256(key);
    const now = this.clock.now();
    let denial: { code: string; reasonCode: string; details?: Record<string, unknown> } | null = null;
    let outcome: RequestRow | CommitThenThrow;
    try {
      outcome = await this.prisma.$transaction(async (tx) => {
        await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
        const req = await this.lockRequest(tx, id);
        if (!req) throw notFound('The approval request');

        if (req.status !== 'PENDING') {
          // Idempotent replay of the decision that closed it (same checker, key and body).
          const d = (req.decisionDetails ?? {}) as Record<string, unknown>;
          if (req.checkerStaffId === call.session.staffId && d.requestDigest === keyDigest && d.bodyDigest === call.contentSha256) return req;
          throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_NOT_PENDING, 'This request has already been closed.', { status: req.status });
        }
        if (req.expiresAt <= now) return new CommitThenThrow(await this.close(tx, req, 'EXPIRED', now, call, 'EXPIRED'));
        if (ifMatch !== req.version) throw resourceVersionStale(req.version);

        // Single-actor exception is narrowly bound to this request's signed authorization mode, the actual maker/checker
        // identity and the caller's currently active SUPER_ADMIN role. No other role or request can self-decide.
        // Preserve the standard maker-checker denial before checking checker permissions. A missing checker permission
        // must not mask the established self-approval error; a single-actor request still passes every check below.
        if (req.authorizationMode !== SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && req.makerStaffId === call.session.staffId) {
          denial = { code: ADMIN_ERROR.SELF_APPROVAL_FORBIDDEN, reasonCode: 'SELF_APPROVAL' };
          throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.SELF_APPROVAL_FORBIDDEN, 'You cannot decide a request you made.');
        }
        if (req.targetStaffId === call.session.staffId) {
          denial = { code: ADMIN_ERROR.AFFECTED_PARTY_FORBIDDEN, reasonCode: 'AFFECTED_PARTY' };
          throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.AFFECTED_PARTY_FORBIDDEN, 'You cannot decide a request that affects your own account.');
        }
        const ids = [call.session.staffId, ...(req.makerStaffId ? [req.makerStaffId] : []), ...(req.targetStaffId ? [req.targetStaffId] : [])];
        const locked = await lockStaffSet(tx, ids);
        const checker = locked.find((s) => s.id === call.session.staffId);
        if (!checker || checker.status !== 'ACTIVE' || checker.recoveryReviewRequiredAt !== null) throw forbidden();
        const checkerPerms = await this.resolver.resolve(call.session.staffId, tx);
        if (!checkerPerms.permissions.includes(req.checkerPermission)) {
          denial = { code: ADMIN_ERROR.FORBIDDEN, reasonCode: 'MISSING_CHECKER_PERMISSION' };
          throw forbidden('You do not have permission to decide this request.', { requiredPermission: req.checkerPermission });
        }
        const selfSingleActor = isSuperAdminSingleActorRequest(req, call.session.staffId, checkerPerms.roles, this.config.superAdminFullAuthorityEnabled);
        if (req.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && !selfSingleActor) {
          denial = { code: 'SUPER_ADMIN_SINGLE_ACTOR_REQUIRED', reasonCode: 'SUPER_ADMIN_SINGLE_ACTOR_REQUIRED' };
          throw forbidden('This request is bound to its active Super Admin maker under the management-approved single-actor policy.');
        }
        if (req.makerStaffId === call.session.staffId && !selfSingleActor) {
          denial = { code: ADMIN_ERROR.SELF_APPROVAL_FORBIDDEN, reasonCode: 'SELF_APPROVAL' };
          throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.SELF_APPROVAL_FORBIDDEN, 'You cannot decide a request you made.');
        }
        // Phase A4/A5 (D-03): extra independence on APPROVE only (a rejection changes nothing). The request stays PENDING.
        const independentHandler = this.handlers.get(req.action);
        if (decision === 'APPROVE' && independentHandler?.checkerBlock) {
          const code = await independentHandler.checkerBlock(tx, req, call.session.staffId);
          if (code) {
            denial = { code: 'INDEPENDENT_ACTOR_REQUIRED', reasonCode: 'INDEPENDENT_ACTOR_REQUIRED' };
            throw adminError(HttpStatus.FORBIDDEN, 'INDEPENDENT_ACTOR_REQUIRED', 'A different person must approve this step: you performed an earlier step it must be independent of.', {
              blockers: [code],
            });
          }
        }
        // A2-10: approving an EXPANSION of a role you hold makes you a co-beneficiary.
        if (decision === 'APPROVE' && req.action === 'ROLE_DEFINITION_CHANGE') {
          const added = ((req.payload as Record<string, unknown>).added as string[] | undefined) ?? [];
          const builtInSuperAdminRole = selfSingleActor && req.targetId === 'SUPER_ADMIN';
          if (added.length > 0 && checkerPerms.roles.includes(req.targetId) && !builtInSuperAdminRole) {
            denial = { code: ADMIN_ERROR.AFFECTED_PARTY_FORBIDDEN, reasonCode: 'ROLE_CO_BENEFICIARY' };
            throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.AFFECTED_PARTY_FORBIDDEN, 'You hold this role, so you cannot approve adding permissions to it.');
          }
        }
        if (decision === 'APPROVE' && req.emergency) {
          throw adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.INVALID_STATE, 'An emergency recovery is approved only by the independent recovery authority.', {
            checker: 'RECOVERY_AUTHORITY',
          });
        }
        if (decision === 'APPROVE' && (req.action === 'STAFF_RECOVERY_COMPLETE' || req.action === 'STAFF_MFA_RESET') && body.identityVerified !== true) {
          throw validationFailed('Confirm that you independently verified the person\'s identity (identityVerified: true).');
        }

        const checkerGrant = await this.stepUp.consumeGrant(tx, call.session, call.stepUp, {
          operation: decision === 'APPROVE' ? GOVERNANCE_STEP_UP.approve : GOVERNANCE_STEP_UP.reject,
          targetType: 'admin_approval_request',
          targetId: req.id,
          targetVersion: req.version,
          payloadHash: call.contentSha256,
        });

        const decisionDetails = {
          requestDigest: keyDigest,
          bodyDigest: call.contentSha256,
          identityVerified: body.identityVerified === true,
          authorizationMode: req.authorizationMode,
          decisionMode: selfSingleActor ? 'SUPER_ADMIN_SINGLE_ACTOR' : 'MAKER_CHECKER',
          selfApproval: selfSingleActor,
          policy: selfSingleActor ? 'SA-FULL-AUTHORITY-V1' : null,
        };
        if (decision === 'REJECT') {
          const closed = await tx.adminApprovalRequest.update({
            where: { id: req.id },
            data: {
              status: 'REJECTED',
              version: { increment: 1 },
              checkerKind: 'STAFF',
              checkerStaffId: call.session.staffId,
              checkerSessionId: call.session.sessionId,
              decisionReason: reason,
              decisionDetails,
              decidedAt: now,
            },
          });
          await this.audit.record(tx, {
            actorKind: 'STAFF',
            actorStaffId: call.session.staffId,
            sessionId: call.session.sessionId,
            action: 'STAFF_APPROVAL_REJECTED',
            targetType: req.targetType,
            targetId: req.targetId,
            outcome: 'SUCCESS',
            requestId: call.meta.requestId,
            details: { approvalRequestId: req.id, action: req.action, decisionMode: selfSingleActor ? 'SUPER_ADMIN_SINGLE_ACTOR' : 'MAKER_CHECKER' },
          });
          if (selfSingleActor) {
            await this.audit.record(tx, {
              actorKind: 'STAFF',
              actorStaffId: call.session.staffId,
              sessionId: call.session.sessionId,
              action: 'STAFF_APPROVAL_SELF_REJECTED',
              targetType: req.targetType,
              targetId: req.targetId,
              outcome: 'SUCCESS',
              requestId: call.meta.requestId,
              details: { approvalRequestId: req.id, action: req.action, decisionMode: 'SUPER_ADMIN_SINGLE_ACTOR' },
            });
          }
          await this.outbox.approvalDecided(tx, closed, 'REJECTED', now);
          return closed;
        }

        // APPROVE: re-check the maker's authority, the target version and the preconditions (stale → STALE).
        const maker = req.makerStaffId ? locked.find((s) => s.id === req.makerStaffId) : undefined;
        const makerPerms = maker ? await this.resolver.resolve(maker.id, tx) : null;
        if (!maker || maker.status !== 'ACTIVE' || maker.recoveryReviewRequiredAt !== null || !makerPerms!.permissions.includes(req.makerPermission)) {
          return new CommitThenThrow(await this.close(tx, req, 'STALE', now, call, 'MAKER_NO_LONGER_AUTHORISED'));
        }
        const target = req.targetStaffId ? (locked.find((s) => s.id === req.targetStaffId) ?? null) : null;
        // Phase A3: a handler-owned target is locked and versioned by its handler (after the staff rows).
        const handler = this.handlers.get(req.action);
        if (handler) handler.assertEnabled();
        const currentVersion = handler
          ? ((await handler.lock(tx, req.action, req.targetId)) ?? -1)
          : req.action === 'STAFF_INVITE'
            ? 0
            : req.action === 'ROLE_DEFINITION_CHANGE'
              ? await this.executor.latestRoleVersion(tx, req.targetId)
              : (target?.version ?? -1);
        if (currentVersion !== req.targetVersion) {
          return new CommitThenThrow(await this.close(tx, req, 'STALE', now, call, 'TARGET_VERSION_CHANGED'));
        }
        if (!handler && req.action === 'ROLE_DEFINITION_CHANGE') {
          // A4/A5 operational closeout: the diff the checker reviewed was computed against payload.baseVersion; if the
          // effective definition is no longer that version (defence in depth), the request goes STALE.
          const p = req.payload as Record<string, unknown>;
          const eff = await this.executor.effectiveDefinition(tx, req.targetId, now);
          if (Object.prototype.hasOwnProperty.call(p, 'baseVersion') && (eff?.version ?? null) !== (p.baseVersion ?? null)) {
            return new CommitThenThrow(await this.close(tx, req, 'STALE', now, call, 'EFFECTIVE_VERSION_CHANGED'));
          }
        }
        try {
          if (handler) await handler.precheck(tx, req.action, req.targetId, req.payload as Record<string, unknown>, now);
          else await this.executor.precheck(tx, req.action as ApprovalAction, target, req.payload as Record<string, unknown>, now);
        } catch (e) {
          // Phase A3: a blocked lifecycle action reports its first explicit blocker as the stale reason.
          if (e instanceof PreconditionFailed) return new CommitThenThrow(await this.close(tx, req, 'STALE', now, call, e.staleReason ?? e.code));
          throw e;
        }

        await tx.adminApprovalRequest.update({
          where: { id: req.id },
          data: {
            status: 'APPROVED',
            version: { increment: 1 },
            checkerKind: 'STAFF',
            checkerStaffId: call.session.staffId,
            checkerSessionId: call.session.sessionId,
            decisionReason: reason,
            decisionDetails,
            decidedAt: now,
            executedAt: now,
            // A2-FAS: the checker's evidence, bound to the checker's consumed governance.approve grant (DB re-checks it).
            authzEvidence: this.evidence.seal(
              'admin_approval_requests',
              'U',
              req.id,
              {
                status: 'APPROVED',
                checkerKind: 'STAFF',
                checkerStaffId: call.session.staffId,
                checkerSessionId: call.session.sessionId,
                authorizationMode: req.authorizationMode,
                authorityKeyId: null,
                authoritySignatureHash: null,
                decidedAt: ts(now),
              },
              { checkerGrant },
            ),
          },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'STAFF_APPROVAL_APPROVED',
          targetType: req.targetType,
          targetId: req.targetId,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId,
          details: { approvalRequestId: req.id, action: req.action, checkerKind: 'STAFF', decisionMode: selfSingleActor ? 'SUPER_ADMIN_SINGLE_ACTOR' : 'MAKER_CHECKER' },
        });
        if (selfSingleActor) {
          await this.audit.record(tx, {
            actorKind: 'STAFF',
            actorStaffId: call.session.staffId,
            sessionId: call.session.sessionId,
            action: 'STAFF_APPROVAL_SELF_APPROVED',
            targetType: req.targetType,
            targetId: req.targetId,
            outcome: 'SUCCESS',
            requestId: call.meta.requestId,
            details: { approvalRequestId: req.id, action: req.action, decisionMode: 'SUPER_ADMIN_SINGLE_ACTOR' },
          });
        }
        const result = handler
          ? await handler.execute(tx, req, { staffId: call.session.staffId, sessionId: call.session.sessionId, requestId: call.meta.requestId }, now)
          : await this.executor.execute(tx, req, target, { kind: 'STAFF', staffId: call.session.staffId, sessionId: call.session.sessionId, requestId: call.meta.requestId }, now);
        await this.outbox.approvalDecided(tx, req, 'APPROVED', now);
        return tx.adminApprovalRequest.update({ where: { id: req.id }, data: { executionResult: result as Prisma.InputJsonValue } });
      });
    } catch (e) {
      if (denial) {
        const d = denial as { code: string; reasonCode: string };
        await this.audit.recordDenial({
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'STAFF_APPROVAL_DECISION_DENIED',
          targetType: 'admin_approval_request',
          targetId: id,
          outcome: 'DENIED',
          reasonCode: d.reasonCode,
          requestId: call.meta.requestId,
          details: { status: decision },
        });
      }
      asConflict(e);
    }
    if (outcome! instanceof CommitThenThrow) throw outcome.error;
    return this.view(outcome! as RequestRow, call.session.staffId);
  }

  /** Maker withdraws a pending request (If-Match = request version). No step-up: cancelling reduces risk. */
  async cancel(call: GovernanceCall, id: string, body: { reason?: unknown }): Promise<Record<string, unknown>> {
    const ifMatch = parseIfMatch(call.ifMatch);
    if (ifMatch === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the request version is required.');
    const reason = body.reason === undefined ? 'Withdrawn by the requester.' : requireReason(body.reason);
    const now = this.clock.now();
    const row = await this.prisma
      .$transaction(async (tx) => {
        await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
        const req = await this.lockRequest(tx, id);
        if (!req) throw notFound('The approval request');
        if (req.makerStaffId !== call.session.staffId) throw forbidden('Only the requester can cancel this request.');
        if (req.status !== 'PENDING') throw adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_NOT_PENDING, 'This request has already been closed.', { status: req.status });
        if (ifMatch !== req.version) throw resourceVersionStale(req.version);
        const closed = await tx.adminApprovalRequest.update({
          where: { id },
          data: { status: 'CANCELLED', version: { increment: 1 }, decidedAt: now, decisionReason: reason },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'STAFF_APPROVAL_CANCELLED',
          targetType: req.targetType,
          targetId: req.targetId,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId,
          details: { approvalRequestId: id, action: req.action },
        });
        return closed;
      })
      .catch(asConflict);
    return this.view(row, call.session.staffId);
  }

  /** Closes due PENDING requests as EXPIRED (lazy sweep before reads). */
  async expireDue(limit = 100): Promise<number> {
    const now = this.clock.now();
    const due = await this.prisma.adminApprovalRequest.findMany({ where: { status: 'PENDING', expiresAt: { lte: now } }, select: { id: true }, take: limit });
    let n = 0;
    for (const { id } of due) {
      await this.prisma
        .$transaction(async (tx) => {
          await advisoryXactLock(tx, GOVERNANCE_ADVISORY_LOCK);
          const req = await this.lockRequest(tx, id);
          if (req && req.status === 'PENDING' && req.expiresAt <= now) {
            await this.close(tx, req, 'EXPIRED', now, null, 'EXPIRED');
            n += 1;
          }
        })
        .catch(asConflict);
    }
    return n;
  }

  /** Moves a PENDING request to EXPIRED or STALE (committed) and returns the error to report. */
  private async close(tx: Tx, req: RequestRow, status: 'EXPIRED' | 'STALE', now: Date, call: GovernanceCall | null, staleReason: string): Promise<HttpException> {
    await tx.adminApprovalRequest.update({
      where: { id: req.id },
      data: { status, version: { increment: 1 }, decidedAt: now, decisionDetails: { staleReason } },
    });
    await this.audit.record(tx, {
      actorKind: call ? 'STAFF' : 'SYSTEM',
      actorStaffId: call?.session.staffId ?? null,
      sessionId: call?.session.sessionId ?? null,
      action: status === 'EXPIRED' ? 'STAFF_APPROVAL_EXPIRED' : 'STAFF_APPROVAL_STALE',
      targetType: req.targetType,
      targetId: req.targetId,
      outcome: 'SUCCESS',
      reasonCode: staleReason,
      requestId: call?.meta.requestId ?? null,
      details: { approvalRequestId: req.id, action: req.action, staleReason },
    });
    return status === 'EXPIRED'
      ? adminError(HttpStatus.CONFLICT, ADMIN_ERROR.APPROVAL_EXPIRED, 'This request expired. Ask the requester to submit it again.', { status: 'EXPIRED' })
      : adminError(HttpStatus.CONFLICT, ADMIN_ERROR.RESOURCE_VERSION_STALE, 'The target changed since this request was made. It was closed as stale; submit a new request.', {
          status: 'STALE',
          staleReason,
        });
  }

  async lockRequest(tx: Tx, id: string): Promise<RequestRow | null> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "admin_approval_requests" WHERE "id" = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) return null;
    return tx.adminApprovalRequest.findUnique({ where: { id } });
  }

  // ── Read ──────────────────────────────────────────────────────────────────

  async list(viewerId: string, q: { status?: string; action?: string; targetStaffId?: string; mine?: string; decisionMode?: string; page: number; pageSize: number }) {
    await this.expireDue();
    const where: Prisma.AdminApprovalRequestWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.action ? { action: q.action } : {}),
      ...(q.targetStaffId ? { targetStaffId: q.targetStaffId } : {}),
      ...(q.mine === 'made' ? { makerStaffId: viewerId } : {}),
      ...(q.mine === 'decided' ? { checkerStaffId: viewerId } : {}),
      // A2-IR recovery authorizations remain separate; the release-gated Super Admin mode is a third, explicit filter.
      ...(q.decisionMode === 'INDEPENDENT_AUTHORIZATION' ? { checkerKind: INDEPENDENT_RECOVERY.checkerKind } : {}),
      ...(q.decisionMode === 'SUPER_ADMIN_SINGLE_ACTOR' ? { authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR } : {}),
      ...(q.decisionMode === 'MAKER_CHECKER' ? {
        authorizationMode: SUPER_ADMIN_AUTHORIZATION_MODE.STANDARD,
        OR: [{ checkerKind: null }, { checkerKind: { not: INDEPENDENT_RECOVERY.checkerKind } }],
      } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.adminApprovalRequest.count({ where }),
      this.prisma.adminApprovalRequest.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    ]);
    const perms = await this.resolver.resolve(viewerId);
    const items = await Promise.all(rows.map((r) => this.view(r, viewerId, perms.permissions, perms.roles)));
    return { items, page: q.page, pageSize: q.pageSize, total };
  }

  async get(viewerId: string, id: string) {
    await this.expireDue();
    const row = await this.prisma.adminApprovalRequest.findUnique({ where: { id } });
    if (!row) throw notFound('The approval request');
    const history = await this.prisma.adminAuditEvent.findMany({
      where: {
        OR: [{ action: { startsWith: 'STAFF_' } }, { action: { in: [...(this.handlerFor(row.action)?.auditActions ?? [])] } }],
        details: { path: ['approvalRequestId'], equals: id },
      },
      orderBy: { sequence: 'asc' },
      select: { occurredAt: true, action: true, actorKind: true, actorStaffId: true, outcome: true, reasonCode: true },
      take: 50,
    });
    const permissions = await this.resolver.resolve(viewerId);
    const view = await this.view(row, viewerId, permissions.permissions, permissions.roles);
    const handler = this.handlerFor(row.action);
    if (handler?.reviewDetails) {
      const review = await handler.reviewDetails(this.prisma as unknown as Tx, row, viewerId, permissions.permissions);
      if (review) view.details = review;
      else {
        // No safe review = no approval offer. Existing reject/cancel policy is unchanged.
        const viewer = view.viewer as { canApprove: boolean; blockedReason: string | null };
        if (viewer.canApprove) {
          viewer.canApprove = false;
          viewer.blockedReason = 'INDEPENDENT_ACTOR_REQUIRED';
        }
      }
    }
    return {
      ...view,
      history: history.map((h) => ({ occurredAt: utc(h.occurredAt), action: h.action, actorKind: h.actorKind, actorStaffId: h.actorStaffId, outcome: h.outcome, reasonCode: h.reasonCode })),
    };
  }

  /** API representation. Never includes digests, idempotency keys, signatures or session ids. */
  async view(r: RequestRow, viewerId: string, viewerPermissions?: string[], viewerRoles?: string[]): Promise<Record<string, unknown>> {
    if (!viewerPermissions || !viewerRoles) {
      const p = await this.resolver.resolve(viewerId);
      viewerPermissions = p.permissions;
      viewerRoles = p.roles;
    }
    const names = await this.prisma.staffAccount.findMany({
      where: { id: { in: [r.makerStaffId, r.checkerStaffId, r.targetStaffId].filter((x): x is string => !!x) } },
      select: { id: true, displayName: true },
    });
    const name = (id: string | null) => (id ? (names.find((n) => n.id === id)?.displayName ?? null) : null);
    const payload = (r.payload ?? {}) as Record<string, unknown>;
    const status = r.status as ApprovalStatus;
    const independent = r.checkerKind === INDEPENDENT_RECOVERY.checkerKind;
    const selfSingleActor = isSuperAdminSingleActorRequest(r, viewerId, viewerRoles, this.config.superAdminFullAuthorityEnabled);
    const singleActorMode = r.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR;
    const decisionMode: DecisionMode = independent
      ? 'INDEPENDENT_AUTHORIZATION'
      : singleActorMode
        ? 'SUPER_ADMIN_SINGLE_ACTOR'
        : 'MAKER_CHECKER';
    let blockedReason: string | null = null;
    if (status !== 'PENDING') blockedReason = 'NOT_PENDING';
    else if (singleActorMode && !selfSingleActor) blockedReason = 'SUPER_ADMIN_SINGLE_ACTOR_REQUIRED';
    else if (r.makerStaffId === viewerId && !selfSingleActor) blockedReason = 'SELF_APPROVAL';
    else if (r.targetStaffId === viewerId) blockedReason = 'AFFECTED_PARTY';
    else if (!viewerPermissions.includes(r.checkerPermission)) blockedReason = 'MISSING_PERMISSION';
    // Phase A4/A5 (D-03): approve-only independence — the viewer may still reject.
    let approveBlock: string | null = null;
    if (blockedReason === null) {
      const h = this.handlers.get(r.action);
      if (h?.checkerBlock && (await h.checkerBlock(this.prisma as unknown as Tx, r, viewerId))) approveBlock = 'INDEPENDENT_ACTOR_REQUIRED';
    }
    let canApprove = blockedReason === null && approveBlock === null;
    if (canApprove && r.emergency) canApprove = false;
    const roleExpansion = r.action === 'ROLE_DEFINITION_CHANGE' && ((payload.added as string[] | undefined) ?? []).length > 0;
    const builtInSuperAdminRole = selfSingleActor && r.targetId === 'SUPER_ADMIN';
    if (canApprove && roleExpansion && viewerRoles.includes(r.targetId) && !builtInSuperAdminRole) canApprove = false;
    return {
      id: r.id,
      action: r.action,
      status,
      version: r.version,
      etag: `"${r.version}"`,
      emergency: r.emergency,
      authorizationMode: r.authorizationMode,
      authorizationPolicy: singleActorMode ? 'SA-FULL-AUTHORITY-V1' : null,
      // SA-FULL-AUTHORITY-V1 = the recorded, management-approved single-actor path for this active Super Admin;
      // A2-IR remains a separate recovery-only authorization path.
      decisionMode,
      authorizer: independent ? { kind: 'STAFF', staffId: r.makerStaffId, displayName: name(r.makerStaffId) } : null,
      target: {
        type: r.targetType,
        id: r.targetId,
        staffId: r.targetStaffId,
        displayName: r.targetStaffId ? name(r.targetStaffId) : (this.handlers.get(r.action)?.label?.(r) ?? null),
        version: r.targetVersion,
      },
      maker: r.makerKind === 'STAFF' ? { kind: 'STAFF', staffId: r.makerStaffId, displayName: name(r.makerStaffId) } : { kind: 'RECOVERY_AUTHORITY', authorityId: r.makerAuthorityKeyId },
      checker:
        r.checkerKind === 'STAFF'
          ? { kind: 'STAFF', staffId: r.checkerStaffId, displayName: name(r.checkerStaffId) }
          : r.checkerKind === 'RECOVERY_AUTHORITY'
            ? { kind: 'RECOVERY_AUTHORITY', authorityId: r.authorityKeyId }
            : null,
      requiredMakerPermission: r.makerPermission,
      requiredCheckerPermission: r.checkerPermission,
      reason: r.reason,
      decisionReason: r.decisionReason,
      staleReason: status === 'STALE' ? (((r.decisionDetails ?? {}) as Record<string, unknown>).staleReason ?? null) : null,
      details: safePayload(r.action, payload),
      authorityNotBefore: r.authorityNotBefore ? utc(r.authorityNotBefore) : null,
      createdAt: utc(r.createdAt),
      expiresAt: utc(r.expiresAt),
      decidedAt: r.decidedAt ? utc(r.decidedAt) : null,
      executedAt: r.executedAt ? utc(r.executedAt) : null,
      executionResult: r.executionResult ?? null,
      viewer: {
        canApprove,
        canReject: blockedReason === null,
        canCancel: status === 'PENDING' && r.makerStaffId === viewerId,
        blockedReason: blockedReason ?? approveBlock ?? (r.emergency && status === 'PENDING' ? 'EMERGENCY_AUTHORITY_REQUIRED' : canApprove ? null : 'ROLE_CO_BENEFICIARY'),
        stepUp: {
          approve: { operation: GOVERNANCE_STEP_UP.approve, targetType: 'admin_approval_request', targetId: r.id, targetVersion: r.version },
          reject: { operation: GOVERNANCE_STEP_UP.reject, targetType: 'admin_approval_request', targetId: r.id, targetVersion: r.version },
        },
      },
    };
  }
}

/** Fields of the stored payload that are safe to show (no digests; identity references are free text ≤120). */
export function safePayload(action: string, p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of [
    'email',
    'displayName',
    'roleKeys',
    'roleKey',
    'permissions',
    'added',
    'removed',
    // A4/A5 operational closeout: the effective version the diff was computed against and the binding the maker sent.
    'baseVersion',
    'expectedEffectiveVersion',
    'effectiveVersionBinding',
    'recoveryAuthorizationId',
    'identityVerification',
    // Phase A3 (masked / reference values only; never a full account number)
    'accountReference',
    'ownerKind',
    'change',
    'fromStatus',
    'toStatus',
    'reasonCode',
    'previousDisplayName',
    'bankName',
    'accountNumberMasked',
    'source',
    'resolution',
    'linkAccountReference',
    'subjectKind',
    // Phase A4/A5 (references, codes, integer minor-unit strings and masked values only; never a raw bank reference,
    // digest, account number or evidence document)
    'productReference',
    'productName',
    'solutionCode',
    'productTermVersionId',
    'termVersion',
    'terms',
    'investmentReference',
    'transactionReference',
    'transactionType',
    'amountMinor',
    'currency',
    'outcome',
    'failureCode',
    'settlementMethod',
    'settlementReferenceMasked',
    'valueDate',
    'evidenceReference',
    'bankRecordId',
    'bankRecordVersion',
    'statementLineId',
    'statementReference',
    'lineNo',
    'matchTransactionReference',
    'resolutionCode',
    'dueDate',
    'principalMinor',
    'expectedReturnMinor',
    'calculationPolicyCode',
    'lines',
    'journalLines',
    'reservationId',
    // 0.4.0 redemption / rollover (server-quoted integer minor-unit strings, codes, dates; consent reference only)
    'quoteHash',
    'redemptionType',
    'daysElapsed',
    'outstandingBeforeMinor',
    'outstandingAfterMinor',
    'accruedInterestMinor',
    'penaltyBps',
    'penaltyMinor',
    'whtPolicyCode',
    'whtRateBps',
    'taxableInterestMinor',
    'taxWithheldMinor',
    'netPayableMinor',
    'option',
    'targetTermVersionId',
    'consent',
    'sourcePrincipalMinor',
    'grossInterestMinor',
    'newPrincipalMinor',
    'cashCreditMinor',
    'newMaturityDate',
    // 0.5.0 periodic interest, custom partial rollover, three-person flag (integer minor-unit strings, dates, codes only)
    'periodId',
    'sequence',
    'periodStart',
    'periodEnd',
    'cumulativeGrossMinor',
    'priorGrossMinor',
    'cumulativeTaxMinor',
    'priorTaxMinor',
    'netInterestMinor',
    'rolloverPrincipalMinor',
    'periodicInterestPaidMinor',
    'periodicTaxPaidMinor',
    'remainingInterestMinor',
    'remainingTaxMinor',
    'requiresIndependentVerification',
    // A4/A5 operational closeout — WHT remittance batch (references, hashes of the pinned schedule and masked values only;
    // the reference digests are never shown)
    'batchReference',
    'authorityCode',
    'allocationCount',
    'scheduleHash',
    'clearingAccountCode',
    'referenceMasked',
    'journalId',
  ]) {
    if (p[k] !== undefined) out[k] = p[k];
  }
  return { action, ...out };
}
