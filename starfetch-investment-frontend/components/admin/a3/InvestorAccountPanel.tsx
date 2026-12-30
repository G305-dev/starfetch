"use client";

/**
 * THE ACCOUNT PANEL — lifecycle, bank details and pending requests for ONE account.
 *
 * This is where the "separate investor identity from the account of record" rule
 * becomes visible: everything here describes the ACCOUNT, and the investor is
 * reachable from here by identifier, not by assumption.
 *
 * DESIGN NOTES THAT ARE REQUIREMENTS, NOT PREFERENCES
 * --------------------------------------------------
 *  1. **Joint accounts are called out.** K-2 / `JOINT_BANK_SOURCE_NOT_SUPPORTED`
 *     means a joint account has NO bank-details source and therefore CANNOT be
 *     activated in A3. The response already says so — `source.state` is
 *     `UNAVAILABLE` with that reason, and `availableActions.ACTIVATE` is `BLOCKED`
 *     with `BANK_SOURCE_UNAVAILABLE` — and this panel surfaces it PROMINENTLY above
 *     the actions rather than leaving it in a blocker list. Without that, a joint
 *     account looks like a normal account whose Activate button is broken.
 *  2. **The bank-details action uses the BANK-DETAILS response's state, not the
 *     account's.** The brief says "use the most specific authoritative state (bank
 *     details response for adoption)", because the bank-details endpoint can be
 *     BLOCKED by conditions the account summary does not carry (`BANK_DETAILS_UNCHANGED`
 *     in particular, which only the source comparison reveals).
 *  3. **Verification is its own flow, on its own record, with its own step-up.**
 *     It is the only DIRECT action in A3 — 200, not 202 — and the verifier must be
 *     neither the maker nor the checker of the change. The record's `verify` object
 *     carries that state, and a self-verification attempt comes back 403
 *     `SELF_APPROVAL_FORBIDDEN`; the UI explains it rather than treating it as a
 *     fault.
 *  4. **No input can carry a full bank number.** The change request takes `{reason}`
 *     and nothing else. There is no field for a bank name, an account number, a BVN
 *     or a reference to one; the backend adopts the investor's own verified source.
 */

import { useState } from "react";
import { AlertTriangle, Landmark, ShieldCheck } from "lucide-react";
import { Th, Td, StatusPill, State } from "@/components/admin/prepared/UI";
import { button, secondary, input } from "@/components/admin/live/UI";
import {
  A3Section,
  ActionButton,
  ActionStateDetail,
  ApprovalLink,
  BlockerList,
  Facts,
  LimitationNote,
  Money,
  Pill,
  Text,
  When,
  accountStatusTone,
  bankStatusTone,
  kycStatusTone,
} from "./A3UI";
import { useA3Mutation } from "./useA3";
import { classifyBankRecord, classifyBankSource, mayShowBankIdentity } from "@/lib/admin-api/a3-bank-disclosure";
import type { AccountBankSummary } from "@/lib/admin-api/a3-contracts";
import { validateApprovalRequest, validateBankRecord } from "@/lib/admin-api/a3-response-validation";
import { A3StepUpDialog } from "./A3StepUpDialog";
import { submitA3Mutation } from "@/lib/admin-api/a3-client";
import {
  activationBody,
  amendBody,
  bankChangeBody,
  bankVerificationBody,
  closeBody,
  suspendBody,
  serializeA3Body,
  validateA3Fields,
} from "@/lib/admin-api/a3-body";
import { A3_POLICY } from "@/lib/admin-api/a3-contracts";
import type { AccountDetail, BankDetailsResponse, BankRecord } from "@/lib/admin-api/a3-contracts";
import {
  ACCOUNT_STATUS_NOTES,
  BANK_METHOD_LABELS,
  BANK_VERIFICATION_DECISIONS,
  verifyCapability,
  normalizeBlockers,
  type BankDecision,
  BANK_VERIFICATION_METHODS,
  CLOSURE_REASON_CODES,
  SUSPENSION_REASON_CODES,
  bankSourceReasonLabel,
  humanise,
} from "@/lib/admin-api/a3-enums";

