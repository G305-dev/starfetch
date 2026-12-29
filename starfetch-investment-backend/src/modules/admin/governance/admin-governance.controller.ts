import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  SetMetadata,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { ADMIN_HEADERS } from '../admin.constants';
import { RequestMeta } from '../auth/services/staff-auth.service';
import { StaffStepUpService } from '../auth/services/staff-step-up.service';
import { AdminConfigService } from '../config/admin-config.service';
import { AdminAuthorizationGuard, AdminCsrfGuard, StaffCredentialGuard } from '../core/admin-access.guards';
import { AdminCredential, AdminCsrf, RequirePermission, StaffSelfService } from '../core/admin-decorators';
import { forbidden, governanceUnavailable, notFound, validationFailed } from '../core/admin-errors';
import { AdminExceptionsFilter, AdminNoStoreInterceptor } from '../core/admin-http';
import { AdminRequest } from '../core/admin-request';
import { AdminServiceAuthGuard } from '../core/service-auth.guard';
import { PermissionResolver } from '../rbac/permission.resolver';
import { BLOCKERS } from '../a4a5/a4a5.constants';
import { ApprovalService, GovernanceCall } from './approval.service';
import { GovernanceExecutor, isRoleKey } from './governance-executor';
import { APPROVAL_ACTION_NAMES, APPROVAL_ACTIONS, APPROVAL_STATUSES, ApprovalAction, DECISION_MODES, GOVERNANCE_STEP_UP, INDEPENDENT_RECOVERY } from './governance.constants';
import { independentAuthorizerGap } from './independent-recovery';
import { isSuperAdminSingleActorRequest, SUPER_ADMIN_AUTHORIZATION_MODE } from './super-admin-authority';
import { SecurityMonitorService } from './security-monitor.service';
import { page, StaffGovernanceService } from './staff-governance.service';

const GOVERNANCE_ALWAYS = 'admin:governance-always';
/** The capabilities route answers even while the governance feature is off (so the UI can say "unavailable"). */
const GovernanceAlwaysAvailable = () => SetMetadata(GOVERNANCE_ALWAYS, true);

/**
 * A2-12 feature gate. Runs after service auth, credential and CSRF (a disabled admin API is still the generic 404,
 * an unauthenticated caller still 401) and before authorization, so "unavailable" dominates "denied".
 */
@Injectable()
export class GovernanceFeatureGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: AdminConfigService,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>(GOVERNANCE_ALWAYS, [ctx.getHandler(), ctx.getClass()])) return true;
    if (!this.config.governanceEnabled) throw governanceUnavailable();
    return true;
  }
}

