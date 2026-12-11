/**
 * A3 ENUMERATIONS, BLOCKER CODES AND THEIR LABELS.
 *
 * Every value here is copied from `investor-accounts.constants.ts` and the
 * OpenAPI document. Nothing is invented, and nothing that the backend did not
 * enumerate is accepted silently.
 *
 * ---------------------------------------------------------------------------
 * THE BLOCKER SHAPE — THE CONFIRMED CONTRACT DISCREPANCY
 * ---------------------------------------------------------------------------
 * The 1.0.0-a3 OpenAPI document types `availableActions.<X>.blockers` and
 * `error.context.blockers` as arrays of `{ code, message }` OBJECTS. The backend
 * actually emits **plain strings** — `blockers: ['KYC_NOT_APPROVED']` — in both
 * places. The controller reference and the handoff's own discrepancy note agree
 * on this, so the string shape is what this build renders.
 *
 * `normalizeBlockers()` therefore accepts BOTH:
 *
 *   - a string, which is the real shape and is used verbatim;
 *   - an object with a `code`, which is the provisional documented shape, so the
 *     UI keeps working if David's corrected contract ships structured blockers.
 *
 * An object WITHOUT a usable `code` cannot be given a readable label and is
 * DROPPED rather than rendered as `[object Object]` — which is precisely the
 * class of defect the A2 review found in the staff directory and which this phase
 * is required not to repeat.
 *
 * A code this build does not recognise is rendered with a safe fallback
 * (`BLOCKER_LABELS[code] ?? code.replace(/_/g, ' ').toLowerCase()`), so a backend
 * that adds a blocker tomorrow produces "some new condition" rather than a blank
 * row or a crash. It is never hidden: a blocker the operator cannot see is a
 * button that appears broken for no reason.
 */

import type { ActionState } from "./a3-contracts";

// ---------------------------------------------------------------------------
// Account and investor statuses
// ---------------------------------------------------------------------------

/** The five stored account statuses. */
export const ACCOUNT_STATUSES = ["PENDING_ACTIVATION", "ACTIVE", "RESTRICTED", "SUSPENDED", "CLOSED"] as const;
export type AcctStatus = (typeof ACCOUNT_STATUSES)[number];

/**
 * The investor LIST's `accountStatus`, which is the stored statuses PLUS two
 * derived states for a person with no account of record. They are derived, not
 * stored: `NO_ACCOUNT` means the investor has no `investment_accounts` row, and
 * `QUARANTINED` means an OPEN quarantine record names them.
 */
export const INVESTOR_ACCOUNT_STATUS_FILTERS = [...ACCOUNT_STATUSES, "NO_ACCOUNT", "QUARANTINED", "NOT_ELIGIBLE"] as const;

/*
 * 1.1.0-a3c — JOINT IS NOT AN INVESTOR IDENTITY TYPE.
 *
 * 1.0.0-a3 listed JOINT among the investor identity types. David's acceptance
 * correction states it plainly: "A person is never JOINT". `accountType` on a
 * person is INDIVIDUAL, CORPORATE or UNCLASSIFIED (`users.primaryAccountType`);
 * joint membership is a RELATIONSHIP carried by `jointMember` /
 * `jointMemberships`. Sending `accountType=JOINT` is now a 400 VALIDATION_FAILED.
 *
 * Three separate vocabularies were collapsed into one constant before, which is
 * how JOINT leaked into a filter it no longer belongs to:
 *
 *   INVESTOR_IDENTITY_TYPES   the identity a person may have (rows + filter)
 *   INVESTOR_TYPE_FILTERS     what `accountType` accepts as a filter
 *   ACCOUNT_TYPES             what an ACCOUNT may be (JOINT lives HERE, legitimately)
 */
export const INVESTOR_IDENTITY_TYPES = ["INDIVIDUAL", "CORPORATE", "UNCLASSIFIED"] as const;
/** The identity types `accountType` accepts as a filter. JOINT → 400. */
export const INVESTOR_TYPE_FILTERS = INVESTOR_IDENTITY_TYPES;
/**
 * An INVESTOR ROW's `accountType`. Same three values plus no JOINT — kept as its
 * own name because the row and the filter are separate declarations in the
 * document, and a future divergence must not silently follow one constant.
 */
