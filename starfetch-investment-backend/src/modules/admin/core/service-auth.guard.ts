import { CanActivate, ExecutionContext, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { isIP } from 'node:net';
import { ADMIN_CLIENT_ID, ADMIN_COOKIES, ADMIN_FORWARDABLE_COOKIES, ADMIN_HEADERS, ADMIN_POLICY, UUID_RE } from '../admin.constants';
import { AdminConfigService } from '../config/admin-config.service';
import { constantTimeEqual, sha256Hex } from '../crypto/tokens';
import { ADMIN_CLOCK, AdminClock } from './admin-clock';
import { ADMIN_ERROR, adminError, csrfRejected, featureUnavailable, routeNotFound } from './admin-errors';
import { AdminRequest } from './admin-request';
import {
  ADMIN_ACTIVITIES,
  AdminActivity,
  buildCanonicalString,
  canonicalQuery,
  credentialDigest,
  optionalDigest,
  signCanonical,
} from './canonical-request';
import { AdminNonceStore } from './nonce-store.service';

/** Headers that must appear at most once. */
const SINGLE_HEADERS = new Set<string>([
  ADMIN_HEADERS.client,
  ADMIN_HEADERS.keyId,
  ADMIN_HEADERS.timestamp,
  ADMIN_HEADERS.nonce,
  ADMIN_HEADERS.clientIp,
  ADMIN_HEADERS.activity,
  ADMIN_HEADERS.contentSha256,
  ADMIN_HEADERS.signature,
  ADMIN_HEADERS.requestId,
  ADMIN_HEADERS.csrf,
  ADMIN_HEADERS.legacyCsrf,
  ADMIN_HEADERS.stepUp,
  ADMIN_HEADERS.ifMatch,
  ADMIN_HEADERS.idempotencyKey,
  'cookie',
  'content-type',
  'content-length',
  'transfer-encoding',
]);

/**
 * Transport-header policy for the service channel (hardening T1, decision H-05).
 *
 * `rejected`: any of these proves the call did not come from the BFF's
 * server-side fetch (or carries a bearer credential) → unknown-route 404.
 *
 * `toleratedSingle`: some server runtimes (Node/undici `fetch`) add
 * `Sec-Fetch-Mode: cors` to every request. Exactly one occurrence with exactly
 * that value is tolerated; any other value, or a duplicate, is rejected. The
 * header is not signed and is never used for any decision.
 */
export const ADMIN_TRANSPORT_HEADER_POLICY = Object.freeze({
  rejected: Object.freeze(['origin', 'referer', 'authorization', 'sec-fetch-site', 'sec-fetch-dest', 'sec-fetch-user'] as const),
  toleratedSingle: Object.freeze({ 'sec-fetch-mode': 'cors' } as const),
});

const NONCE_RE = /^[A-Za-z0-9_-]{22,64}$/;
const TIMESTAMP_RE = /^[0-9]{1,12}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SIGNATURE_RE = /^v1=[0-9a-f]{64}$/;

type Reject = { reason: string };

/**
 * AdminServiceAuthGuard — FIRST guard on every admin route (A1 item 3).
 *
 * Every failure before the signature is proven yields the byte-identical
 * unknown-route 404, so the admin surface is not an oracle (flags off,
 * misconfigured, unsigned, badly signed, stale, replayed: all the same).
 */
@Injectable()
export class AdminServiceAuthGuard implements CanActivate {
  private readonly logger = new Logger('AdminServiceAuth');

  constructor(
    private readonly config: AdminConfigService,
    private readonly nonces: AdminNonceStore,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AdminRequest>();
    const runtime = this.config.runtime;
    if (runtime.state !== 'enabled') throw routeNotFound(req);

    const verdict = this.verify(req, runtime.hmacKeys);
    if ('reason' in verdict) {
      this.logger.warn(`ADMIN_SERVICE_AUTH_REJECTED reason=${verdict.reason} requestId=${req.requestId ?? '-'}`);
      throw routeNotFound(req);
    }

    // Single-use nonce, PostgreSQL only, written only after verification.
    const outcome = await this.nonces.consume(verdict.keyId, verdict.nonce, verdict.timestamp);
    if (outcome === 'replay') {
      this.logger.warn(`ADMIN_SERVICE_AUTH_REJECTED reason=nonce-replay requestId=${req.requestId ?? '-'}`);
      throw routeNotFound(req);
    }
    if (outcome === 'unavailable') throw featureUnavailable();

    // D-51: the backend accepts only X-CSRF-Token. A forwarded legacy header
    // (alone or together with X-CSRF-Token) is rejected.
    if (req.headers[ADMIN_HEADERS.legacyCsrf] !== undefined) throw csrfRejected();

    if (req.adminBodyError === 'unsupported-media-type') {
      throw adminError(HttpStatus.UNSUPPORTED_MEDIA_TYPE, ADMIN_ERROR.VALIDATION_FAILED, 'Send application/json.');
    }
    if (req.adminBodyError === 'invalid-json') {
      throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.VALIDATION_FAILED, 'Malformed JSON body.');
    }

    req.adminService = {
      keyId: verdict.keyId,
      activity: verdict.activity,
      clientIp: verdict.clientIp,
      contentSha256: verdict.contentSha256,
    };
    return true;
  }

  private verify(
    req: AdminRequest,
    keys: ReadonlyMap<string, Buffer>,
  ):
    | Reject
    | { keyId: string; nonce: string; timestamp: Date; activity: AdminActivity; clientIp: string; contentSha256: string } {
    for (const h of ADMIN_TRANSPORT_HEADER_POLICY.rejected) if (req.headers[h] !== undefined) return { reason: `forbidden-header:${h}` };

    const counts = new Map<string, number>();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i].toLowerCase();
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const [name, n] of counts) if (n > 1 && SINGLE_HEADERS.has(name)) return { reason: `duplicate-header:${name}` };

    for (const [name, allowed] of Object.entries(ADMIN_TRANSPORT_HEADER_POLICY.toleratedSingle)) {
      const n = counts.get(name) ?? 0;
      if (n === 0) continue;
      // Duplicates are checked on the raw headers: Node joins some repeated headers with ", ".
      if (n > 1 || req.headers[name] !== allowed) return { reason: `forbidden-header:${name}` };
    }

    const header = (name: string): string | undefined => {
      const v = req.headers[name];
      return typeof v === 'string' ? v : undefined;
    };

    // Cookies: only the admin credential cookies, each at most once, never both.
    const cookieHeader = header('cookie');
    let sessionCookie: string | undefined;
    let challengeCookie: string | undefined;
    if (cookieHeader !== undefined) {
      const seen = new Set<string>();
      for (const part of cookieHeader.split(';')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf('=');
        const name = eq < 0 ? trimmed : trimmed.slice(0, eq);
        if (!ADMIN_FORWARDABLE_COOKIES.has(name) || seen.has(name)) return { reason: 'cookie-not-allowed' };
        seen.add(name);
      }
      sessionCookie = req.cookies?.[ADMIN_COOKIES.session];
      challengeCookie = req.cookies?.[ADMIN_COOKIES.challenge];
      if (sessionCookie !== undefined && challengeCookie !== undefined) return { reason: 'ambiguous-credential' };
    }

    const client = header(ADMIN_HEADERS.client);
    const keyId = header(ADMIN_HEADERS.keyId);
    const ts = header(ADMIN_HEADERS.timestamp);
    const nonce = header(ADMIN_HEADERS.nonce);
    const clientIp = header(ADMIN_HEADERS.clientIp);
    const activity = header(ADMIN_HEADERS.activity) as AdminActivity | undefined;
    const contentSha256 = header(ADMIN_HEADERS.contentSha256);
    const signature = header(ADMIN_HEADERS.signature);
    const requestId = header(ADMIN_HEADERS.requestId);

    if (client !== ADMIN_CLIENT_ID) return { reason: 'client' };
    if (!keyId || !keys.has(keyId)) return { reason: 'key-id' };
    if (!ts || !TIMESTAMP_RE.test(ts)) return { reason: 'timestamp-format' };
    if (!nonce || !NONCE_RE.test(nonce)) return { reason: 'nonce-format' };
    if (!clientIp || clientIp.length > 45 || isIP(clientIp) === 0) return { reason: 'client-ip' };
    if (!activity || !ADMIN_ACTIVITIES.includes(activity)) return { reason: 'activity' };
    if (!contentSha256 || !HEX64_RE.test(contentSha256)) return { reason: 'content-sha256-format' };
    if (!signature || !SIGNATURE_RE.test(signature)) return { reason: 'signature-format' };
    if (!requestId || !UUID_RE.test(requestId) || requestId !== req.requestId) return { reason: 'request-id' };

    const url = req.originalUrl ?? req.url;
    const q = url.indexOf('?');
    const path = q < 0 ? url : url.slice(0, q);
    const query = canonicalQuery(q < 0 ? '' : url.slice(q + 1));
    if (!query.ok) return { reason: 'query' };

    // A body that could not be read completely can never match a digest.
    if (req.adminBodyError === 'too-large' || req.adminBodyError === 'unreadable') return { reason: `body-${req.adminBodyError}` };
    const body = req.adminRawBody ?? Buffer.alloc(0);
    const actualDigest = sha256Hex(body);
    if (!constantTimeEqual(actualDigest, contentSha256)) return { reason: 'body-digest' };

    const canonical = buildCanonicalString({
      keyId,
      method: req.method,
      path,
      canonicalQuery: query.value,
      timestamp: ts,
      nonce,
      contentSha256: actualDigest,
      clientIp,
      requestId,
      activity,
      credentialDigest:
        sessionCookie !== undefined
          ? credentialDigest('session', sessionCookie)
          : credentialDigest(challengeCookie !== undefined ? 'challenge' : null, challengeCookie),
      csrfDigest: optionalDigest(header(ADMIN_HEADERS.csrf)),
      stepUpDigest: optionalDigest(header(ADMIN_HEADERS.stepUp)),
      versionDigest: optionalDigest(header(ADMIN_HEADERS.ifMatch)),
      idempotencyDigest: optionalDigest(header(ADMIN_HEADERS.idempotencyKey)),
    });

    // Constant-time comparison against EVERY configured key is unnecessary
    // (keyId selects one); the selected comparison itself is constant-time.
    const expected = signCanonical(keys.get(keyId)!, canonical);
    if (!constantTimeEqual(expected, signature)) return { reason: 'signature' };

    const tsSeconds = Number(ts);
    const nowSeconds = Math.floor(this.clock.now().getTime() / 1000);
    if (Math.abs(nowSeconds - tsSeconds) > ADMIN_POLICY.hmacWindowSeconds) return { reason: 'timestamp-window' };

    return { keyId, nonce, timestamp: new Date(tsSeconds * 1000), activity, clientIp, contentSha256: actualDigest };
  }
}
