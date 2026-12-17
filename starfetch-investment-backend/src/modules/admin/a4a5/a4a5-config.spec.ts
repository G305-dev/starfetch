import { decodeSecret } from '../config/admin-config.service';
import {
  maskReference,
  normaliseReference,
  parseA4A5Config,
  REFERENCE_DIGEST_KEY_ENV,
  REFERENCE_DIGEST_KEY_ID_ENV,
  REFERENCE_DIGEST_PREVIOUS_KEYS_ENV,
  referenceDigest,
  referenceKeyCheckValue,
} from './a4a5-config';
import { referenceKeyBlockers } from './a4a5.handler';

/** Phase A4/A5 configuration: flags, synthetic policy mode, and the reference-digest keyring (CC-17 key rotation). */
const k = (seed: string) => Buffer.alloc(32, seed);
const b64 = (b: Buffer) => b.toString('base64url');
const decode = (v: unknown) => decodeSecret(v);
const base = {
  ADMIN_PRODUCTS_INVESTMENTS_ENABLED: 'approved-v1',
  ADMIN_FINANCIAL_LEDGER_ENABLED: 'approved-v1',
  [REFERENCE_DIGEST_KEY_ID_ENV]: 'ref-2',
  [REFERENCE_DIGEST_KEY_ENV]: b64(k('b')),
};

describe('parseA4A5Config', () => {
  it('flags: exactly approved-v1 = on, independent of each other; default off', () => {
    expect(parseA4A5Config({}, decode)).toMatchObject({ productsInvestmentsEnabled: false, financialLedgerEnabled: false, problems: [] });
    expect(parseA4A5Config({ ...base, ADMIN_FINANCIAL_LEDGER_ENABLED: undefined }, decode)).toMatchObject({ productsInvestmentsEnabled: true, financialLedgerEnabled: false });
    expect(parseA4A5Config({ ...base, ADMIN_PRODUCTS_INVESTMENTS_ENABLED: 'true' }, decode)).toMatchObject({ productsInvestmentsEnabled: false, financialLedgerEnabled: true });
    expect(parseA4A5Config({ ...base, ADMIN_FINANCIAL_LEDGER_ENABLED: 'APPROVED-V1' }, decode).financialLedgerEnabled).toBe(false);
  });

  it('inspection takes precedence over both full flags and synthetic mode, including a malformed setting', () => {
    expect(parseA4A5Config({}, decode).readOnlyEnabled).toBe(false);
    for (const v of ['approved-v1', '', 'true', 'APPROVED-V1']) {
      expect(parseA4A5Config({ ...base, ADMIN_A4A5_READ_ONLY_ENABLED: v, ADMIN_A4A5_POLICY_MODE: 'synthetic-test-only' }, decode))
        .toMatchObject({ readOnlyEnabled: v === 'approved-v1', productsInvestmentsEnabled: false, financialLedgerEnabled: false, syntheticPolicies: false });
    }
    expect(parseA4A5Config({ ADMIN_A4A5_READ_ONLY_ENABLED: 'approved-v1' }, decode)).toMatchObject({
      readOnlyEnabled: true, productsInvestmentsEnabled: false, financialLedgerEnabled: false, referenceDigest: null,
    });
  });

  it('synthetic policy mode is ignored (and reported by name) in production', () => {
    expect(parseA4A5Config({ ADMIN_A4A5_POLICY_MODE: 'synthetic-test-only' }, decode).syntheticPolicies).toBe(true);
    const prod = parseA4A5Config({ ADMIN_A4A5_POLICY_MODE: 'synthetic-test-only', NODE_ENV: 'production' }, decode);
    expect(prod.syntheticPolicies).toBe(false);
    expect(prod.problems).toEqual(['ADMIN_A4A5_POLICY_MODE (ignored in production)']);
  });

  it('ledger fails closed without a valid key / key id, or with a key reused from another admin secret (names only, never values)', () => {
    for (const env of [
      { ...base, [REFERENCE_DIGEST_KEY_ENV]: undefined },
      { ...base, [REFERENCE_DIGEST_KEY_ENV]: 'too-short' },
      { ...base, [REFERENCE_DIGEST_KEY_ID_ENV]: 'bad id!' },
    ]) {
      const c = parseA4A5Config(env, decode);
      expect(c).toMatchObject({ financialLedgerEnabled: false, productsInvestmentsEnabled: true, referenceDigest: null, referenceKeyring: [] });
      expect(c.problems.length).toBeGreaterThan(0);
      expect(JSON.stringify(c.problems)).not.toContain(b64(k('b')));
    }
    const reused = parseA4A5Config(base, decode, [k('b')]);
    expect(reused.financialLedgerEnabled).toBe(false);
    expect(reused.problems).toContain(`${REFERENCE_DIGEST_KEY_ENV} (reuses another admin secret)`);
  });

  it('keyring: the current key first, then previous keys; malformed / duplicate / reused entries keep the ledger off', () => {
    const ok = parseA4A5Config({ ...base, [REFERENCE_DIGEST_PREVIOUS_KEYS_ENV]: `ref-1:${b64(k('a'))}, ref-0:${b64(k('z'))}` }, decode);
    expect(ok.financialLedgerEnabled).toBe(true);
    expect(ok.referenceKeyring.map((x) => x.keyId)).toEqual(['ref-2', 'ref-1', 'ref-0']);
    expect(ok.referenceDigest?.keyId).toBe('ref-2');
    for (const prev of [
      `ref-1:${b64(k('a'))},garbage`,
      `ref-2:${b64(k('a'))}`, // duplicate id of the current key
      `ref-1:${b64(k('b'))}`, // same secret as the current key
      `ref-1:${b64(k('a'))},ref-1:${b64(k('c'))}`,
      Array.from({ length: 9 }, (_, i) => `p${i}:${b64(k(String.fromCharCode(99 + i)))}`).join(','),
    ]) {
      const c = parseA4A5Config({ ...base, [REFERENCE_DIGEST_PREVIOUS_KEYS_ENV]: prev }, decode);
      expect({ prev, on: c.financialLedgerEnabled, ring: c.referenceKeyring.length }).toEqual({ prev, on: false, ring: 0 });
      expect(c.problems).toContain(REFERENCE_DIGEST_PREVIOUS_KEYS_ENV);
    }
    // An empty PREVIOUS_KEYS value is the same as unset.
    expect(parseA4A5Config({ ...base, [REFERENCE_DIGEST_PREVIOUS_KEYS_ENV]: ' ' }, decode).referenceKeyring).toHaveLength(1);
  });
});

