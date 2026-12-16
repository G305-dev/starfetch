"use client";

/**
 * FINANCE — A5 overview. Per-currency posted totals and reconciliation counts.
 *
 * WHY THIS PAGE IS SO SPARSE
 * --------------------------
 * §3 forbids "inventing totals" and §4 says the only figures that may be presented as totals are
 * the ones `/finance/summary` returns. So this page is a faithful rendering of that one response
 * and nothing else: no client-side aggregation across transactions, no year-to-date arithmetic,
 * no growth percentage.
 *
 * `totalsByCurrency` is rendered as a LIST, never a sum. Mixing currencies in one figure is
 * meaningless and the contract's shape (one entry per currency) is the honest presentation.
 *
 * Reconciliation counts are counts, and a non-zero count is a prompt to look, not an error: the
 * page links to the exceptions rather than reporting a problem.
 */

import { RefreshCw, ArrowRight } from "lucide-react";
import Link from "next/link";
import { State, Card } from "@/components/admin/prepared/UI";
import { secondary } from "@/components/admin/live/UI";
import {
  Section,
  MoneyOrZero,
  Instant,
  PhaseUnavailable,
  LoadFailure,
  EmptyState,
  Limitation,
  Facts,
  CurrencyBreakdown,
} from "@/components/admin/a4/A45UI";
import { A45Actions } from "@/components/admin/a4/A45Actions";
import { useA45Resource } from "@/components/admin/a4/useA45";
import { A45_PATH } from "@/lib/admin-api/a45-client";
import type { FinanceSummary } from "@/lib/admin-api/a45-contracts";

export function FinanceOverviewPage() {
  /*
   * `A45_PATH`, NOT THE OPERATION ID.
   *
   * The id `financeSummary` is a key in the operation table; it is not a URL. Passing it
   * directly sent the browser to `/financeSummary`, the gateway declined it, and the page
   * showed "Finance summary could not be loaded" — a failure the screenshot run caught.
   * `A45_PATH` is the only place a browser-facing path is built, and this is why.
   */
  const summary = useA45Resource<FinanceSummary>(A45_PATH("financeSummary"));

  if (summary.status === "unavailable") return <PhaseUnavailable phase="A5" reason={summary.error?.message} />;

  return (
    <Section
      title="Finance"
      description="Posted ledger totals by currency and the state of reconciliation. Every figure on this page is one the service reports; nothing here is added up by the browser."
    >
      <div className="flex items-center justify-between">
        <p className="text-xs text-star-muted">
          {summary.value ? (
            <>
              As of <Instant value={summary.value.asOf} />
            </>
          ) : null}
        </p>
        <button type="button" onClick={summary.retry} className={secondary}>
          <RefreshCw className="mr-1 inline h-4 w-4" aria-hidden /> Refresh
        </button>
      </div>

      {summary.status === "loading" && <State status="loading" message="Loading finance summary" />}
      {summary.status === "error" && (
        <LoadFailure
          title="Finance summary could not be loaded"
          message={summary.error?.message}
          onRetry={summary.retry}
        />
      )}

      {summary.value && (
        <>
          <div className="space-y-2">
            <h3 className="text-sm font-medium text-star-ink">Posted totals by currency</h3>
            {summary.value.totalsByCurrency.length === 0 ? (
              <EmptyState title="No posted journals yet">
                Nothing has reached the ledger, so there are no posted totals. This is a real zero-state, not a
                loading failure.
              </EmptyState>
            ) : (
              <CurrencyBreakdown
                rows={summary.value.totalsByCurrency.map((totals) => ({
                  currency: totals.currency,
                  cells: [
                    [
                      "Posted debits",
                      <MoneyOrZero key="d" minor={totals.postedDebitMinor} currency={totals.currency} />,
                    ],
                    [
                      "Posted credits",
                      <MoneyOrZero key="c" minor={totals.postedCreditMinor} currency={totals.currency} />,
                    ],
                    ["Investor cash",<MoneyOrZero minor={totals.investorCashMinor} currency={totals.currency}/>],
                    ["Investor principal",<MoneyOrZero minor={totals.investorPrincipalMinor} currency={totals.currency}/>],
                    ["Reserved cash",<MoneyOrZero minor={totals.reservedMinor} currency={totals.currency}/>],
                    ["Available investor cash",<MoneyOrZero minor={totals.availableInvestorCashMinor} currency={totals.currency}/>],
                    ...totals.accounts.map(a=>[a.ledgerAccountCode+" "+a.name,<MoneyOrZero key={a.ledgerAccountCode} minor={a.balanceMinor} currency={totals.currency}/>] as [string,React.ReactNode]),
                  ],
                  note: totals.journalCount+" posted journals",
                }))}
              />
            )}
            <Limitation>
              These totals are per currency and are not combined. A single figure across currencies would
              require an exchange rate this console does not have and must not invent.
            </Limitation>
          </div>

          <Facts rows={[["Policy mode",summary.value.policyMode]]}/>
          <h3 className="text-sm font-medium">Business policy blockers</h3>
          <Facts rows={summary.value.pendingPolicies.map(p=>[p.title,(p.status==="PRINCIPLE_APPROVED"?"Approved in principle, not in force":p.status)+" · "+p.owner])}/>
          {summary.value.adjustments.map(a=><A45Actions key={a.currency} adjustment={a} create="LEDGER_ADJUSTMENT" onChanged={summary.retry}/>)}
          {/* ── Reconciliation ─────────────────────────────────────────── */}
          <div className="space-y-2">
            <h3 className="text-sm font-medium text-star-ink">Reconciliation</h3>
            <Facts
              rows={[
                [
                  "Unmatched statement lines",
                  <span className="tabular-nums">{summary.value.reconciliationCounts.unmatched}</span>,
                ],
                ["Matched", <span className="tabular-nums">{summary.value.reconciliationCounts.matched}</span>],
                ["Candidates",summary.value.reconciliationCounts.candidate],
                ["Resolved",summary.value.reconciliationCounts.resolved],
                [
                  "Exceptions",
                  <span className="tabular-nums">{summary.value.reconciliationCounts.exceptions}</span>,
                ],
              ]}
            />
            <div className="flex flex-wrap gap-2">
              <Link href="/admin/finance/reconciliation" className={secondary}>
                Open reconciliation <ArrowRight className="ml-1 inline h-4 w-4" aria-hidden />
              </Link>
              <Link href="/admin/finance/statements" className={secondary}>
                Bank statements <ArrowRight className="ml-1 inline h-4 w-4" aria-hidden />
              </Link>
              <Link href="/admin/finance/ledger" className={secondary}>
                Ledger <ArrowRight className="ml-1 inline h-4 w-4" aria-hidden />
              </Link>
            </div>
            <Limitation>
              A count of unmatched lines is not an error report. It states how much of the imported statement
              has not been tied to a transaction yet; some lines legitimately never will be.
            </Limitation>
          </div>

          {/* ── The three things this page cannot tell you ─────────────── */}
          <Card>
            <div className="space-y-2 p-1">
              <h3 className="text-sm font-medium text-star-ink">What this summary does not include</h3>
              <ul className="list-disc space-y-1 pl-5 text-sm text-star-muted">
                <li>Investor-level balances — those belong to the accounts and investments surfaces.</li>
                <li>
                  Expected or projected figures — the summary reports posted entries only. An expected return is
                  not a posted amount.
                </li>
                <li>
                  A single total across currencies. Each currency stands alone; converting between them would
                  need a rate the service does not supply here.
                </li>
              </ul>
            </div>
          </Card>
        </>
      )}
    </Section>
  );
}
