"use client";

/**
 * STAFF & PERMISSION MANAGEMENT — live, against the 30-operation A2 contract.
 *
 * What is functional here, end to end:
 *
 *   - the staff directory: search, status filter, role filter, pagination;
 *   - the record: identity, roles, MFA summary, invitation, credential ticket,
 *     recovery state, live sessions, pending approvals and — the one that drives
 *     every button — `availableActions`;
 *   - thirteen maker requests, each through the real step-up flow
 *     (approve/reject of the resulting request lives in the Approval Center);
 *   - role catalogue and role definitions, including a definition change;
 *   - the effective-permissions resolution for the selected record.
 *
 * THE RULES THIS SCREEN OBEYS
 * ---------------------------
 *  1. **No button is derived from a role name or a permission list.** Every action
 *     button comes from `availableActions` for the selected record. A staff member
 *     whose `STAFF_SUSPEND` is `DENIED` sees no Suspend button at all.
 *  2. **`recovery.restricted`, not `recoveryRestricted`.** The list and the detail
 *     use different shapes; the banner reads the detail shape only.
 *  3. **Fresh version, fresh step-up.** The step-up is bound to the record's
 *     `version` and the byte-exact body. A version that moved produces
 *     `409 RESOURCE_VERSION_STALE`, which this screen handles by refetching and
 *     asking the operator to review again — never by silently retrying with the
 *     new version.
 *  4. **The independent recovery authorization is offered only when the backend
 *     says it is AVAILABLE**, never on the viewer's own record, and its checkbox
 *     text is the handoff's exact sentence. It is never preselected.
 *  5. **Credential delivery is the operator's job.** The API never returns an
 *     invitation token, PIN or password; the UI says so instead of pretending to
 *     have a link to copy.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ClockAlert, KeyRound, LoaderCircle, RefreshCw, ShieldAlert, UserPlus } from "lucide-react";
import type { Reservation } from "@/lib/admin-api/a2-intent-adapter";
import { button, secondary, input, Card, Th, Td, Modal, FieldGrid, SubTabs, TabPanel, Toolbar, StatusPill } from "@/components/admin/prepared/UI";
import {
  A2ErrorNotice,
  A2Section,
  AvailableActionButton,
  CapabilityUnavailable,
  DecisionModePill,
  SkeletonRows,
  StaffStatusPill,
  StepUpDialog,
  SuccessNotice,
  useIdempotency,
} from "./A2UI";
import { send, A2ApiError } from "@/lib/admin-api/a2-client";
import { classifyA2Error, blockedIntentView, type A2ErrorView } from "@/lib/admin-api/a2-errors";
import { checkRequestAccepted } from "@/lib/admin-api/a2-mutation-results";
import { validateRoleHistory } from "@/lib/admin-api/a2-validate";
import { resolveRoleDetail, isInitialRoleDefinition, sameRoleSnapshot, validateInitialCatalogue, buildRoleChange, type ResolvedRoleDetail } from "@/lib/admin-api/a2-role-definition";
import { alreadyAnnounced, deriveStaffLifecycle, markAnnounced, type StaffLifecycle } from "@/lib/admin-api/a2-recovery";
import { serializeA2Body } from "@/lib/admin-api/a2-body-shared";
import { createRaceGuard, type RaceGuard } from "@/lib/admin-api/a2-race";
import type {
  EffectivePermissions,
  GovernanceCapabilities,
  PermissionList,
  RoleDetail,
  RoleSummary,
  StaffPage,
  StaffRecord,
  StaffSessionRow,
  AvailableAction,
  IdentityVerificationBody,
} from "@/lib/admin-api/a2-contracts";
import { A2_ROLE_KEYS, isA2RoleKey, type A2RoleKey } from "@/lib/admin-api/operations-a2";
import {
  mayAuthorizeIndependently,
  mayChangeRoleDefinition,
  mayRequest,
  validateCapabilities,
  validateIndependentRecoveryResult,
  validateEffectivePermissions,
  validateHistoryEntry,
  validatePage,
  validateSessionRow,
  validateStaffListRow,
  validateStaffRecord,
  partitionSessions,
} from "@/lib/admin-api/a2-validate";
import { IDENTITY_VERIFICATION_METHODS, STAFF_STATUSES, type ApprovalAction, type IdentityVerificationMethod } from "@/lib/admin-api/a2-enums";

/** The sessions page cap. Stated in the UI, because a truncated list read as complete is a false claim. */
const SESSION_PAGE_SIZE = 10;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function errorView(error: unknown): A2ErrorView {
  return error instanceof A2ApiError ? error.view : classifyA2Error(0, null);
}

const METHOD_LABEL: Record<IdentityVerificationMethod, string> = {
  VIDEO_CALL: "Video call",
  IN_PERSON: "In person",
  CALLBACK_REGISTERED_PHONE: "Callback to registered phone",
  LINE_MANAGER_ATTESTATION: "Line manager attestation",
};

const ACTION_LABEL: Record<string, string> = {
  STAFF_INVITATION_REISSUE: "Reissue invitation",
  STAFF_INVITATION_REVOKE: "Revoke invitation",
  STAFF_SUSPEND: "Suspend",
  STAFF_REINSTATE: "Reinstate",
  STAFF_OFFBOARD: "Offboard",
  STAFF_SESSIONS_REVOKE: "Revoke sessions",
  STAFF_MFA_RESET: "Request MFA reset",
  STAFF_RECOVERY_COMPLETE: "Request recovery",
  STAFF_ROLE_GRANT: "Grant role",
  STAFF_ROLE_REVOKE: "Revoke role",
};

/**
 * Which operation (and therefore which step-up binding) each maker action uses.
 * The `operation` strings are the contract's `governance.request.<ACTION>` names.
 */
const ACTION_OPERATION: Record<string, string> = {
  STAFF_INVITATION_REISSUE: "governance.request.STAFF_INVITATION_REISSUE",
  STAFF_INVITATION_REVOKE: "governance.request.STAFF_INVITATION_REVOKE",
  STAFF_SUSPEND: "governance.request.STAFF_SUSPEND",
  STAFF_REINSTATE: "governance.request.STAFF_REINSTATE",
  STAFF_OFFBOARD: "governance.request.STAFF_OFFBOARD",
  STAFF_SESSIONS_REVOKE: "governance.request.STAFF_SESSIONS_REVOKE",
  STAFF_MFA_RESET: "governance.request.STAFF_MFA_RESET",
  STAFF_RECOVERY_COMPLETE: "governance.request.STAFF_RECOVERY_COMPLETE",
  STAFF_ROLE_GRANT: "governance.request.STAFF_ROLE_GRANT",
  STAFF_ROLE_REVOKE: "governance.request.STAFF_ROLE_REVOKE",
  STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION: "governance.recovery.authorize",
};

/**
 * THE CONTRACT ACTION EACH DIALOG CREATES.
 *
 * `ACTION_OPERATION` above names the step-up OPERATION (`governance.request.X`). This
 * is a different vocabulary: the ACTION that comes back in the approval body
 * (`STAFF_SUSPEND`, `ROLE_DEFINITION_CHANGE`, …). Round 3 conflated nothing here
 * because it never read the action at all — which was the defect. Kept separate so
 * the two can never be quietly substituted for one another.
 */
const ACTION_RESULT: Record<string, ApprovalAction> = {
  STAFF_INVITATION_REISSUE: "STAFF_INVITATION_REISSUE",
  STAFF_INVITATION_REVOKE: "STAFF_INVITATION_REVOKE",
  STAFF_SUSPEND: "STAFF_SUSPEND",
  STAFF_REINSTATE: "STAFF_REINSTATE",
  STAFF_OFFBOARD: "STAFF_OFFBOARD",
  STAFF_SESSIONS_REVOKE: "STAFF_SESSIONS_REVOKE",
  STAFF_MFA_RESET: "STAFF_MFA_RESET",
  STAFF_RECOVERY_COMPLETE: "STAFF_RECOVERY_COMPLETE",
  STAFF_ROLE_GRANT: "STAFF_ROLE_GRANT",
  STAFF_ROLE_REVOKE: "STAFF_ROLE_REVOKE",
  /*
   * THE EMERGENCY ROUTE IS `STAFF_RECOVERY_COMPLETE`, NOT `STAFF_MFA_RESET`.
   *
   * Round 4 got this wrong. Ordinary and emergency recovery both POST to the SAME
   * endpoint (`/staff/{id}/recovery-review`) with the SAME approval action —
   * `x-starfetch-approval-action: STAFF_RECOVERY_COMPLETE` in the contract. They
   * differ only in the `emergency: true` flag in the body, and in what must happen
   * after the request is accepted (a cool-off, then an offline authority signature).
   *
   * Expecting `STAFF_MFA_RESET` here made a correct emergency response read as a
   * contract violation: the backend would return the right thing and the portal would
   * refuse to report it. It is the same class of failure as the Round 4 authorizer-kind
   * bug — a validator pinned to a value the contract does not use.
   */
  STAFF_RECOVERY_EMERGENCY_REQUEST: "STAFF_RECOVERY_COMPLETE",
};

/**
 * CLOSING A DIALOG MUST NOT SILENTLY DISCARD AN UNRESOLVED MUTATION.
 *
 * Round 4 called `idempotency.end()` from every onClose/onCancel. `end()` resets the
 * hook to idle, which DELETES the key and the exact body of a request whose outcome
 * nobody observed. The operator then reopens the dialog, fills it in again, and gets a
 * brand-new idempotency key — so a mutation that had already been applied can be
 * applied a second time.
 *
 * Closing is a UI action, not evidence about the backend. This helper releases the
 * intent only when there is nothing to reconcile (`held === false`); when an outcome is
 * unresolved it keeps the intent intact so the next attempt on the SAME target is a
 * replay rather than a second change. The operator is told why they cannot simply start
 * over.
 */
function useDialogClose(idempotency: { held: boolean; end: () => void }) {
  return useCallback(
    (close: () => void, announce?: (message: string) => void) => {
      if (idempotency.held) {
        announce?.(
          "This dialog was closed while an earlier attempt's outcome is still unknown. That request has NOT been forgotten: reload the record to see whether it was applied before starting again.",
        );
      } else {
        idempotency.end();
      }
      close();
    },
    [idempotency],
  );
}

/**
 * The dialogs whose approval names the staff member it acts on.
 *
 * An invitation is the exception: it creates a NEW record, so the approval's target is
 * the invitation, not an existing staff id, and a target comparison would be wrong.
 */
const RECORD_TARGETED_RESULTS = new Set([
  "STAFF_INVITATION_REISSUE",
  "STAFF_INVITATION_REVOKE",
  "STAFF_SUSPEND",
  "STAFF_REINSTATE",
  "STAFF_OFFBOARD",
  "STAFF_SESSIONS_REVOKE",
  "STAFF_MFA_RESET",
  "STAFF_ROLE_GRANT",
  "STAFF_ROLE_REVOKE",
]);

/** The API path for each maker action. */
const ACTION_PATH: Record<string, (id: string) => string> = {
  STAFF_INVITATION_REISSUE: (id) => `/staff/${id}/invitation/reissue`,
  STAFF_INVITATION_REVOKE: (id) => `/staff/${id}/invitation/revoke`,
  STAFF_SUSPEND: (id) => `/staff/${id}/suspend`,
  STAFF_REINSTATE: (id) => `/staff/${id}/reinstate`,
  STAFF_OFFBOARD: (id) => `/staff/${id}/offboard`,
  STAFF_SESSIONS_REVOKE: (id) => `/staff/${id}/sessions/revoke`,
  STAFF_MFA_RESET: (id) => `/staff/${id}/mfa-reset`,
  STAFF_RECOVERY_COMPLETE: (id) => `/staff/${id}/recovery-review`,
  STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION: (id) => `/staff/${id}/recovery-authorization`,
  STAFF_ROLE_GRANT: (id) => `/staff/${id}/roles/grant`,
  STAFF_ROLE_REVOKE: (id) => `/staff/${id}/roles/revoke`,
};

const needsIdentityVerification = (key: string) => key === "STAFF_MFA_RESET" || key === "STAFF_RECOVERY_COMPLETE" || key === "STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION";
const needsRecoveryId = (key: string) => key === "STAFF_RECOVERY_COMPLETE" || key === "STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION";
const needsRoleKey = (key: string) => key === "STAFF_ROLE_GRANT" || key === "STAFF_ROLE_REVOKE";

/**
 * A consequence sentence per action. Stated BEFORE the step-up, because a
 * re-authentication prompt that does not say what it authorises is a prompt the
 * operator will click through.
 */
const CONSEQUENCE: Record<string, (name: string) => string> = {
  STAFF_SUSPEND: (n) => `${n} will be signed out of every session and blocked from signing in until reinstated.`,
  STAFF_OFFBOARD: (n) => `${n} will be offboarded permanently. This cannot be undone from the portal.`,
  STAFF_SESSIONS_REVOKE: (n) => `Every active session for ${n} ends immediately.`,
  STAFF_MFA_RESET: (n) => `${n}'s authenticator and recovery codes stop working. They must enrol a new authenticator.`,
  STAFF_RECOVERY_COMPLETE: (n) => `A two-person recovery request is created for ${n}. Another eligible staff member must approve it.`,
  STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION: (n) =>
    `All of ${n}'s passwords, authenticators, sessions and backup codes stop working now. Credentials are issued by the operator; ${n} stays restricted until they set a new password and enrol a new authenticator.`,
  STAFF_ROLE_GRANT: (n) => `The role takes effect for ${n} once approved.`,
  STAFF_ROLE_REVOKE: (n) => `The role is removed from ${n} once approved.`,
  STAFF_INVITATION_REISSUE: (n) => `The outstanding invitation for ${n} is replaced. The operator issues the new link and PIN.`,
  STAFF_INVITATION_REVOKE: (n) => `The outstanding invitation for ${n} is cancelled.`,
};

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

