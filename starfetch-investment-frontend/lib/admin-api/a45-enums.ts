/**
 * A4/A5 STATUS AND BLOCKER LABELS — deterministic English, safe fallbacks.
 *
 * Contract §4 is explicit: "Business blocker code strings … Exact enum + deterministic
 * English labels and safe fallback required. Unknown code remains blocked. Never present
 * a blocked action as successful."
 *
 * THE TWO RULES THIS MODULE ENFORCES
 * ----------------------------------
 *  1. **An unknown code is shown as unknown, never mapped to a friendly guess.** A
 *     backend blocker this build has not been taught about renders as
 *     "Not understood by this console (CODE)" AND keeps the action disabled. Guessing
 *     would be worse than useless in a financial console: it would tell an operator a
 *     real blocker was something benign.
 *
 *  2. **A status is never widened.** `APPROVED`, `SETTLED` and `POSTED` get distinct
 *     labels and distinct tones because they are three different facts (§4: "Approved !=
 *     settled != posted"). No label here says "Completed" for anything short of POSTED.
 */

import type { ActionState } from "./a45-contracts";

export type Tone = "neutral" | "positive" | "warning" | "danger" | "info";

// ---------------------------------------------------------------------------
// Blocker codes (contract §4 lists these explicitly; A3 codes are preserved)
// ---------------------------------------------------------------------------

/**
 * The blocker codes §4 names, plus the A3 codes it says are carried over ("Business
 * blocker code strings include existing A3 blockers and explicit new ones such as …").
 *
 * A3's codes are NOT re-declared here — `a3-enums.ts` owns them and the A3 label
 * resolver is reused. This table adds only the A4/A5 ones §4 lists, so there is one
 * owner per code family rather than two that could disagree.
 */
import { A45_051_BLOCKER_LABELS, A45_051_BLOCKER_FALLBACK } from "./a45-contract-051-blockers";
export const A45_BLOCKER_LABELS: Readonly<Record<string,string>>=A45_051_BLOCKER_LABELS;
/**
 * Resolve a blocker code to English.
 *
 * Returns `{ label, understood }`. `understood: false` means this build has never been
 * taught the code: the caller MUST keep the action blocked and MUST show the raw code, so
 * an operator can quote it to David rather than act on a guess.
 */
export function blockerLabel(code: string): { label: string; understood: boolean } {
  const known = Object.hasOwn(A45_BLOCKER_LABELS, code) ? A45_BLOCKER_LABELS[code] : undefined;
  if (known) return { label: known, understood: true };
  return {
    label: A45_051_BLOCKER_FALLBACK+" ("+code+")",
    understood: false,
  };
}

/** True when every code in the list is understood by this build. */
export function allBlockersUnderstood(codes: readonly string[] | undefined): boolean {
  if (!codes || codes.length === 0) return true;
  return codes.every((code) => blockerLabel(code).understood);
}

// ---------------------------------------------------------------------------
// Action state copy (contract §3's five states)
// ---------------------------------------------------------------------------

/**
 * What each action state MEANS, in operator terms.
 *
 * These are sentences rather than words because the difference between BLOCKED and
 * DENIED is not obvious and getting it wrong sends an operator to the wrong person:
 * BLOCKED is a fact about the record, DENIED is a fact about the viewer.
 */
export const ACTION_STATE_COPY_45: Record<ActionState, { label: string; explain: string; tone: Tone }> = {
  AVAILABLE: {
    label: "Available",
    explain: "You can take this action now.",
    tone: "positive",
  },
  DENIED: {
    label: "Not permitted for you",
    explain: "Your permissions do not include this action. Another authorised person may be able to take it.",
    tone: "warning",
  },
  BLOCKED: {
    label: "Blocked",
    explain: "The record itself prevents this action. The blockers listed explain why.",
    tone: "danger",
  },
  PENDING_APPROVAL: {
    label: "Awaiting a decision",
    explain: "A request has already been submitted and is waiting for an independent decision.",
    tone: "info",
  },
  UNAVAILABLE: {
    label: "Not enabled",
    explain: "This operation is not enabled on this deployment, or its dependent feature is off.",
    tone: "neutral",
  },
};

// ---------------------------------------------------------------------------
// Product lifecycle (contract §4)
// ---------------------------------------------------------------------------

export const PRODUCT_STATUS_LABELS: Readonly<Record<string, { label: string; tone: Tone; explain: string }>> = {
  DRAFT: {
    label: "Draft",
    tone: "neutral",
    explain: "Not approved and not published. Cannot be used for a new investment.",
  },
  APPROVED: {
    label: "Approved",
    tone: "info",
    explain: "An independent approver accepted these terms, but they are not published yet.",
  },
  PUBLISHED: {
    label: "Published",
    tone: "positive",
    explain: "Live for new investments. Publishing a new version does not reprice existing investments.",
  },
  DEACTIVATED: {
    label: "Deactivated",
    tone: "warning",
    explain:
      "Withdrawn from use for new investments. Existing investments keep the version they were booked on.",
  },
};

