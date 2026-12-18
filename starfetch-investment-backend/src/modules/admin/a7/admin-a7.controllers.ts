import { Body, CanActivate, Controller, Get, HttpCode, HttpStatus, Injectable, Param, ParseUUIDPipe, Patch, Post, Query, Req, UseFilters, UseGuards, UseInterceptors } from '@nestjs/common';
import { ADMIN_HEADERS } from '../admin.constants';
import { AdminConfigService } from '../config/admin-config.service';
import { AdminAuthorizationGuard, AdminCsrfGuard, StaffCredentialGuard } from '../core/admin-access.guards';
import { AdminCredential, AdminCsrf, RequirePermission, StaffSelfService } from '../core/admin-decorators';
import { governanceUnavailable, validationFailed } from '../core/admin-errors';
import { AdminExceptionsFilter, AdminNoStoreInterceptor } from '../core/admin-http';
import { AdminRequest } from '../core/admin-request';
import { AdminServiceAuthGuard } from '../core/service-auth.guard';
import { GovernanceCall } from '../governance/approval.service';
import { A7NotificationsService } from './a7-notifications.service';

/** Phase A7 feature gate: ADMIN_NOTIFICATIONS_ENABLED=approved-v1 (+ the A2 governance flag). "Unavailable" dominates "denied". */
@Injectable()
export class NotificationsFeatureGuard implements CanActivate {
  constructor(private readonly config: AdminConfigService) {}

  canActivate(): boolean {
    if (!this.config.notificationsEnabled) throw governanceUnavailable('NOTIFICATIONS');
    return true;
  }
}

/** Phase A7 feature gate: ADMIN_CAMPAIGNS_ENABLED=approved-v1 (+ notifications + governance). Never enables marketing delivery. */
@Injectable()
export class CampaignsFeatureGuard implements CanActivate {
  constructor(private readonly config: AdminConfigService) {}

