"use client";
import { A45Actions, useRecordId } from "@/components/admin/a4/A45Actions";
import { InterestSchedule051 } from "@/components/admin/a4/InterestSchedule051";
import { QuotePreview040 } from "@/components/admin/a4/QuotePreview040";

/**
 * INVESTMENTS — A4. Prepared, approved, funded, booked; the lifecycle and what is actually booked.
 *
 * THE THREE NUMBERS THAT MUST NOT BLUR
 * ------------------------------------
 * §4 keeps `requestedAmountMinor` (what a draft asked for) separate from
 * `amountInvestedMinor` (what was actually booked). Those are different facts and only the
 * second one is a holding. A page that shows "amount" from whichever is non-null would
 * overstate the book by every unbooked request, so this page renders both, labelled, and
 * never sums them.
 *
 * `currentValueMinor` and `totalReturnMinor` are separately labelled "When last valued", and a
 * null `valuationStatus` renders as "Not measured" — the contract says null means not measured,
 * and a return of ₦0.00 would be a measurement.
 *
 * ELIGIBILITY IS A3'S, NOT THIS PAGE'S
 * ------------------------------------
 * §1: "A3 remains authoritative for investment accounts, KYC eligibility, bank-source
 * binding." The detail panel shows `accountEligibility` as A3's answer. This page never
 * recomputes eligibility from kycStatus, because doing so would be a second, weaker opinion
 * about a compliance question.
 */

