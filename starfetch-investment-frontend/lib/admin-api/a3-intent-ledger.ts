/**
 * THE A3 INTENT LEDGER — one idempotency key per intent, and the rules for keeping it.
 *
 * ===========================================================================
 * WHAT WAS WRONG (Round 2, §4)
 * ===========================================================================
 * `submitA3Mutation` accepted `idempotencyKey?: string` and fell back to
 * `newIdempotencyKey()` when it was absent. Every A3 call site omitted it. So:
 *
 *   - every submission minted a FRESH key, which means the same operator clicking
 *     twice produced two distinct requests and the backend could not collapse them;
 *   - an UNCERTAIN outcome (timeout, dropped connection, 5xx) had no key to reuse, so
 *     the natural "try again" was a new request — the exact double-application the
 *     Idempotency-Key header exists to prevent;
 *   - and because nothing was retained, "the key must survive an uncertain outcome"
 *     was unachievable rather than merely unimplemented.
 *
 * ===========================================================================
 * THE MODEL
 * ===========================================================================
 * An INTENT is the tuple that makes two submissions "the same request":
 *
 *     operation + targetId + targetVersion + bodyText
 *
 * Any difference means a different intent and therefore a different key:
 *
 *   - a changed PAYLOAD (the operator edited the reason) → new intent;
 *   - a changed TARGET (they moved to another account) → new intent;
 *   - a changed VERSION (the record moved under them) → new intent.
 *
 * Those three are not a convenience; reusing a key across a changed payload is worse
 * than useless — the backend would answer `422 IDEMPOTENCY_KEY_REUSED` for a request
 * it has never seen, which reads to the operator as a duplicate-submission error.
 *
 * ===========================================================================
 * THE FOUR STATES
 * ===========================================================================
 *   RESERVED  a key is held for this intent and NO response has been received.
 *             Further claims with the same intent REUSE the key (a replay).
 *   SETTLED   a definitive response arrived (200 applied / 202 submitted / a 4xx
 *             rejection). The key is released: a new attempt is a new intent.
 *   UNCERTAIN the outcome is unknown (timeout, dropped connection, 5xx). The key is
 *             RETAINED. This is the entire point — retrying must replay, not re-send.
 *   IDLE      nothing held.
 *
 * A claim while RESERVED or UNCERTAIN returns `isRetry: true`. A caller that receives
 * `isRetry` must reconcile before deciding what to show; it must never present it as
 * a fresh submission.
 *
 * ===========================================================================
 * WHY THIS IS A PURE MODULE
 * ===========================================================================
 * Same reason as `a2-intent-adapter.ts`: decision logic inside a React hook can only
 * be reached through a mounted component, so "a second click does not mint a second
 * key" cannot be proven. Here it is a pure reducer and `tests/a3` drives it directly
 * with duplicate clicks, concurrent claims, dropped connections, timeouts and changed
 * payloads.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The immutable identity of one intent. Two equal intents are the same request. */
export type IntentFingerprint = {
  readonly operation: string;
  readonly targetId: string;
  readonly targetVersion: number;
  readonly bodyText: string;
};

/**
 * The ledger state.
 *
 * `key` is present only while a key is HELD (RESERVED or UNCERTAIN). `fingerprint`
 * records what the held key belongs to, so a changed payload can be detected without
 * the caller having to remember anything.
 */
export type LedgerState =
  | { readonly status: "IDLE" }
  | {
      readonly status: "RESERVED" | "UNCERTAIN" | "SETTLED";
      readonly key: string;
      readonly fingerprint: IntentFingerprint;
      /** How many times this key has been claimed. 1 means the first attempt. */
      readonly attempts: number;
    };

export const IDLE_LEDGER: LedgerState = { status: "IDLE" };

/**
 * A claim, or a refusal that carries no key.
 *
 * NOTE THE SHAPE. The refusal branch has no `key`, exactly as in the A2 adapter: a
 * caller physically cannot obtain a key from a refused claim, so it cannot send a
 * protected request the ledger declined.
 */
export type LedgerClaim =
  | { readonly ok: true; readonly key: string; readonly isRetry: boolean; readonly state: LedgerState }
  | { readonly ok: false; readonly reason: string; readonly state: LedgerState };

/** What happened to a request, from the ledger's point of view. */
export type LedgerOutcome =
  /** 200 (applied) or 202 (queued for approval) — a definitive acceptance. */
  | "accepted"
  /** A definitive rejection: 4xx that is NOT a timeout and NOT a conflict-after-apply. */
  | "rejected"
  /**
   * The request MAY have been applied: timeout, dropped connection, 5xx, or a 409
   * whose meaning is ambiguous. The key is RETAINED.
   */
  | "uncertain";

// ---------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------

/**
 * Whether two fingerprints describe the same request.
 *
 * `bodyText` is compared EXACTLY, byte for byte, not after normalisation: the key is
 * bound to the bytes that will be hashed for step-up, and two bodies that differ only
 * in whitespace are two different payloads to the backend.
 */
export function sameFingerprint(a: IntentFingerprint, b: IntentFingerprint): boolean {
  return (
    a.operation === b.operation &&
    a.targetId === b.targetId &&
    a.targetVersion === b.targetVersion &&
    a.bodyText === b.bodyText
  );
}

// ---------------------------------------------------------------------------
// The reducer
// ---------------------------------------------------------------------------

/** Which parts of an intent changed. Used to explain a key release to the operator. */
export type IntentChange = "operation" | "target" | "version" | "payload" | "none";

