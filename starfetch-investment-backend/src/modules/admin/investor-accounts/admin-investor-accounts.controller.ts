import { Body, CanActivate, Controller, Get, HttpCode, HttpStatus, Injectable, Param, ParseUUIDPipe, Post, Query, Req, UseFilters, UseGuards, UseInterceptors } from '@nestjs/common';
import { ADMIN_HEADERS } from '../admin.constants';
import { AdminConfigService } from '../config/admin-config.service';
import { AdminAuthorizationGuard, AdminCsrfGuard, StaffCredentialGuard } from '../core/admin-access.guards';
import { AdminCredential, AdminCsrf, RequirePermission } from '../core/admin-decorators';
import { governanceUnavailable, validationFailed } from '../core/admin-errors';
import { AdminExceptionsFilter, AdminNoStoreInterceptor } from '../core/admin-http';
import { AdminRequest } from '../core/admin-request';
import { AdminServiceAuthGuard } from '../core/service-auth.guard';
import { GovernanceCall } from '../governance/approval.service';
import { InvestorAccountsService } from './investor-accounts.service';

/**
 * Phase A3 feature gate (ADMIN_INVESTOR_ACCOUNTS_ENABLED=approved-v1, which also needs the A2 governance flag because
 * every decision runs through the Approval Center). Runs after service auth, credential and CSRF, before
 * authorization, so "unavailable" dominates "denied" and a disabled admin API stays the generic 404.
 */
@Injectable()
export class InvestorAccountsFeatureGuard implements CanActivate {
  constructor(private readonly config: AdminConfigService) {}

  canActivate(): boolean {
    if (!this.config.governanceEnabled || !this.config.investorAccountsEnabled) throw governanceUnavailable('INVESTOR_ACCOUNTS');
    return true;
  }
}

function header(req: AdminRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

function call(req: AdminRequest): GovernanceCall {
  return {
    session: req.adminSession!,
    meta: { clientIp: req.adminService!.clientIp, requestId: req.requestId },
    contentSha256: req.adminService!.contentSha256,
    stepUp: header(req, ADMIN_HEADERS.stepUp),
    ifMatch: header(req, ADMIN_HEADERS.ifMatch),
    idempotencyKey: header(req, ADMIN_HEADERS.idempotencyKey),
  };
}

/** Query values: a single string or absent; unknown parameters are rejected. */
function query(q: Record<string, unknown>, allowed: readonly string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(q)) {
    if (!allowed.includes(k)) throw validationFailed(`Unknown query parameter ${k}.`);
    if (typeof v !== 'string') throw validationFailed(`${k} must be given once.`);
    out[k] = v;
  }
  return out;
}

function body(b: unknown): Record<string, unknown> {
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
}

/**
 * Phase A3 — Investor & Account Management and read-only Portfolio Management.
 *
 * Mutations are maker REQUESTS (202 + the approval request); decisions happen only in the Approval Center
 * (POST /admin/approvals/{id}/approve|reject). The one direct action is the independent manual bank-detail
 * verification. Guard order (fixed): service auth → session → CSRF → A3 feature flag → authorization.
 */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, InvestorAccountsFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminInvestorAccountsController {
  constructor(private readonly svc: InvestorAccountsService) {}

  // ── Investors ──────────────────────────────────────────────────────────

  @Get('investors')
  @RequirePermission('investors.read')
  investors(@Query() q: Record<string, unknown>) {
    return this.svc.listInvestors(query(q, ['page', 'pageSize', 'q', 'accountType', 'jointMember', 'accountStatus', 'kycStatus', 'deactivated']));
  }

  @Get('investors/:investorId')
  @RequirePermission('investors.read')
  investor(@Req() req: AdminRequest, @Param('investorId', new ParseUUIDPipe()) id: string) {
    return this.svc.getInvestor(req.adminSession!.staffId, id);
  }

  @Post('investors/:investorId/deactivation-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('investors.deactivate.request')
  deactivate(@Req() req: AdminRequest, @Param('investorId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.svc.requestDeactivation(call(req), id, body(b));
  }

  // ── Accounts ───────────────────────────────────────────────────────────

  @Get('accounts/:accountId')
  @RequirePermission('accounts.read')
  account(@Req() req: AdminRequest, @Param('accountId', new ParseUUIDPipe()) id: string) {
    return this.svc.getAccount(req.adminSession!.staffId, id);
  }

  @Post('accounts/:accountId/activation-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('accounts.activate.request')
  activate(@Req() req: AdminRequest, @Param('accountId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.svc.requestActivation(call(req), id, body(b));
  }

  /** change = UPDATE (accounts.update.request) | SUSPEND (accounts.suspend.request) | CLOSE (accounts.close.request). */
  @Post('accounts/:accountId/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('accounts.read')
  change(@Req() req: AdminRequest, @Param('accountId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.svc.requestChange(call(req), id, body(b));
  }

  // ── Bank details ───────────────────────────────────────────────────────

  @Get('accounts/:accountId/bank-details')
  @RequirePermission('bank-details.read')
  bankDetails(@Req() req: AdminRequest, @Param('accountId', new ParseUUIDPipe()) id: string) {
    return this.svc.getBankDetails(req.adminSession!.staffId, id);
  }

  @Post('accounts/:accountId/bank-details/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('bank-details.change.request')
  bankChange(@Req() req: AdminRequest, @Param('accountId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.svc.requestBankChange(call(req), id, body(b));
  }

  @Post('bank-details/:bankDetailsId/verification')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('bank-details.verify')
  verify(@Req() req: AdminRequest, @Param('bankDetailsId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.svc.verifyBankDetails(call(req), id, body(b));
  }

  // ── Account quarantine (backfill reconciliation) ───────────────────────

  @Get('account-quarantine')
  @RequirePermission('accounts.read')
  quarantine(@Req() req: AdminRequest, @Query() q: Record<string, unknown>) {
    return this.svc.listQuarantine(req.adminSession!.staffId, query(q, ['page', 'pageSize', 'status']));
  }

  @Post('account-quarantine/:quarantineId/resolution-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('accounts.update.request')
  resolve(@Req() req: AdminRequest, @Param('quarantineId', new ParseUUIDPipe()) id: string, @Body() b: unknown) {
    return this.svc.requestQuarantineResolution(call(req), id, body(b));
  }

  // ── Portfolios (read-only) ─────────────────────────────────────────────

  @Get('portfolios')
  @RequirePermission('portfolios.read')
  portfolios(@Query() q: Record<string, unknown>) {
    return this.svc.listPortfolios(query(q, ['page', 'pageSize', 'accountId', 'investorId', 'linked', 'accountReference']));
  }

  @Get('portfolios/:portfolioId')
  @RequirePermission('portfolios.read')
  portfolio(@Req() req: AdminRequest, @Param('portfolioId', new ParseUUIDPipe()) id: string, @Query() q: Record<string, unknown>) {
    return this.svc.getPortfolio(req.adminSession!.staffId, id, query(q, ['page', 'pageSize']));
  }
}
