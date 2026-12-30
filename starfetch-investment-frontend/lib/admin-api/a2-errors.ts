/**
 * A2 ERROR CLASSIFICATION — backend codes to operator-facing copy.
 *
 * The contract's CODES are the interface; the backend's messages are written for
 * API consumers and are not relayed. This module is the single place where a code
 * becomes a sentence a staff member can act on, and it deliberately does four
 * things:
 *
 *  1. **Keeps the code.** The view always carries the raw `code`, so an operator
 *     pasting a screenshot into a ticket shows David the actual contract code and
 *     not a paraphrase.
 *  2. **Classifies the required behaviour**, not just the wording. `kind` is what
 *     the UI switches on: `refetch` (a version moved — refresh, re-confirm, new
 *     step-up), `restart-step-up` (the grant is spent or mismatched), `rejected`
 *     (the user may not do this at all), `conflict` (a business rule said no),
 *     `terminal` (nothing to retry), `retry-later` (429/5xx). A UI that only had
 *     prose would retry things that must never be retried — notably a STALE
 *     approval, where the contract says create a NEW request rather than decide
 *     the old one again.
 *  3. **Never invites a blind retry of a non-idempotent operation.** `cancel` has
 *     no idempotent replay, so its `networkError` copy says "check the request
 *     list" rather than "try again".
 *  4. **Surfaces the context the UI needs** — `currentVersion` for a stale
 *     version, `approvalRequestId` for an already-pending request,
 *     `conflicts` for a role conflict, `Retry-After` for a rate limit — without
 *     echoing arbitrary backend fields.
 *
 * DOCUMENTED CONTRACT DEFECT: `MFA_NOT_ENROLLED` appears in the backend's 409
 * description for the recovery endpoints but is ABSENT from the `ErrorCode`
 * enumeration in the published document. It is handled defensively below (mapped
 * to a clear message rather than falling through to a generic one), and it is
 * recorded for David in the package's known-issues file. The OpenAPI document was
 * not modified.
 */

export type A2ErrorKind =
  | "refetch"
  | "restart-step-up"
  | "rejected"
  | "conflict"
  | "terminal"
  | "retry-later"
  | "rate-limited"
  | "unauthenticated"
  | "feature-unavailable"
  | "unknown";

export type A2ErrorView = {
  code: string;
  message: string;
  kind: A2ErrorKind;
  /** What the operator should DO. One short imperative sentence. */
  action?: string;
  /** Whether the SAME intent may be retried with the same idempotency key. */
  retrySameIntent?: boolean;
  // Context, strictly selected.
  currentVersion?: number;
  approvalRequestId?: string;
  conflicts?: string[];
  reason?: string;
  staleReason?: string;
  reasonCode?: string;
  field?: string;
  status?: string;
  retryAfterSeconds?: number;
  feature?: string;
  /**
   * FROM `context` ON A 409 NO_ELIGIBLE_CHECKER — the dead end that justifies the
   * emergency route. All three are optional because they appear only on that code.
   *
   *  - `independentAuthorization`: AVAILABLE means "use the independent route", so the
   *    UI offers it; UNAVAILABLE means that route cannot help and the emergency path
   *    is the only remaining option.
   *  - `independentAuthorizers`: a COUNT of eligible Super Admins (caller included),
   *    not a list. It was previously read as an array, so a count of 2 was reported
   *    as "0 authorizers available" and the UI told the operator the opposite of the
   *    truth.
   *  - `emergencyRecovery`: whether the emergency path is CONFIGURED. The UI must not
   *    advertise an emergency route on a deployment that has not enabled one.
   */
  independentAuthorization?: "AVAILABLE" | "UNAVAILABLE";
  independentAuthorizers?: number;
  emergencyRecovery?: "AVAILABLE" | "DISABLED";
  eligibleCheckers?: number;
  /** True when the backend explicitly reported an idempotent replay. */
  idempotentReplay?: boolean;
  /**
   * THE A3 ADDITION — 422 `ACCOUNT_ACTION_BLOCKED` carries `context.blockers`.
   *
   * The codes are PLAIN STRINGS on the wire (the confirmed contract discrepancy),
   * not the `{code,message}` objects the provisional YAML shows. They are relayed
   * here as strings and turned into sentences by `a3-enums.normalizeBlockers`, which
   * also tolerates the object shape. Without this field a business-rule refusal
   * would reach the operator as a generic conflict with its reason discarded.
   */
  blockers?: string[];
  statementId?: string;
  requiredPermission?: string;
  /**
   * The HTTP status the gateway answered with. `status` above is a CONTEXT field
   * (`context.status`, e.g. an account status) and is NOT the HTTP status — an
   * earlier A3 draft confused the two and compared an account status to `403`.
   */
  httpStatus?: number;
  /**
   * The backend's request correlation id, preserved so an operator can quote it.
   * Never rendered as an internal detail anywhere else; it is one opaque string.
   */
  requestId?: string;
};

