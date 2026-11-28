import { createHmac, randomBytes } from 'node:crypto';
import { TOTP_PARAMS } from '../admin.constants';
import { constantTimeEqual } from './tokens';

/**
 * RFC 6238 TOTP over RFC 4226 HOTP, implemented with node:crypto only (D-43).
 * Verified against the RFC 6238 Appendix B vectors in totp.spec.ts.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('Invalid base32 input');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export type TotpAlgorithm = 'sha1' | 'sha256' | 'sha512';

export function hotp(secret: Buffer, counter: bigint, digits: number = TOTP_PARAMS.digits, algorithm: TotpAlgorithm = 'sha1'): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(counter);
  const mac = createHmac(algorithm, secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary =
    ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totpStep(atMs: number, periodSeconds: number = TOTP_PARAMS.periodSeconds): bigint {
  return BigInt(Math.floor(atMs / 1000 / periodSeconds));
}

export function totpAt(secret: Buffer, atMs: number, digits: number = TOTP_PARAMS.digits, algorithm: TotpAlgorithm = 'sha1'): string {
  return hotp(secret, totpStep(atMs), digits, algorithm);
}

/**
 * Returns the matched step (the caller must then atomically require
 * step > lastUsedStep), or null. All candidate steps are always computed and
 * compared so the result is not distinguishable by timing.
 */
export function matchTotpStep(secret: Buffer, code: string, atMs: number): bigint | null {
  if (!/^[0-9]{6}$/.test(code)) return null;
  const current = totpStep(atMs);
  let matched: bigint | null = null;
  for (let d = -TOTP_PARAMS.window; d <= TOTP_PARAMS.window; d += 1) {
    const step = current + BigInt(d);
    if (step < 0n) continue;
    // Highest matching step wins so a code is never accepted for an older step
    // than it was generated for.
    if (constantTimeEqual(hotp(secret, step), code)) matched = step;
  }
  return matched;
}

export function newTotpSecret(): Buffer {
  return randomBytes(TOTP_PARAMS.secretBytes);
}

/** Backend-generated provisioning URI (D-42). The secret appears only here, once. */
export function otpauthUri(secret: Buffer, accountLabel: string): string {
  const issuer = TOTP_PARAMS.issuer;
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountLabel)}`;
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: TOTP_PARAMS.algorithm,
    digits: String(TOTP_PARAMS.digits),
    period: String(TOTP_PARAMS.periodSeconds),
  });
  return `otpauth://totp/${label}?${params.toString().replace(/\+/g, '%20')}`;
}
