/**
 * SF-ADMIN-HMAC-V1 — the BFF's request signer.
 *
 * Authoritative references (backend PR #80, commit 4001b79):
 *   src/modules/admin/core/canonical-request.ts
 *   docs/admin/ADMIN_A1_HMAC_TEST_VECTORS.json
 *
 * This module is PURE: no fetch, no clock, no environment. Everything is passed
 * in, so the six supplied vectors can be replayed deterministically and the
 * signature can never depend on ambient state that a test cannot control.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS SERVER-ONLY
 * ---------------------------------------------------------------------------
 * The HMAC secret is a bearer credential for the entire admin backend. If it
 * reached a browser bundle, anyone could mint signed requests and the backend's
 * whole service-channel design would collapse. Consequences, all deliberate:
 *
 *  - this file imports `node:crypto`, so it cannot be bundled for the client;
 *  - nothing here reads a `NEXT_PUBLIC_` variable;
 *  - no value from here is ever logged;
 *  - `assertServerOnly()` is exported for the test suite to prove the above.
 */

import { createHmac, createHash, randomUUID } from "node:crypto";

export const SIGNATURE_VERSION = "SF-ADMIN-HMAC-V1";
export const ADMIN_CLIENT_ID = "bff-v1";

/** Absent optional values are the single character "-", never an empty string. */
export const ABSENT = "-";

export type AdminActivity = "navigation" | "passive" | "interactive";
export const ADMIN_ACTIVITIES: readonly AdminActivity[] = ["navigation", "passive", "interactive"];

/** Cookie names, exactly as the backend defines them (`admin.constants.ts`). */
/**
 * Cookie names live in `./cookie-names` so a browser component can read the CSRF
 * cookie's NAME without importing this file (and therefore without importing
 * `node:crypto`). Re-exported here so the server keeps one import site and there
 * is exactly one definition of each name.
 */
export { ADMIN_COOKIES, FORWARDABLE_COOKIES } from "./cookie-names";
export type { CredentialKind } from "./cookie-names";

import { ADMIN_COOKIES } from "./cookie-names";
import type { CredentialKind } from "./cookie-names";

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** `-` when absent, otherwise the hex digest of the exact header value. */
export function optionalDigest(value: string | null | undefined): string {
  if (value === null || value === undefined) return ABSENT;
  return sha256Hex(value);
}

/** `sha256("session:"+cookie)` / `sha256("challenge:"+cookie)` / `-`. */
export function credentialDigest(kind: CredentialKind, cookieValue?: string | null): string {
  if (kind === "none" || cookieValue === undefined || cookieValue === null) return ABSENT;
  return sha256Hex(`${kind}:${cookieValue}`);
}

/**
 * RFC 3986 percent-encoding, as the backend does it.
 *
 * `encodeURIComponent` leaves `!'()*` unescaped, so those four groups are fixed
 * up explicitly. Matching this exactly matters: the canonical query is signed, so
 * one differently-encoded character produces a signature the backend rejects.
 */
function rfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Canonical query: split on "&", decode ("+" = space, strict), reject empty
 * segments, empty keys and ANY duplicated key, re-encode per RFC 3986, sort by
 * encoded key, join with "&".
 *
 * The rejections are a security property, not validation pedantry: `?a=1&a=2` has
 * two defensible meanings, so signing one while the backend reads the other is a
 * signature-confusion bug. Refusing ambiguity is the only safe answer.
 */
export function canonicalQuery(rawQuery: string): { ok: true; value: string } | { ok: false } {
  if (!rawQuery) return { ok: true, value: "" };
  const pairs: Array<[string, string]> = [];
  const keys = new Set<string>();

  for (const segment of rawQuery.split("&")) {
    if (segment === "") return { ok: false };
    const eq = segment.indexOf("=");
    const rawKey = eq < 0 ? segment : segment.slice(0, eq);
    const rawValue = eq < 0 ? "" : segment.slice(eq + 1);

    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      value = decodeURIComponent(rawValue.replace(/\+/g, " "));
    } catch {
      // Malformed percent-encoding. Guessing is how a signature and a parser
      // disagree, so this is a hard reject.
      return { ok: false };
    }

    if (key === "" || keys.has(key)) return { ok: false };
    keys.add(key);
    pairs.push([rfc3986(key), rfc3986(value)]);
  }

  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { ok: true, value: pairs.map(([k, v]) => `${k}=${v}`).join("&") };
}