/**
 * The copy map. Keys are contract error codes.
 *
 * Where the handoff fixes the wording (blocked reasons, the independent
 * authorization labels) the handoff's words are used verbatim so the report and
 * the UI cannot disagree.
 */
const COPY: Record<string, { message: string; kind: A2ErrorKind; action?: string }> = {
  // ── Authorization ─────────────────────────────────────────────────────
  UNAUTHENTICATED: {
    message: "Your staff session has ended. Sign in again to continue.",
    kind: "unauthenticated",
    action: "Sign in again",
  },
  FORBIDDEN: {
    message: "You do not have access to this operation.",
    kind: "rejected",
    action: "Ask a Super Admin for the required permission",
  },
  SELF_APPROVAL_FORBIDDEN: {
    message: "You made this request, so you cannot decide it. Another checker must approve or reject it.",
    kind: "rejected",
    action: "Choose a different request",
  },
  AFFECTED_PARTY_FORBIDDEN: {
    message: "This request concerns your own account, so you cannot decide it.",
    kind: "rejected",
    action: "Choose a different request",
  },
  STEP_UP_REQUIRED: {
    message: "Re-authentication is required for this action.",
    kind: "restart-step-up",
    action: "Verify your authenticator and submit again",
  },
  STEP_UP_INVALID: {
    message: "That re-authentication no longer matches this request. Do not change the details between steps.",
    kind: "restart-step-up",
    action: "Start the re-authentication again",
  },
  RECOVERY_AUTHORIZER_INELIGIBLE: {
    // The handoff's exact sentence for this failure.
    message: "Your account cannot authorize recoveries.",
    kind: "rejected",
    action: "Ask an eligible Super Admin to authorize this recovery",
  },

  // ── Preconditions and versions ────────────────────────────────────────
  PRECONDITION_REQUIRED: {
    message: "The current record version must be supplied before this action can be sent.",
    kind: "refetch",
    action: "Reload the record and try again",
  },
  ROLE_EFFECTIVE_VERSION_STALE: {
    message: "Effective role permissions changed since your review.",
    kind: "refetch",
    action: "Reload the role, review the current permissions and create a new request",
  },
  RESOURCE_VERSION_STALE: {
    message: "This record changed since you loaded it.",
    kind: "refetch",
    action: "Reload the record, review the current state and start again",
  },
  APPROVAL_NOT_PENDING: {
    message: "This request is no longer pending, so it cannot be changed.",
    kind: "refetch",
    action: "Reload the request list",
  },
  APPROVAL_EXPIRED: {
    message: "This request expired before it was decided.",
    kind: "terminal",
    action: "Create a new request",
  },
  APPROVAL_ALREADY_PENDING: {
    message: "A request is already pending for this person.",
    kind: "conflict",
    action: "Open the pending request to decide or cancel it",
  },
  RECOVERY_ALREADY_AUTHORIZED: {
    message: "This recovery has already been authorized.",
    kind: "conflict",
    action: "Open the authorization record",
  },
  IDEMPOTENCY_KEY_REUSED: {
    message: "This request key was already used for different details.",
    kind: "rejected",
    action: "Start the action again from the beginning",
  },

  /*
   * ── A3 business rules ───────────────────────────────────────────────────
   *
   * `ACCOUNT_ACTION_BLOCKED` is 422 with `context.blockers`. The MESSAGE is
   * deliberately generic because the specific reasons are rendered from the
   * blockers by the component — putting the first blocker in the message would show
   * one of three reasons and imply that was all of them.
   *
   * The bank-verifier independence rule already has its copy in
   * `SELF_APPROVAL_FORBIDDEN` above (it is the same checker-independence rule A2
   * writes as self-approval), so it is NOT duplicated here.
   */
  ACTION_BLOCKED: {message:"A business rule blocks this action.",kind:"conflict",action:"Review the blockers and refresh the record."},
  STATEMENT_ALREADY_IMPORTED: {message:"This statement has already been imported.",kind:"conflict",action:"Open the existing statement."},
  SUPER_ADMIN_SINGLE_ACTOR_INITIATOR_MISMATCH: {message:"The original initiator does not match the recorded single-actor request.",kind:"rejected"},
  SUPER_ADMIN_SINGLE_ACTOR_REQUIRED: {message:"Only the eligible Super Admin who made this request may perform this step.",kind:"rejected"},
  INDEPENDENT_ACTOR_REQUIRED: {message:"A different person must perform this step.",kind:"rejected"},
  ACCOUNT_ACTION_BLOCKED: {
    message: "The backend refused this action because a business rule is not met.",
    kind: "conflict",
    action: "Read the reasons below, resolve them, then reload the record",
  },

  // ── Validation and business rules ────────────────────────────────────
  VALIDATION_FAILED: {
    message: "Some of the details are not valid.",
    kind: "terminal",
    action: "Correct the highlighted fields",
  },
  INVALID_STATE: {
    message: "This action is not available in the record's current state.",
    kind: "conflict",
    action: "Reload the record and check the available actions",
  },
  ROLE_CONFLICT: {
    message: "Those roles cannot be held together.",
    kind: "conflict",
    action: "Remove the conflicting role and try again",
  },
  CONFLICT: {
    message: "That change conflicts with the record's current state.",
    kind: "conflict",
    action: "Reload the record and check before trying again",
  },
  NO_ELIGIBLE_CHECKER: {
    message: "No other staff member is eligible to approve this request.",
    kind: "conflict",
    action: "Use independent recovery authorization, or emergency recovery if it is enabled",
  },
  LAST_SUPER_ADMIN_PROTECTED: {
    message: "The last active Super Admin cannot be suspended, offboarded or have the role removed.",
    kind: "conflict",
    action: "Appoint another Super Admin first",
  },
  NOT_FOUND: {
    message: "That record no longer exists.",
    kind: "refetch",
    action: "Reload the list",
  },
  RATE_LIMITED: {
    message: "Too many requests were sent in a short time.",
    kind: "rate-limited",
    action: "Wait, then try again",
  },

  // ── Feature state ────────────────────────────────────────────────────
  FEATURE_UNAVAILABLE: {
    message: "This feature is not enabled yet.",
    kind: "feature-unavailable",
    action: "No changes were made",
  },

  /**
   * DOCUMENTED DEFECT. Present in the 409 description, absent from the enum.
   * Handled explicitly so the operator gets a real instruction instead of a
   * generic failure — and recorded for David.
   */
  MFA_NOT_ENROLLED: {
    message: "This staff member has no authenticator enrolled, so an authenticator-based decision cannot be completed.",
    kind: "conflict",
    action: "Use the recovery path or ask the operator to reissue credentials",
  },
};

