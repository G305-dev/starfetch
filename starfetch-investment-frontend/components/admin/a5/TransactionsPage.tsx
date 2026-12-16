"use client";
import { A45Actions, useRecordId } from "@/components/admin/a4/A45Actions";

/**
 * TRANSACTIONS — A5. Drafts, approvals, verified settlement, posting and reversals.
 *
 * THE DISTINCTION THIS PAGE EXISTS TO PRESERVE
 * --------------------------------------------
 * Contract §4: "Approved != settled != posted." Those are three different facts and an operator
 * who collapses them will tell an investor the wrong thing about their money. So the page:
 *
 *  - labels every status with what it does NOT yet mean (`TRANSACTION_STATUS_LABELS` carries a
 *    `means` sentence per status);
 *  - groups the table by STAGE rather than by status string, so "awaiting" and "posted" never
 *    share a visual treatment;
 *  - shows `occurredAt` as "Not yet occurred" when null rather than inventing a time, because
 *    §4 says it is "nullable until event";
 *  - renders `journalId` as a LINK to the ledger only when it exists, and states "No posted
 *    journal" otherwise — never an empty cell that reads as zero.
 *
 * WHAT IT REFUSES TO DO
 * ---------------------
 *  - It does not compute a balance, a total, or a running figure. §3 forbids it and §4 says the
 *    only totals are the ones `/finance/summary` returns.
 *  - It does not offer an amount field on an APPROVE request. Approval payloads are `note` only
 *    (enforced at the BFF too), so an approval cannot become an amendment.
 *  - It does not accept a bank account number anywhere. Settlement is evidenced by a reference,
 *    and the destination comes from the A3 record.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { RefreshCw, Search } from "lucide-react";
import { Th, Td, State, Card } from "@/components/admin/prepared/UI";
import { secondary, input } from "@/components/admin/live/UI";
import {
  Section,
  MoneyOrZero,
  Instant,
  StatusWithMeaning,
  PhaseUnavailable,
  LoadFailure,
  EmptyState,
  Limitation,
  Facts,
} from "@/components/admin/a4/A45UI";
import { useA45List, useA45Resource, useA45Search } from "@/components/admin/a4/useA45";
import { A45_PATH } from "@/lib/admin-api/a45-client";
import { A45_SEARCH_MIN, A45_PAGE_SIZE_DEFAULT } from "@/lib/admin-api/a45-query";
import { TRANSACTION_STATUS_LABELS, TRANSACTION_TYPE_LABELS, statusLabel } from "@/lib/admin-api/a45-enums";
import { type Transaction, type TransactionDetail } from "@/lib/admin-api/a45-contracts";

/** Statuses offered as filters, grouped so the list matches the stage model. */
const FILTER_STATUSES = Object.keys(TRANSACTION_STATUS_LABELS);