describe('reference digests', () => {
  const ka = { keyId: 'ref-1', key: k('a') };
  const kb = { keyId: 'ref-2', key: k('b') };

  it('normalises whitespace and case; keyed (different keys → different digests); masks to the last four only', () => {
    expect(normaliseReference('  nip  syn\t0001 ')).toBe('NIP SYN 0001');
    expect(referenceDigest(ka, 'nip syn 0001')).toBe(referenceDigest(ka, ' NIP  SYN 0001'));
    expect(referenceDigest(ka, 'NIP-SYN-0001')).not.toBe(referenceDigest(kb, 'NIP-SYN-0001'));
    expect(referenceDigest(ka, 'NIP-SYN-0001')).toMatch(/^[0-9a-f]{64}$/);
    const m = maskReference('NIP-SYN-000000000001');
    expect(m.endsWith('0001')).toBe(true);
    expect(m).not.toContain('NIP');
    expect(referenceKeyCheckValue(ka)).not.toBe(referenceKeyCheckValue(kb));
  });

  it('rotation: every registered key id must still be configured with the same secret, else REFERENCE_KEY_ROTATED', async () => {
    const registry = new Map<string, string>();
    const db = {
      $executeRaw: async (_s: TemplateStringsArray, keyId: string, check: string) => {
        if (!registry.has(keyId)) registry.set(keyId, check);
        return 1;
      },
      $queryRaw: async () => [...registry.entries()].map(([keyId, checkValue]) => ({ keyId, checkValue })),
    } as unknown as Parameters<typeof referenceKeyBlockers>[0];
    expect(await referenceKeyBlockers(db, [])).toEqual(['REFERENCE_KEY_ROTATED']);
    expect(await referenceKeyBlockers(db, [ka])).toEqual([]); // registers ref-1
    // Rotated to ref-2 WITH ref-1 kept as a previous key: fine (both registered).
    expect(await referenceKeyBlockers(db, [kb, ka])).toEqual([]);
    expect([...registry.keys()].sort()).toEqual(['ref-1', 'ref-2']);
    // ref-1 dropped from the keyring → refuse (records digested under it could no longer be checked).
    expect(await referenceKeyBlockers(db, [kb])).toEqual(['REFERENCE_KEY_ROTATED']);
    // ref-1 present but with a DIFFERENT secret → refuse.
    expect(await referenceKeyBlockers(db, [kb, { keyId: 'ref-1', key: k('q') }])).toEqual(['REFERENCE_KEY_ROTATED']);
  });
});
