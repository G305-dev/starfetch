import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 256-bit opaque token, base64url without padding (43 characters). */
export function newOpaqueToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Lower-case hex SHA-256. Only digests of opaque tokens are ever stored. */
export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hmacHex(key: Buffer, domain: string, ...parts: string[]): string {
  const mac = createHmac('sha256', key).update(domain).update('\0');
  for (const part of parts) {
    // Length-prefix every part so ("ab","c") and ("a","bc") never collide.
    mac.update(`${Buffer.byteLength(part, 'utf8')}:`).update(part, 'utf8');
  }
  return mac.digest('hex');
}

/** Constant-time comparison of two equal-format strings (hex, base64url, digits). */
export function constantTimeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) {
    // Still spend a comparison so length mismatch is not measurably faster.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** Uniform random integer in [0, max) without modulo bias. */
export function randomInt(max: number): number {
  if (!Number.isSafeInteger(max) || max <= 0 || max > 2 ** 32) throw new Error('randomInt bound');
  const limit = Math.floor(2 ** 32 / max) * max;
  for (;;) {
    const v = randomBytes(4).readUInt32BE(0);
    if (v < limit) return v % max;
  }
}

/** n random decimal digits (used for the 8-digit enrolment PIN). */
export function randomDigits(n: number): string {
  let out = '';
  for (let i = 0; i < n; i += 1) out += String(randomInt(10));
  return out;
}
