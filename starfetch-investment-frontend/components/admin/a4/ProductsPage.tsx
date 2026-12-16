"use client";
import { A45Actions, useRecordId } from "@/components/admin/a4/A45Actions";

/**
 * PRODUCTS — A4 product catalogue, versioned terms, and the publication change requests.
 *
 * WHAT THIS PAGE ANSWERS, AND WHAT IT REFUSES TO ANSWER
 * ----------------------------------------------------
 * It answers: which products exist, what state each is in, what the current and previous terms
 * are, and what I may ask to have changed. It refuses to answer "what will this return" beyond
 * echoing the server's own `annualRateBps`, because contract §1 forbids inventing "rates, tax,
 * charges, eligibility, tenor/day-count, rounding, NAV, guarantees, or settlement rules".
 *
 * THE THREE DISTINCTIONS THE PAGE IS BUILT AROUND
 * -----------------------------------------------
 *  1. **Draft vs approved vs published.** A new term version stays a DRAFT and never reprices
 *     existing investments (§4). The page states this beside the version list, because it is
 *     the fact an operator most needs before publishing a rate change.
 *  2. **Absent vs zero.** Every commercial term is nullable. A null `annualRateBps` renders
 *     "Not available", never 0% — a 0% rate is a real and very different commercial term.
 *  3. **A change request is not a change.** Submitting files a `202` approval request; it
 *     publishes nothing. The confirmation copy says so and the button disables on submit.
 *
 * The action panel checks permissions, capabilities and availableActions. This component never checks a role name and
 * never enables a control the backend marked DENIED, BLOCKED, PENDING_APPROVAL or UNAVAILABLE.
 */