export const INVESTOR_ACCOUNT_TYPES = ["INDIVIDUAL", "CORPORATE", "UNCLASSIFIED"] as const;
/**
 * The type of an ACCOUNT OF RECORD (not of a person). JOINT is a real account
 * type and belongs here; do not reuse this list for an investor.
 */
export const ACCOUNT_TYPES = ["INDIVIDUAL", "JOINT", "CORPORATE"] as const;

export const KYC_STATUSES = ["NOT_STARTED", "DRAFT", "SUBMITTED", "UNDER_REVIEW", "INFO_REQUIRED", "APPROVED", "REJECTED"] as const;
export type KycStatus = (typeof KYC_STATUSES)[number];

export const ACCOUNT_RELATIONSHIPS = ["OWNER", "JOINT_MEMBER", "CORPORATE_INITIATOR"] as const;
export const BANK_STATUSES = ["PENDING_VERIFICATION", "VERIFIED", "REJECTED", "SUPERSEDED"] as const;
/** 1.1.0-a3c: the source can be INCOMPLETE or NOT_APPROVED as well as absent. */
export const BANK_SOURCE_STATES = ["OK", "MISSING", "INCOMPLETE", "NOT_APPROVED", "UNAVAILABLE"] as const;
export const QUARANTINE_STATUSES = ["OPEN", "RESOLVED"] as const;
/**
 * The RESOLUTION REQUEST BODY enum (`POST .../resolution-requests`).
 * Distinct from QUARANTINE_RESOLUTION_OUTCOMES below, which is what a RESOLVED
 * record reports back. Confusing the two was a defect in 1.0.0-a3's shape.
 */
export const QUARANTINE_RESOLUTIONS = ["LINK_EXISTING_ACCOUNT", "CREATE_ACCOUNT", "NO_ACCOUNT"] as const;
/**
 * The recorded OUTCOME of a RESOLVED finding. The backend maps
 * LINK_EXISTING_ACCOUNT → LINKED_EXISTING, CREATE_ACCOUNT → CREATED_ACCOUNT,
 * NO_ACCOUNT → NO_ACCOUNT. A request value must never be rendered as an outcome.
 */
export const QUARANTINE_RESOLUTION_OUTCOMES = ["LINKED_EXISTING", "CREATED_ACCOUNT", "NO_ACCOUNT"] as const;
export const BANK_VERIFICATION_DECISIONS = ["VERIFIED", "REJECTED"] as const;
export const BANK_VERIFICATION_METHODS = [
  "MANUAL_BANK_STATEMENT",
  "MANUAL_BANK_LETTER",
  "MANUAL_CANCELLED_CHEQUE",
  "MANUAL_OTHER_DOCUMENT",
] as const;
export const DEACTIVATION_REASON_CODES = [
  "INVESTOR_REQUEST",
  "DECEASED",
  "REGULATORY_INSTRUCTION",
  "FRAUD_RISK",
  "DUPLICATE_PROFILE",
  "OTHER",
] as const;
export const SUSPENSION_REASON_CODES = [
  "COMPLIANCE_REVIEW",
  "REGULATORY_INSTRUCTION",
  "FRAUD_RISK",
  "INVESTOR_REQUEST",
  "OTHER",
] as const;
export const CLOSURE_REASON_CODES = [
  "INVESTOR_REQUEST",
  "DECEASED",
  "REGULATORY_INSTRUCTION",
  "DUPLICATE_ACCOUNT",
  "OTHER",
] as const;

/**
 * Every code the backend defines, in the CONTRACT'S OWN ORDER so a diff against the
 * supplied document is readable. Kept as a closed list so the contract test can pin it.
 *
 * FOUR CODES WERE MISSING until Round 4, and the way they went missing is worth
 * recording: `BLOCKER_LABELS` had grown to 30 entries (it is what renders the text),
 * but this array — which is what the TYPE and the contract comparison are built from —
 * still held 26. So `BANK_SOURCE_NOT_APPROVED`, `BANK_SOURCE_INCOMPLETE`,
 * `JOINT_BANK_SOURCE_NOT_SUPPORTED` and `ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE`
 * rendered correctly when the backend sent them but were absent from the union the
 * code compiles against. The gate said "at least 26" and passed, which is exactly how
 * a tolerance hides drift. It now asserts exactly 30.
 */
