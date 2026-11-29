/**
 * Admin cookie NAMES — the one part of the signing module a browser may import.
 *
 * WHY THIS FILE EXISTS
 * ---------------------------------------------------------------------------
 * `signing.ts` imports `node:crypto` because it computes HMACs, so it can never
 * be reached from a client component — and that is exactly what we want for the
 * signing key. But the browser legitimately needs three cookie NAMES: it must
 * read the CSRF cookie to put its value in `X-CSRF-Token`, and it must know
 * which names belong to the admin surface so it never confuses them with an
 * investor cookie.
 *
 * Those names are not secrets. They are visible in every response header, in
 * the browser's own storage, and in this repository. What must never reach the
 * browser is the HMAC key, and it does not: this module imports nothing.
 *
 * That distinction was previously not made. `auth-client.ts` imported
 * `ADMIN_COOKIES` from `signing.ts`, which dragged `node:crypto` into the client
 * bundle and broke the production build outright (`UnhandledSchemeError` for
 * `node:crypto`). The build failure was the good outcome — the alternative is a
 * bundler that silently polyfills and ships something nobody audited.
 *
 * `signing.ts` re-exports these so there is exactly one definition of each name
 * and no chance of the server and browser disagreeing about a cookie.
 */

/** The three backend-issued admin cookies. Names only — no values, no secrets. */
export const ADMIN_COOKIES = {
  session: "__Host-sf_admin_session",
  challenge: "__Host-sf_admin_mfa",
  csrf: "__Host-sf_admin_csrf",
} as const;

/**
 * Cookies the BFF may forward upstream.
 *
 * The backend rejects ANY other cookie with a 404, including the CSRF cookie and
 * the investor `sf_refresh`. The CSRF value travels as a header, never a cookie.
 */
export const FORWARDABLE_COOKIES: readonly string[] = [ADMIN_COOKIES.session, ADMIN_COOKIES.challenge];

/** Which credential a given operation carries. */
export type CredentialKind = "none" | "challenge" | "session";
