/**
 * A2-06 — independent recovery authority for the "last accessible Super Admin" case.
 *
 * Problem: production has two Super Admins and one of them is recovery-restricted. Any recovery needs an
 * independent second person, but there is no second unrestricted staff member who could be the checker (or, in a
 * total lockout, not even a maker). A database operator typing two names or two flags is not independence.
 *
 * Mechanism: a RECOVERY AUTHORITY is a designated person (not the operator) holding an offline Ed25519 private key.
 * Only the PUBLIC key is deployed, through the infrastructure secret store (ADMIN_RECOVERY_AUTHORITY_KEYS_JSON),
 * never through the database or the API. The authority signs a canonical, human-readable statement bound to the
 * request id, request version, target staff member, target version, recovery record, payload digest, maker and an
 * expiry. The operator only transports the signature (CLI `recovery-authority-approve`); the operator cannot forge
 * it. Every use is audited with the key id and the SHA-256 of the signature (not the signature itself).
 *
 *  - E1 (production case): the remaining Super Admin is the maker (API + step-up); one authority key is the checker.
 *  - E2 (total lockout): no staff maker exists; two DIFFERENT authority keys act as maker and checker.
 *
 * The path is DISABLED unless ADMIN_EMERGENCY_RECOVERY_ENABLED=approved-v1 and at least one valid key is configured.
 * A mandatory cool-off (default 24 h) separates the request from the approval. A recovery code never creates a
 * session on any path; the recovered person must still reset the password and re-enrol MFA (A2-05).
 */
import { createHash, createPublicKey, KeyObject, verify as edVerify } from 'node:crypto';

/** Same activation literal as ADMIN_API_ENABLED (kept local to avoid an import cycle with the config service). */
const ENABLED_VALUE = 'approved-v1';

export const RECOVERY_AUTHORITY_STATEMENT_VERSION = 'SF-ADMIN-RECOVERY-AUTHORITY-V1';
const KEY_ID_RE = /^[A-Za-z0-9._-]{3,64}$/;

export interface RecoveryAuthorityKey {
  keyId: string;
  holder: string;
  publicKey: KeyObject;
  fingerprint: string;
}

export type RecoveryAuthorityConfig =
  | { state: 'disabled'; problems: string[] }
  | { state: 'enabled'; keys: ReadonlyMap<string, RecoveryAuthorityKey>; coolOffSeconds: number };

/**
 * Mandatory cool-off between an emergency request and its authority approval. The maximum (5 days) stays below the
 * 7-day emergency request lifetime so an authority always has at least 2 days to act after the cool-off.
 */
export const EMERGENCY_COOLOFF = { min: 3600, max: 432000, default: 86400 } as const;

/** An authority statement is usable for at most 72 hours after it was prepared. */
export const AUTHORITY_STATEMENT_MAX_VALIDITY_SECONDS = 72 * 60 * 60;

/**
 * Never throws. Disabled unless explicitly enabled AND fully valid (a broken configuration is reported by
 * variable name only and keeps the path closed).
 *
 * ADMIN_RECOVERY_AUTHORITY_KEYS_JSON = [{"keyId":"ra-2026-a","holder":"<role label>","publicKeySpki":"<base64 DER SPKI Ed25519>"}]
 */
export function parseRecoveryAuthorityConfig(env: NodeJS.ProcessEnv): RecoveryAuthorityConfig {
  if (env.ADMIN_EMERGENCY_RECOVERY_ENABLED !== ENABLED_VALUE) return { state: 'disabled', problems: [] };
  const problems: string[] = [];
  const keys = new Map<string, RecoveryAuthorityKey>();
  try {
    const parsed: unknown = JSON.parse(env.ADMIN_RECOVERY_AUTHORITY_KEYS_JSON ?? '');
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 5) throw new Error();
    const fingerprints = new Set<string>();
    const holders = new Set<string>();
    for (const entry of parsed) {
      const e = entry as { keyId?: unknown; holder?: unknown; publicKeySpki?: unknown };
      if (typeof e.keyId !== 'string' || !KEY_ID_RE.test(e.keyId) || keys.has(e.keyId)) throw new Error();
      if (typeof e.holder !== 'string' || e.holder.trim().length < 2 || e.holder.length > 120) throw new Error();
      // Independence: every key belongs to a different person (one key per holder).
      const holderKey = e.holder.trim().toLowerCase().replace(/\s+/g, ' ');
      if (holders.has(holderKey)) throw new Error();
      holders.add(holderKey);
      if (typeof e.publicKeySpki !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(e.publicKeySpki)) throw new Error();
      const der = Buffer.from(e.publicKeySpki, 'base64');
      const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
      if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error();
      const fingerprint = createHash('sha256').update(der).digest('hex').slice(0, 32);
      if (fingerprints.has(fingerprint)) throw new Error();
      fingerprints.add(fingerprint);
      keys.set(e.keyId, { keyId: e.keyId, holder: e.holder.trim(), publicKey, fingerprint });
    }
  } catch {
    problems.push('ADMIN_RECOVERY_AUTHORITY_KEYS_JSON');
  }
  let coolOffSeconds: number = EMERGENCY_COOLOFF.default;
  const rawCool = env.ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS;
  if (rawCool !== undefined && rawCool !== '') {
    if (!/^[0-9]{1,7}$/.test(rawCool) || Number(rawCool) < EMERGENCY_COOLOFF.min || Number(rawCool) > EMERGENCY_COOLOFF.max) {
      problems.push('ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS');
    } else {
      coolOffSeconds = Number(rawCool);
    }
  }
  if (problems.length > 0) return { state: 'disabled', problems };
  return { state: 'enabled', keys, coolOffSeconds };
}