export const BLOCKER_CODES = [
  "ACCOUNT_NOT_PENDING_OR_SUSPENDED",
  "ACCOUNT_CLOSED",
  "ACCOUNT_NOT_ACTIVE",
  "OWNERSHIP_INVALID",
  "OWNERSHIP_QUARANTINED",
  "KYC_NOT_APPROVED",
  "JOINT_MEMBER_KYC_NOT_APPROVED",
  "BANK_DETAILS_MISSING",
  "BANK_DETAILS_NOT_VERIFIED",
  "BANK_SOURCE_CHANGED",
  "BANK_SOURCE_UNAVAILABLE",
  "BANK_SOURCE_NOT_APPROVED",
  "BANK_SOURCE_INCOMPLETE",
  "JOINT_BANK_SOURCE_NOT_SUPPORTED",
  "BANK_DETAILS_UNCHANGED",
  "ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE",
  "OWNER_DEACTIVATED",
  "INVESTOR_ALREADY_DEACTIVATED",
  "INVESTOR_HAS_ACTIVE_ACCOUNT",
  "INVESTOR_IN_ACTIVE_JOINT_ACCOUNT",
  "NOT_AN_INVESTOR",
  "NO_CHANGE",
  "QUARANTINE_NOT_OPEN",
  "QUARANTINE_TARGET_INVALID",
  "PORTFOLIO_ALREADY_LINKED",
  "ACCOUNT_ALREADY_HAS_PORTFOLIO",
  "OWNER_ALREADY_HAS_ACCOUNT",
  "VERIFIER_NOT_INDEPENDENT",
  "BANK_RECORD_NOT_PENDING",
  "PORTFOLIO_HAS_HOLDINGS",
] as const;

export type BlockerCode = (typeof BLOCKER_CODES)[number];

/**
 * Blocker code → the sentence the operator reads.
 *
 * Each one says WHAT IS WRONG and, where the contract names a remedy, WHAT TO DO.
 * Two of them are the difference between a usable screen and a dead end:
 *
 *   - `INVESTOR_HAS_ACTIVE_ACCOUNT`: deactivation is blocked until the account is
 *     suspended or closed, and the operator cannot discover that by staring at a
 *     greyed-out button.
 *   - `JOINT_BANK_SOURCE` (surfaced as `BANK_SOURCE_UNAVAILABLE` with that reason):
 *     A3-D2/K-2 means joint accounts CANNOT be activated at all in this phase. The
 *     copy says so plainly rather than implying the operator is missing a step.
 */
/*
 * THE LABELS ARE THE CONTRACT'S, VERBATIM — NOT OUR PARAPHRASES.
 *
 * 1.1.0-a3c publishes every blocker's English text at the document root under
 * `x-starfetch-blocker-labels`, generated from the backend's own BLOCKER_LABELS so
 * the two can never drift. The previous round hand-wrote approximations here. They
 * were close, but "close" is wrong for operator-facing copy: a staff member reading
 * a slightly different sentence than the one the backend, the audit trail and the
 * Approval Center all use is being told a subtly different rule.
 *
 * §17.10 asserts every code the document defines has an identical label here, and
 * that this file defines no code the document does not — so the two cannot diverge
 * in either direction.
 */
