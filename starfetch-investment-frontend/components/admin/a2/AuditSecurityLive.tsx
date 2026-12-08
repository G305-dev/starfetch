"use client";

/**
 * AUDIT LOGS & SECURITY MONITORING — live, against the 30-operation A2 contract.
 *
 * SCOPE, STATED PLAINLY
 * ---------------------
 * This page shows the ORGANISATION-WIDE security view: the eight event
 * categories, the outcome filter, and the summary counters. A staff member's own
 * authenticator, recovery codes and sessions are NOT here — they remain on
 * `/admin/security` (Personal Security), unchanged from Phase A1. That separation
 * is deliberate: a staff member without `security.monitor.read` must still be able
 * to manage their own second factor.
 *
 * THE EIGHT CATEGORIES
 * --------------------
 * `FAILED_AUTH, MFA_RESETS, RECOVERY, SESSION_REVOCATIONS, PERMISSION_CHANGES,
 * INVITATIONS, STATUS_CHANGES, MAKER_CHECKER`.
 *
 * `APPROVALS` is NOT among them: an earlier draft had it and the backend now
 * answers 400 for it, with ordinary approval events under `MAKER_CHECKER` and
 * independent recovery events under `RECOVERY`. The category strip on this page is
 * generated from the same constant the query validator uses, and the counters come
 * from the summary keyed by the same list — so a tab with no counter, or a counter
 * with no tab, cannot occur.
 *
 * THE AUDIT CHAIN
 * ---------------
 * `auditChain: INTACT | BROKEN` is displayed as a first-class state, not a footnote:
 * a broken chain means the audit log cannot be relied on, and hiding that behind a
 * green dashboard would be the worst possible failure for a security screen.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert } from "lucide-react";
import { secondary, input, Card, Th, Td, StatusPill } from "@/components/admin/prepared/UI";
import { A2ErrorNotice, A2Section, CapabilityUnavailable, SkeletonRows, SuccessNotice } from "./A2UI";
import { send, A2ApiError } from "@/lib/admin-api/a2-client";
import { classifyA2Error, type A2ErrorView } from "@/lib/admin-api/a2-errors";
import type { SecuritySummary } from "@/lib/admin-api/a2-contracts";
import { SECURITY_CATEGORIES, SECURITY_OUTCOMES, type SecurityCategory } from "@/lib/admin-api/a2-enums";
import { validateSecuritySummary } from "@/lib/admin-api/a2-validate";

type EventRow = {
  occurredAt?: string;
  category?: string;
  outcome?: string;
  staffId?: string | null;
  staffDisplayName?: string | null;
  action?: string;
  detail?: string | null;
  [k: string]: unknown;
};

type EventPage = { items?: EventRow[]; events?: EventRow[]; page?: number; pageSize?: number; total?: number };

/** Human labels for the eight categories. The KEY is what is sent and shown to David. */
const CATEGORY_LABEL: Record<SecurityCategory, string> = {
  FAILED_AUTH: "Failed authentication",
  MFA_RESETS: "MFA resets",
  RECOVERY: "Recovery",
  SESSION_REVOCATIONS: "Session revocations",
  PERMISSION_CHANGES: "Permission changes",
  INVITATIONS: "Invitations",
  STATUS_CHANGES: "Status changes",
  MAKER_CHECKER: "Approvals",
};

function outcomeTone(outcome?: string) {
  if (outcome === "SUCCESS") return "positive" as const;
  if (outcome === "DENIED") return "warning" as const;
  if (outcome === "FAILED") return "danger" as const;
  return "neutral" as const;
}

/**
 * UTC ISO bounds that match the contract's `from`/`to` shape.
 *
 * The backend requires ISO-8601 UTC ending in `Z`; a `datetime-local` input gives
 * a local wall-clock string with no zone. Converting in one helper keeps that
 * mismatch in one place, and an empty bound is simply omitted rather than sent as
 * an empty string (which the query validator would refuse, correctly).
 */
