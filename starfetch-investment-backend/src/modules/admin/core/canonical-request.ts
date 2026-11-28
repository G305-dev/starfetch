import { createHmac } from 'node:crypto';
import { ADMIN_SIGNATURE_VERSION } from '../admin.constants';
import { sha256Hex } from '../crypto/tokens';

/**
 * BFF → backend request signing, protocol SF-ADMIN-HMAC-V1 (D-04).
 *
 * This file is pure (no Nest, no I/O) so the BFF implementation (E-02) can be
 * checked against the same deterministic vectors:
 * docs/admin/ADMIN_A1_HMAC_TEST_VECTORS.json.
 *
 * Canonical string = the 16 lines below, each terminated by "\n":
 *
 *   SF-ADMIN-HMAC-V1
 *   <key id>
 *   <METHOD, upper case>
 *   <path exactly as sent, without the query, e.g. /api/v1/admin/auth/login>
 *   <canonical query: see canonicalQuery(), or empty>
 *   <timestamp: unix seconds, decimal>
 *   <nonce>
 *   <hex SHA-256 of the raw transmitted body bytes (SHA-256 of "" when empty)>
 *   <client IP as attested by the BFF>
 *   <X-Request-ID>
 *   <activity: navigation | passive | interactive>
 *   <credential digest: hex SHA-256 of "session:"+cookie or "challenge:"+cookie, or "-">
 *   <hex SHA-256 of X-CSRF-Token, or "-">
 *   <hex SHA-256 of X-SF-Step-Up, or "-">
 *   <hex SHA-256 of If-Match (the resource version), or "-">
 *   <hex SHA-256 of Idempotency-Key, or "-">
 *
 * Signature header: X-SF-Admin-Signature: v1=<lower-case hex HMAC-SHA-256(key, canonical)>
 */

export type AdminActivity = 'navigation' | 'passive' | 'interactive';
export const ADMIN_ACTIVITIES: readonly AdminActivity[] = ['navigation', 'passive', 'interactive'];

export interface CanonicalRequestInput {
  keyId: string;
  method: string;
  path: string;
  canonicalQuery: string;
  timestamp: string;
  nonce: string;
  contentSha256: string;
  clientIp: string;
  requestId: string;
  activity: AdminActivity;
  credentialDigest: string;
  csrfDigest: string;
  stepUpDigest: string;
  versionDigest: string;
  idempotencyDigest: string;
}

export const ABSENT = '-';

export function optionalDigest(value: string | undefined | null): string {
  return value === undefined || value === null ? ABSENT : sha256Hex(value);
}

export function credentialDigest(kind: 'session' | 'challenge' | null, value: string | undefined): string {
  if (!kind || value === undefined) return ABSENT;
  return sha256Hex(`${kind}:${value}`);
}

function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Canonical query: split on "&", decode ("+" = space, strict percent
 * decoding), reject empty segments, empty keys and ANY duplicated key,
 * re-encode per RFC 3986, sort by encoded key, join with "&".
 */
export function canonicalQuery(rawQuery: string): { ok: true; value: string } | { ok: false } {
  if (rawQuery === '') return { ok: true, value: '' };
  const pairs: Array<[string, string]> = [];
  const keys = new Set<string>();
  for (const segment of rawQuery.split('&')) {
    if (segment === '') return { ok: false };
    const eq = segment.indexOf('=');
    const rawKey = eq < 0 ? segment : segment.slice(0, eq);
    const rawValue = eq < 0 ? '' : segment.slice(eq + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
    } catch {
      return { ok: false };
    }
    if (key === '' || keys.has(key)) return { ok: false };
    keys.add(key);
    pairs.push([rfc3986(key), rfc3986(value)]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { ok: true, value: pairs.map(([k, v]) => `${k}=${v}`).join('&') };
}

export function buildCanonicalString(i: CanonicalRequestInput): string {
  return (
    [
      ADMIN_SIGNATURE_VERSION,
      i.keyId,
      i.method.toUpperCase(),
      i.path,
      i.canonicalQuery,
      i.timestamp,
      i.nonce,
      i.contentSha256,
      i.clientIp,
      i.requestId,
      i.activity,
      i.credentialDigest,
      i.csrfDigest,
      i.stepUpDigest,
      i.versionDigest,
      i.idempotencyDigest,
    ].join('\n') + '\n'
  );
}

export function signCanonical(key: Buffer, canonical: string): string {
  return `v1=${createHmac('sha256', key).update(canonical, 'utf8').digest('hex')}`;
}
