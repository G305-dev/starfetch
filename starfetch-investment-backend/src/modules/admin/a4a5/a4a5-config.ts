import { createHmac } from 'node:crypto';
import { A4A5_FLAGS, A4A5_POLICY_MODE_ENV, A4A5_POLICY_MODE_SYNTHETIC } from './a4a5.constants';

/**
 * Phase A4/A5 runtime configuration. Read once (by AdminConfigService) from the process environment; never throws.
 *
 * - ADMIN_PRODUCTS_INVESTMENTS_ENABLED / ADMIN_FINANCIAL_LEDGER_ENABLED: exactly `approved-v1` = on; anything else = off.
 *   The two flags are independent (A4 money actions additionally need the ledger: FEATURE_DEPENDENCY_UNAVAILABLE).
 *   Both stay UNSET in production until a separate approved release.
 * - ADMIN_A4A5_POLICY_MODE=synthetic-test-only lets PENDING policy-register entries through in an isolated synthetic
 *   environment. It is IGNORED (and reported) when NODE_ENV=production, so synthetic policies are never usable there.
 * - ADMIN_LEDGER_REFERENCE_DIGEST_KEY (+ _KEY_ID): the secret HMAC key for bank-reference digests (decision D-20 rev.:
 *   a keyed digest, so a database reader cannot confirm a guessed reference offline). Required when the ledger flag is
 *   on: a missing / malformed / reused key keeps the ledger OFF (fail closed, logged by variable NAME only).
 * - ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS (CC-17, key rotation): comma-separated `keyId:secret` entries of every key
 *   that was ever current. New digests always use the current key; previous keys are used only to find what was recorded
 *   under them (duplicate-settlement checks and statement matching across a rotation). Every key id registered in
 *   ledger_reference_keys must stay in the keyring with the same secret (checked against its key check value), otherwise
 *   the reference operations refuse with REFERENCE_KEY_ROTATED (fail closed: no duplicate settlement, no silent
 *   reconciliation break). A malformed entry, a duplicate key id or a secret reused by another key keeps the ledger OFF.
 */
export const ADMIN_A4A5_ENABLED_VALUE = 'approved-v1';
/** Separate inspection-only rollout. If present, even an invalid value prevents full release. */
export const ADMIN_A4A5_READ_ONLY_ENV = 'ADMIN_A4A5_READ_ONLY_ENABLED';
export const REFERENCE_DIGEST_KEY_ENV = 'ADMIN_LEDGER_REFERENCE_DIGEST_KEY';
export const REFERENCE_DIGEST_KEY_ID_ENV = 'ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID';
export const REFERENCE_DIGEST_PREVIOUS_KEYS_ENV = 'ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS';
const MAX_PREVIOUS_KEYS = 8;
const KEY_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface ReferenceDigestKey {
  keyId: string;
  key: Buffer;
}

export interface A4A5Config {
  readOnlyEnabled: boolean;
  productsInvestmentsEnabled: boolean;
  financialLedgerEnabled: boolean;
  /** true only when ADMIN_A4A5_POLICY_MODE=synthetic-test-only AND NODE_ENV !== 'production'. */
  syntheticPolicies: boolean;
  referenceDigest: ReferenceDigestKey | null;
  /** The current key first, then every previous key (empty when no valid current key). */
  referenceKeyring: ReferenceDigestKey[];
  /** Variable names (never values) that kept a requested feature off. */
  problems: string[];
}

