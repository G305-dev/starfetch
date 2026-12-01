import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, Res, UseFilters, UseGuards, UseInterceptors } from '@nestjs/common';
import { Response } from 'express';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { ADMIN_HEADERS } from '../admin.constants';
import { AdminAuthorizationGuard, AdminCsrfGuard, StaffCredentialGuard } from '../core/admin-access.guards';
import { AdminCredential, AdminCsrf, IdlePolicy, PreSession, StaffSelfService } from '../core/admin-decorators';
import { ADMIN_ERROR, adminError } from '../core/admin-errors';
import { AdminExceptionsFilter, AdminNoStoreInterceptor, adminCookies } from '../core/admin-http';
import { AdminRequest } from '../core/admin-request';
import { AdminServiceAuthGuard } from '../core/service-auth.guard';
import { AdminCryptoService } from '../core/admin-crypto.service';
import {
  EnrolConfirmDto,
  EnrolDto,
  InvitationAcceptDto,
  InvitationTokenDto,
  MfaVerifyDto,
  PasswordResetCompleteDto,
  PasswordResetRequestDto,
  RecoveryCodeDto,
  StaffLoginDto,
  StepUpStartDto,
  StepUpVerifyDto,
} from './dto/admin-auth.dto';
import { StaffAccountFlowsService } from './services/staff-account-flows.service';
import { RequestMeta, StaffAuthService } from './services/staff-auth.service';
import { STEP_UP_OPERATIONS, StaffMfaManagementService } from './services/staff-mfa-management.service';
import { StaffSessionService } from './services/staff-session.service';
import { StaffStepUpService } from './services/staff-step-up.service';

function meta(req: AdminRequest): RequestMeta {
  return { clientIp: req.adminService!.clientIp, requestId: req.requestId };
}