function header(req: AdminRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

function meta(req: AdminRequest): RequestMeta {
  return { clientIp: req.adminService!.clientIp, requestId: req.requestId };
}

function call(req: AdminRequest): GovernanceCall {
  return {
    session: req.adminSession!,
    meta: meta(req),
    contentSha256: req.adminService!.contentSha256,
    stepUp: header(req, ADMIN_HEADERS.stepUp),
    ifMatch: header(req, ADMIN_HEADERS.ifMatch),
    idempotencyKey: header(req, ADMIN_HEADERS.idempotencyKey),
  };
}

/** Query values: a single string or absent (repeated parameters are a validation error). */
function q1(q: Record<string, unknown>, name: string): string | undefined {
  const v = q[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw validationFailed(`${name} must be given once.`);
  return v;
}

function body(b: unknown): Record<string, unknown> {
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

/**
 * Phase A2 staff governance surface (A2 §2, §4, §5, §6): staff directory and records, role/permission catalogue,
 * maker-checker requests, the Approval Center and security monitoring. Every mutation is a maker-checker REQUEST;
 * nothing changes a staff member's security state until an independent checker approves it.
 *
 * Guard order (fixed): service auth (404 on any failure) → session → CSRF → governance feature flag → authorization.
 */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, GovernanceFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminGovernanceController {
  private readonly executor = new GovernanceExecutor({ record: async () => undefined });

  constructor(
    private readonly staff: StaffGovernanceService,
    private readonly approvals: ApprovalService,
    private readonly monitor: SecurityMonitorService,
    private readonly stepUp: StaffStepUpService,
    private readonly resolver: PermissionResolver,
    private readonly config: AdminConfigService,
    private readonly prisma: PrismaService,
  ) {}

  // ── Capabilities (UI availability) ─────────────────────────────────────

  @Get('governance/capabilities')
  @StaffSelfService()
  @GovernanceAlwaysAvailable()
  async capabilities(@Req() req: AdminRequest) {
    const staffId = req.adminSession!.staffId;
    const [resolved, me] = await Promise.all([
      this.resolver.resolve(staffId),
      this.prisma.staffAccount.findUnique({ where: { id: staffId }, select: { id: true, email: true, displayName: true, status: true } }),
    ]);
    const can = (p: string) => resolved.permissions.includes(p);
    // 0.4.0 (Emmanuel finding 4): feature state with its dependencies, and collection-level direct actions (no target yet).
    const state = (on: boolean) => (on ? 'ENABLED' : 'UNAVAILABLE');
    const features = {
      GOVERNANCE: { state: state(this.config.governanceEnabled), dependsOn: [] as string[] },
      INVESTOR_ACCOUNTS: { state: state(this.config.governanceEnabled && this.config.investorAccountsEnabled), dependsOn: ['GOVERNANCE'] },
      PRODUCTS_INVESTMENTS: { state: state(this.config.productsInvestmentsEnabled || this.config.a4a5ReadOnlyEnabled), dependsOn: ['GOVERNANCE', 'INVESTOR_ACCOUNTS'] },
      FINANCIAL_LEDGER: { state: state(this.config.financialLedgerEnabled || this.config.a4a5ReadOnlyEnabled), dependsOn: ['GOVERNANCE', 'INVESTOR_ACCOUNTS'] },
      // Funding verification, booking, maturity settlement, redemption and rollover post to the ledger: both flags.
      INVESTMENT_LIFECYCLE: { state: state(this.config.productsInvestmentsEnabled && this.config.financialLedgerEnabled), dependsOn: ['PRODUCTS_INVESTMENTS', 'FINANCIAL_LEDGER'] },
    };
    const direct = (o: { feature: keyof typeof features; permission: string; completesWith?: keyof typeof features }) => {
      // Feature state describes the surface (which may be read-only). Direct action
      // authority always uses the FULL write gate, never the inspection feature.
      const enabled = o.feature === 'PRODUCTS_INVESTMENTS' ? this.config.productsInvestmentsEnabled
        : o.feature === 'FINANCIAL_LEDGER' ? this.config.financialLedgerEnabled : false;
      const allowed = can(o.permission);
      const completes = o.completesWith ? features[o.completesWith].state === 'ENABLED' : true;
      return {
        state: !enabled ? 'UNAVAILABLE' : !allowed ? 'DENIED' : 'AVAILABLE',
        available: enabled && allowed,
        requiredPermission: o.permission,
        hasPermission: allowed,
        feature: o.feature,
        featureState: features[o.feature].state,
        blockers: enabled ? [] : [BLOCKERS.FEATURE_DEPENDENCY_UNAVAILABLE],
        // A draft can be prepared, but its lifecycle cannot finish while this dependency is off.
        completionDependsOn: o.completesWith ?? null,
        completionAvailable: completes,
        requiresStepUp: false,
        requiresIdempotencyKey: true,
      };
    };
    return {
      viewer: me
        ? { staffId: me.id, email: me.email, displayName: me.displayName, status: me.status, roles: [...resolved.roles] }
        : { staffId, email: null, displayName: null, status: null, roles: [...resolved.roles] },
      features,
      directActions: {
        PRODUCT_DRAFT_CREATE: direct({ feature: 'PRODUCTS_INVESTMENTS', permission: 'products.draft' }),
        INVESTMENT_PREPARE: direct({ feature: 'PRODUCTS_INVESTMENTS', permission: 'investments.prepare', completesWith: 'INVESTMENT_LIFECYCLE' }),
        TRANSACTION_PREPARE: direct({ feature: 'FINANCIAL_LEDGER', permission: 'transactions.prepare' }),
        STATEMENT_IMPORT: direct({ feature: 'FINANCIAL_LEDGER', permission: 'finance.statement-import' }),
      },
      governance: this.config.governanceEnabled ? 'ENABLED' : 'UNAVAILABLE',
      emergencyRecovery: this.config.recoveryAuthority.state === 'enabled' ? 'ENABLED' : 'DISABLED',
      credentialDelivery: 'OPERATOR_CLI',
      // A2-IR: whether THIS viewer may independently authorize the recovery of another restricted account.
      independentRecoveryAuthorization: (() => {
        const gap = independentAuthorizerGap(resolved);
        return {
          allowed: gap === null,
          reason: gap,
          decisionMode: INDEPENDENT_RECOVERY.decisionMode,
          requiredRole: INDEPENDENT_RECOVERY.role,
          requiredPermissions: [...INDEPENDENT_RECOVERY.permissions],
          stepUpOperation: GOVERNANCE_STEP_UP.recoveryAuthorize,
        };
      })(),
      // Phase A3 adds the investor/account/bank-detail/portfolio families (same allowlist idea: only governed families).
      permissions: resolved.permissions.filter(
        (p) =>
          p.startsWith('staff.') ||
          p.startsWith('approvals.') ||
          p === 'security.monitor.read' ||
          p === 'audit.read' ||
          p === 'investors.read' ||
          p.startsWith('investors.deactivate.') ||
          p.startsWith('accounts.') ||
          p.startsWith('bank-details.') ||
          p === 'portfolios.read' ||
          // Phase A4/A5 families
          p.startsWith('products.') ||
          p.startsWith('investments.') ||
          p.startsWith('maturities.') ||
          p.startsWith('transactions.') ||
          p.startsWith('finance.'),
      ),
      actions: Object.fromEntries([
        ...APPROVAL_ACTION_NAMES.map((a) => [a, { request: can(APPROVAL_ACTIONS[a].maker), decide: can(APPROVAL_ACTIONS[a].checker), makerPermission: APPROVAL_ACTIONS[a].maker, checkerPermission: APPROVAL_ACTIONS[a].checker }]),
        // Phase A3 handler-owned actions: also report whether the owning feature is enabled.
        ...this.approvals.handlerActions().map((a) => {
          const h = this.approvals.handlerFor(a)!;
          const spec = h.spec(a);
          const available = h.enabled ? h.enabled() : true;
          return [a, { request: available && can(spec.maker), decide: available && can(spec.checker), makerPermission: spec.maker, checkerPermission: spec.checker, feature: available ? 'ENABLED' : 'UNAVAILABLE' }];
        }),
      ]),
    };
  }

  // ── Governance step-up (A2-11) ──────────────────────────────────────────

  /**
   * Starts a step-up bound to a governance operation. Verify with POST /admin/auth/step-up/verify, then send the
   * returned token as X-SF-Step-Up on the protected request (same body bytes as `payloadHash`).
   */
  @Post('governance/step-up')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @StaffSelfService()
  async startStepUp(@Req() req: AdminRequest, @Body() raw: unknown) {
    const b = body(raw);
    const s = req.adminSession!;
    const operation = typeof b.operation === 'string' ? b.operation : '';
    const targetType = typeof b.targetType === 'string' ? b.targetType : '';
    const targetId = typeof b.targetId === 'string' ? b.targetId : '';
    const targetVersion = b.targetVersion;
    const payloadHash = typeof b.payloadHash === 'string' ? b.payloadHash : '';
    if (!Number.isInteger(targetVersion) || (targetVersion as number) < 0 || !/^[0-9a-f]{64}$/.test(payloadHash) || targetId.length < 1 || targetId.length > 80) {
      throw validationFailed('operation, targetType, targetId, targetVersion (integer ≥ 0) and payloadHash (hex SHA-256) are required.');
    }
    const resolved = await this.resolver.resolve(s.staffId);
    const perms = resolved.permissions;
    let resolveVersion: (tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0]) => Promise<number | null>;
    if (operation === GOVERNANCE_STEP_UP.approve || operation === GOVERNANCE_STEP_UP.reject) {
      if (targetType !== 'admin_approval_request') throw validationFailed('Step-up target is not valid for this operation.');
      const r = await this.prisma.adminApprovalRequest.findUnique({ where: { id: targetId }, select: { checkerPermission: true, makerStaffId: true, targetStaffId: true, status: true, authorizationMode: true } }).catch(() => null);
      if (!r) throw notFound('The approval request');
      const singleActor = isSuperAdminSingleActorRequest(r, s.staffId, resolved.roles, this.config.superAdminFullAuthorityEnabled);
      const actorMismatch = r.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && !singleActor;
      const selfBlocked = r.makerStaffId === s.staffId && !singleActor;
      if (actorMismatch || selfBlocked || r.targetStaffId === s.staffId || !perms.includes(r.checkerPermission)) throw forbidden('You cannot decide this request.');
      resolveVersion = async (tx) => (await tx.adminApprovalRequest.findUnique({ where: { id: targetId }, select: { version: true } }))?.version ?? null;
    } else if (operation === GOVERNANCE_STEP_UP.recoveryAuthorize) {
      // A2-IR: bound to the restricted staff account (never your own); only an eligible independent authorizer.
      if (targetType !== 'staff_account' || !/^[0-9a-f-]{36}$/i.test(targetId) || targetId === s.staffId) throw validationFailed('Step-up target is not valid for this operation.');
      if (independentAuthorizerGap(await this.resolver.resolve(s.staffId)) !== null) throw forbidden('You cannot authorize a recovery.');
      resolveVersion = async (tx) => (await tx.staffAccount.findUnique({ where: { id: targetId }, select: { version: true } }))?.version ?? null;
    } else if (this.approvals.stepUpOperation(operation)) {
      // Phase A3: a direct operation of a feature module (bank-detail verification), bound to its target and version.
      const op = this.approvals.stepUpOperation(operation)!;
      op.assertEnabled();
      if (targetType !== op.targetType || !/^[0-9a-f-]{36}$/i.test(targetId)) throw validationFailed('Step-up target is not valid for this operation.');
      if (!perms.includes(op.permission)) throw forbidden();
      resolveVersion = async (tx) => op.version(tx, targetId);
    } else if (operation.startsWith('governance.request.') && this.approvals.handlerFor(operation.slice('governance.request.'.length))) {
      // Phase A3: a maker request for a handler-owned target (investor, investment account, quarantine record).
      const action = operation.slice('governance.request.'.length);
      const handler = this.approvals.handlerFor(action)!;
      handler.assertEnabled();
      const spec = handler.spec(action);
      // A4/A5: a handler may declare its exact target-id format (LEDGER_ADJUSTMENT: an existing ISO currency code such as
      // NGN); otherwise a UUID is required exactly as before. handler.lock() below still returns null for an unknown id.
      const idOk = handler.validTargetId ? handler.validTargetId(action, targetId) : /^[0-9a-f-]{36}$/i.test(targetId);
      if (targetType !== spec.targetType || !idOk) throw validationFailed('Step-up target is not valid for this operation.');
      if (!perms.includes(spec.maker)) throw forbidden();
      resolveVersion = async (tx) => handler.lock(tx, action, targetId);
    } else {
      const action = operation.startsWith('governance.request.') ? (operation.slice('governance.request.'.length) as ApprovalAction) : null;
      if (!action || !APPROVAL_ACTIONS[action]) throw validationFailed('Unknown governance operation.');
      if (!perms.includes(APPROVAL_ACTIONS[action].maker)) throw forbidden();
      if (action === 'STAFF_INVITE') {
        if (targetType !== 'staff_directory' || targetId !== 'invite') throw validationFailed('Step-up target is not valid for this operation.');
        resolveVersion = async () => 0;
      } else if (action === 'ROLE_DEFINITION_CHANGE') {
        if (targetType !== 'staff_role' || !isRoleKey(targetId)) throw validationFailed('Step-up target is not valid for this operation.');
        resolveVersion = async (tx) => this.executor.latestRoleVersion(tx, targetId);
      } else {
        if (targetType !== 'staff_account' || !/^[0-9a-f-]{36}$/i.test(targetId) || targetId === s.staffId) throw validationFailed('Step-up target is not valid for this operation.');
        resolveVersion = async (tx) => (await tx.staffAccount.findUnique({ where: { id: targetId }, select: { version: true } }))?.version ?? null;
      }
    }
    return this.stepUp.start(s, { operation, targetType, targetId, targetVersion: targetVersion as number, payloadHash }, meta(req), resolveVersion);
  }

  // ── Staff directory & records ───────────────────────────────────────────

  @Get('staff')
  @RequirePermission('staff.read')
  directory(@Query() q: Record<string, unknown>) {
    return this.staff.directory({ search: q1(q, 'search'), status: q1(q, 'status'), role: q1(q, 'role'), page: q1(q, 'page'), pageSize: q1(q, 'pageSize') });
  }

  @Get('staff/:staffId')
  @RequirePermission('staff.read')
  details(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) staffId: string) {
    return this.staff.details(req.adminSession!.staffId, staffId);
  }

  @Get('staff/:staffId/sessions')
  @RequirePermission('staff.sessions.read')
  sessions(@Param('staffId', new ParseUUIDPipe()) staffId: string, @Query() q: Record<string, unknown>) {
    return this.staff.sessions(staffId, { page: q1(q, 'page'), pageSize: q1(q, 'pageSize') });
  }

  @Get('staff/:staffId/history')
  @RequirePermission('staff.read')
  history(@Param('staffId', new ParseUUIDPipe()) staffId: string, @Query() q: Record<string, unknown>) {
    return this.staff.history(staffId, { page: q1(q, 'page'), pageSize: q1(q, 'pageSize') });
  }

  @Get('staff/:staffId/effective-permissions')
  @RequirePermission('staff.read')
  effective(@Param('staffId', new ParseUUIDPipe()) staffId: string) {
    return this.staff.effectivePermissions(staffId);
  }

  // ── Staff maker requests (each creates a PENDING approval request) ──────

  @Post('staff/invitations')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.invite')
  invite(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.approvals.create(call(req), this.staff.inviteDraft(body(b)));
  }

  @Post('staff/:staffId/invitation/reissue')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.invite')
  reissue(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_INVITATION_REISSUE', id, b);
  }

  @Post('staff/:staffId/invitation/revoke')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.invite')
  revokeInvitation(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_INVITATION_REVOKE', id, b);
  }

  @Post('staff/:staffId/suspend')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.suspend.request')
  suspend(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_SUSPEND', id, b);
  }

  @Post('staff/:staffId/reinstate')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.reinstate.request')
  reinstate(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_REINSTATE', id, b);
  }

  @Post('staff/:staffId/offboard')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.offboard.request')
  offboard(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_OFFBOARD', id, b);
  }

  @Post('staff/:staffId/sessions/revoke')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.sessions.revoke.request')
  revokeSessions(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_SESSIONS_REVOKE', id, b);
  }

  @Post('staff/:staffId/mfa-reset')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.mfa.reset.request')
  mfaReset(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_MFA_RESET', id, b);
  }

  @Post('staff/:staffId/recovery-review')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.mfa.reset.request')
  async recoveryReview(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    this.notSelf(req, id);
    return this.approvals.create(call(req), await this.staff.recoveryDraft(req.adminSession!.staffId, id, body(b)));
  }

  /**
   * A2-IR: independent recovery authorization by ONE eligible Super Admin (no checker). Executes immediately (200, not
   * 202): the account's credentials are invalidated and a RECOVERY credential ticket is opened for the operator CLI.
   * Needs Idempotency-Key, If-Match = the staff member's version and a step-up for governance.recovery.authorize.
   */
  @Post('staff/:staffId/recovery-authorization')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('staff.mfa.reset.approve')
  recoveryAuthorization(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    this.notSelf(req, id);
    return this.approvals.authorizeRecovery(call(req), id, this.staff.recoveryAuthorizationInput(body(b)));
  }

  @Post('staff/:staffId/roles/grant')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.role.assign.request')
  grantRole(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_ROLE_GRANT', id, b);
  }

  @Post('staff/:staffId/roles/revoke')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.role.assign.request')
  revokeRole(@Req() req: AdminRequest, @Param('staffId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.staffRequest(req, 'STAFF_ROLE_REVOKE', id, b);
  }

  private notSelf(req: AdminRequest, staffId: string) {
    // Self-requests are refused up front (auditable 403; the DB CHECK is the backstop).
    if (staffId === req.adminSession!.staffId) throw forbidden('You cannot request governance changes to your own account.', { reason: 'OWN_ACCOUNT' });
  }

  private staffRequest(req: AdminRequest, action: ApprovalAction, staffId: string, b: unknown) {
    this.notSelf(req, staffId);
    return this.approvals.create(call(req), this.staff.staffDraft(action, staffId, body(b)));
  }

  // ── Roles & permissions ────────────────────────────────────────────────

  @Get('roles')
  @RequirePermission('staff.read')
  roles() {
    return this.staff.roles();
  }

  @Get('roles/:roleKey')
  @RequirePermission('staff.read')
  role(@Param('roleKey') roleKey: string) {
    return this.staff.role(roleKey);
  }

  @Post('roles/:roleKey/definition-changes')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('staff.role.assign.request')
  async changeRole(@Req() req: AdminRequest, @Param('roleKey') roleKey: string, @Body() b: unknown) {
    return this.approvals.create(call(req), await this.staff.roleDefinitionDraft(roleKey, body(b)));
  }

  @Get('permissions')
  @RequirePermission('staff.read')
  permissions() {
    return this.staff.permissions();
  }

  // ── Approval Center ────────────────────────────────────────────────────

  @Get('approvals')
  @RequirePermission('approvals.read')
  list(@Req() req: AdminRequest, @Query() q: Record<string, unknown>) {
    const status = q1(q, 'status');
    const action = q1(q, 'action');
    const targetStaffId = q1(q, 'targetStaffId');
    const mine = q1(q, 'mine');
    const decisionMode = q1(q, 'decisionMode');
    if (status && !(APPROVAL_STATUSES as readonly string[]).includes(status)) throw validationFailed('Unknown status filter.');
    if (action && !(APPROVAL_ACTION_NAMES as readonly string[]).includes(action) && !this.approvals.handlerFor(action)) throw validationFailed('Unknown action filter.');
    if (targetStaffId && !/^[0-9a-f-]{36}$/i.test(targetStaffId)) throw validationFailed('targetStaffId must be a UUID.');
    if (mine && mine !== 'made' && mine !== 'decided') throw validationFailed('mine must be made or decided.');
    if (decisionMode && !(DECISION_MODES as readonly string[]).includes(decisionMode)) throw validationFailed('decisionMode must be MAKER_CHECKER or INDEPENDENT_AUTHORIZATION.');
    return this.approvals.list(req.adminSession!.staffId, { status, action, targetStaffId, mine, decisionMode, ...page({ page: q1(q, 'page'), pageSize: q1(q, 'pageSize') }) });
  }

  @Get('approvals/:id')
  @RequirePermission('approvals.read')
  get(@Req() req: AdminRequest, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.approvals.get(req.adminSession!.staffId, id);
  }

  @Post('approvals/:id/approve')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('approvals.read')
  approve(@Req() req: AdminRequest, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    const x = body(b);
    return this.approvals.decide(call(req), id, 'APPROVE', { reason: x.reason, identityVerified: x.identityVerified });
  }

  @Post('approvals/:id/reject')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('approvals.read')
  reject(@Req() req: AdminRequest, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.approvals.decide(call(req), id, 'REJECT', { reason: body(b).reason });
  }

  @Post('approvals/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('approvals.read')
  cancel(@Req() req: AdminRequest, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.approvals.cancel(call(req), id, { reason: body(b).reason });
  }

  // ── Security monitoring ────────────────────────────────────────────────

  @Get('security/events')
  @RequirePermission('security.monitor.read')
  events(@Query() q: Record<string, unknown>) {
    return this.monitor.events({
      category: q1(q, 'category'),
      outcome: q1(q, 'outcome'),
      staffId: q1(q, 'staffId'),
      from: q1(q, 'from'),
      to: q1(q, 'to'),
      page: q1(q, 'page'),
      pageSize: q1(q, 'pageSize'),
    });
  }

  @Get('security/summary')
  @RequirePermission('security.monitor.read')
  summary() {
    return this.monitor.summary();
  }
}