export interface AuthorityStatementFields {
  purpose: 'REQUEST' | 'APPROVE';
  requestId: string;
  requestVersion: number;
  action: 'STAFF_RECOVERY_COMPLETE';
  targetStaffId: string;
  targetVersion: number;
  recoveryRecordId: string;
  payloadDigest: string;
  maker: string;
  notBefore: string;
  statementExpiresAt: string;
  keyId: string;
}

/**
 * The exact bytes an authority signs. Line-oriented so the signer can read every field before signing; no field
 * may contain a newline (all are ids, digests, integers or ISO timestamps).
 */
export function canonicalAuthorityStatement(f: AuthorityStatementFields): string {
  const lines = [
    RECOVERY_AUTHORITY_STATEMENT_VERSION,
    `purpose:${f.purpose}`,
    `requestId:${f.requestId}`,
    `requestVersion:${f.requestVersion}`,
    `action:${f.action}`,
    `targetStaffId:${f.targetStaffId}`,
    `targetVersion:${f.targetVersion}`,
    `recoveryRecordId:${f.recoveryRecordId}`,
    `payloadDigest:${f.payloadDigest}`,
    `maker:${f.maker}`,
    `notBefore:${f.notBefore}`,
    `statementExpiresAt:${f.statementExpiresAt}`,
    `keyId:${f.keyId}`,
  ];
  for (const l of lines) if (/[\r\n]/.test(l)) throw new Error('Statement fields must not contain line breaks.');
  return `${lines.join('\n')}\n`;
}

/** Parses a statement file back into fields (strict: exact order, exact header). */
export function parseAuthorityStatement(text: string): AuthorityStatementFields | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const names = ['purpose', 'requestId', 'requestVersion', 'action', 'targetStaffId', 'targetVersion', 'recoveryRecordId', 'payloadDigest', 'maker', 'notBefore', 'statementExpiresAt', 'keyId'];
  if (lines.length !== names.length + 1 || lines[0] !== RECOVERY_AUTHORITY_STATEMENT_VERSION) return null;
  const v: Record<string, string> = {};
  for (let i = 0; i < names.length; i += 1) {
    const prefix = `${names[i]}:`;
    if (!lines[i + 1].startsWith(prefix)) return null;
    v[names[i]] = lines[i + 1].slice(prefix.length);
  }
  if (v.purpose !== 'REQUEST' && v.purpose !== 'APPROVE') return null;
  if (v.action !== 'STAFF_RECOVERY_COMPLETE') return null;
  if (!/^[0-9]{1,9}$/.test(v.requestVersion) || !/^[0-9]{1,9}$/.test(v.targetVersion)) return null;
  return {
    purpose: v.purpose,
    requestId: v.requestId,
    requestVersion: Number(v.requestVersion),
    action: 'STAFF_RECOVERY_COMPLETE',
    targetStaffId: v.targetStaffId,
    targetVersion: Number(v.targetVersion),
    recoveryRecordId: v.recoveryRecordId,
    payloadDigest: v.payloadDigest,
    maker: v.maker,
    notBefore: v.notBefore,
    statementExpiresAt: v.statementExpiresAt,
    keyId: v.keyId,
  };
}

/** Decodes a base64/base64url Ed25519 signature (64 bytes). */
export function decodeSignature(raw: string): Buffer | null {
  const s = raw.trim();
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return null;
  const buf = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return buf.length === 64 ? buf : null;
}

export function verifyAuthoritySignature(key: RecoveryAuthorityKey, statement: string, signature: Buffer): boolean {
  try {
    return edVerify(null, Buffer.from(statement, 'utf8'), key.publicKey, signature);
  } catch {
    return false;
  }
}

export function signatureDigest(signature: Buffer): string {
  return createHash('sha256').update(signature).digest('hex');
}

/** Canonical JSON (sorted keys, no whitespace) — the payload digest an authority REQUEST statement binds to. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

export function recoveryPayloadDigest(payload: { recoveryAuthorizationId: string; identityVerification: { method: string; reference: string }; reason: string }): string {
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

export function statementDigest(statement: string): string {
  return createHash('sha256').update(statement, 'utf8').digest('hex');
}