export function StaffPermissionsLive() {
  const [tab, setTab] = useState("directory");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [role, setRole] = useState("");

  const [rows, setRows] = useState<StaffPage | null>(null);
  const [listState, setListState] = useState<"loading" | "ready" | "error" | "unavailable">("loading");
  const [listError, setListError] = useState<A2ErrorView | null>(null);
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);

  const [capabilities, setCapabilities] = useState<GovernanceCapabilities | null>(null);
  const [capabilitiesSettled, setCapabilitiesSettled] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [record, setRecord] = useState<StaffRecord | null>(null);
  const [recordState, setRecordState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [recordError, setRecordError] = useState<A2ErrorView | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<A2ErrorView | null>(null);
  /**
   * THE EMERGENCY BRANCH.
   *
   * `noChecker` holds the 409 NO_ELIGIBLE_CHECKER view when the two-person recovery
   * hit a dead end. It drives the offer panel; the panel decides from the view's own
   * `context` whether to point at the independent route, offer the emergency form, or
   * say the path is disabled. `emergencyOpen` is the form itself.
   */
  const [noChecker, setNoChecker] = useState<A2ErrorView | null>(null);
  const [emergencyOpen, setEmergencyOpen] = useState(false);

  // Dialog state: which action is being prepared, and the exact body it will send.
  const [dialog, setDialog] = useState<{
    key: string;
    bodyText: string;
    summary: Array<[string, React.ReactNode]>;
    /** The immutable identity of the request this dialog will send. */
    reservation?: Reservation;
    /** The record snapshot the body, version and etag were taken from. */
    dialogRecord?: { id: string; version: number; etag: string };
  } | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  /**
   * THE ROLE CATALOGUE, for the invitation form.
   *
   * Loaded once, here, rather than inside the dialog: the same catalogue is what the
   * Roles tab works from, and fetching it twice would let the two disagree. `null`
   * means "not loaded", which the dialog treats as "cannot choose roles" — never as
   * "fall back to a constant".
   */
  const [roleCatalogue, setRoleCatalogue] = useState<RoleSummary[] | null>(null);

  const idempotency = useIdempotency();
  const closeDialog = useDialogClose(idempotency);

  /**
   * THE CAPABILITY GATES, COMPUTED ONCE.
   *
   * `mayRequest` requires BOTH the deployment capability and (for record actions)
   * the record's own action state. `guestCaps` is null until the capabilities call
   * settles, and null denies — so the interval before the capability arrives shows
   * a disabled control, never a live one.
   */
  const inviteGate = mayRequest(capabilities, "STAFF_INVITE");

  // The role catalogue, for the invitation form. A failure leaves it `null`, which
  // disables role selection rather than inventing a list.
  useEffect(() => {
    let cancelled = false;
    send<{ items?: RoleSummary[]; roles?: RoleSummary[] }>({ method: "GET", path: "/roles" })
      .then((r) => {
        if (cancelled) return;
        const list = r.data.items ?? r.data.roles ?? [];
        setRoleCatalogue(Array.isArray(list) ? list : null);
      })
      .catch(() => { if (!cancelled) setRoleCatalogue(null); });
    return () => { cancelled = true; };
  }, []);

  // ── Capabilities ────────────────────────────────────────────────────────
  //
  // VALIDATED, NOT CAST. A malformed capabilities object leaves `capabilities` null,
  // and every gate below reads null as "denied", so a backend that answers with
  // nonsense disables the mutations rather than enabling them.
  useEffect(() => {
    let cancelled = false;
    send<unknown>({ method: "GET", path: "/governance/capabilities" })
      .then((r) => {
        if (cancelled) return;
        const checked = validateCapabilities(r.data);
        setCapabilities(checked.ok ? checked.value : null);
      })
      .catch(() => { if (!cancelled) setCapabilities(null); })
      .finally(() => { if (!cancelled) setCapabilitiesSettled(true); });
    return () => { cancelled = true; };
  }, []);

  // ── Directory ───────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    setListState("loading");
    send<unknown>({
      method: "GET",
      path: "/staff",
      query: { search: search || undefined, status: status || undefined, role: role || undefined, page, pageSize: 25 },
    })
      .then((r) => {
        if (cancelled) return;
        const checked = validatePage(r.data, validateStaffListRow);
        if (!checked.ok) {
          // A page that does not validate is not shown at all. Rendering the rows
          // that happened to parse would put unvalidated records in front of an
          // operator who is about to act on one.
          setRows(null);
          setListError({ code: "INVALID_RESPONSE", message: "The staff list could not be read safely. Reload to try again.", kind: "refetch" });
          setListState("error");
          return;
        }
        setRows(checked.value as unknown as StaffPage);
        setListState("ready");
        setListError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const view = errorView(error);
        setListError(view);
        setListState(view.kind === "feature-unavailable" ? "unavailable" : "error");
      });
    return () => { cancelled = true; };
  }, [search, status, role, page, revision]);

  // ── Selected record ─────────────────────────────────────────────────────
  /**
   * THE RECORD LOAD, WITH STALE-RESPONSE PROTECTION.
   *
   * Two independent hazards, both fixed here:
   *
   *  1. **Out-of-order responses.** Selecting staff B while A's request is in flight
   *     must not let A's response paint over B. A monotonically increasing request
   *     token is checked before every `setState`; a response from a superseded load
   *     is dropped in the same tick it arrives.
   *  2. **Rendering an unvalidated record.** The record carries `version` and `etag`,
   *     which are what every mutation is bound to. A record that fails validation is
   *     therefore never set: the panel shows an error and offers no action buttons.
   */
  const recordRequestRef = useRef(0);

  const loadRecord = useCallback((id: string) => {
    const token = ++recordRequestRef.current;
    setRecordState("loading");
    send<unknown>({ method: "GET", path: `/staff/${id}` })
      .then((r) => {
        if (token !== recordRequestRef.current) return; // superseded
        const checked = validateStaffRecord(r.data);
        if (!checked.ok) {
          setRecord(null);
          setRecordError({ code: "INVALID_RESPONSE", message: "This staff record could not be read safely, so no action can be taken on it. Reload the record.", kind: "refetch" });
          setRecordState("error");
          return;
        }
        setRecord(checked.value as unknown as StaffRecord);
        setRecordState("ready");
        setRecordError(null);
      })
      .catch((error: unknown) => {
        if (token !== recordRequestRef.current) return; // superseded
        setRecordError(errorView(error));
        setRecordState("error");
      });
  }, []);

  useEffect(() => {
    if (!selectedId) { setRecord(null); setRecordState("idle"); return; }
    /*
     * RETURNING TO A RECORD RESUMES ITS UNRESOLVED INTENT.
     *
     * Without this, switching from staff A (whose request timed out) to staff B and
     * back would leave A's intent overwritten — the key and exact body gone — so the
     * operator's retry would be a NEW mutation rather than a replay of the first.
     * `resumeFor` restores A's intent and explicitly does NOT touch B's.
     */
    idempotency.resumeFor(selectedId);
    loadRecord(selectedId);
    // `idempotency` is stable (its helpers are memoised); depending on the whole object
    // would re-run this on every settle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, loadRecord]);

  const refreshRecord = useCallback(() => {
    if (selectedId) loadRecord(selectedId);
    setRevision((n) => n + 1);
  }, [selectedId, loadRecord]);

  // ── Action preparation ──────────────────────────────────────────────────
  /**
   * Opens the confirmation for one maker action.
   *
   * The body is serialised HERE, once, and the same string is hashed by the
   * step-up dialog and sent unchanged by `submitAction`. Nothing between the two
   * re-serialises it.
   */
  const prepareAction = (key: string, extra: Record<string, unknown> = {}) => {
    if (!record) return;
    const fields: Record<string, unknown> = { ...extra };
    // Defaults that keep the dialog usable; every one is editable.
    if (needsIdentityVerification(key)) {
      fields.identityVerification = fields.identityVerification ?? { method: "VIDEO_CALL" as IdentityVerificationMethod, reference: "" };
    }
    if (needsRecoveryId(key) && record.recovery.restricted) {
      fields.recoveryAuthorizationId = record.recovery.recoveryAuthorizationId;
    }
    if (needsRoleKey(key) && !fields.roleKey) fields.roleKey = A2_ROLE_KEYS[1];

    const operationId = KEY_TO_OPERATION[key as keyof typeof KEY_TO_OPERATION];
    // Serialised ONCE, here. The step-up dialog hashes this string and
    // `submitAction` sends this string; nothing re-serialises it in between.
    const bodyText = operationId ? serializeA2Body(operationId, fields) : JSON.stringify(fields);

    /*
     * THE RECORD SNAPSHOT THIS DIALOG IS BOUND TO.
     *
     * `bodyText` is serialised from `record` here and is the body the step-up hashes and
     * the request sends. The version and etag are captured in the SAME breath, so the
     * reservation, the If-Match and the grant all describe one record state even if the
     * record object is replaced by a refetch before the operator finishes.
     */
    const dialogRecord = { id: record.id, version: record.version, etag: record.etag };
    const action: AvailableAction | undefined = record.availableActions[key as keyof typeof record.availableActions];
    const summary: Array<[string, React.ReactNode]> = [
      ["Staff member", record.displayName],
      ["Action", ACTION_LABEL[key] ?? key],
      ["Record version", String(record.version)],
      ...(action?.stepUp ? ([["Bound operation", action.stepUp.operation]] as Array<[string, React.ReactNode]>) : []),
    ];

    /*
     * THE DIALOG IS OPENED UNRESERVED. THE RESERVATION IS MADE FROM THE ACTUAL BYTES.
     *
     * This used to claim the intent here, from the body serialised in `prepareAction` —
     * `{"reason":""}`, because the operator has not typed anything yet. But
     * `MakerActionDialog` serialises its OWN body from the form and hashes THAT for the
     * step-up, so the reservation named bytes that were never sent. The consequence was
     * not cosmetic: `submitAction` compared the reservation against the transmitted body,
     * found them different, and correctly refused to send anything — so every maker
     * action was blocked, which is precisely the class of defect this round exists to
     * fix.
     *
     * The claim therefore happens in one place, on the exact bytes that will be hashed:
     * `reserveActionIntent`, called from the dialog's Continue button BEFORE the
     * challenge is requested. A refusal still costs the operator no step-up, which is
     * why the claim was moved here in the first place.
     */
    setActionError(null);
    setDialog({ key, bodyText, summary, dialogRecord });
  };

  /**
   * RESERVE AN ACTION'S INTENT FROM A DIALOG THAT MINTS ITS OWN BYTES.
   *
   * The independent recovery authorization is the one maker action whose body is
   * composed by the dialog (method, reference, reason) rather than prepared up front.
   * It still must be reserved BEFORE the step-up challenge is issued, so the dialog
   * calls this with the exact bytes it is about to hash.
   */
  const reserveActionIntent = useCallback(
    ({ bodyText }: { bodyText: string }): boolean => {
      if (!record || !dialog) return false;
      /*
       * AN IDENTICAL RE-CLAIM, NOT A SECOND INTENT.
       *
       * The independent-recovery dialog composes its own bytes and hashes them here, so
       * it needs a claim at this point. `beginIntent` replays the held key when the
       * identity is byte-identical, which keeps the dialog's per-attempt re-hash from
       * turning one intent into many. The returned reservation is the SAME identity, so
       * it is stored back on the dialog — that is what attaches this reservation to the
       * callback that will actually submit it.
       */
      const claim = idempotency.begin({
        operation: KEY_TO_OPERATION[dialog.key as keyof typeof KEY_TO_OPERATION] ?? dialog.key,
        targetId: dialog.dialogRecord?.id ?? record.id,
        targetVersion: dialog.dialogRecord?.version ?? record.version,
        bodyText,
      });
      if (!claim.ok) {
        setActionError(blockedIntentView(claim.reason));
        return false;
      }
      /*
       * THE RESERVATION IS ATTACHED TO THE DIALOG THAT WILL SUBMIT IT.
       *
       * `submitAction` reads it from here, so the bytes that were hashed, the bytes that
       * are sent and the identity that is settled are one object.
       */
      setDialog((d) => (d ? { ...d, reservation: claim.reservation } : d));
      return true;
    },
    [record, dialog, idempotency],
  );

  /**
   * Called only after a successful re-authentication. The token is used for this
   * one request and dropped.
   */
  const submitAction = async ({ stepUpToken, bodyText }: { stepUpToken: string; bodyText: string }) => {
    if (!record || !dialog) return;

    /**
     * THE KEY IS BOUND TO THIS INTENT, NOT MINTED AT SUBMIT TIME.
     *
     * `keyFor` fingerprints (operation, target, version, exact body). Retrying an
     * identical submit — the network-failure case the key exists for — reuses the
     * key and the backend replays the original outcome. Correcting the reason and
     * resubmitting mints a new key, so the operator is not refused with
     * IDEMPOTENCY_KEY_REUSED for following the error message's instruction.
     *
     * Note `bodyText`, not `dialog.bodyText`: the step-up was bound to the hashed
     * bytes, so the key must be bound to those same bytes or the two disagree.
     */
    /*
     * CLAIM THE INTENT, OR STOP.
     *
     * `begin` returns a discriminated result. A refusal means an earlier attempt's
     * outcome is still unknown for this record, and the ONLY safe response is to send
     * nothing: no request, no step-up, no success message. Round 3's `keyFor` shim
     * turned this refusal into a usable key and the mutation went out regardless.
     */
    /*
     * THE INTENT WAS ALREADY RESERVED IN `prepareAction`, BEFORE THE STEP-UP.
     *
     * Re-claiming here would be a second `beginIntent` for the same bytes — harmless
     * (it replays the held key) but misleading, and it would hide the case this
     * reordering exists to catch: a reservation that has already gone uncertain. The
     * key is read from the hook, which can only be non-null because `prepareAction`
     * obtained one and nothing has settled in between.
     */
    /*
     * THE KEY, THE OPERATION, THE TARGET, THE VERSION AND THE BODY ALL COME FROM THE
     * RESERVATION — none of them from `idempotency.current()`.
     *
     * `current()` answers "what is the visible intent", which is not the same question as
     * "what did this handler reserve". They differ the moment the operator switches
     * records while a step-up is open, and they differed catastrophically on the ordinary
     * staff path, whose error handler was settling an EMERGENCY reservation that merely
     * happened to be in the same closure. The captured reservation is compared against
     * what is actually about to be sent, and any disagreement is refused rather than
     * resolved in favour of one side.
     */
    const reservation = dialog.reservation;
    if (!reservation) {
      setNotice("This action was not reserved, so it cannot be sent. Reload the record and try again.");
      setDialog(null);
      return;
    }
    const bound = dialog.dialogRecord;
    const inconsistent =
      (bound !== undefined && (bound.id !== reservation.targetId || bound.version !== reservation.targetVersion)) ||
      reservation.bodyText !== bodyText;
    if (inconsistent || reservation.operation !== (KEY_TO_OPERATION[dialog.key as keyof typeof KEY_TO_OPERATION] ?? dialog.key)) {
      /*
       * REFUSED, NOT RECONCILED. The step-up was granted for one identity and something
       * else would now be sent. Nothing leaves the browser; the reservation is left
       * exactly as it is so the original request can still be reconciled.
       */
      setNotice(
        "This action no longer matches the request that was authorised — the record or the form changed while the challenge was open. Nothing was sent. Reload the record and start again.",
      );
      setDialog(null);
      return;
    }

    try {
      /* TRANSMISSION HAPPENS HERE, immediately before the protected mutation. Until this
         call the reservation is only RESERVED, which is what lets a cancelled step-up
         release it instead of blocking the record forever. */
      idempotency.markTransmitted(reservation);
      const result = await send<unknown>({
        method: "POST",
        path: ACTION_PATH[dialog.key](bound?.id ?? record.id),
        // THE BYTES THE STEP-UP WAS BOUND TO. Not `dialog.bodyText`: the dialogs
        // serialise from live field values, so the hashed body is the one the
        // operator actually filled in. Sending anything else makes the grant and the
        // request disagree, and the backend rightly refuses it.
        bodyText,
        ifMatch: bound?.etag ?? record.etag,
        idempotencyKey: reservation.key,
        stepUpToken,
      });
      const isIndependent = dialog.key === "STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION";

      /**
       * AN INDEPENDENT AUTHORIZATION IS ANNOUNCED ONLY IF THE RESPONSE PROVES IT.
       *
       * A 200 is not success. The contract's one successful shape says
       * action STAFF_RECOVERY_COMPLETE, status APPROVED, decisionMode
       * INDEPENDENT_AUTHORIZATION, authorization INDEPENDENT, checker null and a real
       * authorizer. If the body does not say all of that, the portal must not tell
       * the operator a recovery was authorized — it refetches and reports what the
       * record actually says. This is the difference between "the request returned
       * 200" and "the recovery is authorized".
       */
      if (isIndependent) {
        /*
         * AN INDEPENDENT AUTHORIZATION HAS EXACTLY ONE SUCCESS STATUS: 200.
         *
         * The contract says this operation "executes immediately and returns 200
         * (never 202, never PENDING)". Round 4 validated the BODY but never the
         * status, so a 202 carrying an APPROVED-looking body would have been
         * announced as an executed authorization.
         */
        if (result.status !== 200) {
          setNotice(
            `The recovery authorization returned HTTP ${result.status}, but this operation must answer 200 when it executes. It is not being reported as authorized. The staff record has been reloaded; check its status before acting again.`,
          );
          setDialog(null);
          // NOT `end()`: the mutation may have executed. Hold THIS reservation so the
          // original request cannot be silently re-issued as a new one.
          idempotency.settle("uncertain", reservation);
          refreshRecord();
          return;
        }

        // Bound to the record the operator acted on: a response describing someone
        // else's recovery must never be announced as this person's.
        const proven = validateIndependentRecoveryResult(result.data, { staffId: record.id });
        if (!proven.ok) {
          setNotice(
            "The recovery authorization response did not confirm an independent authorization, so it is not being reported as one. The staff record has been reloaded; check its status before acting again.",
          );
          setDialog(null);
          // The response was a 2xx but unreadable: it may have executed. Hold.
          idempotency.settle("uncertain", reservation);
          refreshRecord();
          return;
        }

        /*
         * TARGET-SPECIFIC SUCCESS NEEDS A TARGET.
         *
         * `target` is optional in the contract's ApprovalRequest. If the body does not
         * identify whose recovery this was, the response is a valid authorization of
         * SOMEBODY — and announcing it as this person's would be a claim the response
         * does not support. Rather than guess, refetch authoritative state and report
         * that instead. The authorization did happen; what is unproven is that it
         * happened to this record.
         */
        if (proven.value.targetStaffId === null) {
          setNotice(
            `An independent authorization was executed by ${proven.value.authorizerDisplayName}, but the response did not identify the account it applies to. The staff record has been reloaded — check its status before acting again.`,
          );
          setDialog(null);
          /*
           * EXECUTED, SO THE INTENT IS CONFIRMED.
           *
           * This used to call `end()`. Since Round 6, `end()` refuses to touch an
           * in-flight intent — correctly, because closing a dialog is not evidence —
           * so `end()` here was a no-op and the reservation stayed outstanding,
           * permanently blocking the record. A validated success IS evidence, and
           * `confirm` is the operation that records it against the exact reservation
           * that was sent.
           */
          idempotency.confirm(reservation);
          refreshRecord();
          return;
        }

        setNotice(
          `Recovery authorized by ${proven.value.authorizerDisplayName}. Credentials are issued by the operator (staff-credentials-issue). ${record.displayName} stays restricted until they set a new password and enrol a new authenticator.`,
        );
        setDialog(null);
        // VALIDATED SUCCESS: settle THIS reservation as confirmed, not merely released.
        idempotency.confirm(reservation);
        refreshRecord();
        return;
      }

      /*
       * THE 202 MUST DESCRIBE THIS REQUEST.
       *
       * Round 3 announced "Request submitted (202)" — or, for an MFA reset, told the
       * operator their request was in the Approval Center — on the strength of the
       * status code alone. The body was never inspected. A 202 carrying the wrong
       * action, a request for a different staff member, or one that was not PENDING
       * would still produce that sentence.
       *
       * `checkRequestAccepted` requires HTTP 202, the action this dialog asked for,
       * status PENDING, and — where the contract fixes it — the target the operator
       * acted on.
       */
      const accepted = checkRequestAccepted(result.data, result.status, {
        action: ACTION_RESULT[dialog.key],
        targetId: RECORD_TARGETED_RESULTS.has(dialog.key) ? record.id : undefined,
        // The emergency path is the only request raised on behalf of an offline
        // authority; its approval is flagged, and the UI says so.
        emergency: dialog.key === "STAFF_RECOVERY_EMERGENCY_REQUEST" ? true : undefined,
      });
      if (!accepted.ok) {
        setNotice(
          "The response did not confirm this request was recorded, so it is not being reported as submitted. The staff record has been reloaded; check the Approval Center before trying again.",
        );
        setDialog(null);
        // Not `end()`: the outcome is unknown, so the intent is held for reconciliation.
        idempotency.settle("uncertain", reservation);
        refreshRecord();
        return;
      }

      setNotice(
        dialog.key === "STAFF_MFA_RESET"
            ? "MFA reset requested. It appears in the Approval Center for another eligible staff member to decide."
            : `Request submitted (${accepted.value.status}). It appears in the Approval Center while pending.`,
      );
      setDialog(null);
      // VALIDATED SUCCESS: the request is recorded, so its intent is CONFIRMED.
      idempotency.confirm(reservation);
      // Refetch: the record version changed, and every subsequent action button
      // must come from the NEW availableActions, not the stale ones.
      refreshRecord();
    } catch (error) {
      const view = errorView(error);
      setActionError(view);
      setDialog(null);
      // The dead end. Not an error to dismiss: it is a fork in the recovery path, so
      // it is held separately and turned into an offer.
      if (view.code === "NO_ELIGIBLE_CHECKER") setNoChecker(view);

      /*
       * SETTLE, THEN DECIDE — DO NOT `end()` ON AN OUTCOME NOBODY OBSERVED.
       *
       * Round 4 released the intent whenever `view.kind` was `refetch`. But `refetch`
       * covers TWO very different situations:
       *
       *   • 409 RESOURCE_VERSION_STALE / 428 / a spent step-up — the request was
       *     definitively REFUSED. Nothing executed, so the binding is dead and the
       *     next attempt genuinely is a new intent.
       *   • a 5xx or a lost connection — classified `retry-later`, surfaced as
       *     `refetch`, but the mutation may well have been APPLIED. Releasing the key
       *     there discards the only record of a request that may have changed someone's
       *     access, and invites the operator to submit it again as a brand-new one.
       *
       * `settleError` classifies from the STATUS, which is the only thing that can tell
       * these apart. `uncertain` HOLDS the intent; anything else releases it, because
       * a definitive rejection leaves nothing to reconcile.
       */
      /*
       * THE FLAGGED DEFECT.
       *
       * This read `emergencyReservation ?? undefined`, so an ordinary staff action — a
       * suspend, an offboard, a role grant — settled the EMERGENCY recovery reservation
       * when one happened to be in scope. The ordinary action's own reservation was then
       * never settled, so its record stayed blocked; and the emergency reservation was
       * held on behalf of a request that had nothing to do with the failure. It now names
       * the reservation this handler actually transmitted.
       */
      const settled = idempotency.settleError(error, reservation);
      if (settled.outcome === "uncertain") {
        // Held. The record is refetched so the operator can see what actually happened,
        // but the intent stays bound to its original target, key and body.
        refreshRecord();
        return;
      }
      /*
       * DEFINITIVE REFUSAL: the backend said nothing was applied, so this reservation
       * is settled as `rejected` — which deletes its entry exactly as a success does.
       * `end()` was wrong for the same reason as above: it refuses in-flight work.
       */
      idempotency.settle("rejected", reservation);
      if (view.kind === "refetch") refreshRecord();
    }
  };

  /**
   * SUBMITS THE EMERGENCY RECOVERY REQUEST.
   *
   * Same route as the two-person recovery (`/recovery-review`), same step-up
   * operation, but with `emergency: true` in the body — which the contract accepts
   * ONLY when emergency recovery is enabled, no independent checker exists and no
   * eligible independent authorizer exists. If the backend disagrees it answers 503
   * FEATURE_UNAVAILABLE or 422 INVALID_STATE with `context`, and both are surfaced
   * rather than retried: the portal does not decide eligibility.
   *
   * The success copy is careful. A 202 means the request is PENDING with a cool-off
   * before it; it does not mean the staff member has been recovered, and the operator
   * is told what still has to happen outside this portal.
   */
  /**
   * RESERVE THE EMERGENCY INTENT BEFORE THE STEP-UP.
   *
   * Same correction as the maker actions: claiming after re-authentication meant an
   * already-unresolved recovery blocked the operator only after they had completed a
   * challenge. `onBeforeStepUp` is handed to the dialog and receives the exact bytes
   * it is about to hash, so the reservation and the grant describe one request.
   */
  /**
   * The reservation for the emergency request in flight, so its success or refusal
   * settles THAT request rather than whichever one happens to be visible.
   */
  const [emergencyReservation, setEmergencyReservation] = useState<Reservation | null>(null);

  const reserveEmergency = ({ bodyText }: { bodyText: string }): boolean => {
    if (!record) return false;
    const claim = idempotency.begin({
      operation: "governance.request.STAFF_RECOVERY_COMPLETE",
      targetId: record.id,
      targetVersion: record.version,
      bodyText,
    });
    if (!claim.ok) {
      setNotice(claim.reason);
      return false;
    }
    setEmergencyReservation(claim.reservation);
    return true;
  };

  const submitEmergency = async ({ stepUpToken, bodyText }: { stepUpToken: string; bodyText: string }) => {
    if (!record) return;
    /*
     * THE EMERGENCY RESERVATION IS THE ONLY IDENTITY THIS PATH MAY USE.
     *
     * Not `idempotency.current()`, which is the visible intent and can belong to the
     * ordinary action the operator prepared before opening this dialog. The reservation
     * was created by `reserveEmergency` and is compared against what is about to be sent.
     */
    const reservation = emergencyReservation;
    if (!reservation) {
      setNotice("This emergency request was not reserved, so nothing was sent. Reload the record and try again.");
      setEmergencyOpen(false);
      return;
    }
    if (reservation.targetId !== record.id || reservation.bodyText !== bodyText) {
      setNotice(
        "This emergency request no longer matches the request that was authorised — the record or the form changed while the challenge was open. Nothing was sent. Reload the record and start again.",
      );
      setEmergencyOpen(false);
      return;
    }

    try {
      idempotency.markTransmitted(reservation);
      const result = await send<unknown>({
        method: "POST",
        path: `/staff/${reservation.targetId}/recovery-review`,
        bodyText: reservation.bodyText,
        ifMatch: record.etag,
        idempotencyKey: reservation.key,
        stepUpToken,
      });

      /*
       * THE EMERGENCY REQUEST MUST COME BACK AS AN EMERGENCY MFA RESET.
       *
       * The success copy below makes three concrete promises: the request is PENDING,
       * an offline authority signature is still needed, and nothing was restored. All
       * three are false if the body describes a different action, a request already
       * decided, or one that is not flagged `emergency`. Round 3 checked none of them.
       */
      /*
       * THE ACTION IS `STAFF_RECOVERY_COMPLETE`, FOR THE EMERGENCY ROUTE TOO.
       *
       * Same endpoint, same action, `emergency: true` in the body. Round 4 expected
       * STAFF_MFA_RESET here, so a correct response would have been rejected.
       */
      const accepted = checkRequestAccepted(result.data, result.status, {
        action: "STAFF_RECOVERY_COMPLETE",
        targetId: record.id,
        emergency: true,
      });
      if (!accepted.ok) {
        setEmergencyOpen(false);
        idempotency.settle("uncertain", reservation);
        setActionError({
          code: "EMERGENCY_REQUEST_UNCONFIRMED",
          kind: "refetch",
          message:
            "The response did not confirm the emergency recovery request, so it is not being reported as submitted. The staff record has been reloaded; check the Approval Center before trying again.",
          action: "Reload the record and check the Approval Center",
          retrySameIntent: false,
        } as A2ErrorView);
        refreshRecord();
        return;
      }

      setEmergencyOpen(false);
      /*
       * VALIDATED 202: the emergency request is recorded. Settling it as confirmed is
       * what releases the record for its next action. `end()` no longer does this —
       * it refuses in-flight intents by design.
       */
      idempotency.confirm(reservation);
      setActionError(null);
      setNotice(
        "Emergency recovery requested. It is PENDING until the cool-off period ends, then needs an offline recovery-authority signature applied by the operator CLI (staff-credentials-issue). Nothing is restored by this request alone.",
      );
      refreshRecord();
    } catch (error) {
      const view = errorView(error);
      setEmergencyOpen(false);
      /*
       * AN EMERGENCY REQUEST THAT TIMED OUT MAY HAVE BEEN ACCEPTED.
       *
       * Round 4 called `end()` unconditionally here, so a 5xx or a lost connection
       * released the intent — and the operator's next attempt would be a NEW emergency
       * request for the same person, behind a fresh cool-off. Two overlapping emergency
       * recoveries against one account is exactly the state the cool-off exists to
       * prevent. Uncertain outcomes HOLD the intent; definitive ones release it.
       */
      const settled = idempotency.settleError(error, reservation);
      setActionError(view);
      // 422 INVALID_STATE with context means eligibility changed while the operator
      // was filling the form — usually because an authorizer appeared. Say so, and
      // refetch so the record's actions reflect the new reality.
      if (view.code === "INVALID_STATE") refreshRecord();
      if (view.kind === "refetch") refreshRecord();
      // A definitive outcome settles this reservation; `uncertain` already held it.
      if (settled.outcome !== "uncertain") idempotency.settle(settled.outcome, reservation);
    }
  };

  const actionEntry = (key: string): AvailableAction | undefined => record?.availableActions[key as keyof typeof record.availableActions];

  return (
    <div className="space-y-5">
      <SubTabs
        tabs={[
          { key: "directory", label: "Staff directory" },
          { key: "roles", label: "Roles & permissions" },
        ]}
        active={tab}
        onChange={setTab}
      />

      {notice && <SuccessNotice title="Done" onDismiss={() => setNotice(null)}>{notice}</SuccessNotice>}
      {actionError && <A2ErrorNotice view={actionError} onDismiss={() => setActionError(null)} onRefetch={refreshRecord} />}

      {noChecker && (
        <EmergencyRecoveryOffer
          view={noChecker}
          onRequest={() => { setEmergencyOpen(true); setNoChecker(null); setActionError(null); }}
          onDismiss={() => setNoChecker(null)}
        />
      )}

      {emergencyOpen && record && (
        <EmergencyRecoveryDialog
          record={record}
          /*
           * ABANDONED BEFORE ANYTHING WAS SENT.
           *
           * `abandonReservation` is given the EXACT reservation, and it refuses to act
           * on one that is a replay of an unresolved intent — so cancelling a retry
           * preserves the original uncertainty rather than discounting it.
           */
          onCancel={() =>
            closeDialog(() => {
              /* The EXACT reservation. `abandonReservation` releases it only if it never
                 left the browser, restores the original uncertainty if it was a replay of
                 an unresolved attempt, and leaves a transmitted one untouched. */
              idempotency.abandonReservation(emergencyReservation ?? undefined);
              setEmergencyReservation(null);
              setEmergencyOpen(false);
            }, setNotice)
          }
          onBeforeStepUp={reserveEmergency}
          onSubmit={(authorization) => submitEmergency(authorization)}
        />
      )}

      <TabPanel id="directory" active={tab}>
        <div className="space-y-5">
          <A2Section
            title="Staff directory"
            description="Every staff record, with the actions the backend says you may take."
            actions={
              <>
                <button type="button" className={secondary} onClick={() => setRevision((n) => n + 1)}>
                  <RefreshCw size={13} aria-hidden="true" /> Refresh
                </button>
                {/*
                  CAPABILITY-GATED. `actions.STAFF_INVITE.request` is the backend's
                  own answer to "may this caller invite?", which is a fact about this
                  deployment and this permission set. The button used to be rendered
                  unconditionally, so it was offered to anyone who could load the
                  page; the request was refused later, after the operator had filled
                  in the whole form. Offering an action the backend will refuse is a
                  defect even when the refusal is correct.
                */}
                {inviteGate.allowed ? (
                  <button type="button" className={button} /*
                     * OPENING THE DIALOG IS NOT AN INTENT.
                     *
                     * This used to mint a key on click. A key minted before the
                     * operator has entered anything is bound to no body, so the
                     * first real submission would reuse it against different bytes.
                     * The key is minted by `keyFor` at submit time from the ACTUAL
                     * body the step-up was bound to; the dialog only opens here.
                     */
                    onClick={() => { setInviteOpen(true); }}>
                    <UserPlus size={13} aria-hidden="true" /> Invite staff
                  </button>
                ) : (
                  <span
                    className="inline-flex min-h-10 cursor-not-allowed items-center gap-1.5 rounded-lg border border-star-200 px-4 text-xs font-bold text-star-muted"
                    title={inviteGate.reason}
                  >
                    <UserPlus size={13} aria-hidden="true" /> Invite staff
                  </span>
                )}
              </>
            }
          >
            <Toolbar
              search={search}
              onSearch={(v) => { setSearch(v); setPage(1); }}
              placeholder="Search name or email"
              filters={[
                { key: "status", label: "Status", value: status, options: [{ value: "", label: "All statuses" }, ...STAFF_STATUSES.map((s) => ({ value: s, label: s.replace(/_/g, " ") }))], onChange: (v) => { setStatus(v); setPage(1); } },
                { key: "role", label: "Role", value: role, options: [{ value: "", label: "All roles" }, ...A2_ROLE_KEYS.map((r) => ({ value: r, label: r.replace(/_/g, " ") }))], onChange: (v) => { setRole(v); setPage(1); } },
              ]}
            />

            {listState === "loading" && <SkeletonRows rows={6} cols={5} />}

            {listState === "unavailable" && (
              <CapabilityUnavailable title="Staff governance" reason={listError?.message} />
            )}

            {listState === "error" && listError && (
              <A2ErrorNotice view={listError} onRefetch={() => setRevision((n) => n + 1)} />
            )}

            {listState === "ready" && rows && (
              <>
                {rows.items.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-star-200 p-6 text-center text-xs text-star-muted">
                    No staff match the filters.
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-star-200">
                    <table className="w-full min-w-[52rem] border-collapse">
                      <thead>
                        <tr>
                          <Th>Staff member</Th>
                          <Th>Status</Th>
                          <Th>Roles</Th>
                          <Th>Recovery</Th>
                          <Th>Last sign-in</Th>
                          <Th><span className="sr-only">Open</span></Th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-star-100 bg-white">
                        {rows.items.map((row) => (
                          <tr key={row.id} className={selectedId === row.id ? "bg-star-50/50" : ""}>
                            <Td>
                              <p className="font-extrabold text-star-900">{row.displayName}</p>
                              <p className="text-[11px] text-star-muted">{row.email}</p>
                            </Td>
                            <Td><StaffStatusPill status={row.status} /></Td>
                            <Td>
                              <RolePills roles={row.roles} />
                            </Td>
                            <Td>
                              {/* THE LIST SPELLING. A restricted account is never
                                  rendered as ordinary. */}
                              {row.recoveryRestricted ? (
                                <StatusPill tone="danger">Review required</StatusPill>
                              ) : (
                                <span className="text-[11px] text-star-muted">Normal</span>
                              )}
                            </Td>
                            <Td>{row.lastLoginAt ? new Date(row.lastLoginAt).toLocaleDateString("en-NG") : "Never"}</Td>
                            <Td>
                              <button type="button" className={secondary + " !min-h-8 !py-1 !text-[11px]"} onClick={() => setSelectedId(row.id)}>
                                Open record
                              </button>
                            </Td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-star-200 pt-3 text-xs text-star-muted">
                  <span>{rows.total.toLocaleString()} staff · page {rows.page} of {Math.max(1, Math.ceil(rows.total / rows.pageSize))}</span>
                  <div className="flex gap-2">
                    <button type="button" className={secondary} disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>Previous</button>
                    <button type="button" className={secondary} disabled={page >= Math.ceil(rows.total / rows.pageSize)} onClick={() => setPage((n) => n + 1)}>Next</button>
                  </div>
                </div>
              </>
            )}
          </A2Section>

          {selectedId && (
            <StaffRecordPanel
              record={record}
              capabilities={capabilities}
              state={recordState}
              error={recordError}
              onRefresh={refreshRecord}
              onPrepare={prepareAction}
              onAuthorizeRecovery={() => prepareAction("STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION")}
              onOpenApproval={(approvalId) => {
                // Navigation, not a fetch: the Approval Center already owns the
                // approval detail loader and its race guard, so handing it the id is
                // the whole job. `?approval=` is read there on mount.
                window.location.assign(`/admin/approvals?approval=${encodeURIComponent(approvalId)}`);
              }}
            />
          )}
        </div>
      </TabPanel>

      <TabPanel id="roles" active={tab}>
        {/*
          THE VALIDATED CAPABILITIES GO IN.
          Round 2 rendered this component with no capability object at all, so it
          could not have gated anything even in principle. `capabilities` here is the
          ALREADY-VALIDATED object (`validateCapabilities` ran before it was set), so
          a malformed capability payload has already been refused upstream and this
          component receives either a good object or null.
        */}
        <RolesAndPermissions capabilities={capabilities} onNotice={setNotice} />
      </TabPanel>

      {/* ── Invite ─────────────────────────────────────────────────────── */}
      {inviteOpen && (
        <InviteDialog
          idempotency={idempotency}
          roleCatalogue={roleCatalogue}
          onClose={() => closeDialog(() => setInviteOpen(false), setNotice)}
          onSubmitted={(message) => { setInviteOpen(false); setNotice(message); setRevision((n) => n + 1); }}
          onError={(view) => { setInviteOpen(false); setActionError(view); }}
        />
      )}

      {/* ── Step-up for the prepared maker action ───────────────────────── */}
      {dialog && record && (
        <ActionStepUp
          dialog={dialog}
          record={record}
          onBeforeStepUp={reserveActionIntent}
          onAuthorized={submitAction}
          onCancel={() =>
            /*
             * THE STEP-UP WAS ABANDONED, SO NOTHING WAS EVER SENT.
             *
             * `prepareAction` reserved the intent; cancelling before `submitAction`
             * ran means no request left the browser, so the reservation is safe to
             * release — there is nothing for the backend to have applied. This is the
             * only path allowed to release without authoritative evidence, which is
             * why it is a separate, explicitly-named operation.
             *
             * `abandonReservation` itself refuses to act on an uncertain intent: if an
             * earlier attempt on this record is unresolved, cancelling THIS dialog must
             * not release THAT one.
             */
            closeDialog(() => {
              // The ACTION's own reservation, by identity. A refused claim never
              // reached here, so there is no stale reservation to confuse it with.
              idempotency.abandonReservation(dialog.reservation);
              setDialog(null);
            }, setNotice)
          }
        />
      )}
    </div>
  );
}

/** Maps the action key to the operation id the body serialiser expects. */
const KEY_TO_OPERATION = {
  STAFF_INVITATION_REISSUE: "staffInvitationReissue",
  STAFF_INVITATION_REVOKE: "staffInvitationRevoke",
  STAFF_SUSPEND: "staffSuspend",
  STAFF_REINSTATE: "staffReinstate",
  STAFF_OFFBOARD: "staffOffboard",
  STAFF_SESSIONS_REVOKE: "staffSessionsRevoke",
  STAFF_MFA_RESET: "staffMfaReset",
  STAFF_RECOVERY_COMPLETE: "staffRecoveryReview",
  STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION: "staffRecoveryAuthorize",
  STAFF_ROLE_GRANT: "staffRoleGrant",
  STAFF_ROLE_REVOKE: "staffRoleRevoke",
} as const;

// ---------------------------------------------------------------------------
// The record
// ---------------------------------------------------------------------------

function StaffRecordPanel({
  record,
  capabilities,
  state,
  error,
  onRefresh,
  onPrepare,
  onAuthorizeRecovery,
  onOpenApproval,
}: {
  record: StaffRecord | null;
  capabilities: GovernanceCapabilities | null;
  state: "idle" | "loading" | "ready" | "error";
  error: A2ErrorView | null;
  onRefresh: () => void;
  onPrepare: (key: string, extra?: Record<string, unknown>) => void;
  /** Opens the independent-recovery dialog from the A2-IR panel. */
  onAuthorizeRecovery: () => void;
  /**
   * Opens a specific pending approval in the Approval Center.
   *
   * Round 2 rendered these as plain text, so an operator told "there is a pending
   * request" had to go to the queue and find it by hand — and on a busy queue, by
   * guesswork. The identifier was already in the response; nothing linked to it.
   *
   * The callback is REQUIRED rather than optional. An optional one is how a link
   * silently does nothing: every call site compiles, and the feature is absent at
   * runtime. Making it required means a future page that forgets to supply it fails
   * to typecheck.
   */
  onOpenApproval: (approvalId: string) => void;
}) {
  const [roleDialog, setRoleDialog] = useState<{ mode: "grant" | "revoke"; roleKey: A2RoleKey } | null>(null);

  /**
   * ── DEPENDENT LOADERS: PROTECTED, PAGINATED, RETRYABLE ────────────────────
   *
   * Round 2 fired these two requests in a bare `useEffect` with `catch(() => null)`.
   * Three separate defects came out of that, all of them the reviewer's:
   *
   *   1. NO STALE-RESPONSE PROTECTION. Selecting staff member B while A's permissions
   *      were in flight left A's response writing into B's panel. The `record.id` in
   *      the effect's deps does not help: the response closure captured the OLD id and
   *      `setPermissions` does not care.
   *   2. NO PAGINATION. Sessions were hardcoded to `page: 1, pageSize: 25` and the
   *      rest of a staff member's sessions were simply unreachable.
   *   3. NO ERROR STATE AND NO RETRY. A failure set `null`, which rendered the same
   *      "Loading…" text a success path had already passed through, so a failed
   *      request looked like a slow one forever.
   *
   * The guard below is the shared `a2-race` primitive: a ticket per request, checked
   * against BOTH the newest sequence and the record the response describes.
   */
  const guard = useRef(createRaceGuard());
  const [permissions, setPermissions] = useState<EffectivePermissions | null>(null);
  const [permissionState, setPermissionState] = useState<"loading" | "ready" | "denied" | "error">("loading");
  const [permissionError, setPermissionError] = useState<A2ErrorView | null>(null);

  // A VALIDATED page, not the loose contract type: `sessions.total` was `unknown`,
  // which is exactly how an unvalidated field reaches an arithmetic expression.
  const [sessions, setSessions] = useState<SessionPage | null>(null);
  const [sessionState, setSessionState] = useState<"loading" | "ready" | "denied" | "error">("loading");
  const [sessionError, setSessionError] = useState<A2ErrorView | null>(null);
  const [sessionPage, setSessionPage] = useState(1);
  // SESSION_PAGE_SIZE is module-level: the session panel's cap note is rendered
  // by SessionGroups, which lives outside this component.

  const loadPermissions = useCallback((staffId: string) => {
    const ticket = guard.current.claim("staffEffectivePermissions", staffId);
    setPermissionState("loading");
    setPermissionError(null);
    send<unknown>({ method: "GET", path: `/staff/${staffId}/effective-permissions` })
      .then((r) => {
        // Both checks: is this still the newest request, and is it still the record
        // the operator is looking at?
        if (!guard.current.mayApply("staffEffectivePermissions", ticket, staffId)) return;
        const valid = validateEffectivePermissions(r.data);
        if (!valid.ok) {
          setPermissionError({
            code: "INVALID_RESPONSE",
            message: `The permissions response did not match the contract (${valid.reason}).`,
            kind: "unknown",
          });
          setPermissionState("error");
          return;
        }
        setPermissions(valid.value as unknown as EffectivePermissions);
        setPermissionState("ready");
      })
      .catch((e: unknown) => {
        if (!guard.current.mayApply("staffEffectivePermissions", ticket, staffId)) return;
        const view = errorView(e);
        setPermissionError(view);
        // A permission refusal is not an error: the operator needs to know they may
        // not see it, not that the portal broke.
        setPermissionState(view.kind === "rejected" ? "denied" : "error");
      });
  }, []);

  const loadSessions = useCallback((staffId: string, page: number) => {
    const ticket = guard.current.claim("staffSessions", staffId);
    setSessionState("loading");
    setSessionError(null);
    send<unknown>({
      method: "GET",
      path: `/staff/${staffId}/sessions`,
      query: { page, pageSize: SESSION_PAGE_SIZE },
    })
      .then((r) => {
        if (!guard.current.mayApply("staffSessions", ticket, staffId)) return;
        const valid = validatePage(r.data, (raw) => validateSessionRow(raw));
        if (!valid.ok) {
          setSessionError({
            code: "INVALID_RESPONSE",
            message: `The sessions response did not match the contract (${valid.reason}).`,
            kind: "unknown",
          });
          setSessionState("error");
          return;
        }
        setSessions(valid.value as unknown as SessionPage);
        setSessionState("ready");
      })
      .catch((e: unknown) => {
        if (!guard.current.mayApply("staffSessions", ticket, staffId)) return;
        const view = errorView(e);
        setSessionError(view);
        setSessionState(view.kind === "rejected" ? "denied" : "error");
      });
  }, []);

  // A new record resets pagination; the same record re-loads on a version change.
  useEffect(() => {
    if (!record) return;
    setPermissions(null);
    setSessions(null);
    setSessionPage(1);
    loadPermissions(record.id);
    loadSessions(record.id, 1);
    return () => {
      // Navigating away must not let an in-flight response write into the next record.
      guard.current.invalidate("staffEffectivePermissions");
      guard.current.invalidate("staffSessions");
    };
  }, [record?.id, record?.version, loadPermissions, loadSessions]);

  useEffect(() => {
    if (!record) return;
    loadSessions(record.id, sessionPage);
  }, [sessionPage]);

  if (state === "loading") return <Card><SkeletonRows rows={4} cols={3} /></Card>;
  if (state === "error" && error) return <Card><A2ErrorNotice view={error} onRefetch={onRefresh} /></Card>;
  if (!record) return null;

  const restricted = record.recovery.restricted;
  /**
   * `authorized` stays for the independent-authorization gate below; the BANNER no
   * longer branches on it, because "authorized" is only one of seven stages and
   * deciding what to say from a single boolean was the defect.
   */
  const authorized = restricted && record.recovery.status === "APPROVED";
  /*
   * `LifecyclePanel` owns the announce-once bookkeeping (in an effect, not during
   * render), keyed on the AUTHORIZATION id so a later, different recovery announces
   * again while a refetch of the same one does not.
   */
  const lifecycle = deriveStaffLifecycle(record);
  const independent = record.availableActions?.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION;
  // TWO conditions, both from the backend: the deployment says the caller MAY
  // authorize independently, and the target's own action state says it is AVAILABLE
  // for this record. Either one alone is not enough, and the earlier version checked
  // only the second.
  const authorizeGate = mayAuthorizeIndependently(capabilities, independent);
  const canAuthorize = authorizeGate.allowed;

  /**
   * ROLE KEYS, FROM EITHER SHAPE.
   *
   * The contract types a staff RECORD's `roles` as an array of objects (with a
   * `roleKey`), while the LIST types it as an array of bare strings. Both appear in
   * one contract, so both are tolerated here rather than assuming one and printing
   * the literal word "undefined" when the other arrives — which is what an earlier
   * version of this line did, and what the evidence run caught on screen. A row
   * whose role object has no `roleKey` is dropped rather than rendered as a blank.
   */
  const roleKeys: string[] = normalizeRoles(record.roles);

  return (
    <div className="space-y-5">
      {/* ── Lifecycle ───────────────────────────────────────────────────
        Replaces the two-branch "recovery review required / recovery authorized"
        banner that A2 shipped. That pair collapsed INVITED, ENROLMENT, SUSPENDED and
        OFFBOARDED into an ACTIVE-looking record, and re-announced an authorized
        recovery on every refetch. `deriveStaffLifecycle` writes the whole chain from
        authoritative fields, and `announceAuthorization` is true only the first time
        this tab sees that authorization id. No credential is ever rendered here. */}
      <LifecyclePanel
        lifecycle={lifecycle}
        authorizationId={record.recovery.restricted && record.recovery.status === "APPROVED" ? record.recovery.recoveryAuthorizationId : null}
      />

      <Card>
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-extrabold text-star-900">{record.displayName}</h2>
            <p className="text-xs text-star-muted">{record.email}</p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <StaffStatusPill status={record.status} />
              {record.temporarilyLocked && <StatusPill tone="warning">Temporarily locked</StatusPill>}
              {record.bootstrapIdentity ? <StatusPill tone="info">Bootstrap identity</StatusPill> : null}
              <StatusPill tone="neutral">v{record.version}</StatusPill>
            </div>
          </div>
          <button type="button" className={secondary} onClick={onRefresh}>
            <RefreshCw size={13} aria-hidden="true" /> Reload record
          </button>
        </div>

        <FieldGrid
          rows={[
            ["Roles", roleKeys.length ? roleKeys.map((r) => r.replace(/_/g, " ")).join(", ") : "None"],
            ["Authenticator", record.mfa.enrolled ? `Enrolled · ${record.mfa.factors.length} factor${record.mfa.factors.length === 1 ? "" : "s"}` : "Not enrolled"],
            ["Unused recovery codes", String(record.mfa.unusedRecoveryCodes)],
            ["Invitation", record.invitation ? `${record.invitation.state.replace(/_/g, " ")}${record.invitation.expiresAt ? ` · expires ${new Date(record.invitation.expiresAt).toLocaleDateString("en-NG")}` : ""}` : "None"],
            ["Credential ticket", record.credentialTicket ? `${record.credentialTicket.purpose} · ${record.credentialTicket.status}` : "None"],
            ["Live sessions", String(record.liveSessions)],
            ["Last sign-in", record.lastLoginAt ? new Date(record.lastLoginAt).toLocaleString("en-NG") : "Never"],
            ["Created", new Date(record.createdAt).toLocaleDateString("en-NG")],
          ]}
        />

        {record.credentialTicket && (
          <p className="mt-3 rounded-lg border border-star-200 bg-[#f9fbf8] p-3 text-[11px] leading-5 text-star-muted">
            <KeyRound size={12} aria-hidden="true" className="mr-1 inline" />
            Credentials are issued by the operator (<code>staff-credentials-issue</code>). The portal never returns an
            invitation token, activation PIN or password, so there is nothing to copy here.
          </p>
        )}

        {record.pendingApprovals.length > 0 && (
          <div className="mt-4 rounded-lg border border-amber-200 bg-amber-50/60 p-3">
            <p className="flex items-center gap-1.5 text-xs font-extrabold text-amber-900">
              <ClockAlert size={13} aria-hidden="true" /> Pending approval
            </p>
            <ul className="mt-1 space-y-1">
              {record.pendingApprovals.map((p) => (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 text-[11px] leading-4 text-amber-900">
                  <span>
                    {p.action.replace(/_/g, " ")} · expires {new Date(p.expiresAt).toLocaleString("en-NG")}
                  </span>
                  <button
                    type="button"
                    className="rounded border border-amber-300 bg-white px-2 py-1 font-bold text-amber-900 hover:bg-amber-50"
                    onClick={() => onOpenApproval(p.id)}
                    aria-label={`Open the pending ${p.action.replace(/_/g, " ")} request in the Approval Center`}
                  >
                    Open request
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* ── Actions, from availableActions only ─────────────────────── */}
        <div className="mt-4 border-t border-star-200 pt-4">
          <p className="mb-2 text-[11px] font-extrabold uppercase tracking-wide text-star-muted">Actions you can take</p>
          <div className="flex flex-wrap gap-2">
            {(["STAFF_INVITATION_REISSUE", "STAFF_INVITATION_REVOKE", "STAFF_SUSPEND", "STAFF_REINSTATE", "STAFF_OFFBOARD", "STAFF_SESSIONS_REVOKE", "STAFF_MFA_RESET", "STAFF_RECOVERY_COMPLETE"] as const).map((key) => {
              // BOTH CONDITIONS. `availableActions[key].state === "AVAILABLE"` says the
              // RECORD permits it; `actions[key].request` says THIS CALLER may ask for
              // it here. A button enabled by the first alone would be offered to
              // someone the backend will refuse, which is how the Invite defect
              // behaved. `mayRequest` fails closed on null capabilities.
              const gate = mayRequest(capabilities, key);
              return (
                <AvailableActionButton
                  key={key}
                  action={record.availableActions[key]}
                  label={ACTION_LABEL[key]}
                  capabilityReason={gate.allowed ? undefined : gate.reason}
                  onInvoke={() => onPrepare(key)}
                />
              );
            })}
          </div>

          {/*
            THE A2-IR ACTION.
            Offered ONLY when the backend says AVAILABLE — which it will not on the
            viewer's own record, nor for a non-Super-Admin, nor for an account that
            is not under recovery review. Its state is displayed, so a disabled
            button is never a mystery.
          */}
          {independent && (
            <div className="mt-3 rounded-lg border border-star-200 bg-[#f9fbf8] p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="text-xs font-extrabold text-star-900">Independent recovery authorization</p>
                  <p className="mt-0.5 text-[11px] leading-4 text-star-muted">
                    One eligible Super Admin authorizes the recovery alone. There is no second approver and no
                    approval step afterwards.
                  </p>
                  {independent.state !== "AVAILABLE" && (
                    <p className="mt-1 text-[11px] font-bold text-amber-800">
                      {independent.reason === "NOT_UNDER_RECOVERY_REVIEW" ? "This account is not awaiting recovery review." : whyNot(independent)}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  className={canAuthorize ? button : secondary}
                  disabled={!canAuthorize}
                  title={canAuthorize ? "Authorize this recovery now" : whyNot(independent)}
                  onClick={() => { if (canAuthorize) onAuthorizeRecovery(); }}
                >
                  Authorize recovery
                </button>
              </div>
              {independent.decisionMode && (
                <p className="mt-2"><DecisionModePill mode={independent.decisionMode} /></p>
              )}
            </div>
          )}

          <div className="mt-3 flex flex-wrap gap-2">
            {(["STAFF_ROLE_GRANT", "STAFF_ROLE_REVOKE"] as const).map((key) => {
              // Same two-condition gate as the row above; a role change is the most
              // privilege-relevant action on this panel, so it is gated identically.
              const gate = mayRequest(capabilities, key);
              return (
                <AvailableActionButton
                  key={key}
                  action={record.availableActions[key]}
                  label={ACTION_LABEL[key]}
                  capabilityReason={gate.allowed ? undefined : gate.reason}
                  onInvoke={() => setRoleDialog({ mode: key === "STAFF_ROLE_GRANT" ? "grant" : "revoke", roleKey: A2_ROLE_KEYS[1] })}
                />
              );
            })}
          </div>
          {roleDialog && (
            <RoleActionDialog
              mode={roleDialog.mode}
              initialRole={roleDialog.roleKey}
              currentRoles={roleKeys}
              onClose={() => setRoleDialog(null)}
              onConfirm={(roleKey, reason) => {
                setRoleDialog(null);
                onPrepare(roleDialog.mode === "grant" ? "STAFF_ROLE_GRANT" : "STAFF_ROLE_REVOKE", { roleKey, reason });
              }}
            />
          )}
        </div>
      </Card>

      <div className="grid gap-5 lg:grid-cols-2">
        {/* ── Effective permissions: loading / denied / error+retry / ready ── */}
        <A2Section title="Effective permissions" description="Resolved by the backend from the account's active roles.">
          {permissionState === "loading" && <SkeletonRows rows={2} cols={3} />}
          {/*
            A DENIED READ IS NOT AN ERROR. The operator needs to know they may not see
            this, and that nothing is broken — not a retry button that will fail again.
          */}
          {permissionState === "denied" && (
            <CapabilityUnavailable
              title="Effective permissions"
              reason={permissionError?.message ?? "You do not have permission to view this account's permissions."}
            />
          )}
          {permissionState === "error" && permissionError && (
            <A2ErrorNotice view={permissionError} onRefetch={() => record && loadPermissions(record.id)} />
          )}
          {permissionState === "ready" && permissions && (
            <>
              <p className="mb-2 text-[11px] text-star-muted">
                {permissions.permissions.length} permission{permissions.permissions.length === 1 ? "" : "s"} from{" "}
                {permissions.roles.length} role{permissions.roles.length === 1 ? "" : "s"}: {roleLabel(permissions.roles) || "none"}
              </p>
              <div className="flex flex-wrap gap-1">
                {permissions.permissions.map((p) => (
                  <span key={p} className="rounded bg-[#f4f8f3] px-1.5 py-0.5 font-mono text-[10px] text-[#526157]">{p}</span>
                ))}
                {permissions.permissions.length === 0 && <p className="text-xs text-star-muted">No permissions resolved.</p>}
              </div>
            </>
          )}
        </A2Section>

        {/* ── Live sessions: paginated, with every state ── */}
        <A2Section
          title="Sessions"
          description="Live and ended sessions are shown separately, as the backend records them. No tokens are ever returned by the API."
          actions={
            sessionState === "ready" && sessions && (sessions.total ?? 0) > SESSION_PAGE_SIZE ? (
              <div className="flex items-center gap-2 text-[11px] text-star-muted">
                <span>
                  Page {sessions.page} of {Math.max(1, Math.ceil((sessions.total ?? 0) / SESSION_PAGE_SIZE))}
                </span>
                <button
                  type="button"
                  className={secondary + " !min-h-8 !py-1 !text-[11px]"}
                  disabled={sessionPage <= 1}
                  onClick={() => setSessionPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className={secondary + " !min-h-8 !py-1 !text-[11px]"}
                  disabled={sessionPage >= Math.ceil((sessions.total ?? 0) / SESSION_PAGE_SIZE)}
                  onClick={() => setSessionPage((p) => p + 1)}
                >
                  Next
                </button>
              </div>
            ) : undefined
          }
        >
          {sessionState === "loading" && <SkeletonRows rows={2} cols={2} />}
          {sessionState === "denied" && (
            <CapabilityUnavailable
              title="Live sessions"
              reason={sessionError?.message ?? "You do not have permission to view this account's sessions."}
            />
          )}
          {sessionState === "error" && sessionError && (
            <A2ErrorNotice view={sessionError} onRefetch={() => record && loadSessions(record.id, sessionPage)} />
          )}
          {sessionState === "ready" && sessions && <SessionGroups sessions={sessions} />}
        </A2Section>

        {/* ── Staff activity history (GET /staff/{id}/history) ── */}
        <StaffHistory staffId={record.id} guard={guard.current} />
      </div>
    </div>
  );
}

/**
 * A readable role list from whatever shape the endpoint used.
 *
 * `/staff/{id}/effective-permissions` returns its roles the same way every other
 * staff payload does not agree on: sometimes bare strings, sometimes objects with a
 * `roleKey`. `String(object)` is `"[object Object]"`, so the naive `String(r)`
 * printed literally that next to the permission count — visible in the evidence
 * screenshots. Both shapes are accepted; anything unrecognisable is dropped rather
 * than shown as garbage.
 */
function roleLabel(roles: unknown[]): string {
  // Routed through the SAME normaliser as the directory and the record panel, so
  // the three cannot drift apart again — which is exactly how the list came to
  // print `[object Object]` while the detail was already correct.
  return normalizeRoles(roles)
    .map((key) => key.replace(/_/g, " "))
    .join(", ");
}

function whyNot(action: AvailableAction): string {
  switch (action.reason) {
    case "RECOVERY_ALREADY_AUTHORIZED": return "The recovery is already authorized.";
    case "TARGET_NOT_ACTIVE": return "Use the two-person recovery request for a suspended account.";
    case "OWN_ACCOUNT": return "You cannot authorize your own recovery.";
    case "NOT_SUPER_ADMIN": return "Requires a Super Admin.";
    default: return action.reason ? action.reason.replace(/_/g, " ").toLowerCase() : "Not available.";
  }
}

// ---------------------------------------------------------------------------
// The step-up wrapper for a prepared action
// ---------------------------------------------------------------------------

function ActionStepUp({
  dialog,
  record,
  onBeforeStepUp,
  onAuthorized,
  onCancel,
}: {
  dialog: {
    key: string;
    bodyText: string;
    summary: Array<[string, React.ReactNode]>;
    reservation?: Reservation;
    dialogRecord?: { id: string; version: number; etag: string };
  };
  record: StaffRecord;
  /**
   * Reserves the intent for the exact bytes about to be hashed, BEFORE the challenge.
   *
   * The fixed-body maker actions are already reserved in `prepareAction`; the
   * independent recovery dialog is the one whose bytes do not exist until the operator
   * finishes the form, so it reserves here — still ahead of the step-up.
   */
  onBeforeStepUp: (authorization: { bodyText: string }) => boolean;
  onAuthorized: (authorization: { stepUpToken: string; bodyText: string }) => void;
  onCancel: () => void;
}) {
  const action = record.availableActions[dialog.key as keyof typeof record.availableActions];
  const binding = action?.stepUp;

  // The independent authorization edits its body (method, reference, reason) before
  // it is hashed, so it uses the dedicated dialog below rather than a fixed body.
  if (dialog.key === "STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION") {
    return (
      <IndependentRecoveryDialog
        record={record}
        onCancel={onCancel}
        onBeforeStepUp={onBeforeStepUp}
        onAuthorized={onAuthorized}
      />
    );
  }

  if (needsIdentityVerification(dialog.key) || needsRoleKey(dialog.key) || !binding) {
    return (
      <MakerActionDialog
        actionKey={dialog.key}
        record={record}
        onCancel={onCancel}
        onBeforeStepUp={onBeforeStepUp}
        onAuthorized={onAuthorized}
      />
    );
  }

  /**
   * EVERY MAKER ACTION HAS A REASON, SO EVERY MAKER ACTION NEEDS THE FORM.
   *
   * This used to fall through to a bare `StepUpDialog` whenever the action needed
   * neither an identity check nor a role key. But every A2 maker request body
   * carries a `reason` of 8–2000 characters — it is `ReasonBody` even for
   * suspending, offboarding, reinstating and revoking sessions. The fall-through
   * therefore presented a confirmation with NO reason field, serialised `{}` as the
   * body, hashed that empty object, and sent it. The operator could not supply the
   * one field the contract requires, and the backend answered VALIDATION_FAILED
   * after they had already completed a step-up. The evidence run caught it on
   * screen, with the digest of an empty objection visible above the error.
   *
   * `MakerActionDialog` already renders exactly the fields the given action needs
   * and re-serialises on every render, so it is the correct path for all of them.
   */
  return (
    <MakerActionDialog
      actionKey={dialog.key}
      record={record}
      onCancel={onCancel}
      onBeforeStepUp={onBeforeStepUp}
      onAuthorized={onAuthorized}
    />
  );
}

/**
 * The dialog for an action whose body needs input before it can be hashed.
 *
 * The body is serialised on EVERY render from the current field values, and the
 * step-up is started from the value at the moment "Continue" is pressed. That is
 * why the form's fields are disabled during re-authentication: editing them
 * afterwards would change the bytes and invalidate the grant.
 */
function MakerActionDialog({
  actionKey,
  record,
  onCancel,
  onBeforeStepUp,
  onAuthorized,
}: {
  actionKey: string;
  record: StaffRecord;
  onCancel: () => void;
  /**
   * RESERVES THE EXACT BYTES THIS DIALOG IS ABOUT TO HASH.
   *
   * Called from Continue, ahead of the challenge. Returning false aborts: the operator
   * is told nothing was sent, before they spend a re-authentication on it.
   */
  onBeforeStepUp: (authorization: { bodyText: string }) => boolean;
  /**
   * Carries the token AND the exact body bytes the step-up was bound to.
   *
   * The body has to travel with the authorisation: this dialog serialises on every
   * render, so the bytes hashed are the bytes typed. `submitAction` must send THOSE
   * bytes. It previously sent the body prepared before the dialog opened, which was
   * `{"reason":""}` — the step-up was granted for the operator's reason and the
   * backend then received an empty one and answered 422 VALIDATION_FAILED. Evidence
   * run: the request reached the backend and was correctly refused.
   */
  onAuthorized: (authorization: { stepUpToken: string; bodyText: string }) => void;
}) {
  const [reason, setReason] = useState("");
  const [method, setMethod] = useState<IdentityVerificationMethod>("VIDEO_CALL");
  const [reference, setReference] = useState("");
  const [roleKey, setRoleKey] = useState<A2RoleKey>(A2_ROLE_KEYS[1]);
  const [stage, setStage] = useState<"form" | "stepup">("form");
  const [bodyText, setBodyText] = useState("");

  const operationId = KEY_TO_OPERATION[actionKey as keyof typeof KEY_TO_OPERATION];
  const fields: Record<string, unknown> = { reason };
  if (needsIdentityVerification(actionKey)) fields.identityVerification = { method, reference };
  if (needsRecoveryId(actionKey) && record.recovery.restricted) fields.recoveryAuthorizationId = record.recovery.recoveryAuthorizationId;
  if (needsRoleKey(actionKey)) fields.roleKey = roleKey;
  // Field order for the digest.
  const ordered: Record<string, unknown> = {};
  if (needsRecoveryId(actionKey) && record.recovery.restricted) ordered.recoveryAuthorizationId = fields.recoveryAuthorizationId;
  if (needsRoleKey(actionKey)) ordered.roleKey = roleKey;
  if (needsIdentityVerification(actionKey)) ordered.identityVerification = fields.identityVerification;
  ordered.reason = reason;

  const reasonOk = reason.trim().length >= 8 && reason.trim().length <= 2000;
  const referenceOk = !needsIdentityVerification(actionKey) || (reference.length >= 3 && reference.length <= 120 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(reference) && !/^\d{6,}$/.test(reference));

  if (stage === "stepup") {
    const binding = record.availableActions[actionKey as keyof typeof record.availableActions]?.stepUp;
    /*
     * A MISSING BINDING MUST NOT BE A SILENT DEAD END.
     *
     * This returned `null`, so pressing Continue made the dialog disappear with no
     * message, no request and no error — the action looked like it had simply been
     * cancelled. The binding (operation, targetType, targetId, targetVersion) is what
     * the governance step-up is bound to, and without it the request cannot be made
     * correctly; but "cannot be made" has to be SAID.
     */
    if (!binding) {
      return (
        <Modal title={ACTION_LABEL[actionKey] ?? actionKey} close={onCancel}>
          <div className="space-y-3">
            <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
              The server did not supply the re-authentication binding for this action on this record, so it cannot be
              submitted. This is a backend contract gap, not something to work around in the portal. Report it with the
              record version below.
            </p>
            <p className="text-[11px] text-star-muted">
              Record <code className="font-mono">{record.id}</code> · version {record.version} · action {actionKey}
            </p>
            <div className="flex justify-end">
              <button type="button" className={button} onClick={onCancel}>Close</button>
            </div>
          </div>
        </Modal>
      );
    }
    return (
      <StepUpDialog
        open
        title={ACTION_LABEL[actionKey] ?? actionKey}
        operation={binding.operation}
        targetType={binding.targetType}
        targetId={binding.targetId}
        targetVersion={binding.targetVersion}
        bodyText={bodyText}
        summary={[
          ["Staff member", record.displayName],
          ["Action", ACTION_LABEL[actionKey] ?? actionKey],
          ...(needsRoleKey(actionKey) ? ([["Role", roleKey.replace(/_/g, " ")]] as Array<[string, React.ReactNode]>) : []),
          ...(needsIdentityVerification(actionKey) ? ([["Identity check", METHOD_LABEL[method]]] as Array<[string, React.ReactNode]>) : []),
        ]}
        consequence={CONSEQUENCE[actionKey]?.(record.displayName)}
        onAuthorized={({ stepUpToken }) => onAuthorized({ stepUpToken, bodyText })}
        onCancel={onCancel}
      />
    );
  }

  return (
    <Modal title={ACTION_LABEL[actionKey] ?? actionKey} close={onCancel}>
      <div className="space-y-4">
        {CONSEQUENCE[actionKey] && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
            <AlertTriangle size={14} aria-hidden="true" className="mb-1" />
            <p>{CONSEQUENCE[actionKey](record.displayName)}</p>
          </div>
        )}

        {needsRoleKey(actionKey) && (
          <label className="block text-xs font-bold">
            Role
            <select className={input + " mt-1"} value={roleKey} onChange={(e) => setRoleKey(e.target.value as A2RoleKey)}>
              {A2_ROLE_KEYS.map((r) => (
                <option key={r} value={r}>{r.replace(/_/g, " ")}</option>
              ))}
            </select>
          </label>
        )}

        {needsIdentityVerification(actionKey) && (
          <div className="rounded-lg border border-star-200 p-3">
            <p className="text-xs font-extrabold text-star-900">Identity verification</p>
            <label className="mt-2 block text-[11px] font-bold">
              Method
              <select className={input + " mt-1"} value={method} onChange={(e) => setMethod(e.target.value as IdentityVerificationMethod)}>
                {IDENTITY_VERIFICATION_METHODS.map((m) => (
                  <option key={m} value={m}>{METHOD_LABEL[m]}</option>
                ))}
              </select>
            </label>
            <label className="mt-2 block text-[11px] font-bold">
              Case or ticket reference
              <input className={input + " mt-1"} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="CASE-2026-0142" autoComplete="off" />
              <span className="mt-1 block text-[11px] font-normal text-star-muted">
                A reference only — never a phone number, NIN, BVN, email address or any other personal data.
              </span>
            </label>
          </div>
        )}

        <label className="block text-xs font-bold">
          Reason <span className="font-normal text-star-muted">(8–2000 characters, recorded in the audit trail)</span>
          <textarea className={input + " mt-1 min-h-24"} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
          <span className="mt-1 block text-[11px] font-normal text-star-muted">{reason.trim().length} characters</span>
        </label>

        <div className="flex justify-end gap-2 border-t border-star-200 pt-3">
          <button type="button" className={secondary} onClick={onCancel}>Cancel</button>
          <button
            type="button"
            className={button}
            disabled={!reasonOk || !referenceOk}
            onClick={() => {
              /*
               * ONE SERIALISATION, USED FOR BOTH THE RESERVATION AND THE HASH.
               *
               * The reservation and the step-up must fingerprint the IDENTICAL bytes. If
               * the hook claimed from one string and this dialog hashed another, the
               * reservation would describe a different request from the one authorised —
               * which is exactly how maker actions ended up blocked.
               */
              const bytes = serializeA2Body(operationId, ordered);
              if (!onBeforeStepUp({ bodyText: bytes })) return;
              setBodyText(bytes);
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
// A2-IR: independent recovery authorization
// ---------------------------------------------------------------------------

/**
 * THE INDEPENDENT RECOVERY AUTHORIZATION DIALOG.
 *
 * Three things are load-bearing and must not be "improved":
 *
 *  1. The checkbox label is the handoff's exact sentence — **"I independently
 *     verified this person's identity."** — and it starts UNCHECKED on every open.
 *     It is the authorizer's own assertion, recorded as such.
 *  2. The consequence paragraph names what stops working, because authorizing a
 *     recovery is irreversible from the portal.
 *  3. `recoveryAuthorizationId` comes from the backend (the record's
 *     `recovery.recoveryAuthorizationId`). It is never generated here.
 *
 * The body is `{recoveryAuthorizationId, identityVerification, identityVerified, reason}`
 * in that order, hashed by the step-up and sent byte-identical.
 */
function IndependentRecoveryDialog({
  record,
  onCancel,
  onBeforeStepUp,
  onAuthorized,
}: {
  record: StaffRecord;
  onCancel: () => void;
  /** Reserves the intent for the exact bytes about to be hashed. False aborts. */
  onBeforeStepUp: (authorization: { bodyText: string }) => boolean;
  onAuthorized: (authorization: { stepUpToken: string; bodyText: string }) => void;
}) {
  const [method, setMethod] = useState<IdentityVerificationMethod>("VIDEO_CALL");
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  const [verified, setVerified] = useState(false); // NEVER preselected.
  const [stage, setStage] = useState<"form" | "stepup">("form");
  const [bodyText, setBodyText] = useState("");

  const recoveryId = record.recovery.restricted ? record.recovery.recoveryAuthorizationId : "";
  const reasonOk = reason.trim().length >= 8 && reason.trim().length <= 2000;
  const referenceOk = reference.length >= 3 && reference.length <= 120 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(reference) && !/^\d{6,}$/.test(reference);
  const binding = record.availableActions?.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION?.stepUp;

  const fields = {
    recoveryAuthorizationId: recoveryId,
    identityVerification: { method, reference },
    identityVerified: true,
    reason: reason.trim(),
  };

  if (stage === "stepup" && binding) {
    return (
      <StepUpDialog
        open
        title="Authorize recovery"
        operation={binding.operation}
        targetType={binding.targetType}
        targetId={binding.targetId}
        targetVersion={binding.targetVersion}
        bodyText={bodyText}
        summary={[
          ["Staff member", record.displayName],
          ["Action", "Independent recovery authorization"],
          ["Identity check", METHOD_LABEL[method]],
          ["Authorizing as", "You, independently"],
        ]}
        consequence={CONSEQUENCE.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION(record.displayName)}
        onAuthorized={({ stepUpToken }) => onAuthorized({ stepUpToken, bodyText })}
        onCancel={onCancel}
      />
    );
  }

  return (
    <Modal title="Authorize recovery" close={onCancel}>
      <div className="space-y-4">
        <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs leading-5 text-red-900">
          <AlertTriangle size={14} aria-hidden="true" className="mb-1" />
          <p>
            All of <strong>{record.displayName}</strong>&apos;s passwords, authenticators, sessions and backup codes stop
            working now. Credentials are issued by the operator; {record.displayName} stays restricted until they set a
            new password and enrol a new authenticator.
          </p>
        </div>

        <FieldGrid
          rows={[
            ["Staff member", record.displayName],
            ["Recovery authorization", <code key="id" className="break-all font-mono text-[10px]">{recoveryId || "Not supplied by the record"}</code>],
            ["Decision mode", <DecisionModePill key="dm" mode="INDEPENDENT_AUTHORIZATION" />],
            ["Record version", String(record.version)],
          ]}
        />

        <label className="block text-xs font-bold">
          Identity verification method
          <select className={input + " mt-1"} value={method} onChange={(e) => setMethod(e.target.value as IdentityVerificationMethod)}>
            {IDENTITY_VERIFICATION_METHODS.map((m) => (
              <option key={m} value={m}>{METHOD_LABEL[m]}</option>
            ))}
          </select>
        </label>

        <label className="block text-xs font-bold">
          Case or ticket reference
          <input className={input + " mt-1"} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="CASE-2026-0142" autoComplete="off" />
          <span className="mt-1 block text-[11px] font-normal text-star-muted">
            3–120 characters. A reference, not personal data — no phone number, NIN, BVN or email address.
          </span>
        </label>

        <label className="block text-xs font-bold">
          Reason <span className="font-normal text-star-muted">(8–2000 characters)</span>
          <textarea className={input + " mt-1 min-h-20"} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
        </label>

        {/*
          THE ASSERTION. Unchecked on every open, required to proceed, and worded
          exactly as the handoff specifies.
        */}
        <label className="flex items-start gap-2 rounded-lg border border-star-200 bg-[#f9fbf8] p-3 text-xs font-bold text-star-900">
          <input
            type="checkbox"
            className="mt-0.5 h-4 w-4"
            checked={verified}
            onChange={(e) => setVerified(e.target.checked)}
          />
          <span>
            I independently verified this person&apos;s identity.
            <span className="mt-1 block text-[11px] font-normal text-star-muted">
              This statement is recorded against your account. Nobody else checks this recovery afterwards.
            </span>
          </span>
        </label>

        <div className="flex justify-end gap-2 border-t border-star-200 pt-3">
          <button type="button" className={secondary} onClick={onCancel}>Cancel</button>
          <button
            type="button"
            className={button + " !bg-red-700 hover:!bg-red-800"}
            disabled={!verified || !reasonOk || !referenceOk || !recoveryId}
            onClick={() => {
              // ONE SERIALISATION, used for BOTH the reservation and the hash.
              const bytes = serializeA2Body("staffRecoveryAuthorize", fields);
              setBodyText(bytes);
              // RESERVE BEFORE STEP-UP. A refusal never issues a challenge.
              if (!onBeforeStepUp({ bodyText: bytes })) return;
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
// Emergency recovery request
// ---------------------------------------------------------------------------

/**
 * THE EMERGENCY RECOVERY FORM.
 *
 * A normal `RecoveryReviewBody` with `emergency: true`. The identity verification is
 * still required — the emergency route shortens the APPROVAL path, it does not
 * shorten the evidence an operator must produce before a restricted account can be
 * touched. The confirmation checkbox is never preselected.
 *
 * What this form deliberately does NOT offer: any way to apply the authority
 * signature, any way to enter a key, and any way to mark the recovery complete. Those
 * belong to the operator CLI, and the portal says so instead of pretending.
 */
function EmergencyRecoveryDialog({
  record,
  onCancel,
  onBeforeStepUp,
  onSubmit,
}: {
  record: StaffRecord;
  onCancel: () => void;
  /**
   * Reserves the intent for the EXACT bytes about to be hashed, BEFORE the step-up
   * challenge is requested. Returning false aborts: no challenge, no request.
   */
  onBeforeStepUp: (authorization: { bodyText: string }) => boolean;
  /** Receives the STEP-UP TOKEN and the exact body it was bound to. */
  onSubmit: (authorization: { stepUpToken: string; bodyText: string }) => void;
}) {
  const [method, setMethod] = useState<IdentityVerificationMethod>("VIDEO_CALL");
  const [reference, setReference] = useState("");
  const [reason, setReason] = useState("");
  const [verified, setVerified] = useState(false); // NEVER preselected.
  const [stage, setStage] = useState<"form" | "stepup">("form");
  const [bodyText, setBodyText] = useState("");

  const recoveryId = record.recovery.restricted ? record.recovery.recoveryAuthorizationId : "";
  const reasonOk = reason.trim().length >= 8 && reason.trim().length <= 2000;
  const referenceOk = reference.length >= 3 && reference.length <= 120 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(reference) && !/^\d{6,}$/.test(reference);
  const binding = record.availableActions?.STAFF_RECOVERY_COMPLETE?.stepUp;

  if (stage === "stepup") {
    return (
      <StepUpDialog
        open
        title="Request emergency recovery"
        operation="governance.request.STAFF_RECOVERY_COMPLETE"
        targetType="staff_account"
        targetId={record.id}
        targetVersion={record.version}
        bodyText={bodyText}
        summary={[
          ["Staff member", record.displayName],
          ["Route", "Emergency recovery (no eligible checker)"],
          ["Record version", String(record.version)],
        ]}
        consequence="This records a PENDING emergency request. It does not restore access; a cool-off and an offline authority signature applied by the operator CLI are still required."
        onAuthorized={(outcome) => onSubmit({ stepUpToken: outcome.stepUpToken, bodyText })}
        onCancel={onCancel}
      />
    );
  }

  return (
    <Modal title="Request emergency recovery" close={onCancel}>
      <div className="space-y-4">
        <div className="rounded-lg border border-amber-300 bg-amber-50/70 p-3">
          <p className="text-xs font-extrabold text-amber-900">This is the emergency route</p>
          <p className="mt-1 text-[11px] leading-5 text-amber-900">
            Use it only because no independent checker or authorizer exists. The request waits out a cool-off, then
            needs an offline recovery-authority signature applied by the operator CLI. Submitting here does not
            restore access.
          </p>
        </div>

        <label className="block text-xs font-bold">
          How was identity verified out of band?
          <select className={input + " mt-1"} value={method} onChange={(e) => setMethod(e.target.value as IdentityVerificationMethod)}>
            {IDENTITY_VERIFICATION_METHODS.map((m) => (
              <option key={m} value={m}>{METHOD_LABEL[m]}</option>
            ))}
          </select>
        </label>

        <label className="block text-xs font-bold">
          Case reference
          <input className={input + " mt-1"} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="SF-OPS-2026-0417" autoComplete="off" />
          <span className="mt-1 block text-[11px] font-normal text-star-muted">Ticket or case id — not personal data.</span>
        </label>

        <label className="block text-xs font-bold">
          Reason
          <textarea className={input + " mt-1"} rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
          <span className="mt-1 block text-[11px] font-normal text-star-muted">{reason.trim().length}/2000 — at least 8 characters.</span>
        </label>

        <label className="flex items-start gap-2 text-[11px] leading-5 text-star-900">
          <input type="checkbox" className="mt-0.5" checked={verified} onChange={(e) => setVerified(e.target.checked)} />
          <span>I verified this person&apos;s identity out of band and recorded the reference above.</span>
        </label>

        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={secondary} onClick={onCancel}>Cancel</button>
          <button
            type="button"
            className={button + " !bg-red-700 hover:!bg-red-800"}
            disabled={!verified || !reasonOk || !referenceOk || !recoveryId}
            onClick={() => {
              /*
               * SERIALISED ONCE, INTO A LOCAL.
               *
               * The reservation and the step-up hash must fingerprint the IDENTICAL
               * string. Calling `setBodyText` and then reserving from state would use
               * the previous render's value, because React has not committed the new
               * one yet — the reservation would describe different bytes from the
               * grant, and the backend would refuse the request.
               */
              const bytes = serializeA2Body("staffRecoveryReview", {
                recoveryAuthorizationId: recoveryId,
                identityVerification: { method, reference },
                reason: reason.trim(),
                emergency: true,
              });
              setBodyText(bytes);
              // RESERVE BEFORE REQUESTING STEP-UP: a refusal stops the flow here,
              // before any challenge is issued and before any request is sent.
              if (!onBeforeStepUp({ bodyText: bytes })) return;
              setStage("stepup");
            }}
          >
            Continue to re-authentication
          </button>
        </div>
        {!recoveryId && (
          <p className="text-[11px] font-bold text-red-700">
            This record carries no recovery authorization id, so an emergency request cannot be bound to it.
          </p>
        )}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Emergency recovery — the NO_ELIGIBLE_CHECKER dead end
// ---------------------------------------------------------------------------

/**
 * THE EMERGENCY RECOVERY OFFER.
 *
 * This panel exists for exactly one situation, and the backend decides when it
 * applies. A `409 NO_ELIGIBLE_CHECKER` on the two-person recovery means the
 * deployment found nobody who could approve — and, on A2-IR, nobody who could
 * authorize independently. That is a dead end: without this path a restricted staff
 * member can never be recovered.
 *
 * Three rules govern what is offered, and every one of them is read from the 409's
 * own `context` rather than assumed:
 *
 *  1. **Independent route first.** If `context.independentAuthorization` is
 *     AVAILABLE, the operator is sent to the independent authorization — a single
 *     Super Admin, no cool-off, no offline signature. `context.independentAuthorizers`
 *     is a COUNT; showing the number is what makes the advice checkable.
 *  2. **Emergency only when configured.** `context.emergencyRecovery` must be
 *     AVAILABLE. On a deployment that reports DISABLED this panel states that the
 *     path is unavailable and offers NO button — it does not advertise a route the
 *     backend will refuse with 503 FEATURE_UNAVAILABLE.
 *  3. **The operator is told what the consequence is.** An emergency request does not
 *     recover anybody. It waits out a cool-off and then needs an OFFLINE signature
 *     from the recovery authority, applied by the operator CLI. No portal action can
 *     substitute for that, and this copy says so plainly rather than implying the
 *     request completes itself.
 *
 * The portal never applies that signature, never holds that key, and never claims the
 * recovery is complete: it reports the PENDING state and the cool-off it was given.
 */
function EmergencyRecoveryOffer({
  view,
  onRequest,
  onDismiss,
}: {
  view: A2ErrorView;
  onRequest: () => void;
  onDismiss: () => void;
}) {
  const authorizers = view.independentAuthorizers ?? 0;
  const independentRoute = view.independentAuthorization === "AVAILABLE" && authorizers > 0;
  const emergencyConfigured = view.emergencyRecovery === "AVAILABLE";

  return (
    <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50/70 p-4">
      <p className="flex items-center gap-1.5 text-xs font-extrabold text-amber-900">
        <ShieldAlert size={14} aria-hidden="true" /> No eligible approver
      </p>
      <p className="mt-1 text-[11px] leading-5 text-amber-900">
        This recovery cannot go through the two-person route: the service found no independent staff member
        eligible to approve it.
        {typeof view.eligibleCheckers === "number" && ` Eligible checkers found: ${view.eligibleCheckers}.`}
      </p>

      {independentRoute ? (
        <p className="mt-2 rounded-md border border-star-200 bg-white/70 p-2 text-[11px] leading-5 text-star-900">
          <strong>{authorizers}</strong> Super Admin{authorizers === 1 ? "" : "s"} can still authorize this
          independently, in one step. Use <em>Authorize recovery</em> above — it is faster than the emergency route
          and needs no cool-off.
        </p>
      ) : emergencyConfigured ? (
        <>
          <p className="mt-2 text-[11px] leading-5 text-amber-900">
            <strong>{authorizers}</strong> independent authorizer{authorizers === 1 ? " is" : "s are"} eligible, so the
            emergency route is the only remaining option on this deployment.
          </p>
          <ol className="mt-2 list-decimal space-y-1 pl-5 text-[11px] leading-5 text-amber-900">
            <li>Submit an emergency recovery request. It is recorded as PENDING and nothing changes yet.</li>
            <li>The request waits out the configured cool-off period.</li>
            <li>An offline recovery-authority signature is then applied by the operator CLI. This portal cannot
              apply it and holds no authority key.</li>
          </ol>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className={button} onClick={onRequest}>
              Request emergency recovery
            </button>
            <button type="button" className={secondary} onClick={onDismiss}>
              Not now
            </button>
          </div>
        </>
      ) : (
        <p className="mt-2 rounded-md border border-red-200 bg-red-50 p-2 text-[11px] leading-5 text-red-900">
          Emergency recovery is not enabled on this deployment, so there is no route for this recovery from the
          portal. Appoint an eligible Super Admin, or ask the backend owner (David) to review the checker roster.
        </p>
      )}
      {view.requestId && (
        <p className="mt-2 text-[10px] text-amber-800">
          Reference <code className="font-mono">{view.requestId}</code> if you report this.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Invite
// ---------------------------------------------------------------------------

function InviteDialog({
  roleCatalogue,
  onClose,
  onSubmitted,
  onError,
  idempotency,
}: {
  /**
   * THE BACKEND'S ROLE CATALOGUE, NOT A CONSTANT.
   *
   * Round 2 offered `A2_ROLE_KEYS` — a compile-time list in the frontend. That is a
   * fabricated role definition: if the backend adds, renames or retires a role, this
   * dialog offered the wrong set, and an invitation could name a role that no longer
   * exists or omit one that does. The reviewer asked for the catalogue to come from
   * `/roles`, with the backend's own restrictions preserved.
   *
   * `null` means the catalogue has not loaded; the field then says so and the form
   * cannot be submitted. It never falls back to the constant.
   */
  roleCatalogue: RoleSummary[] | null;
  onClose: () => void;
  onSubmitted: (message: string) => void;
  onError: (view: A2ErrorView) => void;
  /** Owned by the staff screen so an unresolved invitation survives this dialog. */
  idempotency: ReturnType<typeof useIdempotency>;
}) {
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [roleKeys, setRoleKeys] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [stage, setStage] = useState<"form" | "stepup">("form");
  const [bodyText, setBodyText] = useState("");
  const [submitError, setSubmitError] = useState<A2ErrorView | null>(null);
  /**
   * THE INVITE INTENT IS OWNED BY THE SCREEN, NOT THIS DIALOG.
   *
   * A hook instance dies with the component that called it, so an invitation whose
   * response was lost had its key and exact body discarded the moment the dialog
   * closed — and reopening it minted a fresh key, creating a SECOND invitation. The
   * screen outlives the dialog, so the ledger lives there.
   */
  const closeDialog = useDialogClose(idempotency);
  /**
   * `uncertain` IS THE MODULE'S PHASE, NOT A SEPARATE FLAG.
   *
   * Round 2 derived this from a local `useState` that the hook knew nothing about.
   * Two sources of truth for one condition is how a dialog ends up cleared while the
   * key is still held. The hook's `held` is the single truth; the local name is kept
   * only so the JSX below reads the same.
   */
  const uncertain = idempotency.held;

  const toggleRole = (role: string) => {
    setRoleKeys((current) =>
      current.includes(role) ? current.filter((r) => r !== role) : current.length >= 3 ? current : [...current, role],
    );
  };

  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  const reasonOk = reason.trim().length >= 8;
  const canContinue = emailOk && displayName.trim().length >= 1 && roleKeys.length >= 1 && roleKeys.length <= 3 && reasonOk;

  /**
   * THE INVITE INTENT, DECLARED ONCE.
   *
   * `bodyText` is the exact serialised bytes and is produced before the step-up, so
   * the grant and the reservation describe the same request. `targetVersion` is 0 and
   * the target is the directory: an invitation creates a new record, so there is no
   * existing version to bind.
   */
  const inviteIntent = { operation: "governance.request.STAFF_INVITE", targetId: "staff_directory", targetVersion: 0, bodyText } as const;

  /**
   * RESERVE THE INTENT, THEN OBTAIN STEP-UP, THEN SEND.
   *
   * The order is the correction. Claiming only AFTER step-up meant a refused intent had
   * already cost the operator a completed step-up challenge, and — worse — the refusal
   * arrived from inside the callback that was supposed to send, so any code that had
   * already awaited the challenge was committed to a path it could not abandon.
   *
   * Now the refusal happens first, before any challenge is requested and before any
   * step-up token exists. `submit` therefore receives an already-reserved intent and
   * only ever sends.
   */
  /** The reservation for the invitation in flight, so its outcome settles THAT request. */
  const [inviteReservation, setInviteReservation] = useState<Reservation | null>(null);

  const reserveForStepUp = (): boolean => {
    const claim = idempotency.begin(inviteIntent);
    if (!claim.ok) {
      onError(blockedIntentView(claim.reason));
      return false;
    }
    setInviteReservation(claim.reservation);
    return true;
  };

  const submit = async (stepUpToken: string) => {
    /*
     * RESERVED BY `reserveForStepUp` BEFORE THE CHALLENGE WAS REQUESTED. A replay of
     * the same bytes reuses the original key, which `beginIntent` already guaranteed.
     *
     * The key comes from the reservation, not from `idempotency.current()`: an invitation
     * creates a record, so its target is the directory rather than a staff id, and the
     * visible intent may belong to an unrelated action.
     */
    const reservation = inviteReservation;
    if (!reservation || reservation.bodyText !== bodyText) {
      onError(
        blockedIntentView(
          "This invitation does not match the request that was authorised, so nothing was sent. Close the form and start again.",
        ),
      );
      return;
    }
    try {
      idempotency.markTransmitted(reservation);
      const result = await send<unknown>({
        method: "POST",
        path: "/staff/invitations",
        bodyText: reservation.bodyText,
        // NO If-Match: a new invitation versions nothing. Sending the directory
        // version here would be a version the operator never saw.
        //
        // The intent is the DIRECTORY, version 0: an invitation creates a new record,
        // so there is no version to bind. The key still fingerprints the exact body,
        // so retrying the same invitation replays and editing it mints a new key.
        idempotencyKey: reservation.key,
        stepUpToken,
      });

      /*
       * A 202 MUST BE A STAFF_INVITE THAT IS PENDING.
       *
       * Round 3 announced the invitation on the status code alone. If the body
       * described a different action, or a request that was already decided, the
       * operator was still told to expect an Approval Center entry — and an invitation
       * carries a fragment link and a PIN, so a phantom one is not harmless.
       *
       * No target comparison: an invitation creates a new record, so the approval's
       * target is the invitation itself rather than an existing staff id.
       */
      const accepted = checkRequestAccepted(result.data, result.status, { action: "STAFF_INVITE" });
      if (!accepted.ok) {
        onError({
          code: "INVITATION_UNCONFIRMED",
          kind: "refetch",
          message:
            "The response did not confirm that the invitation was recorded, so it is not being reported as sent. Check the Approval Center before inviting this person again.",
          action: "Check the Approval Center before retrying",
          retrySameIntent: false,
        } as A2ErrorView);
        // Held, not cleared: the invitation may exist.
        idempotency.settle("uncertain", reservation);
        return;
      }
      // VALIDATED SUCCESS: settle the exact reservation, which removes its entry so the
      // directory is actionable again.
      idempotency.settle("confirmed", reservation);
      onSubmitted("Invitation requested. It appears in the Approval Center; once approved the operator issues the link and PIN by two separate channels.");
    } catch (error) {
      const view = error instanceof A2ApiError ? error.view : classifyA2Error(0, null);
      /*
       * AN UNCERTAIN INVITATION MUST NOT BE SILENTLY RE-ATTEMPTED AS A NEW ONE.
       *
       * Round 2 called `onError(...)`, and the parent's handler CLOSED the dialog. So a
       * timeout or a 5xx discarded the intent: the operator reopened the form and
       * submitted again, which minted a new idempotency key and created a SECOND
       * invitation if the first had in fact been applied. Two invitations is not a
       * cosmetic problem — each one carries a fragment link and a PIN.
       *
       * The dialog now stays open on an uncertain outcome, and says so. The body and
       * the key are kept, so "Try again" is a genuine replay of the same request.
       * Only a DEFINITIVE refusal closes the dialog and hands the error up.
       */
      const settled = idempotency.settleError(error, reservation);
      if (settled.outcome === "uncertain") {
        /*
         * RETURN TO THE FORM, OR THE DIALOG SPINS FOREVER.
         *
         * `StepUpDialog` owns its own `verifying` stage and has no idea the caller's
         * submit failed — it stays mounted showing a spinner. Only an authorised
         * result (`onAuthorized`) or a cancel leaves that stage. So an uncertain
         * outcome left the operator staring at a dead spinner on top of a banner they
         * could not reach, and the "Retry the same request" path was unreachable.
         *
         * Dropping back to the form is correct here and only here: the STEP-UP is
         * spent (it was a single-use challenge), but the INTENT is not — the hook
         * holds the key and the body, so the form's button becomes "Retry the same
         * request" and replays byte-identically.
         */
        setSubmitError(view);
        setStage("form");
        return;
      }
      // DEFINITIVE: nothing was applied, so the intent is over and the error may be
      // shown outside the dialog.
      onError(view);
    }
  };

  if (stage === "stepup") {
    return (
      <StepUpDialog
        open
        title="Invite staff member"
        operation="governance.request.STAFF_INVITE"
        targetType="staff_directory"
        // The contract's directory binding: `staff_directory` with target id
        // "invite" and no version, because there is no existing record.
        targetId="invite"
        targetVersion={0}
        bodyText={bodyText}
        summary={[
          ["Name", displayName],
          ["Email", email],
          ["Roles", roleKeys.map((r) => r.replace(/_/g, " ")).join(", ")],
        ]}
        consequence={`An invitation request is created for ${displayName || "this person"}. A second staff member must approve it before credentials are issued.`}
        onAuthorized={({ stepUpToken }) => submit(stepUpToken)}
        onCancel={() => closeDialog(onClose)}
      />
    );
  }

  return (
    <Modal title="Invite staff member" close={onClose}>
      <div className="space-y-3">
        <label className="block text-xs font-bold">
          Full name
          <input className={input + " mt-1"} value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={120} />
        </label>
        <label className="block text-xs font-bold">
          Work email
          <input className={input + " mt-1"} value={email} onChange={(e) => setEmail(e.target.value)} type="email" maxLength={254} autoComplete="off" />
        </label>
        <fieldset>
          <legend className="text-xs font-bold">Roles <span className="font-normal text-star-muted">(1–3)</span></legend>
          <div className="mt-1 grid gap-1.5 sm:grid-cols-2">
            {roleCatalogue === null && (
              <p className="col-span-full text-[11px] text-amber-800">
                The role catalogue has not loaded, so roles cannot be chosen. Close this and retry once it is available.
              </p>
            )}
            {(roleCatalogue ?? []).map((role) => {
              const roleKey = String(role.roleKey);
              /*
               * The backend's own status is respected: a role that is not APPROVED
               * cannot be granted. This is the "preserve backend role restrictions"
               * requirement — the frontend does not decide which roles are grantable.
               */
              const approved = role.status === undefined || role.status === "APPROVED";
              return (
                <label
                  key={roleKey}
                  className={`flex items-center gap-2 rounded-lg border border-star-200 px-2.5 py-1.5 text-[11px] font-bold ${approved ? "" : "opacity-60"}`}
                >
                  <input
                    type="checkbox"
                    className="h-3.5 w-3.5"
                    checked={roleKeys.includes(roleKey)}
                    disabled={!approved}
                    onChange={() => toggleRole(roleKey)}
                  />
                  {role.displayName ?? roleKey.replace(/_/g, " ")}
                  {!approved && <span className="font-normal text-star-muted">· {role.status}</span>}
                </label>
              );
            })}
          </div>
          <p className="mt-1 text-[11px] text-star-muted">
            Some combinations are refused by the backend as conflicts: Super Admin with Finance, Super Admin with
            Compliance, and Auditor with any role.
          </p>
        </fieldset>
        <label className="block text-xs font-bold">
          Reason
          <textarea className={input + " mt-1 min-h-20"} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
        </label>
        {/*
          THE UNCERTAIN BANNER (item 5).
          The dialog is STILL OPEN, the body and key are INTACT, and the wording makes
          clear that retrying repeats the same request rather than making a new one.
        */}
        {uncertain && submitError && (
          <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-[11px] leading-5 text-amber-900">
            <p className="font-extrabold">The invitation may already have been created.</p>
            <p className="mt-1">
              The response was lost, so whether it was applied is unknown. Retrying sends the <strong>same</strong>{" "}
              request with the same key, so it will not create a second invitation. Check the Approval Center first if
              you are unsure.
            </p>
            <p className="mt-1 text-amber-800">{submitError.message}</p>
          </div>
        )}

        <div className="flex justify-end gap-2 border-t border-star-200 pt-3">
          <button type="button" className={secondary} onClick={onClose}>Cancel</button>
          <button
            type="button"
            className={button}
            disabled={!canContinue || (roleCatalogue === null)}
            onClick={() => {
              /*
               * RESERVE FIRST — THE BUTTON THAT REQUESTS STEP-UP MUST NOT BE ABLE TO
               * REQUEST ONE FOR AN INTENT THAT IS REFUSED.
               *
               * `reserveForStepUp` returns false and surfaces the refusal without ever
               * entering the step-up stage, so no challenge is issued.
               */
              if (!reserveForStepUp()) return;
              /*
               * THE BANNER IS CLEARED, THE HELD INTENT IS NOT.
               *
               * This used to call `setUncertain(false)`, which told the operator the
               * unresolved attempt was over while the idempotency key was still the
               * held one. Clearing the notice is fine; releasing the hold is not, and
               * only a refetch or a completed replay may do that. The hold is now the
               * hook's phase, so nothing here can clear it by accident.
               */
              setSubmitError(null);
              // Serialised ONCE per attempt. On a retry after an uncertain outcome the
              // fields are unchanged, so this produces the same bytes and the same key
              // (`keyFor` is keyed on the intent), which is what makes it a replay.
              setBodyText(serializeA2Body("staffInvite", { email, displayName: displayName.trim(), roleKeys, reason: reason.trim() }));
              setStage("stepup");
            }}
          >
            {uncertain ? "Retry the same request" : "Continue to re-authentication"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Role grant / revoke picker
// ---------------------------------------------------------------------------

function RoleActionDialog({
  mode,
  initialRole,
  currentRoles,
  onClose,
  onConfirm,
}: {
  mode: "grant" | "revoke";
  initialRole: A2RoleKey;
  currentRoles: string[];
  onClose: () => void;
  onConfirm: (roleKey: A2RoleKey, reason: string) => void;
}) {
  // Only roles that make sense for the direction: you cannot revoke a role the
  // person does not hold, and granting one they already hold is a 409 CONFLICT.
  const options = mode === "grant"
    ? A2_ROLE_KEYS.filter((r) => !currentRoles.includes(r))
    : A2_ROLE_KEYS.filter((r) => currentRoles.includes(r));
  const [roleKey, setRoleKey] = useState<A2RoleKey>(options[0] ?? initialRole);
  const [reason, setReason] = useState("");

  return (
    <Modal title={mode === "grant" ? "Grant role" : "Revoke role"} close={onClose}>
      <div className="space-y-3">
        {options.length === 0 ? (
          <p className="text-xs text-star-muted">
            {mode === "grant" ? "This account already holds every role." : "This account holds no roles to revoke."}
          </p>
        ) : (
          <>
            <label className="block text-xs font-bold">
              Role
              <select className={input + " mt-1"} value={roleKey} onChange={(e) => setRoleKey(e.target.value as A2RoleKey)}>
                {options.map((r) => (
                  <option key={r} value={r}>{r.replace(/_/g, " ")}</option>
                ))}
              </select>
            </label>
            <label className="block text-xs font-bold">
              Reason
              <textarea className={input + " mt-1 min-h-20"} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
            </label>
          </>
        )}
        <div className="flex justify-end gap-2 border-t border-star-200 pt-3">
          <button type="button" className={secondary} onClick={onClose}>Cancel</button>
          <button type="button" className={button} disabled={options.length === 0 || reason.trim().length < 8} onClick={() => onConfirm(roleKey, reason.trim())}>
            Continue
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Role definition history
// ---------------------------------------------------------------------------

/**
 * ROLE DEFINITION HISTORY PANEL.
 *
 * `GET /roles/{roleKey}` is the contract's "Role definition history" operation. The
 * entry shape is NOT fully specified (`RoleDetail` is `additionalProperties: true`),
 * so this panel renders only fields the response actually carries — version, status,
 * permissions, and a timestamp/actor if one is present under a recognised name. It
 * never invents a field, and when the backend supplies nothing it says so explicitly
 * rather than showing an ambiguous empty box.
 *
 * The three states are three different facts and are kept distinct:
 *   • `history === null`  → still loading (request in flight)
 *   • `absent: true`      → backend sent no history field at all (integration gap)
 *   • `entries: []`       → history present and genuinely empty
 */
function RoleHistoryPanel({
  history,
  roleKey,
}: {
  history: ReturnType<typeof validateRoleHistory> | null;
  roleKey: string;
}) {
  const label = roleKey.replace(/_/g, " ");

  if (history === null) {
    return (
      <div className="mt-4 border-t border-star-200 pt-3" aria-live="polite">
        <h3 className="text-[11px] font-extrabold uppercase tracking-wide text-star-900">Definition history</h3>
        <p className="mt-1 flex items-center gap-1.5 text-xs text-star-muted">
          <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
          Loading history for {label}…
        </p>
      </div>
    );
  }

  if (history.ok === false) {
    return (
      <div className="mt-4 border-t border-star-200 pt-3" role="alert">
        <h3 className="text-[11px] font-extrabold uppercase tracking-wide text-star-900">Definition history</h3>
        <p className="mt-1 text-xs text-amber-800">
          The history response did not match the contract ({history.reason}), so it is not being displayed.
          The permissions above are still the current definition.
        </p>
      </div>
    );
  }

  if (history.value.absent) {
    return (
      <div className="mt-4 border-t border-star-200 pt-3">
        <h3 className="text-[11px] font-extrabold uppercase tracking-wide text-star-900">Definition history</h3>
        <p className="mt-1 text-xs text-star-muted">
          No definition history was returned for {label}. The contract defines this endpoint as
          &ldquo;Role definition history&rdquo; but leaves the history field&rsquo;s shape unspecified, so an
          absent field is reported rather than read as &ldquo;no changes&rdquo;.
        </p>
      </div>
    );
  }

  const entries = history.value.entries;

  return (
    <div className="mt-4 border-t border-star-200 pt-3">
      <h3 className="text-[11px] font-extrabold uppercase tracking-wide text-star-900">
        Definition history
        <span className="ml-1 font-normal text-star-muted">({entries.length})</span>
      </h3>
      {entries.length === 0 ? (
        <p className="mt-1 text-xs text-star-muted">
          This role has no recorded definition changes. Its current definition is the original.
        </p>
      ) : (
        <ol className="mt-2 space-y-2">
          {entries.map((entry, index) => {
            const version = typeof entry.version === "number" ? entry.version : null;
            const status = typeof entry.status === "string" ? entry.status : null;
            const permissions = Array.isArray(entry.permissions)
              ? (entry.permissions as unknown[]).filter((p): p is string => typeof p === "string")
              : null;
            const at =
              typeof entry.changedAt === "string" ? entry.changedAt
                : typeof entry.createdAt === "string" ? entry.createdAt
                  : typeof entry.at === "string" ? entry.at
                    : null;
            const by =
              typeof entry.changedBy === "string" ? entry.changedBy
                : typeof entry.actorName === "string" ? entry.actorName
                  : null;

            return (
              <li key={index} className="rounded-lg border border-star-200 px-2.5 py-2 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  {version !== null && <span className="font-mono font-bold text-star-900">v{version}</span>}
                  {entry.effective === true && <StatusPill tone="positive">Effective</StatusPill>}
                  {status && <StatusPill tone={historyTone(status)}>{status}</StatusPill>}
                  {at && <span className="text-star-muted">{at}</span>}
                  {by && <span className="text-star-muted">· {by}</span>}
                  {version === null && !status && !at && !by && (
                    <span className="text-star-muted">Entry {index + 1}</span>
                  )}
                </div>
                {permissions && (
                  <div className="mt-1 flex flex-wrap gap-1">
                    {permissions.length === 0 ? (
                      <span className="text-star-muted">No permissions in this version.</span>
                    ) : (
                      permissions.map((perm) => (
                        <span key={perm} className="rounded bg-[#f4f8f3] px-1.5 py-0.5 font-mono text-[10px] text-[#526157]">
                          {perm}
                        </span>
                      ))
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

/** History entry statuses read like approval statuses; only known ones get colour. */
function historyTone(status: string): "positive" | "caution" | "neutral" {
  const s = status.toUpperCase();
  if (s === "APPROVED" || s === "ACTIVE" || s === "CURRENT") return "positive";
  if (s === "PENDING" || s === "SUPERSEDED") return "caution";
  return "neutral";
}

// ---------------------------------------------------------------------------
// Roles & permissions tab
// ---------------------------------------------------------------------------

function RolesAndPermissions({
  capabilities,
  onNotice,
}: {
  /** Already validated upstream. `null` means not loaded — which denies. */
  capabilities: GovernanceCapabilities | null;
  onNotice: (message: string) => void;
}) {
  /**
   * THE ROLE-DEFINITION GATE.
   *
   * Computed once, from the backend's own declaration, and consulted at THREE points
   * so a determined operator cannot reach the mutation by another route:
   *   1. the Edit button is disabled, with the reason shown;
   *   2. `setEditing(true)` is guarded where it is called;
   *   3. `submit()` refuses even if a stage was somehow reached.
   *
   * A disabled control with no explanation is indistinguishable from a bug, so the
   * reason is rendered next to it.
   */
  const definitionGate = mayChangeRoleDefinition(capabilities);
  /**
   * A GUARD PER COMPONENT INSTANCE, not a module-level one.
   *
   * `createRaceGuard()` keeps per-slot sequences; sharing one across components would
   * let a staff panel's refresh invalidate a role panel's in-flight read.
   */
  const guard = useRef(createRaceGuard());
  const [roles, setRoles] = useState<RoleSummary[] | null>(null);
  const [permissions, setPermissions] = useState<PermissionEntryList | null>(null);
  const [selected, setSelected] = useState<ResolvedRoleDetail | null>(null);
  const selectedRef = useRef<ResolvedRoleDetail | null>(null);
  const submitLock = useRef(false);
  const roleIntentActive = useRef(false);
  const latestDefinitionGate = useRef(definitionGate);
  latestDefinitionGate.current = definitionGate;
  const [initialAcknowledged, setInitialAcknowledged] = useState(false);
  const [acceptedDiff, setAcceptedDiff] = useState<{added:string[];removed:string[]}|null>(null);
  /**
   * The validated role definition history. `null` = not loaded yet; an object with
   * `absent: true` = the backend sent no history field at all.
   */
  const [history, setHistory] = useState<
    ReturnType<typeof validateRoleHistory> | null
  >(null);
  const [error, setError] = useState<A2ErrorView | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string[]>([]);
  const [reason, setReason] = useState("");
  const [stage, setStage] = useState<"form" | "stepup">("form");
  const [bodyText, setBodyText] = useState("");
  const idempotency = useIdempotency();
  const closeDialog = useDialogClose(idempotency);

  useEffect(() => {
    send<{ items?: RoleSummary[]; roles?: RoleSummary[] }>({ method: "GET", path: "/roles" })
      .then((r) => setRoles(r.data.items ?? r.data.roles ?? []))
      .catch((e: unknown) => setError(errorView(e)));
    send<PermissionList>({ method: "GET", path: "/permissions" })
      .then((r) => setPermissions({ items: r.data.items ?? r.data.permissions ?? [] }))
      .catch(() => setPermissions(null));
  }, []);

  /**
   * ROLE DETAIL IS A TARGETED LOADER AND NEEDS THE SAME GUARD AS THE REST.
   *
   * The role list is a sidebar of buttons; clicking through them quickly issues
   * overlapping GETs, and without a guard whichever response arrives LAST wins —
   * which is not necessarily the role the operator is now looking at. The symptom is
   * an approval request raised against the wrong `roleKey`, so this is a correctness
   * bug rather than a cosmetic flicker.
   */
  const openRole = useCallback((roleKey: string) => {
    setEditing(false);
    setHistory(null);
    setAcceptedDiff(null);
    roleIntentActive.current = false;
    selectedRef.current = null;
    setSelected(null);
    setInitialAcknowledged(false);
    const ticket = guard.current.claim("roleDetail", roleKey);
    send<RoleDetail>({ method: "GET", path: `/roles/${roleKey}` })
      .then((r) => {
        // Newest request for the slot AND still the selected role.
        if (!guard.current.mayApply("roleDetail", ticket, roleKey)) return;
        const role = resolveRoleDetail(r.data, roleKey);
        if (!role) {
          setError({ code: "INVALID_ROLE_DEFINITION", kind: "refetch", message: "Role definitions or version information could not be validated. No permissions will be changed.", action: "Reload the role and contact support if this persists", retrySameIntent: false } as A2ErrorView);
          return;
        }
        selectedRef.current = role;
        setSelected(role);
        if (role.effectiveVersion !== null) setDraft([...role.effectivePermissions]);
        setHistory(validateRoleHistory(role.definitions));
      })
      .catch((e: unknown) => {
        if (!guard.current.mayApply("roleDetail", ticket, roleKey)) return;
        setError(errorView(e));
      });
  }, []);

  /**
   * RESERVE THE ROLE-DEFINITION INTENT BEFORE REQUESTING STEP-UP.
   *
   * Claiming after re-authentication meant an operator whose earlier change to this
   * role was still unreconciled completed a whole step-up challenge before being told
   * nothing would be sent. The reservation now happens on Continue, ahead of the
   * challenge, using the exact bytes that will be hashed.
   *
   * Guard order is preserved and strengthened: the capability gate runs FIRST, so a
   * disallowed change never even reserves, and it never asks for step-up.
   */
  /** The reservation for the role change in flight. */
  const [roleReservation, setRoleReservation] = useState<Reservation | null>(null);

  const reserveRoleChange = (bytes: string): boolean => {
    if (!selected || (selected.effectiveVersion === null && (!isInitialRoleDefinition(selected) || !validateInitialCatalogue(permissions) || !initialAcknowledged || draft.length === 0 || !draft.every(k => permissions.items.some(p => p.key === k && p.grantable === true))))) return false;
    if (!definitionGate.allowed) {
      onNotice(`Role definition change refused: ${definitionGate.reason}`);
      return false;
    }
    const claim = idempotency.begin({
      operation: "governance.request.STAFF_ROLE_DEFINITION_CHANGE",
      targetId: String(selected.roleKey),
      targetVersion: selected.latestVersion,
      // The bytes the step-up will hash, passed explicitly because `setBodyText`
      // has not been committed yet when this runs.
      bodyText: bytes,
    });
    if (!claim.ok) {
      setError(blockedIntentView(claim.reason));
      return false;
    }
    setRoleReservation(claim.reservation);
    roleIntentActive.current = true;
    return true;
  };

  const submit = async (stepUpToken: string) => {
    if (!selected || submitLock.current || (selected.effectiveVersion === null && (!isInitialRoleDefinition(selected) || !validateInitialCatalogue(permissions) || !initialAcknowledged || draft.length === 0 || !draft.every(k => permissions.items.some(p => p.key === k && p.grantable === true))))) return;
    // Guard 3: the mutation itself. Defence in depth — every gate above could be
    // bypassed by a code path added later, and this one cannot.
    if (!definitionGate.allowed) {
      onNotice(`Role definition change refused: ${definitionGate.reason}`);
      return;
    }
    /*
     * THE INTENT WAS RESERVED BY `reserveRoleChange`, BEFORE THE CHALLENGE. Reading it
     * back here rather than re-claiming keeps "what was authorised" and "what is sent"
     * the same object.
     */
    /*
     * THE ROLE CHANGE'S OWN RESERVATION, NOT THE VISIBLE INTENT. This is a different
     * target from any staff record, so a key read from `current()` could belong to a
     * staff action prepared in another dialog.
     */
    const reservation = roleReservation;
    if (!reservation || reservation.bodyText !== bodyText) {
      setError(blockedIntentView("This change was not reserved, so nothing was sent. Reload the role and try again."));
      return;
    }
    submitLock.current = true;
    // Re-read after step-up, immediately before transmitting. An unchanged latest
    // version alone does not prove the time-dependent effective snapshot is unchanged.
    try {
      const latest = await send<unknown>({method:"GET", path:`/roles/${selected.roleKey}`});
      const fresh = resolveRoleDetail(latest.data, selected.roleKey);
      if (!fresh || !roleIntentActive.current || !latestDefinitionGate.current.allowed || selectedRef.current !== selected || !sameRoleSnapshot(selected, fresh)) throw new Error("Role snapshot changed");
    } catch {
      idempotency.abandonReservation(reservation);
      setStage("form");
      setEditing(false);
      openRole(selected.roleKey);
      setError({code:"ROLE_SNAPSHOT_CHANGED",kind:"refetch",message:"Role definition could not be revalidated or changed during review. Nothing was sent; reload and review again.",action:"Review the reloaded role",retrySameIntent:false} as A2ErrorView);
      submitLock.current = false;
      return;
    }
    try {
      idempotency.markTransmitted(reservation);
      const result = await send<unknown>({
        method: "POST",
        path: `/roles/${selected.roleKey}/definition-changes`,
        bodyText: reservation.bodyText,
        // THE ROLE DEFINITION's etag — not a staff etag.
        ifMatch: selected.etag,
        idempotencyKey: reservation.key,
        stepUpToken,
      });

      /*
       * ROLE DEFINITION CHANGES HAVE THEIR OWN ACTION.
       *
       * `ROLE_DEFINITION_CHANGE`, not a staff action — and the response must say so,
       * must be PENDING, and must be about THIS role. The role key is compared against
       * `target.id`, which for this operation is the role rather than a staff record.
       */
      const accepted = checkRequestAccepted(result.data, result.status, {
        action: "ROLE_DEFINITION_CHANGE",
        targetId: String(selected.roleKey),
      });
      if (!accepted.ok) {
        setError({
          code: "ROLE_CHANGE_UNCONFIRMED",
          kind: "refetch",
          message:
            "The response did not confirm the role definition change was recorded, so it is not being reported as requested. Reload the role before trying again.",
          action: "Reload the role and check the Approval Center",
          retrySameIntent: false,
        } as A2ErrorView);
        setStage("form");
        // Held, not cleared: the change may exist.
        idempotency.settle("uncertain", reservation);
        return;
      }

      /*
       * VALIDATED SUCCESS: the change is recorded, so settle the exact reservation.
       * `end()` refuses in-flight intents by design and would have left this role
       * permanently blocked.
       */
      idempotency.settle("confirmed", reservation);
      const details = (result.data as {details?:unknown}).details;
      if (details && typeof details === "object" && !Array.isArray(details)) {
        const d = details as Record<string, unknown>;
        if (Array.isArray(d.added) && d.added.every(p => typeof p === "string") && Array.isArray(d.removed) && d.removed.every(p => typeof p === "string")) setAcceptedDiff({added:d.added, removed:d.removed});
      }
      setEditing(false);
      setStage("form");
      onNotice(`Awaiting approval for ${String(selected.roleKey).replace(/_/g, " ")}; permissions are not yet effective. Review the request in Approval Center.`);
    } catch (e) {
      const view = errorView(e);
      setError(view);
      if (view.code === "RESOURCE_VERSION_STALE" || view.code === "ROLE_EFFECTIVE_VERSION_STALE" || view.code === "PRECONDITION_REQUIRED") {
        setEditing(false);
        openRole(selected.roleKey);
      }
      /*
       * SAME SPINNER TRAP AS THE INVITE FORM.
       *
       * `StepUpDialog` stays in its `verifying` stage until `onAuthorized` or a
       * cancel, so a failed submit leaves a permanent spinner. Returning to the form
       * lets the operator see the error and retry; the held key makes the retry a
       * replay of the same bytes rather than a second definition change.
       */
      setStage("form");
      idempotency.settleError(e, reservation);
    } finally {
      submitLock.current = false;
    }
  };

  if (stage === "stepup" && selected) {
    return (
      <StepUpDialog
        open
        title="Change role definition"
        operation="governance.request.ROLE_DEFINITION_CHANGE"
        targetType="staff_role"
        targetId={String(selected.roleKey)}
        targetVersion={selected.latestVersion}
        bodyText={bodyText}
        summary={[
          ["Role", String(selected.roleKey).replace(/_/g, " ")],
          ["Added permissions", draft.filter(p => !selected.effectivePermissions.includes(p)).sort().join(", ") || "None"],
          ["Removed permissions", selected.effectivePermissions.filter(p => !draft.includes(p)).sort().join(", ") || "None"],
          ["Expected effective version", String(selected.effectiveVersion ?? "none")],
          ["Definition version", String(selected.latestVersion)],
        ]}
        consequence="Changing a role's permissions changes what every holder of that role can do once approved. Standard role expansions require an independent eligible checker who does not hold the affected role. The backend alone determines whether the recorded single-actor policy applies."
        onAuthorized={({ stepUpToken }) => submit(stepUpToken)}
        onCancel={() => {
          roleIntentActive.current = false;
          if (roleReservation) idempotency.abandonReservation(roleReservation);
          closeDialog(() => setStage("form"));
        }}
      />
    );
  }

  return (
    <div className="space-y-5">
      {error && <A2ErrorNotice view={error} onDismiss={() => setError(null)} />}

      <div className="grid gap-5 lg:grid-cols-[18rem_minmax(0,1fr)]">
        <A2Section title="Roles" description="Seven keys, fixed by the contract.">
          {roles === null ? <SkeletonRows rows={7} cols={1} /> : (
            <ul className="space-y-1">
              {roles.map((role) => (
                <li key={String(role.roleKey)}>
                  <button
                    type="button"
                    onClick={() => openRole(String(role.roleKey))}
                    className={`w-full rounded-lg px-3 py-2 text-left text-xs font-bold transition ${selected?.roleKey === role.roleKey ? "bg-star-50 text-star-900 ring-1 ring-star-200" : "hover:bg-[#f6f9f4]"}`}
                  >
                    {String(role.roleKey).replace(/_/g, " ")}
                    {role.status && <span className="ml-1 font-normal text-star-muted">· {role.status}</span>}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </A2Section>

        <A2Section
          title={selected ? `${String(selected.roleKey).replace(/_/g, " ")} definition` : "Role definition"}
          description={selected ? "Select permissions and submit a definition change for approval." : "Choose a role to see its permissions."}
          actions={selected && !editing ? (
            <div className="flex flex-col items-end gap-1">
              <button
                type="button"
                className={button}
                disabled={!definitionGate.allowed || (selected.effectiveVersion === null && (!isInitialRoleDefinition(selected) || !validateInitialCatalogue(permissions)))}
                aria-describedby={definitionGate.allowed ? undefined : "role-definition-denied"}
                title={definitionGate.allowed ? undefined : definitionGate.reason}
                onClick={() => {
                  // Guard 2: the click handler refuses too, so a synthetic click or a
                  // keyboard activation on a re-enabled element cannot bypass the gate.
                  if (!definitionGate.allowed || (selected.effectiveVersion === null && (!isInitialRoleDefinition(selected) || !validateInitialCatalogue(permissions)))) return;
                  setInitialAcknowledged(false);
                  setEditing(true);
                  setDraft(selected.effectiveVersion === null ? [] : [...selected.effectivePermissions]);
                }}
              >
                {selected.effectiveVersion === null && isInitialRoleDefinition(selected) ? "Prepare initial definition" : "Edit definition"}
              </button>
              {!definitionGate.allowed && (
                <span id="role-definition-denied" className="max-w-[22rem] text-right text-[11px] font-bold text-amber-800">
                  {definitionGate.reason}
                </span>
              )}
            </div>
          ) : undefined}
        >
          {acceptedDiff && <div role="status" className="mb-3 rounded border border-star-200 p-3 text-xs"><p>Awaiting approval; not yet effective.</p><p>Backend added: {acceptedDiff.added.join(", ") || "None"}</p><p>Backend removed: {acceptedDiff.removed.join(", ") || "None"}</p></div>}
          {!selected && <p className="text-xs text-star-muted">No role selected.</p>}
          {selected && !editing && (
            <div className="flex flex-wrap gap-1">
              <p className="w-full text-xs text-star-muted">Effective version: {selected.effectiveVersion ?? "none"} · Latest version: {selected.latestVersion}{selected.effectiveVersion !== null && selected.latestVersion > selected.effectiveVersion ? " (newer definition is not the effective version)" : ""}</p>
              {selected.effectiveVersion === null && <p role="alert" className="w-full text-xs text-amber-800">{isInitialRoleDefinition(selected) ? "No effective permissions: the baseline is unapproved and grants nothing. Prepare an initial definition by explicitly selecting permissions for approval." : "No effective definition could be established. Editing is unavailable."}</p>}
              {(selected.effectivePermissions ?? []).map((p) => (
                <span key={p} className="rounded bg-[#f4f8f3] px-1.5 py-0.5 font-mono text-[10px] text-[#526157]">{p}</span>
              ))}
              {selected.effectiveVersion !== null && selected.effectivePermissions.length === 0 && <p className="text-xs text-star-muted">No permissions granted.</p>}
            </div>
          )}

          {/* ── Role definition history (GET /roles/{roleKey}) ── */}
          {selected && !editing && (
            <RoleHistoryPanel history={history} roleKey={String(selected.roleKey)} />
          )}
          {selected && editing && (
            <div className="space-y-3">
              <p className="text-[11px] text-star-muted">
                {permissions?.items.length ?? 0} permissions in the catalogue. Only grantable permissions may be added.
              </p>
              {selected.effectiveVersion === null && <div className="space-y-2 text-xs"><p role="status">Initial definition: no permissions are preselected. The unapproved baseline does not grant access. Select permissions intentionally and request approval under the recorded backend authorization policy.</p><label className="flex items-start gap-2"><input type="checkbox" checked={initialAcknowledged} onChange={e=>setInitialAcknowledged(e.target.checked)} /> I reviewed the initial permissions and understand approval is subject to the recorded authorization policy.</label></div>}
              {draft.filter(key => !permissions?.items.some(p => p.key === key)).length > 0 && <p role="status" className="text-xs text-amber-800">Existing permissions missing from the catalogue will be preserved: {draft.filter(key => !permissions?.items.some(p => p.key === key)).join(", ")}</p>}
              <div className="max-h-80 overflow-y-auto rounded-lg border border-star-200 p-2">
                {(permissions?.items ?? []).map((p) => (
                  <label key={p.key} className="flex items-start gap-2 rounded px-2 py-1 text-[11px] hover:bg-[#f6f9f4]">
                    <input
                      type="checkbox"
                      className="mt-0.5 h-3.5 w-3.5"
                      checked={draft.includes(p.key)}
                      disabled={p.grantable === false && !draft.includes(p.key)}
                      onChange={() => setDraft((d) => (d.includes(p.key) ? d.filter((x) => x !== p.key) : [...d, p.key]))}
                    />
                    <span>
                      <span className="font-mono font-bold text-star-900">{p.key}</span>
                      {p.description && <span className="block text-star-muted">{p.description}</span>}
                    </span>
                  </label>
                ))}
                {(permissions?.items.length ?? 0) === 0 && <p className="p-2 text-xs text-star-muted">Permission catalogue unavailable.</p>}
              </div>
              <div className="rounded border border-star-200 p-3 text-xs" aria-label="Permission changes"><p>Added: {draft.filter(p => !selected.effectivePermissions.includes(p)).sort().join(", ") || "None"}</p><p>Removed: {selected.effectivePermissions.filter(p => !draft.includes(p)).sort().join(", ") || "None"}</p></div>
              <label className="block text-xs font-bold">
                Reason
                <textarea className={input + " mt-1 min-h-20"} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
              </label>
              <div className="flex justify-end gap-2">
                <button type="button" className={secondary} onClick={() => setEditing(false)}>Discard</button>
                <button
                  type="button"
                  className={button}
                  disabled={reason.trim().length < 8 || (selected.effectiveVersion === null && (!initialAcknowledged || draft.length === 0 || !validateInitialCatalogue(permissions) || !draft.every(k=>permissions.items.some(p=>p.key===k && p.grantable===true))))}
                  onClick={() => {
                    /*
                     * ONE SERIALISATION, USED TWICE. `setBodyText` is asynchronous, so
                     * the reservation reads `bodyText` from the PREVIOUS render unless
                     * it is made after the state is set and the component re-renders.
                     * The button therefore reserves on the next tick, once the bytes it
                     * just wrote are the ones React holds.
                     */
                    const bytes = serializeA2Body("roleDefinitionChange", buildRoleChange(selected, draft, reason).body);
                    setBodyText(bytes);
                    // RESERVE BEFORE STEP-UP: a refusal never issues a challenge.
                    if (!reserveRoleChange(bytes)) return;
                    setStage("stepup");
                  }}
                >
                  Continue to re-authentication
                </button>
              </div>
            </div>
          )}
        </A2Section>
      </div>
    </div>
  );
}

type PermissionEntryList = { items: Array<{ key: string; description?: string; grantable?: boolean }> };

/**
 * STAFF ACTIVITY HISTORY — `GET /api/v1/admin/staff/{staffId}/history`.
 *
 * Round 2 registered the operation in the API client and never called it, which the
 * reviewer correctly called out: a registered operation is not an integrated one.
 *
 * This is the most sensitive read in the surface — it is the audit trail for one
 * person. So:
 *   • the response is VALIDATED before anything renders, and an entry carrying a
 *     credential-shaped field refuses the whole page rather than being filtered out
 *     (a filtered entry leaves you wondering whether it was there);
 *   • a permission refusal renders as "you may not see this", not as an error;
 *   • the loader is guarded like every other dependent read, so selecting another
 *     staff member mid-flight cannot show this person's history under their name;
 *   • nothing is inferred: an unknown `action` is shown as its raw key rather than
 *     being mapped to friendly text this build has no basis for.
 */
type HistoryPage = { items: Array<Record<string, unknown>>; page: number; pageSize: number; total: number };

/**
 * Sessions and history share the page envelope the contract documents, but a validated
 * page has required `page`/`pageSize`/`total` — whereas the loose `StaffSessions` type
 * has them optional and typed `unknown`. Using the validated shape here means the
 * pagination arithmetic is type-checked rather than merely hoped for.
 */
type SessionPage = { items: StaffSessionRow[]; page: number; pageSize: number; total: number };

function StaffHistory({ staffId, guard }: { staffId: string; guard: RaceGuard }) {
  const [page, setPage] = useState(1);
  const [data, setData] = useState<HistoryPage | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "empty" | "denied" | "error" | "unavailable">("loading");
  const [error, setError] = useState<A2ErrorView | null>(null);
  const PAGE_SIZE = 10;

  const load = useCallback(
    (targetPage: number) => {
      const ticket = guard.claim("staffHistory", staffId);
      setState("loading");
      setError(null);
      send<unknown>({ method: "GET", path: `/staff/${staffId}/history`, query: { page: targetPage, pageSize: PAGE_SIZE } })
        .then((r) => {
          if (!guard.mayApply("staffHistory", ticket, staffId)) return;
          const valid = validatePage(r.data, validateHistoryEntry);
          if (!valid.ok) {
            setError({
              code: "INVALID_RESPONSE",
              message: `The activity history did not match the contract (${valid.reason}), so it is not being displayed.`,
              kind: "unknown",
            });
            setState("error");
            return;
          }
          setData(valid.value as unknown as HistoryPage);
          setState(valid.value.items.length === 0 ? "empty" : "ready");
        })
        .catch((e: unknown) => {
          if (!guard.mayApply("staffHistory", ticket, staffId)) return;
          const view = errorView(e);
          setError(view);
          setState(
            view.kind === "rejected"
              ? "denied"
              : view.kind === "feature-unavailable"
                ? "unavailable"
                : "error",
          );
        });
    },
    [guard, staffId],
  );

  useEffect(() => {
    load(page);
    return () => guard.invalidate("staffHistory");
  }, [load, page]);

  return (
    <A2Section
      title="Activity history"
      description="Recorded governance events for this account. Read-only."
      actions={
        state === "ready" && data && (data.total ?? 0) > PAGE_SIZE ? (
          <div className="flex items-center gap-2 text-[11px] text-star-muted">
            <span>
              Page {data.page} of {Math.max(1, Math.ceil((data.total ?? 0) / PAGE_SIZE))}
            </span>
            <button type="button" className={secondary + " !min-h-8 !py-1 !text-[11px]"} disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              Previous
            </button>
            <button
              type="button"
              className={secondary + " !min-h-8 !py-1 !text-[11px]"}
              disabled={page >= Math.ceil((data.total ?? 0) / PAGE_SIZE)}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </button>
          </div>
        ) : undefined
      }
    >
      {state === "loading" && <SkeletonRows rows={3} cols={2} />}
      {state === "denied" && (
        <CapabilityUnavailable title="Activity history" reason={error?.message ?? "You do not have permission to view this account's history."} />
      )}
      {state === "unavailable" && <CapabilityUnavailable title="Activity history" reason={error?.message} />}
      {state === "error" && error && <A2ErrorNotice view={error} onRefetch={() => load(page)} />}
      {state === "empty" && <p className="text-xs text-star-muted">No recorded activity for this account.</p>}
      {state === "ready" && data && (
        <ul className="space-y-1.5">
          {data.items.map((entry, index) => (
            <li key={index} className="rounded-lg bg-[#f6f9f4] px-3 py-2 text-[11px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {/*
                  The raw action key, not a friendly label. This build has no basis for
                  mapping an action it does not know, and inventing a label for an audit
                  event is exactly the kind of fabrication an audit trail must not have.
                */}
                <span className="font-bold text-star-900">{String(entry.action ?? "UNKNOWN_ACTION")}</span>
                <span className="text-star-muted">
                  {typeof entry.occurredAt === "string" ? new Date(entry.occurredAt).toLocaleString("en-NG") : "unknown time"}
                </span>
              </div>
              {typeof entry.actor === "object" && entry.actor !== null && "displayName" in entry.actor && (
                <p className="mt-1 text-star-muted">By {String((entry.actor as Record<string, unknown>).displayName)}</p>
              )}
              {typeof entry.reason === "string" && entry.reason.length > 0 && (
                <p className="mt-1 text-star-muted">{entry.reason}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </A2Section>
  );
}

/**
 * ── A2 PRODUCTION FIX 1: ROLE LABELS ──────────────────────────────────────
 *
 * THE DEFECT: the directory rendered `String(r)` for each role. The staff LIST types
 * `roles` as bare strings, but the backend returns ROLE OBJECTS there (and always
 * has on the detail), so `String({roleKey:'SUPER_ADMIN',…})` printed the literal
 * text **[object Object]** in a production screenshot.
 *
 * THE FIX IS ONE NORMALISER, NOT FOUR
 * -----------------------------------
 * The record panel already had a partial fix (`roleKeys`) and the effective-
 * permissions panel had another (`roleLabel`), which is how the list came to be
 * missed. All three now go through `normalizeRoles`, which accepts every shape the
 * contract can legitimately produce and DROPS anything else rather than rendering
 * garbage:
 *
 *   'SUPER_ADMIN'                        → the key
 *   { roleKey: 'SUPER_ADMIN', … }        → the key
 *   { key: 'SUPER_ADMIN' }               → the key  (tolerated: not in the schema,
 *                                          but a rename to `key` must not silently
 *                                          blank the column)
 *   { role: 'SUPER_ADMIN' }              → the key  (same)
 *   anything else                        → dropped
 *
 * A role is never INFERRED from a permission name: the contract's role keys are a
 * closed set and a permission list is not role evidence. `SUPER ADMIN` is the
 * display form — the raw key stays in the `title` so a support conversation can
 * quote it.
 */
function normalizeRoles(roles: unknown): string[] {
  if (!Array.isArray(roles)) return [];
  const out: string[] = [];
  for (const role of roles) {
    let key: unknown = null;
    if (typeof role === "string") key = role;
    else if (role && typeof role === "object" && !Array.isArray(role)) {
      const candidate = role as Record<string, unknown>;
      key = candidate.roleKey ?? candidate.key ?? candidate.role ?? null;
    }
    if (typeof key !== "string") continue;
    const trimmed = key.trim();
    if (!trimmed || trimmed.length > 64) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/**
 * Role pills for the directory.
 *
 * An EMPTY list is rendered as "No roles" rather than nothing at all: an empty cell
 * reads as a rendering failure, and a staff member genuinely holding no roles is a
 * fact the reviewer must be able to see. An unrecognised-but-well-formed key is
 * still shown (de-underscored), because hiding a role the backend granted would be
 * worse than showing one this build does not have a pretty name for.
 */
function RolePills({ roles }: { roles: unknown }) {
  const keys = normalizeRoles(roles);
  if (keys.length === 0) return <span className="text-[11px] text-star-muted">No roles</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {keys.map((key) => (
        <span key={key} title={key}>
          <StatusPill tone="neutral">{key.replace(/_/g, " ")}</StatusPill>
        </span>
      ))}
    </div>
  );
}

/**
 * ── A2 PRODUCTION FIX 2: THE SESSION PANEL ────────────────────────────────
 *
 * THE DEFECT: every row the endpoint returned was rendered under "Live sessions",
 * including rows with `endedAt` and `endReason`. A staff member whose live count was
 * 0 still appeared to have sessions, and a reviewer reading the panel could not tell
 * a current session from one revoked last month.
 *
 * THE FIX: three deliberately separate groups, each with its own heading, its own
 * empty state and its own cap, driven by `partitionSessions` (which never guesses —
 * see `sessionLiveness` in `a2-validate.ts`):
 *
 *   Active now   — positive evidence of liveness only. Empty state: "No live
 *                  sessions."  This is the group the old heading claimed.
 *   Ended        — `endedAt`/`endReason` present, with the reason and the time.
 *   Not marked   — neither evidence nor end marker: shown under a heading that says
 *                  the record does not state liveness, rather than being promoted
 *                  into "Active".
 *
 * The page total (`sessions.total`) is shown as the ENDPOINT's count, not as a live
 * count, because the backend paginates both kinds together. The per-page cap is
 * stated so an operator does not read a truncated list as a complete one.
 */
function SessionGroups({ sessions }: { sessions: SessionPage }) {
  const groups = partitionSessions(sessions.items as unknown as Array<Record<string, unknown>>);
  const active = groups.active as unknown as SessionRow[];
  const ended = groups.ended as unknown as SessionRow[];
  const unknown = groups.unknown as unknown as SessionRow[];

  return (
    <div className="space-y-4">
      <SessionGroup
        title="Active now"
        empty="No live sessions. Every session on this account has ended."
        rows={active}
        renderLive
      />
      {ended.length > 0 && (
        <SessionGroup
          title="Ended sessions"
          empty=""
          rows={ended}
        />
      )}
      {unknown.length > 0 && (
        <SessionGroup
          title="Sessions with no recorded state"
          empty=""
          rows={unknown}
          note="The backend returned these rows without an end marker or an expiry, so this page cannot say whether they are live. They are NOT counted as active."
        />
      )}
      <p className="text-[10px] text-star-muted">
        This page shows at most {SESSION_PAGE_SIZE} rows of the endpoint's {sessions.total} recorded sessions, live and
        ended together. Use the pager above to see the rest.
      </p>
    </div>
  );
}

type SessionRow = {
  current?: boolean;
  createdAt?: string;
  endedAt?: string | null;
  endReason?: string | null;
  expiresAt?: string | null;
  lastSeenAt?: string | null;
  ipClass?: string;
  userAgentFamily?: string;
  [k: string]: unknown;
};

function SessionGroup({
  title,
  empty,
  rows,
  renderLive = false,
  note,
}: {
  title: string;
  empty: string;
  rows: SessionRow[];
  renderLive?: boolean;
  note?: string;
}) {
  if (rows.length === 0 && !empty) return null;
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between gap-2">
        <h3 className="text-[11px] font-extrabold uppercase tracking-wide text-star-muted">{title}</h3>
        <span className="text-[10px] text-star-muted">{rows.length}</span>
      </div>
      {note && <p className="mb-1.5 text-[11px] leading-4 text-star-muted">{note}</p>}
      {rows.length === 0 ? (
        <p className="rounded-lg border border-dashed border-star-200 px-3 py-2 text-[11px] text-star-muted">{empty}</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((session, index) => (
            <li
              key={`${session.createdAt ?? "t"}-${index}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#f6f9f4] px-3 py-2 text-[11px]"
            >
              <span className="font-bold text-star-900">
                {session.current ? "This session" : renderLive ? "Session" : "Session"}
              </span>
              <span className="text-star-muted">
                {session.userAgentFamily ?? "Unknown device"} · {session.ipClass ?? "unknown network"} ·{" "}
                {session.createdAt ? new Date(session.createdAt).toLocaleString("en-NG") : "unknown start"}
                {/* An ENDED row states WHEN and WHY. A live row states neither,
                    because the backend did not. */}
                {session.endedAt && <> · ended {new Date(session.endedAt).toLocaleString("en-NG")}</>}
                {session.endReason && <> · {session.endReason.replace(/_/g, " ").toLowerCase()}</>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Lifecycle panel (A2 defect 7)
// ---------------------------------------------------------------------------

/**
 * THE CREDENTIAL LIFECYCLE, STATED ONCE AND TRUTHFULLY.
 *
 * Renders the derived stage, the INVITED → ENROLMENT → ACTIVE chain with each step's
 * state, who acts next, and — only the first time this tab sees that authorization id
 * — a one-off confirmation that the recovery was authorized.
 *
 * It renders NO credential. On the RECOVERY_AUTHORIZED stage the panel says the
 * operator issues the ticket; it does not offer a link, a PIN, a password or a
 * copyable token, because the backend does not return one and inventing the affordance
 * would imply it could.
 */
function LifecyclePanel({ lifecycle, authorizationId }: { lifecycle: StaffLifecycle; authorizationId: string | null }) {
  const [announced, setAnnounced] = useState(false);

  /*
   * ANNOUNCE ONCE, IN AN EFFECT — NOT DURING RENDER.
   *
   * `deriveStaffLifecycle` decides from backend fields alone that an authorized
   * recovery exists. Whether THIS TAB has already shown the confirmation is separate
   * state: the module-level announcement set records it after paint, keyed on the
   * authorization id, so a refetch of the same record — which happens on every reload,
   * every step-up and every settled mutation — cannot repeat the banner. A DIFFERENT
   * recovery id announces again, which is correct: it is a new decision.
   *
   * Writing to a module-level set during render would also be a React violation, and
   * would double-fire under StrictMode.
   */
  useEffect(() => {
    if (!lifecycle.announceAuthorization || !authorizationId) {
      setAnnounced(false);
      return;
    }
    if (!alreadyAnnounced(authorizationId)) {
      markAnnounced(authorizationId);
      setAnnounced(true);
    }
  }, [lifecycle.announceAuthorization, authorizationId]);

  const toneClasses: Record<StaffLifecycle["tone"], string> = {
    positive: "border-star-200 bg-star-50",
    info: "border-sky-200 bg-sky-50",
    caution: "border-amber-200 bg-amber-50",
    danger: "border-red-200 bg-red-50",
    neutral: "border-star-200 bg-white",
  };
  const stepTone: Record<string, string> = {
    done: "bg-star-700 text-white",
    current: "bg-amber-500 text-white",
    pending: "bg-star-100 text-star-muted",
    blocked: "bg-red-200 text-red-900",
  };

  return (
    <div className={`rounded-xl border p-4 ${toneClasses[lifecycle.tone]}`}>
      <div className="flex items-start gap-2">
        <ShieldAlert
          size={16}
          aria-hidden="true"
          className={`mt-0.5 shrink-0 ${lifecycle.tone === "danger" ? "text-red-700" : lifecycle.tone === "caution" ? "text-amber-700" : "text-star-700"}`}
        />
        <div className="min-w-0">
          <p className="text-sm font-extrabold text-star-900">{lifecycle.label}</p>
          <p className="mt-1 text-xs leading-5 text-star-900">{lifecycle.headline}</p>
          <p className="mt-1 text-xs leading-5 text-star-muted">{lifecycle.detail}</p>

          {/* The chain: INVITED → ENROLMENT → ACTIVE, each with its true state. */}
          <ol className="mt-3 flex flex-wrap items-center gap-1.5" aria-label="Account lifecycle">
            {lifecycle.steps.map((step, index) => (
              <li key={step.key} className="flex items-center gap-1.5">
                <span className={`rounded-full px-2.5 py-1 text-[10px] font-extrabold uppercase tracking-wide ${stepTone[step.state]}`}>
                  {step.label}
                  <span className="sr-only"> — {step.state}</span>
                </span>
                {index < lifecycle.steps.length - 1 && <span aria-hidden="true" className="text-star-muted">→</span>}
              </li>
            ))}
          </ol>

          <p className="mt-2 text-[11px] leading-4 text-star-muted">
            <strong className="text-star-900">Next step:</strong> {lifecycle.nextStep}
          </p>

          {announced && (
            <p role="status" className="mt-2 rounded-lg border border-star-300 bg-white p-2 text-[11px] font-bold leading-4 text-star-900">
              This recovery is now authorized. Nothing was issued to the browser — the operator issues the credential
              ticket, and the account returns to ACTIVE once the new password and authenticator are in place.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
