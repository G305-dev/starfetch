import { Injectable, Logger } from '@nestjs/common';
import { MfaKeyring } from '../crypto/mfa-secret.cipher';
import { parseRecoveryAuthorityConfig, RecoveryAuthorityConfig } from '../governance/recovery-authority';
import { A4A5Config, parseA4A5Config } from '../a4a5/a4a5-config';
import { A7Config, parseA7Config } from '../a7/a7-config';
import { A8A9Config, parseA8A9Config } from '../a8a9/a8a9-config';
import { A8A9Feature } from '../a8a9/a8a9.constants';

/**
 * Admin activation and secret configuration (A1 item 1).
 *
 * - Read once from the process environment when the admin module is created.
 * - Never throws: a missing or invalid admin configuration must not stop the
 *   investor API from booting (`validateEnv` is deliberately NOT extended).
 * - `disabled` (flags absent/off) and `misconfigured` (flags on, secrets
 *   invalid) both make every admin route answer exactly like an unknown route
 *   (generic 404). Misconfiguration is logged by variable NAME only.
 */

export const ADMIN_ENABLED_VALUE = 'approved-v1';
export const ADMIN_EMAIL_POLICY_UNRESTRICTED = 'any-domain-invitation-only';

export interface AdminSecrets {
  hmacKeys: ReadonlyMap<string, Buffer>;
  mfaKeyring: MfaKeyring;
  recoveryCodeSecret: Buffer;
  csrfSecret: Buffer;
  rateLimitSecret: Buffer;
  redisRestUrl: string;
  redisRestToken: string;
  /** A2-FAS: verifier evidence key (HMAC-SHA256) shared ONLY with the database key-custody role `starfetch_authz`. */
  authzEvidenceKeyId: string;
  authzEvidenceKey: Buffer;
  emailPolicy: typeof ADMIN_EMAIL_POLICY_UNRESTRICTED;
}

export type AdminRuntime =
  | { state: 'disabled' }
  | { state: 'misconfigured'; problems: string[] }
  | ({ state: 'enabled' } & AdminSecrets);

/** Investor / KYC / corporate secrets that admin secrets must never reuse. */
const FOREIGN_SECRET_VARS = [
  'JWT_ACCESS_SECRET',
  'CSRF_HMAC_SECRET',
  'EMAIL_VERIFICATION_HMAC_SECRET',
  'CORPORATE_O2_RATE_LIMIT_HMAC_SECRET',
  'CORPORATE_DRAFT_BOOTSTRAP_FINGERPRINT_HMAC_SECRET',
  'INDIVIDUAL_KYC_WORKER_HMAC_KEY',
  'MONO_SEC_KEY',
  'MONO_WEBHOOK_SECRET',
  'MONO_LOOKUP_SEC_KEY',
  'CORPORATE_O2_RATE_LIMIT_REDIS_REST_TOKEN',
];
const FOREIGN_KEYRING_VARS = ['CORPORATE_O2_HMAC_KEYS_JSON'];

const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Decodes a canonical base64 or base64url secret. Returns null when malformed. */
export function decodeSecret(value: unknown, minBytes = 32): Buffer | null {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (s !== value || s.length === 0) return null;
  let buf: Buffer;
  if (/^[A-Za-z0-9_-]+$/.test(s)) {
    buf = Buffer.from(s, 'base64url');
    if (buf.toString('base64url') !== s) return null;
  } else if (/^[A-Za-z0-9+/]+={0,2}$/.test(s)) {
    buf = Buffer.from(s, 'base64');
    if (buf.toString('base64').replace(/=+$/, '') !== s.replace(/=+$/, '')) return null;
  } else {
    return null;
  }
  return buf.length >= minBytes ? buf : null;
}

