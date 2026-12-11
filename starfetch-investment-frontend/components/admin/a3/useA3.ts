"use client";

/**
 * A3 DATA HOOKS — reads with the three properties a filtered list needs and a bare
 * `useEffect` does not have.
 *
 *  1. **Stale-response protection.** `useA3List` and `useA3Resource` key their state
 *     on a request token that includes the path, the query and a revision counter.
 *     A response whose token is no longer current is DISCARDED rather than written
 *     into the panel — so typing a new search while the previous one is in flight
 *     cannot leave the older results on screen under the newer query.
 *
 *  2. **Cancellation.** Every request takes an `AbortController` signal, aborted on
 *     unmount and on the next keystroke. `useA3Search` debounces by a fixed delay and
 *     cancels the pending request when the term changes, so a six-character search
 *     does not send six requests.
 *
 *  3. **A retry that is a real retry.** `retry()` bumps the revision, which re-runs
 *     the effect with the SAME parameters. Nothing here retries automatically: the
 *     brief forbids auto-retrying a read that failed with a contract error, and
 *     forbids any automatic retry of a mutation at all.
 *
 * The error type is `A2ErrorView` — the one classifier — so a 403, a 503 and a 422
 * reach the component with the same `kind` vocabulary the A2 screens use.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { readOne, readPage, a3ErrorView } from "@/lib/admin-api/a3-client";
import type { A2ErrorView } from "@/lib/admin-api/a2-errors";
import type { PageMeta } from "@/lib/admin-api/contracts";

type Status = "loading" | "ready" | "error";

/** A single A3 resource. `path === null` means "do not fetch yet" (nothing selected). */
export function useA3Resource<T>(path: string | null, revision = 0) {
  const [state, setState] = useState<{ key: string; status: Status; value?: T; error?: A2ErrorView }>({
    key: "",
    status: "loading",
  });
  const [refresh, setRefresh] = useState(0);
  const requestKey = `${path ?? ""}#${revision}:${refresh}`;

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setState({ key: requestKey, status: "loading" });
    readOne<T>(path, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setState({ key: requestKey, status: "ready", value });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if ((error as Error)?.name === "AbortError") return;
        setState({ key: requestKey, status: "error", error: a3ErrorView(error) });
      });
    return () => controller.abort();
  }, [path, requestKey]);

  const settled = state.key === requestKey ? state : { key: requestKey, status: "loading" as Status };
  return { ...settled, retry: useCallback(() => setRefresh((n) => n + 1), []) };
}

/**
 * A paged A3 list, adapted to `PageMeta`.
 *
 * `query` is serialised into the request key, so changing a filter starts a new
 * request and discards any older in-flight response for it. Empty values are
 * dropped by the client, so `{ q: "" }` is the same request as `{}` — which matters
 * because the backend rejects a 1-character `q` and the UI must not send one when
 * the box is empty.
 */
export function useA3List<T>(
  path: string,
  query: Record<string, string | number | undefined>,
  revision = 0,
  enabled = true,
) {
  type Result = { key: string; status: Status; items: T[]; meta: PageMeta; error?: A2ErrorView };
  const emptyMeta: PageMeta = { page: 1, pageSize: 25, total: 0, totalPages: 1 };
  const [state, setState] = useState<Result>({ key: "", status: "loading", items: [], meta: emptyMeta });
  const [refresh, setRefresh] = useState(0);
  const key = JSON.stringify(query);
  const requestKey = `${path}?${key}#${revision}:${refresh}`;

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setState({ key: requestKey, status: "loading", items: [], meta: emptyMeta });
    readPage<T>(path, JSON.parse(key) as Record<string, string | number | undefined>, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setState({ key: requestKey, status: "ready", items: page.items, meta: page.meta });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if ((error as Error)?.name === "AbortError") return;
        setState({ key: requestKey, status: "error", items: [], meta: emptyMeta, error: a3ErrorView(error) });
      });
    return () => controller.abort();
  }, [path, key, requestKey, enabled]);

  const settled = state.key === requestKey ? state : { key: requestKey, status: "loading" as Status, items: [] as T[], meta: emptyMeta };
  return { ...settled, retry: useCallback(() => setRefresh((n) => n + 1), []) };
}

/**
 * A debounced search term.
 *
 * Returns the term that SHOULD be sent, not what is in the box. A term below the
 * backend's two-character minimum is returned as `""` — and `""` is dropped from the
 * query — so the list shows everything rather than sending a request the backend
 * answers with 400.
 */