export function parseA4A5Config(env: NodeJS.ProcessEnv, decode: (v: unknown) => Buffer | null, otherAdminSecrets: Buffer[] = []): A4A5Config {
  const problems: string[] = [];
  const inspectionRequested = env[ADMIN_A4A5_READ_ONLY_ENV] !== undefined;
  const readOnlyEnabled = env[ADMIN_A4A5_READ_ONLY_ENV] === ADMIN_A4A5_ENABLED_VALUE;
  if (inspectionRequested && !readOnlyEnabled) problems.push(ADMIN_A4A5_READ_ONLY_ENV);
  // An explicit inspection setting takes precedence over BOTH write flags.
  const products = !inspectionRequested && env[A4A5_FLAGS.PRODUCTS_INVESTMENTS] === ADMIN_A4A5_ENABLED_VALUE;
  let ledger = !inspectionRequested && env[A4A5_FLAGS.FINANCIAL_LEDGER] === ADMIN_A4A5_ENABLED_VALUE;
  const wantsSynthetic = env[A4A5_POLICY_MODE_ENV] === A4A5_POLICY_MODE_SYNTHETIC;
  const production = env.NODE_ENV === 'production';
  if (wantsSynthetic && production) problems.push(`${A4A5_POLICY_MODE_ENV} (ignored in production)`);
  let referenceDigest: ReferenceDigestKey | null = null;
  const key = decode(env[REFERENCE_DIGEST_KEY_ENV]);
  const keyId = env[REFERENCE_DIGEST_KEY_ID_ENV] ?? '';
  if (key && KEY_ID_RE.test(keyId) && !otherAdminSecrets.some((o) => o.equals(key))) referenceDigest = { keyId, key };
  const keyring: ReferenceDigestKey[] = referenceDigest ? [referenceDigest] : [];
  const prevRaw = env[REFERENCE_DIGEST_PREVIOUS_KEYS_ENV];
  if (referenceDigest && prevRaw !== undefined && prevRaw.trim() !== '') {
    const entries = prevRaw.split(',').map((e) => e.trim());
    let bad = entries.length > MAX_PREVIOUS_KEYS;
    for (const e of entries) {
      const i = e.indexOf(':');
      const id = i > 0 ? e.slice(0, i) : '';
      const k = i > 0 ? decode(e.slice(i + 1)) : null;
      if (!k || !KEY_ID_RE.test(id) || keyring.some((x) => x.keyId === id || x.key.equals(k)) || otherAdminSecrets.some((o) => o.equals(k))) {
        bad = true;
        break;
      }
      keyring.push({ keyId: id, key: k });
    }
    if (bad) {
      problems.push(REFERENCE_DIGEST_PREVIOUS_KEYS_ENV);
      keyring.length = 0;
      referenceDigest = null;
    }
  }
  if (ledger && !referenceDigest) {
    if (!key) problems.push(REFERENCE_DIGEST_KEY_ENV);
    else if (otherAdminSecrets.some((o) => o.equals(key))) problems.push(`${REFERENCE_DIGEST_KEY_ENV} (reuses another admin secret)`);
    if (!KEY_ID_RE.test(keyId)) problems.push(REFERENCE_DIGEST_KEY_ID_ENV);
    ledger = false;
  }
  return { readOnlyEnabled, productsInvestmentsEnabled: products, financialLedgerEnabled: ledger, syntheticPolicies: !inspectionRequested && wantsSynthetic && !production, referenceDigest, referenceKeyring: referenceDigest ? keyring : [], problems };
}

/** Canonical form of a bank reference before digesting: trimmed, inner whitespace collapsed, upper-case. */
export function normaliseReference(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toUpperCase();
}

/**
 * Keyed, domain-separated digest of a bank reference: HMAC-SHA256(key, "starfetch.a5.bank-reference.v1\0" + normalised).
 * Settlement and statement digests use the same function and key id, so exact matching keeps working; a reader of the
 * database without the key cannot test guesses.
 */
export function referenceDigest(k: ReferenceDigestKey, raw: string): string {
  return createHmac('sha256', k.key).update(`starfetch.a5.bank-reference.v1\u0000${normaliseReference(raw)}`, 'utf8').digest('hex');
}

/** Masked tail: asterisks + last ≤4 alphanumerics of the normalised reference (never the full value). */
export function maskReference(raw: string): string {
  const alnum = normaliseReference(raw).replace(/[^A-Z0-9]/g, '');
  const tail = alnum.slice(-4) || 'X';
  return `${'*'.repeat(Math.max(4, Math.min(8, alnum.length - tail.length || 4)))}${tail}`;
}

/**
 * Key check value registered in ledger_reference_keys: HMAC-SHA256(key, fixed label). Proves (without revealing the key)
 * that a configured key id still carries the secret its records were digested with.
 */
export function referenceKeyCheckValue(k: ReferenceDigestKey): string {
  return createHmac('sha256', k.key).update('starfetch.a5.reference-key-check.v1', 'utf8').digest('hex');
}
