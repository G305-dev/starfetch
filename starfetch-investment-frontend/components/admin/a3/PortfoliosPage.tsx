"use client";

/**
 * PORTFOLIOS — READ-ONLY.
 *
 * This section answers "what does this portfolio hold, and is it attached to an
 * account of record?" It does NOT answer "what is it worth". Three separate
 * constraints force that, and each one is disclosed in the UI rather than smoothed
 * over:
 *
 *  1. MONEY IS NOT A MARKET VALUE. `holdingsValueMinor` is the BOOK VALUE the
 *     ledger recorded per holding (`valuationStatus: BOOK_VALUE_AS_RECORDED`), so
 *     every figure is labelled "Book value (as recorded)" and no performance,
 *     return or growth number is computed anywhere in this file.
 *
 *  2. THE SUM IS NGN-ONLY. `holdingsValueMinor` is the NGN subtotal. A portfolio can
 *     hold other currencies (listed in `holdingsCurrencies`), and when it does the
 *     page says the total EXCLUDES them rather than adding unlike currencies
 *     together — which would be a fabricated number, not a rounding difference.
 *
 *  3. HOLDINGS ARE CAPPED AT 200 by the backend. The cap is stated on the page, so a
 *     truncated list is never mistaken for the complete portfolio.
 *
 * There are no charts. The brief forbids inventing series the contract does not
 * carry, and the contract carries no time series at all.
 */

