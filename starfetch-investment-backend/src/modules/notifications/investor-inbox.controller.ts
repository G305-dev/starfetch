import { CanActivate, Controller, ExecutionContext, Get, HttpCode, HttpException, HttpStatus, Injectable, Param, ParseUUIDPipe, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import type { Request, Response } from 'express';
import { ERROR_CODES } from '../../common/errors/error-codes';
import { Roles } from '../../common/guards/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { KeyedRateLimit } from '../../common/rate-limit/keyed-rate-limit.decorator';
import { KeyedRateLimitGuard } from '../../common/rate-limit/keyed-rate-limit.guard';
import { CookieMutationGuard } from '../../common/security/cookie-mutation.guard';
import { AuthenticatedRequest } from '../../common/types/auth-principal';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { routeNotFound } from '../admin/core/admin-errors';
import { parseA7Config } from '../admin/a7/a7-config';
import { storedSettings } from '../admin/a7/a7-rules';
import { DEFAULT_SETTINGS } from '../admin/a7/a7.constants';
import { inboxMarkRead, inboxPage, inboxUnread } from '../admin/a7/a7-notifications.service';
import { AccessTokenGuard } from '../auth/guards/access-token.guard';

const BAD = (message: string) => new HttpException({ code: ERROR_CODES.VALIDATION_FAILED, message }, HttpStatus.BAD_REQUEST);

/**
 * Phase A7 investor inbox gate: INVESTOR_INBOX_ENABLED=approved-v1 (parsed once at boot, fail-closed). While off, the
 * routes answer the generic 404 BEFORE authentication, so the inbox's existence is not observable.
 */
@Injectable()
export class InvestorInboxFeatureGuard implements CanActivate {
  private readonly enabled = parseA7Config(process.env).investorInbox;

  canActivate(ctx: ExecutionContext): boolean {
    // Byte-identical to Nest's unknown-route 404 while the inbox is off.
    if (!this.enabled) throw routeNotFound(ctx.switchToHttp().getRequest<Request>());
    return true;
  }
}

/**
 * Marks every inbox response no-store — success AND denial (401 / 403 / 404 / 429 from the guards that follow). Runs
 * right after the feature gate, so the "inbox off" 404 stays byte-identical to an unknown route.
 */
@Injectable()
export class InvestorInboxNoStoreGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    noStore(ctx.switchToHttp().getResponse<Response>());
    return true;
  }
}

function q(raw: Record<string, unknown>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!['page', 'pageSize', 'unreadOnly'].includes(k)) throw BAD(`Unknown query parameter ${k}.`);
    if (typeof v !== 'string') throw BAD(`${k} must be given once.`);
    out[k] = v;
  }
  return out;
}

function noStore(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

/**
 * GET  /api/v1/me/notifications               — the signed-in investor's own in-app notifications (paginated).
 * GET  /api/v1/me/notifications/unread-count  — unread count.
 * POST /api/v1/me/notifications/:id/read      — mark one of their own notifications read (idempotent; others' → 404).
 * Investor realm only: a valid investor access token (live, unrevoked, non-deactivated session — AccessTokenGuard) AND
 * role INVESTOR (RolesGuard, generic 403 otherwise); staff credentials are a different realm and never accepted here.
 * Owner-scoped by the access token's user id only; never by a client-supplied user id (another owner's id → 404).
 * Mark-read is a cookie-mutation (CSRF) protected POST, rate limited per user. Responses are no-store, denials included.
 */
@Controller('me/notifications')
@Roles(UserRole.INVESTOR)
@UseGuards(InvestorInboxFeatureGuard, InvestorInboxNoStoreGuard, AccessTokenGuard, RolesGuard)
export class InvestorInboxController {
  constructor(private readonly prisma: PrismaService) {}

  private async allowedHosts(): Promise<readonly string[]> {
    const s = await this.prisma.notificationSettingsVersion.findFirst({ orderBy: { versionNo: 'desc' }, select: { settings: true } });
    return s ? storedSettings(s.settings).allowedLinkHosts : DEFAULT_SETTINGS.allowedLinkHosts;
  }

  @Get()
  async list(@Req() req: AuthenticatedRequest, @Query() raw: Record<string, unknown>, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return inboxPage(this.prisma, { recipientUserId: req.principal!.userId }, q(raw), await this.allowedHosts());
  }

  @Get('unread-count')
  async unread(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return { unread: await inboxUnread(this.prisma, { recipientUserId: req.principal!.userId }), asOf: new Date().toISOString() };
  }

  @Post(':messageId/read')
  @HttpCode(HttpStatus.OK)
  @KeyedRateLimit({ bucket: 'investor-inbox-mark-read', limit: 120, windowSeconds: 60, identity: 'user' })
  @UseGuards(CookieMutationGuard, KeyedRateLimitGuard)
  async read(@Req() req: AuthenticatedRequest, @Param('messageId', new ParseUUIDPipe()) id: string, @Res({ passthrough: true }) res: Response) {
    noStore(res);
    return inboxMarkRead(this.prisma, { recipientUserId: req.principal!.userId }, id, new Date());
  }
}