/** Context fields that are safe to relay, by name. Everything else is dropped. */
function readContext(payload: Record<string, unknown>): Partial<A2ErrorView> {
  const out: Partial<A2ErrorView> = {};
  const ctx = payload.context && typeof payload.context === "object" ? (payload.context as Record<string, unknown>) : {};

  if (typeof ctx.currentVersion === "number" && Number.isInteger(ctx.currentVersion)) out.currentVersion = ctx.currentVersion;
  if (typeof ctx.approvalRequestId === "string" && /^[0-9a-f-]{36}$/i.test(ctx.approvalRequestId)) out.approvalRequestId = ctx.approvalRequestId;
  if (Array.isArray(ctx.conflicts)) {
    const conflicts = ctx.conflicts.filter((c): c is string => typeof c === "string" && c.length <= 120).slice(0, 10);
    if (conflicts.length) out.conflicts = conflicts;
  }
  if (typeof ctx.reason === "string" && ctx.reason.length <= 60) out.reason = ctx.reason;
  if (typeof ctx.staleReason === "string" && ctx.staleReason.length <= 200) out.staleReason = ctx.staleReason;
  if (typeof ctx.reasonCode === "string" && /^[A-Z0-9_]{1,80}$/.test(ctx.reasonCode)) out.reasonCode = ctx.reasonCode;
  if (typeof ctx.field === "string" && /^[A-Za-z0-9_.]{1,80}$/.test(ctx.field)) out.field = ctx.field;
  if (typeof ctx.status === "string" && ctx.status.length <= 40) out.status = ctx.status;
  /*
   * A3 `context.blockers` — strings on the wire, objects in the provisional YAML.
   * Both are reduced to their CODE here so the transport carries one shape; the
   * human label is chosen in `a3-enums`, not in the error classifier.
   */
  if (Array.isArray(ctx.blockers)) {
    const codes = ctx.blockers
      .map((entry: unknown) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object") {
          const code = (entry as { code?: unknown }).code;
          return typeof code === "string" ? code : null;
        }
        return null;
      })
      .filter((code): code is string => typeof code === "string" && code.length > 0 && code.length <= 80)
      .slice(0, 20);
    if (codes.length) out.blockers = codes;
  }
  if(typeof ctx.requiredPermission==="string"&&/^[a-z][a-z0-9.-]{1,79}$/.test(ctx.requiredPermission))out.requiredPermission=ctx.requiredPermission;
  const statementId=ctx.statementId ?? payload.statementId;
  if(typeof statementId==="string"&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(statementId))out.statementId=statementId;
  if (typeof ctx.feature === "string" && /^[A-Z_]{3,60}$/.test(ctx.feature)) out.feature = ctx.feature;
  /*
   * THE NO_ELIGIBLE_CHECKER CONTEXT, READ AS THE CONTRACT DEFINES IT.
   *
   * `independentAuthorizers` is an integer COUNT on the wire. The previous code
   * treated it as an array and kept only object entries, which for a count is always
   * zero — so a backend saying "2 Super Admins could authorize this" reached the
   * operator as "no authorizer available", and the UI then pointed at the emergency
   * path for a recovery that had a perfectly good independent route.
   *
   * An array is also tolerated: some backends do send the list. Both shapes are
   * normalised to a count, because the UI only ever needs the number.
   */
  if (typeof ctx.independentAuthorizers === "number" && Number.isInteger(ctx.independentAuthorizers) && ctx.independentAuthorizers >= 0) {
    out.independentAuthorizers = ctx.independentAuthorizers;
  } else if (Array.isArray(ctx.independentAuthorizers)) {
    out.independentAuthorizers = ctx.independentAuthorizers.length;
  }
  if (typeof ctx.eligibleCheckers === "number" && Number.isInteger(ctx.eligibleCheckers) && ctx.eligibleCheckers >= 0) {
    out.eligibleCheckers = ctx.eligibleCheckers;
  }
  if (ctx.independentAuthorization === "AVAILABLE" || ctx.independentAuthorization === "UNAVAILABLE") {
    out.independentAuthorization = ctx.independentAuthorization;
  }
  if (ctx.emergencyRecovery === "AVAILABLE" || ctx.emergencyRecovery === "DISABLED") {
    out.emergencyRecovery = ctx.emergencyRecovery;
  }
  return out;
}