export type CanonicalInput = {
  keyId: string;
  method: string;
  path: string;
  canonicalQuery: string;
  timestamp: string;
  nonce: string;
  contentSha256: string;
  clientIp: string;
  requestId: string;
  activity: AdminActivity;
  credentialDigest: string;
  csrfDigest: string;
  stepUpDigest: string;
  versionDigest: string;
  idempotencyDigest: string;
};

/**
 * The 16-line canonical string, every line terminated by "\n" — INCLUDING the
 * last. Dropping the final newline is the single easiest way to produce a
 * signature that looks right and is rejected.
 */
export function buildCanonicalString(i: CanonicalInput): string {
  return (
    [
      SIGNATURE_VERSION,
      i.keyId,
      i.method.toUpperCase(),
      i.path,
      i.canonicalQuery,
      i.timestamp,
      i.nonce,
      i.contentSha256,
      i.clientIp,
      i.requestId,
      i.activity,
      i.credentialDigest,
      i.csrfDigest,
      i.stepUpDigest,
      i.versionDigest,
      i.idempotencyDigest,
    ].join("\n") + "\n"
  );
}

/**
 * `v1=` + lower-case hex HMAC-SHA-256(key, canonical).
 *
 * `key` must be the RAW BYTES of the secret, not its base64url text. Using the
 * encoded string produces a valid-looking signature that never verifies — see
 * `decodeSecret`.
 */
export function signCanonical(key: Buffer, canonical: string): string {
  return `v1=${createHmac("sha256", key).update(canonical, "utf8").digest("hex")}`;
}

/**
 * Decodes the base64url secret to raw bytes.
 *
 * The handoff is explicit (E-17): the secret is base64url and the HMAC key is the
 * DECODED bytes. Node's base64url decoder is tolerant, so this re-encodes and
 * compares to reject anything that is not canonical base64url — a silent,
 * permissive decode would happily accept a truncated key and produce signatures
 * that fail in production only.
 */
export function decodeSecret(base64urlSecret: string): Buffer | null {
  if (typeof base64urlSecret !== "string" || base64urlSecret.length === 0) return null;
  // Base64url alphabet only: no padding, no whitespace, no "+" or "/".
  if (!/^[A-Za-z0-9_-]+$/.test(base64urlSecret)) return null;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(base64urlSecret, "base64url");
  } catch {
    return null;
  }
  if (bytes.length === 0) return null;
  // Round-trip: anything that does not survive re-encoding was not canonical.
  if (bytes.toString("base64url") !== base64urlSecret) return null;
  return bytes;
}

export type SignRequestInput = {
  keyId: string;
  /** Raw decoded secret bytes. */
  key: Buffer;
  method: string;
  /** Path only, without the query string, exactly as sent. */
  path: string;
  /** Raw query string without the leading "?". */
  rawQuery?: string;
  /** Exact transmitted body text; undefined means no body. */
  body?: string;
  clientIp: string;
  activity: AdminActivity;
  credentialKind: CredentialKind;
  credentialValue?: string | null;
  csrfToken?: string | null;
  stepUpToken?: string | null;
  ifMatch?: string | null;
  idempotencyKey?: string | null;
  /** Unix seconds as a decimal string. Injected so vectors stay deterministic. */
  timestamp: string;
  /** UUID v4, single use. Injected for the same reason. */
  nonce: string;
  /** UUID; REQUIRED, signed as line 10, echoed by the backend. */
  requestId: string;
};

export type SignedRequest = {
  canonicalString: string;
  signature: string;
  contentSha256: string;
  canonicalQuery: string;
  headers: Record<string, string>;
};

/**
 * Builds the canonical string and the full set of signed headers.
 *
 * Returns null rather than throwing on an ambiguous query, so the caller can
 * answer the browser before any upstream connection is made.
 */