export const BLOCKER_LABELS: Record<string, string> = {
  ACCOUNT_NOT_PENDING_OR_SUSPENDED: "Only a pending or suspended account can be activated.",
  ACCOUNT_CLOSED: "The account is closed.",
  ACCOUNT_NOT_ACTIVE: "Only an active account can be suspended.",
  OWNERSHIP_INVALID: "The account owner is not a valid owner for this account type.",
  OWNERSHIP_QUARANTINED: "The owner has an open reconciliation (quarantine) finding.",
  KYC_NOT_APPROVED: "KYC has not been approved.",
  JOINT_MEMBER_KYC_NOT_APPROVED: "KYC has not been approved for every joint member.",
  BANK_DETAILS_MISSING: "No bank details are on record.",
  BANK_DETAILS_NOT_VERIFIED: "The bank details have not been verified yet.",
  BANK_SOURCE_CHANGED: "The investor's bank details source changed after it was adopted; adopt and verify it again.",
  BANK_SOURCE_UNAVAILABLE: "The investor's bank details source cannot be read right now.",
  BANK_SOURCE_NOT_APPROVED: "The investor's bank details source is not approved yet (KYC or corporate application).",
  BANK_SOURCE_INCOMPLETE: "The investor's bank details source is incomplete.",
  JOINT_BANK_SOURCE_NOT_SUPPORTED: "Bank details for joint accounts are not supported in this release.",
  BANK_DETAILS_UNCHANGED: "The bank details already match the current source.",
  ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE: "Suspend the account (approved suspension) before replacing its bank details.",
  OWNER_DEACTIVATED: "An owner of this account is deactivated.",
  INVESTOR_ALREADY_DEACTIVATED: "The investor is already deactivated.",
  INVESTOR_HAS_ACTIVE_ACCOUNT: "The investor owns an active account; suspend or close it first.",
  INVESTOR_IN_ACTIVE_JOINT_ACCOUNT: "The investor is a member of an active joint account; suspend or close it first.",
  NOT_AN_INVESTOR: "The user is not an investor.",
  NO_CHANGE: "Nothing would change.",
  QUARANTINE_NOT_OPEN: "The quarantine finding is already resolved.",
  QUARANTINE_TARGET_INVALID: "This resolution does not fit the quarantine finding.",
  PORTFOLIO_ALREADY_LINKED: "The portfolio is already linked to an account.",
  ACCOUNT_ALREADY_HAS_PORTFOLIO: "The account already has a portfolio.",
  OWNER_ALREADY_HAS_ACCOUNT: "The owner already has an account.",
  VERIFIER_NOT_INDEPENDENT: "You requested or approved this change, so you cannot verify it.",
  BANK_RECORD_NOT_PENDING: "These bank details are not awaiting verification.",
  PORTFOLIO_HAS_HOLDINGS: "The linked portfolio still has holdings.",
};

/**
 * The known backend reason for a `BANK_SOURCE_UNAVAILABLE`, surfaced as
 * `source.reason` on the bank-details response.
 *
 * A bank source's `reason` when `state` is `UNAVAILABLE`.
 *
 * The 1.0.0-a3 code was renamed in 1.1.0-a3c to JOINT_BANK_SOURCE_NOT_SUPPORTED.
 * The old name described it as an unimplemented gap; the corrected contract makes it
 * a stated POLICY — joint accounts are not supported for bank details in this
 * release. The copy still matters enormously: without it a joint account looks like
 * an ordinary account whose Activate button is simply broken.
 *
 * The code is also a BLOCKER now (`JOINT_BANK_SOURCE_NOT_SUPPORTED`), so the label
 * comes from the contract map above; this map covers the source-`reason` spelling.
 */
export const BANK_SOURCE_REASONS: Record<string, string> = {
  JOINT_BANK_SOURCE_NOT_SUPPORTED:
    "Bank details for joint accounts are not supported in this release.",
  OWNER_INVALID: "The account owner is not a valid owner for this account type.",
  KYC_ENCRYPTION_UNAVAILABLE: "The investor's KYC data cannot be decrypted right now.",
  KYC_ENVELOPE_INCOMPLETE: "The investor's KYC bank details are incomplete.",
  KYC_DECRYPT_FAILED: "The investor's KYC bank details could not be decrypted.",
  CORPORATE_ENCRYPTION_UNAVAILABLE: "The corporate application's data cannot be decrypted right now.",
  CORPORATE_DECRYPT_FAILED: "The corporate application's bank details could not be decrypted.",
};

/**
 * The contract's fallback label for a blocker code this build does not know.
 *
 * `x-starfetch-blocker-fallback-label` exists precisely because a newer backend may
 * return a code a deployed frontend predates. The rule is: show the fallback, keep
 * the action BLOCKED, never hide it and never treat an unknown code as available.
 * Substituting a prettified code (the previous behaviour) implied we understood a
 * rule we do not.
 */
