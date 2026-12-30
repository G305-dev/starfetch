"use client";

/**
 * ACCOUNT QUARANTINE — the backfill reconciliation queue.
 *
 * A quarantine record means the backfill found a PORTFOLIO it could not confidently
 * attach to an account of record. Nothing is broken: the portfolio is held, its
 * holdings and transactions are frozen at the values the run measured, and a human
 * must decide what it belongs to.
 *
 * WHAT THE UI MUST NOT DO, PER THE BRIEF
 * --------------------------------------
 *  "Do not permit UI guessing ownership; display backend decisions. If backend has no
 *   target-specific eligibility, use capability/permission plus supported record
 *   fields, call backend and display blockers; never claim locally verified
 *   eligibility."
 *
 * So the resolution flow:
 *   - offers the three contract resolutions and nothing else;
 *   - for `LINK_EXISTING_ACCOUNT` requires an ACTUAL account identifier that the
 *     operator selected, and will not submit without one;
 *   - performs NO local eligibility check that could be mistaken for authority. It
 *     calls the backend, and if the backend refuses it renders the backend's own
 *     blocker codes. The one thing it checks locally is that an identifier is present
 *     and UUID-shaped, because that is a request-shape fact, not an ownership claim;
 *   - sends `accountId` ONLY for `LINK_EXISTING_ACCOUNT` (the backend refuses it
 *     otherwise), and never for `CREATE_ACCOUNT` or `NO_ACCOUNT`.
 *
 * The financial totals are labelled as the backfill's frozen figures, with their
 * units, because reading them as a live balance would be a fabricated valuation.
 */

