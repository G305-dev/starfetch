import { ArgumentsHost, CallHandler, Catch, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Response } from 'express';
import { Observable } from 'rxjs';
import { AllExceptionsFilter } from '../../../common/filters/all-exceptions.filter';
import { ADMIN_COOKIES, ADMIN_POLICY } from '../admin.constants';
import { RateLimitedException } from './admin-errors';

/**
 * Admin-scoped exception filter: the shared envelope (delegated to the
 * existing AllExceptionsFilter) plus `Retry-After` on 429 and `no-store`.
 */
@Catch()
export class AdminExceptionsFilter extends AllExceptionsFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (!res.headersSent) {
      res.setHeader('Cache-Control', 'no-store');
      if (exception instanceof RateLimitedException) res.setHeader('Retry-After', String(exception.retryAfterSeconds));
    }
    super.catch(exception, host);
  }
}

/** Every admin response is private and uncacheable. */
@Injectable()
export class AdminNoStoreInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = ctx.switchToHttp().getResponse<Response>();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    return next.handle();
  }
}

const base = { secure: true, sameSite: 'strict' as const, path: '/' };

export const adminCookies = {
  setChallenge(res: Response, token: string, expiresAt: Date) {
    res.cookie(ADMIN_COOKIES.challenge, token, { ...base, httpOnly: true, expires: expiresAt });
  },
  clearChallenge(res: Response) {
    res.cookie(ADMIN_COOKIES.challenge, '', { ...base, httpOnly: true, maxAge: 0 });
  },
  setSession(res: Response, token: string) {
    // The cookie lives for the absolute lifetime; the server enforces idle expiry.
    res.cookie(ADMIN_COOKIES.session, token, { ...base, httpOnly: true, maxAge: ADMIN_POLICY.sessionAbsoluteSeconds * 1000 });
  },
  clearSession(res: Response) {
    res.cookie(ADMIN_COOKIES.session, '', { ...base, httpOnly: true, maxAge: 0 });
  },
  /** Readable by the admin browser client for the double-submit header (not HttpOnly by design). */
  setCsrf(res: Response, token: string) {
    res.cookie(ADMIN_COOKIES.csrf, token, { ...base, httpOnly: false });
  },
  clearCsrf(res: Response) {
    res.cookie(ADMIN_COOKIES.csrf, '', { ...base, httpOnly: false, maxAge: 0 });
  },
};