export const BLOCKER_FALLBACK_LABEL = "This action is not available right now.";

/** A safe sentence for any blocker code, known or not. */
export function blockerLabel(code: string): string {
  const known = BLOCKER_LABELS[code];
  if (known) return known;
  return BLOCKER_FALLBACK_LABEL;
}

// ---------------------------------------------------------------------------
// Derived account-status vocabulary
// ---------------------------------------------------------------------------

/**
 * The five STORED account statuses plus the two DERIVED ones an investor can have
 * instead, and NOT_ELIGIBLE (new in 1.1.0-a3c).
 *
 *   NO_ACCOUNT     no account of record yet — a normal intermediate state
 *   NOT_ELIGIBLE   no account TYPE, so no account can be created — the investor must
 *                  be classified first
 *   QUARANTINED    ownership is held in quarantine and must be resolved
 *
 * The distinction between the first two is the whole point of the new value, so the
 * label is written out rather than humanised ("Not eligible" alone does not say why).
 */
export const DERIVED_ACCOUNT_STATUS_LABELS: Record<string, string> = {
  NO_ACCOUNT: "No account yet",
  NOT_ELIGIBLE: "Not eligible (no account type)",
  QUARANTINED: "Ownership quarantined",
};

export function accountStatusLabel(status: string): string {
  return DERIVED_ACCOUNT_STATUS_LABELS[status] ?? humanise(status);
}

// ---------------------------------------------------------------------------
// Per-decision verification capability (1.1.0-a3c `verify.allowedDecisions`)
// ---------------------------------------------------------------------------

export type BankDecision = "VERIFIED" | "REJECTED";

export type VerifyCapability = {
  /** Decisions the operator may take RIGHT NOW, in contract order. */
  allowed: BankDecision[];
  /** True when the verify control may be opened at all. */
  openable: boolean;
  /**
   * Why nothing is possible, in operator language, or null when something is.
   * Never null merely because the state looks odd: an unexplained disabled control
   * is a support ticket.
   */
  reason: string | null;
};

/**
 * THE ONE PLACE THAT DECIDES WHAT A VERIFIER MAY DO.
 *
 * `allowedDecisions` is authoritative and is NOT inferred from `state`. The two
 * combinations that matter:
 *
 *   BLOCKED + ["REJECTED"]  → rejection ONLY. The record is unverifiable (usually
 *       BANK_SOURCE_CHANGED) but must still be closable. Offering "Verify" here
 *       would let staff attest to details whose source has moved on.
 *   DENIED / UNAVAILABLE / [] / missing → nothing. The control is rendered disabled
 *       WITH a reason, so a blocked verifier is never left guessing.
 *
 * Everything the UI does with a verification flows through this function, and
 * `submitBankVerification` re-checks it, so a stale open dialog cannot send a
 * decision that became illegal while it was open.
 */
export function verifyCapability(verify: {
  state: string;
  allowedDecisions?: string[] | null;
  blockers?: unknown[] | null;
}): VerifyCapability {
  /*
   * DENIED and UNAVAILABLE are HARD STOPS that override `allowedDecisions`.
   *
   * A payload can legally read `state: DENIED` with a stale or contradictory
   * `allowedDecisions: ["VERIFIED"]` — e.g. a cached record, or a backend that
   * computed the list before re-checking permission. Permission denial and "not
   * awaiting verification" are facts about whether this action exists AT ALL, so
   * they win. Trusting the list here would offer a button that can only 403.
   */
  if (verify.state === "DENIED" || verify.state === "UNAVAILABLE") {
    return {
      allowed: [],
      openable: false,
      reason:
        verify.state === "DENIED"
          ? "You do not hold the bank-details.verify permission, so you cannot verify these details."
          : "These bank details are not awaiting verification.",
    };
  }

  const raw = Array.isArray(verify.allowedDecisions) ? verify.allowedDecisions : [];
  // Keep contract order, drop anything we do not understand.
  const allowed = BANK_VERIFICATION_DECISIONS.filter((d) => raw.includes(d)) as BankDecision[];

  if (allowed.length === 0) {
    /*
     * BLOCKED with nothing allowed, or a state we do not recognise. The backend's own
     * blocker codes are the real explanation and are rendered alongside this; the
     * sentence below is only the fallback so the control is never silent.
     */
    return {
      allowed,
      openable: false,
      reason: "There is no verification decision available for these details right now.",
    };
  }

  return { allowed, openable: true, reason: null };
}

