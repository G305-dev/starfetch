/**
 * BANK DETAILS — what may be shown, and what must be said instead.
 *
 * ===========================================================================
 * THE PROBLEM THIS SOLVES
 * ===========================================================================
 * 1.1.0-a3c describes a bank record along four independent axes, and three of them can
 * make a record look "fine" while it is not:
 *
 *   `redacted`      the VIEWER may not read bank details. bankName and
 *                   accountNumberMasked arrive null. Without this flag, "not permitted"
 *                   is indistinguishable from "the investor has no bank name".
 *   `status`        PENDING_VERIFICATION | VERIFIED | REJECTED | SUPERSEDED.
 *   `matchesSource` the record still matches the CURRENT approved source revision. FALSE
 *                   means a later revision exists: it cannot be VERIFIED and cannot back
 *                   an activation. It is not wrong — it is out of date.
 *   `verify`        (state, allowedDecisions) — what THIS viewer may do now.
 *
 * Round 3 rendered `status` and `verify` and IGNORED `redacted` and `matchesSource`
 * entirely. Two consequences, both false statements to a reviewer:
 *
 *   - a redacted record showed the backend's nulls as blank fields, implying the investor
 *     has no bank name;
 *   - a record whose source had moved on rendered exactly like a record that had not, so
 *     the page invited a verification the backend would refuse with BANK_SOURCE_CHANGED.
 *
 * ===========================================================================
 * THE SIX SITUATIONS THE BRIEF NAMES, KEPT APART
 * ===========================================================================
 *   1. HIDDEN_BY_PERMISSION   redacted — the viewer may not see these details.
 *   2. MISSING                there is no bank record at all.
 *   3. SOURCE_MISMATCH        a record exists but no longer matches the current source.
 *   4. SOURCE_UNAVAILABLE     the investor's source cannot be read (with a backend reason).
 *   5. PENDING_VERIFICATION   a record awaits independent verification.
 *   6. SUPERSEDED             an older record, replaced by a later one.
 *
 * They are DIFFERENT PROBLEMS WITH DIFFERENT NEXT STEPS, so they get different sentences.
 * Collapsing any two of them tells the operator to do the wrong thing.
 *
 * This module is pure and returns both a code and the operator-facing copy, so the
 * component cannot invent a seventh wording and the tests can pin all six.
 */

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export type BankRecordView = {
  status: string;
  bankName?: string | null;
  accountNumberMasked?: string | null;
  redacted?: boolean;
  matchesSource?: boolean;
};

export type BankSourceView = {
  state: string;
  reason?: string | null;
  matchesCurrent?: boolean;
  bankName?: string | null;
  accountNumberMasked?: string | null;
};

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type BankSituationCode =
  | "HIDDEN_BY_PERMISSION"
  | "MISSING"
  | "SOURCE_MISMATCH"
  | "SOURCE_UNAVAILABLE"
  | "PENDING_VERIFICATION"
  | "SUPERSEDED"
  | "VERIFIED"
  | "REJECTED";

export type BankSituation = {
  readonly code: BankSituationCode;
  /** The sentence to render. Never empty. */
  readonly headline: string;
  /** What the operator should do next, or null when there is nothing to do. */
  readonly nextStep: string | null;
  /** True when the situation makes verification impossible regardless of `verify`. */
  readonly blocksVerification: boolean;
  /** True when the facts are withheld from this viewer rather than absent. */
  readonly hidden: boolean;
};