function toUtcIso(localValue: string): string | undefined {
  if (!localValue) return undefined;
  const date = new Date(localValue);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function AuditSecurityLive() {
  const [category, setCategory] = useState<string>("");
  const [outcome, setOutcome] = useState<string>("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);

  const [summary, setSummary] = useState<SecuritySummary | null>(null);
  const [summaryState, setSummaryState] = useState<"loading" | "ready" | "error" | "unavailable">("loading");
  const [summaryError, setSummaryError] = useState<A2ErrorView | null>(null);

  const [events, setEvents] = useState<EventPage | null>(null);
  const [eventState, setEventState] = useState<"loading" | "ready" | "error" | "unavailable">("loading");
  const [eventError, setEventError] = useState<A2ErrorView | null>(null);

  const refresh = useCallback(() => setRevision((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setSummaryState("loading");
    send<unknown>({ method: "GET", path: "/security/summary" })
      .then((r) => {
        if (cancelled) return;
        /*
         * VALIDATED BEFORE IT IS RENDERED.
         *
         * `validateSecuritySummary` existed in round 2 and was never called from
         * anywhere — a validator that no code path invokes is documentation, not a
         * control. The interface then trusted the payload with `as SecuritySummary`
         * and read `counts.last24h` off a shape the contract does not define.
         */
        const valid = validateSecuritySummary(r.data);
        if (!valid.ok) {
          setSummaryError({
            code: "INVALID_RESPONSE",
            message: `The security summary did not match the contract (${valid.reason}), so it is not being displayed.`,
            kind: "unknown",
          });
          setSummaryState("error");
          return;
        }
        setSummary(valid.value as unknown as SecuritySummary);
        setSummaryState("ready");
        setSummaryError(null);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        const view = e instanceof A2ApiError ? e.view : classifyA2Error(0, null);
        setSummaryError(view);
        setSummaryState(view.kind === "feature-unavailable" ? "unavailable" : "error");
      });
    return () => { cancelled = true; };
  }, [revision]);

  const eventQuery = useMemo(
    () => ({
      category: category || undefined,
      outcome: outcome || undefined,
      from: toUtcIso(from),
      to: toUtcIso(to),
      page,
      pageSize: 25,
    }),
    [category, outcome, from, to, page],
  );

  useEffect(() => {
    let cancelled = false;
    setEventState("loading");
    send<EventPage>({ method: "GET", path: "/security/events", query: eventQuery })
      .then((r) => { if (cancelled) return; setEvents(r.data); setEventState("ready"); setEventError(null); })
      .catch((e: unknown) => {
        if (cancelled) return;
        const view = e instanceof A2ApiError ? e.view : classifyA2Error(0, null);
        setEventError(view);
        setEventState(view.kind === "feature-unavailable" ? "unavailable" : "error");
      });
    return () => { cancelled = true; };
  }, [eventQuery, revision]);

  const rows = events?.items ?? events?.events ?? [];
  const total = events?.total ?? rows.length;
  const pageSize = events?.pageSize ?? 25;

  return (
    <div className="space-y-5">
      {/* ── Audit chain integrity ────────────────────────────────────────── */}
      {summaryState === "ready" && summary && (
        <div className={`rounded-xl border p-4 ${summary.auditChain === "INTACT" ? "border-star-200 bg-star-50" : "border-red-300 bg-red-50"}`}>
          <div className="flex items-start gap-2">
            {summary.auditChain === "INTACT"
              ? <CheckCircle2 size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-star-700" />
              : <ShieldAlert size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-red-700" />}
            <div>
              <p className={`text-sm font-extrabold ${summary.auditChain === "INTACT" ? "text-star-900" : "text-red-900"}`}>
                {summary.auditChain === "INTACT" ? "Audit chain intact" : "Audit chain broken"}
              </p>
              <p className="mt-1 text-xs leading-5 text-star-muted">
                {summary.auditChain === "INTACT"
                  ? "The tamper-evident chain verifies from the earliest entry to the latest."
                  : "The audit log cannot be relied on. Escalate to the security lead immediately; do not use these records as evidence."}
              </p>
              <p className="mt-1 text-[11px] text-star-muted">
                Generated {new Date(summary.generatedAt).toLocaleString("en-NG")}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── Counters ─────────────────────────────────────────────────────── */}
      <A2Section
        title="Security summary"
        description="Counts over the last 24 hours and 7 days, by the eight event categories."
        actions={<button type="button" className={secondary} onClick={refresh}><RefreshCw size={13} aria-hidden="true" /> Refresh</button>}
      >
        {summaryState === "loading" && <SkeletonRows rows={3} cols={4} />}
        {summaryState === "unavailable" && <CapabilityUnavailable title="Security monitoring" reason={summaryError?.message} />}
        {summaryState === "error" && summaryError && <A2ErrorNotice view={summaryError} onRefetch={refresh} />}
        {summaryState === "ready" && summary && (
          <>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {[
                ["Recovery-restricted staff", summary.recoveryRestrictedStaff],
                ["Pending approvals", summary.pendingApprovals],
                ["Pending emergency recoveries", summary.pendingEmergencyRecoveries],
                ["Open credential tickets", summary.openCredentialTickets],
              ].map(([label, value]) => (
                <div key={String(label)} className="rounded-lg border border-star-200 bg-[#f9fbf8] p-3">
                  <p className="text-[11px] text-star-muted">{label}</p>
                  <p className="mt-1 text-lg font-extrabold text-star-900">{Number(value).toLocaleString()}</p>
                </div>
              ))}
            </div>

            {/*
              One column per category, generated from the SAME constant the query
              validator and the enum use. A missing key renders "0" (the backend
              omits nothing, but a count of zero must not read as "no data").
            */}
            <div className="mt-4 overflow-x-auto rounded-lg border border-star-200">
              <table className="w-full min-w-[40rem] border-collapse">
                <thead>
                  <tr>
                    <Th>Category</Th>
                    <Th>Last 24 hours</Th>
                    <Th>Last 7 days</Th>
                    <Th><span className="sr-only">Filter</span></Th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-star-100 bg-white">
                  {SECURITY_CATEGORIES.map((key) => {
                    const counts = summary.categories?.[key];
                    return (
                      <tr key={key} className={category === key ? "bg-star-50/60" : ""}>
                        <Td><span className="font-bold text-star-900">{CATEGORY_LABEL[key]}</span><span className="ml-1 font-mono text-[10px] text-star-muted">{key}</span></Td>
                        <Td>{counts ? counts.last24h.toLocaleString() : "0"}</Td>
                        <Td>{counts ? counts.last7d.toLocaleString() : "0"}</Td>
                        <Td>
                          <button type="button" className={secondary + " !min-h-8 !py-1 !text-[11px]"} onClick={() => { setCategory(category === key ? "" : key); setPage(1); }}>
                            {category === key ? "Clear" : "Show events"}
                          </button>
                        </Td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </A2Section>

      {/* ── Events ───────────────────────────────────────────────────────── */}
      <A2Section
        title="Security events"
        description="Organisation-wide. Your own second factor and sessions are on My Security."
        actions={
          <button type="button" className={secondary} onClick={() => { setCategory(""); setOutcome(""); setFrom(""); setTo(""); setPage(1); }}>
            Clear filters
          </button>
        }
      >
        {/*
          Filters. No free-text search: `/security/events` has no `search`
          parameter, and a search box that does nothing is worse than none.
        */}
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <label className="text-xs font-bold">
            Category
            <select className={input + " mt-1"} value={category} onChange={(e) => { setCategory(e.target.value); setPage(1); }}>
              <option value="">All categories</option>
              {SECURITY_CATEGORIES.map((c) => (
                <option key={c} value={c}>{CATEGORY_LABEL[c]}</option>
              ))}
            </select>
          </label>
          <label className="text-xs font-bold">
            Outcome
            <select className={input + " mt-1"} value={outcome} onChange={(e) => { setOutcome(e.target.value); setPage(1); }}>
              <option value="">All outcomes</option>
              {SECURITY_OUTCOMES.map((o) => (
                <option key={o} value={o}>{o}</option>
              ))}
            </select>
          </label>
          <label className="text-xs font-bold">
            From
            <input type="datetime-local" className={input + " mt-1"} value={from} onChange={(e) => { setFrom(e.target.value); setPage(1); }} />
          </label>
          <label className="text-xs font-bold">
            To
            <input type="datetime-local" className={input + " mt-1"} value={to} onChange={(e) => { setTo(e.target.value); setPage(1); }} />
          </label>
        </div>

        {eventState === "loading" && <SkeletonRows rows={6} cols={4} />}
        {eventState === "unavailable" && <CapabilityUnavailable title="Security events" reason={eventError?.message} />}
        {eventState === "error" && eventError && <A2ErrorNotice view={eventError} onRefetch={refresh} />}

        {eventState === "ready" && (
          <>
            {rows.length === 0 ? (
              <p className="rounded-lg border border-dashed border-star-200 p-6 text-center text-xs text-star-muted">
                No security events match the filters.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-star-200">
                <table className="w-full min-w-[48rem] border-collapse">
                  <thead>
                    <tr>
                      <Th>When</Th>
                      <Th>Category</Th>
                      <Th>Outcome</Th>
                      <Th>Staff member</Th>
                      <Th>Action</Th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-star-100 bg-white">
                    {rows.map((row, index) => (
                      <tr key={`${row.occurredAt ?? "t"}-${index}`}>
                        <Td>{row.occurredAt ? new Date(row.occurredAt).toLocaleString("en-NG") : "—"}</Td>
                        <Td>
                          <span className="font-bold">{row.category ? CATEGORY_LABEL[row.category as SecurityCategory] ?? row.category : "—"}</span>
                        </Td>
                        <Td>{row.outcome ? <StatusPill tone={outcomeTone(row.outcome)}>{row.outcome}</StatusPill> : "—"}</Td>
                        <Td>{row.staffDisplayName ?? (row.staffId ? row.staffId.slice(0, 8) + "…" : "System")}</Td>
                        <Td>{row.action ?? row.detail ?? "—"}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-star-200 pt-3 text-xs text-star-muted">
              <span>{total.toLocaleString()} events · page {page} of {Math.max(1, Math.ceil(total / pageSize))}</span>
              <div className="flex gap-2">
                <button type="button" className={secondary} disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>Previous</button>
                <button type="button" className={secondary} disabled={page >= Math.max(1, Math.ceil(total / pageSize))} onClick={() => setPage((n) => n + 1)}>Next</button>
              </div>
            </div>
          </>
        )}
      </A2Section>
    </div>
  );
}