export function parseAdminRuntime(env: NodeJS.ProcessEnv): AdminRuntime {
  if (env.ADMIN_API_ENABLED !== ADMIN_ENABLED_VALUE || env.ADMIN_API_RELEASE_APPROVED !== 'true') {
    return { state: 'disabled' };
  }
  const problems: string[] = [];

  // BFF HMAC keyring: {"<kid>":"<base64url ≥32 bytes>"}, at most 2 keys (rotation).
  const hmacKeys = new Map<string, Buffer>();
  try {
    const parsed = JSON.parse(env.ADMIN_BFF_HMAC_KEYS_JSON ?? '');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (entries.length < 1 || entries.length > 2) throw new Error();
    for (const [kid, raw] of entries) {
      const key = decodeSecret(raw);
      if (!KEY_ID_RE.test(kid) || !key) throw new Error();
      hmacKeys.set(kid, key);
    }
  } catch {
    problems.push('ADMIN_BFF_HMAC_KEYS_JSON');
  }

  // MFA keyring: {"current":"<kid>","keys":{"<kid>":"<base64 32 bytes>"}}.
  let mfaKeyring: MfaKeyring | null = null;
  try {
    const parsed = JSON.parse(env.ADMIN_MFA_ENCRYPTION_KEYS_JSON ?? '');
    const keys = new Map<string, Buffer>();
    if (!parsed || typeof parsed.current !== 'string' || typeof parsed.keys !== 'object' || !parsed.keys) throw new Error();
    for (const [kid, raw] of Object.entries(parsed.keys as Record<string, unknown>)) {
      const key = decodeSecret(raw);
      if (!KEY_ID_RE.test(kid) || !key || key.length !== 32) throw new Error();
      keys.set(kid, key);
    }
    if (!keys.has(parsed.current)) throw new Error();
    mfaKeyring = { current: parsed.current, keys };
  } catch {
    problems.push('ADMIN_MFA_ENCRYPTION_KEYS_JSON');
  }

  const recoveryCodeSecret = decodeSecret(env.ADMIN_RECOVERY_CODE_HMAC_SECRET);
  if (!recoveryCodeSecret) problems.push('ADMIN_RECOVERY_CODE_HMAC_SECRET');
  const csrfSecret = decodeSecret(env.ADMIN_CSRF_HMAC_SECRET);
  if (!csrfSecret) problems.push('ADMIN_CSRF_HMAC_SECRET');
  const rateLimitSecret = decodeSecret(env.ADMIN_RATE_LIMIT_HMAC_SECRET);
  if (!rateLimitSecret) problems.push('ADMIN_RATE_LIMIT_HMAC_SECRET');
  // A2-FAS: the authorization-evidence key. The same key id + bytes are installed in admin_authz.evidence_keys by the
  // key-custody operator (never by the runtime DB role). Without it every evidence-guarded write is refused by the
  // database, so a missing/invalid key is a misconfiguration (admin routes stay closed), never a silent downgrade.
  const authzEvidenceKey = decodeSecret(env.ADMIN_AUTHZ_EVIDENCE_KEY);
  if (!authzEvidenceKey) problems.push('ADMIN_AUTHZ_EVIDENCE_KEY');
  const authzEvidenceKeyId = env.ADMIN_AUTHZ_EVIDENCE_KEY_ID ?? '';
  if (!KEY_ID_RE.test(authzEvidenceKeyId)) problems.push('ADMIN_AUTHZ_EVIDENCE_KEY_ID');

  const redisRestUrl = env.ADMIN_RATE_LIMIT_REDIS_REST_URL ?? '';
  try {
    const u = new URL(redisRestUrl);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error();
  } catch {
    problems.push('ADMIN_RATE_LIMIT_REDIS_REST_URL');
  }
  const redisRestToken = env.ADMIN_RATE_LIMIT_REDIS_REST_TOKEN ?? '';
  if (redisRestToken.length < 20) problems.push('ADMIN_RATE_LIMIT_REDIS_REST_TOKEN');

  // D-18: any email domain, invitation-only. The unrestricted mode must be
  // stated explicitly; a missing policy is a misconfiguration, never "allow".
  if (env.ADMIN_STAFF_EMAIL_POLICY !== ADMIN_EMAIL_POLICY_UNRESTRICTED) problems.push('ADMIN_STAFF_EMAIL_POLICY');

  // Separation: admin secrets must be distinct from each other and from every
  // investor/KYC/corporate secret.
  const adminSecrets: Array<[string, Buffer | null]> = [
    ['ADMIN_RECOVERY_CODE_HMAC_SECRET', recoveryCodeSecret],
    ['ADMIN_CSRF_HMAC_SECRET', csrfSecret],
    ['ADMIN_RATE_LIMIT_HMAC_SECRET', rateLimitSecret],
    ['ADMIN_AUTHZ_EVIDENCE_KEY', authzEvidenceKey],
    ...[...hmacKeys.entries()].map(([k, v]) => [`ADMIN_BFF_HMAC_KEYS_JSON[${k}]`, v] as [string, Buffer]),
    ...[...(mfaKeyring?.keys.entries() ?? [])].map(
      ([k, v]) => [`ADMIN_MFA_ENCRYPTION_KEYS_JSON[${k}]`, v] as [string, Buffer],
    ),
  ];
  const seen = new Map<string, string>();
  for (const [name, buf] of adminSecrets) {
    if (!buf) continue;
    const hex = buf.toString('hex');
    if (seen.has(hex)) problems.push(`${name} (reuses ${seen.get(hex)})`);
    else seen.set(hex, name);
  }
  const foreign: Array<[string, string]> = [];
  for (const v of FOREIGN_SECRET_VARS) if (env[v]) foreign.push([v, env[v] as string]);
  for (const v of FOREIGN_KEYRING_VARS) {
    try {
      const parsed = JSON.parse(env[v] ?? '');
      for (const [k, raw] of Object.entries(parsed ?? {})) if (typeof raw === 'string') foreign.push([`${v}[${k}]`, raw]);
    } catch {
      /* not our variable to validate */
    }
  }
  for (const [fname, raw] of foreign) {
    const candidates = new Set<string>([Buffer.from(raw, 'utf8').toString('hex')]);
    const decoded = decodeSecret(raw, 1);
    if (decoded) candidates.add(decoded.toString('hex'));
    for (const c of candidates) {
      if (seen.has(c)) problems.push(`${seen.get(c)} (reuses ${fname})`);
    }
  }
  const adminRaw = [env.ADMIN_RECOVERY_CODE_HMAC_SECRET, env.ADMIN_CSRF_HMAC_SECRET, env.ADMIN_RATE_LIMIT_HMAC_SECRET, env.ADMIN_AUTHZ_EVIDENCE_KEY];
  for (const [fname, raw] of foreign) if (adminRaw.includes(raw)) problems.push(`admin secret reuses ${fname}`);

  if (problems.length > 0 || !mfaKeyring || !recoveryCodeSecret || !csrfSecret || !rateLimitSecret || !authzEvidenceKey) {
    return { state: 'misconfigured', problems: [...new Set(problems)] };
  }
  return {
    state: 'enabled',
    hmacKeys,
    mfaKeyring,
    recoveryCodeSecret,
    csrfSecret,
    rateLimitSecret,
    redisRestUrl,
    redisRestToken,
    authzEvidenceKeyId,
    authzEvidenceKey,
    emailPolicy: ADMIN_EMAIL_POLICY_UNRESTRICTED,
  };
}

