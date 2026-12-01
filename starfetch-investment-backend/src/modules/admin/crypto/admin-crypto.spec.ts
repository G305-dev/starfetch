import { randomBytes } from 'node:crypto';
import { base32Decode, base32Encode, hotp, matchTotpStep, otpauthUri, totpStep } from './totp';
import { MfaSecretCipher } from './mfa-secret.cipher';
import { RecoveryCodeHasher } from './recovery-code.hasher';
import { constantTimeEqual, hmacHex, newOpaqueToken, randomDigits, sha256Hex } from './tokens';

/**
 * [SYNTHETIC — pure unit] A1 items 5, 6 and 11 (D-43: RFC 6238 vectors).
 */
describe('RFC 6238 Appendix B test vectors (D-43)', () => {
  const seeds = {
    sha1: Buffer.from('12345678901234567890', 'ascii'),
    sha256: Buffer.from('12345678901234567890123456789012', 'ascii'),
    sha512: Buffer.from('1234567890123456789012345678901234567890123456789012345678901234', 'ascii'),
  } as const;
  const vectors: Array<[number, string, string, string]> = [
    // time,        SHA1,       SHA256,     SHA512
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  it.each(vectors)('T=%s', (t, s1, s256, s512) => {
    const step = totpStep(t * 1000, 30);
    expect(hotp(seeds.sha1, step, 8, 'sha1')).toBe(s1);
    expect(hotp(seeds.sha256, step, 8, 'sha256')).toBe(s256);
    expect(hotp(seeds.sha512, step, 8, 'sha512')).toBe(s512);
  });

  it('production parameters: 6 digits, SHA-1, 30 s (last 6 digits of the SHA-1 vector)', () => {
    expect(hotp(seeds.sha1, totpStep(59_000), 6)).toBe('287082');
  });
});

describe('TOTP matching window', () => {
  const secret = Buffer.from('12345678901234567890', 'ascii');
  const t = 1_111_111_111_000;
  const step = totpStep(t);
  it('accepts the current step and ±1 step only', () => {
    expect(matchTotpStep(secret, hotp(secret, step), t)).toBe(step);
    expect(matchTotpStep(secret, hotp(secret, step - 1n), t)).toBe(step - 1n);
    expect(matchTotpStep(secret, hotp(secret, step + 1n), t)).toBe(step + 1n);
    expect(matchTotpStep(secret, hotp(secret, step - 2n), t)).toBeNull();
    expect(matchTotpStep(secret, hotp(secret, step + 2n), t)).toBeNull();
  });
  it('rejects malformed codes without computing', () => {
    for (const bad of ['', '12345', '1234567', '12345a', ' 123456', '١٢٣٤٥٦']) expect(matchTotpStep(secret, bad, t)).toBeNull();
  });
});

describe('base32 and otpauth URI (D-42)', () => {
  it('round-trips random secrets', () => {
    for (let i = 0; i < 20; i += 1) {
      const b = randomBytes(20);
      expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
    }
    expect(base32Encode(Buffer.from('12345678901234567890'))).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });
  it('builds an otpauth URI with issuer, SHA1, 6 digits, 30 s', () => {
    const uri = otpauthUri(Buffer.from('12345678901234567890'), 'ada@example.test');
    expect(uri).toBe(
      'otpauth://totp/Starfetch%20Admin:ada%40example.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Starfetch%20Admin&algorithm=SHA1&digits=6&period=30',
    );
  });
});

describe('MfaSecretCipher (AES-256-GCM, D-19)', () => {
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  const staff = '00000000-0000-4000-8000-000000000001';
  const factor = '00000000-0000-4000-8000-000000000002';
  const plain = Buffer.from('12345678901234567890');

  it('round-trips, uses a fresh 96-bit IV per encryption and records the key version', () => {
    const c = new MfaSecretCipher({ current: 'v1', keys: new Map([['v1', k1]]) });
    const a = c.encrypt(plain, staff, factor);
    const b = c.encrypt(plain, staff, factor);
    expect(a.keyVersion).toBe('v1');
    expect(Buffer.from(a.iv, 'base64')).toHaveLength(12);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(c.decrypt(a, staff, factor).equals(plain)).toBe(true);
  });

  it('binds the ciphertext to staffId + factorId (AAD): a copied row fails', () => {
    const c = new MfaSecretCipher({ current: 'v1', keys: new Map([['v1', k1]]) });
    const e = c.encrypt(plain, staff, factor);
    expect(() => c.decrypt(e, '00000000-0000-4000-8000-000000000009', factor)).toThrow();
    expect(() => c.decrypt(e, staff, '00000000-0000-4000-8000-000000000009')).toThrow();
  });

  it('detects tampering of ciphertext, tag or IV', () => {
    const c = new MfaSecretCipher({ current: 'v1', keys: new Map([['v1', k1]]) });
    const e = c.encrypt(plain, staff, factor);
    const flip = (s: string) => {
      const b = Buffer.from(s, 'base64');
      b[0] ^= 1;
      return b.toString('base64');
    };
    expect(() => c.decrypt({ ...e, ciphertext: flip(e.ciphertext) }, staff, factor)).toThrow();
    expect(() => c.decrypt({ ...e, authTag: flip(e.authTag) }, staff, factor)).toThrow();
    expect(() => c.decrypt({ ...e, iv: flip(e.iv) }, staff, factor)).toThrow();
    expect(() => c.decrypt({ ...e, keyVersion: 'v2' }, staff, factor)).toThrow();
  });

  it('rotation: old rows stay readable and re-encrypt moves them to the current key', () => {
    const old = new MfaSecretCipher({ current: 'v1', keys: new Map([['v1', k1]]) });
    const e1 = old.encrypt(plain, staff, factor);
    const rotated = new MfaSecretCipher({ current: 'v2', keys: new Map([['v1', k1], ['v2', k2]]) });
    expect(rotated.decrypt(e1, staff, factor).equals(plain)).toBe(true);
    const e2 = rotated.reencrypt(e1, staff, factor);
    expect(e2.keyVersion).toBe('v2');
    const v2Only = new MfaSecretCipher({ current: 'v2', keys: new Map([['v2', k2]]) });
    expect(v2Only.decrypt(e2, staff, factor).equals(plain)).toBe(true);
    expect(() => v2Only.decrypt(e1, staff, factor)).toThrow();
  });

  it('refuses keys that are not 256-bit', () => {
    expect(() => new MfaSecretCipher({ current: 'v1', keys: new Map([['v1', randomBytes(16)]]) })).toThrow();
  });
});

describe('RecoveryCodeHasher and tokens', () => {
  const h = new RecoveryCodeHasher(randomBytes(32));
  it('generates 12 base32 characters, formats XXXX-XXXX-XXXX and normalises input', () => {
    const c = RecoveryCodeHasher.generateCode();
    expect(c).toMatch(/^[A-Z2-7]{12}$/);
    expect(RecoveryCodeHasher.format(c)).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(h.hashRecoveryCode('s', RecoveryCodeHasher.format(c).toLowerCase())).toBe(h.hashRecoveryCode('s', c));
  });
  it('separates staff, purpose and secret', () => {
    expect(h.hashRecoveryCode('a', 'AAAABBBBCCCC')).not.toBe(h.hashRecoveryCode('b', 'AAAABBBBCCCC'));
    expect(h.hashRecoveryCode('a', '12345678')).not.toBe(h.hashEnrolmentPin('a', '12345678'));
    expect(new RecoveryCodeHasher(randomBytes(32)).hashRecoveryCode('a', 'X')).not.toBe(h.hashRecoveryCode('a', 'X'));
    expect(() => new RecoveryCodeHasher(randomBytes(16))).toThrow();
  });
  it('length-prefixes HMAC parts so concatenations never collide', () => {
    const k = randomBytes(32);
    expect(hmacHex(k, 'd', 'ab', 'c')).not.toBe(hmacHex(k, 'd', 'a', 'bc'));
  });
  it('opaque tokens are 256-bit base64url; PINs are 8 digits; compare is exact', () => {
    expect(newOpaqueToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomDigits(8)).toMatch(/^[0-9]{8}$/);
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
  });
});