/** A safe sentence for a bank source reason, known or not. */
export function bankSourceReasonLabel(reason: string | null | undefined): string {
  if (!reason) return BLOCKER_LABELS.BANK_SOURCE_UNAVAILABLE;
  return BANK_SOURCE_REASONS[reason] ?? blockerLabel(reason);
}

// ---------------------------------------------------------------------------
// Blocker normalisation
// ---------------------------------------------------------------------------

export type NormalizedBlocker = {
  /** The contract code, verbatim, so a screenshot shows David the real value. */
  code: string;
  /** The sentence to render. */
  label: string;
  /** True when this build has a hand-written label for the code. */
  known: boolean;
};

/**
 * Normalises one entry of a `blockers` array. Returns `null` for anything that
 * cannot carry a code, so a malformed entry is dropped instead of rendered.
 */
export function normalizeBlocker(value: unknown): NormalizedBlocker | null {
  // THE REAL SHAPE: a plain string code.
  if (typeof value === "string") {
    const code = value.trim();
    if (!code || code.length > 80) return null;
    return { code, label: blockerLabel(code), known: Object.prototype.hasOwnProperty.call(BLOCKER_LABELS, code) };
  }
  // THE DOCUMENTED-PROVISIONAL SHAPE: `{ code, message }`. Accepted so the UI
  // survives David's corrected contract; the `code` is authoritative and the
  // backend's `message` is NOT shown (our copy is written for operators).
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const code = (value as { code?: unknown }).code;
    if (typeof code !== "string") return null;
    const trimmed = code.trim();
    if (!trimmed || trimmed.length > 80) return null;
    return { code: trimmed, label: blockerLabel(trimmed), known: Object.prototype.hasOwnProperty.call(BLOCKER_LABELS, trimmed) };
  }
  return null;
}

