"use client";

/**
 * THE A3 STEP-UP DIALOG.
 *
 * A thin, A3-shaped wrapper over the SAME two-call governance flow the A2 dialogs
 * use — `POST governance/step-up` with the binding and the payload hash, then
 * `POST auth/step-up/verify` with the authenticator code. It is a separate component
 * from `A2UI.StepUpDialog` for exactly two reasons, and neither is cosmetic:
 *
 *  1. **Target types.** Round 1 justified this component's existence by saying A2's
 *     dialog could not name an A3 target. That was true of the TYPE and false of the
 *     CONTRACT: the shared validator also rejected every A3 target, so the coercion
 *     this file used (`targetType as never`) silenced the compiler while the request
 *     failed at runtime for all eight operations. Round 2 fixes the vocabulary at
 *     source — `step-up-registry.ts` now owns the operation/target table for A1, A2
 *     and A3 alike — and this file no longer coerces anything.
 *
 *  2. **Where the binding comes from.** In A2 the caller assembled the binding. In A3
 *     the binding is taken VERBATIM from the detail response's `stepUp.<KEY>` (or
 *     `record.verify.stepUp`), because the backend is the authority on which
 *     operation name, target and version it will honour. `binding` is therefore a
 *     single object here rather than four loose fields.
 *
 * WHAT IT REFUSES TO DO
 * ---------------------
 *  - It does not submit. `onAuthorized` receives the token and the caller submits
 *    immediately; there is no state in this component that could POST on its own.
 *  - It does not store the token. The token exists in the call stack between
 *    `verifyStepUp` and `onAuthorized` and nowhere else — not in `localStorage`, not
 *    in a cookie, not in the URL, not in a React state that survives the dialog.
 *  - Cancelling calls nothing. There is no path from "Cancel" to a mutation.
 *  - It shows the body digest, so "the details must not change between steps" is
 *    checkable by the operator and is the same value the backend compares.
 */

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, LoaderCircle, ShieldCheck } from "lucide-react";
import { Modal, State } from "@/components/admin/live/UI";
import { button, secondary, input } from "@/components/admin/live/UI";
import { startStepUp, verifyStepUp, A2ApiError } from "@/lib/admin-api/a3-client";
import type { A3StepUpBinding } from "@/lib/admin-api/operations-a3";
import { validateStepUpBinding, type AnyStepUpAction, isA45StepUpAction, verifyA45Binding, isWhtStepUpAction, verifyWhtStepUpBinding, verifyA3BindingMatchesContract } from "@/lib/admin-api/step-up-registry";
import { mayAuthorize, maySubmit, type LifecycleState, type StepUpIntent } from "@/lib/admin-api/a3-race";
import {
  DIALOG_CLOCK,
  DIALOG_SCOPE,
  closeInstance,
  maySettle,
  openInstance,
  ownsResponse,
  startAttempt,
} from "@/lib/admin-api/a3-dialog-scope";