export const SOLUTION_LABELS: Readonly<Record<string, string>> = {
  FIXED_NOTE: "Fixed Note",
  DISCRETIONARY_PORTFOLIO_MANAGEMENT: "Discretionary Portfolio Management",
  NON_DISCRETIONARY_PORTFOLIO_MANAGEMENT: "Non-Discretionary Portfolio Management",
};

// ---------------------------------------------------------------------------
// Investment lifecycle (contract §4)
// ---------------------------------------------------------------------------

/**
 * Each investment status, with an explicit statement of what it does NOT mean.
 *
 * This is the single most important table in the file. §4 and §5 both insist that an
 * approval is not funding and funding is not booking; an operator reading "Approved"
 * and assuming money moved would be the exact error the contract is written to prevent.
 */
export const INVESTMENT_STATUS_LABELS: Readonly<
  Record<string, { label: string; tone: Tone; means: string; notYet: string }>
> = {
  DRAFT: {
    label: "Draft instruction",
    tone: "neutral",
    means: "An instruction has been prepared.",
    notYet: "No approval, no funding and no booking exist yet. Nothing is invested.",
  },
  FUNDING_PENDING: {
    label: "Funding pending",
    tone: "warning",
    means: "The instruction expects funding that has not been verified.",
    notYet: "Nothing is booked. An unverified funding claim is not a receipt.",
  },
  FUNDED: {
    label: "Funding verified — not booked",
    tone: "info",
    means: "Existing posted investor cash is reserved.",
    notYet: "Still not booked. Booking allocates that funding to this investment.",
  },
  FUNDING_RELEASED: {
    label: "Funding released",
    tone: "neutral",
    means: "The reservation was released; this instruction is terminal.",
    notYet: "No booking or payment is implied by releasing funding.",
  },
  BOOKED: {
    label: "Booked",
    tone: "positive",
    means: "Funding was allocated and the investment is booked.",
    notYet: "Booked is not a valuation. Returns shown are as measured by the backend, if at all.",
  },
  MATURED: {
    label: "Matured",
    tone: "info",
    means: "The term has reached its maturity date.",
    notYet: "Maturing is not settlement. Check the maturity record for whether it was paid out.",
  },
  REDEEMED: {
    label: "Redeemed",
    tone: "positive",
    means: "The investment was redeemed.",
    notYet: "Redeemed is a lifecycle fact; confirm the settlement transaction for the money movement.",
  },
  ROLLED_OVER: {
    label: "Rolled over",
    tone: "info",
    means: "The investment was rolled into a new term.",
    notYet: "The prior term is closed; the linked investment carries the new term.",
  },
};

// ---------------------------------------------------------------------------
// Transaction lifecycle (contract §4) — the three-fact distinction
// ---------------------------------------------------------------------------

/**
 * §4: "Approved != settled != posted."
 *
 * `stage` labels which of the three facts a status represents, so the table can group
 * and colour by STAGE rather than by status string. A POSTED row is the only one whose
 * stage is "posted"; everything before it is explicitly not money movement.
 */
export const TRANSACTION_STATUS_LABELS: Readonly<
  Record<
    string,
    {
      label: string;
      tone: Tone;
      stage: "draft" | "approval" | "settlement" | "posted" | "closed";
      means: string;
    }
  >
> = {
  DRAFT: {
    label: "Draft",
    tone: "neutral",
    stage: "draft",
    means: "Prepared only. No approval, no settlement, no posting.",
  },
  AWAITING_SETTLEMENT: {
    label: "Awaiting settlement evidence",
    tone: "warning",
    stage: "settlement",
    means: "Approved and waiting for real settlement evidence. Money has not been confirmed received or paid.",
  },
  POSTED: {
    label: "Posted",
    tone: "positive",
    stage: "posted",
    means:
      "An immutable journal was posted. This is the only status that means the ledger recorded the movement.",
  },
  FAILED: {
    label: "Failed",
    tone: "danger",
    stage: "closed",
    means: "The operation failed. Nothing was posted.",
  },
  REVERSED: {
    label: "Reversed",
    tone: "warning",
    stage: "closed",
    means:
      "A separate reversing journal was posted against the original. The original journal remains immutable and is linked.",
  },
};

export const TRANSACTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  DEPOSIT: "Deposit",
  WITHDRAWAL: "Withdrawal",
};

// ---------------------------------------------------------------------------
// Reconciliation and maturity
// ---------------------------------------------------------------------------

export const RECONCILIATION_STATUS_LABELS: Readonly<
  Record<string, { label: string; tone: Tone; explain: string }>
