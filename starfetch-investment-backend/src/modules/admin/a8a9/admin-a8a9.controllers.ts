import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Req, Res, UseFilters, UseGuards, UseInterceptors } from '@nestjs/common';
import type { Response } from 'express';
import { ADMIN_HEADERS } from '../admin.constants';
import { AdminAuthorizationGuard, AdminCsrfGuard, StaffCredentialGuard } from '../core/admin-access.guards';
import { AdminCredential, AdminCsrf, RequirePermission } from '../core/admin-decorators';
import { validationFailed } from '../core/admin-errors';
import { AdminExceptionsFilter, AdminNoStoreInterceptor } from '../core/admin-http';
import { AdminRequest } from '../core/admin-request';
import { AdminServiceAuthGuard } from '../core/service-auth.guard';
import { GovernanceCall } from '../governance/approval.service';
import { A8A9_FEATURE_GUARDS } from './a8a9-common';
import { A8A9DashboardSettingsService } from './a8a9-dashboard-settings.service';
import { A8DocumentsService } from './a8a9-documents.service';
import { A8ExportsService, CsvRetrieval, ExportKind } from './a8a9-exports.service';
import { A8SupportService } from './a8a9-support.service';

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
const DOCUMENT_ID = /^(ind|ver|corp)_[0-9a-f-]{36}$/;
function documentId(v: string): string {
  if (!DOCUMENT_ID.test(v)) throw validationFailed('documentId is not a document id.');
  return v;
}

