"use client";
import { A45Actions, useRecordId } from "@/components/admin/a4/A45Actions";

/**
 * MATURITIES — A4. Schedules, expected values, and verified settlement.
 *
 * THE ONE RULE THIS PAGE IS BUILT AROUND
 * --------------------------------------
 * §4: "Expected ≠ settled; do not calculate/settle without approved terms."
 *
 * Three columns, never merged, never derived from one another:
 *
 *   principalMinor    what was booked            — always present
 *   expectedReturnMinor  the service's expectation — may be null
 *   payableMinor      what the service says is payable — may be null
 *   settledAmountMinor   what actually settled      — null until settled
 *
 * This page does NOT compute principal + expectedReturn. That arithmetic looks harmless and is
 * exactly what the contract forbids: it would present a computed figure as a payable one, and
 * an operator could reasonably quote it to an investor. When a value is absent the cell says
 * so; it never fills the gap.
 *
 * "DUE" IS NOT "PAID"
 * -------------------
 * A maturity past its due date in status DUE has not been settled. The page states that beside
 * the status rather than relying on a colour, and the settlement action stays unavailable until
 * the service marks it available — this console has no opinion of its own.
 */

import { useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Th, Td, State, Card } from "@/components/admin/prepared/UI";
import { secondary, input } from "@/components/admin/live/UI";
import {
  Section,
  MoneyOrZero,
  Instant,
  BusinessDate,
  StatusWithMeaning,
  PhaseUnavailable,
  LoadFailure,
  EmptyState,
  Limitation,
  Facts,
} from "@/components/admin/a4/A45UI";
import { useA45List, useA45Resource } from "@/components/admin/a4/useA45";
import { useViewerPermissions } from "@/components/admin/live/ViewerPermissions";
import { PERMISSIONS } from "@/lib/admin-api/contracts";
import { A45_PATH } from "@/lib/admin-api/a45-client";
import { A45_PAGE_SIZE_DEFAULT } from "@/lib/admin-api/a45-query";
import { MATURITY_STATUS_LABELS, statusLabel } from "@/lib/admin-api/a45-enums";
import { type Maturity, type MaturityDetail } from "@/lib/admin-api/a45-contracts";