export function A3StepUpDialog({
  open,
  title,
  binding,
  action,
  selectedId,
  selectedVersion,
  bodyText,
  summary,
  consequence,
  onAuthorized,
  onCancel,
}: {
  open: boolean;
  title: string;
  /** From the detail response — never assembled by the UI. */
  binding: A3StepUpBinding | undefined;
  /**
   * WHICH A3 ACTION THIS IS, so the binding can be checked against the contract.
   *
   * The binding is trusted as backend-supplied, but "backend-supplied" is not the
   * same as "correct for this intent": a record that returned the
   * `ACCOUNT_SUSPEND` binding under the `ACCOUNT_CLOSE` key would otherwise mint an
   * authorisation to suspend when the operator asked to close. Naming the intended
   * action lets the dialog refuse a mismatch instead of submitting it.
   */
  action: AnyStepUpAction;
  selectedId?: string;
  selectedVersion?: number;
  /** The EXACT body the mutation will send. Hashed here, sent unchanged by the caller. */
  bodyText: string;
  summary: Array<[string, React.ReactNode]>;
  consequence?: React.ReactNode;
  onAuthorized: (outcome: { stepUpToken: string; payloadHash: string }) => void;
  onCancel: () => void;
}) {
  const [stage, setStage] = useState<"starting" | "code" | "verifying" | "error">("starting");
  const [challengeId, setChallengeId] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [digest, setDigest] = useState<string | null>(null);

  /**
   * The live invalidation flag, readable from `submit`.
   *
   * The effect's own `cancelled`/`settled` locals guard the ASYNC CONTINUATION;
   * this ref is what `submit` consults, because a click handler cannot see a
   * closure local. Both are set and cleared together, so there is one notion of
   * "this dialog is still the dialog that started the challenge".
   */
  const stale = useRef(false);

  /*
   * ── DIALOG-INSTANCE IDENTITY (Round 5, item 1) ────────────────────────────
   *
   * `scope` records which dialog instance is allowed to act and which verification
   * attempt within it may settle an outcome. `instance` is this component's own id;
   * `attempt` is set each time a code verification begins.
   *
   * WHY THE COMPONENT NEEDS AN IDENTITY AT ALL: the same action can be authorised twice
   * in one page life — the operator cancels, thinks again, reopens the identical form. The
   * two dialogs then carry a BYTE-IDENTICAL intent (same operation, target, version, body
   * digest), so the intent comparison in `a3-race.ts` cannot tell them apart and would
   * accept the first dialog's late response into the second. Instance identity is the only
   * thing that can distinguish them, and it is what the brief asks for.
   *
   * The clock is per-component and monotonic, so ids from different components cannot
   * collide.
   */
  /*
   * THE REGISTRY IS SHARED BY EVERY DIALOG ON THE PAGE (see `a3-dialog-scope.ts`).
   *
   * A per-component ref cannot work here: dialog A and dialog B are separate component
   * instances, so A's late response would consult A's private ref, find itself still
   * "active", and authorise — the exact failure the guard exists to prevent. The first
   * version of this code did that and the dialog-cancel suite caught it.
   */
  const instance = useRef<number>(0);
  const attempt = useRef<number>(0);

  /** The intent the current challenge was started for. Set once per effect run. */
  const started = useRef<StepUpIntent | null>(null);
  /** Why the dialog stopped being valid, if it did. Read by the shared guard. */
  const lifecycle = useRef<LifecycleState>("UNCHANGED");

  useEffect(() => {
    if (!open) return;

    /*
     * PRE-FLIGHT, IN ORDER OF SEVERITY.
     *
     * Each check here answers a question that, if answered wrongly, would let a
     * step-up be minted for something other than what the operator saw.
     */

    // 1. No binding at all.
    if (!binding) {
      setStage("error");
      setError("The record did not supply a re-authentication binding for this action. Reload the record and try again.");
      return;
    }

    // 2. The binding names an operation/target PAIR the registry does not permit.
    //    This is the check Round 1 lacked: its validator closed the vocabulary to
    //    A2, so every A3 binding failed the request — but a permissive validator
    //    would have been worse, because `accounts.bank-details.verify` bound to an
    //    investment account is a token for the wrong object. The registry refuses
    //    both the unknown name and the mismatched pair.
    const verdict = validateStepUpBinding({
      operation: binding.operation,
      targetType: binding.targetType,
      targetId: binding.targetId,
      targetVersion: binding.targetVersion,
      // The digest is computed inside `startStepUp` from `bodyText`; for the shape
      // check it only has to be present and well-formed, which a placeholder matches.
      payloadHash: "0".repeat(64),
    });
    if (!verdict.ok) {
      setStage("error");
      setError(`This action cannot be authorised: ${verdict.message}. Reload the record and try again.`);
      return;
    }

    // 3. The binding does not match the CONTRACT for the action the operator chose.
    if (action === "MONEY_FLOW_VERIFY" ? !(binding.operation === "finance.money-flow.verify" && binding.targetType === "admin_approval_request" && binding.targetId === selectedId && binding.targetVersion === selectedVersion) : isWhtStepUpAction(action) ? !verifyWhtStepUpBinding(action,binding,selectedId ?? "",selectedVersion ?? -1) : isA45StepUpAction(action) ? !verifyA45Binding(action,binding,selectedId ?? "",selectedVersion ?? -1) : !verifyA3BindingMatchesContract(action, binding)) {
      setStage("error");
      setError(
        "The record's re-authentication binding does not match the action you selected. Nothing was submitted. Reload the record and try again.",
      );
      return;
    }

    /*
     * RACE GUARDS (§5).
     *
     * `cancelled` is set by the cleanup, which React runs on unmount, on `open`
     * going false, and on ANY change to `binding`, `bodyText` or `action` — i.e. the
     * six invalidation conditions the brief names: cancel, close, unmount, target
     * change, body change, version change. Because `binding` is a single object from
     * the detail response, a version bump produces a new object and therefore a new
     * effect run, so a stale verification cannot authorise a newer target.
     *
     * The `settled` flag is the second half: a challenge that was already in flight
     * when the effect re-ran must not call `onAuthorized` at all, even if its promise
     * resolves before the cleanup runs.
     */
    let cancelled = false;
    stale.current = false;
    lifecycle.current = "UNCHANGED";

    /*
     * Claim a fresh instance id for THIS run of the effect. Every re-run (a new target, a
     * new body, a reopened dialog) is a new instance, so a response from the previous one
     * can never settle this one's outcome.
     */
    const opened = openInstance(DIALOG_SCOPE.current, DIALOG_CLOCK);
    DIALOG_SCOPE.current = opened.state;
    instance.current = opened.instance;
    attempt.current = 0;
    setStage("starting");
    setError(null);
    setCode("");
    setChallengeId(null);
    setDigest(null);

    startStepUp(
      {
        operation: binding.operation,
        targetType: binding.targetType,
        targetId: binding.targetId,
        targetVersion: binding.targetVersion,
      },
      bodyText,
    )
      .then(({ challenge, payloadHash }) => {
        if (cancelled) {
          /*
           * The challenge outlived its intent. It is left to expire at the backend
           * rather than verified: there is no cancel endpoint, and calling verify on
           * a challenge nobody is waiting for would be a token minted for a dropped
           * intent. Nothing is submitted.
           */
          return;
        }
        setChallengeId(challenge.challengeId);
        setExpiresAt(challenge.challengeExpiresAt);
        setDigest(payloadHash);
        // Recorded with the digest the BACKEND computed, so the guard compares
        // against the bytes actually bound rather than the ones we hoped for.
        started.current = {
          challengeId: challenge.challengeId,
          operation: binding.operation,
          targetId: binding.targetId,
          targetVersion: binding.targetVersion,
          bodyDigest: payloadHash,
          action,
        };
        setStage("code");
      })
      .catch((thrown: unknown) => {
        if (cancelled) return;
        setError(thrown instanceof A2ApiError ? thrown.view.message : "Re-authentication could not be started.");
        setStage("error");
      });

    return () => {
      cancelled = true;
      stale.current = true;
      // Void every pending attempt inside this instance, in the SHARED registry.
      DIALOG_SCOPE.current = closeInstance(DIALOG_SCOPE.current, opened.instance);
      // CLOSING or unmounting: the intent is gone. `mayAuthorize` reports CLOSED,
      // which is the truthful reason for a dialog the operator dismissed.
      if (lifecycle.current === "UNCHANGED") lifecycle.current = open ? "CLOSED" : "UNMOUNTED";
    };
  }, [open, binding, bodyText, action, selectedId, selectedVersion]);

  if (!open) return null;

  const submit = async () => {
    if (!challengeId || !/^\d{6}$/.test(code)) return;
    /*
     * §5: A DIALOG THAT HAS BEEN INVALIDATED MAY NOT VERIFY.
     *
     * If the effect re-ran (target, body, action or version changed) or the dialog
     * was closed, `stale.current` is true and this returns without touching the
     * network. Without this, a code typed into a dialog whose target had since
     * changed would mint a token against the OLD challenge and hand it to a caller
     * holding the NEW body — the exact "authorise one thing, submit another" fault
     * the payload hash exists to prevent.
     */
    /*
     * THE SHARED RACE GUARD (§5).
     *
     * `mayAuthorize` is the SAME function `tests/a2/a3-race.behavior.mjs` drives
     * through all eight invalidation conditions, so the protection is executed by the
     * test rather than described by it. It compares the challenge this dialog started
     * against the intent as it stands NOW — lifecycle first, then challenge, then
     * operation/action/target/version/digest.
     */
    const startedIntent: StepUpIntent | null = started.current;
    const currentIntent: StepUpIntent | null = startedIntent && binding
      ? {
          challengeId: challengeId,
          operation: binding.operation,
          targetId: binding.targetId,
          targetVersion: binding.targetVersion,
          bodyDigest: digest ?? startedIntent.bodyDigest,
          action,
        }
      : null;
    if (!startedIntent || !currentIntent) {
      setStage("error");
      setError("This action could not be verified. Nothing was submitted. Reopen the action.");
      return;
    }
    const verdict = mayAuthorize(startedIntent, currentIntent, lifecycle.current);
    if (!verdict.ok) {
      setStage("error");
      setError(verdict.message);
      return;
    }
    setStage("verifying");
    setError(null);
    const verifyingId = challengeId;

    /*
     * REGISTER THIS ATTEMPT before the call, so a second attempt inside the same dialog
     * supersedes it. Without this, an operator who mistyped a code and retried could have
     * the FIRST attempt's response authorise the second attempt's intent.
     */
    const registered = startAttempt(DIALOG_SCOPE.current, instance.current, DIALOG_CLOCK);
    DIALOG_SCOPE.current = registered.state;
    attempt.current = registered.attempt;
    const myInstance = instance.current;
    const myAttempt = registered.attempt;

    try {
      const token = await verifyStepUp(verifyingId, code);
      /*
       * THE SECOND GATE. The intent can change during the network round trip, so the
       * token is re-checked against it before it is handed anywhere. A token minted
       * for intent A must never reach a request for intent B.
       */
      /*
       * ── THE COMBINED GATE (Round 5, item 1) ───────────────────────────────
       *
       * Two independent questions, both of which must pass:
       *
       *   WHICH DIALOG — `maySettle` checks that this response still owns its instance and
       *      attempt. This is the check that the brief's sequence defeats: dialog A
       *      cancelled, dialog B open, A's response released. B's instance is active and
       *      A's is not, so A's answer is discarded even when its intent matches B's
       *      exactly.
       *
       *   WHICH INTENT — `maySubmit` from `a3-race.ts`, unchanged.
       *
       * A discarded response yields NO authorization callback and NO mutation request,
       * because this function is the only path to `onAuthorized`.
       */
      const intentVerdict = maySubmit(
        startedIntent,
        {
          challengeId: verifyingId,
          operation: binding?.operation ?? "",
          targetId: binding?.targetId ?? "",
          targetVersion: binding?.targetVersion ?? -1,
          bodyDigest: digest ?? startedIntent.bodyDigest,
          action,
        },
        lifecycle.current,
      )
        ? ({ ok: true } as const)
        : ({ ok: false, message: "The action this verification was started for is no longer the current one. Nothing was submitted." } as const);

      const settled = maySettle({
        scope: DIALOG_SCOPE.current,
        instance: myInstance,
        attempt: myAttempt,
        intentVerdict,
      });
      if (!settled.ok) {
        /*
         * ── A STALE ANSWER IS DISCARDED ENTIRELY (Round 6, item 2) ────────────────
         *
         * This branch used to write `stage: "error"` and `error: settled.message`. That was
         * wrong, and the failure was the same class as the one the success path avoids:
         *
         *   Cancel A. Open B in the SAME component — so React reuses this state, not a
         *   fresh one. A's `verifyStepUp` resolves late. `maySettle` correctly refuses
         *   ownership, and then the refusal itself repainted B's dialog as an error about
         *   an action B never submitted.
         *
         * The verdict's message is written for the operator who is still looking at A. B's
         * operator never saw A, did not cancel anything, and cannot act on "you cancelled
         * this". So a stale answer now touches NO state at all: not `stage`, not `error`,
         * not `code`. The dialog keeps exactly what its owner put there.
         *
         * Nothing is lost: the response was not this instance's result, so there is nothing
         * to report to this instance. If the operator who cancelled A needs to know, they
         * will re-read the record — which is what an unsubmitted action requires anyway.
         */
        return;
      }
      // The token exists only in this call stack from here on.
      if (digest) onAuthorized({ stepUpToken: token, payloadHash: digest });
    } catch (thrown) {
      /*
       * ── AND THE FAILURE PATH NEEDS THE SAME GATE (D-R6-01) ────────────────────
       *
       * A rejection is still a RESPONSE. It arrives asynchronously, it carries no identity
       * of its own, and without a gate it lands in whatever dialog happens to be mounted
       * when it settles. That is the more damaging of the two paths, because a stale
       * failure is indistinguishable to the operator from a real one: B's dialog would
       * clear the code they had typed and show A's error text, and they would conclude
       * their own code was wrong.
       *
       * `ownsResponse` — not `maySettle` — is the right gate here. The intent half of
       * `maySettle` asks "is this still the current action", but a failure has already
       * committed nothing, so intent agreement is irrelevant: all that matters is whether
       * this call stack still owns the dialog it started in. If it does not, the failure
       * is discarded as silently as a stale success.
       */
      const ownership = ownsResponse(DIALOG_SCOPE.current, myInstance, myAttempt);
      if (!ownership.owned) return;
      setError(thrown instanceof A2ApiError ? thrown.view.message : "That code could not be verified.");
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
            {consequence}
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

        {stage === "starting" && <State status="loading" message="Starting re-authentication…" />}

        {stage === "error" && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs font-bold text-red-800">
            {error}
          </div>
        )}

        {(stage === "code" || stage === "verifying") && (
          <>
            <div className="rounded-lg border border-star-200 bg-star-50 p-3">
              <p className="flex items-center gap-1.5 text-xs font-extrabold text-star-900">
                <ShieldCheck size={13} aria-hidden="true" /> Confirm this is the action you intend
              </p>
              <p className="mt-1 text-[11px] leading-4 text-star-muted">
                This authorisation is bound to the exact details above. If anything changes, it is discarded and must be
                started again.
              </p>
              {digest && (
                <p className="mt-2 break-all font-mono text-[10px] text-star-muted" title="SHA-256 of the exact request body">
                  payload {digest.slice(0, 16)}…{digest.slice(-8)}
                </p>
              )}
              {expiresAt && (
                <p className="mt-1 text-[10px] text-star-muted">Expires {new Date(expiresAt).toLocaleTimeString("en-NG")}</p>
              )}
            </div>

            <label className="block text-xs font-bold">
              Authenticator code
              <input
                className={input + " mt-1 tracking-[0.4em]"}
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                inputMode="numeric"
                autoComplete="one-time-code"
                aria-label="Six-digit authenticator code"
                maxLength={6}
                autoFocus
              />
            </label>

            {error && <p role="alert" className="text-xs font-bold text-red-800">{error}</p>}

            <div className="flex justify-end gap-2">
              <button type="button" className={secondary} onClick={onCancel}>
                Cancel
              </button>
              <button
                type="button"
                className={button}
                onClick={submit}
                disabled={!/^\d{6}$/.test(code) || stage === "verifying"}
              >
                {stage === "verifying" ? <LoaderCircle size={15} className="animate-spin" /> : null}
                Authorise and submit
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
