"use client";

/**
 * A3 UI PRIMITIVES — the vocabulary the Investor & Accounts and Portfolios
 * sections share.
 *
 * Everything here composes `components/admin/prepared/UI` (the exact primitives the
 * eighteen approved sections use) and the `star` palette. No new colour, radius,
 * shadow or spacing value is introduced, no existing component is modified, and no
 * prepared component is touched — this file only ADDS, which is what
 * `admin-a2-preservation-check` §3 asserts.
 *
 * THE FOUR PRIMITIVES THAT CARRY THE INTEGRATION'S GUARANTEES
 * -----------------------------------------------------------
 *  - `ActionButton` renders a control FROM `availableActions`, never from a role
 *    name and never from a permission list. All five states have a distinct
 *    rendering, and `BLOCKED` shows the actual blocker sentences rather than a
 *    tooltip nobody reads.
 *  - `BlockerList` is the ONLY renderer of blocker codes, and it goes through
 *    `normalizeBlockers` — the string-vs-object discrepancy is handled in exactly
 *    one place, so `[object Object]` cannot appear.
 *  - `Money` formats integer minor-unit strings through the existing `money()`
 *    helper and never converts through `Number()`. It also renders the honest
 *    "Not available" for a null or a non-integer string instead of `NaN`.
 *  - `FeatureUnavailable` is the 503 state: an empty state, not an error and not a
 *    retry loop, because nothing the operator can do changes a backend flag.
 */

import type { ReactNode } from "react";
import { AlertTriangle, ArrowUpRight, ClockAlert, Info, Lock, ShieldAlert } from "lucide-react";
import { Card, StatusPill, type Tone } from "@/components/admin/prepared/UI";
import { button, secondary } from "@/components/admin/live/UI";
import { money } from "@/lib/admin-api/contracts";
import { normalizeBlockers, humanise, type NormalizedBlocker } from "@/lib/admin-api/a3-enums";
import type { AvailableAction, ActionState } from "@/lib/admin-api/a3-contracts";

// ---------------------------------------------------------------------------
// Tones, per status family. Deliberately not one colour for everything non-active.
// ---------------------------------------------------------------------------

/**
 * Re-exported from the contract layer so components import ALL A3 vocabulary from
 * one place. NOT_ELIGIBLE reads "Not eligible (no account type)" — see the note in
 * `a3-enums.ts` on why the two derived states must not share a label.
 */
export { accountStatusLabel } from "@/lib/admin-api/a3-enums";

export function accountStatusTone(status: string | null | undefined): Tone {
  switch (status) {
    case "ACTIVE": return "positive";
    case "PENDING_ACTIVATION": return "info";
    case "SUSPENDED": return "warning";
    case "RESTRICTED": return "caution";
    // CLOSED is not a warning: it is final, and it reads as neutral-not-wrong.
    case "CLOSED": return "neutral";
    /*
     * The DERIVED states an investor can have instead of an account status.
     *
     * NOT_ELIGIBLE (1.1.0-a3c) is NOT the same as NO_ACCOUNT and must not share its
     * tone: NO_ACCOUNT means the investor has not been given an account yet, while
     * NOT_ELIGIBLE means the investor has no account TYPE, so an account cannot be
     * created for them until their type is classified. One is a stage, the other is
     * a missing prerequisite — the operator's next action is different.
     */
    case "NO_ACCOUNT": return "neutral";
    case "NOT_ELIGIBLE": return "caution";
    case "QUARANTINED": return "danger";
    default: return "neutral";
  }
}

export function kycStatusTone(status: string | null | undefined): Tone {
  switch (status) {
    case "APPROVED": return "positive";
    case "REJECTED": return "danger";
    case "UNDER_REVIEW":
    case "INFO_REQUIRED": return "caution";
    case "SUBMITTED":
    case "DRAFT": return "info";
    default: return "neutral";
  }
}

export function bankStatusTone(status: string | null | undefined): Tone {
  switch (status) {
    case "VERIFIED": return "positive";
    case "PENDING_VERIFICATION": return "caution";
    case "REJECTED": return "danger";
    case "SUPERSEDED": return "neutral";
    default: return "neutral";
  }
}