/**
 * Phase A2 (A2-12): staff governance (directory, approvals, recovery, roles, monitoring) is a separate production
 * operation and stays OFF unless ADMIN_STAFF_GOVERNANCE_ENABLED=approved-v1. It only matters when the admin API itself
 * is enabled; when it is off, A2 routes answer 503 FEATURE_UNAVAILABLE {feature: STAFF_GOVERNANCE}.
 */
export function parseGovernanceEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.ADMIN_STAFF_GOVERNANCE_ENABLED === ADMIN_ENABLED_VALUE;
}

/**
 * SA-FULL-AUTHORITY-V1 is a deployment-level release gate, not a per-user grant, expiration or external permission
 * authority. It remains OFF unless the exact feature value, a documented compliance approval marker and its reference
 * are present. This lets production keep all single-actor overrides closed until the organisation has recorded the
 * required legal/compliance disposition. Unit/e2e suites use a synthetic reference only.
 */
export interface SuperAdminFullAuthorityConfig {
  enabled: boolean;
  complianceReference: string | null;
  problems: string[];
}
const SUPER_ADMIN_COMPLIANCE_REFERENCE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{7,119}$/;
export function parseSuperAdminFullAuthorityConfig(env: NodeJS.ProcessEnv): SuperAdminFullAuthorityConfig {
  if (env.ADMIN_SUPER_ADMIN_FULL_AUTHORITY_ENABLED !== ADMIN_ENABLED_VALUE) return { enabled: false, complianceReference: null, problems: [] };
  const problems: string[] = [];
  if (env.ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_APPROVED !== 'true') problems.push('ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_APPROVED');
  const ref = env.ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_REFERENCE ?? '';
  if (!SUPER_ADMIN_COMPLIANCE_REFERENCE_RE.test(ref)) problems.push('ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_REFERENCE');
  return { enabled: problems.length === 0, complianceReference: problems.length === 0 ? ref : null, problems };
}

