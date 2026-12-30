"use client";
import {a89CheckerIntent} from "@/lib/admin-api/a89-checker-policy";
import {A89ApprovalReview} from "@/components/admin/a89/ApprovalReview";
import {isA89ApprovalAction} from "@/lib/admin-api/a89-step-up-policy";
import {isA7ApprovalAction,A7_APPROVAL_POLICIES} from "@/lib/admin-api/a7-approval-metadata";
import {a7CheckerIntent} from "@/lib/admin-api/a7-checker-policy";
import {isWhtAction} from "@/lib/admin-api/wht-070-contract";
import {whtRequiresIndependentVerification070,hasIndependentWhtVerification070} from "@/lib/admin-api/wht-change-policy-070";

/**
 * APPROVAL CENTER — live, against the 30-operation A2 contract.
 *
 * WHAT MAKES THIS SCREEN CORRECT
 * ------------------------------
 *  1. **Decisions are driven by `viewer.canApprove` / `canReject` / `canCancel`,
 *     never by the operator's own permissions.** The backend refuses a
 *     self-approval and an affected-party approval AND audits the attempt, so a
 *     button that could only produce a 403 is not rendered at all. When it is
 *     withheld, `blockedReason` explains why in the handoff's own words.
 *  2. **The independent authorization is never rendered as a decision.** A
 *     request with `decisionMode: INDEPENDENT_AUTHORIZATION` is already
 *     `APPROVED` and executed: the panel says **"Independently authorized by
 *     <authorizer>"**, shows `checker: null` as "No checker (independent
 *     authorization)", and offers NO approve, reject or cancel button — there is
 *     nothing left to decide, and the person is not a second approver.
 *  3. **Cancel is the corrected contract.** CSRF + `If-Match` only: no step-up
 *     dialog, no idempotency key. Because the backend implements no idempotent
 *     replay, the button is disabled while a cancel is in flight (a second click
 *     would be a second request), and an uncertain network outcome tells the
 *     operator to reload and CHECK rather than to retry.
 *  4. **`STALE` is not a decision.** A stale request offers "create a new
 *     request" and no approve button: the contract closes it as STALE and a retry
 *     of the old request can only fail again.
 *  5. **The emergency cool-off is shown as a countdown**, from
 *     `authorityNotBefore`, so a disabled Approve has a visible reason.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Clock, RefreshCw, ShieldCheck } from "lucide-react";
import { button, secondary, input, Card, Th, Td, Modal, FieldGrid, SubTabs, TabPanel, StatusPill } from "@/components/admin/prepared/UI";
import {
  A2ErrorNotice,
  A2Section,
  ApprovalStatusPill,
  CapabilityUnavailable,
  DecisionModePill,
  SkeletonRows,
  StepUpDialog,
  SuccessNotice,
  useIdempotency,
} from "./A2UI";
import { send, A2ApiError } from "@/lib/admin-api/a2-client";
import { classifyA2Error, blockedIntentView, type A2ErrorView } from "@/lib/admin-api/a2-errors";
import { serializeA2Body, approveRequiresIdentity } from "@/lib/admin-api/a2-body-shared";
import type { ApprovalPage, ApprovalView } from "@/lib/admin-api/a2-contracts";
import { validateApproval, validatePage } from "@/lib/admin-api/a2-validate";
import { formatMinor } from "@/lib/admin-api/a45-money";
import { approvalAuthorization, matchesDecisionActor, singleActorDecisionConfirmed } from "@/lib/admin-api/approval-authorization";
import { checkApproved, checkRejected, checkCancelled } from "@/lib/admin-api/a2-mutation-results";
import { reconcileUncertain, decisionAfterReconcile, cancellationAfterReconcile } from "@/lib/admin-api/a2-uncertainty";
import type { Reservation } from "@/lib/admin-api/a2-intent-adapter";
import { APPROVAL_STATUSES, DECISION_MODES } from "@/lib/admin-api/a2-enums";
import {
  ALL_APPROVAL_ACTIONS,
  approvalActionLabel as legacyActionLabel,
  targetTypeLabel,
} from "@/lib/admin-api/a3-enums";

import {approvalNames,labels,isFinancialApproval,financialDecision,financialCancel,resourceLink,proposalUI} from "@/lib/admin-api/a45-policy";
import {MoneyFlowVerification051} from "./MoneyFlowVerification051";
import {THREE_PERSON,hasIndependentVerification051} from "@/lib/admin-api/money-flow-051-policy";
import {A45_PATH,readA45One} from "@/lib/admin-api/a45-client";
import {useA45Resource} from "@/components/admin/a4/useA45";
import {useProposalScope} from "@/components/admin/a4/A45Actions";
import {useViewerActor,useViewerPermissions} from "@/components/admin/live/ViewerPermissions";
const approvalActionLabel=(key:string)=>isFinancialApproval(key)?labels[key]:legacyActionLabel(key);

/** The handoff's blockedReason copy, verbatim. */
function blockedCopy(reason: string | null | undefined, requiredPermission?: string): string {
  switch (reason) {
    case "INDEPENDENT_ACTOR_REQUIRED": return "A different authorised checker must approve. An eligible independent checker may reject.";
    case "SUPER_ADMIN_SINGLE_ACTOR_REQUIRED": return "Only the eligible Super Admin who made this request can decide it.";
    case "SELF_APPROVAL": return "You made this request";
    case "AFFECTED_PARTY": return "This request concerns you";
    case "MISSING_PERMISSION": return `Needs ${requiredPermission ?? "a permission you do not hold"}`;
    case "NOT_PENDING": return "This request is no longer pending";
    case "EMERGENCY_AUTHORITY_REQUIRED": return "Approved by an independent recovery authority outside the portal";
    case "ROLE_CO_BENEFICIARY": return "You hold this role; another approver is needed";
    default: return "You cannot decide this request";
  }
}

