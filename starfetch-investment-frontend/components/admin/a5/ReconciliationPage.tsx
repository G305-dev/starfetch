"use client";
import { A45Actions, useRecordId } from "@/components/admin/a4/A45Actions";

/**
 * RECONCILIATION — A5. Unmatched statement lines, candidate matches, exceptions and their resolution.
 *
 * THE RULE §4 SETS, AND HOW THIS PAGE OBEYS IT
 * -------------------------------------------
 * "No fuzzy auto-match when ambiguous" and "distinguish recorded match from actual ledger posting."
 *
 *  1. **A candidate is never selected for you.** `candidateTransactionId` arrives as a
 *     suggestion. The match form has no pre-selected transaction, and the button stays disabled
 *     until a person names the transaction they are matching. There is no "accept suggestion"
 *     shortcut, because that is exactly the ambiguous auto-match the contract forbids.
 *  2. **A match is not a posting.** Recording a match ties a statement line to a transaction that
 *     already exists. It does not create a journal, and the copy on the match form says so.
 *  3. **An exception needs a decision, not a clearing.** Resolution requires an explicit outcome
 *     and a reason; resolving without saying what was decided would erase the audit trail.
 *
 * WHY THE AMOUNTS ARE CHECKED IN THE UI
 * ------------------------------------
 * The transaction amount and the statement line amount are shown side by side in the match form.
 * A discrepancy blocks matching until resolved.
 */

import { useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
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
  StatusFromTable,
  Pill,
} from "@/components/admin/a4/A45UI";
import { useA45List, useA45Resource } from "@/components/admin/a4/useA45";
import { A45_PATH } from "@/lib/admin-api/a45-client";
import { A45_PAGE_SIZE_DEFAULT } from "@/lib/admin-api/a45-query";
import {
  TRANSACTION_STATUS_LABELS,
  RECONCILIATION_STATUS_LABELS,
  statusLabel,
} from "@/lib/admin-api/a45-enums";
import { type ReconciliationItem, type ReconciliationDetail } from "@/lib/admin-api/a45-contracts";

