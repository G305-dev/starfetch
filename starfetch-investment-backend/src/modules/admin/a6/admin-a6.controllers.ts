import { Controller, Get, Param, ParseUUIDPipe, Query, UseFilters, UseGuards, UseInterceptors } from '@nestjs/common';
import { AdminAuthorizationGuard, AdminCsrfGuard, StaffCredentialGuard } from '../core/admin-access.guards';
import { AdminCredential, RequirePermission } from '../core/admin-decorators';
import { validationFailed } from '../core/admin-errors';
import { AdminExceptionsFilter, AdminNoStoreInterceptor } from '../core/admin-http';
import { AdminServiceAuthGuard } from '../core/service-auth.guard';
import { FinancialLedgerFeatureGuard, ProductsInvestmentsFeatureGuard } from '../a4a5/admin-a4a5.controllers';
import { A6FinanceReadsService } from './a6-finance-reads.service';

/** Query values: a single string or absent; unknown parameters are rejected (same rule as the A4/A5 routes). */
export function strictQuery(q: Record<string, unknown>, allowed: readonly string[]): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(q)) {
    if (!allowed.includes(k)) throw validationFailed(`Unknown query parameter ${k}.`);
    if (typeof v !== 'string') throw validationFailed(`${k} must be given once.`);
    out[k] = v;
  }
  return out;
}

/**
 * Phase A6 — ledger reads (trial balance, account balance projection). Read-only; behind the A5 ledger flag
 * (ADMIN_FINANCIAL_LEDGER_ENABLED, default OFF). Guard order: service auth → session → CSRF → A5 flag → authorization.
 */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, FinancialLedgerFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA6LedgerReadsController {
  constructor(private readonly svc: A6FinanceReadsService) {}

  @Get('finance/trial-balance')
  @RequirePermission('finance.read')
  trialBalance(@Query() q: Record<string, unknown>) {
    return this.svc.trialBalance(strictQuery(q, ['currency', 'asOf', 'dateFrom', 'dateTo']));
  }

  @Get('finance/account-balances/:accountId')
  @RequirePermission('finance.read')
  accountBalances(@Param('accountId', new ParseUUIDPipe()) id: string, @Query() q: Record<string, unknown>) {
    return this.svc.accountBalances(id, strictQuery(q, ['currency']));
  }
}

/**
 * Phase A6 — maturity / interim-interest obligations with a derived due state. Read-only; behind the A4 flag
 * (ADMIN_PRODUCTS_INVESTMENTS_ENABLED, default OFF).
 */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, ProductsInvestmentsFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA6ObligationsController {
  constructor(private readonly svc: A6FinanceReadsService) {}

  @Get('obligations')
  @RequirePermission('maturities.read')
  obligations(@Query() q: Record<string, unknown>) {
    return this.svc.obligations(strictQuery(q, ['page', 'pageSize', 'kind', 'dueState', 'currency', 'accountId', 'dueFrom', 'dueTo']));
  }
}

/** Phase A6 controllers (registered in admin.module.ts). */
export const A6_CONTROLLERS = [AdminA6LedgerReadsController, AdminA6ObligationsController];
