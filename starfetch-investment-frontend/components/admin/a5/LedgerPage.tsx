"use client";
import { useRecordId } from "@/components/admin/a4/A45Actions";

/**
 * LEDGER — A5. Posted journals, one journal at a time, immutable.
 *
 * THE INVARIANT THAT MAKES THIS PAGE READ-ONLY
 * -------------------------------------------
 * §4: posted journals are immutable; a correction is a new reversing journal. There is therefore
 * no edit control anywhere on this page, and there is no "reconcile" or "fix" affordance that
 * would imply one. If a journal is wrong, the path is a reversal on the owning transaction
 * (A5) or adjustment request, both of which go through approval and leave the original intact.
 *
 * The balance check is computed for DISPLAY and is explicitly not authoritative — the backend
 * enforces balanced debits and credits at commit (§5.2). Showing it means an operator can see a
 * contradiction instead of having it silently totalled away.
 */

import { useMemo, useState } from "react";

import { RefreshCw } from "lucide-react";
import { Th, Td, State, Card } from "@/components/admin/prepared/UI";
import { secondary, input } from "@/components/admin/live/UI";
import {
  Section,
  MoneyOrZero,
  Instant,
  PhaseUnavailable,
  LoadFailure,
  EmptyState,
  Limitation,
  Facts,
} from "@/components/admin/a4/A45UI";
import { useA45List, useA45Resource } from "@/components/admin/a4/useA45";
import { A45_PATH } from "@/lib/admin-api/a45-client";
import { A45_PAGE_SIZE_DEFAULT } from "@/lib/admin-api/a45-query";
import type { Journal, JournalRow } from "@/lib/admin-api/a45-contracts";