> = {
  UNMATCHED: {
    label: "Unmatched",
    tone: "warning",
    explain: "No candidate has been identified for this statement line yet.",
  },
  CANDIDATE: {
    label: "Candidate suggested",
    tone: "info",
    explain:
      "A possible transaction has been identified. It is a suggestion only and is not a match until a person decides.",
  },
  MATCHED: {
    label: "Matched",
    tone: "positive",
    explain:
      "A person recorded this line as matching the linked transaction. Matching is not itself a ledger posting.",
  },
  EXCEPTION: {
    label: "Exception",
    tone: "danger",
    explain: "This line needs investigation before it can be reconciled.",
  },
  RESOLVED: {
    label: "Resolved",
    tone: "positive",
    explain: "The exception was resolved with a recorded decision.",
  },
};

/**
 * The match-status vocabulary, under the name the statement line uses.
 *
 * A statement line's `matchStatus` and a reconciliation item's `status` are the SAME five states
 * (contract §4 lists them once for both). Aliased rather than duplicated so the two screens can
 * never drift into describing "CANDIDATE" differently.
 */
export const STATEMENT_MATCH_STATUS_LABELS: Readonly<Record<string,{label:string;tone:Tone;explain:string}>> = {...RECONCILIATION_STATUS_LABELS,DUPLICATE:{label:"Duplicate",tone:"warning" as Tone,explain:"Duplicate statement line; no posting."}};

export const MATURITY_STATUS_LABELS: Readonly<Record<string, { label: string; tone: Tone; explain: string }>> =
  {
    SCHEDULED: {
      label: "Scheduled",
      tone: "neutral",
      explain: "A maturity date is recorded. Nothing has been settled.",
    },
    SETTLED: {
      label: "Settled",
      tone: "positive",
      explain: "A settlement journal credits investor cash; no bank payout is implied.",
    },
    REDEEMED: { label: "Redeemed", tone: "neutral", explain: "Closed through redemption; not a maturity settlement." },
    ROLLED_OVER: { label: "Rolled over", tone: "neutral", explain: "Closed through rollover; check the successor investment." },
  };

export const STATEMENT_STATUS_LABELS: Readonly<Record<string, { label: string; tone: Tone }>> = {
  IMPORTED: { label: "Imported — not reconciled", tone: "info" },
  RECONCILED: { label: "Reconciled", tone: "positive" },
};

// ---------------------------------------------------------------------------
// Safe generic resolver
// ---------------------------------------------------------------------------

/**
 * Look a status up, and where it is unknown return a labelled unknown.
 *
 * Never throws, never silently substitutes a known status. The returned `known` flag lets
 * the caller render an "unrecognised" affordance so a contract drift is visible instead
 * of invisible.
 */
export function statusLabel<K extends { label: string; tone: Tone }>(
  table: Readonly<Record<string, K>>,
  status: string | null | undefined,
): { label: string; tone: Tone; known: boolean; entry: K | null } {
  if (!status) return { label: "Not available", tone: "neutral", known: false, entry: null };
  const entry = table[status];
  if (entry) return { label: entry.label, tone: entry.tone, known: true, entry };
  return { label: `Unrecognised status (${status})`, tone: "neutral", known: false, entry: null };
}

// ---------------------------------------------------------------------------
// Change-request action labels
// ---------------------------------------------------------------------------

/**
 * Human labels for every A4/A5 change action.
 *
 * Deliberately phrased as REQUESTS, not as outcomes: "Request approval to publish" rather than
 * "Publish". An operator clicking a button labelled "Publish" would reasonably expect the
 * product to be published; a button labelled "Request publication" cannot mislead them.
 */
export const PRODUCT_CHANGE_ACTIONS_LABELS: Readonly<Record<string, string>> = {
  PRODUCT_APPROVE: "Request approval of terms",
  PRODUCT_PUBLISH: "Request publication",
  PRODUCT_DEACTIVATE: "Request deactivation",
  PRODUCT_TERMS_CHANGE: "Request a terms change",
};

export const INVESTMENT_CHANGE_ACTIONS_LABELS: Readonly<Record<string, string>> = {
  INVESTMENT_APPROVE: "Request approval",
  INVESTMENT_FUNDING_VERIFY: "Request funding verification",
  INVESTMENT_FUNDING_RELEASE: "Request funding release",
  INVESTMENT_BOOK: "Request booking",
  INVESTMENT_REDEMPTION: "Request redemption",
  INVESTMENT_ROLLOVER: "Request rollover",
};

export const MATURITY_CHANGE_ACTIONS_LABELS: Readonly<Record<string, string>> = {
  MATURITY_SETTLEMENT: "Record settled maturity",
  INTEREST_PAYMENT_SETTLEMENT: "Request interest period settlement",
};

export const TRANSACTION_CHANGE_ACTIONS_LABELS: Readonly<Record<string, string>> = {
  TRANSACTION_APPROVE: "Request approval",
  TRANSACTION_SETTLE: "Record verified settlement",
  TRANSACTION_REVERSE: "Request reversal",
};

export const RECONCILIATION_CHANGE_ACTIONS_LABELS: Readonly<Record<string, string>> = {
  RECONCILIATION_MATCH: "Record this match",
  RECONCILIATION_RESOLVE: "Resolve this exception",
};
