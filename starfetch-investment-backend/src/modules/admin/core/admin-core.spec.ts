import { randomBytes } from 'node:crypto';
import { AdminConfigService } from '../config/admin-config.service';
import { checkStaffPassword } from '../auth/services/password-policy';
import { AdminCryptoService } from './admin-crypto.service';
import { ipClassHash, ipNetworkClass } from './admin-clock';
import { buildCanonicalString, canonicalQuery, credentialDigest, optionalDigest, signCanonical } from './canonical-request';
import { AdminRateLimiter, ADMIN_RL_PREFIX } from '../rate-limit/admin-rate-limiter.service';
import { redactAuditDetails } from '../audit/admin-audit.service';

/** [SYNTHETIC — pure unit] A1 items 3, 4, 7, 9 and 15. */

describe('canonicalQuery', () => {
  it('sorts keys, normalises encoding and treats + as space', () => {
    expect(canonicalQuery('b=2&a=1')).toEqual({ ok: true, value: 'a=1&b=2' });
    expect(canonicalQuery('q=a+b&x=%7e')).toEqual({ ok: true, value: 'q=a%20b&x=~' });
    expect(canonicalQuery("k=!'()*")).toEqual({ ok: true, value: 'k=%21%27%28%29%2A' });
    expect(canonicalQuery('')).toEqual({ ok: true, value: '' });
    expect(canonicalQuery('flag')).toEqual({ ok: true, value: 'flag=' });
  });
  it('rejects duplicate keys (including encoded duplicates), empty segments/keys and bad escapes', () => {
    for (const q of ['a=1&a=2', 'a=1&%61=2', 'a=1&&b=2', '=x', 'a=%E0%A4%A', 'a=%zz']) {
      expect(canonicalQuery(q)).toEqual({ ok: false });
    }
  });
});

describe('canonical string', () => {
  const base = {
    keyId: 'bff-v1',
    method: 'post',
    path: '/api/v1/admin/auth/login',
    canonicalQuery: '',
    timestamp: '1700000000',
    nonce: 'n'.repeat(22),
    contentSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    clientIp: '203.0.113.7',
    requestId: '11111111-1111-4111-8111-111111111111',
    activity: 'interactive' as const,
    credentialDigest: credentialDigest(null, undefined),
    csrfDigest: optionalDigest(undefined),
    stepUpDigest: optionalDigest(undefined),
    versionDigest: optionalDigest(undefined),
    idempotencyDigest: optionalDigest(undefined),
  };
  it('has exactly 16 newline-terminated lines and upper-cases the method', () => {
    const s = buildCanonicalString(base);
    expect(s.endsWith('\n')).toBe(true);
    const lines = s.slice(0, -1).split('\n');
    expect(lines).toHaveLength(16);
    expect(lines[0]).toBe('SF-ADMIN-HMAC-V1');
    expect(lines[2]).toBe('POST');
    expect(lines.slice(11)).toEqual(['-', '-', '-', '-', '-']);
  });
  it('changes the signature when any bound element changes', () => {
    const key = randomBytes(32);
    const sig = signCanonical(key, buildCanonicalString(base));
    const variants: Array<Partial<typeof base>> = [
      { method: 'GET' },
      { path: '/api/v1/admin/auth/logout' },
      { canonicalQuery: 'a=1' },
      { timestamp: '1700000001' },
      { nonce: 'm'.repeat(22) },
      { clientIp: '203.0.113.8' },
      { requestId: '22222222-2222-4222-8222-222222222222' },
      { activity: 'passive' as never },
      { credentialDigest: credentialDigest('session', 'x') },
      { credentialDigest: credentialDigest('challenge', 'x') },
      { csrfDigest: optionalDigest('t') },
      { stepUpDigest: optionalDigest('t') },
      { versionDigest: optionalDigest('3') },
      { idempotencyDigest: optionalDigest('k') },
    ];
    for (const v of variants) expect(signCanonical(key, buildCanonicalString({ ...base, ...v }))).not.toBe(sig);
    expect(credentialDigest('session', 'x')).not.toBe(credentialDigest('challenge', 'x'));
  });
});

describe('ipNetworkClass', () => {
  it('IPv4 /24, IPv6 /48, IPv4-mapped treated as IPv4', () => {
    expect(ipNetworkClass('203.0.113.7')?.cls).toBe('203.0.113.0/24');
    expect(ipNetworkClass('::ffff:203.0.113.9')?.cls).toBe('203.0.113.0/24');
    expect(ipNetworkClass('2001:db8:abcd:12::1')?.cls).toBe('2001:db8:abcd::/48');
    expect(ipNetworkClass('2001:db8:abcd::')?.cls).toBe('2001:db8:abcd::/48');
    expect(ipNetworkClass('not-an-ip')).toBeNull();
  });
  it('hashes the class (no raw IP), with a readable masked label', () => {
    const k = randomBytes(32);
    const a = ipClassHash(k, '203.0.113.7');
    expect(a.hash).toBe(ipClassHash(k, '203.0.113.200').hash);
    expect(a.hash).not.toBe(ipClassHash(k, '203.0.114.7').hash);
    expect(a.label).toBe('203.0.x.x/24');
    expect(a.hash).not.toContain('203');
  });
});