export function LedgerPage() {
  const focusedJournal = useRecordId("journal");

  const [currency, setCurrency] = useState("");
  const [accountId, setAccountId] = useState(useRecordId("accountId") ?? "");
  const [reference, setReference] = useState("");
  const [sourceType,setSourceType]=useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(focusedJournal);

  const query = useMemo(
    () => ({
      page,
      pageSize: A45_PAGE_SIZE_DEFAULT,
      currency: currency || undefined,
      accountId: accountId || undefined,
      journalReference: reference.trim() || undefined,
      sourceType: sourceType || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    }),
    [page, currency, accountId, reference, sourceType, dateFrom, dateTo],
  );

  const list = useA45List<JournalRow>(A45_PATH("financeLedger"), query);
  const journal = useA45Resource<Journal>(openId ? A45_PATH("financeJournal", { journalId: openId }) : null);

  if (list.status === "unavailable") return <PhaseUnavailable phase="A5" reason={list.error?.message} />;

  return (
    <Section
      title="Ledger"
      description="Posted journals. A posted journal is never edited; a correction is a new reversing journal that links back to this one."
    >
      <a className={secondary} href="/admin/finance">Open ledger adjustment requests</a>

      <div className="flex flex-wrap items-end gap-3">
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
          <span className="mb-1 block text-xs font-medium text-star-muted">Account id</span>
          <input
            value={accountId}
            onChange={(e) => {
              setAccountId(e.target.value.trim());
              setPage(1);
            }}
            placeholder="UUID"
            className={`${input} w-64`}
          />
        </label>
        <label>
          <span className="mb-1 block text-xs font-medium text-star-muted">Reference</span>
          <input
            value={reference}
            onChange={(e) => {
              setReference(e.target.value);
              setPage(1);
            }}
            placeholder="Journal reference" maxLength={40}
            className={input}
          />
        </label>
        <label><span className="mb-1 block text-xs font-medium text-star-muted">Source type</span>
          <select className={input} value={sourceType} onChange={e=>{setSourceType(e.target.value);setPage(1)}}>
            <option value="">Any source</option>{["FINANCIAL_TRANSACTION","INVESTMENT_BOOKING","MATURITY_SETTLEMENT","REVERSAL","ADJUSTMENT"].map(s=><option key={s} value={s}>{s.replaceAll("_"," ")}</option>)}
          </select>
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

      {list.status === "loading" && <State status="loading" message="Loading ledger" />}
      {list.status === "error" && (
        <LoadFailure
          title="The ledger could not be loaded"
          message={list.error?.message}
          onRetry={list.retry}
        />
      )}
      {list.status === "ready" && (list.items?.length ?? 0) === 0 && (
        <EmptyState title="No journals match these filters">
          {currency || accountId || reference || dateFrom || dateTo
            ? "Try clearing a filter."
            : "Nothing has been posted to the ledger yet."}
        </EmptyState>
      )}

      {list.status === "ready" && (list.items?.length ?? 0) > 0 && (
        <>
          <div
            className="relative max-w-full overflow-x-auto"
            role="region"
            aria-label="Ledger records"
            tabIndex={0}
          >
            <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
              <thead>
                <tr className="border-b border-star-line text-left text-xs text-star-muted">
                  <Th>Journal</Th>
                  <Th>Source</Th>
                  <Th>Currency</Th>
                  <Th>Posted</Th>
                  <Th>
                    <span className="sr-only">Open</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {list.items?.map((entry) => (
                  <tr key={entry.journalId} className="border-b border-star-line/60">
                    <Td>
                      <div className="font-medium text-star-ink">{entry.journalReference}</div>
                      <div className="text-xs text-star-muted">
                        {entry.entryCount} line{entry.entryCount === 1 ? "" : "s"}
                        {entry.reversalOfJournalId && " · reversal"}
                      </div>
                    </Td>
                    <Td>
                      <span className="text-xs">
                        {entry.sourceType} {entry.sourceId}
                      </span>
                    </Td>
                    <Td>{entry.currency}</Td>
                    <Td>
                      <Instant value={entry.postedAt} />
                    </Td>
                    <Td>
                      <button type="button" onClick={() => setOpenId(entry.journalId)} className={secondary}>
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
              {list.meta?.total ?? 0} journal{(list.meta?.total ?? 0) === 1 ? "" : "s"}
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
              <h3 className="text-lg font-medium text-star-ink">Journal</h3>
              <button type="button" onClick={() => setOpenId(null)} className={secondary}>
                Close
              </button>
            </div>
            {journal.status === "loading" && <State status="loading" message="Loading journal" />}
            {journal.status === "error" && (
              <LoadFailure
                title="Journal could not be loaded"
                message={journal.error?.message}
                onRetry={journal.retry}
              />
            )}
            {journal.value && <JournalBody journal={journal.value} />}
          </div>
        </Card>
      )}

      <Limitation>
        Posted journals cannot be edited from any screen in this console. If a posting is wrong, reverse the
        owning transaction or file an adjustment request; both create a new journal and leave this one in
        place.
      </Limitation>
    </Section>
  );
}

function JournalBody({ journal }: { journal: Journal }) {
  let debit = 0n;
  let credit = 0n;
  let unparsable = false;
  for (const entry of journal.entries) {
    try {
      if (entry.direction === "DEBIT") debit += BigInt(entry.amountMinor);
      else if (entry.direction === "CREDIT") credit += BigInt(entry.amountMinor);
      else unparsable = true;
    } catch {
      unparsable = true;
    }
  }
  const balanced = !unparsable && debit === credit;

  return (
    <div className="space-y-3">
      <Facts
        rows={[
          ["Reference", journal.journalReference],
          ["Journal id", <span className="font-mono text-xs">{journal.journalId}</span>],
          [
            "Source",
            journal.sourceType === "FINANCIAL_TRANSACTION" ? (
              <a className="underline" href={"/admin/transactions?record=" + journal.sourceId}>
                Transaction {journal.sourceId}
              </a>
            ) : (
              journal.sourceType + " " + journal.sourceId
            ),
          ],
          ["Posting template",journal.postingTemplate],
          ["Approval request",<a className="underline" href={"/admin/approvals?approval="+journal.approvalRequestId}>{journal.approvalRequestId}</a>],
          ["Currency", journal.currency],
          ["Posted", <Instant value={journal.postedAt} />],
          [
            "Reverses",
            journal.reversalOfJournalId ? (
              <a className="underline" href={"/admin/finance/ledger?journal=" + journal.reversalOfJournalId}>
                {journal.reversalOfJournalId}
              </a>
            ) : (
              <span className="text-star-muted">Nothing</span>
            ),
          ],
          [
            "Reversed by",
            journal.reversedByJournalId ? (
              <a className="underline" href={"/admin/finance/ledger?journal=" + journal.reversedByJournalId}>
                {journal.reversedByJournalId}
              </a>
            ) : (
              <span className="text-star-muted">Not reversed</span>
            ),
          ],
        ]}
      />

      <div
        className="relative max-w-full overflow-x-auto"
        role="region"
        aria-label="Journal entries"
        tabIndex={0}
      >
        <table className="w-full min-w-[620px] text-sm [overflow-wrap:normal]">
          <thead>
            <tr className="border-b border-star-line text-left text-xs text-star-muted">
              <Th>Ledger account</Th>
              <Th>Investment account</Th>
              <Th>Direction</Th>
              <Th>Amount</Th>
            </tr>
          </thead>
          <tbody>
            {journal.entries.map((entry) => (
              <tr key={entry.entryId} className="border-b border-star-line/60">
                <Td>
                  <span className="font-mono text-xs">{entry.ledgerAccountCode} · {entry.ledgerAccountName}</span>
                </Td>
                <Td>
                  <span className="font-mono text-xs">{entry.accountReference ?? entry.investmentAccountId ?? "—"}</span>
                </Td>
                <Td>{entry.direction}</Td>
                <Td>
                  <MoneyOrZero minor={entry.amountMinor} currency={journal.currency} />
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <p className={`text-xs ${balanced ? "text-star-muted" : "font-medium text-star-danger"}`}>
        {unparsable
          ? "One or more lines carries an amount or direction this console cannot read, so the balance could not be checked. The journal is still as posted."
          : balanced
            ? `Debits and credits both total ${debit.toString()} minor units.`
            : `This journal does not balance: debits ${debit.toString()}, credits ${credit.toString()} minor units. A posted journal should never be unbalanced; report this rather than adjusting it here.`}
      </p>
    </div>
  );
}