/**
 * Builds the browser-facing error view from an upstream error response.
 *
 * An UNKNOWN code is not hidden: it is displayed as `HTTP_<status>`-prefixed copy
 * with the real code attached, because a contract surprise must be visible to the
 * operator and reportable, not smoothed over into "something went wrong".
 */
export function classifyA2Error(status: number, json: unknown, retryAfterSeconds?: number): A2ErrorView {
  const payload = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  const error = payload.error && typeof payload.error === "object" ? (payload.error as Record<string, unknown>) : {};
  const rawCode = typeof error.code === "string" && /^[A-Z0-9_]{2,64}$/.test(error.code) ? error.code : `HTTP_${status}`;

  const mapped = COPY[rawCode];
  const context = readContext(error);

  if (rawCode === "INVALID_STATE" && context.reasonCode === "EMPTY_INITIAL_DEFINITION") return {code:rawCode, message:"An initial role definition must contain at least one permission.", kind:"conflict", action:"Select and review at least one permission", httpStatus:status, ...context};
  if (rawCode === "PRECONDITION_REQUIRED" && context.field === "expectedEffectiveVersion") return {code:rawCode, message:"The effective-version binding is missing from this request.", kind:"refetch", action:"Reload the role and contact support if this persists", httpStatus:status, ...context};
  if (mapped) {
    return {
      code: rawCode,
      message: mapped.message,
      kind: mapped.kind,
      httpStatus: status,
      ...(mapped.action ? { action: mapped.action } : {}),
      // A version-stale or step-up failure is retryable ONLY after the refresh or
      // re-authentication the action names, so this flag is about the same bytes.
      retrySameIntent: mapped.kind === "rate-limited" || mapped.kind === "retry-later" ? true : undefined,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...context,
    };
  }

  // Status-derived fallback for an unrecognised code.
  const kind: A2ErrorKind =
    status === 401 ? "unauthenticated"
      : status === 403 ? "rejected"
      : status === 404 ? "refetch"
      : status === 409 || status === 422 ? "conflict"
      : status === 428 ? "refetch"
      : status === 429 ? "rate-limited"
      : status === 503 ? "feature-unavailable"
      : status >= 500 ? "retry-later"
      : "unknown";

  const message =
    kind === "unauthenticated" ? "Your staff session has ended. Sign in again to continue."
      : kind === "rejected" ? "You do not have permission to perform this action."
      : kind === "refetch" ? "The record is not in the expected state. Reload and try again."
      : kind === "conflict" ? "The change could not be applied in the record's current state."
      : kind === "rate-limited" ? "Too many requests were sent in a short time."
      /*
       * "NO CHANGES WERE MADE" WAS A FALSE REASSURANCE.
       *
       * `retry-later` covers a 5xx, a timeout and a dropped connection. In every one
       * of those the request may have been applied before the failure, which is the
       * premise of the whole idempotency design. Asserting that nothing changed tells
       * the operator the opposite of what the portal knows, and invites exactly the
       * duplicate retry the held key exists to prevent.
       */
      : kind === "retry-later" ? "The admin service did not confirm what happened, so this request may or may not have been applied."
      /*
       * A genuinely unavailable feature is definitive — but only for a READ. On a
       * write the caller suppresses this copy and shows the uncertain wording
       * instead; see the `uncertain` branch in each mutation handler.
       */
      : kind === "feature-unavailable" ? "This feature is not enabled yet. No changes were made."
      : "The operation could not be completed.";

  return {
    code: rawCode,
    message,
    httpStatus: status,
    kind,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...context,
  };
}

