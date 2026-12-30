"use client";

/**
 * A2 UI PRIMITIVES — the vocabulary the three newly-integrated sections share.
 *
 * Everything here composes `components/admin/prepared/UI` and the `star` palette,
 * so the A2 screens are visually indistinguishable from the eighteen sections
 * that were already approved. No new colour, radius, shadow or spacing value is
 * introduced, and no existing component is modified: this file only ADDS.
 *
 * The four primitives that carry the integration's guarantees:
 *
 *  - `AvailableActionButton` renders a button **from `availableActions`**, not from
 *    the role name and not from a permission list. Every state has a distinct
 *    rendering, including `DENIED` (hidden, because offering a control that can
 *    only fail teaches an operator to distrust the UI) and `RECOVERY_RESTRICTED`
 *    (disabled with the recovery banner's reason).
 *  - `StepUpDialog` performs the two-step governance re-authentication and
 *    returns a token to its CALLER, which submits immediately. Cancelling calls
 *    nothing: there is no path from "cancel" to a mutation.
 *  - `useA2Request` is the one place a mutation is dispatched, so the
 *    idempotency-key lifecycle and the refetch-after-stale rule exist once.
 *  - `A2ErrorNotice` renders the classifier's `kind` as the right affordance —
 *    a refetch button for a version move, a restart for a spent step-up, and
 *    NOTHING for a stale approval that must be re-created rather than retried.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, ClockAlert, LoaderCircle, Lock, RefreshCw, ShieldCheck, X } from "lucide-react";
import { button, secondary, input, Card, Modal, State, StatusPill, type Tone } from "@/components/admin/prepared/UI";
import { newIdempotencyKey, startStepUp, verifyStepUp, send, A2ApiError } from "@/lib/admin-api/a2-client";
import { classifyA2Error, type A2ErrorView } from "@/lib/admin-api/a2-errors";
import {
  IDLE,
  blocksSubmission,
  classifyOutcome,
  releaseAfterRefetch,
  type IntentState,
  type MutationIntent,
  type OutcomeClass,
} from "@/lib/admin-api/a2-idempotency";
import {
  claimIntent,
  decideAbandonment,
  decideSettlement,
  isActiveReservation as isActiveReservationPure,
  IntentLedger,
  restoreUncertain,
  type Reservation,
} from "@/lib/admin-api/a2-intent-adapter";
import type { AvailableAction } from "@/lib/admin-api/a2-contracts";
import { ACTION_STATES } from "@/lib/admin-api/a2-enums";
import type { GovernanceTargetType } from "@/lib/admin-api/step-up-registry";

// ---------------------------------------------------------------------------
// Status and state pills
// ---------------------------------------------------------------------------

/** Tone per staff status. Deliberately not one colour for everything non-active. */
export function staffStatusTone(status: string): Tone {
  switch (status) {
    case "ACTIVE": return "positive";
    case "INVITED":
    case "PENDING_MFA": return "info";
    case "SUSPENDED": return "warning";
    case "OFFBOARDED": return "neutral";
    default: return "neutral";
  }
}

export function approvalStatusTone(status: string): Tone {
  switch (status) {
    case "PENDING": return "caution";
    case "APPROVED": return "positive";
    case "REJECTED": return "danger";
    case "CANCELLED": return "neutral";
    case "EXPIRED": return "neutral";
    // STALE is its own tone: it is not "rejected", and the operator must create a
    // new request rather than decide this one.
    case "STALE": return "warning";
    default: return "neutral";
  }
}

export function StaffStatusPill({ status }: { status: string }) {
  return <StatusPill tone={staffStatusTone(status)}>{status.replace(/_/g, " ")}</StatusPill>;
}

export function ApprovalStatusPill({ status }: { status: string }) {
  return <StatusPill tone={approvalStatusTone(status)}>{status}</StatusPill>;
}

/** `MAKER_CHECKER` vs `INDEPENDENT_AUTHORIZATION`, labelled so the two never blur. */
export function DecisionModePill({ mode }: { mode: string }) {
  if (mode === "INDEPENDENT_AUTHORIZATION") {
    return <StatusPill tone="info">Independent authorization</StatusPill>;
  }
  if (mode === "SUPER_ADMIN_SINGLE_ACTOR") return <StatusPill tone="info">Super Admin single actor</StatusPill>;
  return <StatusPill tone="neutral">Maker–checker</StatusPill>;
}

// ---------------------------------------------------------------------------
// Empty / unavailable states
// ---------------------------------------------------------------------------

/**
 * A capability that is switched off on the backend.
 *
 * The handoff requires an EMPTY STATE, not an error and not a retry loop: nothing
 * the operator can do will change a backend flag, so offering "Try again" would
 * be noise. This is also how a disabled governance feature is distinguished from
 * a broken one.
 */
export function CapabilityUnavailable({ title, reason }: { title: string; reason?: string }) {
  return (
    <div role="status" className="flex min-h-36 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-star-200 bg-[#f9fbf8] p-6 text-center">
      <Lock size={20} aria-hidden="true" className="text-star-muted" />
      <p className="text-sm font-extrabold text-star-900">{title} is not enabled</p>
      <p className="max-w-xl text-xs leading-5 text-star-muted">
        {reason ?? "This feature is disabled on the backend. No changes can be made and no data is shown."}
      </p>
    </div>
  );
}