/**
 * Phase A3: Investor & Account Management and read-only Portfolio Management are a separate production operation and
 * stay OFF unless ADMIN_INVESTOR_ACCOUNTS_ENABLED=approved-v1 (503 FEATURE_UNAVAILABLE {feature: INVESTOR_ACCOUNTS}).
 * A3 decisions use the Approval Center, so ADMIN_STAFF_GOVERNANCE_ENABLED must be on as well.
 */
export function parseInvestorAccountsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.ADMIN_INVESTOR_ACCOUNTS_ENABLED === ADMIN_ENABLED_VALUE;
}

@Injectable()
export class AdminConfigService {
  private readonly logger = new Logger('AdminConfig');
  readonly runtime: AdminRuntime;
  readonly governanceEnabled: boolean;
  readonly investorAccountsEnabled: boolean;
  readonly recoveryAuthority: RecoveryAuthorityConfig;
  /** SA-FULL-AUTHORITY-V1; permanently grants full supported permissions to active Super Admins when explicitly released. */
  readonly superAdminFullAuthority: SuperAdminFullAuthorityConfig;
  readonly superAdminFullAuthorityEnabled: boolean;
  /** Phase A4/A5 flags, policy mode and the keyed bank-reference digest key (see a4a5-config.ts). */
  readonly a4a5: A4A5Config;
  /** Phase A7 notification / campaign / outbox / dispatch flags (see a7-config.ts). */
  readonly a7: A7Config;
  /** Phase A8/A9 gates (see a8a9-config.ts). */
  readonly a8a9: A8A9Config;

