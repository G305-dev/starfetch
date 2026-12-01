/**
 * SF-ADMIN-HMAC-V1 — signer conformance against the backend's own vectors.
 *
 * The six vectors in `scripts/fixtures/ADMIN_A1_HMAC_TEST_VECTORS.json` are copied
 * verbatim from backend PR #80 (`docs/admin/ADMIN_A1_HMAC_TEST_VECTORS.json`). They
 * are the ONLY objective proof that this frontend signer agrees with David's
 * implementation: a signer can be internally consistent, well-tested and still
 * disagree with the backend on one character, in which case every admin request
 * returns 404 and nothing else in this integration works.
 *
 * The keys in the fixture are public test keys and are never configured anywhere.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildCanonicalString,
  canonicalQuery,
  credentialDigest,
  decodeSecret,
  optionalDigest,
  sha256Hex,
  signCanonical,
  signRequest,
  ADMIN_COOKIES,
  type SignRequestInput,
} from "../lib/admin-api/signing";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type VectorInput = {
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
  activity: "navigation" | "passive" | "interactive";
  credential: { kind: "session" | "challenge"; value: string } | null;
  csrfToken: string | null;
  stepUpToken: string | null;
  ifMatch: string | null;
  idempotencyKey: string | null;
};

type Vector = {
  name: string;
  description: string;
  input: VectorInput;
  expected: {
    canonicalQuery: string;
    contentSha256: string;
    credentialDigest: string;
    csrfDigest: string;
    stepUpDigest: string;
    versionDigest: string;
    idempotencyDigest: string;
    canonicalString: string;
    signatureHeader: string;
  };
};

const fixturePath = join(process.cwd(), "scripts/fixtures/ADMIN_A1_HMAC_TEST_VECTORS.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
  protocol: string;
  vectors: Vector[];
  invalidQueries: Array<{ rawQuery: string; expected: string; ok: boolean }>;
};

assert(fixture.protocol === "SF-ADMIN-HMAC-V1", "the fixture must be the SF-ADMIN-HMAC-V1 protocol");
assert(fixture.vectors.length === 6, `expected 6 vectors, found ${fixture.vectors.length}`);

// ============================================================ the six vectors
for (const vector of fixture.vectors) {
  const input = vector.input;
  const expected = vector.expected;
  const label = `[${vector.name}]`;

  // --- canonical query -------------------------------------------------
  const query = canonicalQuery(input.rawQuery);
  assert(query.ok, `${label} the fixture query must be canonically valid`);
  assert(
    query.value === expected.canonicalQuery,
    `${label} canonical query mismatch: got "${query.value}", expected "${expected.canonicalQuery}"`,
  );

  // --- content digest ---------------------------------------------------
  const contentSha256 = sha256Hex(input.body ?? "");
  assert(
    contentSha256 === expected.contentSha256,
    `${label} content hash mismatch: got ${contentSha256}, expected ${expected.contentSha256}`,
  );

  // --- credential / optional digests ------------------------------------
  const credDigest = input.credential
    ? credentialDigest(input.credential.kind, input.credential.value)
    : credentialDigest("none", null);
  assert(credDigest === expected.credentialDigest, `${label} credential digest mismatch`);
  assert(optionalDigest(input.csrfToken) === expected.csrfDigest, `${label} csrf digest mismatch`);
  assert(optionalDigest(input.stepUpToken) === expected.stepUpDigest, `${label} step-up digest mismatch`);
  assert(optionalDigest(input.ifMatch) === expected.versionDigest, `${label} version digest mismatch`);
  assert(optionalDigest(input.idempotencyKey) === expected.idempotencyDigest, `${label} idempotency digest mismatch`);

  // --- canonical string, byte for byte ---------------------------------
  const canonical = buildCanonicalString({
    keyId: input.keyId,
    method: input.method,
    path: input.path,
    canonicalQuery: query.value,
    timestamp: input.timestamp,
    nonce: input.nonce,
    contentSha256,
    clientIp: input.clientIp,
    requestId: input.requestId,
    activity: input.activity,
    credentialDigest: credDigest,
    csrfDigest: optionalDigest(input.csrfToken),
    stepUpDigest: optionalDigest(input.stepUpToken),
    versionDigest: optionalDigest(input.ifMatch),
    idempotencyDigest: optionalDigest(input.idempotencyKey),
  });

  assert(
    canonical === expected.canonicalString,
    `${label} canonical string mismatch\n  got: ${JSON.stringify(canonical)}\n  exp: ${JSON.stringify(expected.canonicalString)}`,
  );

  // The 16-line rule, including the terminating newline. Asserted separately
  // because a missing final "\n" still produces 16 visible lines and is the
  // easiest way to be subtly wrong.
  const lines = canonical.split("\n");
  assert(lines.length === 17, `${label} canonical string must be 16 lines plus a terminating newline`);
  assert(canonical.endsWith("\n"), `${label} canonical string must end with a newline`);
  assert(canonical.startsWith("SF-ADMIN-HMAC-V1\n"), `${label} canonical string must start with the protocol line`);
  assert(
    canonical.includes(`\n${input.requestId}\n`),
    `${label} the X-Request-ID must be signed as canonical line 10`,
  );

  // --- signature --------------------------------------------------------
  const key = Buffer.from(input.keyHex, "hex");
  const signature = signCanonical(key, canonical);
  assert(
    signature === expected.signatureHeader,
    `${label} SIGNATURE MISMATCH\n  got: ${signature}\n  exp: ${expected.signatureHeader}`,
  );

  // --- and through the real signRequest() path -------------------------
  // The vector exercises the primitives; this proves the function the BFF
  // actually calls produces the same signature with the same inputs.
  const signed = signRequest({
    keyId: input.keyId,
    key,
    method: input.method,
    path: input.path,
    rawQuery: input.rawQuery,
    body: input.body,
    clientIp: input.clientIp,
    activity: input.activity,
    credentialKind: input.credential ? input.credential.kind : "none",
    credentialValue: input.credential ? input.credential.value : null,
    csrfToken: input.csrfToken,
    stepUpToken: input.stepUpToken,
    ifMatch: input.ifMatch,
    idempotencyKey: input.idempotencyKey,
    timestamp: input.timestamp,
    nonce: input.nonce,
    requestId: input.requestId,
  });
  assert(signed !== null, `${label} signRequest must not reject a valid vector`);
  assert(
    signed.signature === expected.signatureHeader,
    `${label} signRequest() signature mismatch: got ${signed.signature}`,
  );
  assert(signed.headers["X-SF-Admin-Signature"] === expected.signatureHeader, `${label} signature header must carry the v1 value`);
  assert(signed.headers["X-Request-ID"] === input.requestId, `${label} X-Request-ID header must be the signed UUID`);

  // --- header allow-list ------------------------------------------------
  // The backend 404s on these, so they must never be constructed at all.
  for (const forbidden of ["Origin", "Referer", "Authorization", "Sec-Fetch-Site", "Sec-Fetch-Dest", "Sec-Fetch-User"]) {
    assert(
      !(forbidden in signed.headers),
      `${label} the upstream header allow-list must not include ${forbidden}`,
    );
  }
  assert(
    !Object.keys(signed.headers).some((h) => h.toLowerCase().startsWith("sec-fetch")),
    `${label} no Sec-Fetch-* header may be constructed by the signer`,
  );

  // --- cookie discipline -------------------------------------------------
  if (input.credential) {
    const expectedName = input.credential.kind === "session" ? ADMIN_COOKIES.session : ADMIN_COOKIES.challenge;
    assert(
      signed.headers.Cookie === `${expectedName}=${input.credential.value}`,
      `${label} exactly one credential cookie must be forwarded`,
    );
    assert(
      !signed.headers.Cookie.includes(ADMIN_COOKIES.csrf),
      `${label} the CSRF cookie must never be forwarded (the backend 404s on it)`,
    );
  } else {
    assert(!("Cookie" in signed.headers), `${label} an operation needing no credential must send no Cookie header`);
  }
  assert(
    !("X-SF-CSRF" in signed.headers) && !("x-sf-csrf" in signed.headers),
    `${label} the legacy X-SF-CSRF header must never be forwarded upstream`,
  );
}

// ==================================================== invalid query rejection
{
  assert(fixture.invalidQueries.length === 4, "the fixture must supply 4 invalid query cases");
  for (const bad of fixture.invalidQueries) {
    const result = canonicalQuery(bad.rawQuery);
    assert(
      result.ok === false,
      `the signer must REJECT the ambiguous query "${bad.rawQuery}" (${bad.expected}) rather than sign one reading of it`,
    );
    // And the whole request must be refused, not signed with a guessed query.
    const signed = signRequest({
      keyId: "bff-test-1",
      key: Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex"),
      method: "GET",
      path: "/api/v1/admin/auth/session",
      rawQuery: bad.rawQuery,
      clientIp: "203.0.113.10",
      activity: "navigation",
      credentialKind: "none",
      timestamp: "1798372800",
      nonce: "b3f1c2a4-0d5e-4f6a-9b7c-8d9e0f1a2b3c",
      requestId: "0b9f4c1e-7d2a-4e3b-9c5d-1a2b3c4d5e01",
    });
    assert(signed === null, `signRequest must return null for the ambiguous query "${bad.rawQuery}"`);
  }
}

// ============================================================ secret decoding
{
  // Base64url decodes to raw bytes; using the TEXT as the key is the classic bug.
  const raw = Buffer.from("0123456789abcdef0123456789abcdef", "utf8");
  const encoded = raw.toString("base64url");
  const decoded = decodeSecret(encoded);
  assert(decoded !== null && decoded.equals(raw), "decodeSecret must return the raw bytes of the base64url secret");
  assert(
    !decoded!.equals(Buffer.from(encoded, "utf8")),
    "the decoded bytes must differ from the encoded text — using the text as the key never verifies",
  );

  // Non-canonical input is refused rather than silently mangled.
  for (const bad of ["", "not base64url!", "abc+/def", "a".repeat(3) + "=", " has space"]) {
    assert(decodeSecret(bad) === null, `decodeSecret must reject "${bad}"`);
  }
  // A secret that decodes but does not round-trip is not canonical base64url.
  assert(decodeSecret("A") === null, "a single-character secret cannot be canonical base64url");
}

// ====================================================== determinism and freshness
{
  const key = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
  const base: SignRequestInput = {
    keyId: "bff-test-1",
    key,
    method: "GET",
    path: "/api/v1/admin/auth/session",
    clientIp: "203.0.113.10",
    activity: "navigation",
    credentialKind: "session" as const,
    credentialValue: "abc",
    timestamp: "1798372800",
    nonce: "b3f1c2a4-0d5e-4f6a-9b7c-8d9e0f1a2b3c",
    requestId: "0b9f4c1e-7d2a-4e3b-9c5d-1a2b3c4d5e01",
  };
  const a = signRequest(base)!;
  const b = signRequest(base)!;
  assert(a.signature === b.signature, "identical inputs must produce identical signatures (deterministic)");

  // Changing ANY signed component must change the signature. If one of these
  // passed, that component would not actually be covered by the signature.
  const mutations: Array<[string, Partial<SignRequestInput>]> = [
    ["activity", { activity: "passive" }],
    ["requestId", { requestId: "0b9f4c1e-7d2a-4e3b-9c5d-1a2b3c4d5e99" }],
    ["nonce", { nonce: "b3f1c2a4-0d5e-4f6a-9b7c-8d9e0f1a2b3d" }],
    ["timestamp", { timestamp: "1798372801" }],
    ["credential value", { credentialValue: "abd" }],
    ["path", { path: "/api/v1/admin/auth/sessions" }],
  ];
  for (const [label, patch] of mutations) {
    const changed = signRequest({ ...base, ...patch })!;
    assert(changed.signature !== a.signature, `changing ${label} MUST change the signature`);
  }
}

console.log(
  "PASS — SF-ADMIN-HMAC-V1 signer conformance: all six backend vectors reproduce byte-for-byte through both the primitives and signRequest() — login, mfa-verify, session-poll, canonical-query, step-up-protected and the rotated-key case — with the canonical string matching as 16 newline-terminated lines and each expected signature reproduced exactly; all four invalid queries (duplicate key, empty segment, empty key, malformed percent-encoding) are refused rather than signed, and signRequest returns null for them instead of guessing; the base64url secret decodes to raw bytes and the encoded text is proven NOT to equal those bytes; non-canonical secrets are rejected; the signer is deterministic and every signed component (activity, request ID, nonce, timestamp, credential, path) provably affects the signature; the upstream header allow-list contains no Origin, Referer, Authorization or Sec-Fetch-* header; exactly one credential cookie is forwarded and the CSRF cookie never is; and the legacy X-SF-CSRF header is never constructed",
);