export function InvestorAccountPanel({
  account,
  bank,
  onChanged,
  onOpenInvestor,
}: {
  account: AccountDetail;
  bank: ReturnType<typeof import("./useA3").useA3Resource<BankDetailsResponse>>;
  onChanged: () => void;
  onOpenInvestor: (investorId: string) => void;
}) {
  const bankDetails = bank.status === "ready" ? bank.value : undefined;

  /**
   * A joint owner with no bank source cannot be activated. Surfaced BEFORE the
   * actions so it is the first thing read, not a footnote in a blocker list.
   */
  const jointWithoutSource =
    account.owner.kind === "JOINT" && bankDetails?.source?.state === "UNAVAILABLE";

  return (
    <div className="space-y-5">
      <A3Section
        title={`Account ${account.accountReference}`}
        description="The account of record: its lifecycle, its masked bank details and any request already awaiting a decision."
      >
        <div className="space-y-4">
          {jointWithoutSource && (
            <LimitationNote>
              <strong>This is a joint account, and joint accounts cannot be activated in this phase.</strong> Joint
              accounts have no bank-details source in this release (<code>JOINT_BANK_SOURCE_NOT_SUPPORTED</code>),
              and activation requires verified bank details. The Activate action is therefore blocked by the backend, not
              by a missing permission and not by a step the operator has overlooked.
            </LimitationNote>
          )}

          <Facts
            rows={[
              ["Reference", <span key="r" className="font-mono">{account.accountReference}</span>],
              /*
               * NEVER PRINT `undefined` AT A STAFF MEMBER.
               *
               * `displayName` is required by AccountDetail in the frozen contract, so a
               * missing one is a backend fault — but the previous expression still
               * interpolated it straight into the string and rendered
               * "undefined (derived)" on screen, which reads as a label rather than as a
               * fault. It says what it actually knows instead, and only calls the value
               * "derived" when there IS a value to derive from.
               */
              [
                "Display name",
                !account.displayName
                  ? "Not supplied by the backend"
                  : account.customDisplayName
                    ? account.displayName
                    : `${account.displayName} (derived)`,
              ],
              ["Account type", <Pill key="t" status={account.accountType} />],
              ["Status", <Pill key="s" status={account.status} tone={accountStatusTone(account.status)} />],
              ["Currency", <Text key="c" value={account.currency} />],
              ["KYC status", <Pill key="k" status={account.kycStatus} tone={kycStatusTone(account.kycStatus)} />],
              ["Owner relationship", humanise(account.owner.kind)],
              ["Owner valid", account.owner.valid ? "Yes" : "No — the recorded owner no longer resolves"],
              ["Origin", humanise(account.origin)],
              ["Version", String(account.version)],
              ["Created", <When key="cr" value={account.createdAt} />],
              ["Last updated", <When key="up" value={account.updatedAt} />],
            ]}
          />

          <p className="text-[11px] text-star-muted">{ACCOUNT_STATUS_NOTES[account.status] ?? ""}</p>

          {/* ── Owner link and joint members ─────────────────────────────── */}
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            {account.owner.userId && (
              <button type="button" className="font-bold text-star-700 underline" onClick={() => onOpenInvestor(account.owner.userId as string)}>
                Open the owning investor
              </button>
            )}
            {account.owner.kind !== "INDIVIDUAL" && (
              <span className="text-star-muted">
                This account is owned by a {humanise(account.owner.kind).toLowerCase()} entity, not by a single investor.
              </span>
            )}
          </div>

          {account.jointMembers.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-extrabold text-star-900">Joint members ({account.jointMembers.length})</h3>
              <div className="overflow-x-auto rounded-lg border border-star-200">
                <table className="w-full min-w-[32rem] border-collapse">
                  <thead>
                    <tr>
                      <Th>Investor</Th>
                      <Th>KYC status</Th>
                      <Th>Deactivated</Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-star-100 bg-white">
                    {account.jointMembers.map((member) => (
                      <tr key={member.investorId}>
                        <Td><span className="font-mono text-[11px]" title={member.investorId}>{member.investorId.slice(0, 8)}…</span></Td>
                        <Td><Pill status={member.kycStatus} tone={kycStatusTone(member.kycStatus)} /></Td>
                        <Td>{member.deactivated ? <StatusPill tone="danger">Yes</StatusPill> : "No"}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-1 text-[11px] text-star-muted">
                Every joint member&apos;s KYC must be approved before the account can be activated.
              </p>
            </div>
          )}

          {/* ── Pending requests ─────────────────────────────────────────── */}
          {account.pendingRequests.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-extrabold text-star-900">Requests awaiting a decision</h3>
              <ul className="space-y-1.5">
                {account.pendingRequests.map((request) => (
                  <li key={request.approvalRequestId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#f6f9f4] px-3 py-2 text-[11px]">
                    <span className="font-bold text-star-900">{humanise(request.action)}</span>
                    <span className="text-star-muted">raised {new Date(request.createdAt).toLocaleString("en-NG")}</span>
                    <ApprovalLink id={request.approvalRequestId} />
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-[11px] text-star-muted">
                One open request per target and action. While one exists the backend answers 409
                <code className="mx-1">APPROVAL_ALREADY_PENDING</code> rather than creating a second.
              </p>
            </div>
          )}

          {/* ── Actions ──────────────────────────────────────────────────── */}
          <div>
            <h3 className="mb-2 text-xs font-extrabold text-star-900">Available actions</h3>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              <ActionStateDetail label="Activate" action={account.availableActions.ACTIVATE} />
              <ActionStateDetail label="Rename" action={account.availableActions.UPDATE} />
              <ActionStateDetail label="Suspend" action={account.availableActions.SUSPEND} />
              <ActionStateDetail label="Close" action={account.availableActions.CLOSE} />
              <ActionStateDetail label="Change bank details" action={account.availableActions.BANK_DETAILS_CHANGE} />
            </div>
          </div>

          <AccountActions
            account={account}
            bankDetails={bankDetails}
            onChanged={onChanged}
          />
        </div>
      </A3Section>

      {/* ── Bank details ─────────────────────────────────────────────────── */}
      <BankDetailsSection account={account} bank={bank} accountSummary={account.bankDetails} onChanged={onChanged} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Lifecycle action controls
// ---------------------------------------------------------------------------

type Flow = null | "activate" | "amend" | "suspend" | "close";

function AccountActions({
  account,
  bankDetails,
  onChanged,
}: {
  account: AccountDetail;
  bankDetails: BankDetailsResponse | undefined;
  onChanged: () => void;
}) {
  const [flow, setFlow] = useState<Flow>(null);
  const [reason, setReason] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [displayName, setDisplayName] = useState(() => account.customDisplayName ?? "");
  const [localError, setLocalError] = useState<string | null>(null);
  const [pendingStepUp, setPendingStepUp] = useState<{ bodyText: string } | null>(null);
  const mutation = useA3Mutation();

  const actions = account.availableActions;

  function openFlow(next: Exclude<Flow, null>) {
    mutation.reset();
    setLocalError(null);
    setReason("");
    setReasonCode("");
    setDisplayName(account.customDisplayName ?? "");
    setFlow(next);
  }

  /** Which contract operation and step-up key a flow maps to. */
  const spec = (() => {
    if (flow === "activate") {
      return {
        operation: "accountActivate" as const,
        action: "ACCOUNT_ACTIVATE" as const,
        path: `/accounts/${account.accountId}/activation-requests`,
        body: activationBody({ reason }),
        available: actions.ACTIVATE,
      };
    }
    if (flow === "amend") {
      return {
        operation: "accountChange" as const,
        action: "ACCOUNT_AMEND" as const,
        path: `/accounts/${account.accountId}/change-requests`,
        body: amendBody({ displayName: displayName.trim() === "" ? null : displayName, reason }),
        available: actions.UPDATE,
      };
    }
    if (flow === "suspend") {
      return {
        operation: "accountChange" as const,
        action: "ACCOUNT_SUSPEND" as const,
        path: `/accounts/${account.accountId}/change-requests`,
        body: suspendBody({ reasonCode, reason }),
        available: actions.SUSPEND,
      };
    }
    if (flow === "close") {
      return {
        operation: "accountChange" as const,
        action: "ACCOUNT_CLOSE" as const,
        path: `/accounts/${account.accountId}/change-requests`,
        body: closeBody({ reasonCode, reason }),
        available: actions.CLOSE,
      };
    }
    return null;
  })();

  const bodyText = spec ? serializeA3Body(spec.operation, spec.body) : "";
  const binding = spec ? account.stepUp[spec.action] : undefined;

  function begin() {
    if (!spec) return;
    const problem = validateA3Fields(spec.operation, spec.body);
    if (problem) {
      setLocalError(problem);
      return;
    }
    setLocalError(null);
    setPendingStepUp({ bodyText });
  }

  async function submit(token: string) {
    if (!spec) return;
    /*
     * THE INTENT FINGERPRINT (§4). Operation + target + version + exact bytes.
     *
     * Everything that makes this "the same request" is in the tuple, so editing the
     * reason, switching account, or the record version moving all produce a DIFFERENT
     * fingerprint and therefore a fresh key — while a double-click, or a retry after a
     * timeout, produces the SAME one and replays the held key.
     */
    await mutation.run(
      {
        operation: spec.operation,
        targetId: account.accountId,
        targetVersion: account.version ?? 0,
        bodyText,
      },
      async (idempotencyKey) => {
        const result = await submitA3Mutation<unknown>({
          path: spec.path,
          bodyText,
          stepUpToken: token,
          ifMatch: account.etag,
          idempotencyKey,
        });
        return { status: result.status, data: result.data };
      },
      /*
       * THE ANSWER IS READ (Round 5, item 2). A 202 is not a result until the
       * ApprovalRequest in it names an approval for the action this button submits. The
       * expected action is `spec.action`, so a change request that comes back as a
       * suspension is reported as uncertain rather than as success.
       */
      (status, data) =>
        validateApprovalRequest(status, data, {
          successStatus: 202,
          action: [spec.action],
          body: JSON.parse(bodyText) as Record<string, unknown>,
          /*
           * THE SUBMITTED TARGET (Round 6, item 1). Every account action takes the same
           * endpoint, so `action` cannot distinguish two accounts. The approval must name
           * the account whose panel submitted it.
           */
          target: { id: account.accountId },
        }),
    );
    onChanged();
  }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <ActionButton action={actions.ACTIVATE} label="Request activation" onInvoke={() => openFlow("activate")} />
        <ActionButton action={actions.UPDATE} label="Request rename" onInvoke={() => openFlow("amend")} />
        <ActionButton action={actions.SUSPEND} label="Request suspension" onInvoke={() => openFlow("suspend")} />
        <ActionButton action={actions.CLOSE} label="Request closure" onInvoke={() => openFlow("close")} />
        {[actions.ACTIVATE, actions.UPDATE, actions.SUSPEND, actions.CLOSE].map((action, index) =>
          action?.state === "PENDING_APPROVAL" && action.approvalRequestId ? (
            <ApprovalLink key={`${action.approvalRequestId}-${index}`} id={action.approvalRequestId} label="View pending request" />
          ) : null,
        )}
      </div>

      {mutation.phase === "submitted" && (
        <p role="status" className="mt-3 rounded-lg border border-star-200 bg-star-50 p-3 text-xs text-star-900">
          Submitted for approval. The account has <strong>not</strong> changed: a different eligible staff member must
          approve the request in the Approval Center. Reload this account to see the action move to Pending approval.
        </p>
      )}
      {mutation.phase === "uncertain" && (
        <p role="alert" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          {mutation.error?.message ?? "The outcome of that request is unknown."} Check this account&apos;s pending requests
          before retrying.
        </p>
      )}

      {flow && (
        <div className="mt-3 rounded-lg border border-star-200 p-4">
          <h4 className="text-xs font-extrabold text-star-900">
            {flow === "activate" && "Request account activation"}
            {flow === "amend" && "Request account rename"}
            {flow === "suspend" && "Request account suspension"}
            {flow === "close" && "Request account closure"}
          </h4>

          {flow === "close" && (
            <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
              <AlertTriangle size={14} aria-hidden="true" className="mb-1" />
              <strong>Closure is final.</strong> There is no reopen action in this phase. A closure is blocked while the
              linked portfolio still holds assets (<code>PORTFOLIO_HAS_HOLDINGS</code>); liquidation and transfer belong to
              the investments phase.
            </div>
          )}

          {flow === "activate" && (
            <p className="mt-2 text-[11px] leading-4 text-star-muted">
              Activation is a request. The backend re-checks ownership, KYC for every owner (and each joint member) and a
              verified bank record when the request is made and again when it is approved. Any unmet condition appears as a
              blocker on the action.
            </p>
          )}

          {flow === "amend" && (
            <label className="mt-3 block text-xs font-bold">
              Display name
              <input
                className={input + " mt-1"}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={A3_POLICY.displayNameMax}
                placeholder="Leave empty to clear the custom name"
              />
              <span className="mt-1 block text-[10px] font-normal text-star-muted">
                {A3_POLICY.displayNameMin}–{A3_POLICY.displayNameMax} characters, or empty to clear it. Leaving it
                unchanged is refused by the backend as <code>NO_CHANGE</code>.
              </span>
            </label>
          )}

          {(flow === "suspend" || flow === "close") && (
            <label className="mt-3 block text-xs font-bold">
              Reason code
              <select className={input + " mt-1"} value={reasonCode} onChange={(e) => setReasonCode(e.target.value)}>
                <option value="">Choose a reason code</option>
                {(flow === "suspend" ? SUSPENSION_REASON_CODES : CLOSURE_REASON_CODES).map((code) => (
                  <option key={code} value={code}>{humanise(code)}</option>
                ))}
              </select>
            </label>
          )}

          <label className="mt-3 block text-xs font-bold">
            Reason (shown to the approver)
            <textarea
              className={input + " mt-1"}
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={A3_POLICY.reasonMax}
            />
            <span className="mt-1 block text-[10px] font-normal text-star-muted">
              {reason.trim().length}/{A3_POLICY.reasonMax}
              {reason.trim().length < A3_POLICY.reasonMin && ` · at least ${A3_POLICY.reasonMin} required`}
            </span>
          </label>

          {localError && <p role="alert" className="mt-2 text-xs font-bold text-red-800">{localError}</p>}
          {mutation.phase === "failed" && mutation.error && (
            <>
              <p role="alert" className="mt-2 text-xs font-bold text-red-800">{mutation.error.message}</p>
              {/* A 422 carries the backend's own blocker codes; show them all. */}
              {mutation.error.blockers && <BlockerList blockers={mutation.error.blockers} />}
            </>
          )}

          <div className="mt-3 flex justify-end gap-2">
            <button type="button" className={secondary} onClick={() => setFlow(null)}>Cancel</button>
            <button type="button" className={button} onClick={begin} disabled={mutation.phase === "submitting"}>
              Continue to re-authentication
            </button>
          </div>
        </div>
      )}

      <A3StepUpDialog
        open={pendingStepUp !== null && spec !== null}
        title="Re-authenticate to submit this request"
        /*
         * The action is taken from `spec`, which is the SAME object that built the
         * body — so the binding is checked against the intent that produced the
         * bytes being authorised, not against a re-derived guess.
         */
        action={spec?.action ?? "ACCOUNT_ACTIVATE"}
        binding={binding}
        bodyText={pendingStepUp?.bodyText ?? bodyText}
        summary={[
          ["Account", account.accountReference],
          ["Action", spec ? humanise(spec.action) : "—"],
          ["Account version", account.etag],
          ...(flow === "amend" ? ([["New display name", displayName.trim() === "" ? "(cleared)" : displayName.trim()]] as Array<[string, string]>) : []),
          ...(reasonCode ? ([["Reason code", humanise(reasonCode)]] as Array<[string, string]>) : []),
        ]}
        consequence="This submits a maker request. Nothing changes until an eligible actor approves it in the Approval Center under the backend-recorded decision mode."
        onAuthorized={(outcome) => {
          setPendingStepUp(null);
          setFlow(null);
          void submit(outcome.stepUpToken);
        }}
        onCancel={() => setPendingStepUp(null)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Bank details
// ---------------------------------------------------------------------------

function BankDetailsSection({
  account,
  bank,
  accountSummary,
  onChanged,
}: {
  account: AccountDetail;
  bank: ReturnType<typeof import("./useA3").useA3Resource<BankDetailsResponse>>;
  /**
   * `AccountDetail.bankDetails` — the summary returned with the ACCOUNT, which is a
   * DIFFERENT request from the bank-details endpoint and is governed by a DIFFERENT
   * permission (`accounts.read` rather than `bank-details.read`).
   *
   * This is the Round 5 item-3 correction. A viewer holding `accounts.read` but not
   * `bank-details.read` gets HTTP 200 for the account — with `redacted: true` and the
   * identity nulled — and HTTP 403 for the separate bank-details endpoint. Round 4
   * rendered that combination as a bare "forbidden" panel, throwing away the summary it
   * had already been given. The operator was told nothing, when the truthful and useful
   * statement was available in the response they were permitted to receive.
   */
  accountSummary: AccountBankSummary | null;
  onChanged: () => void;
}) {
  const details = bank.status === "ready" ? bank.value : undefined;

  /*
   * ── THE RESTRICTED VIEWER (Round 5, item 3) ────────────────────────────────
   *
   * A viewer with `accounts.read` and NOT `bank-details.read` receives:
   *
   *     GET /accounts/{id}          → 200, with bankDetails.redacted = true and
   *                                   bankName / accountNumberMasked nulled
   *     GET /accounts/{id}/bank-details → 403
   *
   * Round 4 handled that pair by rendering only a "forbidden" state: the whole section
   * became an empty permission notice, discarding a summary the backend had deliberately
   * returned. The operator learned nothing, even though the truthful statement — "there
   * is a bank record, and your role cannot see whose" — was in the response they were
   * allowed to receive.
   *
   * When the separate endpoint is refused, the ACCOUNT's own summary is used to say what
   * can honestly be said: the record exists (or does not), its status, and that the name
   * and number are withheld by permission. Nothing is inferred. If the account carried no
   * summary at all, the original forbidden notice remains correct and is shown unchanged.
   */
  const bankForbidden = bank.status === "error" && bank.error?.httpStatus === 403;
  const summaryOnly = bankForbidden && accountSummary !== null;
  const summarySituation = summaryOnly ? classifyBankRecord(accountSummary) : null;


  /*
   * THE TWO DISCLOSURES THE SCHEMA DEFINES AND ROUND 3 DID NOT READ.
   *
   * `redacted` and `matchesSource` both arrive on the current record, and both change what
   * a reviewer may conclude. They are classified in one pure module (`a3-bank-disclosure`)
   * rather than tested inline here, so every situation has exactly one wording and the
   * six cases can be pinned by tests.
   */
  const recordSituation = details ? classifyBankRecord(details.current) : null;
  const sourceSituation = details ? classifyBankSource(details.source, bankSourceReasonLabel) : null;
  const showIdentity = details ? mayShowBankIdentity(details.current) : false;

  return (
    <A3Section
      title="Bank details"
      description="Masked only. The backend stores the bank name and the last four digits; a full account number never reaches the admin database."
    >
      {bank.status === "loading" && <State status="loading" />}
      {bank.status === "error" && !summaryOnly && (
        <State
          status={bank.error?.kind === "feature-unavailable" ? "unavailable" : bank.error?.httpStatus === 403 ? "forbidden" : "error"}
          message={bank.error?.message}
          onRetry={bank.retry}
        />
      )}

      {/* ── WHAT THE ACCOUNT SUMMARY MAY SAY WHEN THE DETAIL IS REFUSED ───── */}
      {summaryOnly && accountSummary && summarySituation && (
        <div className="space-y-4">
          <div
            className={
              summarySituation.code === "SOURCE_MISMATCH"
                ? "rounded-lg border border-amber-300 bg-amber-50 p-3"
                : "rounded-lg border border-star-200 bg-star-50 p-3"
            }
          >
            <p className="text-xs font-extrabold text-star-900">{summarySituation.headline}</p>
            <p className="mt-1 text-[11px] leading-4 text-star-muted">
              This summary comes from the account record, which your role may read. The separate bank-details endpoint
              was refused, so the record&apos;s history and the verification controls are not shown here.
            </p>
            {summarySituation.nextStep && (
              <p className="mt-1 text-[11px] leading-4 text-star-muted">{summarySituation.nextStep}</p>
            )}
          </div>

          <dl className="grid gap-2 sm:grid-cols-2">
            <div className="rounded-lg bg-[#f6f9f4] p-3">
              <dt className="text-[11px] text-star-muted">Bank name</dt>
              <dd className="mt-1 text-sm font-bold text-star-900">
                {/* NEVER a placeholder that reads like a value. */}
                <span className="text-star-muted">Hidden by your permissions</span>
              </dd>
            </div>
            <div className="rounded-lg bg-[#f6f9f4] p-3">
              <dt className="text-[11px] text-star-muted">Account number</dt>
              <dd className="mt-1 text-sm font-bold text-star-900">
                <span className="text-star-muted">Hidden by your permissions</span>
              </dd>
            </div>
            <div className="rounded-lg bg-[#f6f9f4] p-3">
              <dt className="text-[11px] text-star-muted">Record status</dt>
              <dd className="mt-1 text-sm font-bold text-star-900">
                {accountSummary.status.toLowerCase().replace(/_/g, " ")}
              </dd>
            </div>
            <div className="rounded-lg bg-[#f6f9f4] p-3">
              <dt className="text-[11px] text-star-muted">Matches the investor&apos;s current source</dt>
              <dd className="mt-1 text-sm font-bold text-star-900">
                {accountSummary.matchesSource ? "Yes" : "No"}
              </dd>
            </div>
          </dl>

          <p className="text-[11px] leading-4 text-star-muted">
            A colleague holding the <code>bank-details.read</code> permission can confirm the bank name and account
            number. This page does not infer them from any other field.
          </p>
        </div>
      )}

      {details && (
        <div className="space-y-4">
          {/* ── Current record ─────────────────────────────────────────── */}
          {/*
            THE SITUATION BANNER — shown before the facts, because in the redacted and
            mismatched cases it is the most important thing on the panel. In the ordinary
            pending case it states what is being waited for; in the verified case it is a
            quiet confirmation.
          */}
          {recordSituation && (
            <div
              className={
                recordSituation.code === "SOURCE_MISMATCH" || recordSituation.code === "REJECTED"
                  ? "rounded-lg border border-amber-300 bg-amber-50 p-3"
                  : recordSituation.hidden
                    ? "rounded-lg border border-star-200 bg-star-50 p-3"
                    : "rounded-lg bg-[#f6f9f4] p-3"
              }
            >
              <p className="text-[11px] font-extrabold text-star-900">{recordSituation.headline}</p>
              {recordSituation.nextStep && (
                <p className="mt-1 text-[11px] leading-4 text-star-muted">{recordSituation.nextStep}</p>
              )}
            </div>
          )}

          {details.current ? (
            <Facts
              rows={[
                /*
                 * REDACTION IS RENDERED AS REDACTION.
                 *
                 * When the backend withholds the bank name and number it sends nulls, and
                 * the contract marks the record `redacted: true`. Printing "—" there would
                 * say the investor has no bank name; the truthful statement is that this
                 * viewer may not see it. Nothing is inferred to fill the gap.
                 */
                ["Bank", showIdentity ? details.current.bankName : <span key="b" className="text-star-muted">Hidden — your role cannot read bank details</span>],
                [
                  "Account number",
                  showIdentity ? (
                    <span key="n" className="font-mono">{details.current.accountNumberMasked}</span>
                  ) : (
                    <span key="n" className="text-star-muted">Hidden</span>
                  ),
                ],
                ["Status", <Pill key="s" status={details.current.status} tone={bankStatusTone(details.current.status)} />],
                /*
                 * The source match is its own fact, separate from status. A record can be
                 * PENDING_VERIFICATION and out of date at the same time, and only this row
                 * tells a verifier which of the two they are looking at.
                 */
                [
                  "Matches current source",
                  details.current.matchesSource === false ? (
                    <span key="m" className="font-bold text-amber-900">No — a later source revision exists</span>
                  ) : details.current.matchesSource === true ? (
                    "Yes"
                  ) : (
                    <span key="m" className="text-star-muted">Not stated by the backend</span>
                  ),
                ],
                ["Record version", String(details.current.version)],
                ["Verified", details.current.verification ? (
                  <span key="v">
                    {humanise(details.current.verification.decision)} on{" "}
                    {new Date(details.current.verification.decidedAt).toLocaleDateString("en-NG")} via{" "}
                    {BANK_METHOD_LABELS[details.current.verification.method ?? ""] ?? details.current.verification.method ?? "—"}
                    {details.current.verification.reference ? <span> · reference {details.current.verification.reference}</span> : null}
                  </span>
                ) : "Not verified",
                ],
              ]}
            />
          ) : (
            <p className="rounded-lg border border-dashed border-star-200 p-4 text-xs text-star-muted">
              This account has no current bank record. Activation requires a VERIFIED record, so it cannot be activated
              until an approved bank-details change has been adopted from the investor&apos;s source and
              verified.
            </p>
          )}

          {/* ── The investor's own source ───────────────────────────────── */}
          <div className="rounded-lg bg-[#f6f9f4] p-3">
            <h3 className="flex items-center gap-1.5 text-xs font-extrabold text-star-900">
              <Landmark size={13} aria-hidden="true" /> The investor&apos;s bank source
            </h3>
            {/*
              THE SOURCE, CLASSIFIED IN ONE PLACE.

              Five contract states, and the copy for each lives in `a3-bank-disclosure` so
              INCOMPLETE ("the investor must supply more") and NOT_APPROVED ("the investor
              is waiting on an approval") cannot borrow each other's wording.
            */}
            {sourceSituation && (
              <>
                {details.source.state === "OK" && (
                  <p className="mt-1 text-[11px] text-star-muted">
                    {/*
                      THE SOURCE IS REDACTED BY THE SAME RULE AS THE RECORD.

                      `showIdentity` used to gate the CURRENT RECORD only, so a viewer with
                      `accounts.read` and no `bank-details.read` was correctly told the
                      current record was hidden and then shown the bank name and masked
                      number of the investor's SOURCE two lines below. That is a real
                      disclosure leak, not a cosmetic one: it defeats the redaction the
                      contract asked for by publishing the same identity from the other
                      field, and it was found by driving the actual page as a restricted
                      viewer rather than by reading the code.

                      Nothing is inferred to fill the gap. The viewer is told the source
                      exists and how it stands, without being told whose it is.
                    */}
                    {showIdentity ? (
                      <>
                        {details.source.bankName} ·{" "}
                        <span className="font-mono">{details.source.accountNumberMasked}</span> · source{" "}
                        {humanise(details.source.source)}, version {details.source.sourceVersion}
                      </>
                    ) : (
                      <span className="text-star-muted">
                        Source record hidden — your role cannot read bank details. Its state and version are shown so
                        you can still see whether a change is possible.
                      </span>
                    )}
                  </p>
                )}
                <p
                  className={
                    sourceSituation.blocksVerification
                      ? "mt-1 text-[11px] leading-4 text-amber-900"
                      : "mt-1 text-[11px] leading-4 text-star-700"
                  }
                >
                  {sourceSituation.headline}
                </p>
                {sourceSituation.nextStep && (
                  <p className="mt-1 text-[10px] text-star-muted">{sourceSituation.nextStep}</p>
                )}
              </>
            )}
            <p className="mt-2 text-[10px] text-star-muted">
              Staff never type or edit bank details. A change request adopts the investor&apos;s own verified source, so
              this page has no field for a bank name or an account number.
            </p>
          </div>

          {/* ── The change action, from the BANK-DETAILS response ───────── */}
          <BankChangeControl details={details} account={account} onChanged={onChanged} />

          {/* ── History, with per-record verification ───────────────────── */}
          <div>
            <h3 className="mb-2 text-xs font-extrabold text-star-900">History ({details.history.length})</h3>
            {details.history.length === 0 ? (
              <p className="text-xs text-star-muted">No bank record has ever been recorded for this account.</p>
            ) : (
              <div className="space-y-2">
                {details.history.map((record) => (
                  <BankRecordRow key={record.bankDetailsId} record={record} onChanged={onChanged} />
                ))}
              </div>
            )}
            {details.history.length > 0 && (
              <p className="mt-1 text-[10px] text-star-muted">
                Newest first, up to 50 records.
              </p>
            )}
          </div>
        </div>
      )}
    </A3Section>
  );
}

/** The bank-details CHANGE request: `{reason}` only, driven by the bank-details response. */
function BankChangeControl({
  details,
  account,
  onChanged,
}: {
  details: BankDetailsResponse;
  account: AccountDetail;
  onChanged: () => void;
}) {
  const action = details.availableActions.BANK_DETAILS_CHANGE;
  /*
   * THIS COMPONENT NEEDS ITS OWN REDACTION GATE.
   *
   * It receives the bank-details response and restates the adopted identity in the step-up
   * confirmation, but it never computed `showIdentity` — the parent did, two hundred lines
   * above, in a different scope. The gate is derived here from the record itself, using the
   * same shared predicate the parent uses, so the two cannot drift apart.
   */
  const showIdentity = mayShowBankIdentity(details.current);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [pendingStepUp, setPendingStepUp] = useState(false);
  const mutation = useA3Mutation();

  const body = bankChangeBody({ reason });
  const bodyText = serializeA3Body("bankDetailsChange", body);
  const binding = details.stepUp.BANK_DETAILS_CHANGE;

  function begin() {
    const problem = validateA3Fields("bankDetailsChange", body);
    if (problem) {
      setLocalError(problem);
      return;
    }
    setLocalError(null);
    setPendingStepUp(true);
  }

  async function submit(token: string) {
    await mutation.run(
      {
        operation: "bankDetailsChange",
        targetId: account.accountId,
        // The ACCOUNT version, because that is the object this request changes.
        targetVersion: details.accountVersion,
        bodyText,
      },
      async (idempotencyKey) => {
        const result = await submitA3Mutation({
          /*
           * If-Match is REQUIRED here — 1.1.0-a3c reversed the old optional rule and
           * answers 428 PRECONDITION_REQUIRED without it. The account version is the
           * entity the adoption changes, so it is the tag to send. Sending it
           * unconditionally (rather than only when convenient) is what makes a
           * concurrent suspend-then-adopt race fail loudly instead of adopting onto a
           * stale read.
           */
          path: `/accounts/${account.accountId}/bank-details/change-requests`,
          bodyText,
          stepUpToken: token,
          ifMatch: `"${details.accountVersion}"`,
          idempotencyKey,
        });
        return { status: result.status, data: result.data };
      },
      /*
       * A 202 from this endpoint is only this request's result if the approval it names
       * is a BANK_DETAILS_CHANGE. Any other action means the page is about to report
       * somebody else's approval as this adoption.
       */
      (status, data) =>
        validateApprovalRequest(status, data, {
          successStatus: 202,
          action: ["BANK_DETAILS_CHANGE"],
          body: JSON.parse(bodyText) as Record<string, unknown>,
          /* The approval must name the account whose bank details were submitted. */
          target: { id: account.accountId },
        }),
    );
    onChanged();
  }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-3">
        <ActionButton
          action={action}
          label="Request bank-details change"
          onInvoke={() => {
            mutation.reset();
            setOpen(true);
          }}
        />
        {action?.state === "PENDING_APPROVAL" && action.approvalRequestId && <ApprovalLink id={action.approvalRequestId} />}
      </div>

      {action?.state === "BLOCKED" && <BlockerList blockers={action.blockers} />}

      {/*
        ── §2 THE SUSPEND-FIRST PATH ────────────────────────────────────────────
        1.1.0-a3c refuses bank-details adoption on an ACTIVE or RESTRICTED account
        with ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE. A bare blocker sentence
        leaves the operator stuck: the code names a PREREQUISITE, not a refusal, and
        there is no link between "blocked" and the Suspend button a few rows above.

        This is guidance only. It does not suspend anything, it does not enable
        adoption, and it does not predict what the backend will allow once suspended
        — it names the sequence and points at the existing, separately-approved
        controls. Every step still needs its own approval or verification; the backend determines actor eligibility under the recorded mode.
      */}
      {action?.state === "BLOCKED" &&
        normalizeBlockers(action.blockers).map((b) => b.code).includes("ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE") && (
          <div className="mt-2 rounded-lg border border-amber-300 bg-amber-50 p-3">
            <p className="text-[11px] font-extrabold text-amber-900">
              This account must be suspended before its bank details can change.
            </p>
            <p className="mt-1 text-[11px] leading-4 text-amber-900">
              Adoption is only possible while an account is <code>PENDING_ACTIVATION</code> or{" "}
              <code>SUSPENDED</code>. The sequence is:
            </p>
            <ol className="mt-1.5 list-decimal space-y-0.5 pl-4 text-[11px] leading-4 text-amber-900">
              <li>Request suspension of this account, and have a checker approve it.</li>
              <li>Request the bank-details change, and have an eligible actor approve it.</li>
              <li>Under standard maker–checker, a third staff member independently verifies the new details. For single-actor requests the backend determines whether the original maker may verify.</li>
              <li>Request reactivation, and have a checker approve it.</li>
            </ol>
            <p className="mt-1.5 text-[11px] leading-4 text-amber-900">
              Nothing here happens automatically, and suspending does not by itself approve an adoption. Use the
              Suspend control above to begin; that request needs its own approval.
            </p>
          </div>
        )}

      {mutation.phase === "submitted" && (
        <p role="status" className="mt-3 rounded-lg border border-star-200 bg-star-50 p-3 text-xs text-star-900">
          Submitted for approval. The bank record is <strong>not</strong> replaced yet: a checker must approve the change,
          and then a backend-eligible verifier must check the new record against documentary evidence.
        </p>
      )}

      {open && (
        <div className="mt-3 rounded-lg border border-star-200 p-4">
          <h4 className="text-xs font-extrabold text-star-900">Request bank-details change</h4>
          <p className="mt-1 text-[11px] leading-4 text-star-muted">
            This adopts the investor&apos;s current source record shown above. It does not let you enter different details,
            and the request goes STALE if the source changes before it is approved.
          </p>
          <label className="mt-3 block text-xs font-bold">
            Reason (shown to the approver and to the verifier)
            <textarea className={input + " mt-1"} rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={A3_POLICY.reasonMax} />
            <span className="mt-1 block text-[10px] font-normal text-star-muted">
              {reason.trim().length}/{A3_POLICY.reasonMax}
              {reason.trim().length < A3_POLICY.reasonMin && ` · at least ${A3_POLICY.reasonMin} required`}
            </span>
          </label>
          {localError && <p role="alert" className="mt-2 text-xs font-bold text-red-800">{localError}</p>}
          {mutation.phase === "failed" && mutation.error && (
            <>
              <p role="alert" className="mt-2 text-xs font-bold text-red-800">{mutation.error.message}</p>
              {mutation.error.blockers && <BlockerList blockers={mutation.error.blockers} />}
            </>
          )}
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" className={secondary} onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className={button} onClick={begin}>Continue to re-authentication</button>
          </div>
        </div>
      )}

      <A3StepUpDialog
        open={pendingStepUp}
        title="Re-authenticate to request a bank-details change"
        action="BANK_DETAILS_CHANGE"
        binding={binding}
        bodyText={bodyText}
        summary={[
          ["Account", details.accountReference],
          /*
           * THE CONFIRMATION SUMMARY IS A THIRD DISCLOSURE SURFACE.
           *
           * It restates what the change will adopt, so it must obey the same gate as the
           * panel it summarises — otherwise the redacted page leaks the identity at the
           * moment the operator is asked to confirm.
           */
          ["Adopts", details.source.state !== "OK" ? "the investor's source" : showIdentity ? `${details.source.bankName} ${details.source.accountNumberMasked}` : "the investor's source record (identity hidden for your role)"],
          ["Account version", `"${details.accountVersion}"`],
        ]}
        consequence="This submits a maker request. Approval and evidence verification are both required before the new bank record can be used for activation. The backend determines eligible actors."
        onAuthorized={(outcome) => {
          setPendingStepUp(false);
          setOpen(false);
          void submit(outcome.stepUpToken);
        }}
        onCancel={() => setPendingStepUp(false)}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// One bank record, with its own verification capability
// ---------------------------------------------------------------------------

/**
 * A bank record and, when the backend says it is verifiable, the verification flow.
 *
 * The step-up for verification is `record.verify.stepUp` — the BANK RECORD's own
 * binding, target type `bank_account_record`, bound to the record's version. It is
 * NOT the account's step-up, and using the account's would produce
 * 403 `STEP_UP_INVALID`.
 *
 * `verify.state` carries the independence check. When the caller made or approved the
 * change it is already `BLOCKED` with `VERIFIER_NOT_INDEPENDENT`, and if they try
 * anyway the backend answers 403 `SELF_APPROVAL_FORBIDDEN` — which this flow explains
 * rather than presenting as a fault.
 */
function BankRecordRow({ record, onChanged }: { record: BankRecord; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  /*
   * The default decision is the FIRST decision the backend allows, not a hard-coded
   * "VERIFIED". A stale record allows only REJECTED, and defaulting the select to
   * VERIFIED would put an illegal value in front of the operator and fail at submit.
   */
  const capability = verifyCapability(record.verify);
  const [decision, setDecision] = useState<string>(capability.allowed[0] ?? "");
  const [method, setMethod] = useState<string>("");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState<string>("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [pendingStepUp, setPendingStepUp] = useState(false);
  const mutation = useA3Mutation();

  const body = bankVerificationBody({ decision, method, reference, note });
  const bodyText = serializeA3Body("bankDetailsVerify", body);

  function begin() {
    /*
     * RE-ASSERT THE CAPABILITY AT SUBMIT TIME. The dialog may have been open while a
     * refetch moved the record (source changed, someone else verified it). Submitting
     * a decision that is no longer allowed would be a mutation the backend must
     * refuse; refusing it here keeps the operator's intent honest and avoids burning
     * a step-up token on a request we know is invalid.
     */
    if (!capability.allowed.includes(decision as BankDecision)) {
      setLocalError("This decision is no longer available for these details. Close this panel and review the record again.");
      return;
    }
    const problem = validateA3Fields("bankDetailsVerify", body);
    if (problem) {
      setLocalError(problem);
      return;
    }
    setLocalError(null);
    setPendingStepUp(true);
  }

  async function submit(token: string) {
    await mutation.run(
      {
        operation: "bankDetailsVerify",
        /*
         * THE TARGET IS THE BANK RECORD, not the account — the same distinction the
         * step-up registry enforces. Two records on one account are two intents.
         */
        targetId: record.bankDetailsId,
        targetVersion: record.version ?? 0,
        bodyText,
      },
      async (idempotencyKey) => {
        const result = await submitA3Mutation({
          path: `/bank-details/${record.bankDetailsId}/verification`,
          bodyText,
          stepUpToken: token,
          ifMatch: record.etag,
          idempotencyKey,
        });
        return { status: result.status, data: result.data };
      },
      /*
       * THE DIRECT ACTION ANSWERS 200, NOT 202, and returns the BankRecord itself.
       *
       * Both facts are checked: a 202 here would mean the verification was QUEUED, which
       * this operation does not do, and reporting "verified" on a queued request is the
       * false-completion this validator exists to prevent. The record must be the one
       * decided on, and the decision it records must be the decision that was sent — a
       * VERIFIED result for a REJECTED submission is the worst mismatch in the flow.
       */
      (status, data) =>
        validateBankRecord(status, data, {
          successStatus: 200,
          bankDetailsId: record.bankDetailsId,
          decision: (JSON.parse(bodyText) as { decision: string }).decision,
        }),
    );
    onChanged();
  }

  const verifiable = record.verify.state === "AVAILABLE";

  return (
    <div className="rounded-lg border border-star-200 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-xs font-extrabold text-star-900">
            {record.bankName} <span className="font-mono text-[11px] text-star-muted">{record.accountNumberMasked}</span>
          </p>
          <p className="text-[10px] text-star-muted">
            version {record.version} · recorded {new Date(record.createdAt).toLocaleString("en-NG")}
            {record.supersededAt && <> · superseded {new Date(record.supersededAt).toLocaleDateString("en-NG")}</>}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Pill status={record.status} tone={bankStatusTone(record.status)} />
          {record.source && <span className="text-[10px] text-star-muted">{humanise(record.source)}</span>}
        </div>
      </div>

      {record.verification && (
        <p className="mt-2 text-[11px] text-star-muted">
          {humanise(record.verification.decision)} by staff{" "}
          {record.verification.verifiedByStaffId ? `${record.verification.verifiedByStaffId.slice(0, 8)}…` : "not recorded"} on{" "}
          {new Date(record.verification.decidedAt).toLocaleString("en-NG")} ·{" "}
          {BANK_METHOD_LABELS[record.verification.method ?? ""] ?? record.verification.method ?? "—"} · ref{" "}
          {record.verification.reference ?? "—"}
          {record.verification.note && <> · {record.verification.note}</>}
        </p>
      )}

      {/* Verification capability, rendered even when it is not available. */}
      {record.status === "PENDING_VERIFICATION" && (
        <div className="mt-2">
          {capability.openable ? (
            <>
              <button
                type="button"
                className={secondary + " !min-h-8 !py-1 !text-[11px]"}
                onClick={() => {
                  mutation.reset();
                  setDecision(capability.allowed[0] ?? "");
                  setOpen(true);
                }}
              >
                <ShieldCheck size={12} aria-hidden="true" />{" "}
                {/*
                 * The BUTTON SAYS WHAT IT WILL DO. A stale record can only be
                 * rejected, so the label is "Reject…" and the operator is not led
                 * to expect a verification they cannot perform.
                 */}
                {capability.allowed.length === 1 && capability.allowed[0] === "REJECTED"
                  ? "Reject these bank details"
                  : capability.allowed.length === 1
                    ? "Record verification"
                    : "Review these bank details"}
              </button>
              {/*
               * BLOCKED with only REJECTED available is the stale-source case. We
               * explain WHY verification is impossible while still offering the
               * rejection, because a disabled-only control leaves the record stuck.
               */}
              {record.verify.state === "BLOCKED" && (
                <div className="mt-1">
                  <BlockerList blockers={record.verify.blockers} title="These details cannot be verified, but you can reject them" />
                </div>
              )}
            </>
          ) : (
            <>
              <button type="button" className={secondary + " !min-h-8 !py-1 !text-[11px]"} disabled>
                <ShieldCheck size={12} aria-hidden="true" /> Verification unavailable
              </button>
              {/*
               * An unexplained disabled control is a support ticket, so the reason is
               * always rendered. `capability.reason` covers DENIED/UNAVAILABLE; when
               * the state is BLOCKED with nothing allowed, the backend's own blocker
               * codes are the explanation.
               */}
              {record.verify.state === "BLOCKED" ? (
                <BlockerList blockers={record.verify.blockers} title="Verification unavailable" />
              ) : (
                <p className="mt-1 text-[11px] text-star-muted">{capability.reason}</p>
              )}
            </>
          )}
        </div>
      )}

      {open && (
        <div className="mt-3 rounded-lg border border-star-200 p-3">
          <h4 className="text-xs font-extrabold text-star-900">Evidence verification</h4>
          <p className="mt-1 text-[11px] leading-4 text-star-muted">
            This records that YOU checked documentary evidence for these details. It is not an approval, and it is not an
            external bank confirmation. You must be neither the person who requested the change nor the person who approved
            it.
          </p>

          <label className="mt-3 block text-xs font-bold">
            Decision
            <select className={input + " mt-1"} value={decision} onChange={(e) => setDecision(e.target.value)}>
              {/* Only what `verify.allowedDecisions` permits. Never the full enum. */}
              {capability.allowed.map((value) => (
                <option key={value} value={value}>{humanise(value)}</option>
              ))}
            </select>
            {capability.allowed.length === 1 && (
              <span className="mt-1 block text-[10px] font-normal text-amber-900">
                {capability.allowed[0] === "REJECTED"
                  ? "Only rejection is available: the investor's bank source changed after this record was created, so these details can no longer be verified. Reject them and start a new change request."
                  : "Only verification is available for these details."}
              </span>
            )}
          </label>

          <label className="mt-3 block text-xs font-bold">
            Document checked
            <select className={input + " mt-1"} value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="">Choose the document you checked</option>
              {BANK_VERIFICATION_METHODS.map((value) => (
                <option key={value} value={value}>{BANK_METHOD_LABELS[value] ?? value}</option>
              ))}
            </select>
          </label>

          <label className="mt-3 block text-xs font-bold">
            Reference (3–120 characters)
            <input
              className={input + " mt-1"}
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              maxLength={A3_POLICY.referenceMax}
              placeholder="Document or case reference"
            />
            <span className="mt-1 block text-[10px] font-normal text-star-muted">
              No personal information: not an email address, a phone number, a NIN, a BVN or an account number. A bare
              number is refused.
            </span>
          </label>

          <label className="mt-3 block text-xs font-bold">
            Note (optional, up to {A3_POLICY.noteMax} characters)
            <textarea className={input + " mt-1"} rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={A3_POLICY.noteMax} />
          </label>

          {localError && <p role="alert" className="mt-2 text-xs font-bold text-red-800">{localError}</p>}
          {mutation.phase === "failed" && mutation.error && (
            <p role="alert" className="mt-2 text-xs font-bold text-red-800">
              {mutation.error.code === "SELF_APPROVAL_FORBIDDEN"
                ? "The backend denied verification by this actor. Standard requests require a third, independent verifier. A recorded single-actor request is restricted to its eligible Super Admin maker."
                : mutation.error.message}
            </p>
          )}
          {mutation.phase === "applied" && (
            <p role="status" className="mt-2 text-xs font-bold text-star-900">
              Verified. This is the one A3 action that takes effect immediately — the record is now {humanise(decision).toLowerCase()}.
            </p>
          )}

          <div className="mt-3 flex justify-end gap-2">
            <button type="button" className={secondary} onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className={button} onClick={begin} disabled={mutation.phase === "submitting"}>
              Continue to re-authentication
            </button>
          </div>
        </div>
      )}

      <A3StepUpDialog
        open={pendingStepUp}
        title="Re-authenticate to record the verification"
        /*
         * THE DIRECT ACTION. This is the ONE A3 operation that executes instead of
         * queueing an approval, and its target type is `bank_account_record` — not
         * `investment_account`. The registry pairs them, so a record that supplied
         * the account's binding here would be refused rather than allowed to verify
         * the wrong object.
         */
        action="BANK_DETAILS_VERIFY"
        binding={record.verify.stepUp}
        bodyText={bodyText}
        summary={[
          ["Bank record", `${record.bankName} ${record.accountNumberMasked}`],
          ["Decision", humanise(decision)],
          ["Document", BANK_METHOD_LABELS[method] ?? "—"],
          ["Record version", record.etag],
        ]}
        consequence={
          <>
            Unlike the other A3 actions, this one takes effect immediately: it is an evidence check, not a decision about
            the investor. It will be attributed to you in the audit log.
          </>
        }
        onAuthorized={(outcome) => {
          setPendingStepUp(false);
          setOpen(false);
          void submit(outcome.stepUpToken);
        }}
        onCancel={() => setPendingStepUp(false)}
      />
    </div>
  );
}