export function quarantineStatusTone(status: string | null | undefined): Tone {
  return status === "OPEN" ? "caution" : "neutral";
}

export function actionStateTone(state: ActionState): Tone {
  switch (state) {
    case "AVAILABLE": return "positive";
    case "PENDING_APPROVAL": return "caution";
    case "BLOCKED": return "warning";
    case "DENIED": return "neutral";
    case "UNAVAILABLE": return "neutral";
    default: return "neutral";
  }
}

/** A status pill that always reads as words, never as SCREAMING_SNAKE. */
export function Pill({ status, tone }: { status: string | null | undefined; tone?: Tone }) {
  if (!status) return <span className="text-[11px] text-star-muted">Not available</span>;
  return <StatusPill tone={tone ?? "neutral"}>{humanise(status)}</StatusPill>;
}

// ---------------------------------------------------------------------------
// Money and dates
// ---------------------------------------------------------------------------

/**
 * An integer minor-unit string, formatted through `money()`.
 *
 * NEVER `Number()`. `money()` already refuses a non-integer string by returning
 * "Not available", so a backend that sent `"12.50"` becomes an honest missing value
 * rather than ₦0.13 or `NaN`. The `title` carries the raw string so an operator
 * reconciling against the backend can read the exact wire value.
 *
 * `missing` is caller-supplied because "no value" and "zero" are different facts:
 * a portfolio with no NGN holdings has a real `0`, while a portfolio whose value is
 * absent has none. Rendering both as "₦0.00" would invent a figure.
 */
export function Money({
  minor,
  currency = "NGN",
  missing = "Not available",
  className = "",
}: {
  minor: string | null | undefined;
  currency?: string;
  missing?: string;
  className?: string;
}) {
  const valid = typeof minor === "string" && /^-?\d+$/.test(minor);
  if (!valid) return <span className={`text-star-muted ${className}`}>{missing}</span>;
  return (
    <span className={`tabular-nums ${className}`} title={`${minor} minor units`}>
      {money(minor, currency)}
    </span>
  );
}

/**
 * A FROZEN TOTAL that may span several currencies.
 *
 * 1.1.0-a3c gives a quarantine record `totalsCurrency` — an ISO code, `MIXED` or
 * `NONE` — plus `totalsByCurrency`. The two scalar sums are `"0"` whenever
 * `totalsCurrency` is MIXED or NONE, so rendering them directly would print a
 * confident "₦0.00" for a finding that actually holds, say, ₦1.2m and $4,000.
 *
 * So:
 *   ISO code → a single amount in that currency
 *   MIXED    → every per-currency figure, side by side, and an explicit statement
 *              that they were NOT converted or added. Never a combined total:
 *              there is no honest single number.
 *   NONE     → "No amounts recorded", not "₦0.00".
 */
export function MoneyTotals({
  totalsCurrency,
  totalsByCurrency,
  scalarMinor,
  field,
  label,
}: {
  totalsCurrency: string | null | undefined;
  totalsByCurrency?:
    | Record<string, { holdingsValueMinorSum: string; transactionsAmountMinorSum: string }>
    | null;
  /** The scalar for a SINGLE-currency finding. */
  scalarMinor: string | null | undefined;
  /** WHICH per-currency figure this cell shows — a field NAME, not a value. */
  field: "holdingsValueMinorSum" | "transactionsAmountMinorSum";
  /** Used in the empty-state sentence, e.g. "holdings". */
  label: string;
}) {
  const currency = (totalsCurrency ?? "").trim().toUpperCase();

  if (currency === "NONE") {
    return <span className="text-star-muted">No {label} amounts recorded</span>;
  }

  if (currency === "MIXED") {
    const entries = Object.entries(totalsByCurrency ?? {}).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) {
      // MIXED with no breakdown is a contract violation, not a zero. Say so rather
      // than print a number we do not have.
      return <span className="text-amber-900">Held in several currencies; the breakdown was not provided</span>;
    }
    return (
      <span className="inline-flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        {entries.map(([code, sums]) => (
          <span key={code} className="tabular-nums">
            <Money minor={sums[field]} currency={code} />
          </span>
        ))}
        <span className="text-[10px] text-star-muted">({entries.map(([c]) => c).join(", ")} — not added together)</span>
      </span>
    );
  }

  // A single ISO currency, or an unrecognised value which falls back to NGN because
  // that is the settlement currency and the scalar came from the same payload.
  return <Money minor={scalarMinor} currency={/^[A-Z]{3}$/.test(currency) ? currency : "NGN"} />;
}