/**
 * The network-failure view.
 *
 * `idempotent` decides the advice, and it is the caller's fact, not a guess:
 * `cancel` is NOT idempotent (no replay exists), so its advice is to CHECK before
 * retrying. Every other mutation carries an idempotency key and may be retried
 * with the SAME key and the SAME bytes.
 */
export function networkErrorView(idempotent: boolean): A2ErrorView {
  return idempotent
    ? {
        code: "NETWORK_ERROR",
        message: "The admin service could not be reached. No changes were confirmed.",
        kind: "retry-later",
        action: "Retry with the same details; the request key prevents a duplicate",
        retrySameIntent: true,
      }
    : {
        code: "NETWORK_ERROR",
        message: "The admin service could not be reached and the outcome is unknown.",
        kind: "retry-later",
        action: "Reload the request list and check whether the change was applied before trying again",
        retrySameIntent: false,
      };
}

/** For the export in `a2-bff.ts`; an empty view used when a response has no body. */
export function emptyA2ErrorView(status: number): A2ErrorView {
  return classifyA2Error(status, null);
}

/** Codes that mean "the user must re-authenticate before a retry can work". */
export function isStepUpFailure(view: A2ErrorView): boolean {
  return view.code === "STEP_UP_REQUIRED" || view.code === "STEP_UP_INVALID";
}

/** Codes after which the UI must refetch before offering the action again. */
export function requiresRefetch(view: A2ErrorView): boolean {
  return view.kind === "refetch" || view.code === "RESOURCE_VERSION_STALE" || view.code === "PRECONDITION_REQUIRED";
}

/**
 * A MUTATION THAT WAS NOT SENT, BECAUSE AN EARLIER ONE IS UNRECONCILED.
 *
 * This is not an HTTP failure — no request was made — so it must not be dressed as
 * one (`classifyA2Error` needs a status and would invent `HTTP_0`). Before Round 4 the
 * idempotency adapter had no way to say "refused" at all: it returned a key anyway and
 * the mutation went out. This view exists so a refusal has somewhere to go that the
 * operator can read, and so the UI can tell it apart from a backend rejection.
 *
 * `retrySameIntent` is false and `kind` is `refetch`: the documented recovery is to
 * reload the record and establish whether the earlier attempt was applied. Retrying
 * blindly is exactly what the block exists to prevent.
 */
export function blockedIntentView(reason: string): A2ErrorView {
  return {
    code: "MUTATION_BLOCKED_UNRECONCILED",
    message: reason,
    kind: "refetch",
    action: "Reload the record to see whether the earlier attempt was applied",
    retrySameIntent: false,
  };
}
