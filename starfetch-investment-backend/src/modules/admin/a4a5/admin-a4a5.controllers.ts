import { Body, CanActivate, Controller, ExecutionContext, Get, HttpCode, HttpStatus, Injectable, Param, ParseUUIDPipe, Patch, Post, Query, Req, Type, UseFilters, UseGuards, UseInterceptors } from '@nestjs/common';
import { ADMIN_HEADERS } from '../admin.constants';
import { AdminConfigService } from '../config/admin-config.service';
import { AdminAuthorizationGuard, AdminCsrfGuard, StaffCredentialGuard } from '../core/admin-access.guards';
import { AdminCredential, AdminCsrf, RequirePermission } from '../core/admin-decorators';
import { governanceUnavailable, validationFailed } from '../core/admin-errors';
import { AdminExceptionsFilter, AdminNoStoreInterceptor } from '../core/admin-http';
import { AdminRequest } from '../core/admin-request';
import { AdminServiceAuthGuard } from '../core/service-auth.guard';
import { GovernanceCall } from '../governance/approval.service';
import { A4A5OperationalService } from './a4a5-operational.service';
import { FinanceService } from './finance.service';
import { ProductsInvestmentsService } from './products-investments.service';

/**
 * Explicit, controller-bound inspection allowlists. A new GET is not implicitly approved.
 * Quote endpoints (policy-dependent calculations) are intentionally excluded.
 */
const A4_INSPECTION = new Set(['products', 'product', 'investments', 'investment', 'maturities', 'maturity']);
const A5_INSPECTION = new Set(['transactions', 'transaction', 'summary', 'journals', 'journal', 'statements', 'statement', 'reconciliation', 'reconciliationItem']);

function inspectionAllowed(ctx: ExecutionContext, controller: Type<unknown>, handlers: ReadonlySet<string>): boolean {
  return ctx.getClass() === controller && ctx.switchToHttp().getRequest<AdminRequest>().method === 'GET' && handlers.has(ctx.getHandler().name);
}

/**
 * Phase A4 feature gate (ADMIN_PRODUCTS_INVESTMENTS_ENABLED=approved-v1 + the A2 governance and A3 investor-accounts
 * flags). Runs after service auth, credential and CSRF, before authorization: "unavailable" dominates "denied".
 */
@Injectable()
export class ProductsInvestmentsFeatureGuard implements CanActivate {
  constructor(private readonly config: AdminConfigService) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (!this.config.productsInvestmentsEnabled &&
        !(this.config.a4a5ReadOnlyEnabled && inspectionAllowed(ctx, AdminProductsInvestmentsController, A4_INSPECTION))) {
      throw governanceUnavailable('PRODUCTS_INVESTMENTS');
    }
    return true;
  }
}

