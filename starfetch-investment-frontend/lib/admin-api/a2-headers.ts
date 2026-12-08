/**
 * A2 HEADER VALIDATORS — the two headers whose SHAPE is part of the contract.
 *
 * Kept in their own dependency-free module so the contract test can import them
 * without pulling in `next/server` through the BFF pipeline. The validators are
 * unchanged by the move; there is one implementation and the BFF imports it.
 */

/**
 * `If-Match` validation. The contract's example is `"3"` — a QUOTED version
 * string. Both the quoted form the backend emits and a bare integer are accepted,
 * because the UI reads `etag` from the record and forwards it verbatim, and a
 * backend that ever emitted a bare number should not break the portal. Anything
 * else (a wildcard, a list, a date, a weak validator) is refused: `If-Match: *`
 * would let the UI mutate a version it never saw.
 */
export function validIfMatch(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d{1,9}$/.test(trimmed)) return trimmed;
  if (/^"\d{1,9}"$/.test(trimmed)) return trimmed;
  return null;
}

/** `Idempotency-Key` shape from the contract: 16–64 characters of `[A-Za-z0-9_-]`. */
export function validIdempotencyKey(value: string | null): string | null {
  if (!value) return null;
  return /^[A-Za-z0-9_-]{16,64}$/.test(value) ? value : null;
}