/** Writes the CSV directly (the global JSON envelope must not wrap it). no-store is set by AdminNoStoreInterceptor. */
function sendCsv(res: Response, r: CsvRetrieval): void {
  res.status(HttpStatus.OK);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${r.filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-SF-Content-SHA256', r.contentSha256);
  res.setHeader('X-SF-Retrievals-Remaining', String(r.retrievalsRemaining));
  res.send(r.content);
}

/*
 * Phase A8 / A9 controllers. Guard order (fixed, checked by admin-a8a9-openapi-parity.spec.ts):
 * service auth → session → CSRF → A8A9FeatureGuard(<FEATURE>) → authorization. "Unavailable" dominates "denied".
 */

@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, A8A9_FEATURE_GUARDS.DOCUMENTS, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA8DocumentsController {
  constructor(private readonly svc: A8DocumentsService) {}

  @Get('documents')
  @RequirePermission('documents.read')
  list(@Req() req: AdminRequest, @Query() q: Record<string, unknown>) {
    return this.svc.list(viewer(req), query(q, ['page', 'pageSize', 'family', 'availability', 'subjectId']));
  }

  @Get('documents/:documentId')
  @RequirePermission('documents.read')
  get(@Req() req: AdminRequest, @Param('documentId') id: string) {
    return this.svc.get(viewer(req), documentId(id));
  }

  @Post('documents/:documentId/view')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('documents.view')
  view(@Req() req: AdminRequest, @Param('documentId') id: string) {
    return this.svc.view(call(req), documentId(id));
  }

  @Get('documents/:documentId/access-history')
  @RequirePermission('documents.access-history.read')
  history(@Req() req: AdminRequest, @Param('documentId') id: string, @Query() q: Record<string, unknown>) {
    return this.svc.accessHistory(viewer(req), documentId(id), query(q, ['page', 'pageSize']));
  }
}

@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, A8A9_FEATURE_GUARDS.DOCUMENT_DOWNLOADS, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA8DocumentDownloadsController {
  constructor(private readonly svc: A8DocumentsService) {}

  @Post('documents/:documentId/download-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('documents.read')
  requestDownload(@Req() req: AdminRequest, @Param('documentId') id: string, @Body() b: unknown) {
    return this.svc.requestDownload(call(req), documentId(id), body(b));
  }

  @Post('documents/:documentId/download-grants/:grantId/redeem')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('documents.download.request')
  redeem(@Req() req: AdminRequest, @Param('documentId') id: string, @Param('grantId', uuid()) grantId: string) {
    return this.svc.redeem(call(req), documentId(id), grantId);
  }
}

@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, A8A9_FEATURE_GUARDS.SUPPORT, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA8SupportController {
  constructor(private readonly svc: A8SupportService) {}

  @Get('support/tickets')
  @RequirePermission('support.read')
  list(@Req() req: AdminRequest, @Query() q: Record<string, unknown>) {
    return this.svc.list(viewer(req), query(q, ['page', 'pageSize', 'status', 'assignee']));
  }

  @Get('support/tickets/:ticketId')
  @RequirePermission('support.read')
  get(@Req() req: AdminRequest, @Param('ticketId', uuid()) id: string) {
    return this.svc.get(viewer(req), id);
  }

  @Post('support/tickets/:ticketId/responses')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('support.respond')
  respond(@Req() req: AdminRequest, @Param('ticketId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.respond(call(req), id, body(b));
  }

  @Post('support/tickets/:ticketId/assign')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('support.assign')
  assign(@Req() req: AdminRequest, @Param('ticketId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.assign(call(req), id, body(b));
  }

  @Post('support/tickets/:ticketId/escalate')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('support.escalate')
  escalate(@Req() req: AdminRequest, @Param('ticketId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.escalate(call(req), id, body(b));
  }

  @Get('support/tickets/:ticketId/internal-notes')
  @RequirePermission('support.internal-notes.read')
  notes(@Param('ticketId', uuid()) id: string, @Query() q: Record<string, unknown>) {
    return this.svc.listNotes(id, query(q, ['page', 'pageSize']));
  }

  @Post('support/tickets/:ticketId/internal-notes')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('support.internal-notes.write')
  addNote(@Req() req: AdminRequest, @Param('ticketId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.addNote(call(req), id, body(b));
  }
}

@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, A8A9_FEATURE_GUARDS.SUPPORT_MANUAL_INTAKE, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA8SupportIntakeController {
  constructor(private readonly svc: A8SupportService) {}

  /** Always 503 D35_INTAKE_NOT_APPROVED (the feature guard answers before authorization; the service is the backstop). */
  @Post('support/manual-intake')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('support.respond')
  manualIntake() {
    return this.svc.manualIntake();
  }
}

abstract class ExportRoutes {
  constructor(protected readonly svc: A8ExportsService) {}

  protected async csv(kind: ExportKind, req: AdminRequest, id: string, res: Response): Promise<void> {
    sendCsv(res, await this.svc.retrieve(kind, call(req), id));
  }
}

@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, A8A9_FEATURE_GUARDS.REPORTS, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA8ReportsController extends ExportRoutes {
  constructor(svc: A8ExportsService) {
    super(svc);
  }

  @Get('reports/catalogue')
  @RequirePermission('reports.read')
  catalogue(@Req() req: AdminRequest) {
    return this.svc.catalogue(viewer(req));
  }

  @Post('reports/exports')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('reports.read')
  requestExport(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.requestReport(call(req), body(b));
  }

  @Get('reports/exports/:exportId')
  @RequirePermission('reports.read')
  getExport(@Req() req: AdminRequest, @Param('exportId', uuid()) id: string) {
    return this.svc.getJob('REPORT', viewer(req), id);
  }

  @Post('reports/exports/:exportId/retrievals')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('reports.export.request')
  retrieve(@Req() req: AdminRequest, @Param('exportId', uuid()) id: string, @Res() res: Response) {
    return this.csv('REPORT', req, id, res);
  }
}

@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, A8A9_FEATURE_GUARDS.AUDIT_LOGS, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA8AuditLogsController extends ExportRoutes {
  constructor(svc: A8ExportsService) {
    super(svc);
  }

  @Get('audit-logs')
  @RequirePermission('audit.read')
  list(@Query() q: Record<string, unknown>) {
    return this.svc.auditLogs(query(q, ['page', 'pageSize', 'action', 'actorStaffId', 'targetType', 'targetId', 'outcome', 'from', 'to']));
  }

  @Get('audit-logs/verify')
  @RequirePermission('audit.read')
  verify() {
    return this.svc.verifyChain();
  }

  @Post('audit-logs/exports')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('audit.read')
  requestExport(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.requestAudit(call(req), body(b));
  }

  @Get('audit-logs/exports/:exportId')
  @RequirePermission('audit.read')
  getExport(@Req() req: AdminRequest, @Param('exportId', uuid()) id: string) {
    return this.svc.getJob('AUDIT', viewer(req), id);
  }

  @Post('audit-logs/exports/:exportId/retrievals')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('audit.export.request')
  retrieve(@Req() req: AdminRequest, @Param('exportId', uuid()) id: string, @Res() res: Response) {
    return this.csv('AUDIT', req, id, res);
  }
}

@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, A8A9_FEATURE_GUARDS.DASHBOARD, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA8DashboardController {
  constructor(private readonly svc: A8A9DashboardSettingsService) {}

  @Get('dashboard/summary')
  @RequirePermission('admin.dashboard.read')
  summary(@Req() req: AdminRequest) {
    return this.svc.dashboard(viewer(req));
  }
}

@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, A8A9_FEATURE_GUARDS.SETTINGS, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminA9SettingsController {
  constructor(private readonly svc: A8A9DashboardSettingsService) {}

  @Get('settings')
  @RequirePermission('settings.read')
  view(@Req() req: AdminRequest) {
    return this.svc.view(viewer(req));
  }

  @Get('settings/integration-status')
  @RequirePermission('settings.integration.read')
  integrationStatus() {
    return this.svc.integrationStatus();
  }

  @Post('settings/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('settings.read')
  requestChange(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.requestChange(call(req), body(b));
  }
}

export const A8A9_CONTROLLERS = [
  AdminA8DocumentsController,
  AdminA8DocumentDownloadsController,
  AdminA8SupportController,
  AdminA8SupportIntakeController,
  AdminA8ReportsController,
  AdminA8AuditLogsController,
  AdminA8DashboardController,
  AdminA9SettingsController,
];