export function useA3Search(minLength: number, delayMs = 300) {
  const [raw, setRaw] = useState("");
  const [term, setTerm] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const trimmed = raw.trim();
      setTerm(trimmed.length >= minLength ? trimmed : "");
    }, delayMs);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [raw, minLength, delayMs]);

  return { raw, setRaw, term };
}

/**
 * The mutation lifecycle for one A3 write, so every A3 dialog reports the same facts
 * and none of them invents an extra one.
 *
 * `phase`:
 *   idle       — nothing attempted.
 *   submitting — a request is in flight and OWNS the console. Nothing else may send.
 *   submitted  — the backend answered 202. NOTHING HAS CHANGED YET: the caller must
 *                refetch and let the record show PENDING_APPROVAL.
 *   applied    — the backend answered 200 (bank verification only). The record HAS
 *                changed, and the caller refetches to show the new state.
 *   uncertain  — the outcome is unknown (504 / dropped connection). The idempotency
 *                key is HELD, so a retry cannot duplicate, and the operator must
 *                reconcile before repeating.
 *   failed     — a definitively refused request; `error` explains why.
 *
 * WHAT CHANGED IN ROUND 4, AND WHY
 * --------------------------------
 *  1. **Duplicate submission is now refused SYNCHRONOUSLY, from a ref.** Round 3
 *     relied on `phase === "submitting"` disabling the button, which is React state:
 *     it does not apply until the next render, so a second click in that window sent a
 *     second request. `a3-submission-guard.ts` holds an `inFlight` ticket in a ref and
 *     `run` consults it before any async work. Two clicks 20ms apart now produce ONE
 *     request, provable by request count.
 *
 *  2. **A response settles only the submission that produced it.** Every attempt takes
 *     a ticket with a unique owner number. A response whose ticket is no longer the
 *     in-flight one — because it was abandoned, cancelled, or superseded by a newer
 *     submission — is DISCARDED: no state change, no ledger settle, no error banner.
 *     Round 3 settled whatever the ledger held at the moment the promise resolved,
 *     which let a late response from record A settle a fresh intent for record B.
 *
 *  3. **Cancellation invalidates the ticket but KEEPS the key.** A cancelled or closed
 *     dialog may already have sent its request. Dropping the key would let the next
 *     attempt be a second, distinct request for something that may have been applied.
 *
 *  4. **No automatic resubmission, no automatic step-up, no automatic approval.** There
 *     is no timer, no retry loop and no code path here that sends a request the operator
 *     did not just authorise. An uncertain outcome surfaces `needsReconciliation` and
 *     stops.
 */
import {
  IDLE_LEDGER,
  NETWORK_FAILURE_OUTCOME,
  claimKey,
  hasUnresolvedIntent,
  outcomeForStatus,
  settleKey,
  type IntentFingerprint,
  type LedgerState,
} from "@/lib/admin-api/a3-intent-ledger";
import {
  IDLE_GUARD,
  abandonSubmission,
  beginSubmission,
  endSubmission,
  needsReconciliation as guardNeedsReconciliation,
  ownsResponse,
  type GuardState,
} from "@/lib/admin-api/a3-submission-guard";
import { newIdempotencyKey } from "@/lib/admin-api/a3-client";
import type { ResponseVerdict } from "@/lib/admin-api/a3-response-validation";

export type MutationPhase = "idle" | "submitting" | "submitted" | "applied" | "uncertain" | "failed";