/** Normalises a whole `blockers` array, tolerating absence and non-arrays. */
export function normalizeBlockers(value: unknown): NormalizedBlocker[] {
  if (!Array.isArray(value)) return [];
  const out: NormalizedBlocker[] = [];
  const seen = new Set<string>();
  for (const entry of value.slice(0, 24)) {
    const normalised = normalizeBlocker(entry);
    // De-duplicated: the backend can legitimately repeat a blocker across two
    // actions, and showing the same sentence twice reads as a rendering bug.
    if (normalised && !seen.has(normalised.code)) {
      seen.add(normalised.code);
      out.push(normalised);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Available-action states
// ---------------------------------------------------------------------------

export const ACTION_STATES: readonly ActionState[] = ["AVAILABLE", "DENIED", "BLOCKED", "PENDING_APPROVAL", "UNAVAILABLE"];

export function isActionState(value: unknown): value is ActionState {
  return typeof value === "string" && (ACTION_STATES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Labels for the UI
// ---------------------------------------------------------------------------

/** `PENDING_ACTIVATION` → `Pending activation`. Always title-case, never SCREAMING. */
export function humanise(value: string | null | undefined): string {
  if (!value) return "Not available";
  const words = value.replace(/_/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Account status → the sentence under the pill, where the status alone is ambiguous. */
export const ACCOUNT_STATUS_NOTES: Record<string, string> = {
  PENDING_ACTIVATION: "Created but not activatable until KYC and verified bank details are in place.",
  ACTIVE: "Recorded as active. Transaction execution eligibility is not implied by A3.",
  RESTRICTED: "A reserved compliance state. No A3 action sets or clears it.",
  SUSPENDED: "Suspended. It may request activation again when eligible.",
  CLOSED: "Closed. Closure is final; there is no reopen action in A3.",
};

export const RELATIONSHIP_LABELS: Record<string, string> = {
  OWNER: "Owner",
  JOINT_MEMBER: "Joint member",
  CORPORATE_INITIATOR: "Corporate initiator",
};

/**
 * The three values a MAKER may REQUEST. These belong in the request form only.
 */
export const QUARANTINE_RESOLUTION_LABELS: Record<string, string> = {
  LINK_EXISTING_ACCOUNT: "Link an existing account",
  CREATE_ACCOUNT: "Create a new account",
  NO_ACCOUNT: "Record that no account is needed",
};

/**
 * What the backend RECORDED on a resolved finding.
 *
 * A SEPARATE VOCABULARY from the request values above, and it must stay separate.
 * `resolveQuarantine()` maps LINK_EXISTING_ACCOUNT → LINKED_EXISTING,
 * CREATE_ACCOUNT → CREATED_ACCOUNT, NO_ACCOUNT → NO_ACCOUNT. The outcome is written
 * past tense because it states what HAPPENED: a "link an existing account" request
 * can legitimately record CREATED_ACCOUNT if the account had to be made first.
 *
 * Rendering a request value in the outcome row would report an intention as a fact —
 * a reviewer reading "Link an existing account" under "Resolution" could not tell
 * whether an account was linked or created.
 */
export const QUARANTINE_OUTCOME_LABELS: Record<string, string> = {
  LINKED_EXISTING: "Linked to an existing account",
  CREATED_ACCOUNT: "A new account was created",
  NO_ACCOUNT: "No account was required",
};

/** Look up an outcome, falling back to the request vocabulary for older payloads. */
export function quarantineOutcomeLabel(value: string): string {
  return QUARANTINE_OUTCOME_LABELS[value] ?? QUARANTINE_RESOLUTION_LABELS[value] ?? humanise(value);
}

export const BANK_METHOD_LABELS: Record<string, string> = {
  MANUAL_BANK_STATEMENT: "Bank statement",
  MANUAL_BANK_LETTER: "Bank letter",
  MANUAL_CANCELLED_CHEQUE: "Cancelled cheque",
  MANUAL_OTHER_DOCUMENT: "Other document",
};

/**
 * The valuation status A3 can return, and its ONLY correct rendering.
 *
 * `BOOK_VALUE_AS_RECORDED` must never be shown as a market value. There is no
 * valuation service in A3 (decision A3-D7), and `contracts.ts` forbids
 * synthesizing metrics; the phrase "Book value (as recorded)" is the contract's own
 * wording for this value.
 */
export const VALUATION_STATUS_LABELS: Record<string, string> = {
  BOOK_VALUE_AS_RECORDED: "Book value (as recorded)",
};

// ---------------------------------------------------------------------------
// §3 APPROVAL CENTER — the seven A3 actions as they appear in the shared queue
// ---------------------------------------------------------------------------
//
// A3 requests are ordinary rows in `GET /approvals`: same envelope, same five
// statuses, same maker/checker envelope, same `viewer` capabilities. What differs is
// the ACTION vocabulary — A2's twelve plus A3's seven — and the TARGET types, which
// for A3 are `investor_user`, `investment_account` and `account_quarantine`.
//
// THE FILTER DEFECT THIS FIXES
// ----------------------------
// The Approval Center's action filter was built from `APPROVAL_ACTIONS`, A2's twelve.
// An A3 request therefore appeared in the queue but could not be filtered for, and
// worse, the action rendered as a raw SCREAMING_SNAKE string because the label map
// only knew A2's names. Both are fixed by the union below and by `approvalActionLabel`.

/**
 * The seven A3 actions as approval requests.
 *
 * NOTE the deliberate absence of `BANK_DETAILS_VERIFY`. Independent bank
 * verification is a DIRECT action (`accounts.bank-details.verify`, 200, executes) and
 * NOT a maker request, so it is not in this list and must never be rendered as an
 * approval. Its absence here is asserted by the gate.
 */
export const A3_APPROVAL_ACTION_LABELS: Readonly<Record<string, string>> = {
  INVESTOR_DEACTIVATE: "Deactivate investor",
  ACCOUNT_ACTIVATE: "Activate investment account",
  ACCOUNT_AMEND: "Amend investment account",
  ACCOUNT_SUSPEND: "Suspend investment account",
  ACCOUNT_CLOSE: "Close investment account",
  BANK_DETAILS_CHANGE: "Change bank details",
  ACCOUNT_QUARANTINE_RESOLVE: "Resolve account quarantine",
};

/** A2's twelve, for the union that drives the filter. */
export const A2_APPROVAL_ACTION_LABELS: Readonly<Record<string, string>> = {
  STAFF_INVITE: "Invite staff member",
  STAFF_INVITATION_REISSUE: "Reissue staff invitation",
  STAFF_INVITATION_REVOKE: "Revoke staff invitation",
  STAFF_SUSPEND: "Suspend staff member",
  STAFF_REINSTATE: "Reinstate staff member",
  STAFF_OFFBOARD: "Offboard staff member",
  STAFF_SESSIONS_REVOKE: "Revoke staff sessions",
  STAFF_MFA_RESET: "Reset staff MFA",
  STAFF_RECOVERY_COMPLETE: "Complete staff recovery",
  STAFF_ROLE_GRANT: "Grant staff role",
  STAFF_ROLE_REVOKE: "Revoke staff role",
  ROLE_DEFINITION_CHANGE: "Change role definition",
};

/**
 * Every action a row in the shared queue may carry — A2's twelve then A3's seven.
 *
 * Ordering is A2 first because those are the established sections; a reviewer
 * scanning the dropdown should not have to learn a new order to find the old entries.
 */
export const ALL_APPROVAL_ACTIONS: readonly string[] = [
  ...Object.keys(A2_APPROVAL_ACTION_LABELS),
  ...Object.keys(A3_APPROVAL_ACTION_LABELS),
];

/** Whether an action name belongs to A3 (and therefore names an investor/account). */
export function isA3ApprovalActionName(value: string): boolean {
  return Object.prototype.hasOwnProperty.call(A3_APPROVAL_ACTION_LABELS, value);
}

/**
 * The operator-facing label for an approval action, A2 or A3.
 *
 * An unknown action is NOT guessed at and NOT rendered as raw SCREAMING_SNAKE in a
 * sentence: the code is shown verbatim in the label so an operator can quote it to
 * support, and `humanise` keeps it readable. Dropping it or rounding it to a known
 * action would misrepresent what is about to be approved.
 */
export function approvalActionLabel(action: string): string {
  return A2_APPROVAL_ACTION_LABELS[action] ?? A3_APPROVAL_ACTION_LABELS[action] ?? humanise(action);
}

// ---------------------------------------------------------------------------
// Target types as presented in the queue
// ---------------------------------------------------------------------------

/**
 * The human label for an approval target type.
 *
 * The registry's eight target types are the closed vocabulary; this maps them to
 * something an operator can read. An unknown type falls back to `humanise`, never to
 * a guess at which kind of object it is.
 */
export const TARGET_TYPE_LABELS: Readonly<Record<string, string>> = {
  staff_account: "Staff account",
  staff_role: "Staff role",
  staff_directory: "Staff directory",
  admin_approval_request: "Approval request",
  investor_user: "Investor",
  investment_account: "Investment account",
  account_quarantine: "Account quarantine",
  bank_account_record: "Bank account record",
};

export function targetTypeLabel(targetType: string): string {
  return TARGET_TYPE_LABELS[targetType] ?? humanise(targetType);
}

/**
 * The five approval statuses, and what each one means for the operator.
 *
 * The brief requires all five to be presented, with the distinction that matters:
 * a decided request is DONE, a stale one needs the operator to look again, and an
 * expired one cannot be acted on at all.
 */
export const APPROVAL_STATUS_COPY: Readonly<Record<string, string>> = {
  PENDING: "Awaiting a decision by an eligible checker.",
  APPROVED: "Approved. The effect has been applied.",
  REJECTED: "Rejected. Nothing was changed.",
  CANCELLED: "Withdrawn by the maker. Nothing was changed.",
  EXPIRED: "Expired before a decision. It cannot be approved; it must be requested again.",
  STALE: "The target changed since this request was made. It must be re-examined before a decision.",
};

export function approvalStatusCopy(status: string): string {
  return APPROVAL_STATUS_COPY[status] ?? humanise(status);
}