import { useMemo, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { Th, Td, State, Card } from "@/components/admin/prepared/UI";
import { secondary, input } from "@/components/admin/live/UI";
import {
  Section,
  MoneyOrZero,
  Instant,
  BusinessDate,
  StatusWithMeaning,
  LifecycleRail,
  PhaseUnavailable,
  LoadFailure,
  EmptyState,
  Limitation,
  Facts,
  StatusFromTable,
  Pill,
} from "@/components/admin/a4/A45UI";
import { useA45List, useA45Resource, useA45Search } from "@/components/admin/a4/useA45";
import { A45_PATH } from "@/lib/admin-api/a45-client";
import { A45_SEARCH_MIN, A45_PAGE_SIZE_DEFAULT } from "@/lib/admin-api/a45-query";
import { INVESTMENT_STATUS_LABELS, statusLabel } from "@/lib/admin-api/a45-enums";
import {
  type Investment,
  type InvestmentDetail,
} from "@/lib/admin-api/a45-contracts";

const INVESTMENT_STEPS = ["DRAFT", "FUNDING_PENDING", "FUNDED", "BOOKED", "MATURED"] as const;

export function InvestmentsPage() {
  const [status, setStatus] = useState("");
  const [accountId, setAccountId] = useState("");
  const [productId, setProductId] = useState("");
  const [currency, setCurrency] = useState("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(useRecordId());

  const searchBox = useA45Search(A45_SEARCH_MIN);
  const query = useMemo(
    () => ({
      page,
      pageSize: A45_PAGE_SIZE_DEFAULT,
      q: searchBox.value || undefined,
      status: status || undefined,
      accountId: accountId || undefined,
      productId: productId || undefined,
      currency: currency || undefined,
    }),
    [page, searchBox.value, productId, accountId, status, currency],
  );

  const list = useA45List<Investment>(A45_PATH("investments"), query);
  const detail = useA45Resource<InvestmentDetail>(
    openId ? A45_PATH("investment", { investmentId: openId }) : null,
  );

  if (list.status === "unavailable") return <PhaseUnavailable phase="A4" reason={list.error?.message} />;

  return (
    <Section
      title="Investments"
      description="Prepared investments and what is actually booked. A request is not an investment; only a booked amount counts toward holdings."
    >
      <A45Actions ready={list.status === "ready"} create="INVESTMENT_PREPARE" onChanged={list.retry} />

      <Limitation>
        This console does not create, fund, value or settle an investment on its own. Funding is verified
        by reserving posted investor cash; booking is a separate, independently approved step.
      </Limitation>

      <div className="flex flex-wrap items-end gap-3">
        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Product ID</span>
          <input
            className={input}
            maxLength={36}
            placeholder="UUID"
            value={productId}
            onChange={(e) => {
              setProductId(e.target.value.trim());
              setPage(1);
            }}
          />
        </label>
        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">A3 account ID</span>
          <input
            className={input}
            maxLength={36}
            placeholder="UUID"
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value.trim());
              setPage(1);
            }}
          />
        </label>
        <label className="min-w-56 flex-1">
          <span className="mb-1 block text-xs font-medium text-star-muted">Search</span>
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-star-muted"
              aria-hidden
            />
            <input
              type="search"
              value={searchBox.raw}
              onChange={(event) => {
                searchBox.setRaw(event.target.value);
                setPage(1);
              }}
              placeholder="Investment reference or account"
              className={`${input} pl-9`}
            />
          </div>
        </label>

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Status</span>
          <select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setPage(1);
            }}
            className={input}
          >
            <option value="">Any status</option>
            {Object.entries(INVESTMENT_STATUS_LABELS).map(([value, entry]) => (
              <option key={value} value={value}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Currency</span>
          <input
            value={currency}
            onChange={(event) => {
              setCurrency(event.target.value.toUpperCase());
              setPage(1);
            }}
            maxLength={3}
            placeholder="NGN"
            className={`${input} w-24`}
          />
        </label>

        <button type="button" onClick={list.retry} className={secondary}>
          <RefreshCw className="mr-1 inline h-4 w-4" aria-hidden /> Refresh
        </button>
      </div>

      {list.status === "loading" && <State status="loading" message="Loading investments" />}
      {list.status === "error" && (
        <LoadFailure
          title="Investments could not be loaded"
          message={list.error?.message}
          onRetry={list.retry}
        />
      )}
      {list.status === "ready" && (list.items?.length ?? 0) === 0 && (
        <EmptyState title="No investments match these filters">
          {searchBox.value || status || currency
            ? "Try clearing a filter."
            : "No investments have been prepared yet."}
        </EmptyState>
      )}

      {list.status === "ready" && (list.items?.length ?? 0) > 0 && (
        <>
          <div
            className="relative max-w-full overflow-x-auto"
            role="region"
            aria-label="Investments records"
            tabIndex={0}
          >
            <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
              <thead>
                <tr className="border-b border-star-line text-left text-xs text-star-muted">
                  <Th>Investment</Th>
                  <Th>Status</Th>
                  <Th>Requested</Th>
                  <Th>Booked</Th>
                  <Th>Maturity</Th>
                  <Th>
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {list.items?.map((investment) => {
                  const resolved = statusLabel(INVESTMENT_STATUS_LABELS, investment.status);
  const rolloverSource = (investment as InvestmentDetail & {rolledOverFromInvestmentId?:string|null}).rolledOverFromInvestmentId;
                  return (
                    <tr key={investment.investmentId} className="border-b border-star-line/60">
                      <Td>
                        <div className="font-medium text-star-ink">{investment.investmentReference}</div>
                        <div className="text-xs text-star-muted">
                          {investment.accountReference} · {investment.solutionName}
                        </div>
                      </Td>
                      <Td>
                        <StatusWithMeaning
                          entry={resolved.entry ?? { label: resolved.label, tone: resolved.tone }}
                          compact
                        />
                      </Td>
                      <Td>
                        <div className="space-y-1">
                          <MoneyOrZero
                            minor={investment.requestedAmountMinor}
                            currency={investment.currency}
                            absent="None"
                          />
                          {investment.amountInvestedMinor === null &&
                            investment.requestedAmountMinor !== null && (
                              <span className="block text-[11px] text-star-muted">Not booked</span>
                            )}
                        </div>
                      </Td>
                      <Td>
                        <MoneyOrZero
                          minor={investment.amountInvestedMinor}
                          currency={investment.currency}
                          absent="Not booked"
                        />
                      </Td>
                      <Td>
                        <BusinessDate value={investment.maturityDate} fallback="Not set" />
                      </Td>
                      <Td>
                        <button
                          type="button"
                          onClick={() => setOpenId(investment.investmentId)}
                          className={secondary}
                          aria-label={`Open ${investment.investmentReference}`}
                        >
                          Open
                        </button>
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="flex items-center justify-between text-xs text-star-muted">
            <span>
              {list.meta?.total ?? 0} investment{(list.meta?.total ?? 0) === 1 ? "" : "s"}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={secondary}
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </button>
              <span>
                Page {page} of {list.meta?.totalPages ?? 1}
              </span>
              <button
                type="button"
                className={secondary}
                disabled={page >= (list.meta?.totalPages ?? 1)}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </button>
            </div>
          </div>
        </>
      )}

      {openId && (
        <InvestmentPanel
          investmentId={openId}
          detail={detail}
          onClose={() => setOpenId(null)}
          onChanged={() => {
            detail.retry();
            list.retry();
          }}
        />
      )}
    </Section>
  );
}

function InvestmentPanel({
  investmentId,
  detail,
  onClose,
  onChanged,
}: {
  investmentId: string;
  detail: ReturnType<typeof useA45Resource<InvestmentDetail>>;
  onClose: () => void;
  onChanged: () => void;
}) {
  const investment = detail.value;
  if (detail.status === "loading")
    return (
      <Card>
        <State status="loading" message="Loading investment" />
      </Card>
    );
  if (detail.status === "error" || detail.status === "unavailable") {
    return (
      <Card>
        <LoadFailure
          title="Investment could not be loaded"
          message={detail.error?.message}
          onRetry={detail.retry}
        />
      </Card>
    );
  }
  if (!investment) return null;

  const resolved = statusLabel(INVESTMENT_STATUS_LABELS, investment.status);
  const rolloverSource = (investment as InvestmentDetail & {rolledOverFromInvestmentId?:string|null}).rolledOverFromInvestmentId;

  return (
    <Card>
      <div className="min-w-0 space-y-4 p-1 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-medium text-star-ink">{investment.investmentReference}</h3>
            <p className="text-xs text-star-muted">
              {investment.accountReference} · {investment.solutionName}
            </p>
          </div>
          <button type="button" onClick={onClose} className={secondary}>
            Close
          </button>
        </div>

        {resolved.entry && <StatusWithMeaning entry={resolved.entry} />}
        <InterestSchedule051 investmentId={investmentId} />
        <LifecycleRail
          steps={INVESTMENT_STEPS}
          current={investment.status}
          labels={INVESTMENT_STATUS_LABELS}
        />

        {/* ── The two amounts, kept apart ──────────────────────────────── */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-md border border-star-line p-3">
            <p className="text-xs font-medium text-star-muted">Requested amount</p>
            <p className="mt-1 text-lg">
              <MoneyOrZero
                minor={investment.requestedAmountMinor}
                currency={investment.currency}
                absent="None"
              />
            </p>
            <p className="mt-1 text-[11px] text-star-muted">
              What the preparation asked for. This is not a holding.
            </p>
          </div>
          <div className="rounded-md border border-star-line p-3">
            <p className="text-xs font-medium text-star-muted">Booked amount</p>
            <p className="mt-1 text-lg">
              <MoneyOrZero
                minor={investment.amountInvestedMinor}
                currency={investment.currency}
                absent="Not booked"
              />
            </p>
            <p className="mt-1 text-[11px] text-star-muted">Counts toward holdings only once booked.</p>
          </div>
        </div>

        {investment.status === "BOOKED" && <QuotePreview040 key={investment.investmentId+":"+investment.version} investmentId={investment.investmentId} version={investment.version} currency={investment.currency} record={investment} onChanged={onChanged} />}

        <Facts
          rows={[
            ["Account", `${investment.accountReference} (${investment.accountId})`],
            ["Product", investment.productId],
            [
              "Pinned term version",
              <span className="font-mono text-xs">{investment.productTermVersionId}</span>,
            ],
            ["Start", <BusinessDate value={investment.startDate} fallback="Not started" />],
            ["Maturity", <BusinessDate value={investment.maturityDate} fallback="Not set" />],
            [
              "Current value",
              <MoneyOrZero
                minor={investment.currentValueMinor}
                currency={investment.currency}
                absent="Not measured"
              />,
            ],
            [
              "Total return",
              <MoneyOrZero
                minor={investment.totalReturnMinor}
                currency={investment.currency}
                absent="Not measured"
              />,
            ],
            [
              "Valuation",
              investment.valuationStatus === null ? (
                <span className="text-star-muted">Not measured</span>
              ) : (
                <span className="space-x-2">
                  <Pill status={investment.valuationStatus} />
                  <Instant value={investment.valuationAsOf} fallback="No valuation date" />
                </span>
              ),
            ],
            ["Funding reservation",rolloverSource?"Funded by rollover of "+rolloverSource:(investment.funding?.reservationId??"Not reserved")],
            ["Reservation status",rolloverSource?"Funded by rollover":(investment.funding?.status??"Not reserved")],
            ["Reserved amount",<MoneyOrZero minor={investment.funding?.amountMinor??null} currency={investment.currency}/>],
            ["Funding verified",<Instant value={investment.funding?.reservedAt} fallback="Not verified"/>],
            ["Booked",rolloverSource?"Funded and booked by rollover":<Instant value={investment.booking?.bookedAt} fallback="Not booked"/>],
            ["Terms reference",investment.terms.termsReference??"Not recorded"],
            ["Version", <span className="tabular-nums">{investment.version}</span>],
          ]}
        />

        {investment.status === "FUNDED" && (
          <Limitation>
            Funding is verified but this investment is not booked. Verification reserves posted investor cash;
            booking is a separate decision that makes it a holding.
          </Limitation>
        )}
        {investment.status === "FUNDING_PENDING" && (
          <Limitation>
            This investment is approved but not funded. Approval authorises the investment; it does not move
            money.
          </Limitation>
        )}

        <div className="space-y-2">
          <h4 className="text-sm font-medium text-star-ink">Account eligibility (A3)</h4>
          <Limitation>Eligibility and account restrictions are decided by the backend. Review the A3 account and the action-specific blockers below.</Limitation>
          <a className="text-sm underline" href={"/admin/users?accountId="+investment.accountId}>View account</a>
        </div>
        {/* ── Pinned terms ─────────────────────────────────────────────── */}
        <div className="space-y-2">
          <h4 className="text-sm font-medium text-star-ink">Pinned terms</h4>
          {investment.terms ? (
            <Facts
              rows={[
                ["Term version", <span className="tabular-nums">{investment.terms.version}</span>],
                ["Currency", investment.terms.currency],
                [
                  "Minimum",
                  <MoneyOrZero
                    minor={investment.terms.minAmountMinor}
                    currency={investment.terms.currency}
                  />,
                ],
                [
                  "Maximum",
                  <MoneyOrZero
                    minor={investment.terms.maxAmountMinor}
                    currency={investment.terms.currency}
                    absent="No maximum"
                  />,
                ],
                [
                  "Tenor",
                  investment.terms.tenorDays === null ? (
                    <span className="text-star-muted">Not available</span>
                  ) : (
                    `${investment.terms.tenorDays} days`
                  ),
                ],
                [
                  "Annual rate",
                  investment.terms.annualRateBps === null ? (
                    <span className="text-star-muted">Not available</span>
                  ) : (
                    `${investment.terms.annualRateBps} bps`
                  ),
                ],
              ]}
            />
          ) : (
            <EmptyState title="No terms are pinned to this investment">
              Without pinned terms the investment cannot be booked. This console does not substitute the
              current product version.
            </EmptyState>
          )}
        </div>

        {/* ── Lifecycle ────────────────────────────────────────────────── */}
        <div className="space-y-2">
          <h4 className="text-sm font-medium text-star-ink">Lifecycle history</h4>
          {investment.history.length === 0 ? (
            <EmptyState title="No lifecycle entries recorded" />
          ) : (
            <ol className="space-y-2">
              {investment.history.map((entry, index) => (
                <li key={`${entry.occurredAt}-${index}`} className="flex flex-wrap gap-3 text-sm">
                  <span className="w-40 shrink-0 text-xs text-star-muted">
                    <Instant value={entry.occurredAt} />
                  </span>
                  <span>
                    <StatusFromTable table={INVESTMENT_STATUS_LABELS} status={entry.toStatus??"Unknown"} />
                    <span className="block text-xs text-star-muted">{entry.event}</span>
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>

        {investment.booking && <a className="text-sm underline" href={"/admin/finance/ledger?journal="+investment.booking.journalId}>View booking journal</a>}
        {investment.maturity && <a className="ml-4 text-sm underline" href={"/admin/maturities?record="+investment.maturity.maturityId}>View maturity</a>}
        {investment.availableActions && (
          <A45Actions
            key={investment.investmentId + ":" + investment.version}
            id={investment.investmentId}
            record={investment}
            operation="investmentChangeRequest"
            onChanged={onChanged}
          />
        )}
      </div>
    </Card>
  );
}