export function useA3Mutation() {
  const [phase, setPhase] = useState<MutationPhase>("idle");
  const [error, setError] = useState<A2ErrorView | null>(null);
  const mounted = useRef(true);

  /*
   * THE LEDGER AND THE GUARD, BOTH IN REFS.
   *
   * A ref, not state, for the same reason in both cases: they are consulted inside an
   * async submit handler and must reflect the CURRENT hold and the CURRENT in-flight
   * ticket, not the values as of the last render. Putting either in state is what
   * produced the Round 3 double-submission window.
   */
  const ledger = useRef<LedgerState>(IDLE_LEDGER);
  const guard = useRef<GuardState>(IDLE_GUARD);

  /**
   * WHY the last 2xx was not accepted, so the Reconcile panel can say something more
   * useful than "unknown". Cleared on every new submission.
   */
  const lastProblem = useRef<ResponseVerdict | null>(null);

  /*
   * The component's identity in a ref is not enough on its own — a remount creates a
   * fresh hook and a fresh guard, which is correct: an unmounted component can no
   * longer receive a submission, and it must not settle one.
   */
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Invalidate any in-flight ticket. The request may still arrive; it will be
      // discarded because this hook no longer owns it. The ledger key is deliberately
      // NOT released — see the note in `abandonSubmission`.
      guard.current = abandonSubmission(guard.current);
    };
  }, []);

  const reset = useCallback(() => {
    setPhase("idle");
    setError(null);
    /*
     * `reset` CLEARS THE PHASE, NOT THE LEDGER, AND NOT AN IN-FLIGHT REQUEST.
     *
     * An unresolved intent must survive the operator closing and reopening the form,
     * otherwise closing the dialog would be a way to obtain a fresh key for a request
     * that may already have been applied. A reset while a request is in flight leaves
     * that ticket owning the console, so the reopened form cannot start a second one.
     */
  }, []);

  /** Abandon the in-flight submission. Called on cancel and on closing the dialog. */
  const cancel = useCallback(() => {
    guard.current = abandonSubmission(guard.current);
    setPhase("idle");
    setError(null);
  }, []);

  /**
   * Run one mutation under the ledger AND the guard.
   *
   * `submit` receives the key it MUST send, so the header key is always the key the
   * ledger holds. A caller cannot pass its own, and cannot choose to resend.
   *
   * Returns null when the submission was SUPPRESSED because one was already in flight.
   * A caller must treat null as "nothing was sent" and do nothing — in particular it
   * must not refetch, because there is no new state to fetch.
   */
  const run = useCallback(
    async (
      intent: IntentFingerprint,
      submit: (idempotencyKey: string) => Promise<{ status: number; data?: unknown }>,
      /**
       * ── ROUND 5, ITEM 2: WAS THE 2xx ACTUALLY THE ANSWER? ──────────────
       *
       * Optional so every existing caller keeps working, but the five maker requests and
       * the direct verification all supply one. It receives the status and the response
       * body and returns a verdict; a refusal is treated exactly like an uncertain
       * outcome.
       *
       * Why here rather than in each component: this is the ONE place that decides what
       * an outcome means, and the operator-facing consequence ("we do not know") has to
       * be identical wherever it arises. A component that judged its own response could
       * disagree with this hook about the same 202 — which is precisely the two-classifier
       * fault that lost an idempotency key in Round 3.
       */
      validate?: (status: number, data: unknown) => ResponseVerdict,
    ): Promise<{ key: string; isRetry: boolean } | null> => {
      /*
       * ── GATE 1: SYNCHRONOUS IN-FLIGHT REFUSAL ────────────────────────────
       * Read from the ref, before any setState and before any await. This is the line
       * that makes a duplicate click a no-op instead of a second request.
       */
      if (guard.current.inFlight) {
        return null;
      }

      const claim = claimKey(ledger.current, intent, newIdempotencyKey);
      if (!claim.ok) {
        // Unreachable with the current rules, but the type allows it, so it is handled
        // rather than asserted away: no key means nothing is sent.
        setPhase("failed");
        setError({ code: "INTENT_REFUSED", message: claim.reason, kind: "terminal" } as A2ErrorView);
        return null;
      }
      ledger.current = claim.state;

      const begun = beginSubmission(guard.current, claim.key, intent, claim.isRetry);
      if (!begun.ok) {
        /*
         * Race: something took the guard between the check above and here. This cannot
         * happen with a synchronous handler, but the guard is the authority and its
         * refusal wins. Nothing is sent; the held key stays held for the real sender.
         */
        guard.current = begun.state;
        return null;
      }
      guard.current = begun.state;
      const ticket = begun.ticket;

      setPhase("submitting");
      setError(null);
      lastProblem.current = null;

      try {
        const result = await submit(claim.key);

        /*
         * ── GATE 2: OWNERSHIP OF THE RESPONSE ──────────────────────────────
         * If this ticket is no longer the in-flight one, the operator cancelled, closed
         * the dialog, navigated, or started a newer submission. The response belongs to
         * an abandoned attempt: discard it. Do NOT settle the ledger (it may hold a
         * NEWER intent), do NOT setPhase, do NOT surface an error.
         */
        if (!mounted.current || !ownsResponse(guard.current, ticket)) {
          return { key: claim.key, isRetry: claim.isRetry };
        }

        /*
         * ── THE RESPONSE IS READ, NOT ASSUMED ─────────────────────────────
         *
         * A 2xx says the request was ACCEPTED. It does not say the answer identifies what
         * happened. Round 4 set the phase from the status alone, so a 202 with an empty
         * `data: {}` produced "Submitted for approval." and an approval reference of
         * `undefined`; a 202 carrying another action's ApprovalRequest produced the same
         * confident message about the wrong record.
         *
         * A verdict of `ok: false` is NOT a failure — something was sent and the answer
         * does not establish what. It is UNCERTAIN, and it settles the ledger the same way
         * a dropped connection does, so the key is retained and no resubmission is offered.
         */
        const verdict = validate ? validate(result.status, (result as { data?: unknown }).data) : ({ ok: true } as const);
        if (!verdict.ok) {
          lastProblem.current = verdict;
          ledger.current = settleKey(ledger.current, NETWORK_FAILURE_OUTCOME);
          guard.current = endSubmission(guard.current, ticket);
          setError({
            code: "UNCONFIRMED_RESPONSE",
            message:
              "The request was accepted, but the answer did not confirm what happened. Reload the record and check " +
              "before doing anything else. Nothing has been resubmitted.",
            kind: "unknown",
            httpStatus: result.status,
          } as A2ErrorView);
          setPhase("uncertain");
          return { key: claim.key, isRetry: claim.isRetry };
        }

        ledger.current = settleKey(ledger.current, outcomeForStatus(result.status));
        guard.current = endSubmission(guard.current, ticket);

        // 202 and 200 mean genuinely different things and are never collapsed:
        // 202 is "submitted for approval", 200 is "it happened".
        setPhase(result.status === 202 ? "submitted" : "applied");
        return { key: claim.key, isRetry: claim.isRetry };
      } catch (thrown) {
        /*
         * A THROWN ERROR IS NOT AUTOMATICALLY A FAILURE, and it is also not
         * automatically ours to report.
         */
        if (!mounted.current || !ownsResponse(guard.current, ticket)) {
          return { key: claim.key, isRetry: claim.isRetry };
        }

        /*
         * ── ONE CLASSIFIER FOR "DID THIS DEFINITELY NOT HAPPEN?" ────────────
         *
         * Round 3 decided uncertainty here from the ERROR VIEW's `kind`:
         *
         *     const uncertain = view.kind === "retry-later" || view.kind === "rate-limited";
         *
         * That silently contradicted the ledger's own `outcomeForStatus`, which classifies
         * a 409 as `uncertain` because the contract uses it for RESOURCE_VERSION_STALE,
         * APPROVAL_EXPIRED and IDEMPOTENCY_KEY_REUSED — all of which may mean the request
         * was seen. `classifyA2Error` maps RESOURCE_VERSION_STALE to kind `conflict`, so
         * the hook treated a 409 as a DEFINITIVE failure, RELEASED the key, and let the
         * next attempt be a brand-new request for an operation that may already have been
         * applied. Two classifiers disagreeing is exactly how a key gets lost.
         *
         * The HTTP status is now the single source of truth, via the same function the
         * success path uses. A network failure has no status (`undefined`), which
         * `outcomeForStatus` classifies as uncertain — the correct reading of a request
         * written to a socket whose fate is unknown.
         */
        const view = a3ErrorView(thrown);
        const outcome = outcomeForStatus(view.httpStatus ?? 0);
        const uncertain = outcome === "uncertain";
        ledger.current = settleKey(ledger.current, uncertain ? NETWORK_FAILURE_OUTCOME : outcome);
        guard.current = endSubmission(guard.current, ticket);
        setError(view);
        setPhase(uncertain ? "uncertain" : "failed");
        return { key: claim.key, isRetry: claim.isRetry };
      }
    },
    [],
  );

  /** Whether an earlier attempt for this record is unresolved. Drives the UI warning. */
  const unresolved = useCallback(() => hasUnresolvedIntent(ledger.current), []);

  /** Whether the operator must reconcile before repeating the operation. */
  const needsReconciliation = useCallback(
    () => guardNeedsReconciliation(phase, hasUnresolvedIntent(ledger.current)),
    [phase],
  );

  /** True while a submission owns the console. Derived from state for RENDERING only. */
  const busy = phase === "submitting";

  /*
   * `problem` is exposed so the reconciliation panel can name the specific reason the
   * answer was not accepted — "the approval was for ACCOUNT_SUSPEND, not the action you
   * requested" is actionable; "unknown" is not.
   */
  return { phase, error, run, reset, cancel, unresolved, needsReconciliation, busy, problem: lastProblem.current };
}
