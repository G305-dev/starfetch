"use client";
import { A45Actions } from "@/components/admin/a4/A45Actions";

/**
 * BANK STATEMENTS — A5. Imported statements and their REDACTED lines.
 *
 * PRIVACY SHAPE OF THIS SCREEN
 * ---------------------------
 * §5.5: statement references are masked at the source. This console therefore never holds an
 * unmasked account number, and cannot leak one through a URL, a log line, localStorage or a
 * hover text. `referenceMasked` is rendered exactly as received. If a future backend sends an
 * unmasked value it will be displayed as sent — which is why the API, not the UI, is the control
 * — but the page never reconstructs or extends a reference from any other field.
 *
 * THE FILE IS NEVER THE PAGE
 * --------------------------
 * §4: the statement detail is a summary plus paged lines and NOT the uploaded file. There is no
 * download of the original here: an exported bank statement is a dense concentration of personal
 * financial data and this console does not need to hand it out to do its job.
 *
 * IMPORT IS NOT RECONCILIATION
 * ---------------------------
 * Importing stages the lines. Matching them to transactions is a separate, per-line decision on
 * the reconciliation surface. The status rail makes that boundary visible.
 */

import { useMemo, useState } from "react";
import Link from "next/link";
import { RefreshCw, ArrowRight } from "lucide-react";
import { Th, Td, State, Card } from "@/components/admin/prepared/UI";
import { secondary, input } from "@/components/admin/live/UI";
import {
  Section,
  MoneyOrZero,
  Instant,
  BusinessDate,
  PhaseUnavailable,
  LoadFailure,
  EmptyState,
  Limitation,
  Facts,
  StatusFromTable,
  LifecycleRail,
  Pill,
} from "@/components/admin/a4/A45UI";
import { useA45List, useA45Resource } from "@/components/admin/a4/useA45";
import { A45_PATH } from "@/lib/admin-api/a45-client";
import { A45_PAGE_SIZE_DEFAULT } from "@/lib/admin-api/a45-query";
import { STATEMENT_STATUS_LABELS, STATEMENT_MATCH_STATUS_LABELS } from "@/lib/admin-api/a45-enums";
import type { Statement, StatementDetail } from "@/lib/admin-api/a45-contracts";

const STATEMENT_STEPS = ["IMPORTED", "RECONCILED"] as const;