/** Phase A5 feature gate (ADMIN_FINANCIAL_LEDGER_ENABLED=approved-v1 + reference-digest key + A2/A3 flags). */
@Injectable()
export class FinancialLedgerFeatureGuard implements CanActivate {
  constructor(private readonly config: AdminConfigService) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (!this.config.financialLedgerEnabled &&
        !(this.config.a4a5ReadOnlyEnabled && inspectionAllowed(ctx, AdminFinanceController, A5_INSPECTION))) {
      throw governanceUnavailable('FINANCIAL_LEDGER');
    }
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

const viewer = (req: AdminRequest) => req.adminSession!.staffId;
const uuid = () => new ParseUUIDPipe();

/**
 * Phase A4 — products, investment instructions, maturities and (0.5.0) periodic interest (14 operations). Mutations other than DRAFT staging are
 * maker REQUESTS (202 + the approval request) decided only in the Approval Center.
 * Guard order (fixed): service auth → session → CSRF → A4 feature flag → authorization.
 */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, ProductsInvestmentsFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminProductsInvestmentsController {
  constructor(private readonly svc: ProductsInvestmentsService) {}

  @Get('products')
  @RequirePermission('products.read')
  products(@Query() q: Record<string, unknown>) {
    return this.svc.listProducts(query(q, ['page', 'pageSize', 'q', 'status', 'solutionCode']));
  }

  @Post('products')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('products.draft')
  createProduct(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.createProduct(call(req), body(b));
  }

  @Get('products/:productId')
  @RequirePermission('products.read')
  product(@Req() req: AdminRequest, @Param('productId', uuid()) id: string) {
    return this.svc.getProduct(viewer(req), id);
  }

  @Patch('products/:productId/draft')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('products.draft')
  patchDraft(@Req() req: AdminRequest, @Param('productId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.updateProductDraft(call(req), id, body(b));
  }

  @Post('products/:productId/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('products.read')
  productChange(@Req() req: AdminRequest, @Param('productId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestProductChange(call(req), id, body(b));
  }

  @Get('investments')
  @RequirePermission('investments.read')
  investments(@Query() q: Record<string, unknown>) {
    return this.svc.listInvestments(query(q, ['page', 'pageSize', 'accountId', 'productId', 'status', 'currency', 'q']));
  }

  @Post('investments')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('investments.prepare')
  createInvestment(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.createInvestment(call(req), body(b));
  }

  @Get('investments/:investmentId')
  @RequirePermission('investments.read')
  investment(@Req() req: AdminRequest, @Param('investmentId', uuid()) id: string) {
    return this.svc.getInvestment(viewer(req), id);
  }

  @Get('investments/:investmentId/redemption-quote')
  @RequirePermission('investments.read')
  redemptionQuote(@Req() req: AdminRequest, @Param('investmentId', uuid()) id: string, @Query() q: Record<string, unknown>) {
    return this.svc.redemptionQuote(viewer(req), id, query(q, ['principalMinor']));
  }

  @Get('investments/:investmentId/rollover-quote')
  @RequirePermission('investments.read')
  rolloverQuote(@Req() req: AdminRequest, @Param('investmentId', uuid()) id: string, @Query() q: Record<string, unknown>) {
    return this.svc.rolloverQuote(viewer(req), id, query(q, ['option', 'targetTermVersionId', 'rolloverPrincipalMinor']));
  }

  @Get('investments/:investmentId/interest-schedule')
  @RequirePermission('investments.read')
  interestSchedule(@Req() req: AdminRequest, @Param('investmentId', uuid()) id: string) {
    return this.svc.interestSchedule(viewer(req), id);
  }

  @Post('interest-periods/:periodId/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('investments.read')
  interestPeriodChange(@Req() req: AdminRequest, @Param('periodId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestInterestPaymentSettlement(call(req), id, body(b));
  }

  @Post('investments/:investmentId/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('investments.read')
  investmentChange(@Req() req: AdminRequest, @Param('investmentId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestInvestmentChange(call(req), id, body(b));
  }

  @Get('maturities')
  @RequirePermission('maturities.read')
  maturities(@Query() q: Record<string, unknown>) {
    return this.svc.listMaturities(query(q, ['page', 'pageSize', 'dueFrom', 'dueTo', 'accountId', 'status']));
  }

  @Get('maturities/:maturityId')
  @RequirePermission('maturities.read')
  maturity(@Req() req: AdminRequest, @Param('maturityId', uuid()) id: string) {
    return this.svc.getMaturity(viewer(req), id);
  }

  @Post('maturities/:maturityId/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('maturities.read')
  maturityChange(@Req() req: AdminRequest, @Param('maturityId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestMaturitySettlement(call(req), id, body(b));
  }
}

/**
 * Phase A5 — deposits / withdrawals, posted ledger, statements, reconciliation, adjustments and (0.5.0) money-flow verification (16 operations).
 * Guard order (fixed): service auth → session → CSRF → A5 feature flag → authorization.
 */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, FinancialLedgerFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminFinanceController {
  constructor(private readonly svc: FinanceService) {}

  @Get('transactions')
  @RequirePermission('transactions.read')
  transactions(@Query() q: Record<string, unknown>) {
    return this.svc.listTransactions(query(q, ['page', 'pageSize', 'accountId', 'type', 'status', 'currency', 'dateFrom', 'dateTo', 'q']));
  }

  @Post('transactions')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('transactions.prepare')
  createTransaction(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.createTransaction(call(req), body(b));
  }

  @Get('transactions/:transactionId')
  @RequirePermission('transactions.read')
  transaction(@Req() req: AdminRequest, @Param('transactionId', uuid()) id: string) {
    return this.svc.getTransaction(viewer(req), id);
  }

  @Post('transactions/:transactionId/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('transactions.read')
  transactionChange(@Req() req: AdminRequest, @Param('transactionId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestTransactionChange(call(req), id, body(b));
  }

  @Get('finance/summary')
  @RequirePermission('finance.read')
  summary(@Req() req: AdminRequest, @Query() q: Record<string, unknown>) {
    query(q, []);
    return this.svc.summary(viewer(req));
  }

  @Get('finance/ledger')
  @RequirePermission('finance.read')
  journals(@Query() q: Record<string, unknown>) {
    return this.svc.listJournals(query(q, ['page', 'pageSize', 'accountId', 'currency', 'dateFrom', 'dateTo', 'journalReference', 'sourceType']));
  }

  @Get('finance/ledger/:journalId')
  @RequirePermission('finance.read')
  journal(@Param('journalId', uuid()) id: string) {
    return this.svc.getJournal(id);
  }

  @Get('finance/statements')
  @RequirePermission('finance.read')
  statements(@Query() q: Record<string, unknown>) {
    return this.svc.listStatements(query(q, ['page', 'pageSize', 'status', 'currency', 'dateFrom', 'dateTo']));
  }

  @Post('finance/statements')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('finance.statement-import')
  importStatement(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.importStatement(call(req), body(b));
  }

  @Get('finance/statements/:statementId')
  @RequirePermission('finance.read')
  statement(@Param('statementId', uuid()) id: string, @Query() q: Record<string, unknown>) {
    return this.svc.getStatement(id, query(q, ['page', 'pageSize']));
  }

  @Get('finance/reconciliation')
  @RequirePermission('finance.read')
  reconciliation(@Query() q: Record<string, unknown>) {
    return this.svc.listReconciliation(query(q, ['page', 'pageSize', 'status', 'currency', 'statementId', 'dateFrom', 'dateTo']));
  }

  @Get('finance/reconciliation/:itemId')
  @RequirePermission('finance.read')
  reconciliationItem(@Req() req: AdminRequest, @Param('itemId', uuid()) id: string) {
    return this.svc.getReconciliationItem(viewer(req), id);
  }

  @Post('finance/reconciliation/:itemId/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('finance.read')
  reconciliationChange(@Req() req: AdminRequest, @Param('itemId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestReconciliationChange(call(req), id, body(b));
  }

  @Post('money-flow-verifications')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('money-flows.verify')
  verifyMoneyFlow(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.verifyMoneyFlow(call(req), body(b));
  }

  @Get('money-flow-verifications/:approvalRequestId')
  @RequirePermission('finance.read')
  moneyFlowVerification(@Req() req: AdminRequest, @Param('approvalRequestId', uuid()) id: string) {
    return this.svc.getMoneyFlowVerification(viewer(req), id);
  }

  @Post('finance/adjustment-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('finance.adjustment.request')
  adjustment(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.requestAdjustment(call(req), body(b));
  }
}

/**
 * Operational closeout (A5 flag): release-policy status, WHT liability schedule and remittance batches, POL-13 opening state
 * and the account balance contract. Deliberately a separate controller: none of these routes is on the read-only inspection
 * allowlist (FinancialLedgerFeatureGuard admits read-only mode for AdminFinanceController's 9 handlers only), so with only
 * ADMIN_A4A5_READ_ONLY_ENABLED set they answer 503 like every other non-inspection route.
 */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, FinancialLedgerFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA4A5OperationalController {
  constructor(private readonly svc: A4A5OperationalService) {}

  @Get('finance/release-policy')
  @RequirePermission('finance.read')
  releasePolicy(@Query() q: Record<string, unknown>) {
    query(q, []);
    return this.svc.releasePolicy();
  }

  @Get('finance/wht/schedule')
  @RequirePermission('finance.read')
  whtSchedule(@Query() q: Record<string, unknown>) {
    return this.svc.whtSchedule(query(q, ['currency', 'periodStart', 'periodEnd', 'whtPolicyCode']));
  }

  @Get('finance/wht/remittance-batches')
  @RequirePermission('finance.read')
  whtBatches(@Query() q: Record<string, unknown>) {
    return this.svc.listWhtBatches(query(q, ['page', 'pageSize', 'status', 'currency']));
  }

  @Post('finance/wht/remittance-batches')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('finance.wht.prepare')
  prepareWhtBatch(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.prepareWhtBatch(call(req), body(b));
  }

  @Get('finance/wht/remittance-batches/:batchId')
  @RequirePermission('finance.read')
  whtBatch(@Req() req: AdminRequest, @Param('batchId', uuid()) id: string) {
    return this.svc.getWhtBatch(viewer(req), id);
  }

  @Post('finance/wht/remittance-batches/:batchId/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('finance.read')
  whtBatchChange(@Req() req: AdminRequest, @Param('batchId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestWhtChange(call(req), id, body(b));
  }

  @Get('finance/opening-state')
  @RequirePermission('finance.read')
  openingState(@Query() q: Record<string, unknown>) {
    return this.svc.openingState(query(q, ['currency']));
  }

  @Get('finance/balance-contract/:accountId')
  @RequirePermission('finance.read')
  balanceContract(@Req() req: AdminRequest, @Param('accountId', uuid()) id: string, @Query() q: Record<string, unknown>) {
    return this.svc.balanceContract(viewer(req), id, query(q, ['currency']));
  }
}