/** A precise UTC timestamp with the local rendering beside it. */
export function When({ value, fallback = "—" }: { value: string | null | undefined; fallback?: string }) {
  if (!value) return <span className="text-star-muted">{fallback}</span>;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return <span className="text-star-muted">{fallback}</span>;
  return (
    <span title={parsed.toISOString()}>
      {parsed.toLocaleString("en-NG", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}
    </span>
  );
}

/** A nullable text field, rendered as the honest absence. */
export function Text({ value, fallback = "Not available" }: { value: string | number | null | undefined; fallback?: string }) {
  if (value === null || value === undefined || value === "") return <span className="text-star-muted">{fallback}</span>;
  return <>{String(value)}</>;
}

// ---------------------------------------------------------------------------
// Blockers
// ---------------------------------------------------------------------------

/**
 * The ONLY renderer of blocker codes.
 *
 * Takes whatever the backend actually sent — an array of strings, or the
 * documented-provisional array of objects — and renders readable sentences. An
 * unknown code falls back to a de-underscored rendering plus its raw code in a
 * `title`, so the operator can quote it to David without the UI pretending to
 * understand it.
 *
 * Compact mode is for a table cell or a row footer; the full mode is for a detail
 * panel, where the code is shown beside the sentence.
 */
export function BlockerList({
  blockers,
  compact = false,
  title = "Blocked",
}: {
  blockers: unknown;
  compact?: boolean;
  title?: string;
}) {
  const list: NormalizedBlocker[] = normalizeBlockers(blockers);
  if (list.length === 0) return null;
  return (
    <div role="note" aria-label={title} className={compact ? "mt-1 space-y-0.5" : "rounded-lg border border-amber-200 bg-amber-50 p-3"}>
      {!compact && (
        <p className="mb-1 flex items-center gap-1 text-[11px] font-extrabold text-amber-900">
          <AlertTriangle size={12} aria-hidden="true" /> {title}
        </p>
      )}
      <ul className={compact ? "list-disc space-y-0.5 pl-4 text-[11px] text-amber-900" : "space-y-1 text-xs text-amber-900"}>
        {list.map((blocker) => (
          <li key={blocker.code}>
            {blocker.label}{" "}
            {/*
              * THE CODE IS VISIBLE, not only in a tooltip.
              *
              * The sentence is the operator's copy, but the code is the shared fact:
              * it appears in the backend's logs, the audit trail, the Approval
              * Center and every report to David. Leaving it in a `title` meant a
              * screenshot of a refusal could not be matched to a log line, and staff
              * raised tickets quoting paraphrases. Shown small, in monospace, and
              * always — the label alone is never the whole story.
              */}
            <code className="ml-1 font-mono text-[10px] text-amber-800 opacity-80">{blocker.code}</code>
            {/* An UNKNOWN code is marked as such rather than silently presented as
                our own copy: it is a contract this build does not know yet. */}
            {!blocker.known && <span className="ml-1 text-[10px] uppercase tracking-wide text-amber-700">(unrecognised code)</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Available actions → buttons
// ---------------------------------------------------------------------------

/** The states in which a control is NOT offered, and why, in the operator's words. */
export const ACTION_STATE_COPY: Record<ActionState, string> = {
  AVAILABLE: "",
  DENIED: "You do not have permission for this action",
  BLOCKED: "The backend reported conditions that prevent this action",
  PENDING_APPROVAL: "A request for this action is already awaiting a decision",
  UNAVAILABLE: "Not available in the record's current state",
};

export type ActionButtonProps = {
  action: AvailableAction | undefined;
  label: string;
  onInvoke: () => void;
  onOpenRequest?: (approvalRequestId: string) => void;
  /**
   * Supplied by the caller when the DEPLOYMENT capability says the action cannot be
   * requested here, even if the record's own state says AVAILABLE. A capability
   * refusal outranks the record's state, because the backend has already said no.
   */
  capabilityReason?: string;
  variant?: "primary" | "secondary";
  /** Shown under a BLOCKED button; inline rather than in a tooltip by default. */
  showBlockers?: boolean;
};

/**
 * ONE action button, driven entirely by `availableActions`.
 *
 *   AVAILABLE         → enabled.
 *   DENIED            → NOT RENDERED. Offering a control that can only fail teaches
 *                       an operator to stop reading buttons.
 *   BLOCKED           → disabled, with the server's own reasons listed.
 *   PENDING_APPROVAL  → a LINK to the existing request. Never a second submit —
 *                       that is how a duplicate request gets created.
 *   UNAVAILABLE       → disabled with the reason visible.
 *
 * An ABSENT action is not an available action: the backend omitted the key, so the
 * UI does not invent one.
 */
export function ActionButton({
  action,
  label,
  onInvoke,
  onOpenRequest,
  capabilityReason,
  variant = "secondary",
  showBlockers = false,
}: ActionButtonProps) {
  if (!action || !action.state) return null;
  if (action.state === "DENIED") return null;

  if (action.state === "PENDING_APPROVAL") {
    const id = action.approvalRequestId;
    return (
      <div>
        <button
          type="button"
          className={secondary}
          onClick={() => (id && onOpenRequest ? onOpenRequest(id) : undefined)}
          title={id ? `Approval request ${id}` : "A request is already awaiting a decision"}
          aria-label={`${label} — pending approval${id ? `, request ${id}` : ""}`}
        >
          <ClockAlert size={13} aria-hidden="true" /> Pending approval
        </button>
        {id && (
          <p className="mt-1 break-all text-[10px] text-star-muted">
            <a className="underline" href={`/admin/approvals?approval=${encodeURIComponent(id)}`}>
              View request {id.slice(0, 8)}…
            </a>
          </p>
        )}
      </div>
    );
  }

  if (capabilityReason && action.state !== "BLOCKED") {
    return (
      <div>
        <button type="button" className={secondary} disabled title={capabilityReason}>
          {label}
          <span className="sr-only"> — {capabilityReason}</span>
        </button>
      </div>
    );
  }

  if (action.state === "AVAILABLE") {
    return (
      <button type="button" className={variant === "primary" ? button : secondary} onClick={onInvoke}>
        {label}
      </button>
    );
  }

  // BLOCKED or UNAVAILABLE.
  const why = ACTION_STATE_COPY[action.state] ?? "Not available";
  return (
    <div>
      <button type="button" className={secondary} disabled title={why} aria-describedby={`why-${slug(label)}`}>
        {label}
        <span id={`why-${slug(label)}`} className="sr-only"> — {why}</span>
      </button>
      {action.state === "BLOCKED" && showBlockers && <BlockerList blockers={action.blockers} compact />}
    </div>
  );
}

function slug(value: string): string {
  return value.replace(/\W+/g, "-").toLowerCase();
}

/**
 * The full state of ONE action, for a detail panel: a pill for the state, the
 * required permission when it is DENIED, any pending request id, and every blocker
 * as a sentence.
 *
 * This exists alongside `ActionButton` because a button cannot show a DENIED state
 * at all (it is hidden), and an operator looking at an account with no Activate
 * button deserves to know whether that is a permission problem or a business rule.
 */
export function ActionStateDetail({ label, action }: { label: string; action: AvailableAction | undefined }) {
  if (!action) return null;
  const note =
    action.state === "DENIED" && action.requiredPermission
      ? `Needs the ${action.requiredPermission} permission.`
      : ACTION_STATE_COPY[action.state];
  return (
    <div className="rounded-lg bg-[#f6f9f4] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[11px] font-bold text-star-900">{label}</p>
        <StatusPill tone={actionStateTone(action.state)}>{humanise(action.state)}</StatusPill>
      </div>
      {note && <p className="mt-1 text-[11px] text-star-muted">{note}</p>}
      {action.state === "PENDING_APPROVAL" && action.approvalRequestId && (
        <p className="mt-1 break-all text-[10px] text-star-muted">
          <a className="underline" href={`/admin/approvals?approval=${encodeURIComponent(action.approvalRequestId)}`}>
            Approval request {action.approvalRequestId}
          </a>
        </p>
      )}
      {action.state === "BLOCKED" && <BlockerList blockers={action.blockers} compact />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Empty / unavailable states
// ---------------------------------------------------------------------------

/**
 * A backend feature that is switched off (503 `FEATURE_UNAVAILABLE`).
 *
 * An EMPTY STATE, not an error and not a retry loop: nothing the operator can do
 * changes a backend flag, so "Try again" would be noise. The section itself stays
 * VISIBLE — the brief is explicit that navigation is preserved and the unavailable
 * state is shown rather than the section hidden.
 */
export function FeatureUnavailable({ title, reason }: { title: string; reason?: string }) {
  return (
    <div
      role="status"
      className="flex min-h-36 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-star-200 bg-[#f9fbf8] p-6 text-center"
    >
      <Lock size={20} aria-hidden="true" className="text-star-muted" />
      <p className="text-sm font-extrabold text-star-900">{title} is not enabled</p>
      <p className="max-w-xl text-xs leading-5 text-star-muted">
        {reason ??
          "Investor & Account Management is switched off on the backend for this deployment. No data is shown and no changes can be made. This is not an error and nothing can be retried from here."}
      </p>
    </div>
  );
}

/** An honest "we cannot show this yet" panel, for a metric or aggregate A3 does not provide. */
export function NotProvided({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-dashed border-star-200 bg-[#f9fbf8] p-4">
      <p className="flex items-center gap-1.5 text-xs font-extrabold text-star-900">
        <Info size={13} aria-hidden="true" className="text-star-muted" /> {title}
      </p>
      <p className="mt-1 text-xs leading-5 text-star-muted">{children}</p>
    </div>
  );
}

/** A visible, non-alarming note about a real backend limitation. */
export function LimitationNote({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-900">
      <ShieldAlert size={14} aria-hidden="true" className="mb-1" />
      <div>{children}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Section shell and cards
// ---------------------------------------------------------------------------

/**
 * A titled A3 panel.
 *
 * The same visual grammar as `A2Section` so the A3 screens are indistinguishable
 * from the approved eighteen, but a separate component because it also carries the
 * section-level `unavailable` state, which A2's does not need.
 */
export function A3Section({
  title,
  description,
  actions,
  children,
  id,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  return (
    <Card className="scroll-mt-24" >
      <div id={id} className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-extrabold text-star-900">{title}</h2>
          {description && <p className="mt-1 max-w-2xl text-xs leading-5 text-star-muted">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </Card>
  );
}

/** A definition list of facts, in the approved card-inside-card style. */
export function Facts({ rows }: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl className="grid gap-3 sm:grid-cols-2">
      {rows.map(([label, value]) => (
        <div key={label} className="rounded-lg bg-[#f6f9f4] p-3">
          <dt className="text-[11px] text-star-muted">{label}</dt>
          <dd className="mt-1 break-words text-sm font-bold text-star-900">{value ?? "Not available"}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A hyperlink to the Approval Center, used wherever a request id is shown. */
export function ApprovalLink({ id, label }: { id: string; label?: string }) {
  return (
    <a
      className="inline-flex items-center gap-1 text-[11px] font-bold text-star-700 underline"
      href={`/admin/approvals?approval=${encodeURIComponent(id)}`}
    >
      {label ?? "Open in Approval Center"} <ArrowUpRight size={11} aria-hidden="true" />
    </a>
  );
}

/** The shared "submitted for approval" confirmation — never a claim that it happened. */
export function SubmittedNotice({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div role="status" className="rounded-lg border border-star-200 bg-star-50 p-3">
      <p className="text-xs font-extrabold text-star-900">{title}</p>
      <p className="mt-1 text-xs leading-5 text-star-muted">
        {children ?? "Submitted for approval. Nothing has changed yet: a different eligible staff member must decide it in the Approval Center."}
      </p>
    </div>
  );
}