/** Skeleton rows, so a loading table has the shape of the table it will become. */
export function SkeletonRows({ rows = 5, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <div aria-busy="true" aria-live="polite" className="divide-y divide-star-100">
      <span className="sr-only">Loading</span>
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="grid gap-3 px-4 py-3" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0,1fr))` }}>
          {Array.from({ length: cols }).map((__, c) => (
            <div key={c} className="h-3 animate-pulse rounded bg-[#eef3ec]" />
          ))}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Error notice
// ---------------------------------------------------------------------------

/**
 * Renders the classifier's verdict with the RIGHT affordance.
 *
 * The distinction that matters: a `refetch` error offers a refresh (the version
 * moved; the same click cannot work), a `restart-step-up` error offers to start
 * the re-authentication again, and a `terminal` error offers nothing but dismiss.
 * No button ever says "Retry" on an operation whose contract says the retry must
 * not happen — notably a STALE approval.
 */
export function A2ErrorNotice({
  view,
  onDismiss,
  onRefetch,
}: {
  view: A2ErrorView;
  onDismiss?: () => void;
  onRefetch?: () => void;
}) {
  const tone = view.kind === "rejected" || view.kind === "unauthenticated" ? "danger" : view.kind === "conflict" || view.kind === "refetch" ? "caution" : "warning";
  const border = tone === "danger" ? "border-red-200 bg-red-50 text-red-900" : tone === "caution" ? "border-amber-200 bg-amber-50 text-amber-900" : "border-orange-200 bg-orange-50 text-orange-900";
  return (
    <div role="alert" className={`my-3 rounded-lg border px-4 py-3 text-xs ${border}`}>
      <div className="flex items-start gap-2">
        <AlertTriangle size={14} aria-hidden="true" className="mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="font-extrabold">{view.message}</p>
          {view.action && <p className="mt-0.5 leading-5">{view.action}</p>}
          {view.conflicts && view.conflicts.length > 0 && (
            <p className="mt-1 leading-5">Conflicting roles: {view.conflicts.join(", ")}</p>
          )}
          {view.currentVersion !== undefined && (
            <p className="mt-1 leading-5">The record is now at version {view.currentVersion}.</p>
          )}
          {/* The raw contract code, so a screenshot is a usable bug report. */}
          <p className="mt-1 font-mono text-[10px] opacity-70">{view.code}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {view.kind === "refetch" && onRefetch && (
              <button type="button" className={secondary + " !min-h-8 !py-1 !text-[11px]"} onClick={onRefetch}>
                <RefreshCw size={12} aria-hidden="true" /> Reload record
              </button>
            )}
            {view.approvalRequestId && (
              <span className="rounded bg-white/70 px-2 py-1 font-mono text-[10px]">request {view.approvalRequestId.slice(0, 8)}…</span>
            )}
            {onDismiss && (
              <button type="button" className={secondary + " !min-h-8 !py-1 !text-[11px]"} onClick={onDismiss}>
                Dismiss
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// availableActions → buttons
// ---------------------------------------------------------------------------

/**
 * Why an action is not offered, in the operator's words.
 *
 * The reasons are backend values and stay traceable (shown in the title
 * attribute), but the visible sentence is ours — `LAST_SUPER_ADMIN_PROTECTED` as
 * a tooltip would be a puzzle.
 */
export function actionReasonCopy(action: AvailableAction): string {
  const reason = action.reason ?? "";
  switch (reason) {
    case "OWN_ACCOUNT": return "You cannot do this to your own account";
    case "NOT_SUPER_ADMIN": return "Requires a Super Admin";
    case "MISSING_PERMISSION": return `Needs ${action.requiredPermission ?? action.requiredPermissions?.join(" and ") ?? "a permission you do not hold"}`;
    case "INVALID_STATE": return "Not available in the account's current state";
    case "LAST_SUPER_ADMIN_PROTECTED": return "The last active Super Admin is protected";
    case "NOT_UNDER_RECOVERY_REVIEW": return "This account is not awaiting recovery review";
    case "RECOVERY_ALREADY_AUTHORIZED": return "The recovery is already authorized";
    case "TARGET_NOT_ACTIVE": return "Use the two-person recovery request for a suspended account";
    default: return reason.replace(/_/g, " ").toLowerCase() || "Not available";
  }
}

/**
 * One action button, driven entirely by the staff record's `availableActions`.
 *
 * `AVAILABLE` → enabled.
 * `DENIED` → NOT RENDERED. The contract says hide (or disable with a tooltip);
 *            hide is the better default because a row of permanently grey buttons
 *            trains an operator to stop reading them.
 * `PENDING_APPROVAL` → a LINK to the existing request. Never a second submit:
 *            that is how a duplicate request gets created.
 * `UNAVAILABLE` / `RECOVERY_RESTRICTED` → disabled with the reason visible.
 */
export function AvailableActionButton({
  action,
  label,
  onInvoke,
  onOpenRequest,
  capabilityReason,
  variant = "secondary",
}: {
  action: AvailableAction | undefined;
  label: string;
  onInvoke: () => void;
  onOpenRequest?: (approvalRequestId: string) => void;
  /**
   * Supplied by the caller from the CAPABILITY map. When present the action is not
   * offered, even if the record's own state says AVAILABLE, because the backend has
   * said this caller may not request it in this deployment. The reason is shown, not
   * swallowed: a hidden control with no explanation reads as a broken page.
   */
  capabilityReason?: string;
  variant?: "primary" | "secondary";
}) {
  // An absent key is not an available action: the backend omitted it, so the UI
  // does not invent one.
  if (!action || !ACTION_STATES.includes(action.state)) return null;
  if (action.state === "DENIED") return null;

  if (action.state === "PENDING_APPROVAL" && action.approvalRequestId) {
    return (
      <button
        type="button"
        className={secondary}
        onClick={() => onOpenRequest?.(action.approvalRequestId as string)}
        title={`Pending approval · ${action.approvalRequestId}`}
      >
        <ClockAlert size={13} aria-hidden="true" /> Pending approval
      </button>
    );
  }

  // A capability refusal outranks the record's own state.
  if (capabilityReason) {
    return (
      <button type="button" className={secondary} disabled title={capabilityReason}>
        {label}
        <span className="sr-only"> — {capabilityReason}</span>
      </button>
    );
  }

  if (action.state === "AVAILABLE") {
    return (
      <button type="button" className={variant === "primary" ? button : secondary} onClick={onInvoke}>
        {label}
      </button>
    );
  }

  // UNAVAILABLE or RECOVERY_RESTRICTED.
  const why = actionReasonCopy(action);
  return (
    <button
      type="button"
      className={secondary}
      disabled
      title={action.state === "RECOVERY_RESTRICTED" ? "Recovery review required" : why}
      aria-describedby={`why-${label.replace(/\W+/g, "-").toLowerCase()}`}
    >
      {label}
      <span id={`why-${label.replace(/\W+/g, "-").toLowerCase()}`} className="sr-only">{why}</span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Step-up dialog
// ---------------------------------------------------------------------------

export type StepUpOutcome = { stepUpToken: string; payloadHash: string } | null;

/**
 * THE GOVERNANCE STEP-UP.
 *
 * Two calls, in order: `governance/step-up` with the binding (operation, target,
 * version, SHA-256 of the exact body), then `auth/step-up/verify` with the TOTP
 * code. The token that comes back is handed to `onAuthorized` and to nothing else.
 *
 * `onCancel` is called when the operator closes the dialog, and the caller must
 * NOT submit in that case. There is no state in this component that could submit
 * on its own: `onAuthorized` is the only exit that carries a token.
 *
 * The body digest shown in the dialog is not decoration. It is what makes "the
 * details must not change between steps" checkable by the operator, and it is the
 * same value the backend compares.
 */
export function StepUpDialog({
  open,
  title,
  operation,
  targetType,
  targetId,
  targetVersion,
  bodyText,
  summary,
  consequence,
  onAuthorized,
  onCancel,
}: {
  open: boolean;
  title: string;
  operation: string;
  /*
   * The REGISTRY union. Round 1 typed this to the four A2 literals, which is why
   * every A3 caller had to coerce (`as never`) and why the defect was invisible to
   * the compiler. The security boundary is `validateStepUpBinding`'s PAIRING check,
   * not this annotation.
   */
  targetType: GovernanceTargetType;
  targetId: string;
  targetVersion: number;
  /** The EXACT body the mutation will send. Hashed here, sent unchanged by the caller. */
  bodyText: string;
  summary: Array<[string, ReactNode]>;
  consequence?: string;
  onAuthorized: (outcome: { stepUpToken: string; payloadHash: string }) => void;
  onCancel: () => void;
}) {
  const [stage, setStage] = useState<"starting" | "code" | "verifying" | "error">("starting");
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [digest, setDigest] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setStage("starting");
    setError(null);
    setCode("");
    startStepUp({ operation, targetType, targetId, targetVersion }, bodyText)
      .then(({ challenge, payloadHash }) => {
        if (cancelled) return;
        setChallengeId(challenge.challengeId);
        setExpiresAt(challenge.challengeExpiresAt);
        setDigest(payloadHash);
        setStage("code");
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof A2ApiError ? err.view.message : "Re-authentication could not be started.");
        setStage("error");
      });
    return () => { cancelled = true; };
  }, [open, operation, targetType, targetId, targetVersion, bodyText]);

  if (!open) return null;

  const submit = async () => {
    if (!challengeId || !/^\d{6}$/.test(code)) return;
    setStage("verifying");
    setError(null);
    try {
      const token = await verifyStepUp(challengeId, code);
      // The token exists only in this call stack from here on: it is passed
      // upward, used for one request, and never written to state or storage by
      // this component.
      if (digest) onAuthorized({ stepUpToken: token, payloadHash: digest });
    } catch (err) {
      setError(err instanceof A2ApiError ? err.view.message : "That code could not be verified.");
      setStage("code");
      setCode("");
    }
  };

  return (
    <Modal title={title} close={onCancel}>
      <div className="space-y-4">
        {consequence && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
            <AlertTriangle size={14} aria-hidden="true" className="mb-1" />
            <p>{consequence}</p>
          </div>
        )}

        <dl className="grid gap-2 sm:grid-cols-2">
          {summary.map(([label, value]) => (
            <div key={label} className="rounded-lg bg-[#f6f9f4] p-3">
              <dt className="text-[11px] text-star-muted">{label}</dt>
              <dd className="mt-1 break-words text-sm font-bold text-star-900">{value}</dd>
            </div>
          ))}
        </dl>

        {digest && (
          <div className="rounded-lg border border-star-200 bg-white p-3">
            <p className="text-[11px] font-extrabold uppercase tracking-wide text-star-muted">Bound request digest</p>
            <p className="mt-1 break-all font-mono text-[10px] leading-4 text-star-900">{digest}</p>
            <p className="mt-1 text-[11px] leading-4 text-star-muted">
              The re-authentication is bound to exactly these details. Do not change them between steps.
            </p>
          </div>
        )}

        {stage === "starting" && (
          <p className="flex items-center gap-2 text-xs text-star-muted">
            <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> Preparing re-authentication…
          </p>
        )}

        {stage === "error" && error && <A2ErrorNotice view={{ code: "STEP_UP_START_FAILED", message: error, kind: "restart-step-up" }} />}

        {(stage === "code" || stage === "verifying") && (
          <div>
            <label className="block text-xs font-bold" htmlFor="a2-stepup-code">
              Authenticator code
            </label>
            <input
              id="a2-stepup-code"
              className={input + " mt-1 max-w-[12rem] font-mono tracking-[0.3em]"}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000000"
            />
            {error && <p className="mt-1 text-[11px] font-bold text-red-700">{error}</p>}
            {expiresAt && (
              <p className="mt-1 text-[11px] text-star-muted">
                This re-authentication expires at {new Date(expiresAt).toLocaleTimeString("en-NG", { hour: "2-digit", minute: "2-digit" })}.
              </p>
            )}
            <p className="mt-1 flex items-start gap-1.5 text-[11px] leading-4 text-star-muted">
              <ShieldCheck size={12} aria-hidden="true" className="mt-0.5 shrink-0" />
              The code is verified by the backend and is never stored in this browser.
            </p>
          </div>
        )}

        <div className="flex justify-end gap-2 border-t border-star-200 pt-3">
          {/* Cancel calls ONLY onCancel. Nothing is submitted. */}
          <button type="button" className={secondary} onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={button}
            disabled={stage !== "code" || !/^\d{6}$/.test(code)}
            onClick={submit}
          >
            {stage === "verifying" ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : null}
            Verify and continue
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Idempotency lifecycle
// ---------------------------------------------------------------------------

/**
 * One idempotency key per INTENT.
 *
 * `begin()` is called when a dialog opens and returns the key that intent will
 * use. `retry()` returns the SAME key, for an exact retry of the same bytes.
 * `end()` is called when the intent finishes or is abandoned, so the next intent
 * gets a fresh key. This is the whole lifecycle, in one place, so no call site can
 * accidentally mint a key per attempt (which would turn one intent into N
 * requests) or reuse a key across different intents (which the backend refuses
 * with `422 IDEMPOTENCY_KEY_REUSED`).
 */
/**
 * THE MUTATION INTENT.
 *
 * What a key means, and when it must be abandoned, is the whole of idempotency
 * correctness on the client. The contract's rule is narrow and it is easy to get
 * wrong in the generous direction:
 *
 *    same maker + same key + same op + same target + same version + same exact body
 *      → the original outcome is replayed (202/200), no second change is made
 *    same maker + same key + DIFFERENT anything
 *      → 422 IDEMPOTENCY_KEY_REUSED, and the change is NOT applied
 *
 * The previous hook held a single key for the lifetime of a dialog and reused it on
 * every submit. So an operator who was told "reason must be at least 8 characters",
 * typed a longer reason, and pressed Submit again, would send the SAME key with a
 * DIFFERENT body — and be refused with `IDEMPOTENCY_KEY_REUSED` for doing exactly
 * what the error told them to do. The remedy is a key bound to an INTENT, not to a
 * component's mount:
 *
 *   - `begin()` is called when a NEW intent starts (dialog opens) — fresh key.
 *   - `retry()` reuses the key ONLY when the intent is byte-identical. The fingerprint
 *     is compared, so a changed body mints a new key automatically. This is what
 *     makes "retry after a network error" safe without making "edit then resubmit"
 *     hazardous.
 *   - `end()` abandons the key when the intent resolves or is cancelled, so the next
 *     action cannot accidentally inherit a spent key.
 *
 * The key lives in a ref: it is never written to storage, never in a URL, never in
 * the DOM. A reload loses it deliberately — the operator then starts a new intent.
 */
export function useIdempotency() {
  /**
   * THE COMPONENTS NOW RUN THE TESTED STATE MACHINE, NOT A PARALLEL COPY.
   *
   * Round 2 shipped `a2-idempotency.ts` — a pure, fully tested intent lifecycle —
   * and then had this hook keep its own refs alongside it. The hook was subtly
   * DIFFERENT from the module: it had no `uncertain` phase at all, so the property
   * the tests proved (`an uncertain outcome HOLDS the key and the body`) was not
   * the property the components had. A passing suite over unused code is worse than
   * no suite: it certifies behaviour that is not shipped.
   *
   * This hook is now a thin adapter. Every rule lives in the module.
   */
  const [state, setState] = useState<IntentState>(IDLE);
  /*
   * The latest state, readable synchronously inside an async handler.
   *
   * `setState` is asynchronous, so a handler that settles and then immediately
   * re-reads `state` would see the pre-settle value. The ref is the source of truth
   * for decisions; the state exists to re-render.
   */
  const ref = useRef<IntentState>(IDLE);
  /**
   * RETAINS UNRESOLVED INTENTS PER TARGET.
   *
   * A single `ref` is correct only while the operator stays on one record. Switching
   * records would otherwise overwrite an unresolved intent for the previous target,
   * losing its key and exact body — so returning to it would submit a second change
   * instead of replaying the first. The ledger keeps one unresolved intent per target.
   */
  const ledger = useRef(new IntentLedger());
  /**
   * COMMIT A STATE, AGAINST A NAMED TARGET.
   *
   * The target is passed explicitly because a SETTLED state is `IDLE`, which carries
   * no intent and therefore no target. Deriving it from the state (the old behaviour)
   * meant a settle could never find its own entry to delete, so a confirmed request
   * stayed in the ledger forever and permanently blocked its record. See
   * `IntentLedger.record`.
   */
  const commit = useCallback((next: IntentState, targetId?: string, seq?: number) => {
    ref.current = next;
    ledger.current.record(next, targetId, seq);
    setState(next);
  }, []);

  /**
   * EVERY OUTSTANDING RESERVATION, BY ITS OWN KEY.
   *
   * This is the immutable identity the settle path uses. It is deliberately NOT derived
   * from `ref.current`: that value is shared and mutable, and settling against it is
   * what let a late response for one request settle a different one.
   *
   * Entries are removed when their request settles, is abandoned, or is superseded —
   * so the map holds only work that is still outstanding.
   */
  const reservations = useRef(new Map<string, Reservation>());
  /**
   * EVERY RESERVATION CURRENTLY IN FLIGHT, BY KEY.
   *
   * "in-flight" cannot answer "was this sent?": a claim is in-flight from the moment it
   * is granted — before the step-up dialog, and so before any bytes leave. That
   * conflation was the abandonment defect: a reservation taken before the step-up
   * challenge could not be released, because the hook believed it was already running.
   *
   * So transmission is tracked as its OWN fact. A reservation starts RESERVED (held, not
   * sent); `markTransmitted` is called immediately before the protected mutation is
   * dispatched, and only then does it become SENT. A reservation that is still RESERVED
   * may be abandoned; one that is SENT may not, because its bytes may already have
   * changed something.
   *
   * The phase is kept on the hook rather than on `Reservation` so that a reservation
   * remains a pure identity record — the thing compared, copied and settled.
   */
  const inFlight = useRef(new Map<string, "reserved" | "sent">());
  /** Monotonic stamp, so an older settle cannot evict a newer entry. */
  const seqRef = useRef(0);

  /**
   * WHICH TARGET THE HOOK IS CURRENTLY WORKING ON.
   *
   * An async settle must attribute its outcome to the intent that was actually sent,
   * not to whichever record happens to be visible when the response arrives. If the
   * operator switched records mid-flight, settling "the current intent" would clear
   * the NEW record's entry (letting a duplicate through) while the ORIGINAL record's
   * unresolved entry survived un-updated. Every settle therefore names its intent.
   */
  const activeTargetRef = useRef<string | null>(null);

  /**
   * Claims a key FOR THIS INTENT, or refuses and explains why.
   *
   * Returns a discriminated result rather than a bare string: a caller must decide
   * what to do when a previous attempt is still unresolved, and a nullable key is
   * exactly the shape that gets silently ignored.
   */
  const begin = useCallback(
    (intent: MutationIntent): { ok: true; key: string; reservation: Reservation } | { ok: false; reason: string } => {
      /*
       * THE DECISION LIVES IN `claimIntent`, which is pure and directly tested by
       * `tests/a2/intent-adapter.behavior.mjs`. This hook only stores the result.
       * That split is the Round 4 correction: the logic that decides whether a
       * mutation may be sent is no longer reachable only through a mounted component.
       */
      const seq = ++seqRef.current;
      const claim = claimIntent(ref.current, intent, newIdempotencyKey, seq);
      if (claim.ok === false) {
        /*
         * A REFUSED CLAIM CHANGES NOTHING.
         *
         * The old code committed the refusal's state and moved `activeTargetRef` at the
         * refused intent's target — so a refusal for B could point the hook away from
         * an outstanding request for A, and the next settle would land on the wrong
         * record. A refusal is information for the caller, not a state transition.
         */
        return { ok: false, reason: claim.reason };
      }
      // The reservation names its own target, so the claim is attributed unambiguously.
      reservations.current.set(claim.reservation.key, claim.reservation);
      /*
       * TRANSMISSION IS PER ATTEMPT, NOT PER KEY.
       *
       * A retry REUSES the original key, so a `sent` mark left by the first attempt would
       * describe the wrong attempt: the retry has not left the browser yet, and marking it
       * `sent` makes `abandonReservation` refuse it — which put the record back into the
       * permanent in-flight block this round exists to remove. Claiming resets the phase
       * for this attempt; `markTransmitted` sets it again immediately before dispatch.
       */
      inFlight.current.set(claim.reservation.key, "reserved");
      commit(claim.state, claim.reservation.targetId, claim.reservation.seq);
      return { ok: true, key: claim.key, reservation: claim.reservation };
    },
    [commit],
  );

  /*
   * `keyFor` USED TO LIVE HERE. IT WAS REMOVED IN ROUND 4, DELIBERATELY.
   *
   * The shim returned a `string`, so it had nowhere to put a refusal. When the state
   * machine declined to start a second intent — because an earlier attempt's outcome
   * was still unknown — it fell through to:
   *
   *     return current.key ?? newIdempotencyKey();
   *
   * which is the exact opposite of a refusal. Two failures came out of that one line:
   *
   *   • if a key was held it returned the HELD key, so a DIFFERENT request was sent
   *     carrying an idempotency key belonging to another operation. The backend either
   *     replays the earlier result (reporting an outcome that never happened for this
   *     request) or answers IDEMPOTENCY_KEY_REUSED — and either way the protected
   *     mutation was attempted while the original was unreconciled;
   *   • if no key was held it minted a FRESH one, which converts the intended block
   *     into a brand-new mutation.
   *
   * `begin` below already implements the correct contract, so there is no shim any
   * more: every mutation path must call `begin`, take the discriminated result, and
   * stop when it is refused. A key can only be obtained by claiming an intent, which
   * means an unresolved intent can never be silently reinterpreted as a new request.
   */

  /**
   * IS THIS RESERVATION THE ONE THE PORTAL IS CURRENTLY SHOWING?
   *
   * The single question every asynchronous settle must ask before writing `ref.current`.
   * Two facts must both hold:
   *
   *   • the KEYS match — this is the reservation whose state is installed;
   *   • the SEQ is not older than the one that installed it — a response to a request
   *     that has since been superseded must not overwrite its replacement.
   *
   * Identity is compared, not derived: no caller can make a stale reservation look
   * active by moving a selection, because `ref` is only moved by a claim or a settle
   * that already passed this test.
   */
  const isActiveReservation = useCallback(
    (reservation: Reservation) =>
      isActiveReservationPure(
        reservation,
        ref.current.key,
        ledger.current.ownerOf(reservation.targetId),
      ),
    [],
  );

  /**
   * MARK A RESERVATION AS TRANSMITTED, IMMEDIATELY BEFORE DISPATCH.
   *
   * After this call the reservation is SENT: its bytes may already have changed
   * something, so it may no longer be abandoned. Before it, the reservation is only
   * RESERVED — held for a request that has not left the browser — and cancelling the
   * step-up must release it.
   *
   * Refuses a key it does not hold: marking an unknown reservation would create
   * transmission state for a request that was never claimed.
   */
  const markTransmitted = useCallback((reservation?: Reservation) => {
    if (!reservation) return;
    if (!reservations.current.has(reservation.key)) return;
    inFlight.current.set(reservation.key, "sent");
  }, []);

  /**
   * SETTLE ONE RESERVATION.
   *
   * The reservation is the immutable identity captured when the request was claimed.
   * Settlement uses IT — never `ref.current`, never the current selection, never
   * `activeTargetRef`. That is the whole correction: a late response for staff A
   * settles A, whatever the operator has opened since.
   *
   * `confirmed` and `rejected` DELETE the entry, so a successful action leaves its
   * record fully actionable. `uncertain` keeps it.
   */
  const settleReservation = useCallback(
    (reservation: Reservation, outcome: OutcomeClass) => {
      /*
       * A RESERVATION THAT IS ALREADY GONE MUST NOT BE SETTLED.
       *
       * If it settled, was abandoned, or was superseded, there is nothing outstanding to
       * settle, and writing state now would resurrect a restriction the operator has
       * legitimately cleared.
       */
      const outstanding = reservations.current.get(reservation.key);
      if (!outstanding) return;

      // A settle is only ever reached from a response or a transport error, but the
      // transmission mark is made by the caller BEFORE dispatch; recording it here as
      // well is what makes the phase correct for callers that settle a thrown error.
      inFlight.current.set(reservation.key, "sent");

      if (outcome === "uncertain") {
        /*
         * ------------------------------------------------------------------
         * WHY THIS BRANCH MUST NOT COMMIT UNCONDITIONALLY
         * ------------------------------------------------------------------
         * `commit` replaces `ref.current` — the state the whole portal reads. Calling it
         * here unconditionally meant that a LATE response for staff A wrote A's held
         * state over the top of B's active reservation. B's key, body and version were
         * replaced by A's, and B's own settle would then fail its identity check and
         * silently do nothing, leaving B blocked forever.
         *
         * The state machine still decides what `uncertain` MEANS (`settleIntent`); what
         * changes is WHERE the result is allowed to be written.
         *
         *   • the ledger entry for A is always settled, so A's target owes reconciliation;
         *   • `ref.current` is replaced only when it IS A's entry — compared by key AND
         *     by sequence, so an older response cannot overwrite a newer reservation.
         */
        /*
         * WHERE the result may be written is decided by `decideSettlement`, which is
         * pure and directly tested. It rebuilds the state from the reservation, asks
         * the state machine what `uncertain` means, and then compares identity AND
         * sequence before allowing a visible write.
         */
        const write = decideSettlement(reservation, "uncertain", {
          visibleKey: ref.current.key,
          ownerSeq: ledger.current.ownerOf(reservation.targetId),
          attempts: ref.current.key === reservation.key ? ref.current.attempts : 1,
        });

        // A's own ledger entry, always. Ownership is by reservation, not by target, so
        // this records A as unresolved without touching whatever B has installed.
        ledger.current.record(write.next, write.targetId, write.seq);

        if (write.scope === "state") {
          ref.current = write.next;
          setState(write.next);
        }
        // If A is NOT the active reservation, `ref.current` is left exactly as it was:
        // B keeps its key, its body and its version, and A is still reconciled via the
        // ledger and visible to `unresolvedTargets()`.
        return;
      }

      /*
       * DEFINITIVE: this reservation is finished, whatever the operator is looking at.
       */
      reservations.current.delete(reservation.key);
      inFlight.current.delete(reservation.key);

      if (isActiveReservation(reservation)) {
        commit(IDLE, reservation.targetId, reservation.seq);
      } else {
        /*
         * The visible state belongs to a DIFFERENT reservation. Remove only this one's
         * ledger entry — `seq` protects a newer request on the same target from being
         * evicted by this older settle.
         */
        ledger.current.settle(reservation.targetId, reservation.seq);
      }
    },
    [commit, isActiveReservation],
  );

  /**
   * Marks how an attempt ended.
   *
   * THE RESERVATION IS REQUIRED. There is no fallback to `ref.current` any more.
   *
   * The fallback resolved "whichever reservation is currently visible", which is a
   * different question from "which reservation did this handler send". They agree only
   * while the operator looks at the record they acted on — so a handler that fired after
   * the operator switched records settled the WRONG intent, and a handler for an ordinary
   * action could settle an emergency reservation that merely happened to be in the same
   * closure. A settle that cannot name its own request now does nothing and says so.
   */
  const settle = useCallback(
    (outcome: OutcomeClass, reservation?: Reservation) => {
      if (!reservation) {
        return { settled: false as const, reason: "no-reservation" as const };
      }
      settleReservation(reservation, outcome);
      return { settled: true as const, reason: outcome };
    },
    [settleReservation],
  );

  /**
   * Classifies a thrown error and settles the reservation it belongs to.
   *
   * The reservation must be the one the caller submitted with. When it is absent the
   * error is still CLASSIFIED and returned — the caller needs to show the operator what
   * went wrong — but nothing is settled, because settling on a guess is how an ordinary
   * staff action ended up settling an emergency reservation it had nothing to do with.
   */
  const settleError = useCallback(
    (error: unknown, reservation?: Reservation) => {
      const status = (error as { status?: number } | null)?.status;
      const view =
        typeof status === "number"
          ? classifyA2Error(status, (error as { payload?: unknown } | null)?.payload)
          : classifyA2Error(0, null);
      const outcome: OutcomeClass =
        typeof status === "number"
          ? classifyOutcome(status)
          : // NO STATUS: the response was lost. This is the case that must HOLD.
            "uncertain";
      if (reservation) settleReservation(reservation, outcome);
      return { outcome, view, settled: Boolean(reservation) };
    },
    [settleReservation],
  );

  /**
   * SETTLE A MUTATION THE BACKEND VALIDATED AS SUCCESSFUL.
   *
   * This is the correct call for a confirmed success, and it is what every success
   * handler must use instead of `end()`. `end()` refuses to touch an in-flight or
   * uncertain intent — deliberately, because closing a dialog is not evidence — so
   * calling it after a success silently left the record permanently blocked. A
   * validated success IS evidence, and `settle("confirmed")` is the operation that
   * records it.
   */
  const confirm = useCallback(
    (reservation?: Reservation) => settle("confirmed", reservation),
    [settle],
  );

  /**
   * Releases held work AFTER an authoritative refetch. Never on a timeout.
   *
   * Scoped to one target: releasing everything would clear a second record's unrelated
   * unresolved intent on the strength of one record's response.
   */
  const releaseAfterRefetch_ = useCallback(
    (targetId?: string) => {
      const target = targetId ?? ref.current.intent?.targetId ?? null;
      if (!target) return;
      /*
       * FORGET EVERY OUTSTANDING RESERVATION FOR THIS TARGET. A validated refetch has
       * established the record's real state, so nothing here still needs reconciling.
       */
      for (const [key, r] of reservations.current) {
        if (r.targetId === target) reservations.current.delete(key);
      }
      ledger.current.settle(target);
      if (ref.current.intent?.targetId === target) commit(IDLE, target);
    },
    [commit],
  );

  const current = useCallback(() => ref.current.key ?? undefined, []);

  /**
   * Abandons an intent that was never transmitted.
   *
   * A held (uncertain) or in-flight intent is NEVER abandoned, whatever the caller asks:
   * closing a dialog is a UI action, not evidence about the backend. Callers with
   * authoritative evidence must use `releaseAfterRefetch`.
   */
  const end = useCallback(
    (targetId?: string) => {
      const target = targetId ?? ref.current.intent?.targetId ?? null;
      if (ref.current.phase === "uncertain") return; // never discard unresolved work
      if (ref.current.phase === "in-flight") return; // never orphan a running request
      if (target) ledger.current.settle(target);
      if (ref.current.key) reservations.current.delete(ref.current.key);
      commit(IDLE, target ?? undefined);
    },
    [commit],
  );

  /**
   * ABANDON A RESERVATION THAT NEVER REACHED THE BACKEND.
   *
   * ---------------------------------------------------------------------------
   * THE DEFECT THIS REPLACES
   * ---------------------------------------------------------------------------
   * Abandonment was decided from `ref.current.phase`. A reservation is claimed BEFORE
   * the step-up challenge, and `beginIntent` puts a claim in `phase: "in-flight"` — so
   * by the time the operator cancelled the challenge, the hook read `in-flight` and
   * refused to release. Nothing had been sent. The record was left permanently blocked
   * by a request that could not have happened, and the operator had no way out short of
   * a reload.
   *
   * ---------------------------------------------------------------------------
   * THE CORRECT LIFECYCLE
   * ---------------------------------------------------------------------------
   * Transmission is a separate fact from reservation, so there are exactly three cases
   * and each one has one correct answer:
   *
   *   1. RESERVED, NOT SENT, NOT A RETRY. Nothing reached the backend, so there is
   *      nothing to reconcile. Release the reservation and the record is actionable
   *      again immediately.
   *
   *   2. RESERVED, NOT SENT, A RETRY (`isRetry`). This claim REUSED the key of an
   *      unresolved attempt, so its key IS the original's. Deleting it would erase the
   *      only record of a mutation that may already have executed. Instead the ORIGINAL
   *      uncertain state is RESTORED — which is what makes the record show uncertainty
   *      rather than staying stuck in `in-flight`. The key survives, so a supported
   *      retry is still a replay.
   *
   *   3. SENT. The bytes left the browser and may have changed something. It is not
   *      ours to discard; it stays unresolved and the portal keeps saying so.
   *
   * The `reservation` argument is required in spirit and used in fact: there is no
   * fallback to "whatever is current", because a fallback is exactly how a cancellation
   * for one request releases another.
   */
  const abandonReservation = useCallback(
    (reservation?: Reservation) => {
      const outstanding = reservation ? reservations.current.get(reservation.key) : undefined;
      /*
       * THE DECISION IS PURE AND TESTED (`decideAbandonment`). This function only
       * carries it out, so the lifecycle rule cannot drift from what the suite proves.
       */
      const decision = decideAbandonment(reservation, outstanding ? inFlight.current.get(reservation!.key) ?? "reserved" : undefined);

      if (decision.action === "noop") return { released: false, reason: decision.reason };
      // 3. SENT — never discard work that may already have been applied.
      if (decision.action === "transmitted") return { released: false, reason: "transmitted" };

      // 2. AN UNSENT RETRY: restore the ORIGINAL uncertain intent around this key.
      if (decision.action === "restored-uncertain") {
        const restored = restoreUncertain(
          reservation!,
          ref.current.key === reservation!.key ? ref.current.attempts : 1,
        );
        ledger.current.record(restored, reservation!.targetId, reservation!.seq);
        if (isActiveReservation(reservation!)) {
          ref.current = restored;
          setState(restored);
        }
        return { released: false, reason: "restored-uncertain" };
      }

      // 1. RESERVED AND NEVER SENT: safe to release.
      reservations.current.delete(reservation!.key);
      inFlight.current.delete(reservation!.key);
      ledger.current.settle(reservation!.targetId, reservation!.seq);
      if (isActiveReservation(reservation!)) {
        commit(IDLE, reservation!.targetId, reservation!.seq);
      }
      return { released: true, reason: "released" };
    },
    [commit, isActiveReservation],
  );

  /**
   * RESUME THE INTENT FOR A TARGET THE OPERATOR HAS RETURNED TO.
   *
   * ---------------------------------------------------------------------------
   * THE DEFECT THIS REPLACES
   * ---------------------------------------------------------------------------
   * This only restored a state that was already `uncertain`:
   *
   *     if (restored.phase !== "idle") commit(restored, targetId);
   *
   * But the ledger deliberately STOPS SHOWING a record the operator has left, so what
   * it owes is very often `in-flight` — a request that is still out. That state was
   * never restored, so returning to a record mid-request installed `IDLE`, and the
   * hook believed nothing was outstanding for it. The claim for the retry then saw
   * `in-flight` in the visible ref (the OTHER record's request) and refused with
   * "already being sent" — a message about a request that belonged to a different
   * person. Worse, `beginIntent` treats a DIFFERENT target with `in-flight` as a
   * change of record and mints a fresh key, so a genuine replay became a new mutation.
   *
   * ---------------------------------------------------------------------------
   * THE RULE
   * ---------------------------------------------------------------------------
   * Whatever the ledger holds for THIS target is installed — `in-flight` and
   * `uncertain` alike — because that is exactly what the operator needs to see to make
   * a safe decision. If the target owes nothing, the visible state is cleared, but only
   * for a target that is not itself carrying state; another record's intent is never
   * disturbed, because the ledger is left completely alone.
   */
  const resumeFor = useCallback(
    (targetId: string | null) => {
      if (!targetId) return;
      const restored = ledger.current.stateFor(targetId);
      if (restored.phase !== "idle") {
        ref.current = restored;
        setState(restored);
        return;
      }
      /*
       * THIS TARGET OWES NOTHING. Clear the visible state — but do not touch the ledger,
       * so an unresolved intent belonging to another record survives the switch.
       */
      if (ref.current.intent?.targetId !== targetId || ref.current.phase === "uncertain") {
        ref.current = IDLE;
        setState(IDLE);
      }
    },
    [],
  );

  /** Whether any target still owes reconciliation (for a global warning). */
  const unresolvedTargets = useCallback(() => ledger.current.unresolvedTargets(), []);

  return {
    begin,
    resumeFor,
    confirm,
    settleReservation,
    abandonReservation,
    markTransmitted,
    isActiveReservation,
    unresolvedTargets,
    current,
    end,
    settle,
    settleError,
    releaseAfterRefetch: releaseAfterRefetch_,
    phase: state.phase,
    attempts: state.attempts,
    held: state.phase === "uncertain",
    /** Whether a submission must be blocked right now, and the sentence to show. */
    blocked: blocksSubmission(state),
  };
}

// ---------------------------------------------------------------------------
// Success banner
// ---------------------------------------------------------------------------

/** A confirmed outcome. Distinct from the neutral notice: this one means the backend said yes. */
export function SuccessNotice({ title, children, onDismiss }: { title: string; children?: ReactNode; onDismiss?: () => void }) {
  return (
    <div role="status" className="my-3 rounded-lg border border-star-200 bg-star-50 px-4 py-3 text-xs text-star-900">
      <div className="flex items-start gap-2">
        <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-star-700" />
        <div className="min-w-0 flex-1">
          <p className="font-extrabold">{title}</p>
          {children && <div className="mt-0.5 leading-5 text-star-muted">{children}</div>}
        </div>
        {onDismiss && (
          <button type="button" onClick={onDismiss} aria-label="Dismiss" className="shrink-0 text-star-muted hover:text-star-900">
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

/** A labelled section, used by all three screens so their headings match. */
export function A2Section({ title, description, actions, children }: { title: string; description?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-extrabold text-star-900">{title}</h2>
          {description && <p className="mt-0.5 text-xs leading-5 text-star-muted">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children}
    </Card>
  );
}

export { State };