export function MaturitiesPage() {
  const [status, setStatus] = useState("");
  const [accountId, setAccountId] = useState("");
  const [dueFrom, setDueFrom] = useState("");
  const [dueTo, setDueTo] = useState("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(useRecordId());

  const query = useMemo(
    () => ({
      page,
      pageSize: A45_PAGE_SIZE_DEFAULT,
      status: status || undefined,
      accountId: accountId || undefined,
      dueFrom: dueFrom || undefined,
      dueTo: dueTo || undefined,
    }),
    [page, status, accountId, dueFrom, dueTo],
  );

  const list = useA45List<Maturity>(A45_PATH("maturities"), query);
  const detail = useA45Resource<MaturityDetail>(openId ? A45_PATH("maturity", { maturityId: openId }) : null);

  if (list.status === "unavailable") return <PhaseUnavailable phase="A4" reason={list.error?.message} />;

  return (
    <Section
      title="Maturities"
      description="Scheduled maturities, what the service expects to be payable, and what actually settled. An expected return is not a payable amount and a due date is not a payment."
    >
      <Limitation>
        No maturity is settled by this console and no payable amount is calculated here. Settlement is
        requested for independent approval and recorded through a settlement journal, only when the service offers the
        action. It is not a bank payout.
      </Limitation>

      <div className="flex flex-wrap items-end gap-3">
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
            {Object.entries(MATURITY_STATUS_LABELS).map(([value, entry]) => (
              <option key={value} value={value}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">A3 account ID</span>
          <input
            value={accountId}
            onChange={(event) => {
              setAccountId(event.target.value.trim());
              setPage(1);
            }}
            maxLength={36}
            placeholder="UUID"
            className={`${input} w-64`}
          />
        </label>

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Due from</span>
          <input
            type="date"
            value={dueFrom}
            onChange={(event) => {
              setDueFrom(event.target.value);
              setPage(1);
            }}
            className={input}
          />
        </label>

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Due to</span>
          <input
            type="date"
            value={dueTo}
            onChange={(event) => {
              setDueTo(event.target.value);
              setPage(1);
            }}
            className={input}
          />
        </label>

        <button type="button" onClick={list.retry} className={secondary}>
          <RefreshCw className="mr-1 inline h-4 w-4" aria-hidden /> Refresh
        </button>
      </div>

      {list.status === "loading" && <State status="loading" message="Loading maturities" />}
      {list.status === "error" && (
        <LoadFailure
          title="Maturities could not be loaded"
          message={list.error?.message}
          onRetry={list.retry}
        />
      )}
      {list.status === "ready" && (list.items?.length ?? 0) === 0 && (
        <EmptyState title="No maturities match these filters">
          {status || accountId || dueFrom || dueTo
            ? "Try clearing a filter."
            : "No maturities have been scheduled yet."}
        </EmptyState>
      )}

      {list.status === "ready" && (list.items?.length ?? 0) > 0 && (
        <>
          <div
            className="relative max-w-full overflow-x-auto"
            role="region"
            aria-label="Maturities records"
            tabIndex={0}
          >
            <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
              <thead>
                <tr className="border-b border-star-line text-left text-xs text-star-muted">
                  <Th>Due</Th>
                  <Th>Status</Th>
                  <Th>Principal</Th>
                  <Th>Expected return</Th>
                  <Th>Payable</Th>
                  <Th>Settled</Th>
                  <Th>
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {list.items?.map((maturity) => {
                  const resolved = statusLabel(MATURITY_STATUS_LABELS, maturity.status);
                  return (
                    <tr key={maturity.maturityId} className="border-b border-star-line/60">
                      <Td>
                        <BusinessDate value={maturity.dueDate} />
                      </Td>
                      <Td>
                        <StatusWithMeaning
                          entry={resolved.entry ?? { label: resolved.label, tone: resolved.tone }}
                          compact
                        />
                      </Td>
                      <Td>
                        <MoneyOrZero minor={maturity.principalMinor} currency={maturity.currency} />
                      </Td>
                      <Td>
                        <MoneyOrZero
                          minor={maturity.expectedReturnMinor}
                          currency={maturity.currency}
                          absent="Not available"
                        />
                      </Td>
                      <Td>
                        <MoneyOrZero
                          minor={maturity.payableMinor}
                          currency={maturity.currency}
                          absent="Not available"
                        />
                      </Td>
                      <Td>
                        {maturity.status === "SETTLED" ? (
                          <span className="text-xs text-star-positive">See detail</span>
                        ) : (
                          <span className="text-xs text-star-muted">Not settled</span>
                        )}
                      </Td>
                      <Td>
                        <button
                          type="button"
                          onClick={() => setOpenId(maturity.maturityId)}
                          className={secondary}
                          aria-label={`Open maturity due ${maturity.dueDate}`}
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
              {list.meta?.total ?? 0} maturit{(list.meta?.total ?? 0) === 1 ? "y" : "ies"}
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
        <MaturityPanel
          maturityId={openId}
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

function MaturityPanel({
  maturityId,
  detail,
  onClose,
  onChanged,
}: {
  maturityId: string;
  detail: ReturnType<typeof useA45Resource<MaturityDetail>>;
  onClose: () => void;
  onChanged: () => void;
}) {
  const permissions = useViewerPermissions();
  const canReadAccount =
    permissions.includes(PERMISSIONS.investors) && permissions.includes(PERMISSIONS.accountsRead);
  const maturity = detail.value;
  if (detail.status === "loading")
    return (
      <Card>
        <State status="loading" message="Loading maturity" />
      </Card>
    );
  if (detail.status === "error" || detail.status === "unavailable") {
    return (
      <Card>
        <LoadFailure
          title="Maturity could not be loaded"
          message={detail.error?.message}
          onRetry={detail.retry}
        />
      </Card>
    );
  }
  if (!maturity) return null;

  const resolved = statusLabel(MATURITY_STATUS_LABELS, maturity.status);

  return (
    <Card>
      <div className="min-w-0 space-y-4 p-1 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-medium text-star-ink">
              Maturity due <BusinessDate value={maturity.dueDate} />
            </h3>
            <p className="text-xs text-star-muted">
              {maturity.investmentReference ?? maturity.investmentId} ·{" "}
              {maturity.accountReference ?? maturity.accountId}
            </p>
          </div>
          <button type="button" onClick={onClose} className={secondary}>
            Close
          </button>
        </div>

        {resolved.entry && <StatusWithMeaning entry={resolved.entry} />}

        {maturity.status === "SCHEDULED" && (
          <Limitation>
            This maturity is scheduled and has not settled. The due date alone does not imply settlement or payout.
          </Limitation>
        )}

        {/* ── The four amounts, side by side and unmerged ─────────────── */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <AmountBox
            label="Principal"
            hint="What was booked."
            minor={maturity.principalMinor}
            currency={maturity.currency}
            absent="Not recorded"
          />
          <AmountBox
            label="Expected return"
            hint="The service's expectation. Not a payable amount."
            minor={maturity.expectedReturnMinor}
            currency={maturity.currency}
            absent="Not available"
          />
          <AmountBox
            label="Payable"
            hint="The service's payable figure, when it states one."
            minor={maturity.payableMinor}
            currency={maturity.currency}
            absent="Not available"
          />
          <AmountBox
            label="Actual return"
            hint="Backend-confirmed return, not a bank payout."
            minor={maturity.actualReturnMinor}
            currency={maturity.currency}
            absent="Not settled"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <AmountBox label="Taxable return" hint="Backend-provided tax base." minor={maturity.taxableReturnMinor} currency={maturity.currency} absent="Not available" />
          <AmountBox label="Tax withheld" hint="Backend-provided withholding, not a browser calculation." minor={maturity.taxWithheldMinor} currency={maturity.currency} absent="Not available" />
          <AmountBox label="Net return" hint="Backend-provided net return." minor={maturity.netReturnMinor} currency={maturity.currency} absent="Not available" />
        </div>
        <Limitation>
          This console does not calculate tax or add principal and expected return. The service supplies these amounts.
        </Limitation>

        <Facts
          rows={[
            ["Investment", maturity.investmentReference ?? maturity.investmentId],
            ["Account", maturity.accountReference ?? maturity.accountId],
            ["Currency", maturity.currency],
            [
              "Settlement journal",
              maturity.settlementJournalId ?? <span className="text-star-muted">None recorded</span>,
            ],
            ["Calculation policy",maturity.calculationPolicyCode??"Not assigned"],
            ["Withholding tax policy",maturity.whtPolicyCode??"Not assigned"],
            ["Withholding tax rate (basis points)",maturity.whtRateBps===null ? "Not available" : String(maturity.whtRateBps)],
            ["Settled at", <Instant value={maturity.settledAt} fallback="Not settled" />],
            ["Version", <span className="tabular-nums">{maturity.version}</span>],
          ]}
        />

        <a className="text-sm underline" href={"/admin/investments?record=" + maturity.investmentId}>
          View investment
        </a>
        {canReadAccount && (
          <a className="text-sm underline ml-4" href={"/admin/users?accountId=" + maturity.accountId}>
            View account
          </a>
        )}
        {maturity.settlementJournalId && (
          <a
            className="ml-4 text-sm underline"
            href={"/admin/finance/ledger?journal=" + maturity.settlementJournalId}
          >
            View settlement
          </a>
        )}
        {maturity.availableActions && (
          <A45Actions
            key={maturity.maturityId + ":" + maturity.version}
            id={maturity.maturityId}
            record={maturity}
            operation="maturityChangeRequest"
            onChanged={onChanged}
          />
        )}
      </div>
    </Card>
  );
}

function AmountBox({
  label,
  hint,
  minor,
  currency,
  absent,
}: {
  label: string;
  hint: string;
  minor: string | null;
  currency: string;
  absent: string;
}) {
  return (
    <div className="rounded-md border border-star-line p-3">
      <p className="text-xs font-medium text-star-muted">{label}</p>
      <p className="mt-1 text-base">
        <MoneyOrZero minor={minor} currency={currency} absent={absent} />
      </p>
      <p className="mt-1 text-[11px] leading-snug text-star-muted">{hint}</p>
    </div>
  );
}
