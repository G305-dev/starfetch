import { NextFunction, Response, raw } from 'express';
import { RequestWithId } from '../../../common/types/request-with-id';
import { ADMIN_POLICY } from '../admin.constants';
import { AdminActivity } from './canonical-request';

export interface AdminSessionContext {
  sessionId: string;
  staffId: string;
  factorId: string;
  amr: string[];
  recoveryCodeUsed: boolean;
  createdAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
}

export interface AdminChallengeContext {
  challengeId: string;
  staffId: string;
  purpose: 'LOGIN' | 'ENROLMENT';
  token: string;
}

export interface AdminServiceContext {
  keyId: string;
  activity: AdminActivity;
  clientIp: string;
  contentSha256: string;
}

export interface AdminRequest extends RequestWithId {
  adminRawBody?: Buffer;
  adminBodyError?: 'invalid-json' | 'unsupported-media-type' | 'too-large' | 'unreadable';
  adminService?: AdminServiceContext;
  adminSession?: AdminSessionContext;
  adminChallenge?: AdminChallengeContext;
  cookies: Record<string, string>;
}

/**
 * Admin-path body handling (A1 item 3).
 *
 * Mounted ONLY on `/<prefix>/admin` and BEFORE the investor `json()` /
 * `urlencoded()` parsers. It keeps the exact transmitted bytes (needed for the
 * signed body digest) and parses JSON itself. body-parser marks the request
 * as parsed (`req._body`), so the investor parsers skip admin requests; and
 * because this middleware is path-scoped, investor requests never reach it —
 * investor body parsing is byte-for-byte unchanged (proved in
 * admin-body-isolation.spec.ts and by the unchanged investor e2e suites).
 */
const rawParser = raw({ type: () => true, limit: ADMIN_POLICY.maxBodyBytes });

export function adminRawBodyMiddleware(req: AdminRequest, res: Response, next: NextFunction): void {
  rawParser(req, res, (err?: unknown) => {
    if (err) {
      // Never answer from here: a 413/400 before the service-auth guard would
      // reveal that the admin surface exists while it is disabled. The guard
      // turns this into 404 (disabled/unsigned) or 413/400 (authenticated).
      const type = (err as { type?: string }).type;
      req.adminRawBody = undefined;
      req.adminBodyError = type === 'entity.too.large' ? 'too-large' : 'unreadable';
      req.body = {};
      return next();
    }
    const body: unknown = req.body;
    const bytes = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
    req.adminRawBody = bytes;
    if (bytes.length === 0) {
      req.body = {};
      return next();
    }
    const type = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!/^application\/json(\s*;\s*charset=utf-8)?$/.test(type.trim())) {
      req.adminBodyError = 'unsupported-media-type';
      req.body = {};
      return next();
    }
    try {
      const parsed = JSON.parse(bytes.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      req.body = parsed;
    } catch {
      req.adminBodyError = 'invalid-json';
      req.body = {};
    }
    next();
  });
}
