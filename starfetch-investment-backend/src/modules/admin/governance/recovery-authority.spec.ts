import { generateKeyPairSync, sign } from 'node:crypto';
import {
  AuthorityStatementFields,
  canonicalAuthorityStatement,
  canonicalJson,
  decodeSignature,
  EMERGENCY_COOLOFF,
  parseAuthorityStatement,
  parseRecoveryAuthorityConfig,
  recoveryPayloadDigest,
  signatureDigest,
  verifyAuthoritySignature,
} from './recovery-authority';

const ed = () => {
  const k = generateKeyPairSync('ed25519');
  return { priv: k.privateKey, spki: k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
};
const A = ed();
const B = ed();
const entry = (keyId: string, holder: string, spki: string) => ({ keyId, holder, publicKeySpki: spki });
const env = (keys: unknown, extra: Record<string, string> = {}) =>
  ({ ADMIN_EMERGENCY_RECOVERY_ENABLED: 'approved-v1', ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: typeof keys === 'string' ? keys : JSON.stringify(keys), ...extra }) as NodeJS.ProcessEnv;
const ok = [entry('ra-a', 'Board Chair', A.spki), entry('ra-b', 'External Counsel', B.spki)];

describe('parseRecoveryAuthorityConfig', () => {
  it('is disabled by default and for any value other than approved-v1', () => {
    expect(parseRecoveryAuthorityConfig({})).toEqual({ state: 'disabled', problems: [] });
    for (const v of ['true', '1', 'yes', 'APPROVED-V1', 'approved-v2']) {
      expect(parseRecoveryAuthorityConfig({ ...env(ok), ADMIN_EMERGENCY_RECOVERY_ENABLED: v }).state).toBe('disabled');
    }
  });

  it('enables with 1–5 distinct Ed25519 keys held by distinct people; default cool-off 24 h', () => {
    const c = parseRecoveryAuthorityConfig(env(ok));
    expect(c.state).toBe('enabled');
    if (c.state !== 'enabled') return;
    expect([...c.keys.keys()]).toEqual(['ra-a', 'ra-b']);
    expect(c.coolOffSeconds).toBe(86400);
    expect(c.keys.get('ra-a')!.fingerprint).toMatch(/^[0-9a-f]{32}$/);
  });

  it.each([
    ['not JSON', 'nope'],
    ['empty array', []],
    ['more than 5 keys', Array.from({ length: 6 }, (_, i) => entry(`ra-${i}`, `Holder ${i}`, ed().spki))],
    ['duplicate key id', [entry('ra-a', 'Board Chair', A.spki), entry('ra-a', 'External Counsel', B.spki)]],
    ['same holder (case/space-insensitive)', [entry('ra-a', 'Board Chair', A.spki), entry('ra-b', '  board   CHAIR ', B.spki)]],
    ['same public key twice', [entry('ra-a', 'Board Chair', A.spki), entry('ra-b', 'External Counsel', A.spki)]],
    ['bad key id', [entry('a b', 'Board Chair', A.spki)]],
    ['holder too short', [entry('ra-a', 'x', A.spki)]],
    ['not base64', [entry('ra-a', 'Board Chair', 'not*base64')]],
    ['RSA instead of Ed25519', [entry('ra-a', 'Board Chair', generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64'))]],
  ])('a broken key list (%s) keeps the path disabled and names only the variable', (_n, keys) => {
    expect(parseRecoveryAuthorityConfig(env(keys))).toEqual({ state: 'disabled', problems: ['ADMIN_RECOVERY_AUTHORITY_KEYS_JSON'] });
  });

  it('cool-off: 3600–432000 seconds, digits only', () => {
    expect(EMERGENCY_COOLOFF).toEqual({ min: 3600, max: 432000, default: 86400 });
    for (const good of ['3600', '86400', '432000']) {
      const c = parseRecoveryAuthorityConfig(env(ok, { ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS: good }));
      expect(c.state === 'enabled' && c.coolOffSeconds).toBe(Number(good));
    }
    for (const bad of ['3599', '432001', '604800', '0', '-1', '1e5', '86400.5', ' 86400', 'abc']) {
      expect(parseRecoveryAuthorityConfig(env(ok, { ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS: bad }))).toEqual({ state: 'disabled', problems: ['ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS'] });
    }
  });
});

describe('authority statements', () => {
  const f: AuthorityStatementFields = {
    purpose: 'APPROVE',
    requestId: '11111111-1111-4111-8111-111111111111',
    requestVersion: 1,
    action: 'STAFF_RECOVERY_COMPLETE',
    targetStaffId: '22222222-2222-4222-8222-222222222222',
    targetVersion: 7,
    recoveryRecordId: '33333333-3333-4333-8333-333333333333',
    payloadDigest: 'a'.repeat(64),
    maker: 'staff:44444444-4444-4444-8444-444444444444',
    notBefore: '2026-12-01T10:00:00.000Z',
    statementExpiresAt: '2026-12-02T10:00:00.000Z',
    keyId: 'ra-a',
  };

  it('canonical form round-trips exactly (CRLF tolerated when parsing)', () => {
    const s = canonicalAuthorityStatement(f);
    expect(s.startsWith('SF-ADMIN-RECOVERY-AUTHORITY-V1\npurpose:APPROVE\n')).toBe(true);
    expect(parseAuthorityStatement(s)).toEqual(f);
    expect(parseAuthorityStatement(s.replace(/\n/g, '\r\n'))).toEqual(f);
  });

  it('refuses line breaks inside fields (no field smuggling)', () => {
    expect(() => canonicalAuthorityStatement({ ...f, maker: 'staff:x\nkeyId:ra-b' })).toThrow();
  });

  it('parsing is strict: header, order, count, purpose, action, integers', () => {
    const s = canonicalAuthorityStatement(f);
    const lines = s.trimEnd().split('\n');
    expect(parseAuthorityStatement(s.replace('SF-ADMIN-RECOVERY-AUTHORITY-V1', 'SF-ADMIN-RECOVERY-AUTHORITY-V2'))).toBeNull();
    expect(parseAuthorityStatement([lines[0], lines[2], lines[1], ...lines.slice(3)].join('\n'))).toBeNull();
    expect(parseAuthorityStatement(`${s}extra:1\n`)).toBeNull();
    expect(parseAuthorityStatement(s.replace('purpose:APPROVE', 'purpose:EXECUTE'))).toBeNull();
    expect(parseAuthorityStatement(s.replace('action:STAFF_RECOVERY_COMPLETE', 'action:STAFF_ROLE_GRANT'))).toBeNull();
    expect(parseAuthorityStatement(s.replace('targetVersion:7', 'targetVersion:-7'))).toBeNull();
    expect(parseAuthorityStatement(s.replace('requestVersion:1', 'requestVersion:1.0'))).toBeNull();
  });

  it('signatures: 64-byte base64/base64url only; verification binds key and exact bytes', () => {
    const c = parseRecoveryAuthorityConfig(env(ok));
    if (c.state !== 'enabled') throw new Error('expected enabled');
    const s = canonicalAuthorityStatement(f);
    const sig = sign(null, Buffer.from(s), A.priv);
    expect(decodeSignature(sig.toString('base64'))).toEqual(sig);
    expect(decodeSignature(sig.toString('base64url'))).toEqual(sig);
    expect(decodeSignature(sig.subarray(0, 63).toString('base64'))).toBeNull();
    expect(decodeSignature('***')).toBeNull();
    expect(verifyAuthoritySignature(c.keys.get('ra-a')!, s, sig)).toBe(true);
    expect(verifyAuthoritySignature(c.keys.get('ra-b')!, s, sig)).toBe(false);
    expect(verifyAuthoritySignature(c.keys.get('ra-a')!, s.replace('targetVersion:7', 'targetVersion:8'), sig)).toBe(false);
    expect(verifyAuthoritySignature(c.keys.get('ra-a')!, `${s} `, sig)).toBe(false);
    expect(signatureDigest(sig)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('payload digest is canonical (key order independent) and changes with any field', () => {
    const p = { recoveryAuthorizationId: f.recoveryRecordId, identityVerification: { method: 'IN_PERSON', reference: 'SEC-1' }, reason: 'Total lockout.' };
    const reordered = { reason: p.reason, identityVerification: { reference: 'SEC-1', method: 'IN_PERSON' }, recoveryAuthorizationId: p.recoveryAuthorizationId };
    expect(recoveryPayloadDigest(p)).toBe(recoveryPayloadDigest(reordered));
    expect(recoveryPayloadDigest(p)).not.toBe(recoveryPayloadDigest({ ...p, reason: 'Total lockout!' }));
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: null })).toBe('{"a":null,"b":[1,{"c":2,"d":1}]}');
  });
});