function header(req: AdminRequest, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

/**
 * Staff authentication surface, /api/v1/admin/auth/* (A1 items 6–12).
 *
 * Guard order (fixed, on the class): service auth (HMAC, 404 on any failure)
 * → credential → CSRF → authorization. Validation pipes run after all guards,
 * so a malformed body can never be probed without a valid BFF signature.
 * There is no public registration route.
 */
@Controller('admin/auth')
@UseGuards(AdminServiceAuthGuard, StaffCredentialGuard, AdminCsrfGuard, AdminAuthorizationGuard)
@UseFilters(AdminExceptionsFilter)
@UseInterceptors(AdminNoStoreInterceptor)
export class AdminAuthController {
  constructor(
    private readonly auth: StaffAuthService,
    private readonly flows: StaffAccountFlowsService,
    private readonly sessions: StaffSessionService,
    private readonly stepUp: StaffStepUpService,
    private readonly mfaManagement: StaffMfaManagementService,
    private readonly crypto: AdminCryptoService,
    private readonly prisma: PrismaService,
  ) {}

  // ── Pre-session ─────────────────────────────────────────────────────────

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('none')
  @PreSession()
  async login(@Req() req: AdminRequest, @Body() dto: StaffLoginDto, @Res({ passthrough: true }) res: Response) {
    const r = await this.auth.login(dto.email, dto.password, meta(req));
    adminCookies.setChallenge(res, r.token, new Date(r.view.challengeExpiresAt));
    adminCookies.setCsrf(res, r.csrfToken);
    return r.view;
  }

  @Get('mfa/status')
  @AdminCredential('challenge')
  @PreSession()
  status(@Req() req: AdminRequest) {
    return this.auth.status(req.adminChallenge!.token, meta(req));
  }

  @Post('mfa/challenge')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('challenge')
  @AdminCsrf()
  @PreSession()
  async reissue(@Req() req: AdminRequest, @Res({ passthrough: true }) res: Response) {
    const r = await this.auth.reissue(req.adminChallenge!.token, meta(req));
    adminCookies.setChallenge(res, r.token, new Date(r.view.challengeExpiresAt));
    adminCookies.setCsrf(res, r.csrfToken);
    return r.view;
  }

  @Post('mfa/verify')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('challenge')
  @AdminCsrf()
  @PreSession()
  async verify(@Req() req: AdminRequest, @Body() dto: MfaVerifyDto, @Res({ passthrough: true }) res: Response) {
    const r = await this.auth.verify(req.adminChallenge!.token, dto.method, dto.code, meta(req));
    adminCookies.clearChallenge(res);
    adminCookies.setSession(res, r.sessionToken);
    adminCookies.setCsrf(res, r.csrfToken);
    return r.session;
  }

  /** D-20: never issues a session. Success is reported as 403 RECOVERY_SECURITY_REVIEW_REQUIRED. */
  @Post('mfa/recovery')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('challenge')
  @AdminCsrf()
  @PreSession()
  async recovery(@Req() req: AdminRequest, @Body() dto: RecoveryCodeDto, @Res({ passthrough: true }) res: Response) {
    try {
      return await this.auth.recovery(req.adminChallenge!.token, dto.code, meta(req));
    } catch (e) {
      const body = (e as { getResponse?: () => unknown }).getResponse?.() as { code?: string } | undefined;
      if (body?.code === 'RECOVERY_SECURITY_REVIEW_REQUIRED') {
        // H-07: every session was revoked — clear all three admin cookies.
        adminCookies.clearChallenge(res);
        adminCookies.clearSession(res);
        adminCookies.clearCsrf(res);
      }
      throw e;
    }
  }

  @Post('mfa/enrol')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('challenge')
  @AdminCsrf()
  @PreSession()
  enrol(@Req() req: AdminRequest, @Body() dto: EnrolDto) {
    return this.auth.enrol(req.adminChallenge!.token, dto.method, dto.enrolmentPin, meta(req));
  }

  /** Activates the factor and returns recovery codes once. No session: the next code is needed at /mfa/verify. */
  @Post('mfa/enrol/confirm')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('challenge')
  @AdminCsrf()
  @PreSession()
  enrolConfirm(@Req() req: AdminRequest, @Body() dto: EnrolConfirmDto) {
    return this.auth.enrolConfirm(req.adminChallenge!.token, dto.enrolmentId, dto.code, meta(req));
  }

  @Post('invitations/preview')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('none')
  @PreSession()
  previewInvitation(@Req() req: AdminRequest, @Body() dto: InvitationTokenDto) {
    return this.flows.previewInvitation(dto.invitationToken, meta(req));
  }

  @Post('invitations/accept')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('none')
  @PreSession()
  async acceptInvitation(@Req() req: AdminRequest, @Body() dto: InvitationAcceptDto) {
    await this.flows.acceptInvitation(dto.invitationToken, dto.password, meta(req));
    return { step: 'SIGN_IN_TO_ENROL' as const };
  }

  @Post('password/reset/request')
  @HttpCode(HttpStatus.ACCEPTED)
  @AdminCredential('none')
  @PreSession()
  async requestReset(@Req() req: AdminRequest, @Body() dto: PasswordResetRequestDto) {
    await this.flows.requestPasswordReset(dto.email, meta(req));
    return { accepted: true as const };
  }

  @Post('password/reset/complete')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('none')
  @PreSession()
  async completeReset(@Req() req: AdminRequest, @Body() dto: PasswordResetCompleteDto) {
    await this.flows.completePasswordReset(dto.resetToken, dto.newPassword, dto.code, meta(req));
    return { ok: true as const };
  }

  // ── Session (self-service) ──────────────────────────────────────────────

  /** Polling (activity=passive) never extends the idle window; only signed navigation does. */
  @Get('session')
  @AdminCredential('session')
  @StaffSelfService()
  @IdlePolicy('navigation-only')
  session(@Req() req: AdminRequest) {
    return this.sessions.payload(req.adminSession!);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('session')
  @AdminCsrf()
  @StaffSelfService()
  async logout(@Req() req: AdminRequest, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(req.adminSession!, meta(req));
    adminCookies.clearSession(res);
    adminCookies.clearCsrf(res);
    return { loggedOut: true as const };
  }

  @Get('sessions')
  @AdminCredential('session')
  @StaffSelfService()
  @IdlePolicy('navigation-only')
  async ownSessions(@Req() req: AdminRequest) {
    return { sessions: await this.sessions.history(req.adminSession!) };
  }

  @Post('step-up')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('session')
  @AdminCsrf()
  @StaffSelfService()
  async startStepUp(@Req() req: AdminRequest, @Body() dto: StepUpStartDto) {
    const s = req.adminSession!;
    // A1 step-up protects own-account security operations only; the target
    // must be the caller's own account or one of the caller's own factors.
    const ownTarget =
      dto.targetType === 'staff_account'
        ? dto.targetId === s.staffId && dto.operation !== STEP_UP_OPERATIONS.revokeFactor
        : dto.operation === STEP_UP_OPERATIONS.revokeFactor &&
          (await this.prisma.staffMfaFactor.count({ where: { id: dto.targetId, staffAccountId: s.staffId } })) === 1;
    if (!ownTarget) throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.VALIDATION_FAILED, 'Step-up target is not valid for this operation.');
    return this.stepUp.start(s, dto, meta(req));
  }

  @Post('step-up/verify')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('session')
  @AdminCsrf()
  @StaffSelfService()
  verifyStepUp(@Req() req: AdminRequest, @Body() dto: StepUpVerifyDto) {
    return this.stepUp.verify(req.adminSession!, dto.challengeId, dto.code, meta(req));
  }

  /** H-10 step-up target discovery: own factors with the `version` a factor step-up binds to. No secrets. */
  @Get('mfa/factors')
  @AdminCredential('session')
  @StaffSelfService()
  @IdlePolicy('navigation-only')
  async factors(@Req() req: AdminRequest) {
    return { factors: await this.mfaManagement.listFactors(req.adminSession!) };
  }

  @Get('mfa/recovery-codes/remaining')
  @AdminCredential('session')
  @StaffSelfService()
  @IdlePolicy('navigation-only')
  async remaining(@Req() req: AdminRequest) {
    return { remaining: await this.mfaManagement.remaining(req.adminSession!) };
  }

  @Post('mfa/recovery-codes/regenerate')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('session')
  @AdminCsrf()
  @StaffSelfService()
  async regenerate(@Req() req: AdminRequest) {
    const codes = await this.mfaManagement.regenerate(
      req.adminSession!,
      header(req, ADMIN_HEADERS.stepUp),
      req.adminService!.contentSha256,
      meta(req),
    );
    return { recoveryCodes: codes };
  }

  @Post('mfa/totp/rotate')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('session')
  @AdminCsrf()
  @StaffSelfService()
  rotate(@Req() req: AdminRequest) {
    return this.mfaManagement.rotate(req.adminSession!, header(req, ADMIN_HEADERS.stepUp), req.adminService!.contentSha256, meta(req));
  }

  @Post('mfa/totp/rotate/confirm')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('session')
  @AdminCsrf()
  @StaffSelfService()
  async rotateConfirm(@Req() req: AdminRequest, @Body() dto: EnrolConfirmDto) {
    await this.mfaManagement.rotateConfirm(req.adminSession!, dto.enrolmentId, dto.code, meta(req));
    return { ok: true as const };
  }

  @Post('mfa/factors/:factorId/revoke')
  @HttpCode(HttpStatus.OK)
  @AdminCredential('session')
  @AdminCsrf()
  @StaffSelfService()
  async revokeFactor(@Req() req: AdminRequest, @Param('factorId', new ParseUUIDPipe()) factorId: string) {
    await this.mfaManagement.revokeFactor(req.adminSession!, factorId, header(req, ADMIN_HEADERS.stepUp), req.adminService!.contentSha256, meta(req));
    return { ok: true as const };
  }
}