import { useMemo, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { Th, Td, State } from "@/components/admin/prepared/UI";
import { secondary, input } from "@/components/admin/live/UI";
import {
  A3Section,
  Facts,
  FeatureUnavailable,
  LimitationNote,
  Money,
  NotProvided,
  Pill,
  When,
  accountStatusTone,
} from "./A3UI";
import { useA3List, useA3Resource } from "./useA3";
import { A3_HOLDINGS_CAP } from "@/lib/admin-api/a3-contracts";
import type { Holding, PortfolioDetail, PortfolioItem, PortfolioTransaction } from "@/lib/admin-api/a3-contracts";
import { A3_POLICY } from "@/lib/admin-api/a3-contracts";
import { humanise } from "@/lib/admin-api/a3-enums";

export function PortfoliosPage() {
  const [search, setSearch] = useState("");
  const [linked, setLinked] = useState("");
  const [quarantined, setQuarantined] = useState("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);

  /*
   * The search box feeds a server filter, so a sub-minimum term is NOT sent — it
   * would return an unfiltered page that looks like a result. `A3_POLICY.searchMin`
   * is the contract's floor and the hint text states it.
   */
  const term = search.trim();
  const effectiveSearch = term.length >= A3_POLICY.searchMin ? term : "";

  const params = useMemo(
    () => ({
      page,
      pageSize: A3_POLICY.pageSizeDefault,
      ...(effectiveSearch ? { search: effectiveSearch } : {}),
      ...(linked ? { linked } : {}),
      ...(quarantined ? { quarantined } : {}),
    }),
    [page, effectiveSearch, linked, quarantined],
  );

  const list = useA3List<PortfolioItem>("/portfolios", params, 0);

  return (
    <div className="space-y-5">
      <A3Section
        id="portfolios"
        title="Portfolios"
        description="Every portfolio on record, whether or not it is attached to an account. Read-only."
        actions={
          <button type="button" className={secondary} onClick={() => list.retry()}>
            <RefreshCw size={13} aria-hidden="true" /> Reload
          </button>
        }
      >
        <LimitationNote>
          <strong>Read-only.</strong> Nothing in this section changes a portfolio. Attaching an unattached portfolio is
          done in <strong>Account quarantine</strong> on the Investors page, where it becomes a maker request for a
          different staff member to approve.
        </LimitationNote>

        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="text-[11px] font-bold">
            Search
            <span className="relative mt-1 block">
              <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-star-muted" />
              <input
                className={input + " pl-9"}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
                placeholder="Portfolio, account or owner reference"
                maxLength={A3_POLICY.searchMax}
              />
            </span>
            {term.length > 0 && term.length < A3_POLICY.searchMin && (
              <span className="mt-1 block text-[10px] font-normal text-star-muted">
                Type at least {A3_POLICY.searchMin} characters — shorter terms are not searched.
              </span>
            )}
          </label>

          <label className="text-[11px] font-bold">
            Account link
            <select
              className={input + " mt-1"}
              value={linked}
              onChange={(e) => {
                setLinked(e.target.value);
                setPage(1);
              }}
            >
              <option value="">Any</option>
              <option value="true">Attached to an account</option>
              <option value="false">Not attached</option>
            </select>
          </label>

          <label className="text-[11px] font-bold">
            Quarantine
            <select
              className={input + " mt-1"}
              value={quarantined}
              onChange={(e) => {
                setQuarantined(e.target.value);
                setPage(1);
              }}
            >
              <option value="">Any</option>
              <option value="true">In quarantine</option>
              <option value="false">Not in quarantine</option>
            </select>
          </label>
        </div>

        {list.status === "loading" && <State status="loading" />}
        {list.status === "error" &&
          (list.error?.kind === "feature-unavailable" ? (
            <FeatureUnavailable
              // `FeatureUnavailable` renders `<title> is not enabled`, so the title must
              // be the SUBJECT only. It used to read "Portfolios are not enabled on this
              // deployment", which the component completed to "... deployment is not
              // enabled" — the sentence contradicted itself on screen.
              title="Portfolios"
              reason={list.error.message}
            />
          ) : (
            <State
              status={list.error?.httpStatus === 403 ? "forbidden" : "error"}
              message={list.error?.message}
              onRetry={list.retry}
            />
          ))}

        {list.status === "ready" && list.items.length === 0 && (
          <p className="mt-3 rounded-lg border border-dashed border-star-200 p-6 text-center text-xs text-star-muted">
            No portfolio matches these filters.
          </p>
        )}

        {list.status === "ready" && list.items.length > 0 && (
          <>
            <div className="mt-3 overflow-x-auto rounded-lg border border-star-200">
              <table className="w-full min-w-[62rem] border-collapse">
                <thead>
                  <tr>
                    <Th>Portfolio</Th>
                    <Th>Account</Th>
                    <Th>Owner</Th>
                    <Th className="text-right">Holdings</Th>
                    <Th className="text-right">Book value (as recorded)</Th>
                    <Th>Last transaction</Th>
                    <Th> </Th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-star-100 bg-white">
                  {list.items.map((item) => (
                    <tr key={item.portfolioId} className={openId === item.portfolioId ? "bg-star-50/60" : ""}>
                      <Td>
                        <span className="font-mono text-[11px]">{item.portfolioId.slice(0, 8)}…</span>
                        <span className="mt-1 flex flex-wrap gap-1">
                          {!item.linked && <Pill status="NOT ATTACHED" tone="warning" />}
                          {item.quarantined && <Pill status="QUARANTINED" tone="danger" />}
                        </span>
                      </Td>
                      <Td>
                        {item.accountId ? (
                          <>
                            <span className="font-mono text-[11px]">{item.accountReference ?? item.accountId.slice(0, 8) + "…"}</span>
                            <span className="mt-1 block">
                              <Pill status={item.accountStatus ?? "UNKNOWN"} tone={accountStatusTone(item.accountStatus)} />
                            </span>
                          </>
                        ) : (
                          <span className="text-[11px] text-star-muted">No account of record</span>
                        )}
                      </Td>
                      <Td>
                        <span className="text-[11px]">
                          {item.owner.investorId
                            ? `Investor ${item.owner.investorId.slice(0, 8)}…`
                            : item.owner.jointAccountId
                              ? `Joint ${item.owner.jointAccountId.slice(0, 8)}…`
                              : "Owner not recorded"}
                        </span>
                      </Td>
                      <Td className="text-right">{item.holdingsCount}</Td>
                      <Td className="text-right">
                        {/*
                          * `holdingsValueMinor` is the NGN SUBTOTAL, never a total.
                          * `multiCurrency` (1.1.0-a3c) is the backend's own flag, so we
                          * no longer infer "there is more" from the currency list —
                          * and when it is set, every currency is shown separately
                          * rather than a single figure that silently drops the rest.
                          */}
                        <Money minor={item.holdingsValueMinor} currency={item.currency} />
                        {item.multiCurrency && <span className="ml-1 text-[10px] font-bold text-amber-800">NGN only</span>}
                        {item.multiCurrency && item.holdingsValueByCurrency && item.holdingsValueByCurrency.length > 0 && (
                          <span className="mt-1 block text-[10px] text-star-muted">
                            {item.holdingsValueByCurrency.map((entry) => (
                              <span key={entry.currency} className="mr-2 tabular-nums">
                                {entry.currency} <Money minor={entry.valueMinor} currency={entry.currency} />
                              </span>
                            ))}
                          </span>
                        )}
                      </Td>
                      <Td><When value={item.lastTransactionAt} fallback="None recorded" /></Td>
                      <Td>
                        <button
                          type="button"
                          className={secondary + " !min-h-8 !py-1 !text-[11px]"}
                          onClick={() => setOpenId(item.portfolioId === openId ? null : item.portfolioId)}
                        >
                          {openId === item.portfolioId ? "Hide" : "Open"}
                        </button>
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-star-200 pt-3 text-xs text-star-muted">
              <span>
                {list.meta.total.toLocaleString()} portfolio{list.meta.total === 1 ? "" : "s"} · page {list.meta.page} of{" "}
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
      </A3Section>

      {openId && <PortfolioDetailPanel portfolioId={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------------------

function PortfolioDetailPanel({ portfolioId, onClose }: { portfolioId: string; onClose: () => void }) {
  const [page, setPage] = useState(1);
  const detail = useA3Resource<PortfolioDetail>(`/portfolios/${portfolioId}?page=${page}`, 0);

  return (
    <A3Section
      id="portfolio-detail"
      title="Portfolio detail"
      description="Holdings and transactions exactly as the ledger records them."
      actions={
        <button type="button" className={secondary} onClick={onClose}>
          Close
        </button>
      }
    >
      {detail.status === "loading" && <State status="loading" />}
      {detail.status === "error" &&
        (detail.error?.kind === "feature-unavailable" ? (
          <FeatureUnavailable title="Portfolios" reason={detail.error.message} />
        ) : (
          <State
            status={detail.error?.httpStatus === 403 ? "forbidden" : detail.error?.httpStatus === 404 ? "empty" : "error"}
            message={detail.error?.message}
            onRetry={detail.retry}
          />
        ))}

      {detail.status === "ready" && detail.value && (
        <>
          <Facts
            rows={[
              ["Portfolio", <span key="p" className="font-mono text-[11px]">{detail.value.portfolioId}</span>],
              ["Account", detail.value.accountId ? <span key="a" className="font-mono text-[11px]">{detail.value.accountReference ?? detail.value.accountId}</span> : "No account of record"],
              ["Account type", humanise(detail.value.accountType)],
              ["Account status", detail.value.accountStatus ? <Pill key="s" status={detail.value.accountStatus} tone={accountStatusTone(detail.value.accountStatus)} /> : "No account of record"],
              ["Linked", detail.value.linked ? "Yes — attached to an account of record" : "No — not attached"],
              ["In quarantine", detail.value.quarantined ? "Yes" : "No"],
              ["Holdings", String(detail.value.holdingsCount)],
              [
                detail.value.multiCurrency ? "Book value — NGN only (as recorded)" : "Book value (as recorded)",
                <Money key="bv" minor={detail.value.holdingsValueMinor} currency={detail.value.currency} />,
              ],
              // Per-currency breakdown, present only when more than one is held. The
              // figures are NEVER added across currencies.
              ...(detail.value.multiCurrency && detail.value.holdingsValueByCurrency
                ? (detail.value.holdingsValueByCurrency.map((entry) => [
                    `Book value — ${entry.currency} (${entry.holdingsCount} holding${entry.holdingsCount === 1 ? "" : "s"})`,
                    <Money key={`bv-${entry.currency}`} minor={entry.valueMinor} currency={entry.currency} />,
                  ]) as Array<[string, React.ReactNode]>)
                : []),
              ["Currencies present", detail.value.holdingsCurrencies.length ? detail.value.holdingsCurrencies.join(", ") : "None recorded"],
              ["Valuation basis", "Book value (as recorded)"],
              ["Transactions", String(detail.value.transactionsCount)],
              ["Last transaction", <When key="lt" value={detail.value.lastTransactionAt} fallback="None recorded" />],
              ["Created", <When key="c" value={detail.value.createdAt} />],
            ]}
          />

          {/*
           * THE NGN-ONLY DISCLOSURE. It renders only when another currency is present,
           * because on an NGN-only portfolio the caveat would be noise — but when it
           * applies it is stated in full sentences with the foreign currencies named,
           * not as an asterisk.
           */}
          {detail.value.holdingsCurrencies.some((code) => code !== "NGN") && (
            <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-[11px] leading-4 text-amber-900">
              <strong>Other currencies are not included in the total.</strong> The book value above sums only NGN
              holdings. This portfolio also records holdings in{" "}
              {detail.value.holdingsCurrencies.filter((code) => code !== "NGN").join(", ")}. Adding unlike currencies
              would produce a meaningless number, so no combined figure is shown. Per-holding figures below are in each
              holding&apos;s own currency.
            </div>
          )}

          <div className="mt-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xs font-extrabold text-star-900">Holdings</h3>
              <span className="text-[10px] text-star-muted">
                The backend returns at most {A3_HOLDINGS_CAP} holdings. A portfolio with {detail.value.holdingsCount}{" "}
                holding{detail.value.holdingsCount === 1 ? "" : "s"} is {detail.value.holdingsCount > A3_HOLDINGS_CAP ? "truncated here" : "shown in full"}.
              </span>
            </div>

            {detail.value.holdings.length === 0 ? (
              <p className="mt-2 rounded-lg border border-dashed border-star-200 p-4 text-center text-xs text-star-muted">
                This portfolio records no holdings. An empty portfolio is a recorded fact, not a load failure.
              </p>
            ) : (
              <>
                <div className="mt-2 overflow-x-auto rounded-lg border border-star-200">
                  <table className="w-full min-w-[42rem] border-collapse">
                    <thead>
                      <tr>
                        <Th>Instrument</Th>
                        <Th className="text-right">Quantity</Th>
                        <Th className="text-right">Book value (as recorded)</Th>
                        <Th>As of</Th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-star-100 bg-white">
                      {detail.value.holdings.map((holding: Holding) => (
                        <tr key={holding.holdingId}>
                          <Td><span className="font-bold">{holding.instrumentLabel}</span></Td>
                          <Td className="text-right">
                            {holding.quantity === null ? (
                              <span className="text-[11px] text-star-muted">Not recorded</span>
                            ) : (
                              <span className="font-mono text-[11px]">{holding.quantity}</span>
                            )}
                          </Td>
                          <Td className="text-right"><Money minor={holding.valueMinor} currency={holding.currency} /></Td>
                          <Td><When value={holding.asOf} /></Td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {detail.value.holdingsCount > A3_HOLDINGS_CAP && (
                  <p className="mt-2 text-[10px] font-bold text-amber-800">
                    Showing the first {A3_HOLDINGS_CAP} of {detail.value.holdingsCount} holdings. The remainder is held by
                    the backend and is not displayed because the endpoint caps the list.
                  </p>
                )}
              </>
            )}
          </div>

          {/* ── Transactions ─────────────────────────────────────────────── */}
          <div className="mt-4">
            <h3 className="text-xs font-extrabold text-star-900">Transactions</h3>
            {detail.value.transactions.items.length === 0 ? (
              <p className="mt-2 rounded-lg border border-dashed border-star-200 p-4 text-center text-xs text-star-muted">
                No transactions recorded for this portfolio.
              </p>
            ) : (
              <>
                <div className="mt-2 overflow-x-auto rounded-lg border border-star-200">
                  <table className="w-full min-w-[42rem] border-collapse">
                    <thead>
                      <tr>
                        <Th>Type</Th>
                        <Th>Status</Th>
                        <Th className="text-right">Amount</Th>
                        <Th>Occurred</Th>
                        <Th>Description</Th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-star-100 bg-white">
                      {detail.value.transactions.items.map((tx: PortfolioTransaction) => (
                        <tr key={tx.transactionId}>
                          <Td><span className="font-bold">{humanise(tx.type)}</span></Td>
                          <Td><span className="text-[11px]">{humanise(tx.status)}</span></Td>
                          <Td className="text-right"><Money minor={tx.amountMinor} currency={tx.currency} /></Td>
                          <Td><When value={tx.occurredAt} /></Td>
                          <Td><span className="text-[11px] text-star-muted">{tx.description ?? "—"}</span></Td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-star-muted">
                  <span>
                    {detail.value.transactions.total.toLocaleString()} transaction
                    {detail.value.transactions.total === 1 ? "" : "s"} · page {detail.value.transactions.page} of{" "}
                    {Math.max(1, Math.ceil(detail.value.transactions.total / detail.value.transactions.pageSize))}
                  </span>
                  <div className="flex gap-2">
                    <button type="button" className={secondary} disabled={page <= 1} onClick={() => setPage((n) => Math.max(1, n - 1))}>
                      Previous
                    </button>
                    <button
                      type="button"
                      className={secondary}
                      disabled={page * detail.value.transactions.pageSize >= detail.value.transactions.total}
                      onClick={() => setPage((n) => n + 1)}
                    >
                      Next
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>

          {detail.value.quarantine.length > 0 && (
            <div className="mt-4">
              <h3 className="text-xs font-extrabold text-star-900">Quarantine records for this portfolio</h3>
              <ul className="mt-2 space-y-2">
                {detail.value.quarantine.map((record) => (
                  <li key={record.quarantineId} className="rounded-lg border border-star-200 p-3 text-[11px]">
                    <span className="font-bold">{humanise(record.reasonCode)}</span> · {humanise(record.status)} · raised{" "}
                    <When value={record.createdAt} />
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-[10px] text-star-muted">
                Resolutions are requested from Account quarantine, not here — this section is read-only.
              </p>
            </div>
          )}

          <div className="mt-4">
            <NotProvided title="What this section does not do">
              <ul className="list-disc space-y-1 pl-4">
                <li>It does not value anything at market price; every amount is the book value the ledger recorded.</li>
                <li>It does not sum across currencies, and it says which currencies are excluded.</li>
                <li>It does not chart or forecast — the contract carries no time series.</li>
                <li>It cannot edit holdings, attach an account, or resolve a quarantine record.</li>
              </ul>
            </NotProvided>
          </div>
        </>
      )}
    </A3Section>
  );
}