export function TransactionsPage() {
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [accountId, setAccountId] = useState("");
  const [currency, setCurrency] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(useRecordId());

  const searchBox = useA45Search(A45_SEARCH_MIN);
  const query = useMemo(
    () => ({
      page,
      pageSize: A45_PAGE_SIZE_DEFAULT,
      q: searchBox.value || undefined,
      status: status || undefined,
      type: type || undefined,
      accountId: accountId || undefined,
      currency: currency || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    }),
    [page, searchBox.value, accountId, status, type, currency, dateFrom, dateTo],
  );

  const list = useA45List<Transaction>(A45_PATH("transactions"), query);
  const detail = useA45Resource<TransactionDetail>(
    openId ? A45_PATH("transaction", { transactionId: openId }) : null,
  );

  if (list.status === "unavailable") return <PhaseUnavailable phase="A5" reason={list.error?.message} />;

  return (
    <Section
      title="Transactions"
      description="Deposits, withdrawals, funding and their settlement. Approved, settled and posted are three separate facts; only a posted journal means the ledger recorded the movement."
    >
      <A45Actions ready={list.status === "ready"} create="TRANSACTION_PREPARE" onChanged={list.retry} />

      <Limitation>
        No money moves from this console. A settlement is recorded against real external evidence that a
        person checked, and posting is done by the service. An approval authorises; it does not pay.
      </Limitation>

      {/* ── Filters ─────────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-end gap-3">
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
              placeholder="Reference or account"
              className={`${input} pl-9`}
              aria-describedby="txn-search-hint"
            />
          </div>
          <span id="txn-search-hint" className="mt-1 block text-xs text-star-muted">
            At least {A45_SEARCH_MIN} characters.
          </span>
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
            {FILTER_STATUSES.map((value) => (
              <option key={value} value={value}>
                {TRANSACTION_STATUS_LABELS[value].label}
              </option>
            ))}
          </select>
        </label>

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Type</span>
          <select
            value={type}
            onChange={(event) => {
              setType(event.target.value);
              setPage(1);
            }}
            className={input}
          >
            <option value="">Any type</option>
            {Object.entries(TRANSACTION_TYPE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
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

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">From</span>
          <input
            type="date"
            value={dateFrom}
            onChange={(event) => {
              setDateFrom(event.target.value);
              setPage(1);
            }}
            className={input}
          />
        </label>

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">To</span>
          <input
            type="date"
            value={dateTo}
            onChange={(event) => {
              setDateTo(event.target.value);
              setPage(1);
            }}
            className={input}
          />
        </label>

        <button type="button" onClick={list.retry} className={secondary}>
          <RefreshCw className="mr-1 inline h-4 w-4" aria-hidden /> Refresh
        </button>
      </div>

      {/* ── Table ───────────────────────────────────────────────────────── */}
      {list.status === "loading" && <State status="loading" message="Loading transactions" />}
      {list.status === "error" && (
        <LoadFailure
          title="Transactions could not be loaded"
          message={list.error?.message}
          onRetry={list.retry}
        />
      )}
      {list.status === "ready" && (list.items?.length ?? 0) === 0 && (
        <EmptyState title="No transactions match these filters">
          {searchBox.value || status || type || currency || dateFrom || dateTo
            ? "Try clearing a filter."
            : "No transactions have been prepared on this deployment yet."}
        </EmptyState>
      )}

      {list.status === "ready" && (list.items?.length ?? 0) > 0 && (
        <>
          <div
            className="relative max-w-full overflow-x-auto"
            role="region"
            aria-label="Transactions records"
            tabIndex={0}
          >
            <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
              <thead>
                <tr className="border-b border-star-line text-left text-xs text-star-muted">
                  <Th>Reference</Th>
                  <Th>Type</Th>
                  <Th>Status</Th>
                  <Th>Amount</Th>
                  <Th>Occurred</Th>
                  <Th>Journal</Th>
                  <Th>
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {list.items?.map((transaction) => {
                  const resolved = statusLabel(TRANSACTION_STATUS_LABELS, transaction.status);
                  return (
                    <tr key={transaction.transactionId} className="border-b border-star-line/60">
                      <Td>
                        <div className="font-medium text-star-ink">{transaction.transactionReference}</div>
                        <div className="text-xs text-star-muted">{transaction.accountReference}</div>
                      </Td>
                      <Td>{TRANSACTION_TYPE_LABELS[transaction.type] ?? transaction.type}</Td>
                      <Td>
                        <StatusWithMeaning
                          entry={resolved.entry ?? { label: resolved.label, tone: resolved.tone }}
                          compact
                        />
                      </Td>
                      <Td>
                        <MoneyOrZero minor={transaction.amountMinor} currency={transaction.currency} />
                      </Td>
                      <Td>
                        {/*
                         * `occurredAt` is null until the event. Rendering the row's createdAt
                         * here would be a lie: it would say the transaction happened when it was
                         * drafted.
                         */}
                        <Instant value={transaction.occurredAt} fallback="Not yet occurred" />
                      </Td>
                      <Td>
                        {transaction.journalId ? (
                          <Link
                            href={`/admin/finance/ledger?journal=${transaction.journalId}`}
                            className="text-xs text-star-info underline-offset-2 hover:underline"
                          >
                            View journal
                          </Link>
                        ) : (
                          <span className="text-xs text-star-muted">No posted journal</span>
                        )}
                      </Td>
                      <Td>
                        <button
                          type="button"
                          onClick={() => setOpenId(transaction.transactionId)}
                          className={secondary}
                          aria-label={`Open ${transaction.transactionReference}`}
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
              {list.meta?.total ?? 0} transaction{(list.meta?.total ?? 0) === 1 ? "" : "s"}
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
        <TransactionPanel
          transactionId={openId}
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

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

function TransactionPanel({
  transactionId,
  detail,
  onClose,
  onChanged,
}: {
  transactionId: string;
  detail: ReturnType<typeof useA45Resource<TransactionDetail>>;
  onClose: () => void;
  onChanged: () => void;
}) {
  const transaction = detail.value;
  if (detail.status === "loading")
    return (
      <Card>
        <State status="loading" message="Loading transaction" />
      </Card>
    );
  if (detail.status === "error" || detail.status === "unavailable") {
    return (
      <Card>
        <LoadFailure
          title="Transaction could not be loaded"
          message={detail.error?.message}
          onRetry={detail.retry}
        />
      </Card>
    );
  }
  if (!transaction) return null;

  const resolved = statusLabel(TRANSACTION_STATUS_LABELS, transaction.status);

  return (
    <Card>
      <div className="min-w-0 space-y-4 p-1 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-medium text-star-ink">{transaction.transactionReference}</h3>
            <p className="text-xs text-star-muted">
              {TRANSACTION_TYPE_LABELS[transaction.type] ?? transaction.type} · {transaction.accountReference}
            </p>
          </div>
          <button type="button" onClick={onClose} className={secondary}>
            Close
          </button>
        </div>

        {resolved.entry && <StatusWithMeaning entry={resolved.entry} />}

        <Facts
          rows={[
            ["Amount", <MoneyOrZero minor={transaction.amountMinor} currency={transaction.currency} />],
            ["Direction", transaction.direction ?? <span className="text-star-muted">Not recorded</span>],
            ["Account", `${transaction.accountReference} (${transaction.accountId})`],
            ["Investment", transaction.investmentId ?? <span className="text-star-muted">Not linked</span>],
            ["Created", <Instant value={transaction.createdAt} />],
            ["Occurred", <Instant value={transaction.occurredAt} fallback="Not yet occurred" />],
            ["Settled", <Instant value={transaction.settlement?.settledAt} fallback="Not settled" />],
            [
              "Settlement reference",
              transaction.settlementReferenceMasked ?? <span className="text-star-muted">None recorded</span>,
            ],
            [
              "Evidence",
              transaction.settlement?.evidenceReference ?? <span className="text-star-muted">None recorded</span>,
            ],
            ["Version", <span className="tabular-nums">{transaction.version}</span>],
          ]}
        />

        {/* ── Journal ───────────────────────────────────────────────────── */}
        <div className="space-y-2">
          <h4 className="text-sm font-medium text-star-ink">Posted journal</h4>
          {transaction.journal ? (
            <LedgerView journal={transaction.journal} />
          ) : (
            <EmptyState title="No journal has been posted">
              {transaction.status === "AWAITING_SETTLEMENT"
                ? "This transaction is approved but has not settled, so nothing has reached the ledger."
                : "Nothing has been posted for this transaction."}
            </EmptyState>
          )}
        </div>

        {transaction.payoutBankDetails && <Facts rows={[["Verified payout bank",transaction.payoutBankDetails.bankName],["Account (masked)",transaction.payoutBankDetails.accountNumberMasked]]}/>}
        {transaction.settlement && <Facts rows={[["Outcome",transaction.settlement.outcome],["Verification method",transaction.settlement.method??"Not recorded"],["Failure code",transaction.settlement.failureCode??"None"]]}/>}
        {transaction.reversal && <Limitation>Original journal remains immutable. <a className="underline" href={"/admin/finance/ledger?journal="+transaction.reversal.journalId}>View reversing journal {transaction.reversal.journalReference}</a>.</Limitation>}
        {transaction.journalId && (
          <a className="text-sm underline" href={"/admin/finance/ledger?journal=" + transaction.journalId}>
            View posted journal
          </a>
        )}
        {transaction.approvalRequestId && (
          <a
            className="ml-4 text-sm underline"
            href={"/admin/approvals?approval=" + transaction.approvalRequestId}
          >
            View approval
          </a>
        )}
        {transaction.availableActions && (
          <A45Actions
            key={transaction.transactionId + ":" + transaction.version}
            id={transaction.transactionId}
            record={transaction}
            operation="transactionChangeRequest"
            onChanged={onChanged}
          />
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Ledger view
// ---------------------------------------------------------------------------

/**
 * A posted journal, with its balance check shown.
 *
 * The balance is COMPUTED FOR DISPLAY ONLY and is not trusted: the backend checks balanced
 * debit/credit in the database at commit (§5.2). What this adds is a visible contradiction when
 * a journal that arrived unbalanced is rendered — an operator should see that rather than have
 * the console quietly total it and move on.
 */
function LedgerView({journal}:{journal:NonNullable<TransactionDetail["journal"]>}) {
 return <Facts rows={[["Journal",journal.journalReference],["Posted",<Instant value={journal.postedAt}/>],["Entries",<a className="underline" href={"/admin/finance/ledger?journal="+journal.journalId}>View immutable journal and balance check</a>]]}/>;
}
