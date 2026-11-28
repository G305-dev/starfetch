import { Inject, Injectable, Logger } from '@nestjs/common';
import { AdminConfigService } from '../config/admin-config.service';
import { featureUnavailable, RateLimitedException } from '../core/admin-errors';
import { hmacHex } from '../crypto/tokens';

export const ADMIN_REDIS_CLIENT = Symbol('ADMIN_REDIS_CLIENT');

/** Minimal surface of @upstash/redis used here (EVAL only). */
export interface AdminRedisLike {
  eval(script: string, keys: string[], args: Array<string | number>): Promise<unknown>;
}

/**
 * Fixed-window counter: INCR + first-hit PEXPIRE in one atomic EVAL. Returns
 * {count, ttlMs}. Rejected attempts keep incrementing the same window.
 */
export const ADMIN_FIXED_WINDOW_LUA = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`;

/** Separate namespace from every investor/corporate/market-data key. */
export const ADMIN_RL_PREFIX = 'sf:admin:v1:rl:';

export type AdminRateBucket =
  | 'login-email'
  | 'login-ip'
  | 'locked-challenges'
  | 'invitation-ip'
  | 'reset-email'
  | 'reset-complete-ip'
  | 'step-up-session';

export interface AdminRateResult {
  allowed: boolean;
  count: number;
  retryAfterSeconds: number;
}

/**
 * Distributed, fail-closed admin limiter (A1 item 4). Identifiers are
 * HMAC-derived (no raw email/IP in Redis). Any Redis error, timeout or
 * malformed reply → 503 FEATURE_UNAVAILABLE; there is no in-memory fallback.
 * The investor in-memory limiter (RATE_LIMITER) is not touched.
 */
@Injectable()
export class AdminRateLimiter {
  private readonly logger = new Logger('AdminRateLimiter');

  constructor(
    private readonly config: AdminConfigService,
    @Inject(ADMIN_REDIS_CLIENT) private readonly redis: AdminRedisLike | undefined,
  ) {}

  keyFor(bucket: AdminRateBucket, identifier: string): string {
    const secret = this.config.secrets().rateLimitSecret;
    return `${ADMIN_RL_PREFIX}${bucket}:${hmacHex(secret, 'starfetch:admin:rate-limit:v1', bucket, identifier)}`;
  }

  async consume(bucket: AdminRateBucket, identifier: string, limit: number, windowSeconds: number): Promise<AdminRateResult> {
    if (!this.redis || !identifier) throw featureUnavailable();
    let raw: unknown;
    try {
      raw = await this.redis.eval(ADMIN_FIXED_WINDOW_LUA, [this.keyFor(bucket, identifier)], [windowSeconds * 1000]);
    } catch {
      this.logger.warn(`Admin rate-limit store unavailable (bucket ${bucket}); failing closed.`);
      throw featureUnavailable();
    }
    if (!Array.isArray(raw) || raw.length !== 2) throw featureUnavailable();
    const count = Number(raw[0]);
    const ttlMs = Number(raw[1]);
    if (!Number.isSafeInteger(count) || count < 1 || !Number.isFinite(ttlMs) || ttlMs < 0) throw featureUnavailable();
    return { allowed: count <= limit, count, retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) };
  }

  /** consume() and throw 429 RATE_LIMITED (with Retry-After) when over the limit. */
  async enforce(bucket: AdminRateBucket, identifier: string, limit: number, windowSeconds: number): Promise<void> {
    const r = await this.consume(bucket, identifier, limit, windowSeconds);
    if (!r.allowed) throw new RateLimitedException(r.retryAfterSeconds);
  }
}