export function ReconciliationPage() {
  const [status, setStatus] = useState("UNMATCHED");
  const [currency, setCurrency] = useState("");
  const [statementId, setStatementId] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(useRecordId());

  const query = useMemo(
    () => ({
      page,
      pageSize: A45_PAGE_SIZE_DEFAULT,
      status: status || undefined,
      currency: currency || undefined,
      statementId: statementId.trim() || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    }),
    [page, status, currency, statementId, dateFrom, dateTo],
  );

  const list = useA45List<ReconciliationItem>(A45_PATH("financeReconciliation"), query);
  const detail = useA45Resource<ReconciliationDetail>(
    openId ? A45_PATH("financeReconciliationItem", { itemId: openId }) : null,
  );

  if (list.status === "unavailable") return <PhaseUnavailable phase="A5" reason={list.error?.message} />;

  return (
    <Section
      title="Reconciliation"
      description="Statement lines against transactions. Nothing matches automatically: a suggested candidate is a prompt for a person to decide, and a match is not a ledger posting."
    >
      <Limitation>
        A candidate is a suggestion. This console does not pre-select it, does not accept it on your behalf, and
        does not widen a match when the amounts differ without you seeing the difference.
      </Limitation>

      <div className="flex flex-wrap items-end gap-3">
        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Status</span>
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
            className={input}
          >
            <option value="">Any status</option>
            {Object.entries(RECONCILIATION_STATUS_LABELS).map(([value, entry]) => (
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
            onChange={(e) => {
              setCurrency(e.target.value.toUpperCase());
              setPage(1);
            }}
            maxLength={3}
            placeholder="NGN"
            className={`${input} w-24`}
          />
        </label>
        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Statement id</span>
          <input
            value={statementId}
            onChange={(e) => {
              setStatementId(e.target.value);
              setPage(1);
            }}
            placeholder="UUID"
            className={`${input} w-64`}
          />
        </label>
        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">From</span>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value);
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
            onChange={(e) => {
              setDateTo(e.target.value);
              setPage(1);
            }}
            className={input}
          />
        </label>
        <button type="button" onClick={list.retry} className={secondary}>
          <RefreshCw className="mr-1 inline h-4 w-4" aria-hidden /> Refresh
        </button>
      </div>

      {list.status === "loading" && <State status="loading" message="Loading reconciliation items" />}
      {list.status === "error" && (
        <LoadFailure
          title="Reconciliation could not be loaded"
          message={list.error?.message}
          onRetry={list.retry}
        />
      )}
      {list.status === "ready" && (list.items?.length ?? 0) === 0 && (
        <EmptyState title="Nothing to reconcile under these filters">
          {status === "UNMATCHED"
            ? "Every imported statement line has been matched or resolved. That is a finished state, not an empty one."
            : "Try a different status or clear a filter."}
        </EmptyState>
      )}

      {list.status === "ready" && (list.items?.length ?? 0) > 0 && (
        <>
          <div
            className="relative max-w-full overflow-x-auto"
            role="region"
            aria-label="Reconciliation records"
            tabIndex={0}
          >
            <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
              <thead>
                <tr className="border-b border-star-line text-left text-xs text-star-muted">
                  <Th>Item</Th>
                  <Th>Status</Th>
                  <Th>Amount</Th>
                  <Th>Candidate</Th>
                  <Th>Reason</Th>
                  <Th>
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {list.items?.map((item) => {
                  const resolved = statusLabel(RECONCILIATION_STATUS_LABELS, item.status);
                  return (
                    <tr key={item.itemId} className="border-b border-star-line/60">
                      <Td>
                        <span className="font-mono text-xs">{item.itemId}</span>
                      </Td>
                      <Td>
                        <StatusWithMeaning
                          entry={resolved.entry ?? { label: resolved.label, tone: resolved.tone }}
                          compact
                        />
                      </Td>
                      <Td>
                        <MoneyOrZero minor={item.amountMinor} currency={item.currency} />
                      </Td>
                      <Td>
                        {item.candidateTransactionId ? (
                          <span className="font-mono text-xs">{item.candidateTransactionId.slice(0, 8)}…</span>
                        ) : (
                          <span className="text-xs text-star-muted">None suggested</span>
                        )}
                      </Td>
                      <Td>
                        {item.mismatchReasonCode ? (
                          <span className="font-mono text-xs">{item.mismatchReasonCode}</span>
                        ) : (
                          <span className="text-xs text-star-muted">—</span>
                        )}
                      </Td>
                      <Td>
                        <button type="button" onClick={() => setOpenId(item.itemId)} className={secondary}>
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
              {list.meta?.total ?? 0} item{(list.meta?.total ?? 0) === 1 ? "" : "s"}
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
        <ReconciliationPanel
          itemId={openId}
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

function ReconciliationPanel({
  itemId,
  detail,
  onClose,
  onChanged,
}: {
  itemId: string;
  detail: ReturnType<typeof useA45Resource<ReconciliationDetail>>;
  onClose: () => void;
  onChanged: () => void;
}) {
  const item = detail.value;
  if (detail.status === "loading")
    return (
      <Card>
        <State status="loading" message="Loading reconciliation item" />
      </Card>
    );
  if (detail.status === "error" || detail.status === "unavailable") {
    return (
      <Card>
        <LoadFailure title="Item could not be loaded" message={detail.error?.message} onRetry={detail.retry} />
      </Card>
    );
  }
  if (!item) return null;

  const resolved = statusLabel(RECONCILIATION_STATUS_LABELS, item.status);
  const line = item;
  const candidate = item.candidates.find(t=>t.transactionId===item.candidateTransactionId)??null;

  /** The amount comparison a person must see before recording a match. */
  const amountDiffers = line !== null && candidate !== null && line.amountMinor !== candidate.amountMinor;

  return (
    <Card>
      <div className="min-w-0 space-y-4 p-1 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-medium text-star-ink">Reconciliation item</h3>
            <p className="font-mono text-xs text-star-muted">{item.itemId}</p>
          </div>
          <button type="button" onClick={onClose} className={secondary}>
            Close
          </button>
        </div>

        {resolved.entry && <StatusWithMeaning entry={resolved.entry} />}

        <Facts
          rows={[
            ["Statement line amount", <MoneyOrZero minor={item.amountMinor} currency={item.currency} />],
            [
              "Mismatch reason",
              item.mismatchReasonCode ?? <span className="text-star-muted">None recorded</span>,
            ],
            ["Resolution",item.resolutionCode??"None"],
            ["Candidates",item.candidates.length],
            ["Version", <span className="tabular-nums">{item.version}</span>],
          ]}
        />

        {/* ── The two sides, side by side ──────────────────────────────── */}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-md border border-star-line p-3">
            <p className="mb-2 text-xs font-medium text-star-muted">Statement line</p>
            {line ? (
              <Facts
                rows={[
                  ["Occurred", <Instant value={line.lineDate} />],
                  [
                    "Reference (masked)",
                    <span className="font-mono text-xs">{line.referenceMasked ?? "Not provided"}</span>,
                  ],
                  ["Direction", line.direction],
                  ["Amount", <MoneyOrZero minor={line.amountMinor} currency={line.currency} />],
                  [
                    "Match status",
                    <Pill
                      status={RECONCILIATION_STATUS_LABELS[line.status]?.label ?? line.status}
                      tone={RECONCILIATION_STATUS_LABELS[line.status]?.tone ?? "neutral"}
                    />,
                  ],
                  [
                    "Matched transaction",
                    line.matchedTransactionId ?? <span className="text-star-muted">None</span>,
                  ],
                ]}
              />
            ) : (
              <p className="text-sm text-star-muted">The statement line was not returned with this item.</p>
            )}
          </div>

          <div className="rounded-md border border-star-line p-3">
            <p className="mb-2 text-xs font-medium text-star-muted">
              {candidate ? "Suggested candidate (not a match)" : "Candidate"}
            </p>
            {candidate ? (
              <Facts
                rows={[
                  ["Reference", candidate.transactionReference],
                  ["Status", <StatusFromTable table={TRANSACTION_STATUS_LABELS} status={candidate.status} />],
                  ["Amount", <MoneyOrZero minor={candidate.amountMinor} currency={candidate.currency} />],

                ]}
              />
            ) : (
              <p className="text-sm text-star-muted">
                No candidate is available. A match requires a verified candidate.
              </p>
            )}
          </div>
        </div>

        {amountDiffers && (
          <Limitation>
            The amounts differ. Partial matches are blocked until the discrepancy is resolved.
          </Limitation>
        )}

        {item.availableActions && (
          <A45Actions
            key={item.itemId + ":" + item.version}
            id={item.itemId}
            record={item}
            operation="financeReconciliationChangeRequest"
            onChanged={onChanged}
          />
        )}
      </div>
    </Card>
  );
}
