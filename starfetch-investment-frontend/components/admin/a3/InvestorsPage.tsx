"use client";

/**
 * INVESTORS & ACCOUNTS — the `/admin/users` section, Phase A3.
 *
 * THE SHAPE OF THIS SCREEN, AND WHY
 * ---------------------------------
 * The brief's central distinction is that **an investor is not an account**. One
 * person may own an individual account, be one of several members of a joint
 * account, and have initiated a corporate account; any of those may be absent
 * entirely (`NO_ACCOUNT`) or held in quarantine (`QUARANTINED`). The screen is
 * therefore two levels rather than one table:
 *
 *   Registry  — one row per INVESTOR: identity, the account of record if there is
 *               one, KYC, joint membership count and deactivation.
 *   Detail    — that investor's profile, EVERY account they are attached to with the
 *               RELATIONSHIP (`OWNER` / `JOINT_MEMBER` / `CORPORATE_INITIATOR`), any
 *               quarantine records, and then the selected account's own lifecycle,
 *               bank details and pending requests.
 *
 * A single flat table would have forced one row per person-or-account and quietly
 * asserted the one-identity-one-account model the backend exists to refute.
 *
 * THE FOUR RULES THIS SCREEN OBEYS
 * --------------------------------
 *  1. **Every button comes from `availableActions`.** Never from a permission list
 *     and never from a role name. A missing key is not an available action.
 *  2. **Every write is a maker REQUEST.** This screen never approves anything. There
 *     is no approve control anywhere in it; the only place an A3 request can be
 *     decided is the Approval Center.
 *  3. **503 is a state, not an error.** When the backend reports
 *     `FEATURE_UNAVAILABLE` the section stays visible and says the feature is off.
 *  4. **Nothing is inferred.** A null account is "no account", not zero. A suspended
 *     account is not "inactive". A CLOSED account is final and says so.
 *
 * WHAT IS NOT HERE, DELIBERATELY
 * ------------------------------
 * No KYC approval control, no investment execution control, no field for a bank
 * account number, BVN, NIN or TIN, and no way to enter or edit bank details. A3-D3
 * is that staff never type bank details; the bank change request adopts the
 * investor's OWN source, and the UI has no input that could contradict that.
 */

import { validateApprovalRequest } from "@/lib/admin-api/a3-response-validation";
import { useMemo, useState } from "react";
import { ChevronRight, RefreshCw, Search, ShieldAlert, Users } from "lucide-react";
import { Card, Th, Td, StatusPill, State } from "@/components/admin/prepared/UI";
import { button, secondary, input } from "@/components/admin/live/UI";
import {
  A3Section,
  ActionButton,
  ActionStateDetail,
  ApprovalLink,
  BlockerList,
  Facts,
  FeatureUnavailable,
  LimitationNote,
  Money,
  NotProvided,
  Pill,
  Text,
  When,
  accountStatusTone,
  accountStatusLabel,
  bankStatusTone,
  kycStatusTone,
  quarantineStatusTone,
} from "./A3UI";
import { useA3List, useA3Resource, useA3Search, useA3Mutation } from "./useA3";
import { A3StepUpDialog } from "./A3StepUpDialog";
import { InvestorAccountPanel } from "./InvestorAccountPanel";
import { QuarantineSection } from "./QuarantineSection";
import { submitA3Mutation } from "@/lib/admin-api/a3-client";
import { serializeA3Body, deactivationBody, validateA3Fields } from "@/lib/admin-api/a3-body";
import { A3_POLICY } from "@/lib/admin-api/a3-contracts";
import type { AccountDetail, BankDetailsResponse, InvestorDetail, InvestorRow, QuarantineRecord } from "@/lib/admin-api/a3-contracts";
import {
  ACCOUNT_STATUS_NOTES,
  DEACTIVATION_REASON_CODES,
  INVESTOR_ACCOUNT_STATUS_FILTERS,
  INVESTOR_TYPE_FILTERS,
  KYC_STATUSES,
  RELATIONSHIP_LABELS,
  humanise,
} from "@/lib/admin-api/a3-enums";

const NOTHING = "00000000-0000-0000-0000-000000000000";

