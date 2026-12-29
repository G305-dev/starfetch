import { randomBytes } from 'node:crypto';
import { parseAdminRuntime, parseSuperAdminFullAuthorityConfig } from './admin-config.service';

/** [SYNTHETIC — pure unit] A1 item 1 (flags) and item 5 (secret separation). */
const key = () => randomBytes(32).toString('base64url');

export function syntheticAdminEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    ADMIN_API_ENABLED: 'approved-v1',
    ADMIN_API_RELEASE_APPROVED: 'true',
    ADMIN_BFF_HMAC_KEYS_JSON: JSON.stringify({ 'bff-v1': key() }),
    ADMIN_MFA_ENCRYPTION_KEYS_JSON: JSON.stringify({ current: 'mfa-v1', keys: { 'mfa-v1': key() } }),
    ADMIN_RECOVERY_CODE_HMAC_SECRET: key(),
    ADMIN_CSRF_HMAC_SECRET: key(),
    ADMIN_RATE_LIMIT_HMAC_SECRET: key(),
    ADMIN_RATE_LIMIT_REDIS_REST_URL: 'https://admin-rl.example.test',
    ADMIN_RATE_LIMIT_REDIS_REST_TOKEN: 'synthetic-token-0123456789',
    ADMIN_STAFF_EMAIL_POLICY: 'any-domain-invitation-only',
    ADMIN_AUTHZ_EVIDENCE_KEY_ID: 'authz-v1',
    ADMIN_AUTHZ_EVIDENCE_KEY: key(),
    ...overrides,
  };
}

describe('SA-FULL-AUTHORITY-V1 deployment release gate', () => {
  it('defaults OFF and ignores approval metadata unless the exact feature flag is set', () => {
    expect(parseSuperAdminFullAuthorityConfig({})).toEqual({ enabled: false, complianceReference: null, problems: [] });
    expect(parseSuperAdminFullAuthorityConfig({
      ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_APPROVED: 'true',
      ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_REFERENCE: 'SYNTHETIC-APPROVAL-0001',
    })).toEqual({ enabled: false, complianceReference: null, problems: [] });
  });

  it('fails closed when the flag is on without an exact documented approval marker and reference', () => {
    const missing = parseSuperAdminFullAuthorityConfig({ ADMIN_SUPER_ADMIN_FULL_AUTHORITY_ENABLED: 'approved-v1' });
    expect(missing.enabled).toBe(false);
    expect(missing.problems).toEqual([
      'ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_APPROVED',
      'ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_REFERENCE',
    ]);
    expect(parseSuperAdminFullAuthorityConfig({
      ADMIN_SUPER_ADMIN_FULL_AUTHORITY_ENABLED: 'approved-v1',
      ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_APPROVED: 'TRUE',
      ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_REFERENCE: '../untrusted',
    }).enabled).toBe(false);
  });

  it('enables only with an exact flag, an explicit approval marker and a bounded reference token', () => {
    expect(parseSuperAdminFullAuthorityConfig({
      ADMIN_SUPER_ADMIN_FULL_AUTHORITY_ENABLED: 'approved-v1',
      ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_APPROVED: 'true',
      ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_REFERENCE: 'COMPLIANCE-APPROVAL-2026-001',
    })).toEqual({ enabled: true, complianceReference: 'COMPLIANCE-APPROVAL-2026-001', problems: [] });
  });
});

