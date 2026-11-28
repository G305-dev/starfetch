import { CanActivate, ExecutionContext, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ADMIN_COOKIES, ADMIN_HEADERS } from '../admin.constants';
import { StaffChallengeService } from '../auth/services/staff-challenge.service';
import { StaffSessionService } from '../auth/services/staff-session.service';
import { PermissionResolver } from '../rbac/permission.resolver';
import { AdminCryptoService } from './admin-crypto.service';
import {
  ADMIN_CREDENTIAL,
  ADMIN_CSRF,
  ADMIN_IDLE_POLICY,
  ADMIN_PERMISSION,
  ADMIN_PRE_SESSION,
  ADMIN_SELF_SERVICE,
  AdminCredentialKind,
} from './admin-decorators';
import { ADMIN_ERROR, adminError, csrfRejected, routeNotFound, unauthenticated } from './admin-errors';
import { AdminRequest } from './admin-request';

function meta<T>(reflector: Reflector, key: string, ctx: ExecutionContext): T | undefined {
  return reflector.getAllAndOverride<T>(key, [ctx.getHandler(), ctx.getClass()]);
}

/**
 * Guard 2 — credential (A1 item 8). Runs after AdminServiceAuthGuard.
 *
 * Every admin route MUST declare exactly one credential kind; a route without
 * one is closed (404) so a forgotten decorator can never expose a handler.
 * - 'session': a live, MFA-assured staff session. Recovery credentials never
 *   pass: a recovery-code login creates no session row at all (D-20), and
 *   `resolve` additionally rejects any row with recoveryCodeUsed or an amr
 *   lacking mfa+otp/webauthn.
 * - 'challenge': a pending LOGIN/ENROLMENT challenge (pre-session MFA routes).
 * - 'none': pre-session routes without a credential (login, invitation, reset).
 */
@Injectable()
export class StaffCredentialGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: StaffSessionService,
    private readonly challenges: StaffChallengeService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AdminRequest>();
    if (!req.adminService) throw routeNotFound(req);
    const kind = meta<AdminCredentialKind>(this.reflector, ADMIN_CREDENTIAL, ctx);
    if (kind === 'none') return true;
    if (kind === 'challenge') {
      const token = req.cookies?.[ADMIN_COOKIES.challenge];
      const c = await this.challenges.loadPending(token, req.adminService.clientIp, ['LOGIN', 'ENROLMENT']);
      req.adminChallenge = { challengeId: c.id, staffId: c.staffAccountId, purpose: c.purpose as 'LOGIN' | 'ENROLMENT', token: token! };
      return true;
    }
    if (kind === 'session') {
      const s = await this.sessions.resolve(req.cookies?.[ADMIN_COOKIES.session]);
      if (!s) throw unauthenticated();
      req.adminSession = s;
      return true;
    }
    throw routeNotFound(req);
  }
}

/**
 * Guard 3 — CSRF (A1 item 9, D-51). Required on every route marked @AdminCsrf.
 * Accepts only X-CSRF-Token (the legacy header is rejected earlier). The token
 * must be backend-issued and bound to the presented credential: challenge-bound
 * before MFA, session-bound after.
 */
@Injectable()
export class AdminCsrfGuard implements CanActivate {
  private readonly logger = new Logger('AdminCsrf');

  constructor(
    private readonly reflector: Reflector,
    private readonly crypto: AdminCryptoService,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (!meta<boolean>(this.reflector, ADMIN_CSRF, ctx)) return true;
    const req = ctx.switchToHttp().getRequest<AdminRequest>();
    const raw = req.headers[ADMIN_HEADERS.csrf];
    const token = typeof raw === 'string' ? raw : undefined;
    let ok = false;
    if (req.adminSession) ok = this.crypto.verifyCsrf(token, 'session', req.adminSession.sessionId);
    else if (req.adminChallenge) ok = this.crypto.verifyCsrf(token, 'challenge', req.adminChallenge.challengeId);
    if (!ok) {
      this.logger.warn(`ADMIN_CSRF_REJECTED requestId=${req.requestId ?? '-'}`);
      throw csrfRejected();
    }
    return true;
  }
}

/**
 * Guard 4 — authorization (A1 item 13), deny by default.
 * - @RequirePermission(key): the key must be in the staff member's resolved
 *   permissions (resolved per request from the DB, no cache).
 * - @StaffSelfService(): personal security routes; a session suffices.
 * - @PreSession(): routes that run without a session.
 * A route with none of these is closed. After a successful authorization the
 * idle window slides according to the route's IdlePolicy and the signed
 * activity (polling never extends it).
 */
@Injectable()
export class AdminAuthorizationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly permissions: PermissionResolver,
    private readonly sessions: StaffSessionService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<AdminRequest>();
    const permission = meta<string>(this.reflector, ADMIN_PERMISSION, ctx);
    const selfService = meta<boolean>(this.reflector, ADMIN_SELF_SERVICE, ctx);
    const preSession = meta<boolean>(this.reflector, ADMIN_PRE_SESSION, ctx);

    if (preSession && !permission && !selfService) return true;
    const session = req.adminSession;
    if (!session) throw routeNotFound(req);

    if (permission) {
      if (!PermissionResolver.isGrantable(permission)) throw routeNotFound(req);
      const resolved = await this.permissions.resolve(session.staffId);
      if (!resolved.permissions.includes(permission)) {
        throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.FORBIDDEN, 'You do not have permission for this action.');
      }
    } else if (!selfService) {
      throw routeNotFound(req);
    }

    const policy = meta<'navigation-only' | 'active-unless-passive'>(this.reflector, ADMIN_IDLE_POLICY, ctx) ?? 'active-unless-passive';
    const activity = req.adminService!.activity;
    const slides = policy === 'navigation-only' ? activity === 'navigation' : activity !== 'passive';
    if (slides) await this.sessions.touch(session);
    return true;
  }
}