function cryptoService(): AdminCryptoService {
  const secrets = { csrfSecret: randomBytes(32), recoveryCodeSecret: randomBytes(32), rateLimitSecret: randomBytes(32) };
  return new AdminCryptoService({ secrets: () => secrets } as unknown as AdminConfigService);
}

describe('CSRF tokens (challenge-bound, then session-bound)', () => {
  const c = cryptoService();
  const id = '33333333-3333-4333-8333-333333333333';
  it('verifies only for the same kind and binding', () => {
    const t = c.issueCsrf('challenge', id);
    expect(c.verifyCsrf(t, 'challenge', id)).toBe(true);
    expect(c.verifyCsrf(t, 'session', id)).toBe(false);
    expect(c.verifyCsrf(t, 'challenge', '44444444-4444-4444-8444-444444444444')).toBe(false);
    expect(c.verifyCsrf(c.issueCsrf('session', id), 'session', id)).toBe(true);
  });
  it('rejects tampering, frontend-minted UUIDs and tokens from another secret', () => {
    const t = c.issueCsrf('session', id);
    const [b, r, m] = t.split('.');
    expect(c.verifyCsrf(`${b}.${r}x.${m}`, 'session', id)).toBe(false);
    // Always change the last MAC character (a fixed 'A' was a no-op whenever the MAC already ended in 'A').
    const flipped = m.slice(-1) === 'A' ? 'B' : 'A';
    expect(c.verifyCsrf(`${b}.${r}.${m.slice(0, -1)}${flipped}`, 'session', id)).toBe(false);
    // No base64url malleability: the 4 alphabet characters sharing the final
    // character's significant bits decode to identical bytes, yet only the
    // canonical encoding verifies (string comparison, not decoded bytes).
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const idx = alphabet.indexOf(m.slice(-1));
    for (let low = 0; low < 4; low += 1) {
      const ch = alphabet[(idx & ~3) | low];
      if (ch === m.slice(-1)) continue;
      expect(c.verifyCsrf(`${b}.${r}.${m.slice(0, -1)}${ch}`, 'session', id)).toBe(false);
    }
    expect(c.verifyCsrf('5f0c2b0e-8f1e-4a55-9d7c-1f3c1b6b2c11', 'session', id)).toBe(false);
    expect(c.verifyCsrf(undefined, 'session', id)).toBe(false);
    expect(cryptoService().verifyCsrf(t, 'session', id)).toBe(false);
  });
});

describe('AdminRateLimiter (fail closed, own namespace, HMAC keys)', () => {
  const config = { secrets: () => ({ rateLimitSecret: randomBytes(32) }) } as unknown as AdminConfigService;
  it('uses the sf:admin:v1:rl: namespace and never stores the raw identifier', () => {
    const l = new AdminRateLimiter(config, { eval: jest.fn() });
    const k = l.keyFor('login-email', 'ada@example.test');
    expect(k.startsWith(`${ADMIN_RL_PREFIX}login-email:`)).toBe(true);
    expect(k).not.toContain('ada');
  });
  it('counts atomically through one EVAL and signals over-limit with Retry-After', async () => {
    const evalFn = jest.fn().mockResolvedValue([11, 42_100]);
    const l = new AdminRateLimiter(config, { eval: evalFn });
    await expect(l.enforce('login-email', 'x', 10, 900)).rejects.toMatchObject({ status: 429, retryAfterSeconds: 43 });
    expect(evalFn).toHaveBeenCalledTimes(1);
    expect(evalFn.mock.calls[0][2]).toEqual([900_000]);
  });
  it.each([
    ['store error', () => Promise.reject(new Error('down'))],
    ['malformed reply', () => Promise.resolve('OK')],
    ['negative count', () => Promise.resolve([-1, 10])],
  ])('fails closed with 503 on %s', async (_n, impl) => {
    const l = new AdminRateLimiter(config, { eval: jest.fn().mockImplementation(impl) });
    await expect(l.consume('login-ip', '1.2.3.4', 30, 900)).rejects.toMatchObject({ status: 503 });
  });
  it('fails closed with 503 when no client is configured', async () => {
    const l = new AdminRateLimiter(config, undefined);
    await expect(l.consume('login-ip', '1.2.3.4', 30, 900)).rejects.toMatchObject({ status: 503 });
  });
});

describe('staff password policy (PROPOSED, D-44)', () => {
  it('enforces 12-256 characters, no email local-part and the static common list', () => {
    expect(checkStaffPassword('short', 'a@b.test').ok).toBe(false);
    expect(checkStaffPassword('x'.repeat(257), 'a@b.test').ok).toBe(false);
    expect(checkStaffPassword('ada-lovelace-2026!', 'ada-lovelace@b.test').ok).toBe(false);
    expect(checkStaffPassword('Password1234', 'a@b.test').ok).toBe(false);
    expect(checkStaffPassword('correct horse battery', 'a@b.test').ok).toBe(true);
  });
});

describe('audit detail redaction', () => {
  it('redacts secret-like keys at any depth', () => {
    const out = redactAuditDetails({ password: 'p', nested: { otpauthUri: 'otpauth://x', ok: 1 }, list: [{ token: 't' }] }) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toMatch(/"p"|otpauth:\/\/x|"t"/);
    expect((out.nested as Record<string, unknown>).ok).toBe(1);
  });
});