export function signRequest(input: SignRequestInput): SignedRequest | null {
  const query = canonicalQuery(input.rawQuery ?? "");
  if (!query.ok) return null;

  const bodyText = input.body ?? "";
  const contentSha256 = sha256Hex(bodyText);

  const canonicalString = buildCanonicalString({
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
    credentialDigest: credentialDigest(input.credentialKind, input.credentialValue),
    csrfDigest: optionalDigest(input.csrfToken),
    stepUpDigest: optionalDigest(input.stepUpToken),
    versionDigest: optionalDigest(input.ifMatch),
    idempotencyDigest: optionalDigest(input.idempotencyKey),
  });

  const signature = signCanonical(input.key, canonicalString);

  /**
   * The upstream header allow-list.
   *
   * This is an ALLOW-list, not a deny-list, because the backend 404s on `Origin`,
   * `Referer`, `Authorization`, `Sec-Fetch-Site`, `Sec-Fetch-Dest`,
   * `Sec-Fetch-User` and any `Sec-Fetch-Mode` other than a single `cors`.
   * Building the request from a fixed set of headers means a header the browser
   * sent can never reach the backend, whether or not anyone remembered to strip
   * it. A deny-list would only ever be as good as its last update.
   */
  const headers: Record<string, string> = {
    "X-SF-Admin-Client": ADMIN_CLIENT_ID,
    "X-SF-Admin-Key-Id": input.keyId,
    "X-SF-Admin-Timestamp": input.timestamp,
    "X-SF-Admin-Nonce": input.nonce,
    "X-SF-Admin-Client-IP": input.clientIp,
    "X-SF-Admin-Activity": input.activity,
    "X-SF-Admin-Content-SHA256": contentSha256,
    "X-SF-Admin-Signature": signature,
    "X-Request-ID": input.requestId,
    Accept: "application/json",
  };

  // Only the credential cookie the operation calls for, and only ever one.
  if (input.credentialKind !== "none" && input.credentialValue) {
    const name = input.credentialKind === "session" ? ADMIN_COOKIES.session : ADMIN_COOKIES.challenge;
    headers.Cookie = `${name}=${input.credentialValue}`;
  }

  // CSRF as a HEADER. Never forwarded as a cookie — the backend 404s on any
  // cookie other than the two credential ones.
  if (input.csrfToken) headers["X-CSRF-Token"] = input.csrfToken;
  if (input.stepUpToken) headers["X-SF-Step-Up"] = input.stepUpToken;
  if (input.ifMatch) headers["If-Match"] = input.ifMatch;
  if (input.idempotencyKey) headers["Idempotency-Key"] = input.idempotencyKey;
  if (bodyText) headers["Content-Type"] = "application/json";

  return { canonicalString, signature, contentSha256, canonicalQuery: query.value, headers };
}

/** Fresh per-upstream-call identifiers. Never reused, never taken from the browser. */
export function newRequestId(): string {
  return randomUUID();
}
export function newNonce(): string {
  return randomUUID();
}

/**
 * The client IP the backend signs and binds challenges to.
 *
 * Only platform-written headers count. `X-Forwarded-For` is attacker-controllable
 * in general, so only the hop Vercel itself writes (the FIRST entry) is used, and
 * a header the client supplied is never trusted. Getting this wrong would let a
 * caller choose their own challenge-binding network class.
 */
export function resolveClientIp(headerValue: string | null | undefined): string | null {
  if (!headerValue) return null;
  const first = headerValue.split(",")[0]?.trim();
  if (!first) return null;
  // IPv4, or IPv6 in any of its usual spellings. A hostname is not an IP.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
  if (ipv4.test(first)) {
    const parts = first.split(".").map(Number);
    return parts.every((p) => p >= 0 && p <= 255) ? first : null;
  }
  if (/^[0-9a-f:]+$/i.test(first) && first.includes(":")) return first;
  return null;
}

/**
 * Guard against a secret reaching the client bundle.
 *
 * `node:crypto` already makes this module unbundleable for the browser, and this
 * function exists so the test suite can assert the intent rather than rely on
 * that side effect alone.
 */
export function assertServerOnly(): true {
  if (typeof window !== "undefined") {
    throw new Error("SF-ADMIN-HMAC-V1 signing is server-only and must never run in a browser");
  }
  return true;
}

/** Health view for the settings screen: configured or not, never the values. */
export function describeSigningConfig(env: NodeJS.ProcessEnv = process.env): {
  configured: boolean;
  reason: string | null;
} {
  const keyId = env.ADMIN_BFF_HMAC_KEY_ID;
  const secret = env.ADMIN_BFF_HMAC_SECRET;
  if (!keyId) return { configured: false, reason: "ADMIN_BFF_HMAC_KEY_ID is not set" };
  if (!secret) return { configured: false, reason: "ADMIN_BFF_HMAC_SECRET is not set" };
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(keyId)) return { configured: false, reason: "ADMIN_BFF_HMAC_KEY_ID is malformed" };
  if (!decodeSecret(secret)) return { configured: false, reason: "ADMIN_BFF_HMAC_SECRET is not valid base64url" };
  return { configured: true, reason: null };
}