  constructor() {
    this.runtime = parseAdminRuntime(process.env);
    this.governanceEnabled = parseGovernanceEnabled(process.env);
    this.investorAccountsEnabled = parseInvestorAccountsEnabled(process.env);
    this.recoveryAuthority = parseRecoveryAuthorityConfig(process.env);
    this.superAdminFullAuthority = parseSuperAdminFullAuthorityConfig(process.env);
    this.superAdminFullAuthorityEnabled = this.superAdminFullAuthority.enabled;
    if (this.superAdminFullAuthority.problems.length > 0) {
      // Variable names only. Missing approval metadata leaves the new permission and self-approval policy OFF.
      this.logger.error(`ADMIN_SUPER_ADMIN_FULL_AUTHORITY_MISCONFIGURED: policy stays off. Invalid: ${this.superAdminFullAuthority.problems.join(', ')}`);
    }
    const others = this.runtime.state === 'enabled'
      ? [this.runtime.authzEvidenceKey, this.runtime.csrfSecret, this.runtime.rateLimitSecret, this.runtime.recoveryCodeSecret, ...this.runtime.hmacKeys.values()]
      : [];
    this.a4a5 = parseA4A5Config(process.env, (v) => decodeSecret(v), others);
    if (this.a4a5.problems.length > 0) {
      // Variable names only — never values.
      this.logger.error(`ADMIN_A4A5_MISCONFIGURED: affected A4/A5 features stay off. Invalid: ${this.a4a5.problems.join(', ')}`);
    }
    this.a7 = parseA7Config(process.env);
    if (this.a7.problems.length > 0) {
      this.logger.error(`ADMIN_A7_MISCONFIGURED: affected A7 features stay off. Invalid: ${this.a7.problems.join(', ')}`);
    }
    this.a8a9 = parseA8A9Config(process.env);
    if (this.a8a9.problems.length > 0) {
      this.logger.error(`ADMIN_A8A9_MISCONFIGURED: affected A8/A9 features stay off. Invalid: ${this.a8a9.problems.join(', ')}`);
    }
    if (this.recoveryAuthority.state === 'disabled' && this.recoveryAuthority.problems.length > 0) {
      this.logger.error(`ADMIN_EMERGENCY_RECOVERY_MISCONFIGURED: emergency recovery stays disabled. Invalid: ${this.recoveryAuthority.problems.join(', ')}`);
    }
    if (this.runtime.state === 'misconfigured') {
      // Variable names only — never values.
      this.logger.error(
        `ADMIN_API_MISCONFIGURED: admin routes stay closed (404). Invalid: ${this.runtime.problems.join(', ')}`,
      );
    } else if (this.runtime.state === 'enabled') {
      this.logger.warn('Admin API is ENABLED (ADMIN_API_ENABLED=approved-v1, ADMIN_API_RELEASE_APPROVED=true).');
    }
  }

  get enabled(): boolean {
    return this.runtime.state === 'enabled';
  }

  /** Inspection is separate from financial action authorization; A2 and A3 are still prerequisites. */
  get a4a5ReadOnlyEnabled(): boolean {
    return this.governanceEnabled && this.investorAccountsEnabled && this.a4a5.readOnlyEnabled;
  }

  /** Phase A4: products / investments / maturities (needs A2 governance + A3 accounts: decisions and account binding). */
  get productsInvestmentsEnabled(): boolean {
    return this.governanceEnabled && this.investorAccountsEnabled && this.a4a5.productsInvestmentsEnabled;
  }

  /** Phase A5: transactions / ledger / statements / reconciliation (same prerequisites + the reference digest key). */
  get financialLedgerEnabled(): boolean {
    return this.governanceEnabled && this.investorAccountsEnabled && this.a4a5.financialLedgerEnabled;
  }

  /** Phase A7: admin notifications (templates, manual notifications, settings, channels, staff inbox). Needs A2 governance. */
  get notificationsEnabled(): boolean {
    return this.governanceEnabled && this.a7.notifications;
  }

  /** Phase A7: admin campaigns (draft / approve / publish). Never enables marketing delivery. */
  get campaignsEnabled(): boolean {
    return this.notificationsEnabled && this.a7.campaigns;
  }

  /** Phase A7: outbox events from committed domain evidence (independent of the admin notification routes). */
  get notificationEventsEnabled(): boolean {
    return this.a7.events;
  }

  /** Phase A8/A9: one gate (exactly approved-v1) AND the A2 governance flag (decisions use the Approval Center). */
  a8a9Enabled(feature: A8A9Feature): boolean {
    return this.governanceEnabled && this.a8a9.effective[feature];
  }

  /** Secrets for an enabled runtime. Callers run only behind the service-auth guard. */
  secrets(): AdminSecrets {
    if (this.runtime.state !== 'enabled') throw new Error('Admin runtime not enabled');
    return this.runtime;
  }
}
