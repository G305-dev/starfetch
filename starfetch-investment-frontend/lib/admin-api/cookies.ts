/**
 * ADMIN COOKIE RELAY — the only place admin `Set-Cookie` headers are handled.
 *
 * The backend sets exactly three cookies, all `__Host-` prefixed, all
 * `Path=/`, all `Secure`, all `SameSite=Strict`:
 *
 *   __Host-sf_admin_session   HttpOnly   the staff session
 *   __Host-sf_admin_mfa       HttpOnly   the pending challenge
 *   __Host-sf_admin_csrf      readable   the double-submit token
 *
 * Nothing else may cross. A `Set-Cookie` naming any other cookie is DROPPED —
 * not relayed with different attributes, not relayed and then deleted. Relaying
 * a cookie the admin surface does not own would put an attacker-chosen cookie on
 * the admin hostname; dropping it means a compromised or mistaken upstream cannot
 * do that.
 *
 * Two rules that are easy to get wrong and are therefore structural:
 *
 *  1. **Deletions must be relayed too.** A clearing `Set-Cookie` (empty value with
 *     `Max-Age=0` or an `Expires` in the past) is exactly what recovery restriction
 *     and logout rely on. A relay that only copied non-empty values would leave a
 *     revoked session cookie sitting in the browser — the cookie would be dead on
 *     the server but still present, and every subsequent request would 401 in a
 *     way that looks like a bug rather than a deliberate revocation.
 *
 *  2. **The attributes are re-derived, not copied.** The name and value come from
 *     the upstream header; `HttpOnly`, `Secure`, `Path=/`, `SameSite=Strict` and
 *     the `__Host-` invariants are set here. An upstream that sent
 *     `SameSite=None` or omitted `Secure` cannot weaken the cookie, and an
 *     upstream `Domain` attribute is ignored outright (a `__Host-` cookie must
 *     not have one, and honouring one would hand the cookie to a sibling
 *     subdomain).
 */

import { ADMIN_COOKIES } from "./signing";

/** Cookies the browser may receive from the admin hostname. */
export const RELAYABLE_COOKIES: readonly string[] = [ADMIN_COOKIES.session, ADMIN_COOKIES.challenge, ADMIN_COOKIES.csrf];

/** Cookies that must be HttpOnly. CSRF is deliberately readable — it is a double-submit token. */
const HTTP_ONLY = new Set<string>([ADMIN_COOKIES.session, ADMIN_COOKIES.challenge]);

export type RelayedCookie = {
  name: string;
  value: string;
  httpOnly: boolean;
  /** Present only for a deletion; a session cookie uses the browser's own lifetime. */
  maxAgeSeconds: number | null;
  /** True when this Set-Cookie removes the cookie. */
  clearing: boolean;
};

/**
 * Parses ONE `Set-Cookie` header value.
 *
 * Deliberately strict and total: any input it cannot fully understand returns
 * null and the cookie is dropped. The value may contain `=` (base64url tokens
 * often end with padding in other systems), so the split is on the FIRST `=`.
 */
export function parseSetCookie(header: string): RelayedCookie | null {
  if (typeof header !== "string" || header.length === 0 || header.length > 4096) return null;
  // A cookie value cannot contain a comma followed by whitespace in a way that
  // matters here, but a header carrying two cookies in one line is not something
  // we will guess at.
  const segments = header.split(";");
  const first = segments[0];
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();

  if (!RELAYABLE_COOKIES.includes(name)) return null;

  let maxAgeSeconds: number | null = null;
  let expiresPast = false;
  let hasExpires = false;

  for (let i = 1; i < segments.length; i += 1) {
    const segment = segments[i].trim();
    if (!segment) continue;
    const attrEq = segment.indexOf("=");
    const attrName = (attrEq < 0 ? segment : segment.slice(0, attrEq)).trim().toLowerCase();
    const attrValue = attrEq < 0 ? "" : segment.slice(attrEq + 1).trim();

    if (attrName === "max-age") {
      if (!/^-?\d{1,10}$/.test(attrValue)) return null;
      maxAgeSeconds = Number(attrValue);
      continue;
    }
    if (attrName === "expires") {
      hasExpires = true;
      const at = Date.parse(attrValue);
      if (!Number.isFinite(at)) return null;
      if (at <= Date.now()) expiresPast = true;
      continue;
    }
    // Attributes whose upstream value we deliberately IGNORE and re-derive:
    // path, secure, httponly, samesite, domain, priority, partitioned.
    // Anything else unknown is also ignored rather than trusted.
  }

  const clearing = (maxAgeSeconds !== null && maxAgeSeconds <= 0) || (hasExpires && expiresPast);

  if (!clearing && value.length === 0) return null;
  if (value.length > 4096) return null;

  return {
    name,
    value: clearing ? "" : value,
    httpOnly: HTTP_ONLY.has(name),
    maxAgeSeconds: clearing ? 0 : maxAgeSeconds,
    clearing,
  };
}

/**
 * Reads and parses every `Set-Cookie` on an upstream response.
 *
 * Non-relayable cookies are counted so a test (and a support engineer reading a
 * log line) can tell "the backend sent nothing" apart from "the backend sent
 * something we refused".
 */
export function collectRelayableCookies(setCookies: readonly string[]): {
  relayed: RelayedCookie[];
  dropped: number;
} {
  const relayed: RelayedCookie[] = [];
  let dropped = 0;
  const seen = new Set<string>();
  for (const header of setCookies) {
    const parsed = parseSetCookie(header);
    if (!parsed) {
      dropped += 1;
      continue;
    }
    // A response that sets the same cookie twice is not a response we will guess
    // at. Keep the FIRST and count the second as dropped rather than letting the
    // later value win — ordering of duplicate Set-Cookie headers is the kind of
    // detail that differs between runtimes.
    if (seen.has(parsed.name)) {
      dropped += 1;
      continue;
    }
    seen.add(parsed.name);
    relayed.push(parsed);
  }
  return { relayed, dropped };
}

/**
 * Converts relayed cookies into the descriptor Next's `cookies().set()` takes.
 *
 * `sameSite: "strict"` and `secure: true` are unconditional, and no `domain` is
 * ever set, which is what keeps a `__Host-` cookie host-only.
 */
export function toNextCookieOptions(cookie: RelayedCookie): {
  name: string;
  value: string;
  httpOnly: boolean;
  secure: true;
  sameSite: "strict";
  path: "/";
  maxAge?: number;
} {
  const base = {
    name: cookie.name,
    value: cookie.value,
    httpOnly: cookie.httpOnly,
    secure: true as const,
    sameSite: "strict" as const,
    path: "/" as const,
  };
  return cookie.maxAgeSeconds === null ? base : { ...base, maxAge: cookie.maxAgeSeconds };
}

/**
 * The cookie the BFF forwards upstream for an operation, and nothing else.
 *
 * This is a lookup, not a filter over the browser's headers: a name is chosen by
 * the operation's credential requirement and a single value is read for it. There
 * is no code path in which a browser `Cookie:` header is forwarded as-is, so an
 * investor cookie, the CSRF cookie or any third cookie cannot reach the backend —
 * the backend 404s on all of them.
 */
export function credentialCookieName(kind: "none" | "challenge" | "session"): string | null {
  if (kind === "none") return null;
  return kind === "session" ? ADMIN_COOKIES.session : ADMIN_COOKIES.challenge;
}
