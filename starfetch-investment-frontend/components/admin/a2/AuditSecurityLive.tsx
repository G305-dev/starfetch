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
import { describeActor } from "@/lib/admin-api/actor";
import { useViewerPermissions } from "@/components/admin/live/ViewerPermissions";
import { resolveStaffNames } from "@/lib/admin-api/a3-actor-directory";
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

  /*
   * ── THE AUTHORIZED STAFF DIRECTORY (Round 5, item 4) ──────────────────────
   *
   * `actorStaffId` is a UUID. David's rule says to resolve it through the authorized
   * staff directory WHEN THE VIEWER MAY, and otherwise show "Staff (identity
   * unavailable)". Round 4 never performed the lookup, so every staff actor rendered
   * as unavailable even for a viewer entitled to see names.
   *
   * ── THE PERMISSION IS CHECKED FIRST (Round 6, item 4) ─────────────────────
   *
   * `viewerPermissions` is the session's own list, handed down by `ProtectedPage`. The
   * resolver refuses to ask when it does not contain `staff.read`, so a viewer without the
   * permission generates ZERO directory requests — not one that is refused.
   *
   * `directoryDenied` remains as the BACKSTOP for a session whose permission list is stale
   * (the permission was revoked after the page was rendered). In that one case the backend
   * answers 403 and the resolver reports it; the sticky flag stops a retry per render.
   */
  const viewerPermissions = useViewerPermissions();
  const [staffNames, setStaffNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [directoryDenied, setDirectoryDenied] = useState(false);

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

  /*
   * Resolve the staff actors on THIS page, once per set of ids.
   *
   * The dependency is the joined id list rather than the row array: a refetch that
   * returns the same actors must not trigger a second directory call, and the array
   * identity changes on every render. Only STAFF rows with a UUID are requested —
   * asking for ids we cannot render would waste the lookup and, worse, would fetch
   * staff records for rows whose kind we have not established.
   */
  const staffActorIds = useMemo(() => {
    const ids: string[] = [];
    for (const row of rows as Array<Record<string, unknown>>) {
      const kind = typeof row.actorKind === "string" ? row.actorKind.trim().toUpperCase() : "";
      const id = typeof row.actorStaffId === "string" ? row.actorStaffId.trim() : "";
      if (kind === "STAFF" && id) ids.push(id);
    }
    return Array.from(new Set(ids)).sort();
  }, [rows]);
  const staffActorKey = staffActorIds.join(",");

  useEffect(() => {
    if (directoryDenied || staffActorIds.length === 0) return;
    let cancelled = false;
    resolveStaffNames(staffActorIds, { viewerPermissions })
      .then((resolution) => {
        if (cancelled) return;
        setStaffNames(resolution.names);
        if (!resolution.authorized) setDirectoryDenied(true);
      })
      .catch(() => {
        /*
         * The resolver already converts failures into an empty result; this catch exists
         * so a thrown error can never escape an effect. No name is the correct outcome:
         * the label degrades to "Staff (identity unavailable)", which is true.
         */
      });
    return () => { cancelled = true; };
    // `staffActorKey` is the identity of the set; `staffActorIds` is derived from it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staffActorKey, directoryDenied, viewerPermissions]);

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
              /*
               * A SEVEN-COLUMN TABLE ON A 360px SCREEN.
               *
               * It scrolls horizontally, which is correct — squeezing seven columns
               * into a phone would be unreadable. But a scroll container with no
               * affordance looks like a truncated table, and the column a reviewer
               * most needs is the last one: WHO acted. On small screens the reader
               * had no way to know the actor was off to the right, so the hint is
               * shown only where the overflow actually bites.
               */
              <>
              <p className="mb-1 text-[10px] text-star-muted sm:hidden">
                Scroll the table sideways to see the actor and action columns.
              </p>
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
                        <Td><ActorCell row={row} staffNames={staffNames} /></Td>
                        <Td>{row.action ?? row.detail ?? "—"}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              </>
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

/**
 * ── A2 PRODUCTION FIX 5: THE ACTOR COLUMN ─────────────────────────────────
 *
 * THE DEFECT: this cell was `row.staffDisplayName ?? (row.staffId ? id : "System")`.
 * Every event the backend recorded without a staff identity — an anonymous failed
 * sign-in, a system job, a CLI operation — was therefore labelled **"System"**. That
 * is an IDENTITY ASSERTION the frontend has no basis for: the contract carries
 * `staffId` and `staffDisplayName` and says nothing that justifies collapsing
 * "no staff member is attached" into "the system did it".
 *
 * THE GAP IS CLOSED. `actorKind` (STAFF | SYSTEM | CLI | BFF) and `actorStaffId` are
 * in the backend audit row, so this cell no longer has to infer anything. The mapping
 * lives in `lib/admin-api/actor.ts` — one tested function — rather than being spread
 * across pages, because "who did this" is the question every A3 decision is audited
 * against and it must answer identically everywhere.
 *
 * The rules it enforces, which this cell must not re-implement:
 *
 *   STAFF with an authorized resolvable identity  → that identity
 *   STAFF without one                             → "Staff (identity unavailable)"
 *   SYSTEM → "System"   CLI → "Operator / CLI"   BFF → "Gateway (BFF)"
 *   unknown or missing actorKind                  → "Unknown actor"
 *
 * Nothing is guessed. `targetId` is never used — it names the object acted upon, not
 * the person. A MISSING actorKind is no longer inferred to be STAFF merely because a
 * staff id is present: that inference (added in Round 3, removed in Round 4) turned an
 * unattributable row into a person. And `staffDisplayName` is no longer read at all,
 * because David has confirmed it is not supplied on security events.
 */
function ActorCell({ row, staffNames }: { row: EventRow; staffNames: ReadonlyMap<string, string> }) {
  /*
   * THE AUTHORIZED LOOKUP, OR NOTHING.
   *
   * `staffNames` is populated only by `resolveStaffNames`, which reads the staff
   * directory through the closed A2 route map and returns no entry at all when the
   * viewer lacks `staff.read` or the row does not resolve. Either way this is `null`
   * and the label becomes "Staff (identity unavailable)" — never a guess.
   */
  const rawId = (row as { actorStaffId?: unknown }).actorStaffId;
  const resolvedStaffName =
    typeof rawId === "string" ? staffNames.get(rawId.trim().toLowerCase()) ?? null : null;

  const descriptor = describeActor({
    actorKind: (row as { actorKind?: unknown }).actorKind,
    /*
     * `actorStaffId` ONLY — deliberately NOT falling back to `staffId`.
     *
     * The brief forbids substituting an unrelated staff id for `actorStaffId`, and a
     * `staffId` on an audit row can name the SUBJECT of the event (the staff member whose
     * account was changed) rather than the actor. Falling back to it would label a
     * deactivation as having been performed by the person who was deactivated. A row
     * without `actorStaffId` simply shows "Staff (identity unavailable)" when its kind is
     * STAFF, which is the truthful reading.
     */
    actorStaffId: (row as { actorStaffId?: unknown }).actorStaffId,
    /*
     * `staffDisplayName` IS NO LONGER READ.
     *
     * David has confirmed it is not currently supplied on security events, so using it
     * was unfounded. Worse, Round 3 promoted a KINDLESS row to STAFF on the strength of
     * it — an inference the brief forbids. A staff name may only come from an authorized
     * directory resolution, supplied below, and that resolution is never performed here.
     */
    resolvedStaffName,
  });

  return (
    <span title={descriptor.reference ?? descriptor.label}>
      <span className={descriptor.identityUnavailable || descriptor.kind === "UNKNOWN" ? "text-star-muted" : "font-bold text-star-900"}>
        {descriptor.label}
      </span>{" "}
      {descriptor.reference && (
        <span className="font-mono text-[10px] text-star-muted">{descriptor.reference}</span>
      )}
    </span>
  );
}