export function ApprovalCenterLive({ actorStaffId, isolatedApprovalHarness=false }: { actorStaffId: string; isolatedApprovalHarness?: boolean }) {
  const permissions = useViewerPermissions();
  const [tab, setTab] = useState("pending");
  const [status, setStatus] = useState("");
  const [action, setAction] = useState("");
  const [mine, setMine] = useState("");
  const [decisionMode, setDecisionMode] = useState("");
  /**
   * THE TARGET-STAFF FILTER (`targetStaffId`).
   *
   * The contract documents `targetStaffId` on `GET /approvals`; round 2 never sent it,
   * so "which requests concern this person?" could only be answered by reading every
   * row. It is a text field rather than a picker because the value is a staff uuid
   * and a picker would need its own paginated loader — more moving parts than the
   * filter is worth, and a uuid pasted from the staff record is unambiguous.
   *
   * Changing it RESETS the page (see `setPage(1)` in the handler below). Filtering
   * without resetting leaves the operator on page 4 of a result set that now has one
   * page, which reads as an empty queue.
   */
  const [targetStaffId, setTargetStaffId] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);

  const [data, setData] = useState<ApprovalPage | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "error" | "unavailable">("loading");
  const [error, setError] = useState<A2ErrorView | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ApprovalView | null>(null);
  const [detailState, setDetailState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [detailError, setDetailError] = useState<A2ErrorView | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<A2ErrorView | null>(null);

  const [decide, setDecide] = useState<{ kind: "approve" | "reject" } | null>(null);
  /**
   * A DECISION WHOSE OUTCOME COULD NOT BE OBSERVED.
   *
   * Kept separately from `actionError` so the banner can say something different
   * from "that failed": it must say "we do not know whether that was applied", and
   * the Approve/Reject buttons stay withheld until the refetched record answers.
   * This mirrors the cancellation banner and exists for the same reason.
   */
  /**
   * RETAINED PER APPROVAL IDENTIFIER, NOT AS ONE BOOLEAN.
   *
   * A single boolean applied to whichever approval happened to be on screen. Two
   * consequences, both wrong: marking A uncertain also blocked B, and clearing it
   * while looking at B cleared A's restriction without anything having established
   * A's outcome. The restriction belongs to the approval whose decision went
   * unobserved, so it is stored against that id.
   *
   * The `decisionUncertain` value the panel renders is derived from this set for the
   * CURRENT selection, so switching records shows each record's own truth.
   */
  const [uncertainDecisions, setUncertainDecisions] = useState<Set<string>>(() => new Set());
  const [decisionReloading, setDecisionReloading] = useState(false);
  const [decisionReloadError, setDecisionReloadError] = useState<A2ErrorView | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState<A2ErrorView | null>(null);
  /**
   * CANCELLATION, AFTER AN OUTCOME WE COULD NOT OBSERVE.
   *
   * A cancel carries no idempotency key, so if the response never arrives the
   * request may or may not have been applied. Resending would be a second state
   * change on a request whose first attempt is unaccounted for. The rule is
   * therefore: on an UNCERTAIN failure, stop offering the action, refetch the
   * approval, adopt the backend's version/etag/status, and re-permit the button
   * only if the backend still says PENDING.
   */

  /**
   * CANCELLATION UNCERTAINTY, TRACKED AGAINST THE EXACT APPROVAL.
   *
   * A single boolean applied to whichever record was on screen: marking A uncertain
   * also blocked B, and clearing it while looking at B cleared A's restriction without
   * anything having established A's outcome. The flag the panel renders is derived
   * from this set for the CURRENT selection.
   */
  const [uncertainCancels, setUncertainCancels] = useState<Set<string>>(() => new Set());
  const markCancelUncertain = useCallback((approvalId: string, uncertain: boolean) => {
    setUncertainCancels((current) => {
      const next = new Set(current);
      if (uncertain) next.add(approvalId);
      else next.delete(approvalId);
      return next;
    });
  }, []);
  /** Whether the CURRENTLY SELECTED approval still owes a cancellation reconciliation. */
  const cancelUncertainForSelected = selectedId ? uncertainCancels.has(selectedId) : false;
  /** True while a post-uncertainty reload is in flight, so the button cannot be re-pressed. */
  const [cancelReloading, setCancelReloading] = useState(false);
  const idempotency = useIdempotency();

  /**
   * THE CURRENT SELECTION, READABLE FROM AN ASYNC CALLBACK.
   *
   * `reloadAfterUncertain` captures `selectedId` when it starts, but a `useCallback`
   * closes over the value from the render that created it. Comparing a captured id
   * against a captured id always succeeds. This ref is the live value, so a late
   * response can actually be detected as superseded.
   */
  const selectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  /** Whether the CURRENTLY SELECTED approval still owes a decision reconciliation. */
  const decisionUncertain = selectedId ? uncertainDecisions.has(selectedId) : false;

  /** Mark or clear the restriction for one approval, leaving every other entry alone. */
  const markDecisionUncertain = useCallback((approvalId: string, uncertain: boolean) => {
    setUncertainDecisions((current) => {
      const next = new Set(current);
      if (uncertain) next.add(approvalId);
      else next.delete(approvalId);
      return next;
    });
  }, []);

  /**
   * DEEP LINK FROM THE STAFF RECORD.
   *
   * The staff record's "Open request" button navigates here with `?approval=<id>`, so
   * an operator who is told "there is a pending request" lands on that exact request
   * instead of hunting the queue. Read from `window.location` rather than
   * `useSearchParams()` because the latter requires a Suspense boundary around the
   * whole panel, and adding one would restructure a page that already works.
   *
   * The parameter is validated as a uuid. A crafted link must not be able to put an
   * arbitrary string into a request path.
   */
  useEffect(() => {
    if (typeof window === "undefined") return;
    const requested = new URLSearchParams(window.location.search).get("approval");
    if (!requested) return;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requested)) return;
    setSelectedId(requested);
  }, []);

  const listQuery = useMemo(
    () => ({
      status: status || (tab === "pending" ? "PENDING" : undefined),
      action: action || undefined,
      mine: mine || undefined,
      decisionMode: decisionMode || undefined,
      // Validated as a uuid before it is sent: a malformed value would be rejected by
      // the gateway anyway, and sending it would produce a confusing 400 instead of a
      // field-level message.
      targetStaffId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetStaffId.trim())
        ? targetStaffId.trim()
        : undefined,
      page,
      pageSize: 25,
    }),
    [status, action, mine, decisionMode, targetStaffId, page, tab],
  );

  useEffect(() => {
    let cancelled = false;
    setState("loading");
    send<unknown>({ method: "GET", path: "/approvals", query: listQuery })
      .then((r) => {
        if (cancelled) return;
        // VALIDATED. `viewer.canApprove` is what draws the Approve button, so an
        // unvalidated list is a list of decisions the UI cannot safely offer. A page
        // that fails validation is refused whole rather than shown in part.
        const checked = validatePage(r.data, validateApproval);
        if (!checked.ok) {
          setData(null);
          setError({ code: "INVALID_RESPONSE", message: "The approval queue could not be read safely. Reload to try again.", kind: "refetch" });
          setState("error");
          return;
        }
        setData(checked.value as unknown as ApprovalPage);
        setState("ready");
        setError(null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        const view = e instanceof A2ApiError ? e.view : classifyA2Error(0, null);
        setError(view);
        setState(view.kind === "feature-unavailable" ? "unavailable" : "error");
      });
    return () => { cancelled = true; };
  }, [listQuery, revision]);

  /**
   * DETAIL LOAD, WITH STALE-RESPONSE PROTECTION.
   *
   * Selecting a second approval while the first is still loading previously let the
   * first response win, so the panel could show approval A's details under approval
   * B's heading — and the Approve button would then act on whichever record was
   * rendered. A request token makes the superseded response a no-op.
   */
  const detailRequestRef = useRef(0);
  const loadDetail = useCallback((id: string) => {
    const token = ++detailRequestRef.current;
    setDetailState("loading");
    send<unknown>({ method: "GET", path: `/approvals/${id}` })
      .then((r) => {
        if (token !== detailRequestRef.current) return; // superseded
        const checked = validateApproval(r.data);
        if (!checked.ok || (isA89ApprovalAction(checked.ok ? checked.value.action : null) && checked.ok && checked.value.id !== id)) {
          setDetail(null);
          setDetailError({ code: "INVALID_RESPONSE", message: "This approval could not be read safely, so no decision can be offered. Reload it.", kind: "refetch" });
          setDetailState("error");
          return;
        }
        setDetail(checked.value as unknown as ApprovalView);
        setDetailState("ready");
        setDetailError(null);
      })
      .catch((e: unknown) => {
        if (token !== detailRequestRef.current) return; // superseded
        setDetailError(e instanceof A2ApiError ? e.view : classifyA2Error(0, null));
        setDetailState("error");
      });
  }, []);

  useEffect(() => {
    if (!selectedId) { setDetail(null); setDetailState("idle"); return; }
    loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const refreshAll = useCallback(() => {
    setRevision((n) => n + 1);
    if (selectedId) loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  /**
   * CANCEL.
   *
   * No step-up. No idempotency key. `If-Match` is the approval's own etag. The
   * button is disabled while `cancelBusy`, which is the only defence available
   * against a double submit — the backend has no replay to absorb one.
   */
  const submitCancel = async (reason: string) => {
    if (!detail) return;
    if (isFinancialApproval(detail.action) && (!proposalUI() || !financialCancel(detail, actorStaffId, permissions))) return;
    if (isA7ApprovalAction(detail.action) && !a7CheckerIntent(detail,"cancel",actorStaffId,[],detail.etag,"{}")) return;
    if (isA89ApprovalAction(detail.action) && (!isolatedApprovalHarness || !a89CheckerIntent(detail,"cancel",actorStaffId,permissions,detail.etag,"{}"))) return;
    // Second guard behind the disabled button: a dupe click cannot reach the wire,
    // and a cancellation whose outcome is still unknown must not be re-sent.
    if (cancelBusy || (selectedId ? uncertainCancels.has(selectedId) : false)) return;
    setCancelBusy(true);
    setCancelError(null);
    try {
      // `{}` when the operator typed nothing: the contract makes `reason` optional,
      // and an empty object is the shape the serialiser emits for "no reason".
      const bodyText = serializeA2Body("approvalCancel", reason.trim() ? { reason: reason.trim() } : {});
      const result = await send<unknown>({
        method: "POST",
        path: `/approvals/${detail.id}/cancel`,
        bodyText,
        ifMatch: detail.etag,
        // Deliberately NOT set: the contract omits Idempotency-Key on cancel.
      });
      /*
       * CANCELLED AND EXPIRED ARE DIFFERENT OUTCOMES, AND THE COPY MUST SAY WHICH.
       *
       * Round 4 collapsed both into "Request cancelled." — the same mistake Round 2 made
       * in `describeSettlement`. An EXPIRED request was NOT cancelled: it lapsed on its
       * own, possibly before the operator clicked. Telling them they cancelled it
       * misreports what the system did, and on a governance record that distinction
       * matters to whoever reviews the audit trail afterwards.
       *
       * `checkCancelled` also validates the HTTP 200, that the response is about THIS
       * approval, and that the action matches — three things Round 4 never checked.
       */
      const cancelled = checkCancelled(result.data, result.status, { approvalId: detail.id });
      if (cancelled.ok) {
        setDetail(result.data as ApprovalView);
        setCancelOpen(false);
        setNotice(
          cancelled.value.status === "CANCELLED"
            ? "Request cancelled."
            : "This request expired before it could be cancelled. It is no longer pending, so no action was needed.",
        );
        refreshAll();
        return;
      }
      /*
       * A MALFORMED *SUCCESSFUL* RESPONSE IS AN UNCERTAIN OUTCOME, NOT A NOTICE.
       *
       * A 2xx arrived, so the backend did accept the cancel request. But the body did
       * not prove what happened: wrong approval, wrong action, a status outside
       * CANCELLED/EXPIRED, or no status at all. `checkCancelled` refused it, which is
       * correct — and then this branch used to refetch and announce
       * "The request was updated" REGARDLESS of what the refetch returned.
       *
       * That is the same defect as the Round 6 decision handler: a claim made without
       * evidence. A malformed 2xx may well follow an EXECUTED cancellation, so the
       * affected approval must be marked UNCERTAIN BEFORE the refetch is attempted —
       * not after, and not only if the refetch happens to fail.
       */
      const targetId = detail.id;
      setCancelOpen(false);
      // ESTABLISH UNCERTAINTY FOR THIS EXACT APPROVAL, FIRST.
      markCancelUncertain(targetId, true);

      const refetched = await refetchDetailAfterUncertain(targetId);
      const outcome = reconcileUncertain({
        requestedId: targetId,
        selectedId: selectedIdRef.current,
        ok: refetched.ok,
        body: refetched.body,
      });

      // The operator is elsewhere now; nothing here may touch their view.
      if (outcome.reason === "superseded") return;

      const body = (refetched.body ?? null) as ApprovalView | null;
      const after = cancellationAfterReconcile(outcome, body?.viewer?.canCancel === true);

      if (after.status && after.status !== "PENDING") {
        // DEFINITIVE. The record's own answer settles it, so the block is lifted.
        markCancelUncertain(targetId, false);
        setNotice(`This request is now ${after.status.replace(/_/g, " ").toLowerCase()}.`);
      } else if (after.status === "PENDING" && after.reoffer && !isA7ApprovalAction(body?.action)) {
        // Authoritative PENDING: the cancellation demonstrably did not apply.
        markCancelUncertain(targetId, false);
        setNotice("This request is still pending — the cancellation was not applied. You can cancel it again.");
      } else {
        /*
         * UNRESOLVED — a failed refetch, a body about another approval, a malformed
         * body, or a still-pending record this viewer may no longer cancel. The block
         * STAYS, and the operator is told what is actually known. No "updated" notice
         * is shown, because nothing was established.
         */
        setCancelError({
          code: "CANCELLATION_UNCONFIRMED",
          message:
            outcome.message ??
            "The cancellation response did not confirm the request's state, and it could not be reloaded. Cancellation stays blocked until the request can be read.",
          kind: "retry-later",
        });
      }
      refreshAll();
    } catch (e: unknown) {
      const view = e instanceof A2ApiError ? e.view : classifyA2Error(0, null);
      setCancelError(view);

      /**
       * THREE ERROR FAMILIES, THREE DIFFERENT REMEDIES.
       *
       *  - `conflict` on 409 APPROVAL_NOT_PENDING: the request moved on. There is
       *    nothing to retry; the detail is refetched so the buttons reflect reality.
       *  - 409 RESOURCE_VERSION_STALE / 428 PRECONDITION_REQUIRED: the etag we sent
       *    was not the current one. Refetch and adopt; do NOT auto-retry, because
       *    silently retrying a stale-write with a fresh etag is exactly the
       *    "replace the version and resend" behaviour this integration forbids.
       *  - `retry-later` (network, 5xx): OUTCOME UNKNOWN — the dangerous one.
       */
      const notPending = view.code === "APPROVAL_NOT_PENDING";
      const staleEtag = view.code === "RESOURCE_VERSION_STALE" || view.code === "PRECONDITION_REQUIRED";
      const uncertain = view.kind === "retry-later";

      if (notPending || staleEtag || uncertain) {
        if (uncertain) markCancelUncertain(detail.id, true);
        const targetId = detail.id;
        const refetched = await refetchDetailAfterUncertain(targetId);
        /*
         * RECONCILE THROUGH THE SHARED RULES, NOT AN INLINE STATUS TEST.
         *
         * The old code asked only "is it still PENDING?". That question cannot tell a
         * failed refetch from an authoritative still-pending answer, and it read the
         * status of whatever body came back without checking the id. `reconcileUncertain`
         * distinguishes superseded / failed / wrong-id / malformed / pending / definitive,
         * and the cancel path may re-offer the button only on a definitive PENDING.
         */
        const outcome = reconcileUncertain({
          requestedId: targetId,
          selectedId: selectedIdRef.current,
          ok: refetched.ok,
          body: refetched.body,
        });
        const after = cancellationAfterReconcile(outcome, true);
        if (after.status && after.status !== "PENDING") {
          // The backend no longer considers it pending: the action is moot.
          setCancelOpen(false);
          markCancelUncertain(targetId, false);
          setCancelError(null);
          setNotice(`This request is now ${after.status.replace(/_/g, " ").toLowerCase()}.`);
        } else if (outcome.reason === "pending") {
          // Authoritative PENDING: the cancel demonstrably did not apply.
          setCancelOpen(false);
          markCancelUncertain(targetId, false);
          setCancelError(null);
          setNotice("This request is still pending — the cancellation was not applied.");
        } else if (outcome.message) {
          markCancelUncertain(targetId, true);
          setCancelError({ code: "RELOAD_FAILED", message: outcome.message, kind: "retry-later" });
        }
      }
    } finally {
      setCancelBusy(false);
    }
  };

  /**
   * Refetch one approval and adopt its version, etag and status.
   * Returns the refetched approval, or null if it could not be read — in which case
   * the uncertain state REMAINS, because an unreadable record is not evidence that
   * the cancel did not happen.
   */
  const refetchDetailAfterUncertain = useCallback(async (id: string): Promise<{ ok: boolean; body: unknown }> => {
    /*
     * THE REFETCH SHARES THE DETAIL GENERATION COUNTER.
     *
     * `loadDetail` already refuses a superseded response. This path needs the same
     * guard for a different reason: a reconciliation refetch for approval A can
     * resolve after the operator has opened approval B, and adopting its body would
     * put A's status under B's heading — and re-enable B's buttons on A's evidence.
     * Taking the token here makes the two paths mutually superseding.
     */
    const token = ++detailRequestRef.current;
    try {
      const r = await send<unknown>({ method: "GET", path: `/approvals/${id}` });
      if (token !== detailRequestRef.current) return { ok: false, body: null };
      const checked = validateApproval(r.data);
      if (!checked.ok) return { ok: false, body: r.data };
      const value = checked.value as unknown as ApprovalView;
      // A body about another approval is never adopted. `reconcileUncertain` reports
      // it as `wrong-id`, so the caller keeps its restriction.
      if (value.id !== id) return { ok: false, body: value };
      setDetail(value);
      setDetailState("ready");
      setDetailError(null);
      return { ok: true, body: value };
    } catch {
      return { ok: false, body: null };
    }
  }, []);

  /**
   * THE UNCERTAIN-OUTCOME RELOAD (item 6).
   *
   * Round 2 wrote this inline:
   *
   *     onReload={() => { setCancelError(null); setCancelUncertain(false); loadDetail(id); }}
   *
   * `setCancelUncertain(false)` runs IMMEDIATELY — synchronously, before `loadDetail`
   * has even issued its request, let alone resolved. So a reload that failed (or that
   * was never going to succeed) still cleared the block, and the Cancel button came
   * back on an approval whose state was still unknown. That is the defect exactly as
   * the reviewer described it.
   *
   * The corrected order is strict:
   *   1. mark the reload in flight (button disabled);
   *   2. await the refetch AND validate it;
   *   3. clear the uncertainty ONLY if the refetch succeeded;
   *   4. re-permit cancellation only if the refreshed record is PENDING and the
   *      backend still says `viewer.canCancel`.
   *
   * The approval id is captured at the start, and the result is discarded if the
   * operator has since selected a different approval — otherwise a slow refetch for
   * approval A could clear the block on approval B.
   */
  const reloadAfterUncertain = useCallback(async () => {
    const targetId = selectedIdRef.current;
    if (!targetId) return;
    setCancelReloading(true);
    setCancelError(null);
    try {
      const refetched = await refetchDetailAfterUncertain(targetId);
      const outcome = reconcileUncertain({
        requestedId: targetId,
        /*
         * THE LIVE SELECTION, not the one captured at the top of this function. A
         * delayed answer for approval A must not re-enable or disable approval B's
         * actions, and comparing two copies of the same captured value could never
         * detect that.
         */
        selectedId: selectedIdRef.current,
        ok: refetched.ok,
        body: refetched.body,
      });

      // Superseded: the operator is elsewhere now. Touch nothing at all.
      if (outcome.reason === "superseded") return;

      const body = (refetched.body ?? null) as ApprovalView | null;
      const after = cancellationAfterReconcile(outcome, body?.viewer?.canCancel === true);

      if (after.status === "PENDING" && after.reoffer && !isA7ApprovalAction(body?.action)) {
        // Authoritative: still pending, still cancellable. Re-offer the button.
        markCancelUncertain(targetId, false);
        setCancelError(null);
        return;
      }
      if (after.status && after.status !== "PENDING") {
        // Definitive: the record moved on, so there is nothing left to cancel.
        markCancelUncertain(targetId, false);
        setCancelOpen(false);
        setCancelError(null);
        setNotice(`This request is now ${after.status.replace(/_/g, " ").toLowerCase()}.`);
        return;
      }
      /*
       * UNRESOLVED. Keep the block and say why. This covers a failed refetch, a
       * malformed body, a response about a different approval and a still-pending
       * record that the backend no longer allows this viewer to cancel.
       */
      markCancelUncertain(targetId, true);
      setCancelError({
        code: "RELOAD_FAILED",
        message:
          outcome.message ??
          "The approval could not be confirmed, so its state is still unknown. Cancellation stays blocked until it can be.",
        kind: "retry-later",
      });
    } catch {
      // A throw is not evidence about the backend. Keep the block.
      if (selectedIdRef.current !== targetId) return;
      markCancelUncertain(targetId, true);
      setCancelError({
        code: "RELOAD_FAILED",
        message: "The approval could not be reloaded, so its state is still unknown. Cancellation stays blocked until it can be.",
        kind: "retry-later",
      });
    } finally {
      setCancelReloading(false);
    }
  }, [refetchDetailAfterUncertain, markCancelUncertain]);

  /**
   * THE DECISION RELOAD, WHICH ROUND 5 GOT WRONG.
   *
   * Round 5 wired the button straight to:
   *
   *     () => { setDecisionUncertain(false); refreshAll(); }
   *
   * The restriction was cleared SYNCHRONOUSLY — before any request existed — so the
   * Approve/Reject buttons returned even when the reload failed. And `refreshAll`
   * reloads the LIST as well as the detail, so its own failure could leave the panel
   * showing a stale record while the block was already gone.
   *
   * This handler waits for a validated response about THE EXACT approval before
   * lifting anything, keeps the restriction on every failure, and — unlike
   * cancellation — does NOT treat a PENDING answer as proof that the earlier
   * decision did not execute.
   */
  const reloadDecisionAfterUncertain = useCallback(async () => {
    const targetId = selectedIdRef.current;
    if (!targetId) return;
    setDecisionReloading(true);
    setDecisionReloadError(null);
    try {
      const refetched = await refetchDetailAfterUncertain(targetId);
      const outcome = reconcileUncertain({
        requestedId: targetId,
        selectedId: selectedIdRef.current,
        ok: refetched.ok,
        body: refetched.body,
      });
      if (outcome.reason === "superseded") return;

      const decision = decisionAfterReconcile(outcome);
      if (decision.liftRestriction) {
        /*
         * The record's own answer is now known. The restriction was scoped to THIS
         * approval, so it is lifted here and only here; any other approval that was
         * left uncertain keeps its own flag untouched.
         */
        markDecisionUncertain(targetId, false);
        setDecisionReloadError(null);
        if (decision.status && decision.status !== "PENDING") {
          setNotice(`This request is now ${decision.status.replace(/_/g, " ").toLowerCase()}.`);
        }
        // Refresh the queue, but the verdict above does not depend on it succeeding.
        setRevision((n) => n + 1);
        return;
      }
      // Unresolved: keep the restriction and say precisely why.
      markDecisionUncertain(targetId, true);
      setDecisionReloadError({
        code: "RELOAD_FAILED",
        message:
          outcome.message ??
          "The decision could not be confirmed, so it may or may not have been applied. Approve and Reject stay blocked until the request can be read.",
        kind: "retry-later",
      });
    } catch {
      if (selectedIdRef.current !== targetId) return;
      markDecisionUncertain(targetId, true);
      setDecisionReloadError({
        code: "RELOAD_FAILED",
        message:
          "The decision could not be confirmed, so it may or may not have been applied. Approve and Reject stay blocked until the request can be read.",
        kind: "retry-later",
      });
    } finally {
      setDecisionReloading(false);
    }
  }, [refetchDetailAfterUncertain, markDecisionUncertain]);


  const pendingCount = data?.items.filter((i) => i.status === "PENDING").length ?? 0;

  return (
    <div className="space-y-5">
      <SubTabs
        tabs={[
          { key: "pending", label: "Pending decisions", count: pendingCount },
          { key: "all", label: "All requests" },
        ]}
        active={tab}
        onChange={(k) => { setTab(k); setStatus(""); setPage(1); }}
      />

      {notice && <SuccessNotice title="Done" onDismiss={() => setNotice(null)}>{notice}</SuccessNotice>}
      {actionError && <A2ErrorNotice view={actionError} onDismiss={() => setActionError(null)} onRefetch={refreshAll} />}

      <TabPanel id={tab} active={tab}>
        <div className="space-y-5">
          <A2Section
            title={tab === "pending" ? "Pending decisions" : "All requests"}
            description="Each request follows its recorded decision mode and backend eligibility."
            actions={
              <button type="button" className={secondary} onClick={refreshAll}>
                <RefreshCw size={13} aria-hidden="true" /> Refresh
              </button>
            }
          >
            {/*
              Filter row. Deliberately NOT the shared `Toolbar`: that component has a
              free-text search box, and `/approvals` has no `search` parameter. A
              search field that silently does nothing is worse than no search field.
            */}
            <div className="mb-3 flex flex-wrap items-end gap-3">
              {([
                { key: "decisionMode", label: "Decision mode", value: decisionMode, set: setDecisionMode,
                  options: [{ value: "", label: "All modes" }, ...DECISION_MODES.map((m) => ({ value: m, label: m.replace(/_/g, " ") }))] },
                { key: "status", label: "Status", value: status, set: setStatus,
                  options: [{ value: "", label: "All statuses" }, ...APPROVAL_STATUSES.map((s) => ({ value: s, label: s }))] },
                /*
                 * THE UNION, NOT A2's TWELVE.
                 *
                 * Round 1 built this list from `APPROVAL_ACTIONS`, so the seven A3
                 * actions were absent: an A3 request showed in the queue but could
                 * not be filtered for. `ALL_APPROVAL_ACTIONS` is A2's twelve followed
                 * by A3's seven, and the labels come from one map so the old entries
                 * keep their established wording.
                 */
                { key: "action", label: "Action", value: action, set: setAction,
                  options: [{ value: "", label: "All actions" }, ...ALL_APPROVAL_ACTIONS.map((a) => ({ value: a, label: approvalActionLabel(a) })), ...approvalNames.map(a=>({value:a,label:approvalActionLabel(a)})), ...Object.keys(A7_APPROVAL_POLICIES).map(a=>({value:a,label:a.replaceAll("_"," ")}))] },
                { key: "mine", label: "Ownership", value: mine, set: setMine,
                  options: [{ value: "", label: "Anyone" }, { value: "made", label: "I made" }, { value: "decided", label: "I decided" }] },
              ] as const).map((filter) => (
                <label key={filter.key} className="text-xs font-bold">
                  {filter.label}
                  <select
                    className={input + " mt-1"}
                    value={filter.value}
                    onChange={(e) => { (filter.set as (v: string) => void)(e.target.value); setPage(1); }}
                    aria-label={filter.label}
                  >
                    {filter.options.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>

            {state === "loading" && <SkeletonRows rows={6} cols={5} />}
            {state === "unavailable" && <CapabilityUnavailable title="Approvals" reason={error?.message} />}
            {state === "error" && error && <A2ErrorNotice view={error} onRefetch={refreshAll} />}

            {state === "ready" && data && (
              <>
                {data.items.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-star-200 p-6 text-center text-xs text-star-muted">
                    {tab === "pending" ? "No pending approvals." : "No requests match the filters."}
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-star-200">
                    <table className="w-full min-w-[56rem] border-collapse">
                      <thead>
                        <tr>
                          <Th>Request</Th>
                          <Th>Action</Th>
                          <Th>Target</Th>
                          <Th>Mode</Th>
                          <Th>Status</Th>
                          <Th>Created</Th>
                          <Th><span className="sr-only">Open</span></Th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-star-100 bg-white">
                        {data.items.map((row) => (
                          <tr key={row.id} className={selectedId === row.id ? "bg-star-50/50" : ""}>
                            <Td>
                              <p className="font-mono text-[11px] font-bold text-star-900">{row.id.slice(0, 8)}…</p>
                              {row.emergency && <StatusPill tone="danger">Emergency</StatusPill>}
                            </Td>
                            <Td>{approvalActionLabel(row.action)}</Td>
                            <Td>{row.target?.displayName ?? row.target?.staffId ?? row.target?.id ?? "—"}</Td>
                            <Td><DecisionModePill mode={row.decisionMode} /></Td>
                            <Td><ApprovalStatusPill status={row.status} /></Td>
                            <Td>{new Date(row.createdAt).toLocaleString("en-NG")}</Td>
                            <Td>
                              <button type="button" className={secondary + " !min-h-8 !py-1 !text-[11px]"} onClick={() => setSelectedId(row.id)}>
                                Open
                              </button>
                            </Td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-star-200 pt-3 text-xs text-star-muted">
                  <span>{data.total.toLocaleString()} requests · page {data.page} of {Math.max(1, Math.ceil(data.total / data.pageSize))}</span>
                  <div className="flex gap-2">
                    <button type="button" className={secondary} disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>Previous</button>
                    <button type="button" className={secondary} disabled={page >= Math.ceil(data.total / data.pageSize)} onClick={() => setPage((n) => n + 1)}>Next</button>
                  </div>
                </div>
              </>
            )}

              {/* TARGET STAFF FILTER (`targetStaffId`, documented on GET /approvals). */}
              <label className="text-xs font-bold" htmlFor="approval-target-staff">
                Target staff
                <input
                  id="approval-target-staff"
                  className={input + " mt-1 w-[22rem] font-mono text-[11px]"}
                  placeholder="staff uuid, e.g. 3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d"
                  value={targetStaffId}
                  onChange={(e) => {
                    setTargetStaffId(e.target.value);
                    // RESET PAGINATION. Filtering without this leaves the operator on
                    // page 4 of a one-page result, which reads as an empty queue.
                    setPage(1);
                  }}
                  autoComplete="off"
                  spellCheck={false}
                />
                {targetStaffId.trim().length > 0 &&
                  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetStaffId.trim()) && (
                    <span className="mt-1 block text-[11px] font-normal text-amber-800">
                      Not a staff identifier — the filter is ignored until it is a uuid.
                    </span>
                  )}
              </label>
          </A2Section>

          {selectedId && (
            <ApprovalDetailPanel
              isolatedApprovalHarness={isolatedApprovalHarness}
              approval={detail}
              state={detailState}
              error={detailError}
              onRefresh={refreshAll}
              onDecide={(kind) => { setActionError(null); setDecide({ kind }); }}
              onCancel={() => { setCancelError(null); setCancelOpen(true); }}
              cancelBusy={cancelBusy}
              cancelUncertain={cancelUncertainForSelected}
              decisionUncertain={decisionUncertain}
              decisionReloading={decisionReloading}
              decisionReloadError={decisionReloadError}
              onReloadDecision={reloadDecisionAfterUncertain}
              cancelReloading={cancelReloading}
              onReload={reloadAfterUncertain}
            />
          )}
        </div>
      </TabPanel>

      {/* ── Approve / reject: step-up + idempotency + If-Match ──────────── */}
      {decide && detail && (
        <DecisionDialog
          kind={decide.kind}
          approval={detail}
          /*
           * THE PARENT'S INTENT HOOK, DELIBERATELY.
           *
           * This dialog used to own its own `useIdempotency()`. A hook instance dies
           * with its component, so closing or unmounting the dialog DISCARDED the
           * ledger that held an unresolved decision's key and exact body. Reopening
           * and pressing Approve again then minted a FRESH key — a second decision
           * against a request whose first attempt may already have executed.
           *
           * The approval panel outlives the dialog, so the ledger lives there. Closing
           * the dialog is now a pure UI action: it forgets nothing.
           */
          idempotency={idempotency}
          onClose={() => setDecide(null)}
          onDone={(message) => { setDecide(null); setNotice(message); refreshAll(); }}
          onError={(view) => { setDecide(null); setActionError(view); if (view.staleReason === "EFFECTIVE_VERSION_CHANGED" && detail) { markDecisionUncertain(detail.id, true); refreshAll(); } else if (view.kind === "refetch") refreshAll(); }}
          onUncertain={(view) => {
            /*
             * CLOSE THE DIALOG, KEEP THE QUESTION OPEN.
             *
             * The decision may have been applied. Closing the dialog is right — a
             * held intent must not offer its own submit button again — but the
             * operator must be told the portal does not know, and the approval is
             * refetched so the panel shows the record's own answer. The held key is
             * released only once that refetch has completed, because until then
             * nothing has resolved the question.
             */
            setDecide(null);
            setActionError(view);
            /*
             * RETAINED AGAINST THIS APPROVAL, and refreshed only to show the operator
             * what the record currently says. The refetch here does NOT lift the
             * restriction: only `reloadDecisionAfterUncertain` may, and only after it
             * gets a validated answer about this exact approval.
             */
            if (detail) markDecisionUncertain(detail.id, true);
            refreshAll();
          }}
        />
      )}

      {/* ── Cancel: NO step-up, NO idempotency key ──────────────────────── */}
      {cancelOpen && detail && (
        <CancelDialog
          approval={detail}
          busy={cancelBusy}
          error={cancelError}
          onClose={() => setCancelOpen(false)}
          onSubmit={submitCancel}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

export function ApprovalDetailPanel({
  isolatedApprovalHarness = false,
  approval,
  state,
  error,
  onRefresh,
  onDecide,
  onCancel,
  cancelBusy,
  cancelUncertain,
  cancelReloading,
  decisionUncertain,
  decisionReloading,
  decisionReloadError,
  onReloadDecision,
  onReload,
}: {
  /** Explicitly supplied only by an isolated in-process test harness, never the live page. */
  isolatedApprovalHarness?: boolean;
  approval: ApprovalView | null;
  state: "idle" | "loading" | "ready" | "error";
  error: A2ErrorView | null;
  onRefresh: () => void;
  onDecide: (kind: "approve" | "reject") => void;
  onCancel: () => void;
  /** A cancel is in flight; the button is disabled so a dupe click cannot fire. */
  cancelBusy: boolean;
  /** A cancel's outcome could not be observed. Blocks retry until a refetch. */
  cancelUncertain: boolean;
  /** An approve/reject whose outcome could not be observed. Scoped to THIS approval. */
  decisionUncertain: boolean;
  /** True while the decision reload is in flight, so it cannot be re-pressed. */
  decisionReloading: boolean;
  /** Why the last decision reload did not establish the outcome, if it did not. */
  decisionReloadError: A2ErrorView | null;
  /** Refetches this approval; lifts the restriction ONLY on a validated answer. */
  onReloadDecision: () => void;
  /** True while the post-uncertainty reload is in flight. */
  cancelReloading: boolean;
  /** Refetches this approval; releases the uncertain state ONLY on success. */
  onReload: () => void;
}) {
  const actor=useViewerActor();
  const permissions=useViewerPermissions();
  const financial=!!approval&&isFinancialApproval(approval.action);
  const {scope}=useProposalScope(financial);
  const whtVerificationNeeded=!!approval&&whtRequiresIndependentVerification070(approval.action);
  const verificationNeeded=!!approval&&(THREE_PERSON.has(String(approval.action))||whtVerificationNeeded);
  const verification=useA45Resource<Parameters<typeof MoneyFlowVerification051>[0]["status"] & {action?:string}>(proposalUI()&&approval&&verificationNeeded&&(!whtVerificationNeeded||permissions.includes("finance.read"))&&approval.status==="PENDING"?A45_PATH("moneyFlowVerification",{approvalRequestId:approval.id}):null,approval?.version);
  if (state === "loading") return <Card><SkeletonRows rows={4} cols={3} /></Card>;
  /*
   * A FAILED RELOAD MUST NOT BE ABLE TO HIDE AN UNRESOLVED DECISION.
   *
   * This used to return the error card immediately. When a decision went unobserved and
   * the reconciliation reload then failed, the whole panel — including the amber
   * "Decision not confirmed" banner — was replaced by a generic "could not be loaded"
   * notice. The operator's blocking reason vanished at exactly the moment it mattered
   * most, and the page looked as though nothing had been submitted at all.
   *
   * The error is still shown, but the banner and the reload control take precedence:
   * with `decisionUncertain` set, the last known approval is retained alongside the
   * error so the restriction is visible and actionable.
   */
  if (!approval) {
    if (state === "error" && error) return <Card><A2ErrorNotice view={error} onRefetch={onRefresh} /></Card>;
    return null;
  }

  const link=resourceLink(approval);
  const decisionAllowed=(kind:"approve"|"reject")=>isA89ApprovalAction(approval.action) ? isolatedApprovalHarness && !!a89CheckerIntent(approval,kind,actor,permissions,approval.etag,"{}") : financial
    ? proposalUI()&&financialDecision(approval,scope,actor,kind,verification.status==="ready"?verification.value:undefined,permissions)&&permissions.includes(approval.requiredCheckerPermission??"")
    : isA7ApprovalAction(approval.action) ? !!a7CheckerIntent(approval,kind,actor,permissions,approval.etag,"{}",isolatedApprovalHarness) : ALL_APPROVAL_ACTIONS.includes(approval.action);
  const actorEligible=(kind:"approve"|"reject")=>{
    if(!matchesDecisionActor(approval,actor))return false;
    if(approvalAuthorization(approval)!=="SUPER_ADMIN_SINGLE_ACTOR")return true;
    const b=approval.viewer.stepUp?.[kind];
    return !!approval.requiredCheckerPermission&&permissions.includes(approval.requiredCheckerPermission)&&b?.operation===`governance.${kind}`&&b.targetType==="admin_approval_request"&&b.targetId===approval.id&&b.targetVersion===approval.version;
  };
  const canApprove=approval.viewer.canApprove&&actorEligible("approve")&&decisionAllowed("approve");
  const canReject=approval.viewer.canReject&&actorEligible("reject")&&decisionAllowed("reject");
  const independent = approval.decisionMode === "INDEPENDENT_AUTHORIZATION";
  const authorizerName =
    (approval.authorizer && "displayName" in approval.authorizer ? approval.authorizer.displayName : undefined) ??
    approval.maker?.displayName ??
    "an authorised Super Admin";
  const coolOffEnds = approval.emergency && approval.authorityNotBefore ? new Date(approval.authorityNotBefore) : null;
  const coolOffActive = coolOffEnds ? coolOffEnds.getTime() > Date.now() : false;
  const pending = approval.status === "PENDING";
  const stale = approval.status === "STALE";

  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-extrabold text-star-900">{approvalActionLabel(approval.action)}</h2>
          <p className="font-mono text-[11px] text-star-muted">{approval.id}</p>
          {financial&&<div className="mt-2 text-xs text-star-muted">
            <p>Source record {approval.target?.displayName??approval.target?.id??"Unavailable"}</p>
            {link&&<a className="font-bold text-star-900 underline" href={link}>View source record</a>}
            <p>Review the current version and supporting evidence before deciding. Approval does not confirm settlement.</p>
          </div>}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <ApprovalStatusPill status={approval.status} />
            <DecisionModePill mode={approval.decisionMode} />
            {approval.emergency && <StatusPill tone="danger">Emergency</StatusPill>}
            <StatusPill tone="neutral">v{approval.version}</StatusPill>
          </div>
        </div>
        <button type="button" className={secondary} onClick={onRefresh}>
          <RefreshCw size={13} aria-hidden="true" /> Reload
        </button>
      </div>

      {isA89ApprovalAction(approval.action)&&<p role="status" className="mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-xs">{isolatedApprovalHarness ? "A8/A9 decisions are available only in the delivery-disabled isolated harness." : "A8/A9 decisions remain unavailable outside the delivery-disabled isolated harness."}</p>}
      {isA7ApprovalAction(approval.action)&&<p role="status" className="mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-xs">Isolated testing only: eligible reviewers can reject, makers can cancel, and eligible template and campaign reviewers can approve. Send, retry and settings approvals require the dedicated in-process test harness; the ordinary gateway denies them. Campaign publication remains blocked.</p>}
      {isWhtAction(approval.action)&&<p role="status" className="mb-3 rounded border border-amber-300 bg-amber-50 p-3 text-xs">WHT writes are restricted to explicitly enabled isolated synthetic testing. Do not treat this request as approved.</p>}


      {/*
        THE INDEPENDENT AUTHORIZATION STATEMENT.
        Not "Approved by", and not a second approver. `checker: null` is shown as a
        fact, because the absence of a checker is the governance model, not missing
        data.
      */}
      {approvalAuthorization(approval)==="SUPER_ADMIN_SINGLE_ACTOR" && <p className="mb-3 text-sm">This request is recorded under SA-FULL-AUTHORITY-V1. Only its eligible Super Admin maker may decide it, subject to the required verification, permissions and step-up.</p>}
      {independent && (
        <div className="mb-4 rounded-lg border border-sky-200 bg-sky-50 p-3">
          <p className="flex items-center gap-1.5 text-sm font-extrabold text-sky-900">
            <ShieldCheck size={15} aria-hidden="true" /> Independently authorized by {authorizerName}
          </p>
          <p className="mt-1 text-xs leading-5 text-sky-900/80">
            One eligible Super Admin verified this person&apos;s identity and authorized the recovery alone. There is no
            second approver, no checker and no further decision step.
          </p>
        </div>
      )}

      {stale && (
        <div className="mb-4 rounded-lg border border-orange-200 bg-orange-50 p-3 text-xs leading-5 text-orange-900">
          <p className="flex items-center gap-1.5 font-extrabold">
            <AlertTriangle size={13} aria-hidden="true" /> This request became stale
          </p>
          <p className="mt-1">{approval.staleReason ?? "The record changed after this request was made."}</p>
          <p className="mt-1">Create a new request rather than deciding this one — the old decision cannot succeed.</p>
        </div>
      )}

      {coolOffActive && coolOffEnds && (
        <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
          <p className="flex items-center gap-1.5 font-extrabold">
            <Clock size={13} aria-hidden="true" /> Emergency cool-off
          </p>
          <p className="mt-1">
            This request cannot be decided by a staff checker before{" "}
            {coolOffEnds.toLocaleString("en-NG")}. It is approved by an independent recovery authority outside the portal.
          </p>
        </div>
      )}

      {state === "error" && error && (
        <div className="mb-4">
          <A2ErrorNotice view={error} onRefetch={onRefresh} />
        </div>
      )}

      <FieldGrid
        rows={[
          /*
       * The target TYPE, labelled. For A3 this is `investor_user`,
       * `investment_account` or `account_quarantine`; showing the raw snake_case told
       * the operator nothing about what kind of record they were about to act on.
       */
      ["Target", `${targetTypeLabel(approval.target?.type ?? "")} · ${approval.target?.displayName ?? approval.target?.staffId ?? approval.target?.id ?? "—"}`],
          ["Made by", approval.maker?.displayName ?? "—"],
          ["Checker", independent ? "No checker (independent authorization)" : approval.checker?.displayName ?? "Not yet decided"],
          ["Reason", approval.reason ?? "—"],
          ["Decision reason", approval.decisionReason ?? "—"],
          ["Created", new Date(approval.createdAt).toLocaleString("en-NG")],
          ["Expires", new Date(approval.expiresAt).toLocaleString("en-NG")],
          ["Decided", approval.decidedAt ? new Date(approval.decidedAt).toLocaleString("en-NG") : "—"],
          ["Required checker permission", approval.requiredCheckerPermission ?? "—"],
        ]}
      />

      {approval.action === "ROLE_DEFINITION_CHANGE" && approval.details && <div className="mt-4 rounded border border-star-200 p-3 text-xs"><p className="font-bold">Role permission change from backend</p>{([ ["Added permissions", "added"], ["Removed permissions", "removed"], ["Base version", "baseVersion"], ["Expected effective version", "expectedEffectiveVersion"], ["Effective-version binding", "effectiveVersionBinding"] ] as const).map(([label,key]) => { const value = approval.details?.[key]; return <p key={key}>{label}: {value === undefined ? "Not available" : value === null ? "None" : Array.isArray(value) ? value.join(", ") || "None" : String(value)}</p>; })}</div>}
      <A89ApprovalReview approval={approval}/>
      {!isA89ApprovalAction(approval.action) && approval.details && Object.keys(approval.details).length > 0 && (
        <div className="mt-4 rounded-lg border border-star-200 bg-[#f9fbf8] p-3">
          <p className="text-[11px] font-extrabold uppercase tracking-wide text-star-muted">Requested change</p>
          <dl className="mt-1 grid gap-1 sm:grid-cols-2">
            {Object.entries(approval.details).map(([k, v]) => (
              <div key={k} className="text-[11px]">
                <dt className="text-star-muted">{k.replace(/([A-Z])/g, " $1").toLowerCase()}</dt>
                <dd className="break-words font-mono text-star-900">{v == null ? "Not available" : k.endsWith("Minor") && typeof v === "string" ? formatMinor(v, typeof approval.details?.currency === "string" ? approval.details.currency : "") : typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {verificationNeeded&&proposalUI()&&approval.status==="PENDING"&&<>
        {whtVerificationNeeded&&!permissions.includes("finance.read")?<p role="status">Finance read permission is required to view verification status. Approval is unavailable.</p>:verification.status==="loading"&&<p>Loading verification status…</p>}
        {(verification.status==="error"||verification.status==="unavailable")&&(verification.error?.code==="VERIFICATION_NOT_APPLICABLE"?
          <p role="status">The service reports that independent verification is not applicable. Decision eligibility is checked separately.</p>:
          <p role="alert">Verification status unavailable. Approval remains disabled.</p>)}
        {verification.status==="ready"&&verification.value&&!whtVerificationNeeded&&<MoneyFlowVerification051 approval={approval} actor={actor} permissions={permissions} status={verification.value} onChanged={verification.retry}/>}
        {verification.status==="ready"&&verification.value&&whtVerificationNeeded&&<MoneyFlowVerification051 approval={approval} actor={actor} permissions={permissions} status={verification.value} onChanged={verification.retry}/>}
      </>}

      {/* ── Decisions ─────────────────────────────────────────────────── */}
      {/*
        AN UNOBSERVED DECISION WITHHOLDS THE DECISION BUTTONS.

        Approve executes immediately. If the response was lost, the portal cannot
        say whether the request was executed, and re-offering "Approve" invites a
        second decision on a request that may already be decided. The banner states
        the uncertainty and offers the only honest action: reload the record.
      */}
      {decisionUncertain && (
        <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50/70 p-3">
          <p className="text-xs font-extrabold text-amber-900">Decision not confirmed</p>
          <p className="mt-1 text-[11px] leading-4 text-amber-900">
            The decision may or may not have been recorded. Approving executes immediately and cannot be replayed
            safely, so the buttons are withheld until the portal can see this request&apos;s real status. Reload it.
          </p>
          {decisionReloadError && (
            <p role="alert" className="mt-2 rounded border border-amber-300 bg-white px-2 py-1 text-[11px] leading-4 text-amber-900">
              {decisionReloadError.message}
            </p>
          )}
          <button
            type="button"
            className={secondary + " mt-2"}
            onClick={onReloadDecision}
            disabled={decisionReloading}
          >
            {decisionReloading ? <RefreshCw size={12} className="animate-spin" aria-hidden="true" /> : null}
            {decisionReloading ? " Reloading…" : "Reload this request"}
          </button>
          <p className="mt-2 text-[11px] leading-4 text-amber-900">
            The restriction stays until this request is reloaded and its real status is established. A request that
            still shows <span className="font-bold">pending</span> does not settle it.
          </p>
        </div>
      )}

      {/*
        NOTHING here for an independent authorization: it is already decided and
        executed. Offering a button would misdescribe the governance model.
      */}
      {!independent && pending && !stale && (
        <div className="mt-4 border-t border-star-200 pt-4">
          <p className="mb-2 text-[11px] font-extrabold uppercase tracking-wide text-star-muted">Your decision</p>
          {(canApprove || canReject) && !coolOffActive && !decisionUncertain ? (
            <div className="flex flex-wrap gap-2">
              {canApprove && (
                <button type="button" className={button} onClick={() => onDecide("approve")}>Approve</button>
              )}
              {canReject && (
                <button type="button" className={button + " !bg-red-700 hover:!bg-red-800"} onClick={() => onDecide("reject")}>Reject</button>
              )}
            </div>
          ) : (
            <p className="rounded-lg border border-star-200 bg-[#f6f9f4] p-3 text-xs font-bold text-star-900">
              {blockedCopy(approval.viewer.blockedReason, approval.requiredCheckerPermission)}
            </p>
          )}
          {/*
            CANCELLATION IS NOT A DECISION, AND IT IS NOT THE CHECKER'S.

            It was rendered inside the can-approve branch, which meant the one
            person who is ENTITLED to cancel — the maker who submitted the request —
            never saw the button. Their own request reports `canApprove: false` with
            `blockedReason: SELF_APPROVAL`, so the branch they landed in offered no
            cancellation at all, and a mistaken request could only be withdrawn by
            waiting 72 hours for it to expire. `viewer.canCancel` is the backend's
            answer to "may this viewer withdraw this?", and it is the only thing that
            should gate the button.
          */}
          {(!isA89ApprovalAction(approval.action) || (isolatedApprovalHarness && !!a89CheckerIntent(approval,"cancel",actor,permissions,approval.etag,"{}"))) && (!isA7ApprovalAction(approval.action) || !!a7CheckerIntent(approval,"cancel",actor,permissions,approval.etag,"{}")) && approval.viewer.canCancel && (!financial || (proposalUI() && financialCancel(approval,actor,permissions))) && (
            <div className="mt-2">
              {cancelUncertain ? (
                /*
                  THE UNCERTAIN STATE IS BLOCKING AND EXPLAINED.
                  A cancel that may or may not have reached the backend is not a
                  reason to keep the button live: a second attempt would be a second
                  state change on an unaccounted-for first one. The operator is told
                  what happened and what to do, rather than left with a dead button.
                */
                <div className="rounded-lg border border-amber-300 bg-amber-50/70 p-3">
                  <p className="text-xs font-extrabold text-amber-900">Cancellation not confirmed</p>
                  <p className="mt-1 text-[11px] leading-4 text-amber-900">
                    The request may or may not have been cancelled. Cancellation cannot be retried from here because
                    it has no replay protection. Reload this request to see its current status. For A7, a pending result does not prove the earlier cancellation is no longer in flight.
                  </p>
                  <button
                    type="button"
                    className={secondary + " mt-2"}
                    onClick={() => onReload()}
                    // Disabled while the reload is in flight, so a double-press cannot
                    // start two refetches whose results race each other.
                    disabled={cancelReloading}
                  >
                    {cancelReloading ? "Reloading…" : "Reload this request"}
                  </button>
                </div>
              ) : (
                <>
                  <button type="button" className={secondary} onClick={onCancel} disabled={cancelBusy}>
                    {cancelBusy ? "Cancelling…" : "Cancel request"}
                  </button>
                  <p className="mt-2 text-[11px] text-star-muted">
                    Cancelling withdraws your own request. It needs no re-authentication and cannot be undone.
                  </p>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* A closed request: say so, and offer the next step for a stale one. */}
      {!pending && (
        <div className="mt-4 border-t border-star-200 pt-4 text-xs text-star-muted">
          {stale
            ? "This request is closed as stale. Create a new request from the staff record."
            : `This request is ${approval.status.toLowerCase()}.`}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Approve / reject
// ---------------------------------------------------------------------------

function DecisionDialog({
  kind,
  approval,
  idempotency,
  onClose,
  onDone,
  onError,
  onUncertain,
}: {
  kind: "approve" | "reject";
  approval: ApprovalView;
  /** Owned by the panel above so an unresolved intent survives this dialog closing. */
  idempotency: ReturnType<typeof useIdempotency>;
  onClose: () => void;
  onDone: (message: string) => void;
  onError: (view: A2ErrorView) => void;
  /**
   * THE THIRD OUTCOME, WHICH ROUND 2 CONFLATED WITH THE SECOND.
   *
   * `onError` means "the decision definitely did not happen and the operator may
   * act again". `onUncertain` means "we do not know" — and the answer is not a
   * retry button but a refetch of the approval, showing what the record now says.
   */
  onUncertain: (view: A2ErrorView) => void;
}) {
  const actor=useViewerActor();
  const live=useRef(true),submitLock=useRef(false);
  const currentDecision=useRef({id:approval.id,version:approval.version,actor});
  currentDecision.current={id:approval.id,version:approval.version,actor};
  useEffect(()=>{live.current=true;return()=>{live.current=false}},[]);
  const [reason, setReason] = useState("");
  const [identityVerified, setIdentityVerified] = useState(false);
  const [stage, setStage] = useState<"form" | "stepup">("form");
  const [bodyText, setBodyText] = useState("");
  /** The reservation for the decision in flight, so its outcome settles THAT request. */
  const [decisionReservation, setDecisionReservation] = useState<Reservation | null>(null);

  /**
   * Closing this dialog releases the key ONLY when nothing is unresolved.
   *
   * Mirrors `useDialogClose` on the staff screens. Kept local because this component
   * owns no notice surface of its own — the caller refetches instead of being told.
   */
  const closeFor = useCallback(
    (close: () => void) => {
      if (!idempotency.held) idempotency.end();
      close();
    },
    [idempotency],
  );

  const identityRequired = kind === "approve" && approveRequiresIdentity(approval.action);
  const reasonOk = reason.trim().length >= 8;
  const binding = kind === "approve" ? approval.viewer.stepUp?.approve : approval.viewer.stepUp?.reject;

  const submit = async (stepUpToken: string) => {
    // INTENT-BOUND, like every other mutation: an identical retry replays, an edited
    // decision mints a new key instead of earning IDEMPOTENCY_KEY_REUSED.
    /*
     * RESERVED BEFORE THE STEP-UP. The key can only be absent
     * here if that reservation was lost, which would mean a decision could be sent
     * with a key nobody claimed — so it is refused rather than re-minted.
     */
    /*
     * THE DECISION'S OWN RESERVATION, NOT THE VISIBLE INTENT.
     *
     * `idempotency.current()` reports whichever intent is showing. That is the same
     * question only while the operator is looking at this approval — and it is never the
     * right question for a handler that already holds the identity it claimed. The
     * reservation is compared against the bytes about to be sent, and a disagreement is
     * refused rather than resolved in favour of either side.
     */
    const reservation = decisionReservation;
    if (!reservation || reservation.bodyText !== bodyText) {
      onError(
        blockedIntentView(
          "This decision does not match the request that was authorised, so nothing was sent. Reload the request and start again.",
        ),
      );
      return;
    }
    if(submitLock.current)return;
    submitLock.current=true;
    if(kind==="approve"&&(THREE_PERSON.has(String(approval.action))||whtRequiresIndependentVerification070(approval.action))){
      try {
        const fresh=await readA45One<unknown>(A45_PATH("moneyFlowVerification",{approvalRequestId:approval.id}));
        if(!live.current || currentDecision.current.id!==approval.id || currentDecision.current.version!==approval.version || currentDecision.current.actor!==actor){submitLock.current=false;return;}
        if(!(isWhtAction(approval.action)?hasIndependentWhtVerification070(fresh,approval,actor):hasIndependentVerification051(fresh,approval,actor))){submitLock.current=false;onError(blockedIntentView("Required verification is missing, stale, or belongs to an ineligible actor. Reload before approving."));return;}
      } catch {submitLock.current=false;if(live.current)onError(blockedIntentView("Required verification could not be confirmed. Nothing was sent."));return;}
    }
    try {
      idempotency.markTransmitted(reservation);
      const result = await send<unknown>({
        method: "POST",
        path: `/approvals/${reservation.targetId}/${kind}`,
        bodyText: reservation.bodyText,
        // The APPROVAL's etag.
        ifMatch: approval.etag,
        idempotencyKey: reservation.key,
        stepUpToken,
      });

      /*
       * THE SUCCESS MESSAGE HAS TO BE EARNED BY THE RESPONSE.
       *
       * Round 3 discarded this body and announced "approved and executed" for any 2xx.
       * `checkApproved` requires HTTP 200 (a 202 means still pending), status
       * APPROVED, the right target and an executedAt — the contract's own evidence
       * that the decision ran. If the body does not prove it, nothing is announced:
       * the decision may have been applied, so the intent is settled as uncertain and
       * the caller refetches rather than resubmitting.
       */
      const decided =
        kind === "approve"
          ? checkApproved(result.data, result.status, { approvalId: approval.id })
          : checkRejected(result.data, result.status, {
              targetId: approval.target?.id,
              approvalId: approval.id,
            });

      if (!decided.ok || (approvalAuthorization(approval)==="SUPER_ADMIN_SINGLE_ACTOR" && !singleActorDecisionConfirmed(result.data,approval,actor))) {
        idempotency.settle("uncertain", reservation);
        onUncertain({
          code: "DECISION_UNCONFIRMED",
          kind: "refetch",
          message:
            "The decision response did not confirm that it was applied, so it is not being reported as one. The request has been reloaded; check its status before acting again.",
          action: "Reload the request and check its current status",
          retrySameIntent: false,
        } as A2ErrorView);
        return;
      }

      // VALIDATED SUCCESS: settle the exact reservation so the approval is actionable
      // again. `end()` refuses in-flight intents and would leave it blocked.
      idempotency.settle("confirmed", reservation);
      onDone(
        kind === "approve"
          ? "Request approved and executed."
          : "Request rejected.",
      );
    } catch (e: unknown) {
      const view = e instanceof A2ApiError ? e.view : classifyA2Error(0, null);
      /*
       * A DECISION THAT MIGHT HAVE BEEN APPLIED MUST NOT BE RE-SENT WITH A NEW KEY.
       *
       * Approving executes the request. On a timeout the operator cannot tell whether
       * it executed, so the intent is HELD and the caller is told the outcome is
       * unknown; it then refetches the approval and reports what the record actually
       * says. Clearing the key here would offer a fresh "Approve", whose second click
       * is either a pointless refusal or — worse — a decision recorded twice against a
       * request that was already executed.
       */
      const settled = idempotency.settleError(e, reservation);
      if (settled.outcome === "uncertain") {
        onUncertain(view);
        return;
      }
      /*
       * DEFINITIVE REFUSAL. The decision definitively did not happen, so this
       * reservation is settled `rejected` — which removes its entry. `end()` was wrong
       * here for the same reason it was wrong on success: it refuses in-flight work.
       */
      idempotency.settle(settled.outcome, reservation);
      onError(view);
    }
  };

  if (stage === "stepup" && binding) {
    return (
      <StepUpDialog
        open
        title={kind === "approve" ? "Approve request" : "Reject request"}
        operation={binding.operation}
        targetType={binding.targetType}
        targetId={binding.targetId}
        targetVersion={binding.targetVersion}
        bodyText={bodyText}
        summary={[
          ["Request", approvalActionLabel(approval.action)],
          ["Target", approval.target?.displayName ?? approval.target?.id ?? "—"],
          ["Decision", kind === "approve" ? "Approve" : "Reject"],
          ["Request version", String(approval.version)],
        ]}
        consequence={
          kind === "approve"
            ? "Approving executes the request immediately. It cannot be undone from the portal."
            : "Rejecting closes the request. The maker must create a new one to try again."
        }
        onAuthorized={({ stepUpToken }) => submit(stepUpToken)}
        /*
         * CLOSING THE DIALOG MUST NOT FORGET AN UNCERTAIN OUTCOME.
         *
         * This used to call `idempotency.end()` unconditionally, which cleared the held
         * intent and released the key even when the previous attempt's outcome was
         * unknown — so closing a dialog could silently authorise a second application of
         * a mutation that may already have run. `closeFor` is the same rule the staff
         * screens use: release only when nothing is unresolved.
         */
        onCancel={() => {
          /*
           * ABANDONED BEFORE ANYTHING WAS SENT.
           *
           * The intent was reserved when the operator pressed Continue, but the
           * decision has not been transmitted — no `send` ran. Releasing the
           * reservation is therefore safe and is scoped to THIS approval, so an
           * unresolved decision on another approval is untouched.
           */
          /*
           * ABANDONED BEFORE ANYTHING WAS SENT — by identity, and `abandonReservation`
           * refuses a replay of an unresolved intent, so cancelling a retry preserves
           * the original uncertainty.
           */
          /* The EXACT reservation for THIS approval, so cancelling one decision cannot
             release another approval's unresolved intent. */
          idempotency.abandonReservation(decisionReservation ?? undefined);
          setDecisionReservation(null);
          closeFor(onClose);
        }}
      />
    );
  }

  return (
    <Modal title={kind === "approve" ? "Approve request" : "Reject request"} close={onClose}>
      <div className="space-y-3">
        <div className={`rounded-lg border p-3 text-xs leading-5 ${kind === "approve" ? "border-amber-200 bg-amber-50 text-amber-900" : "border-red-200 bg-red-50 text-red-900"}`}>
          <AlertTriangle size={14} aria-hidden="true" className="mb-1" />
          <p>
            {kind === "approve"
              ? "Approving executes this request immediately. You are recorded as the checker."
              : "Rejecting closes this request. This cannot be undone."}
          </p>
        </div>

        {identityRequired && (
          <label className="flex items-start gap-2 rounded-lg border border-star-200 bg-[#f9fbf8] p-3 text-xs font-bold text-star-900">
            <input type="checkbox" className="mt-0.5 h-4 w-4" checked={identityVerified} onChange={(e) => setIdentityVerified(e.target.checked)} />
            <span>
              I independently verified this person&apos;s identity.
              <span className="mt-1 block text-[11px] font-normal text-star-muted">
                Required for an MFA reset or recovery approval. Recorded against your account.
              </span>
            </span>
          </label>
        )}

        <label className="block text-xs font-bold">
          Reason <span className="font-normal text-star-muted">(8–2000 characters)</span>
          <textarea className={input + " mt-1 min-h-24"} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
        </label>

        <div className="flex justify-end gap-2 border-t border-star-200 pt-3">
          <button type="button" className={secondary} onClick={onClose}>Cancel</button>
          <button
            type="button"
            className={button}
            disabled={!reasonOk || (identityRequired && !identityVerified) || !binding}
            onClick={() => {
              const fields: Record<string, unknown> = { reason: reason.trim() };
              // `identityVerified` is only sent where the contract requires it.
              if (identityRequired) fields.identityVerified = true;
              const bytes = serializeA2Body(kind === "approve" ? "approvalApprove" : "approvalReject", fields);
              setBodyText(bytes);
              // Reserve the exact bytes before React updates bodyText.
              const claim = idempotency.begin({
                operation: kind === "approve" ? "governance.approve" : "governance.reject",
                targetId: approval.id,
                targetVersion: approval.version,
                bodyText: bytes,
              });
              if (!claim.ok) {
                onError(blockedIntentView(claim.reason));
                return;
              }
              setDecisionReservation(claim.reservation);
              setStage("stepup");
            }}
          >
            Continue to re-authentication
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Cancel — the corrected contract
// ---------------------------------------------------------------------------

/**
 * THE CANCELLATION DIALOG.
 *
 * What is NOT here is the point:
 *   - no step-up panel and no step-up call;
 *   - no `Idempotency-Key` in the request;
 *   - a submit button disabled while the request is in flight, because there is no
 *     idempotent replay to absorb a second click;
 *   - an uncertain outcome tells the operator to reload and check.
 *
 * The reason is optional. When it is omitted the body is `{}`, which is exactly
 * what the contract asks the client to send.
 */
function CancelDialog({
  approval,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  approval: ApprovalView;
  busy: boolean;
  error: A2ErrorView | null;
  onClose: () => void;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState("");
  const reasonValid = reason.trim() === "" || reason.trim().length >= 8;

  return (
    <Modal title="Cancel request" close={onClose}>
      <div className="space-y-3">
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
          <AlertTriangle size={14} aria-hidden="true" className="mb-1" />
          <p>
            This withdraws your own pending request. It cannot be undone, and the action it requested will not happen.
          </p>
          <p className="mt-1">
            Cancellation does not support an automatic safe retry. If the result is unclear, reload the request list and
            check before trying again.
          </p>
        </div>

        <FieldGrid
          rows={[
            ["Request", approvalActionLabel(approval.action)],
            ["Target", approval.target?.displayName ?? approval.target?.id ?? "—"],
            ["Request version", String(approval.version)],
          ]}
        />

        <label className="block text-xs font-bold">
          Reason <span className="font-normal text-star-muted">(optional; 8–2000 characters if given)</span>
          <textarea className={input + " mt-1 min-h-20"} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
          {!reasonValid && <span className="mt-1 block text-[11px] font-bold text-red-700">Give at least 8 characters, or leave it empty.</span>}
        </label>

        {error && <A2ErrorNotice view={error} onDismiss={() => undefined} />}

        <div className="flex justify-end gap-2 border-t border-star-200 pt-3">
          <button type="button" className={secondary} onClick={onClose} disabled={busy}>Do not cancel</button>
          <button type="button" className={button + " !bg-red-700 hover:!bg-red-800"} disabled={busy || !reasonValid} onClick={() => onSubmit(reason)}>
            {busy ? "Cancelling…" : "Cancel request"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