import { useMemo, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { Th, Td, State, Card } from "@/components/admin/prepared/UI";
import { secondary, input } from "@/components/admin/live/UI";
import {
  Section,
  Pill,
  MoneyOrZero,
  Rate,
  BusinessDate,
  Instant,
  StatusWithMeaning,
  LifecycleRail,
  PhaseUnavailable,
  LoadFailure,
  EmptyState,
  Limitation,
  Facts,
  StatusFromTable,
} from "@/components/admin/a4/A45UI";
import { useA45List, useA45Resource, useA45Search } from "@/components/admin/a4/useA45";
import { A45_PATH } from "@/lib/admin-api/a45-client";
import { A45_SEARCH_MIN, A45_PAGE_SIZE_DEFAULT } from "@/lib/admin-api/a45-query";
import { PRODUCT_STATUS_LABELS, SOLUTION_LABELS } from "@/lib/admin-api/a45-enums";

import { type Product, type ProductDetail, type ProductTermVersion } from "@/lib/admin-api/a45-contracts";

const PRODUCT_STEPS = ["DRAFT", "APPROVED", "PUBLISHED"] as const;

export function ProductsPage() {
  const [status, setStatus] = useState("");
  const [solution, setSolution] = useState("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(useRecordId());

  const searchBox = useA45Search(A45_SEARCH_MIN);
  const query = useMemo(
    () => ({
      page,
      pageSize: A45_PAGE_SIZE_DEFAULT,
      q: searchBox.value || undefined,
      status: status || undefined,
      solutionCode: solution || undefined,
    }),
    [page, searchBox.value, status, solution],
  );

  const list = useA45List<Product>(A45_PATH("products"), query);
  const detail = useA45Resource<ProductDetail>(openId ? A45_PATH("product", { productId: openId }) : null);

  if (list.status === "unavailable") {
    return <PhaseUnavailable phase="A4" reason={list.error?.message} />;
  }

  return (
    <Section
      title="Products"
      description="Versioned product terms and the requests that approve, publish or change them. Approving and publishing are separate steps taken by different people."
    >
      <A45Actions ready={list.status === "ready"} create="PRODUCT_CREATE" onChanged={list.retry} />

      <Limitation>
        A new term version is always a draft and never reprices an existing investment. Publishing a version
        affects only new investments prepared after it. No rate, tenor or eligibility on this page is a
        commercial promise; each value is what the service currently records.
      </Limitation>

      {/* ── Filters ─────────────────────────────────────────────────────── */}
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex-1 min-w-56">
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
              placeholder="Product name or reference"
              className={`${input} pl-9`}
              aria-describedby="product-search-hint"
            />
          </div>
          <span id="product-search-hint" className="mt-1 block text-xs text-star-muted">
            At least {A45_SEARCH_MIN} characters. Shorter terms are not sent to the service.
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
            {Object.entries(PRODUCT_STATUS_LABELS).map(([value, entry]) => (
              <option key={value} value={value}>
                {entry.label}
              </option>
            ))}
          </select>
        </label>

        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Solution</span>
          <select
            value={solution}
            onChange={(event) => {
              setSolution(event.target.value);
              setPage(1);
            }}
            className={input}
          >
            <option value="">Any solution</option>
            {Object.entries(SOLUTION_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>

        <button type="button" onClick={list.retry} className={secondary}>
          <RefreshCw className="mr-1 inline h-4 w-4" aria-hidden /> Refresh
        </button>
      </div>

      {/* ── The table ───────────────────────────────────────────────────── */}
      {list.status === "loading" && <State status="loading" message="Loading products" />}
      {list.status === "error" && (
        <LoadFailure
          title="Products could not be loaded"
          message={list.error?.message}
          onRetry={list.retry}
        />
      )}
      {list.status === "ready" && (list.items?.length ?? 0) === 0 && (
        <EmptyState title="No products match these filters">
          {searchBox.value || status || solution
            ? "Try a broader status or clear the search."
            : "No products have been created on this deployment yet."}
        </EmptyState>
      )}

      {list.status === "ready" && (list.items?.length ?? 0) > 0 && (
        <>
          <div
            className="relative max-w-full overflow-x-auto"
            role="region"
            aria-label="Products records"
            tabIndex={0}
          >
            <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
              <thead>
                <tr className="border-b border-star-line text-left text-xs text-star-muted">
                  <Th>Product</Th>
                  <Th>Solution</Th>
                  <Th>Status</Th>
                  <Th>Rate</Th>
                  <Th>Tenor</Th>
                  <Th>Version</Th>
                  <Th>
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {list.items?.map((product) => (
                  <tr key={product.productId} className="border-b border-star-line/60">
                    <Td>
                      <div className="font-medium text-star-ink">{product.name}</div>
                      <div className="text-xs text-star-muted">{product.productReference}</div>
                    </Td>
                    <Td>{SOLUTION_LABELS[product.solutionCode] ?? product.solutionCode}</Td>
                    <Td>
                      <StatusFromTable table={PRODUCT_STATUS_LABELS} status={product.status} />
                    </Td>
                    <Td>
                      {/*
                       * The list row does not carry terms on the contract, so the rate shown here
                       * is deliberately absent rather than fetched per-row: 25 extra requests to
                       * decorate a column would be a real cost and a real failure surface. The
                       * detail panel is where terms live.
                       */}
                      <span className="text-star-muted">In detail</span>
                    </Td>
                    <Td>
                      <span className="text-star-muted">In detail</span>
                    </Td>
                    <Td className="tabular-nums">{product.version}</Td>
                    <Td>
                      <button
                        type="button"
                        onClick={() => setOpenId(product.productId)}
                        className={secondary}
                        aria-label={`Open ${product.name}`}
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
              {list.meta?.total ?? 0} product{(list.meta?.total ?? 0) === 1 ? "" : "s"}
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
        <ProductPanel
          productId={openId}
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
// Detail panel
// ---------------------------------------------------------------------------

function ProductPanel({
  productId,
  detail,
  onClose,
  onChanged,
}: {
  productId: string;
  detail: ReturnType<typeof useA45Resource<ProductDetail>>;
  onClose: () => void;
  onChanged: () => void;
}) {
  const product = detail.value;
  if (detail.status === "loading")
    return (
      <Card>
        <State status="loading" message="Loading product" />
      </Card>
    );
  if (detail.status === "error" || detail.status === "unavailable") {
    return (
      <Card>
        <LoadFailure
          title="Product could not be loaded"
          message={detail.error?.message}
          onRetry={detail.retry}
        />
      </Card>
    );
  }
  if (!product) return null;
  const currentTerms=product.terms.draft??product.terms.published??product.terms.latestApproved;
  const previousTerms=product.terms.versions.filter(t=>t.productTermVersionId!==currentTerms?.productTermVersionId);


  return (
    <Card>
      <div className="min-w-0 space-y-4 p-1 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="text-lg font-medium text-star-ink">{product.name}</h3>
            <p className="text-xs text-star-muted">
              {product.productReference} · {SOLUTION_LABELS[product.solutionCode] ?? product.solutionCode}
            </p>
          </div>
          <button type="button" onClick={onClose} className={secondary}>
            Close
          </button>
        </div>

        <div className="space-y-2">
          <StatusWithMeaning
            entry={
              PRODUCT_STATUS_LABELS[product.status] ?? {
                label: `Unrecognised status (${product.status})`,
                tone: "neutral",
                explain: "This console does not recognise this status, so it cannot explain what it permits.",
              }
            }
          />
          <LifecycleRail steps={PRODUCT_STEPS} current={product.status} labels={PRODUCT_STATUS_LABELS} />
        </div>

        <Facts
          rows={[
            ["Version", <span className="tabular-nums">{product.version}</span>],
            [
              "Published term version",
              <span className="font-mono text-xs">{product.publishedTermVersionId ?? "Not published"}</span>,
            ],
            ["Created", <Instant value={product.createdAt} />],
            ["Updated", <Instant value={product.updatedAt} />],
          ]}
        />

        {/* ── Terms ─────────────────────────────────────────────────────── */}
        <div className="space-y-2">
          <h4 className="text-sm font-medium text-star-ink">{product.terms.draft?"Draft terms":product.terms.published?"Published terms":"Latest approved terms"}</h4>
          {currentTerms ? (
            <TermBlock terms={currentTerms} />
          ) : (
            <EmptyState title="No term version recorded">
              This product has no terms yet, so it cannot be used for an investment and cannot be published.
            </EmptyState>
          )}
        </div>

        {previousTerms.length > 0 && (
          <details className="space-y-2">
            <summary className="cursor-pointer text-sm font-medium text-star-ink">
              Other term versions ({previousTerms.length})
            </summary>
            <div className="mt-2 space-y-3">
              {previousTerms.map((terms) => (
                <div key={terms.productTermVersionId} className="rounded-md border border-star-line p-3">
                  <p className="mb-2 text-xs font-medium text-star-muted">Version {terms.version}</p>
                  {currentTerms && (
                    <div className="mb-3 text-xs">
                      <p className="font-medium">Compared with current terms</p>
                      <div className="mt-1 grid gap-2 sm:grid-cols-2">
                        {[terms, currentTerms].map((v, i) => (
                          <div key={v.productTermVersionId} className="rounded-md bg-star-50 p-2">
                            <span className="block font-medium">
                              {i ? "Current" : "Previous"} · v{v.version}
                            </span>
                            <span className="block">
                              Minimum <MoneyOrZero minor={v.minAmountMinor} currency={v.currency} />
                            </span>
                            <span className="block">
                              Annual rate <Rate bps={v.annualRateBps} />
                            </span>
                            <span className="block">
                              Tenor {v.tenorDays === null ? "Not available" : v.tenorDays + " days"}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  <TermBlock terms={terms} compact />
                </div>
              ))}
            </div>
            <Limitation>Existing investments keep their original approved version.</Limitation>
          </details>
        )}

        {product.availableActions && (
          <A45Actions
            key={product.productId + ":" + product.version}
            id={product.productId}
            record={product}
            operation="productChangeRequest"
            onChanged={onChanged}
          />
        )}
      </div>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// A term version
// ---------------------------------------------------------------------------

/**
 * One immutable term version.
 *
 * Every commercial field goes through a null-aware renderer, so an unset rate can never appear
 * as 0%. The `compact` variant drops the context sentences, for the previous-version list.
 */
function TermBlock({ terms, compact = false }: { terms: ProductTermVersion; compact?: boolean }) {
  return (
    <div className="space-y-2">
      <Facts
        rows={[
          ["Currency", terms.currency],
          ["Minimum", <MoneyOrZero minor={terms.minAmountMinor} currency={terms.currency} />],
          [
            "Maximum",
            <MoneyOrZero minor={terms.maxAmountMinor} currency={terms.currency} absent="No maximum" />,
          ],
          [
            "Tenor",
            terms.tenorDays === null ? (
              <span className="text-star-muted">Not available</span>
            ) : (
              <span className="tabular-nums">{terms.tenorDays} days</span>
            ),
          ],
          ["Annual rate", <Rate bps={terms.annualRateBps} />],
          [
            "Eligibility",
            terms.eligibility.length === 0 ? (
              <span className="text-star-muted">Not configured</span>
            ) : (
              <span className="flex flex-wrap gap-1">
                {terms.eligibility.map((rule) => (
                  <Pill key={String(rule)} status={String(rule)} />
                ))}
              </span>
            ),
          ],
          ["Effective from", <BusinessDate value={terms.effectiveFrom} fallback="Not yet effective" />],
          ["Approved", <Instant value={terms.approvedAt} fallback="Not approved" />],
          ["Status",terms.status],
          ["Calculation policy",terms.calculationPolicyCode??"Not configured"],
          ["Policy status",terms.calculationPolicyStatus??"Not confirmed"],
          ["Content hash",terms.contentHash],
          ["Term reference", terms.termsReference ?? <span className="text-star-muted">Not recorded</span>],
        ]}
      />
      {!compact && (
        <Limitation>
          These are the service&apos;s recorded values. This console does not verify them against a compliance
          policy, and a rate shown here is a configuration value rather than an approved commercial offer.
        </Limitation>
      )}
    </div>
  );
}