export function InvestorsPage() {
  // ── Registry state ──────────────────────────────────────────────────────
  const { raw, setRaw, term } = useA3Search(A3_POLICY.searchMin);
  const [accountType, setAccountType] = useState("");
  const [accountStatus, setAccountStatus] = useState("");
  const [kycStatus, setKycStatus] = useState("");
  const [deactivated, setDeactivated] = useState("");
  /*
   * 1.1.0-a3c adds `jointMember`: filter investors by whether they belong to any
   * joint account. It is a MEMBERSHIP question, not an identity type — JOINT was
   * removed from that vocabulary, and this filter is what replaces the old, wrong
   * way of finding joint customers. Values are the contract's booleans.
   */
  const [jointMember, setJointMember] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);

  // ── Selection ───────────────────────────────────────────────────────────
  const [investorId, setInvestorId] = useState<string | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);

  // A filter change resets the page: staying on page 4 of a result set that now has
  // one page is how an operator concludes a filter "found nothing".
  function changeFilter(apply: () => void) {
    apply();
    setPage(1);
  }

  const registry = useA3List<InvestorRow>(
    "/investors",
    { page, pageSize: 25, q: term, accountType, accountStatus, kycStatus, deactivated, jointMember },
    revision,
  );

  const investor = useA3Resource<InvestorDetail>(investorId ? `/investors/${investorId}` : null, revision);
  const account = useA3Resource<AccountDetail>(accountId ? `/accounts/${accountId}` : null, revision);
  const bank = useA3Resource<BankDetailsResponse>(accountId ? `/accounts/${accountId}/bank-details` : null, revision);

  /** After a submitted request, refetch BOTH levels: the action state changes. */
  function refreshAll() {
    setRevision((n) => n + 1);
  }

  const unavailable = registry.status === "error" && registry.error?.kind === "feature-unavailable";

  return (
    <div className="space-y-5">
      {/*
        THE 503 STATE. The section stays visible, the navigation stays visible, and
        no mock data is rendered. This is the state the brief calls "disabled
        'unavailable' state, sections stay visible".
      */}
      {unavailable ? (
        <A3Section title="Registered investors">
          <FeatureUnavailable title="Investor & Account Management" reason={registry.error?.message} />
        </A3Section>
      ) : (
        <A3Section
          title="Registered investors"
          description="One row per investor. An investor is a person or company; their investment account of record is a separate object and may be absent."
          actions={
            <button type="button" className={secondary} onClick={() => registry.retry()} aria-label="Reload the investor list">
              <RefreshCw size={13} aria-hidden="true" /> Reload
            </button>
          }
        >
          {/* ── Filters ─────────────────────────────────────────────────── */}
          <div className="mb-4 flex flex-wrap items-end gap-3">
            <label className="min-w-[220px] flex-1 text-xs font-bold">
              Search
              <span className="relative mt-1 block">
                <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-star-muted" />
                <input
                  className={input + " pl-9"}
                  value={raw}
                  onChange={(e) => changeFilter(() => setRaw(e.target.value))}
                  placeholder={`Name, email or account reference (${A3_POLICY.searchMin}+ characters)`}
                  maxLength={A3_POLICY.searchMax}
                  aria-describedby="investor-search-hint"
                />
              </span>
              <span id="investor-search-hint" className="mt-1 block text-[10px] font-normal text-star-muted">
                A search shorter than {A3_POLICY.searchMin} characters shows everyone, because the backend refuses a
                shorter term.
              </span>
            </label>

            <label className="text-xs font-bold">
              Account type
              <select className={input + " mt-1"} value={accountType} onChange={(e) => changeFilter(() => setAccountType(e.target.value))}>
                <option value="">All types</option>
                {INVESTOR_TYPE_FILTERS.map((type) => (
                  <option key={type} value={type}>{humanise(type)}</option>
                ))}
              </select>
            </label>

            <label className="text-xs font-bold">
              Account status
              <select className={input + " mt-1"} value={accountStatus} onChange={(e) => changeFilter(() => setAccountStatus(e.target.value))}>
                <option value="">All statuses</option>
                {INVESTOR_ACCOUNT_STATUS_FILTERS.map((status) => (
                  <option key={status} value={status}>{humanise(status)}</option>
                ))}
              </select>
            </label>

            <label className="text-xs font-bold">
              KYC status
              <select className={input + " mt-1"} value={kycStatus} onChange={(e) => changeFilter(() => setKycStatus(e.target.value))}>
                <option value="">All KYC statuses</option>
                {KYC_STATUSES.map((status) => (
                  <option key={status} value={status}>{humanise(status)}</option>
                ))}
              </select>
            </label>

            <label className="text-xs font-bold">
              Deactivation
              <select className={input + " mt-1"} value={deactivated} onChange={(e) => changeFilter(() => setDeactivated(e.target.value))}>
                <option value="">All investors</option>
                <option value="false">Active investors only</option>
                <option value="true">Deactivated only</option>
              </select>
            </label>

            <label className="text-xs font-bold">
              Joint membership
              <select className={input + " mt-1"} value={jointMember} onChange={(e) => changeFilter(() => setJointMember(e.target.value))}>
                <option value="">All investors</option>
                <option value="true">Joint members only</option>
                <option value="false">Not joint members</option>
              </select>
            </label>
          </div>

          {/* ── Load states ─────────────────────────────────────────────── */}
          {registry.status === "loading" && <State status="loading" />}
          {registry.status === "error" && (
            <State
              status={registry.error?.httpStatus === 403 ? "forbidden" : registry.error?.kind === "feature-unavailable" ? "unavailable" : "error"}
              message={registry.error?.message}
              onRetry={registry.retry}
            />
          )}

          {registry.status === "ready" && registry.items.length === 0 && (
            <State status="empty" message="No investor matches these filters. Clear a filter, or check the account status — NO_ACCOUNT and QUARANTINED are separate states from the account lifecycle." />
          )}

          {registry.status === "ready" && registry.items.length > 0 && (
            <>
              {/*
                * The registry is a nine-column table with a 62rem minimum width, so on
                * a phone it scrolls sideways. The LAST column is the one that opens a
                * record, and at 360px a reader could not see that it existed. Say so.
                */}
              <p className="mb-1 text-[10px] text-star-muted sm:hidden">
                Scroll the table sideways to reach the Open button.
              </p>
              <div className="overflow-x-auto rounded-lg border border-star-200">
                <table className="w-full min-w-[62rem] border-collapse">
                  <thead>
                    <tr>
                      <Th>Investor</Th>
                      <Th>Account type</Th>
                      <Th>Account reference</Th>
                      <Th>Account status</Th>
                      <Th>KYC</Th>
                      <Th>Joint</Th>
                      <Th>Joined</Th>
                      <Th> </Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-star-100 bg-white">
                    {registry.items.map((row) => (
                      <tr key={row.investorId} className={investorId === row.investorId ? "bg-star-50/60" : ""}>
                        <Td>
                          <p className="font-extrabold text-star-900">{row.displayName}</p>
                          <p className="text-[11px] text-star-muted">{row.emailMasked}</p>
                          {row.deactivated && (
                            <span className="mt-1 inline-block">
                              <StatusPill tone="danger">Deactivated</StatusPill>
                            </span>
                          )}
                        </Td>
                        <Td>
                          {/* UNCLASSIFIED is a real value and is rendered as text, not blank. */}
                          <Pill status={row.accountType} />
                        </Td>
                        <Td>
                          {row.accountReference ? (
                            <span className="font-mono text-[11px]">{row.accountReference}</span>
                          ) : (
                            <span className="text-[11px] text-star-muted">No account of record</span>
                          )}
                        </Td>
                        <Td>
                          {/*
                            * NOT_ELIGIBLE and NO_ACCOUNT are different problems, so
                            * the derived statuses use written-out labels rather than
                            * a humanised token. A Pill alone would read
                            * "NOT ELIGIBLE" with no hint that the account TYPE is the
                            * missing prerequisite.
                            */}
                          <Pill status={accountStatusLabel(row.accountStatus)} tone={accountStatusTone(row.accountStatus)} />
                        </Td>
                        <Td><Pill status={row.kycStatus} tone={kycStatusTone(row.kycStatus)} /></Td>
                        <Td>
                          {/* A COUNT of memberships, labelled as one. It is NOT a joint "status". */}
                          {row.jointMemberships > 0 ? (
                            <span className="text-[11px] font-bold">{row.jointMemberships} membership{row.jointMemberships === 1 ? "" : "s"}</span>
                          ) : (
                            <span className="text-[11px] text-star-muted">None</span>
                          )}
                        </Td>
                        <Td><When value={row.createdAt} /></Td>
                        <Td>
                          <button
                            type="button"
                            className={secondary + " !min-h-8 !py-1 !text-[11px]"}
                            onClick={() => {
                              setInvestorId(row.investorId);
                              setAccountId(row.accountId);
                            }}
                            aria-label={`Open ${row.displayName}`}
                          >
                            Open <ChevronRight size={12} aria-hidden="true" />
                          </button>
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-star-200 pt-3 text-xs text-star-muted">
                <span>
                  {registry.meta.total.toLocaleString()} investor{registry.meta.total === 1 ? "" : "s"} · page{" "}
                  {registry.meta.page} of {registry.meta.totalPages}
                </span>
                <div className="flex gap-2">
                  <button type="button" className={secondary} disabled={registry.meta.page <= 1} onClick={() => setPage((n) => Math.max(1, n - 1))}>
                    Previous
                  </button>
                  <button type="button" className={secondary} disabled={registry.meta.page >= registry.meta.totalPages} onClick={() => setPage((n) => n + 1)}>
                    Next
                  </button>
                </div>
              </div>
            </>
          )}
        </A3Section>
      )}

      {/* ── Detail ──────────────────────────────────────────────────────── */}
      {investorId && (
        <InvestorDetailSection
          investorId={investorId}
          investor={investor}
          account={account}
          accountId={accountId}
          onSelectAccount={(id) => setAccountId(id)}
          onClose={() => {
            setInvestorId(null);
            setAccountId(null);
          }}
          onChanged={refreshAll}
        />
      )}

      {/* ── Account detail, bank details and pending requests ───────────── */}
      {accountId && account.status === "ready" && account.value && (
        <InvestorAccountPanel
          account={account.value}
          bank={bank}
          onChanged={refreshAll}
          onOpenInvestor={(id) => setInvestorId(id)}
        />
      )}

      {/* ── Quarantine: its own section, no new sidebar item ─────────────── */}
      <QuarantineSection revision={revision} onChanged={refreshAll} />

      {/* ── The static, honest statement of what A3 does not do ──────────── */}
      <A3Section title="What this section does not do">
        <div className="grid gap-3 sm:grid-cols-2">
          <NotProvided title="No KYC decisions here">
            KYC approval is not part of A3. This section reads the recorded KYC status and shows it as recorded; it does
            not approve, reject or advance a KYC application.
          </NotProvided>
          <NotProvided title="No investment execution">
            An ACTIVE account is shown as active. That is not a statement that the account may transact: transaction and
            investment execution belong to later phases and are not offered here.
          </NotProvided>
          <NotProvided title="No staff-entered bank details">
            There is no field for an account number, BVN, NIN or TIN anywhere in this section. A bank-details change
            adopts the investor's own source record, which the backend reads directly.
          </NotProvided>
          <NotProvided title="No approvals">
            Every request raised here is decided in the Approval Center under the backend-recorded decision mode. No approve or reject
            control exists on this page.
          </NotProvided>
        </div>
      </A3Section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Investor detail
// ---------------------------------------------------------------------------

function InvestorDetailSection({
  investorId,
  investor,
  account,
  accountId,
  onSelectAccount,
  onClose,
  onChanged,
}: {
  investorId: string;
  investor: ReturnType<typeof useA3Resource<InvestorDetail>>;
  account: ReturnType<typeof useA3Resource<AccountDetail>>;
  accountId: string | null;
  onSelectAccount: (id: string) => void;
  onClose: () => void;
  onChanged: () => void;
}) {
  const detail = investor.status === "ready" ? investor.value : undefined;

  return (
    <A3Section
      title="Investor profile"
      description="Identity, every account this investor is attached to, and any quarantine record naming them."
      actions={
        <button type="button" className={secondary} onClick={onClose}>
          Close profile
        </button>
      }
    >
      {investor.status === "loading" && <State status="loading" />}
      {investor.status === "error" && (
        <State
          status={investor.error?.kind === "feature-unavailable" ? "unavailable" : investor.error?.httpStatus === 403 ? "forbidden" : "error"}
          message={investor.error?.message}
          onRetry={investor.retry}
        />
      )}

      {detail && (
        <div className="space-y-5">
          {detail.deactivated && detail.deactivation && (
            <LimitationNote>
              <strong>This investor is deactivated.</strong> Deactivated {new Date(detail.deactivation.deactivatedAt).toLocaleDateString("en-NG")} for{" "}
              {humanise(detail.deactivation.reasonCode).toLowerCase()}. {detail.deactivation.sessionsRevoked} session
              {detail.deactivation.sessionsRevoked === 1 ? " was" : "s were"} revoked when it was approved. Deactivation is
              permanent: there is no reactivate action in this phase, and the investor cannot sign in to the investor app.
            </LimitationNote>
          )}

          <Facts
            rows={[
              ["Investor", detail.displayName],
              ["Email", detail.emailMasked],
              ["Email verified", detail.emailVerified ? "Yes" : "No"],
              ["Account type", <Pill key="t" status={detail.accountType} />],
              ["KYC status", <Pill key="k" status={detail.kycStatus} tone={kycStatusTone(detail.kycStatus)} />],
              ["Deactivated", detail.deactivated ? <StatusPill key="d" tone="danger">Yes</StatusPill> : "No"],
              ["Registered", <When key="c" value={detail.createdAt} />],
              ["Last updated", <When key="u" value={detail.updatedAt} />],
            ]}
          />

          {/* ── Accounts and relationships ─────────────────────────────── */}
          <div>
            <h3 className="mb-2 text-xs font-extrabold text-star-900">
              Accounts ({detail.accounts.length})
            </h3>
            {detail.accounts.length === 0 ? (
              <p className="rounded-lg border border-dashed border-star-200 p-4 text-xs text-star-muted">
                This investor has no investment account of record. That is a real state (<code>NO_ACCOUNT</code>), not a
                loading failure: an account is created by onboarding or by an approved quarantine resolution, neither of
                which this section performs.
              </p>
            ) : (
              <>
              <p className="mb-1 text-[10px] text-star-muted sm:hidden">
                Scroll the table sideways to reach the Open account button.
              </p>
              <div className="overflow-x-auto rounded-lg border border-star-200">
                <table className="w-full min-w-[40rem] border-collapse">
                  <thead>
                    <tr>
                      <Th>Reference</Th>
                      <Th>Account type</Th>
                      <Th>Relationship</Th>
                      <Th>Status</Th>
                      <Th> </Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-star-100 bg-white">
                    {detail.accounts.map((ref) => (
                      <tr key={ref.accountId} className={accountId === ref.accountId ? "bg-star-50/60" : ""}>
                        <Td><span className="font-mono text-[11px]">{ref.accountReference}</span></Td>
                        <Td><Pill status={ref.accountType} /></Td>
                        <Td>{RELATIONSHIP_LABELS[ref.relationship] ?? humanise(ref.relationship)}</Td>
                        <Td><Pill status={ref.status} tone={accountStatusTone(ref.status)} /></Td>
                        <Td>
                          <button type="button" className={secondary + " !min-h-8 !py-1 !text-[11px]"} onClick={() => onSelectAccount(ref.accountId)}>
                            {accountId === ref.accountId ? "Selected" : "Open account"}
                          </button>
                        </Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              </>
            )}
            <p className="mt-2 text-[11px] text-star-muted">
              An investor can own an individual account, be a member of a joint account and have initiated a corporate
              account. The relationship column is the backend's own classification, not a guess from the account type.
            </p>
          </div>

          {/* ── Quarantine naming this investor ────────────────────────── */}
          {detail.quarantine.length > 0 && <QuarantineMiniList records={detail.quarantine} />}

          {/* ── Portfolio link ─────────────────────────────────────────── */}
          {detail.portfolio && (
            <div className="rounded-lg bg-[#f6f9f4] p-3">
              <h3 className="text-xs font-extrabold text-star-900">Portfolio</h3>
              <p className="mt-1 text-[11px] text-star-muted">
                {detail.portfolio.holdingsCount} holding{detail.portfolio.holdingsCount === 1 ? "" : "s"} ·{" "}
                {detail.portfolio.transactionsCount} transaction{detail.portfolio.transactionsCount === 1 ? "" : "s"} ·{" "}
                {detail.portfolio.linkedAccountId ? "linked to an account" : "not linked to an account"}
              </p>
              <a className="mt-1 inline-block text-[11px] font-bold text-star-700 underline" href={`/admin/portfolios?id=${encodeURIComponent(detail.portfolio.portfolioId)}`}>
                Open in Portfolios
              </a>
            </div>
          )}

          {/* ── Available actions ──────────────────────────────────────── */}
          <div>
            <h3 className="mb-2 text-xs font-extrabold text-star-900">Available actions</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <ActionStateDetail label="Deactivate investor" action={detail.availableActions.DEACTIVATE} />
            </div>
            <DeactivateInvestorControl detail={detail} onDone={onChanged} />
          </div>

          {/* ── Conflicted account read (defensive) ─────────────────────── */}
          {account.status === "error" && accountId && account.error?.kind !== "feature-unavailable" && (
            <State status="error" message={account.error?.message} onRetry={account.retry} />
          )}
        </div>
      )}
    </A3Section>
  );
}

/** A compact quarantine list, reused by the investor profile and the portfolio detail. */
export function QuarantineMiniList({ records }: { records: QuarantineRecord[] }) {
  return (
    <div>
      <h3 className="mb-2 text-xs font-extrabold text-star-900">Quarantine ({records.length})</h3>
      <ul className="space-y-2">
        {records.map((record) => (
          <li key={record.quarantineId} className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-extrabold">{humanise(record.reasonCode)}</span>
              <StatusPill tone={quarantineStatusTone(record.status)}>{humanise(record.status)}</StatusPill>
            </div>
            <p className="mt-1">
              Frozen at backfill: {record.holdingsCount} holding{record.holdingsCount === 1 ? "" : "s"} worth{" "}
              <Money minor={record.holdingsValueMinorSum} /> · {record.transactionsCount} transaction
              {record.transactionsCount === 1 ? "" : "s"} totalling <Money minor={record.transactionsAmountMinorSum} />
            </p>
            <p className="mt-1 text-[10px]">Recorded {new Date(record.createdAt).toLocaleDateString("en-NG")}. Values are the backfill's own, not a live valuation.</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The deactivation dialog — the request the provisional UI got wrong
// ---------------------------------------------------------------------------

/**
 * DEACTIVATE INVESTOR.
 *
 * The provisional dialog posted `{reason}` alone and received 400 `VALIDATION_FAILED`
 * (missing `reasonCode`), or 403 `STEP_UP_REQUIRED` with a code and no step-up. It
 * now:
 *
 *   - requires a REASON CODE from the contract's six values;
 *   - requires a reason of 8–2000 characters (the backend's rule, not a 10-character
 *     guess);
 *   - goes through the governance step-up bound to the investor's own `etag` and the
 *     exact body bytes;
 *   - states the consequence — permanence and session revocation — BEFORE submission,
 *     because those are what approval will do, not what requesting does.
 */
function DeactivateInvestorControl({ detail, onDone }: { detail: InvestorDetail; onDone: () => void }) {
  const action = detail.availableActions.DEACTIVATE;
  const [open, setOpen] = useState(false);
  const [reasonCode, setReasonCode] = useState("");
  const [reason, setReason] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState<{ bodyText: string } | null>(null);
  const mutation = useA3Mutation();

  if (!action || action.state === "DENIED") return null;

  const body = deactivationBody({ reasonCode, reason });
  const bodyText = serializeA3Body("investorDeactivate", body);
  const binding = detail.stepUp.DEACTIVATE;

  function begin() {
    const problem = validateA3Fields("investorDeactivate", body);
    if (problem) {
      setLocalError(problem);
      return;
    }
    setLocalError(null);
    setStepUp({ bodyText });
  }

  async function submit(stepUpToken: string) {
    await mutation.run(
      {
        operation: "investorDeactivate",
        targetId: detail.investorId,
        targetVersion: detail.version ?? 0,
        bodyText,
      },
      async (idempotencyKey) => {
        const result = await submitA3Mutation({
          path: `/investors/${detail.investorId}/deactivation-requests`,
          bodyText,
          stepUpToken,
          ifMatch: detail.etag,
          idempotencyKey,
        });
        return { status: result.status, data: result.data };
      },
      /* The 202 must name an INVESTOR_DEACTIVATE approval — nothing else is this result. */
      (status, data) =>
        validateApprovalRequest(status, data, {
          successStatus: 202,
          action: ["INVESTOR_DEACTIVATE"],
          body: JSON.parse(bodyText) as Record<string, unknown>,
          /* The approval must name the investor this screen submitted (Round 6, item 1). */
          target: { id: detail.investorId },
        }),
    );
    onDone();
  }

  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <ActionButton
          action={action}
          label="Request deactivation"
          onInvoke={() => {
            mutation.reset();
            setOpen(true);
          }}
          onOpenRequest={() => undefined}
          variant="secondary"
        />
        {action.state === "PENDING_APPROVAL" && action.approvalRequestId && (
          <ApprovalLink id={action.approvalRequestId} />
        )}
      </div>

      {action.state === "BLOCKED" && <BlockerList blockers={action.blockers} />}

      {mutation.phase === "submitted" && !open && (
        <p role="status" className="mt-3 rounded-lg border border-star-200 bg-star-50 p-3 text-xs text-star-900">
          Submitted for approval. The investor is <strong>not</strong> deactivated yet: a different eligible staff member
          must approve the request in the Approval Center. When they do, their sessions and refresh tokens are revoked and
          the change is permanent.
        </p>
      )}
      {mutation.phase === "uncertain" && !open && (
        <p role="alert" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
          {mutation.error?.message ?? "The outcome of that request is unknown."} Check the investor&apos;s pending requests
          before retrying — the same request may already exist.
        </p>
      )}

      {open && (
        <div className="mt-3 rounded-lg border border-star-200 p-4">
          <h4 className="text-xs font-extrabold text-star-900">Request investor deactivation</h4>
          <div className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
            <ShieldAlert size={14} aria-hidden="true" className="mb-1" />
            <strong>Deactivation is permanent.</strong> Once approved, the investor&apos;s sessions and refresh tokens are
            revoked, they cannot sign in to the investor app, and there is no reactivate action in this phase. It is also
            blocked while they own an active account or belong to an active joint account — the backend will say which.
          </div>

          <label className="mt-3 block text-xs font-bold">
            Reason code
            <select className={input + " mt-1"} value={reasonCode} onChange={(e) => setReasonCode(e.target.value)}>
              <option value="">Choose a reason code</option>
              {DEACTIVATION_REASON_CODES.map((code) => (
                <option key={code} value={code}>{humanise(code)}</option>
              ))}
            </select>
          </label>

          <label className="mt-3 block text-xs font-bold">
            Reason (shown to the approver)
            <textarea
              className={input + " mt-1"}
              rows={4}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={A3_POLICY.reasonMax}
              placeholder={`${A3_POLICY.reasonMin}–${A3_POLICY.reasonMax} characters`}
            />
            <span className="mt-1 block text-[10px] font-normal text-star-muted">
              {reason.trim().length}/{A3_POLICY.reasonMax} characters
              {reason.trim().length < A3_POLICY.reasonMin && ` · at least ${A3_POLICY.reasonMin} required`}
            </span>
          </label>

          {localError && <p role="alert" className="mt-2 text-xs font-bold text-red-800">{localError}</p>}
          {mutation.phase === "failed" && mutation.error && (
            <p role="alert" className="mt-2 text-xs font-bold text-red-800">{mutation.error.message}</p>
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
        open={open && stepUp !== null}
        title="Re-authenticate to request deactivation"
        action="INVESTOR_DEACTIVATE"
        binding={binding}
        bodyText={stepUp?.bodyText ?? bodyText}
        summary={[
          ["Investor", detail.displayName],
          ["Email", detail.emailMasked],
          ["Reason code", reasonCode ? humanise(reasonCode) : "—"],
          ["Investor version", detail.etag],
        ]}
        consequence={
          <>
            This submits a deactivation REQUEST. It does not deactivate the investor: another staff member must approve it,
            and only then are their sessions revoked.
          </>
        }
        onAuthorized={(outcome) => {
          setStepUp(null);
          setOpen(false);
          void submit(outcome.stepUpToken);
        }}
        onCancel={() => setStepUp(null)}
      />
    </>
  );
}