  canActivate(): boolean {
    if (!this.config.campaignsEnabled) throw governanceUnavailable('CAMPAIGNS');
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
 * Phase A7 — notifications (channels, templates, manual notifications, deliveries, settings, staff inbox).
 * Guard order (fixed): service auth → session → CSRF → A7 notifications flag → authorization.
 */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, NotificationsFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminNotificationsController {
  constructor(private readonly svc: A7NotificationsService) {}

  @Get('notifications/channels')
  @RequirePermission('notifications.read')
  channels() {
    return this.svc.channels();
  }

  @Get('notifications/templates')
  @RequirePermission('notifications.read')
  templates(@Query() q: Record<string, unknown>) {
    return this.svc.listTemplates(query(q, ['page', 'pageSize', 'category', 'audience', 'status']));
  }

  @Post('notifications/templates')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('notifications.templates.manage')
  createTemplate(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.createTemplate(call(req), body(b));
  }

  @Get('notifications/templates/:templateId')
  @RequirePermission('notifications.read')
  template(@Req() req: AdminRequest, @Param('templateId', uuid()) id: string) {
    return this.svc.getTemplate(viewer(req), id);
  }

  @Post('notifications/templates/:templateId/versions')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('notifications.templates.manage')
  createTemplateVersion(@Req() req: AdminRequest, @Param('templateId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.createTemplateVersion(call(req), id, body(b));
  }

  @Post('notifications/template-versions/:versionId/approval-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('notifications.read')
  requestTemplateApproval(@Req() req: AdminRequest, @Param('versionId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestTemplateApproval(call(req), id, body(b));
  }

  @Get('notifications/requests')
  @RequirePermission('notifications.read')
  requests(@Query() q: Record<string, unknown>) {
    return this.svc.listRequests('MANUAL', query(q, ['page', 'pageSize', 'status']));
  }

  @Post('notifications/requests')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('notifications.compose')
  createRequest(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.createRequest('MANUAL', call(req), body(b));
  }

  @Get('notifications/requests/:requestId')
  @RequirePermission('notifications.read')
  request(@Req() req: AdminRequest, @Param('requestId', uuid()) id: string) {
    return this.svc.getRequest('MANUAL', viewer(req), id);
  }

  @Patch('notifications/requests/:requestId')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('notifications.compose')
  updateRequest(@Req() req: AdminRequest, @Param('requestId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.updateRequest('MANUAL', call(req), id, body(b));
  }

  @Get('notifications/requests/:requestId/audience-preview')
  @RequirePermission('notifications.read')
  preview(@Param('requestId', uuid()) id: string) {
    return this.svc.audiencePreview('MANUAL', id);
  }

  @Post('notifications/requests/:requestId/approval-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('notifications.read')
  submit(@Req() req: AdminRequest, @Param('requestId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.submitRequest('MANUAL', call(req), id, body(b));
  }

  @Post('notifications/requests/:requestId/cancel')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('notifications.schedule')
  cancel(@Req() req: AdminRequest, @Param('requestId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.cancelRequest('MANUAL', call(req), id, body(b));
  }

  @Get('notifications/deliveries')
  @RequirePermission('notifications.read')
  deliveries(@Query() q: Record<string, unknown>) {
    return this.svc.listDeliveries(query(q, ['page', 'pageSize', 'status', 'channel', 'requestId']));
  }

  @Get('notifications/deliveries/:deliveryId')
  @RequirePermission('notifications.read')
  delivery(@Req() req: AdminRequest, @Param('deliveryId', uuid()) id: string) {
    return this.svc.getDelivery(viewer(req), id);
  }

  @Post('notifications/deliveries/:deliveryId/retry-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('notifications.read')
  retry(@Req() req: AdminRequest, @Param('deliveryId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.requestRetry(call(req), id, body(b));
  }

  @Get('notifications/settings')
  @RequirePermission('notifications.read')
  settings(@Req() req: AdminRequest) {
    return this.svc.getSettings(viewer(req));
  }

  @Post('notifications/settings/change-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('notifications.read')
  settingsChange(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.requestSettingsChange(call(req), body(b));
  }

  // Staff inbox: the signed-in staff member's own notices (no permission needed beyond a session; owner-scoped).
  @Get('notifications/inbox')
  @StaffSelfService()
  inbox(@Req() req: AdminRequest, @Query() q: Record<string, unknown>) {
    return this.svc.staffInbox(viewer(req), query(q, ['page', 'pageSize', 'unreadOnly']));
  }

  @Get('notifications/inbox/unread-count')
  @StaffSelfService()
  unread(@Req() req: AdminRequest) {
    return this.svc.staffUnread(viewer(req));
  }

  @Post('notifications/inbox/:messageId/read')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @StaffSelfService()
  markRead(@Req() req: AdminRequest, @Param('messageId', uuid()) id: string) {
    return this.svc.staffMarkRead(viewer(req), id);
  }
}

/** Phase A7 — campaigns (MARKETING templates). Approval is possible; publication / delivery stays BLOCKED (D-37). */
@Controller('admin')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, CampaignsFeatureGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
@AdminCredential('session')
export class AdminCampaignsController {
  constructor(private readonly svc: A7NotificationsService) {}

  @Get('campaigns')
  @RequirePermission('campaigns.read')
  list(@Query() q: Record<string, unknown>) {
    return this.svc.listRequests('CAMPAIGN', query(q, ['page', 'pageSize', 'status']));
  }

  @Post('campaigns')
  @HttpCode(HttpStatus.CREATED)
  @AdminCsrf()
  @RequirePermission('campaigns.draft')
  create(@Req() req: AdminRequest, @Body() b: unknown) {
    return this.svc.createRequest('CAMPAIGN', call(req), body(b));
  }

  @Get('campaigns/:campaignId')
  @RequirePermission('campaigns.read')
  get(@Req() req: AdminRequest, @Param('campaignId', uuid()) id: string) {
    return this.svc.getRequest('CAMPAIGN', viewer(req), id);
  }

  @Patch('campaigns/:campaignId')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('campaigns.draft')
  update(@Req() req: AdminRequest, @Param('campaignId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.updateRequest('CAMPAIGN', call(req), id, body(b));
  }

  @Get('campaigns/:campaignId/audience-preview')
  @RequirePermission('campaigns.read')
  preview(@Param('campaignId', uuid()) id: string) {
    return this.svc.audiencePreview('CAMPAIGN', id);
  }

  @Post('campaigns/:campaignId/approval-requests')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCsrf()
  @RequirePermission('campaigns.read')
  submit(@Req() req: AdminRequest, @Param('campaignId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.submitRequest('CAMPAIGN', call(req), id, body(b));
  }

  @Post('campaigns/:campaignId/publish')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('campaigns.publish')
  publish(@Req() req: AdminRequest, @Param('campaignId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.publishCampaign(call(req), id, body(b));
  }

  @Post('campaigns/:campaignId/cancel')
  @HttpCode(HttpStatus.OK)
  @AdminCsrf()
  @RequirePermission('campaigns.publish')
  cancel(@Req() req: AdminRequest, @Param('campaignId', uuid()) id: string, @Body() b: unknown) {
    return this.svc.cancelRequest('CAMPAIGN', call(req), id, body(b));
  }
}