export function StatementsPage() {
  const [status, setStatus] = useState("");
  const [currency, setCurrency] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const [linePage, setLinePage] = useState(1);

  const query = useMemo(
    () => ({
      page,
      pageSize: A45_PAGE_SIZE_DEFAULT,
      status: status || undefined,
      currency: currency || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    }),
    [page, status, currency, dateFrom, dateTo],
  );

  const list = useA45List<Statement>(A45_PATH("financeStatements"), query);
  const detail = useA45Resource<StatementDetail>(
    openId
      ? `${A45_PATH("financeStatement", { statementId: openId })}?page=${linePage}&pageSize=${A45_PAGE_SIZE_DEFAULT}`
      : null,
  );

  if (list.status === "unavailable") return <PhaseUnavailable phase="A5" reason={list.error?.message} />;

  return (
    <Section
      title="Bank statements"
      description="Imported statement periods and their redacted lines. Importing stages lines for reconciliation; it does not match anything."
    >
      <A45Actions ready={list.status === "ready"} create="FINANCE_STATEMENT_IMPORT" onChanged={list.retry} />

      <Limitation>
        References are masked at the source and are shown exactly as received. This console does not store an
        unmasked account number and does not offer the original uploaded file for download.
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
            {Object.entries(STATEMENT_STATUS_LABELS).map(([value, entry]) => (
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
          <span className="mb-1 block text-xs font-medium text-star-muted">Period from</span>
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
          <span className="mb-1 block text-xs font-medium text-star-muted">Period to</span>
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
        <Link href="/admin/finance/reconciliation" className={secondary}>
          Reconciliation <ArrowRight className="ml-1 inline h-4 w-4" aria-hidden />
        </Link>
      </div>

      {list.status === "loading" && <State status="loading" message="Loading statements" />}
      {list.status === "error" && (
        <LoadFailure
          title="Statements could not be loaded"
          message={list.error?.message}
          onRetry={list.retry}
        />
      )}
      {list.status === "ready" && (list.items?.length ?? 0) === 0 && (
        <EmptyState title="No statements match these filters">
          {status || currency || dateFrom || dateTo
            ? "Try clearing a filter."
            : "No bank statements have been imported yet."}
        </EmptyState>
      )}

      {list.status === "ready" && (list.items?.length ?? 0) > 0 && (
        <>
          <div
            className="relative max-w-full overflow-x-auto"
            role="region"
            aria-label="Statements records"
            tabIndex={0}
          >
            <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
              <thead>
                <tr className="border-b border-star-line text-left text-xs text-star-muted">
                  <Th>Statement</Th>
                  <Th>Source</Th>
                  <Th>Period</Th>
                  <Th>Status</Th>
                  <Th>Lines</Th>
                  <Th>
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {list.items?.map((statement) => (
                  <tr key={statement.statementId} className="border-b border-star-line/60">
                    <Td>
                      <div className="font-medium text-star-ink">{statement.statementReference}</div>
                      <div className="text-xs text-star-muted">{statement.currency}</div>
                    </Td>
                    <Td>{statement.sourceLabel}</Td>
                    <Td>
                      <span className="text-xs">
                        <BusinessDate value={statement.periodFrom} /> –{" "}
                        <BusinessDate value={statement.periodTo} />
                      </span>
                    </Td>
                    <Td>
                      <StatusFromTable table={STATEMENT_STATUS_LABELS} status={statement.status} />
                    </Td>
                    <Td className="tabular-nums">{statement.lineCount}</Td>
                    <Td>
                      <button
                        type="button"
                        onClick={() => {
                          setOpenId(statement.statementId);
                          setLinePage(1);
                        }}
                        className={secondary}
                      >
                        Open
                      </button>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center justify-between text-xs text-star-muted">
            <span>
              {list.meta?.total ?? 0} statement{(list.meta?.total ?? 0) === 1 ? "" : "s"}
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
        <Card>
          <div className="space-y-3 p-1">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <h3 className="text-lg font-medium text-star-ink">Statement</h3>
              <button type="button" onClick={() => setOpenId(null)} className={secondary}>
                Close
              </button>
            </div>

            {detail.status === "loading" && <State status="loading" message="Loading statement" />}
            {detail.status === "error" && (
              <LoadFailure
                title="Statement could not be loaded"
                message={detail.error?.message}
                onRetry={detail.retry}
              />
            )}

            {detail.value && (
              <>
                <div>
                  <p className="text-base font-medium text-star-ink">{detail.value.statementReference}</p>
                  <p className="text-xs text-star-muted">{detail.value.sourceLabel}</p>
                </div>

                <LifecycleRail
                  steps={STATEMENT_STEPS}
                  current={detail.value.status}
                  labels={STATEMENT_STATUS_LABELS}
                />

                <Facts
                  rows={[
                    ["Currency", detail.value.currency],
                    ["Period", `${detail.value.periodFrom} – ${detail.value.periodTo}`],
                    ["Imported", <Instant value={detail.value.importedAt} fallback="Not imported" />],
                    ["Lines", <span className="tabular-nums">{detail.value.lineCount}</span>],
                    ["Duplicate lines",detail.value.duplicateLineCount],
                    ["Open reconciliation items",detail.value.openItemCount],
                    ["Imported by",detail.value.importedByStaffId],
                  ]}
                />

                <div className="space-y-2">
                  <h4 className="text-sm font-medium text-star-ink">Lines</h4>
                  {detail.value.lines.items.length === 0 ? (
                    <EmptyState title="This statement has no lines" />
                  ) : (
                    <>
                      <div
                        className="relative max-w-full overflow-x-auto"
                        role="region"
                        aria-label="Statements records"
                        tabIndex={0}
                      >
                        <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
                          <thead>
                            <tr className="border-b border-star-line text-left text-xs text-star-muted">
                              <Th>Occurred</Th>
                              <Th>Reference (masked)</Th>
                              <Th>Direction</Th>
                              <Th>Amount</Th>
                              <Th>Match</Th>
                            </tr>
                          </thead>
                          <tbody>
                            {detail.value.lines.items.map((line) => (
                              <tr key={line.statementLineId} className="border-b border-star-line/60">
                                <Td>
                                  <Instant value={line.occurredAt} />
                                  <span className="block text-xs text-star-muted">Line {line.lineNo}</span>
                                </Td>
                                <Td>
                                  {line.referenceMasked ? (
                                    <span className="font-mono text-xs">{line.referenceMasked}</span>
                                  ) : (
                                    <span className="text-xs text-star-muted">Not provided</span>
                                  )}
                                </Td>
                                <Td>{line.direction}</Td>
                                <Td>
                                  <MoneyOrZero minor={line.amountMinor} currency={line.currency} />
                                </Td>
                                <Td>
                                  <Pill
                                    status={
                                      STATEMENT_MATCH_STATUS_LABELS[line.matchStatus]?.label ??
                                      `Unrecognised (${line.matchStatus})`
                                    }
                                    tone={STATEMENT_MATCH_STATUS_LABELS[line.matchStatus]?.tone ?? "neutral"}
                                  />
                                  <a className="block text-xs underline" href={"/admin/finance/reconciliation?record="+line.reconciliationItemId}>Review item</a>
                                </Td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <div className="flex items-center justify-between text-xs text-star-muted">
                        <span>
                          {detail.value.lines.total} line{detail.value.lines.total === 1 ? "" : "s"}
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            className={secondary}
                            disabled={linePage <= 1}
                            onClick={() => setLinePage((p) => Math.max(1, p - 1))}
                          >
                            Previous
                          </button>
                          <span>
                            Page {linePage} of{" "}
                            {Math.max(
                              1,
                              Math.ceil(
                                detail.value.lines.total /
                                  (detail.value.lines.pageSize || A45_PAGE_SIZE_DEFAULT),
                              ),
                            )}
                          </span>
                          <button
                            type="button"
                            className={secondary}
                            disabled={
                              linePage >=
                              Math.max(
                                1,
                                Math.ceil(
                                  detail.value.lines.total /
                                    (detail.value.lines.pageSize || A45_PAGE_SIZE_DEFAULT),
                                ),
                              )
                            }
                            onClick={() => setLinePage((p) => p + 1)}
                          >
                            Next
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>

                <Limitation>
                  An imported line is not a transaction. Matching happens on the reconciliation surface, one
                  decision at a time, and a candidate is a suggestion this console will not accept on your
                  behalf.
                </Limitation>
              </>
            )}
          </div>
        </Card>
      )}
    </Section>
  );
}