describe('parseAdminRuntime', () => {
  it('defaults to disabled (no flags)', () => {
    expect(parseAdminRuntime({}).state).toBe('disabled');
  });

  it.each([
    [{ ADMIN_API_ENABLED: 'true' }],
    [{ ADMIN_API_ENABLED: 'enabled' }],
    [{ ADMIN_API_ENABLED: 'disabled' }],
    [{ ADMIN_API_RELEASE_APPROVED: 'false' }],
    [{ ADMIN_API_RELEASE_APPROVED: 'TRUE' }],
    [{ ADMIN_API_RELEASE_APPROVED: undefined }],
  ])('stays disabled unless BOTH exact flags are set: %j', (o) => {
    expect(parseAdminRuntime(syntheticAdminEnv(o)).state).toBe('disabled');
  });

  it('is enabled only with both flags and a valid, separated configuration', () => {
    const rt = parseAdminRuntime(syntheticAdminEnv());
    expect(rt.state).toBe('enabled');
  });

  it.each([
    'ADMIN_BFF_HMAC_KEYS_JSON',
    'ADMIN_MFA_ENCRYPTION_KEYS_JSON',
    'ADMIN_RECOVERY_CODE_HMAC_SECRET',
    'ADMIN_CSRF_HMAC_SECRET',
    'ADMIN_RATE_LIMIT_HMAC_SECRET',
    'ADMIN_RATE_LIMIT_REDIS_REST_URL',
    'ADMIN_RATE_LIMIT_REDIS_REST_TOKEN',
    'ADMIN_STAFF_EMAIL_POLICY',
    'ADMIN_AUTHZ_EVIDENCE_KEY',
    'ADMIN_AUTHZ_EVIDENCE_KEY_ID',
  ])('fails safe (misconfigured) when %s is missing', (name) => {
    const rt = parseAdminRuntime(syntheticAdminEnv({ [name]: undefined }));
    expect(rt.state).toBe('misconfigured');
    if (rt.state === 'misconfigured') expect(rt.problems.join(',')).toContain(name);
  });

  it('rejects short keys, >2 HMAC keys, a non-https Redis URL and an unknown email policy', () => {
    expect(parseAdminRuntime(syntheticAdminEnv({ ADMIN_CSRF_HMAC_SECRET: randomBytes(16).toString('base64url') })).state).toBe('misconfigured');
    expect(
      parseAdminRuntime(syntheticAdminEnv({ ADMIN_BFF_HMAC_KEYS_JSON: JSON.stringify({ a: key(), b: key(), c: key() }) })).state,
    ).toBe('misconfigured');
    expect(parseAdminRuntime(syntheticAdminEnv({ ADMIN_RATE_LIMIT_REDIS_REST_URL: 'http://x.example.test' })).state).toBe('misconfigured');
    expect(parseAdminRuntime(syntheticAdminEnv({ ADMIN_STAFF_EMAIL_POLICY: 'starfetch-only' })).state).toBe('misconfigured');
  });

  it('rejects reuse between admin purposes', () => {
    const shared = key();
    const rt = parseAdminRuntime(syntheticAdminEnv({ ADMIN_CSRF_HMAC_SECRET: shared, ADMIN_RATE_LIMIT_HMAC_SECRET: shared }));
    expect(rt.state).toBe('misconfigured');
  });

  it.each(['JWT_ACCESS_SECRET', 'CSRF_HMAC_SECRET', 'INDIVIDUAL_KYC_WORKER_HMAC_KEY', 'CORPORATE_O2_RATE_LIMIT_HMAC_SECRET'])(
    'rejects reuse of the investor/KYC/corporate secret %s',
    (foreign) => {
      const shared = key();
      const rt = parseAdminRuntime(syntheticAdminEnv({ ADMIN_RECOVERY_CODE_HMAC_SECRET: shared, [foreign]: shared }));
      expect(rt.state).toBe('misconfigured');
    },
  );

  it('rejects an MFA key reused from the corporate HMAC keyring', () => {
    const shared = key();
    const rt = parseAdminRuntime(
      syntheticAdminEnv({
        ADMIN_MFA_ENCRYPTION_KEYS_JSON: JSON.stringify({ current: 'm', keys: { m: shared } }),
        CORPORATE_O2_HMAC_KEYS_JSON: JSON.stringify({ v1: shared }),
      }),
    );
    expect(rt.state).toBe('misconfigured');
  });

  it('A2-FAS: the authorization evidence key is separated from every other admin and foreign secret', () => {
    const shared = key();
    expect(parseAdminRuntime(syntheticAdminEnv({ ADMIN_AUTHZ_EVIDENCE_KEY: shared, ADMIN_CSRF_HMAC_SECRET: shared })).state).toBe('misconfigured');
    expect(parseAdminRuntime(syntheticAdminEnv({ ADMIN_AUTHZ_EVIDENCE_KEY: shared, JWT_ACCESS_SECRET: shared })).state).toBe('misconfigured');
    expect(parseAdminRuntime(syntheticAdminEnv({ ADMIN_AUTHZ_EVIDENCE_KEY: randomBytes(16).toString('base64url') })).state).toBe('misconfigured');
    expect(parseAdminRuntime(syntheticAdminEnv({ ADMIN_AUTHZ_EVIDENCE_KEY_ID: 'bad id with spaces' })).state).toBe('misconfigured');
    const ok = parseAdminRuntime(syntheticAdminEnv({ ADMIN_AUTHZ_EVIDENCE_KEY: shared }));
    expect(ok.state).toBe('enabled');
    if (ok.state === 'enabled') expect([ok.authzEvidenceKeyId, ok.authzEvidenceKey.equals(Buffer.from(shared, 'base64url'))]).toEqual(['authz-v1', true]);
  });

  it('A2-FAS documentation pin: the Redis REST token is length-checked only; equality with the corporate token is NOT rejected', () => {
    // docs/admin/ADMIN_A2_PRODUCTION_CONFIG.md §5 documents the shared-database / distinct-namespace architecture and
    // RECOMMENDS a dedicated Upstash ACL token; the application does not (and cannot) enforce it. If this ever changes,
    // update that document in the same change.
    const token = 'shared-upstash-token-0123456789';
    const rt = parseAdminRuntime(syntheticAdminEnv({ ADMIN_RATE_LIMIT_REDIS_REST_TOKEN: token, CORPORATE_O2_RATE_LIMIT_REDIS_REST_TOKEN: token }));
    expect(rt.state).toBe('enabled');
    expect(parseAdminRuntime(syntheticAdminEnv({ ADMIN_RATE_LIMIT_REDIS_REST_TOKEN: 'short' })).state).toBe('misconfigured');
  });

  it('never includes secret values in the reported problems', () => {
    const secret = key();
    const rt = parseAdminRuntime(syntheticAdminEnv({ ADMIN_CSRF_HMAC_SECRET: secret, ADMIN_RATE_LIMIT_HMAC_SECRET: secret }));
    expect(rt.state).toBe('misconfigured');
    if (rt.state === 'misconfigured') expect(rt.problems.join(' ')).not.toContain(secret);
  });
});