import { validateApprovalRequest } from "@/lib/admin-api/a3-response-validation";
import { useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { Th, Td, StatusPill, State } from "@/components/admin/prepared/UI";
import { button, secondary, input } from "@/components/admin/live/UI";
import { A3Section, ActionButton, ApprovalLink, BlockerList, Facts, Money, MoneyTotals, Pill, When, quarantineStatusTone } from "./A3UI";
import { useA3List, useA3Mutation } from "./useA3";
import { A3StepUpDialog } from "./A3StepUpDialog";
import {
  QUARANTINE_RESOLUTION_REQUIREMENTS,
  maySubmitResolution,
  quarantineAuthority,
} from "@/lib/admin-api/a3-quarantine-authority";
import { submitA3Mutation } from "@/lib/admin-api/a3-client";
import { quarantineResolutionBody, serializeA3Body, validateA3Fields } from "@/lib/admin-api/a3-body";
import { A3_POLICY } from "@/lib/admin-api/a3-contracts";
import type { QuarantineRecord } from "@/lib/admin-api/a3-contracts";
import {
  QUARANTINE_RESOLUTIONS,
  QUARANTINE_RESOLUTION_LABELS,
  QUARANTINE_STATUSES,
  humanise,
  quarantineOutcomeLabel,
} from "@/lib/admin-api/a3-enums";

export function QuarantineSection({ revision, onChanged }: { revision: number; onChanged: () => void }) {
  const [status, setStatus] = useState("OPEN");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<string | null>(null);

  const list = useA3List<QuarantineRecord>("/account-quarantine", { page, pageSize: 25, status }, revision);
  const record = list.status === "ready" ? list.items.find((item) => item.quarantineId === selected) ?? null : null;

  return (
    <A3Section
      id="quarantine"
      title="Account quarantine"
      description="Portfolios the backfill could not attach to an account of record. Each needs a human decision, and the decision goes through the Approval Center."
      actions={
        <>
          <label className="text-[11px] font-bold">
            Status
            <select
              className={input + " mt-1 !min-h-8 !py-1 !text-[11px]"}
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                setPage(1);
                setSelected(null);
              }}
            >
              <option value="">All</option>
              {QUARANTINE_STATUSES.map((value) => (
                <option key={value} value={value}>{humanise(value)}</option>
              ))}
            </select>
          </label>
          <button type="button" className={secondary} onClick={() => list.retry()}>
            <RefreshCw size={13} aria-hidden="true" /> Reload
          </button>
        </>
      }
    >
      {list.status === "loading" && <State status="loading" />}
      {list.status === "error" && (
        <State
          status={list.error?.kind === "feature-unavailable" ? "unavailable" : list.error?.httpStatus === 403 ? "forbidden" : "error"}
          message={list.error?.message}
          onRetry={list.retry}
        />
      )}

      {list.status === "ready" && list.items.length === 0 && (
        <p className="rounded-lg border border-dashed border-star-200 p-6 text-center text-xs text-star-muted">
          {status === "OPEN"
            ? "No open quarantine records. Every portfolio the backfill found has a recorded decision."
            : "No quarantine record matches this status."}
        </p>
      )}

      {list.status === "ready" && list.items.length > 0 && (
        <>
          <div className="overflow-x-auto rounded-lg border border-star-200">
            <table className="w-full min-w-[58rem] border-collapse">
              <thead>
                <tr>
                  <Th>Reason</Th>
                  <Th>Subject</Th>
                  <Th className="text-right">Holdings</Th>
                  <Th className="text-right">Frozen value</Th>
                  <Th>Status</Th>
                  <Th>Raised</Th>
                  <Th> </Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-star-100 bg-white">
                {list.items.map((item) => (
                  <tr key={item.quarantineId} className={selected === item.quarantineId ? "bg-star-50/60" : ""}>
                    <Td><span className="font-bold">{humanise(item.reasonCode)}</span></Td>
                    <Td>
                      <span className="text-[11px] text-star-muted">
                        {humanise(item.subjectKind)} ·{" "}
                        {item.subject.investorId
                          ? `investor ${item.subject.investorId.slice(0, 8)}…`
                          : item.subject.jointAccountId
                            ? `joint ${item.subject.jointAccountId.slice(0, 8)}…`
                            : item.subject.corporateAccountId
                              ? `corporate ${item.subject.corporateAccountId.slice(0, 8)}…`
                              : "no subject recorded"}
                      </span>
                    </Td>
                    <Td className="text-right">{item.holdingsCount}</Td>
                    <Td className="text-right">
                      <MoneyTotals
                        totalsCurrency={item.totalsCurrency}
                        totalsByCurrency={item.totalsByCurrency}
                        scalarMinor={item.holdingsValueMinorSum}
                        field="holdingsValueMinorSum"
                        label="holdings"
                      />
                    </Td>
                    <Td><Pill status={item.status} tone={quarantineStatusTone(item.status)} /></Td>
                    <Td><When value={item.createdAt} /></Td>
                    <Td>
                      <button
                        type="button"
                        className={secondary + " !min-h-8 !py-1 !text-[11px]"}
                        onClick={() => setSelected(item.quarantineId === selected ? null : item.quarantineId)}
                      >
                        {selected === item.quarantineId ? "Hide" : "Open"}
                      </button>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-star-200 pt-3 text-xs text-star-muted">
            <span>
              {list.meta.total.toLocaleString()} record{list.meta.total === 1 ? "" : "s"} · page {list.meta.page} of{" "}
              {list.meta.totalPages}
            </span>
            <div className="flex gap-2">
              <button type="button" className={secondary} disabled={list.meta.page <= 1} onClick={() => setPage((n) => Math.max(1, n - 1))}>
                Previous
              </button>
              <button type="button" className={secondary} disabled={list.meta.page >= list.meta.totalPages} onClick={() => setPage((n) => n + 1)}>
                Next
              </button>
            </div>
          </div>
        </>
      )}

      {record && <QuarantineDetail record={record} onChanged={onChanged} />}
    </A3Section>
  );
}

// ---------------------------------------------------------------------------
// One record
// ---------------------------------------------------------------------------

/**
 * THE FINDING DETAIL — exported so it can be mounted directly by its own test.
 *
 * ── Round 8, item 2 ────────────────────────────────────────────────────────
 *
 * The brief asks for a COMPONENT test of the absent-`stepUp` path. That path is this
 * component's render body: `QuarantineSection` fetches a list and opens a row, so driving it
 * through the list would mix two concerns — the fetch and the render — and a failure in the
 * fetch would look like a failure in the binding handling.
 *
 * Exporting the detail lets the suite mount the SHIPPED component over a record it supplies,
 * which is what makes the assertion about the binding rather than about the list. It is not
 * a test-only copy: `QuarantineSection` renders this exact component, so nothing can diverge
 * between what the test mounts and what the operator sees. (The integration path — the
 * section's own fetch, the row's Open control, and the detail inside it — is covered
 * separately by the same suite.)
 */
export function QuarantineDetail({ record, onChanged }: { record: QuarantineRecord; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [resolution, setResolution] = useState("");
  const [accountId, setAccountId] = useState("");
  const [reason, setReason] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [pendingStepUp, setPendingStepUp] = useState(false);
  const mutation = useA3Mutation();

  const body = quarantineResolutionBody({
    resolution,
    reason,
    accountId: accountId.trim() === "" ? undefined : accountId.trim(),
  });
  const bodyText = serializeA3Body("quarantineResolve", body);
  /*
   * ── AN ABSENT `stepUp` MUST NOT THROW BEFORE THE AUTHORITY RUNS (Round 8, item 2) ──
   *
   * This line was `const binding = record.stepUp.RESOLVE;`. `stepUp` is OPTIONAL on
   * `QuarantineRecord`, so a record that omits it — or omits `RESOLVE` within it — threw a
   * TypeError during render. The consequence is worse than a disabled button: the whole
   * finding fails to render, so the operator cannot even see the reason code, the frozen
   * holdings or the fact that a decision is pending. A missing governance binding is a
   * reason to refuse the ACTION, never a reason to lose the RECORD.
   *
   * The binding is therefore read defensively and in one place. `quarantineAuthority` is
   * given the raw, possibly-absent `record.stepUp` and decides for itself — a null binding
   * is already treated exactly like an absent one there, so the fail-closed behaviour and
   * its operator-facing explanation come from the single authority rather than being
   * restated here.
   *
   * `A3StepUpDialog` already takes `binding: A3StepUpBinding | undefined` and refuses a
   * missing binding on its own path, so a record can never reach a dialogue it cannot sign.
   */
  const binding = record.stepUp?.RESOLVE;

  /*
   * AUTHORISATION IS NOT A STATUS FIELD, AND A BINDING IS NOT A PERMISSION.
   *
   * Round 3 read this record as carrying no governance capabilities and enabled the
   * control from `status === "OPEN"` plus a step-up binding. That was wrong twice over:
   * 1.1.0-a3c DOES supply `availableActions.RESOLVE`, and it supplies
   * `pendingApprovalRequestId` separately from `resolutionApprovalRequestId`. So an
   * operator whose action was DENIED, BLOCKED, PENDING_APPROVAL or UNAVAILABLE still
   * got an enabled button.
   *
   * `quarantineAuthority` now reads the capability object, requires AVAILABLE, requires
   * a named permission, and treats the binding as the last necessary condition rather
   * than the whole test.
   */
  const authority = quarantineAuthority({
    status: record.status,
    resolution: record.resolution,
    pendingApprovalRequestId: record.pendingApprovalRequestId,
    resolutionApprovalRequestId: record.resolutionApprovalRequestId,
    availableActions: record.availableActions,
    stepUp: record.stepUp,
    quarantineId: record.quarantineId,
    /*
     * THE RECORD'S OWN VERSION (Round 7, item 1). Passed so the authority can require
     * `stepUp.RESOLVE.targetVersion` to EQUAL it. Omitted from this call before Round 7,
     * which is why a binding for version 4 enabled a control on a record at version 5.
     */
    version: record.version,
  });
  const resolvable = authority.canRequest;

  function begin() {
    const problem = validateA3Fields("quarantineResolve", body);
    if (problem) {
      setLocalError(problem);
      return;
    }
    setLocalError(null);
    setPendingStepUp(true);
  }

  async function submit(token: string) {
    /*
     * RE-CHECK IMMEDIATELY BEFORE SENDING.
     *
     * The dialog can be open for minutes. If the finding gained an open request while
     * the operator was re-authenticating, sending now would be the duplicate the
     * backend refuses — and the operator would see a 409 they did not cause. The
     * authority is re-run against the record as it stands, not as it rendered.
     */
    const now = maySubmitResolution({
      status: record.status,
      resolution: record.resolution,
      pendingApprovalRequestId: record.pendingApprovalRequestId,
      resolutionApprovalRequestId: record.resolutionApprovalRequestId,
      availableActions: record.availableActions,
      stepUp: record.stepUp,
      quarantineId: record.quarantineId,
      /* Re-checked against the version as the record stands NOW, not as it rendered. */
      version: record.version,
    });
    if (!now.ok) {
      setLocalError(now.reason);
      return;
    }
    await mutation.run(
      {
        operation: "quarantineResolve",
        /*
         * THE QUARANTINE RECORD, not the investor and not the portfolio. That is the
         * object the request acts on and the one the step-up binding names, so two
         * quarantines on one investor are two distinct intents.
         */
        targetId: record.quarantineId,
        /*
         * NO FALLBACK (Round 7, item 1).
         *
         * Round 6 read `record.version ?? 0`, which minted a version 0 the record never
         * claimed — and 0 is exactly what a first-revision record carries, so the fabricated
         * value could not be told from a real one. `now.recordVersion` is the number the
         * re-check just compared against the binding, and it is non-null whenever `now.ok`
         * is true, which is the only way control reaches here.
         */
        targetVersion: now.recordVersion as number,
        bodyText,
      },
      async (idempotencyKey) => {
        const result = await submitA3Mutation({
          path: `/account-quarantine/${record.quarantineId}/resolution-requests`,
          bodyText,
          stepUpToken: token,
          ifMatch: record.etag,
          idempotencyKey,
        });
        return { status: result.status, data: result.data };
      },
      /*
       * THE 202 MUST NAME THIS OPERATION'S APPROVAL. A resolution request that returns
       * an approval for a different action has not queued this resolution, and the
       * operator must not be told it has.
       */
      (status, data) =>
        validateApprovalRequest(status, data, {
          successStatus: 202,
          action: ["ACCOUNT_QUARANTINE_RESOLVE"],
          body: JSON.parse(bodyText) as Record<string, unknown>,
          /*
           * THE SUBMITTED TARGET (Round 6, item 1). Two open findings can both take a
           * resolution request; the approval must name THIS one.
           */
          target: { id: record.quarantineId },
        }),
    );
    onChanged();
  }

  return (
    <div className="mt-3 rounded-lg border border-star-200 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h3 className="text-xs font-extrabold text-star-900">
          {humanise(record.reasonCode)} · {humanise(record.subjectKind)}
        </h3>
        <Pill status={record.status} tone={quarantineStatusTone(record.status)} />
      </div>

      <div className="mt-3">
        <Facts
          rows={[
            ["Quarantine record", <span key="q" className="font-mono text-[11px]">{record.quarantineId}</span>],
            ["Portfolio", record.subject.portfolioId ? <span key="p" className="font-mono text-[11px]">{record.subject.portfolioId}</span> : "Not recorded"],
            ["Holdings (frozen)", String(record.holdingsCount)],
            /*
              * MIXED / NONE aware. `holdingsValueMinorSum` is "0" when totalsCurrency
              * is MIXED or NONE, so a plain <Money> here would state a confident zero
              * for a finding that is not empty.
              */
            [
              `Holdings value (frozen, ${record.totalsCurrency === "MIXED" ? "several currencies" : record.totalsCurrency})`,
              <MoneyTotals
                key="hv"
                totalsCurrency={record.totalsCurrency}
                totalsByCurrency={record.totalsByCurrency}
                scalarMinor={record.holdingsValueMinorSum}
                field="holdingsValueMinorSum"
                label="holdings"
              />,
            ],
            ["Transactions (frozen)", String(record.transactionsCount)],
            [
              `Transactions total (frozen, ${record.totalsCurrency === "MIXED" ? "several currencies" : record.totalsCurrency})`,
              <MoneyTotals
                key="tv"
                totalsCurrency={record.totalsCurrency}
                totalsByCurrency={record.totalsByCurrency}
                scalarMinor={record.transactionsAmountMinorSum}
                field="transactionsAmountMinorSum"
                label="transaction"
              />,
            ],
            ["Backfill run", record.backfillRunId ? <span key="b" className="font-mono text-[11px]">{record.backfillRunId}</span> : "Not recorded"],
            ["Raised", <When key="c" value={record.createdAt} />],
            ...(record.resolution
              ? ([
                  /*
                   * The RECORDED OUTCOME, in its own vocabulary. This row previously
                   * used the request labels, which turned an intention into a fact.
                   */
                  ["Resolution outcome", quarantineOutcomeLabel(record.resolution)],
                  ["Resolved account", record.resolvedAccountId ? <span key="ra" className="font-mono text-[11px]">{record.resolvedAccountId}</span> : "None"],
                  ["Resolved", <When key="rt" value={record.resolvedAt} />],
                ] as Array<[string, React.ReactNode]>)
              : []),
          ]}
        />
        <p className="mt-2 text-[10px] text-star-muted">
          The counts and amounts above are FROZEN at the moment the backfill measured them. They are not a live valuation
          and no market value is implied.
        </p>
      </div>

      {record.resolutionApprovalRequestId && (
        <p className="mt-2 text-[11px]">
          <ApprovalLink id={record.resolutionApprovalRequestId} label="Open the resolution request" />
        </p>
      )}

      {record.details !== null && record.details !== undefined && (
        <details className="mt-3 rounded-lg bg-[#f6f9f4] p-3">
          <summary className="cursor-pointer text-[11px] font-bold text-star-900">Recorded details</summary>
          <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all text-[10px] text-star-muted">
            {JSON.stringify(record.details, null, 2)}
          </pre>
        </details>
      )}

      {/* ── Resolution ──────────────────────────────────────────────────── */}
      <div className="mt-4">
        <h4 className="text-xs font-extrabold text-star-900">Resolution</h4>
        {!resolvable ? (
          <div className="mt-1 space-y-2">
            <p className="text-[11px] leading-4 text-star-muted">{authority.reason}</p>
            {/*
              A BLOCKED action states WHY, using the backend's own codes. A disabled
              button with no reason is the defect that taught operators to stop reading
              buttons; and a blocker list rendered only in a tooltip is the same defect
              with extra steps.
            */}
            {authority.state === "BLOCKED" && authority.blockers.length > 0 && (
              <BlockerList blockers={record.availableActions?.RESOLVE?.blockers} />
            )}
            {/*
              PENDING_APPROVAL links to the EXISTING request. This is the requirement
              that an open request prevents a duplicate: the operator is sent to the
              request they already have rather than invited to make another.
            */}
            {authority.pendingRequestId && (
              <ApprovalLink id={authority.pendingRequestId} />
            )}
          </div>
        ) : (
          <>
            <p className="mt-1 text-[11px] leading-4 text-star-muted">
              A resolution is a REQUEST: an eligible actor decides it in the Approval Center under the recorded authorization policy. The backend validates
              the target it is given; this page does not claim to have verified ownership eligibility itself.
            </p>
            <p className="mt-1 text-[11px] leading-4 text-star-muted">
              The backend reports this action available to you
              {authority.requiredPermission ? ` under the ${authority.requiredPermission} permission` : ""}.
            </p>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                className={button}
                onClick={() => { mutation.reset(); setOpen(true); }}
                disabled={mutation.phase === "submitting"}
              >
                Request a resolution
              </button>
            </div>

            {mutation.phase === "submitted" && (
              <p role="status" className="mt-3 rounded-lg border border-star-200 bg-star-50 p-3 text-xs text-star-900">
                Submitted for approval. The quarantine record is unchanged until a different eligible staff member approves
                the resolution.
              </p>
            )}

            {/*
             * AN UNPROVABLE 2xx IS REPORTED AS UNCERTAIN, NEVER AS A REQUEST.
             *
             * Round 4 §5 proved this panel had no branch for `mutation.phase ===
             * "uncertain"`: the hook classified a 2xx that identifies nothing as
             * uncertain (correctly), and the panel then rendered NOTHING — no
             * submitted notice, no error. An operator who read the screen would
             * conclude either that nothing happened or that it had been accepted,
             * and both are guesses.
             *
             * The outcome is genuinely unknown: the backend may have created the
             * request. The panel therefore says so, tells the operator to RELOAD and
             * CHECK rather than to send it again, and does not offer a second
             * submission while the answer is unknown. The wording and the styling
             * follow the Approval Center's "Decision not confirmed" panel, because
             * two different phrasings of the same situation teach operators to trust
             * neither.
             */}
            {mutation.phase === "uncertain" && (
              <div role="alert" className="mt-3 rounded-lg border border-amber-300 bg-amber-50/70 p-3">
                <p className="text-xs font-extrabold text-amber-900">Outcome not confirmed</p>
                <p className="mt-1 text-[11px] leading-4 text-amber-900">
                  The resolution request may or may not have been created — the backend answered, but the answer did not
                  say which request it produced, so this page cannot report success. Reload the record and check whether
                  an approval request now appears before trying again. Sending it twice would create two requests needing
                  two decisions.
                </p>
                {/*
                  THE SPECIFIC REASON, WHEN THERE IS ONE.
                  "The approval came back for ACCOUNT_SUSPEND rather than the resolution you
                  requested" is something an operator can act on and report; "unknown" is not.
                  `problem` is set by the hook only when a 2xx failed validation, so it is
                  absent for an ordinary dropped connection.
                */}
                {mutation.problem && !mutation.problem.ok && (
                  <p className="mt-2 border-t border-amber-200 pt-2 text-[11px] font-bold leading-4 text-amber-900">
                    What the answer contained: {mutation.problem.detail}
                  </p>
                )}
              </div>
            )}
          </>
        )}

        {open && (
          <div className="mt-3 rounded-lg border border-star-200 p-3">
            <label className="block text-xs font-bold">
              Resolution
              <select className={input + " mt-1"} value={resolution} onChange={(e) => setResolution(e.target.value)}>
                <option value="">Choose a resolution</option>
                {QUARANTINE_RESOLUTIONS.map((value) => (
                  <option key={value} value={value}>{QUARANTINE_RESOLUTION_LABELS[value] ?? humanise(value)}</option>
                ))}
              </select>
            </label>

            {resolution === "LINK_EXISTING_ACCOUNT" && (
              <label className="mt-3 block text-xs font-bold">
                Account identifier to link
                <span className="relative mt-1 block">
                  <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-star-muted" />
                  <input
                    className={input + " pl-9 font-mono"}
                    value={accountId}
                    onChange={(e) => setAccountId(e.target.value)}
                    placeholder="Paste the account UUID"
                    maxLength={36}
                    aria-describedby="link-account-hint"
                  />
                </span>
                <span id="link-account-hint" className="mt-1 block text-[10px] font-normal text-star-muted">
                  An actual account identifier is required. Copy it from the account you have already confirmed belongs to
                  this owner — this page will not guess one, and the backend refuses a target it considers invalid.
                </span>
              </label>
            )}

            {resolution === "CREATE_ACCOUNT" && (
              <p className="mt-3 rounded-lg bg-[#f6f9f4] p-3 text-[11px] leading-4 text-star-muted">
                <strong>A new account will be created</strong> by the approval, owned by the subject above. No account
                identifier is sent, because there is no existing account to reference.
              </p>
            )}

            {resolution === "NO_ACCOUNT" && (
              <p className="mt-3 rounded-lg bg-[#f6f9f4] p-3 text-[11px] leading-4 text-star-muted">
                <strong>No account will be created.</strong> The portfolio is recorded as needing no account of record. No
                account identifier is sent.
              </p>
            )}

            <label className="mt-3 block text-xs font-bold">
              Reason (shown to the approver)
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
          title="Re-authenticate to request the resolution"
          action="ACCOUNT_QUARANTINE_RESOLVE"
          binding={binding}
          bodyText={bodyText}
          summary={[
            ["Quarantine", record.quarantineId],
            ["Resolution", QUARANTINE_RESOLUTION_LABELS[resolution] ?? "—"],
            ...(resolution === "LINK_EXISTING_ACCOUNT" ? ([["Link to account", accountId.trim() || "—"]] as Array<[string, string]>) : []),
            ["Record version", record.etag],
          ]}
          consequence="This submits a maker request. The portfolio is not linked, created or dismissed until a different eligible staff member approves it."
          onAuthorized={(outcome) => {
            setPendingStepUp(false);
            setOpen(false);
            void submit(outcome.stepUpToken);
          }}
          onCancel={() => setPendingStepUp(false)}
        />
      </div>
    </div>
  );
}
