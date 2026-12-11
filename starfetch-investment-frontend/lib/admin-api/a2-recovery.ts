/**
 * THE STAFF CREDENTIAL LIFECYCLE — one derivation, seven states, no invention.
 *
 * WHY THIS FILE EXISTS (A2 production defect 7)
 * ---------------------------------------------
 * A staff member recovered through the independent-authorization route followed by
 * the operator CLI was shown the wrong state afterwards. The panel had exactly two
 * branches — "recovery review required" and "recovery authorized, waiting for new
 * password" — so the states around them were collapsed:
 *
 *   - an INVITED staff member (never signed in, invitation open) and an OFFBOARDED
 *     one were both rendered as a generic ACTIVE-style record;
 *   - an account whose recovery had been authorized but whose operator-issued
 *     credentials had not yet been used still read "waiting for new password", even
 *     after the operator had issued the ticket and the person had enrolled;
 *   - the authorization success message could be re-announced on every refresh,
 *     because nothing recorded that it had already been shown once.
 *
 * WHAT THIS FILE DOES NOT DO
 * --------------------------
 * **It never issues, displays or constructs a credential.** There is no password,
 * no one-time link, no PIN, no provisioning URI and no TOTP value anywhere in this
 * module or its output. The brief is explicit that credential issuance stays out of
 * the browser: the operator CLI (`staff-credentials-issue`) issues, and the browser's
 * only role is to state which stage the account has reached and who acts next. A
 * `credentialTicket` is reported as an EXISTING ticket's status and expiry — never as
 * a usable secret, and its `id` is not rendered as something to hand over.
 *
 * HOW THE STATE IS DERIVED
 * ------------------------
 * Every stage is computed from authoritative backend fields on the staff record, in
 * a fixed precedence order. Nothing is inferred from the caller's role, from how the
 * page was reached, or from what a previous response said. When the fields needed for
 * a stage are absent, the derivation returns `UNKNOWN_CONTRACT_SHAPE` rather than
 * guessing — the same rule A2 applies elsewhere.
 *
 *   REVIEW_REQUIRED      recovery.restricted && recovery.status !== APPROVED
 *   RECOVERY_AUTHORIZED  recovery.restricted && recovery.status === APPROVED
 *                        → still restricted: credentials are the operator's job
 *   ENROLMENT            status === PENDING_MFA, or ACTIVE without MFA enrolled
 *   ACTIVE               status === ACTIVE && mfa.enrolled
 *   INVITED              status === INVITED  (invitation open or expired — see below)
 *   SUSPENDED            status === SUSPENDED
 *   OFFBOARDED           status === OFFBOARDED
 *
 * `PENDING_MFA` and "ACTIVE but not enrolled" are the same operator-facing stage and
 * the same next step (complete enrolment), which is why they share ENROLMENT while
 * still reporting the raw status underneath. They are NOT merged into the record's
 * status, and no stage ever rewrites the backend's value.
 */

import type { StaffRecord } from "./a2-contracts";
import type { StaffStatus } from "./a2-enums";

/** The operator-facing stage. Ordered as the lifecycle proceeds, except the exits. */
export type StaffLifecycleStage =
  | "INVITED"
  | "ENROLMENT"
  | "ACTIVE"
  | "REVIEW_REQUIRED"
  | "RECOVERY_AUTHORIZED"
  | "SUSPENDED"
  | "OFFBOARDED"
  | "UNKNOWN_CONTRACT_SHAPE";

export type LifecycleStep = {
  key: "INVITED" | "ENROLMENT" | "ACTIVE";
  label: string;
  /** done | current | blocked | pending — `blocked` is a real state, not a failure. */
  state: "done" | "current" | "pending" | "blocked";
};

export type StaffLifecycle = {
  stage: StaffLifecycleStage;
  label: string;
  /** One sentence an operator can act on. */
  headline: string;
  detail: string;
  /** Who performs the NEXT action, and what it is. Never the browser. */
  nextStep: string;
  tone: "neutral" | "info" | "caution" | "positive" | "danger";
  /** True when the account can currently sign in. Derived, never asserted by hand. */
  canSignIn: boolean;
  /** The chain with each step's state — the "+ enrollment → ACTIVE" the brief asks for. */
  steps: LifecycleStep[];
  /** Whether a recovery authorization has been announced and must not repeat. */
  announceAuthorization: boolean;
};