export function describeChange(a: IntentFingerprint, b: IntentFingerprint): IntentChange {
  if (a.operation !== b.operation) return "operation";
  if (a.targetId !== b.targetId) return "target";
  if (a.targetVersion !== b.targetVersion) return "version";
  if (a.bodyText !== b.bodyText) return "payload";
  return "none";
}

/**
 * Claim a key for `fingerprint`.
 *
 * THE RULES, IN ORDER:
 *
 *  1. IDLE → mint a new key, RESERVED, first attempt.
 *  2. RESERVED with the SAME fingerprint → reuse (a double-click or a repeated
 *     submit). `isRetry` is true so the caller knows not to present it as new.
 *  3. UNCERTAIN with the SAME fingerprint → reuse, still `isRetry`. THIS is the
 *     retention that round 1 lacked.
 *  4. A DIFFERENT fingerprint → the held key is released and a fresh one minted.
 *     A different payload/target/version is a different request; replaying the old
 *     key would make the backend reject a request it has never seen.
 *  5. SETTLED → a fresh key. A reply has been received; a new attempt is genuinely
 *     a new submission.
 *
 * `mint` is injected rather than imported so the tests can make keys deterministic.
 * It is called ONLY on the paths that need a new key.
 */
export function claimKey(state: LedgerState, fingerprint: IntentFingerprint, mint: () => string): LedgerClaim {
  if (state.status === "IDLE") {
    // MINTED ONCE and used for BOTH the returned key and the stored state. Calling
    // `mint()` twice here would hand the caller one key and remember another, so the
    // first retry would look like a new intent.
    const key = mint();
    return { ok: true, key, isRetry: false, state: { status: "RESERVED", key, fingerprint, attempts: 1 } };
  }

  if (state.status === "SETTLED") {
    const key = mint();
    return { ok: true, key, isRetry: false, state: { status: "RESERVED", key, fingerprint, attempts: 1 } };
  }

  // RESERVED or UNCERTAIN: the key is held.
  if (sameFingerprint(state.fingerprint, fingerprint)) {
    return {
      ok: true,
      key: state.key,
      // Attempts beyond the first mean this is a replay of a held intent.
      isRetry: state.attempts >= 1,
      state: { ...state, attempts: state.attempts + 1 },
    };
  }

  /*
   * A DIFFERENT INTENT. Release the old key.
   *
   * `describeChange` is not used to decide anything — the fingerprints already
   * decided — but the reason is worth recording for the operator-facing message.
   */
  const key = mint();
  return { ok: true, key, isRetry: false, state: { status: "RESERVED", key, fingerprint, attempts: 1 } };
}

/**
 * Record what happened.
 *
 * THE RETENTION RULE IS HERE, AND IT IS THE WHOLE PROTECTION:
 *
 * `uncertain` KEEPS the key and the fingerprint, so the next claim with the same
 * intent replays instead of re-sending a new request. `accepted` and `rejected` are
 * definitive and release it.
 *
 * A caller must pass `uncertain` — never `rejected` — for a timeout, a dropped
 * connection, or a 5xx. Claiming such an outcome was a definitive failure is how a
 * frontend reports "it did not happen" for something that may well have happened.
 */
export function settleKey(state: LedgerState, outcome: LedgerOutcome): LedgerState {
  if (state.status === "IDLE" || state.status === "SETTLED") return state;

  if (outcome === "uncertain") {
    // Retained. The SAME key and fingerprint stay held for a replay.
    return { ...state, status: "UNCERTAIN" };
  }

  // accepted / rejected: definitive, so release.
  return { status: "SETTLED", key: state.key, fingerprint: state.fingerprint, attempts: state.attempts };
}

/**
 * Whether the ledger is holding a key for an unresolved intent.
 *
 * Used by the UI to keep the submit button in a "check before retrying" posture and
 * to refuse to start a DIFFERENT intent on the same record without telling the
 * operator that an earlier attempt is unresolved.
 */
export function hasUnresolvedIntent(state: LedgerState): boolean {
  return state.status === "RESERVED" || state.status === "UNCERTAIN";
}

/**
 * Classify an HTTP status into a ledger outcome.
 *
 * THE THREE-WAY SPLIT MATTERS:
 *
 *   - 200/202 are definitive acceptances;
 *   - 4xx are definitive rejections (the backend answered and refused);
 *   - 5xx, 408 and 429 are UNCERTAIN — the request may have been processed. 429 is
 *     included because a rate-limited request is not a refused one; it is one that
 *     may or may not have been seen.
 *
 * A 409 is treated as `uncertain` on purpose: the contract uses 409 for
 * `RESOURCE_VERSION_STALE`, `APPROVAL_EXPIRED` and `IDEMPOTENCY_KEY_REUSED`, and
 * from the browser's side the safe reading is "do not mint a new key, look first".
 */
export function outcomeForStatus(status: number): LedgerOutcome {
  if (status >= 200 && status < 300) return "accepted";
  if (status === 408 || status === 409 || status === 429) return "uncertain";
  if (status >= 500) return "uncertain";
  if (status >= 400) return "rejected";
  return "uncertain";
}

/**
 * A network failure with no HTTP status — the canonical dropped connection.
 *
 * ALWAYS `uncertain`, never `rejected`: the request was written to a socket, and no
 * one knows whether the server read it.
 */
export const NETWORK_FAILURE_OUTCOME: LedgerOutcome = "uncertain";
