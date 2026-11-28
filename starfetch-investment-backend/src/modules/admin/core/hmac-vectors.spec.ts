import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCanonicalString, canonicalQuery, credentialDigest, optionalDigest, signCanonical } from './canonical-request';

/**
 * Pins docs/admin/ADMIN_A1_HMAC_TEST_VECTORS.json (handed to the BFF, E-02)
 * to the implementation: if either drifts, this spec fails.
 */
interface VectorFile {
  protocol: string;
  vectors: Array<{
    name: string;
    input: {
      keyId: string;
      keyHex: string;
      method: string;
      path: string;
      rawQuery: string;
      timestamp: string;
      nonce: string;
      body: string;
      clientIp: string;
      requestId: string;
      activity: 'navigation' | 'passive' | 'interactive';
      credential: null | { kind: 'session' | 'challenge'; value: string };
      csrfToken: string | null;
      stepUpToken: string | null;
      ifMatch: string | null;
      idempotencyKey: string | null;
    };
    expected: Record<string, string>;
  }>;
  invalidQueries: Array<{ rawQuery: string }>;
}

const file: VectorFile = JSON.parse(
  readFileSync(join(__dirname, '..', '..', '..', '..', 'docs', 'admin', 'ADMIN_A1_HMAC_TEST_VECTORS.json'), 'utf8'),
);

describe('SF-ADMIN-HMAC-V1 published test vectors', () => {
  it('is the expected protocol with at least 6 vectors', () => {
    expect(file.protocol).toBe('SF-ADMIN-HMAC-V1');
    expect(file.vectors.length).toBeGreaterThanOrEqual(6);
  });

  it.each(file.vectors.map((v) => [v.name, v] as const))('vector %s reproduces exactly', (_name, v) => {
    const i = v.input;
    const q = canonicalQuery(i.rawQuery);
    expect(q.ok).toBe(true);
    const fields = {
      keyId: i.keyId,
      method: i.method,
      path: i.path,
      canonicalQuery: q.ok ? q.value : '',
      timestamp: i.timestamp,
      nonce: i.nonce,
      contentSha256: createHash('sha256').update(i.body, 'utf8').digest('hex'),
      clientIp: i.clientIp,
      requestId: i.requestId,
      activity: i.activity,
      credentialDigest: credentialDigest(i.credential?.kind ?? null, i.credential?.value),
      csrfDigest: optionalDigest(i.csrfToken),
      stepUpDigest: optionalDigest(i.stepUpToken),
      versionDigest: optionalDigest(i.ifMatch),
      idempotencyDigest: optionalDigest(i.idempotencyKey),
    };
    const canonical = buildCanonicalString(fields);
    expect(canonical).toBe(v.expected.canonicalString);
    expect(canonical.split('\n')).toHaveLength(17); // 16 lines + trailing newline
    const sig = signCanonical(Buffer.from(i.keyHex, 'hex'), canonical);
    expect(sig).toBe(v.expected.signatureHeader);
    // Independent of signCanonical: plain HMAC-SHA-256 over the canonical string.
    expect(`v1=${createHmac('sha256', Buffer.from(i.keyHex, 'hex')).update(canonical).digest('hex')}`).toBe(sig);
  });

  it.each(file.invalidQueries.map((q) => [q.rawQuery] as const))('invalid query %s is rejected', (raw) => {
    expect(canonicalQuery(raw).ok).toBe(false);
  });
});