const STEPS_BASE: Array<{ key: LifecycleStep["key"]; label: string }> = [
  { key: "INVITED", label: "Invited" },
  { key: "ENROLMENT", label: "Enrolment" },
  { key: "ACTIVE", label: "Active" },
];

/**
 * Derive the lifecycle from one staff record.
 *
 * `acknowledgedAuthorizationId` is the authorization id this browser has ALREADY
 * announced. When it matches the record's current `recoveryAuthorizationId`,
 * `announceAuthorization` is false — the banner is not repeated. That is the "show
 * the authorization once only" requirement, kept out of component state so a refetch
 * of the record cannot resurrect it.
 */
export function deriveStaffLifecycle(
  record: StaffRecord,
  acknowledgedAuthorizationId?: string | null,
): StaffLifecycle {
  const status: StaffStatus = record.status;
  const enrolled = record.mfa?.enrolled === true;
  const recovery = record.recovery;
  const restricted = recovery?.restricted === true;
  const recoveryApproved = restricted && recovery.status === "APPROVED";

  /** The chain, with each step placed by the derived stage. */
  const chain = (stage: StaffLifecycleStage, enrolledNow: boolean): LifecycleStep[] =>
    STEPS_BASE.map((step) => {
      if (stage === "INVITED") return { ...step, state: step.key === "INVITED" ? "current" : "pending" };
      if (stage === "OFFBOARDED" || stage === "SUSPENDED")
        return { ...step, state: step.key === "INVITED" ? "done" : "blocked" };
      if (stage === "REVIEW_REQUIRED" || stage === "RECOVERY_AUTHORIZED")
        return { ...step, state: step.key === "ACTIVE" ? "blocked" : "done" };
      if (stage === "ENROLMENT")
        return { ...step, state: step.key === "INVITED" ? "done" : step.key === "ENROLMENT" ? "current" : "pending" };
      if (stage === "ACTIVE")
        return { ...step, state: enrolledNow ? "done" : step.key === "ENROLMENT" ? "current" : "pending" };
      return { ...step, state: "pending" };
    });

  const announceAuthorization =
    recoveryApproved &&
    typeof recovery.recoveryAuthorizationId === "string" &&
    recovery.recoveryAuthorizationId.length > 0 &&
    recovery.recoveryAuthorizationId !== acknowledgedAuthorizationId;

  // ── Precedence: the restrictions that block sign-in come first, because those are
  //    the states an operator is looking at this record to understand. ──────────
  if (restricted && !recoveryApproved) {
    return {
      stage: "REVIEW_REQUIRED",
      label: "Recovery open — review required",
      headline: "This account is under recovery review and cannot sign in.",
      detail:
        "Every existing session has been revoked. The restriction is lifted only by a completed recovery: either one eligible Super Admin authorizes it independently, or another staff member approves a two-person recovery request.",
      nextStep:
        "An eligible checker authorizes the recovery. Credentials are then issued by the operator, never in this browser.",
      tone: "danger",
      canSignIn: false,
      steps: chain("REVIEW_REQUIRED", enrolled),
      announceAuthorization: false,
    };
  }

  if (recoveryApproved) {
    return {
      stage: "RECOVERY_AUTHORIZED",
      label: "Recovery authorized — awaiting operator-issued credentials",
      headline: "The recovery is authorized. The account still cannot sign in until new credentials exist.",
      detail:
        "Authorization does not restore access by itself. The operator issues a one-time credential ticket through the staff-credentials-issue CLI; the account signs in only after the new password is set and a new authenticator is enrolled.",
      nextStep:
        "The operator issues the credential ticket, the person sets a new password and enrols an authenticator, and the account returns to ACTIVE.",
      tone: "caution",
      canSignIn: false,
      steps: chain("RECOVERY_AUTHORIZED", enrolled),
      announceAuthorization,
    };
  }

  if (status === "OFFBOARDED") {
    return {
      stage: "OFFBOARDED",
      label: "Offboarded",
      headline: "This account has been offboarded and can never sign in again.",
      detail: "Offboarding is terminal. A returning person is invited as a new staff record.",
      nextStep: "No action is available on this record.",
      tone: "neutral",
      canSignIn: false,
      steps: chain("OFFBOARDED", enrolled),
      announceAuthorization: false,
    };
  }

  if (status === "SUSPENDED") {
    return {
      stage: "SUSPENDED",
      label: "Suspended",
      headline: "This account is suspended; its sessions were ended.",
      detail: "A suspended account cannot sign in. Reactivation restores the record without issuing credentials.",
      nextStep: "An authorized staff member reactivates the account.",
      tone: "caution",
      canSignIn: false,
      steps: chain("SUSPENDED", enrolled),
      announceAuthorization: false,
    };
  }

  if (status === "INVITED") {
    const invitation = record.invitation;
    const expired = invitation?.state === "EXPIRED";
    const revoked = invitation?.state === "REVOKED";
    const accepted = invitation?.state === "ACCEPTED_PENDING_MFA";
    return {
      stage: "INVITED",
      label: expired ? "Invitation expired" : revoked ? "Invitation revoked" : "Invited — not yet enrolled",
      headline: accepted
        ? "The invitation was accepted; the account is waiting for an authenticator."
        : "This person has been invited but has not completed enrolment, so the account cannot sign in.",
      detail: expired
        ? "The invitation lapsed before it was accepted. A new invitation must be issued."
        : revoked
          ? "The invitation was revoked. A new invitation must be issued."
          : "An invitation link was issued by the operator. The account becomes usable only after the person accepts it and enrols a second factor.",
      nextStep: expired || revoked ? "An authorized staff member re-issues the invitation." : "The person accepts the invitation and enrols an authenticator.",
      tone: "info",
      canSignIn: false,
      steps: chain(expired || revoked ? "OFFBOARDED" : "INVITED", enrolled),
      announceAuthorization: false,
    };
  }

  // PENDING_MFA is the enrolment step with a status of its own.
  if (status === "PENDING_MFA" || (status === "ACTIVE" && !enrolled)) {
    return {
      stage: "ENROLMENT",
      label: "Enrolment incomplete",
      headline: "A password exists but no second factor is enrolled, so sign-in is refused.",
      detail:
        "MFA is mandatory. Until an authenticator is enrolled and confirmed, the backend refuses every session for this account — there is no bypass and no weaker fallback.",
      nextStep: "The person completes authenticator enrolment and confirms a code.",
      tone: "info",
      canSignIn: false,
      steps: chain("ENROLMENT", enrolled),
      announceAuthorization: false,
    };
  }

  if (status === "ACTIVE") {
    return {
      stage: "ACTIVE",
      label: "Active",
      headline: "The account is active and MFA is enrolled.",
      detail: "The person can sign in with a password and their authenticator. Sessions and factors are listed below.",
      nextStep: "No action is required.",
      tone: "positive",
      canSignIn: true,
      steps: chain("ACTIVE", enrolled),
      announceAuthorization: false,
    };
  }

  /*
   * Anything else is a shape this frontend does not model. It is reported as such —
   * with a distinct stage — rather than being rounded to ACTIVE, which would quietly
   * tell an operator that an account they cannot classify can sign in.
   */
  return {
    stage: "UNKNOWN_CONTRACT_SHAPE",
    label: "Unrecognised state",
    headline: `The backend reported a status this panel does not model (${String(status)}).`,
    detail: "No state is assumed. The record is shown raw so it can be reported rather than acted on.",
    nextStep: "Report the status value to the backend team; do not act on this record.",
    tone: "neutral",
    canSignIn: false,
    steps: chain("UNKNOWN_CONTRACT_SHAPE", enrolled),
    announceAuthorization: false,
  };
}

/**
 * "SHOW THE AUTHORIZATION ONCE" — remembered for the life of this page session.
 *
 * A module-level set, deliberately NOT sessionStorage or localStorage: the record of
 * "already announced" should die with the tab, so a staff member who opens the record
 * in a new tab later still sees the authorization once in that tab. Persisting it
 * would mean an operator returning a week later cannot tell whether the recovery was
 * authorized — which is worse than repeating a message.
 *
 * The key is the authorization ID itself, so authorizing a DIFFERENT recovery on the
 * same record announces again. That is correct: it is a new decision.
 */
const acknowledged = new Set<string>();

export function alreadyAnnounced(authorizationId: string): boolean {
  return acknowledged.has(authorizationId);
}

export function markAnnounced(authorizationId: string): void {
  acknowledged.add(authorizationId);
}

/** Test seam — clears the in-memory announcements. */
export function __resetAnnouncements(): void {
  acknowledged.clear();
}