function hasValue(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

// ---------------------------------------------------------------------------
// The classification
// ---------------------------------------------------------------------------

/**
 * Classify the account's CURRENT bank record.
 *
 * ORDER MATTERS, and each step is a different fact:
 *
 *   1. No record at all → MISSING. (Not "redacted": a null record is a null record.)
 *   2. `redacted` → HIDDEN_BY_PERMISSION. This is checked BEFORE status, because a
 *      redacted record's status is still meaningful but its NAME and NUMBER are not, and
 *      the reviewer must be told which of those they are looking at.
 *   3. `matchesSource === false` → SOURCE_MISMATCH. Checked before PENDING_VERIFICATION
 *      because the record may ALSO be pending, and "the source moved on" is the fact that
 *      changes what the operator can do.
 *   4. SUPERSEDED / REJECTED / VERIFIED are terminal-ish and state themselves.
 *   5. Otherwise PENDING_VERIFICATION.
 */
export function classifyBankRecord(record: BankRecordView | null | undefined): BankSituation {
  if (!record) {
    return {
      code: "MISSING",
      headline:
        "This account has no bank record. Activation requires a VERIFIED record, so one must be adopted from the investor's approved source and then verified.",
      nextStep:
        "Request a bank-details change (which adopts the investor's own source), then obtain approval and evidence verification. Standard requests require different staff; the backend determines single-actor eligibility.",
      blocksVerification: true,
      hidden: false,
    };
  }

  /*
   * (2) REDACTED OUTRANKS EVERYTHING ELSE ABOUT THE VALUES.
   *
   * The backend sends `bankName: null` and `accountNumberMasked: null` to a viewer without
   * `bank-details.read`. Reporting those nulls as "no bank name on record" would be a
   * statement about the INVESTOR derived from a statement about the VIEWER's permissions.
   */
  if (record.redacted === true) {
    return {
      code: "HIDDEN_BY_PERMISSION",
      headline:
        "The bank name and account number are hidden from you because your role cannot read bank details. They have not been lost, and this page will not guess them.",
      nextStep:
        "A colleague holding the bank-details.read permission can confirm them. Everything below shows only what your role is permitted to see.",
      blocksVerification: false,
      hidden: true,
    };
  }

  /*
   * (3) SOURCE MISMATCH. Not an error and not a lie on the record's part: the investor
   * changed their own bank details, so this record is frozen at values that are no longer
   * the current source. The contract says it cannot be VERIFIED and cannot back an
   * activation — so the operator must reject it, not approve it.
   */
  if (record.matchesSource === false) {
    return {
      code: "SOURCE_MISMATCH",
      headline:
        "This bank record no longer matches the investor's current approved bank details, because a later revision of their source exists. It cannot be verified and cannot support an activation.",
      nextStep:
        "Reject it where the backend offers a rejection, then have the newer source adopted by a bank-details change. It may still be rejected when verification is otherwise unavailable.",
      blocksVerification: true,
      hidden: false,
    };
  }

  if (record.status === "SUPERSEDED") {
    return {
      code: "SUPERSEDED",
      headline: "This record has been superseded by a newer bank record and is kept for history only.",
      nextStep: "Look at the current record. Nothing can be decided about a superseded one.",
      blocksVerification: true,
      hidden: false,
    };
  }

  if (record.status === "REJECTED") {
    return {
      code: "REJECTED",
      headline: "Independent verification rejected these bank details.",
      nextStep:
        "A new bank-details change is required before this account can be activated. Rejection is a decision about the details, not about the investor.",
      blocksVerification: true,
      hidden: false,
    };
  }

  if (record.status === "VERIFIED") {
    return {
      code: "VERIFIED",
      headline: "These bank details have been verified by a backend-authorized staff member.",
      nextStep: null,
      blocksVerification: false,
      hidden: false,
    };
  }

  // PENDING_VERIFICATION, and any status this build does not recognise is treated as
  // still requiring a decision rather than silently as verified.
  const named = hasValue(record.bankName) ? record.bankName.trim() : null;
  const masked = hasValue(record.accountNumberMasked) ? record.accountNumberMasked.trim() : null;
  return {
    code: "PENDING_VERIFICATION",
    headline:
      named && masked
        ? `These bank details (${named} · ${masked}) are awaiting verification by a backend-eligible staff member.`
        : "These bank details are awaiting verification by a backend-eligible staff member.",
    nextStep: "A staff member who did not request the change must verify or reject them.",
    blocksVerification: false,
    hidden: false,
  };
}

/**
 * Classify the investor's SOURCE, which is a separate object from the record.
 *
 * The five states are the contract's own, and the two that look similar to a casual
 * reader — INCOMPLETE and NOT_APPROVED — are deliberately given different sentences: in
 * the first the investor must supply more, in the second they are waiting on an approval.
 */
export function classifyBankSource(source: BankSourceView | null | undefined, reasonLabel: (r: string | null | undefined) => string): BankSituation {
  if (!source) {
    return {
      code: "SOURCE_UNAVAILABLE",
      headline: "The investor's bank source was not supplied, so nothing can be adopted from it.",
      nextStep: "Reload the record. If it persists, the backend is not describing a source for this account.",
      blocksVerification: true,
      hidden: false,
    };
  }

  switch (source.state) {
    case "OK":
      /*
       * `matchesCurrent` is the SOURCE-SIDE twin of the record's `matchesSource`. When it
       * is true, a change request would be refused as BANK_DETAILS_UNCHANGED — worth saying
       * up front rather than letting the operator discover it from a 422.
       */
      return {
        code: "VERIFIED",
        headline: source.matchesCurrent
          ? "The investor's approved source already matches the recorded details, so a change request would be refused as BANK_DETAILS_UNCHANGED."
          : "The investor's approved source can be adopted by a bank-details change.",
        nextStep: source.matchesCurrent ? null : "Request a bank-details change if the current record needs replacing.",
        blocksVerification: false,
        hidden: false,
      };
    case "MISSING":
      return {
        code: "MISSING",
        headline: "The investor has no bank source on file, so there is nothing to adopt. A change request would be refused as BANK_DETAILS_MISSING.",
        nextStep: "The investor must supply bank details in their own profile first.",
        blocksVerification: true,
        hidden: false,
      };
    case "INCOMPLETE":
      return {
        code: "MISSING",
        headline: "The investor's bank source is incomplete, so a change request would be refused as BANK_SOURCE_INCOMPLETE.",
        nextStep: "The investor must complete their own bank details; the system has not lost them.",
        blocksVerification: true,
        hidden: false,
      };
    case "NOT_APPROVED":
      return {
        code: "MISSING",
        headline: "The investor's bank source is complete but not approved yet (KYC or corporate application), so a change request would be refused as BANK_SOURCE_NOT_APPROVED.",
        nextStep: "The investor is waiting on an approval, not on supplying more data.",
        blocksVerification: true,
        hidden: false,
      };
    case "UNAVAILABLE":
      return {
        code: "SOURCE_UNAVAILABLE",
        headline: `${reasonLabel(source.reason)} Nothing is adopted from a source that cannot be read.`,
        nextStep: "Retry when the source can be read. This is not a decision the operator can force.",
        blocksVerification: true,
        hidden: false,
      };
    default:
      return {
        code: "SOURCE_UNAVAILABLE",
        headline: "The investor's bank source could not be read, for a state this page does not recognise. It is treated as unavailable.",
        nextStep: "Reload the record; report the state if it persists.",
        blocksVerification: true,
        hidden: false,
      };
  }
}

/**
 * Whether the page may render a bank name or an account number for this record.
 *
 * False for a redacted record AND for a record whose name/number are simply absent. The
 * component uses this instead of testing the field inline, so "permission hid it" and
 * "there is nothing to show" cannot diverge across two call sites.
 */
export function mayShowBankIdentity(record: BankRecordView | null | undefined): boolean {
  if (!record || record.redacted === true) return false;
  return hasValue(record.bankName) || hasValue(record.accountNumberMasked);
}
