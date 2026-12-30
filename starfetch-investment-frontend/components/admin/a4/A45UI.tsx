"use client";

/**
 * A4/A5 UI PRIMITIVES — the vocabulary the Products, Investments, Maturities,
 * Transactions and Finance sections share.
 *
 * Everything here composes the SAME primitives A1/A2/A3 use (`components/admin/prepared/UI`
 * and `components/admin/live/UI`) and the existing `star` palette. No new colour, radius,
 * shadow or spacing value is introduced, and no existing component is modified — this file
 * only ADDS, which is what the preservation gate asserts.
 *
 * WHY THIS FILE EXISTS RATHER THAN REUSING `A3UI.tsx` DIRECTLY
 * ------------------------------------------------------------
 * Most of the vocabulary IS shared, and this module re-exports it rather than forking it, so
 * there is one `Pill`, one `Money`, one `BlockerList`. What A4/A5 genuinely add is a small
 * number of things A3 never needed:
 *
 *  - `MoneyOrZero` — the null-vs-zero distinction, which A3 handled inside `MoneyTotals` for
 *    a MIXED-currency case and which A4/A5 need for EVERY nullable amount (expected return,
 *    payable, current value). Contract §4: "null means unavailable, never zero."
 *  - `ConversionCaveat` — the explicit "these were not added together" statement, needed
 *    because a finance summary is per-currency by contract and a combined figure would be a
 *    fabricated number.
 *  - `LifecycleRail` — a status indicator that shows what a status does NOT yet mean, which
 *    is the whole point of the APPROVED/FUNDED/BOOKED and
 *    APPROVED/SETTLED/POSTED distinctions.
 *  - `EvidenceField` — the settlement-reference input, which is the only place in the whole
 *    console where an operator types evidence and therefore the one place that must state
 *    what is forbidden.
 *  - `PhaseUnavailable` — the 503 state for an independent gate, distinct from a failure.
 *
 * THE PRIMITIVE THAT CARRIES THE SECURITY INVARIANT IS STILL `ActionButton`
 * ------------------------------------------------------------------------
 * A4/A5 actions render through the A3 `ActionButton`, driven by `availableActions[].state`
 * from the server. No component in this phase derives authority from a role name or from a
 * permission list, and none of them can enable a control the backend marked DENIED, BLOCKED,
 * PENDING_APPROVAL or UNAVAILABLE.
 */

import { A3Section } from "@/components/admin/a3/A3UI";
export function Section(props: React.ComponentProps<typeof A3Section>) {
  return (
    <div className="min-w-0 max-w-full [overflow-wrap:anywhere]">
      <A3Section {...props} />
    </div>
  );
}
import type { ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRightLeft,
  Ban,
  CheckCircle2,
  CircleDot,
  FileQuestion,
  Info,
  Lock,
} from "lucide-react";
import { Card, StatusPill, type Tone } from "@/components/admin/prepared/UI";
import { secondary } from "@/components/admin/live/UI";
import { formatMinor, formatBasisPoints, formatBusinessDate, formatInstant } from "@/lib/admin-api/a45-money";
import {
  blockerLabel,
  statusLabel,
  type Tone as LabelTone,
  ACTION_STATE_COPY_45,
} from "@/lib/admin-api/a45-enums";
import type { ActionState } from "@/lib/admin-api/a45-contracts";

// Re-export the shared vocabulary so an A4/A5 page imports from one place and cannot drift.
export {
  Pill,
  Money,
  MoneyTotals,
  When,
  Text,
  Facts,
  SubmittedNotice,
  ApprovalLink,
} from "@/components/admin/a3/A3UI";
export { ActionButton, ActionStateDetail } from "@/components/admin/a3/A3UI";

// ---------------------------------------------------------------------------
// The null-vs-zero distinction
// ---------------------------------------------------------------------------

/**
 * An amount that may legitimately be ABSENT.
 *
 * `null` renders as "Not available" — never ₦0.00 (contract §4) — because a zero and an
 * unmeasured value are different facts and an operator acting on the second as if it were
 * the first would be acting on an invented number. The `absent` prop lets a record say what
 * specifically is missing ("No valuation yet", "Not yet settled"), which is more useful than
 * a generic phrase and still honest.
 */
export function MoneyOrZero({
  minor,
  currency = "NGN",
  absent = "Not available",
  className = "",
}: {
  minor: string | null | undefined;
  currency?: string;
  absent?: string;
  className?: string;
}) {
  if (minor === null || minor === undefined) {
    return (
      <span
        className={`text-star-muted ${className}`}
        title="The service has not recorded this value. It is not zero."
      >
        {absent}
      </span>
    );
  }
  const text = formatMinor(minor, currency, absent);
  return (
    <span className={`tabular-nums ${className}`} title={`${minor} minor units in ${currency}`}>
      {text}
    </span>
  );
}

/** A rate in basis points; `null` is "Not available", never 0%. */
export function Rate({ bps, absent = "Not available" }: { bps: number | null | undefined; absent?: string }) {
  const text = formatBasisPoints(bps, absent);
  if (text === absent) return <span className="text-star-muted">{absent}</span>;
  return <span className="tabular-nums">{text}</span>;
}

/**
 * A multi-currency total, rendered PER CURRENCY with an explicit non-conversion caveat.
 *
 * Contract §3: "no mixed-currency sums." A single combined figure across NGN and USD would
 * be a fabricated number dressed as a total, so this renders one line per currency and says
 * plainly that they were not added.
 */
export function CurrencyBreakdown({
  totals,
  rows,
  emptyText = "No posted amounts recorded",
}: {
  /** The simple shape: one figure per currency. */
  totals?: Array<{ currency: string; totalMinor: string; count?: number }>;
  /**
   * The paired shape: several labelled figures per currency (debits and credits). Used by the
   * finance summary, where collapsing to one figure per currency would hide the balance.
   */
  rows?: Array<{
    currency: string;
    cells: Array<[string, import("react").ReactNode]>;
    note?: string;
  }>;
  emptyText?: string;
}) {
  const entries = rows ?? totals ?? [];
  if (entries.length === 0) return <span className="text-star-muted">{emptyText}</span>;

  if (rows) {
    return (
      <div className="space-y-2">
        {rows.map((row) => (
          <div key={row.currency} className="rounded-md border border-star-line p-3">
            <p className="mb-1 text-xs font-medium text-star-muted">{row.currency}</p>
            <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
              {row.cells.map(([label, node]) => (
                <div key={label} className="flex items-baseline justify-between gap-4">
                  <dt className="text-sm text-star-muted">{label}</dt>
                  <dd className="text-sm font-medium">{node}</dd>
                </div>
              ))}
            </dl>
            {row.note && <p className="mt-1 text-xs text-star-muted">{row.note}</p>}
          </div>
        ))}
        {rows.length > 1 && (
          <p className="text-xs text-star-muted">
            Shown per currency. These amounts were not converted or added together.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-1">
      {(totals ?? []).map((entry) => (
        <div key={entry.currency} className="flex items-baseline justify-between gap-4">
          <span className="text-sm text-star-muted">{entry.currency}</span>
          <MoneyOrZero minor={entry.totalMinor} currency={entry.currency} className="text-sm font-medium" />
        </div>
      ))}
      {(totals ?? []).length > 1 && (
        <p className="text-xs text-star-muted">
          Shown per currency. These amounts were not converted or added together.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Status with an explicit "what this does not mean"
// ---------------------------------------------------------------------------

/**
 * A status pill plus the sentence that prevents a misreading.
 *
 * The two facts it always states are `means` and `notYet`. For a transaction, "Approved —
 * not settled" is the difference between an operator waiting for money and an operator
 * believing it arrived.
 */
export function StatusWithMeaning({
  entry,
  compact = false,
}: {
  entry: { label: string; tone: Tone; means?: string; notYet?: string; explain?: string };
  compact?: boolean;
}) {
  return (
    <div className="space-y-1">
      <StatusPill tone={entry.tone}>{entry.label}</StatusPill>
      {!compact && (
        <div className="space-y-0.5">
          {entry.means && <p className="text-xs text-star-muted">{entry.means}</p>}
          {entry.notYet && <p className="text-xs font-medium text-star-muted">{entry.notYet}</p>}
          {entry.explain && <p className="text-xs text-star-muted">{entry.explain}</p>}
        </div>
      )}
    </div>
  );
}

/**
 * A four/five-step rail for a lifecycle, with the current step marked.
 *
 * Deliberately NOT a progress bar: a lifecycle is not monotonic progress (a record can be
 * REJECTED or REVERSED), and a bar would imply that reaching the end is inevitable. The rail
 * shows the documented order with the current state highlighted and any state that has been
 * passed shown as visited, which is a statement about the contract rather than a promise.
 */
export function LifecycleRail({
  steps,
  current,
  labels,
}: {
  steps: readonly string[];
  current: string | null | undefined;
  labels: Record<string, { label: string }>;
}) {
  const currentIndex = current ? steps.indexOf(current) : -1;
  return (
    <ol className="flex flex-wrap items-center gap-1.5 text-xs" aria-label="Lifecycle">
      {steps.map((step, index) => {
        const visited = currentIndex >= 0 && index < currentIndex;
        const active = index === currentIndex;
        return (
          <li key={step} className="flex items-center gap-1.5">
            <span
              className={[
                "rounded-full px-2 py-0.5 border",
                active
                  ? "border-star-accent bg-star-accent/10 font-medium text-star-ink"
                  : visited
                    ? "border-star-line text-star-muted"
                    : "border-dashed border-star-line text-star-muted opacity-60",
              ].join(" ")}
              aria-current={active ? "step" : undefined}
            >
              {labels[step]?.label ?? step}
            </span>
            {index < steps.length - 1 && (
              <span aria-hidden className="text-star-muted">
                ›
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

// ---------------------------------------------------------------------------
// Blockers
// ---------------------------------------------------------------------------

/**
 * The ONLY renderer of A4/A5 blocker codes.
 *
 * An unrecognised code is rendered as unrecognised AND keeps the action blocked. That is the
 * contract's rule (§4: "Unknown code remains blocked") and it is enforced by construction:
 * this component never maps an unknown code to a friendly sentence, so there is nothing for
 * the UI to accidentally enable on the strength of a guess.
 */
export function BlockerList45({ codes, className = "" }: { codes?: readonly string[]; className?: string }) {
  if (!codes || codes.length === 0) return null;
  return (
    <ul className={`space-y-1 ${className}`}>
      {codes.map((code) => {
        const { label, understood } = blockerLabel(code);
        return (
          <li key={code} className="flex gap-2 text-xs">
            {understood ? (
              <Ban className="mt-0.5 h-3.5 w-3.5 shrink-0 text-star-danger" aria-hidden />
            ) : (
              <FileQuestion className="mt-0.5 h-3.5 w-3.5 shrink-0 text-star-danger" aria-hidden />
            )}
            <span className={understood ? "text-star-ink" : "font-medium text-star-danger"}>
              {label}
              {!understood && <span className="ml-1 text-star-muted">({code})</span>}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** The five action states, as a compact legend so an operator can decode a table. */
export function ActionStateLegend() {
  const states: ActionState[] = ["AVAILABLE", "PENDING_APPROVAL", "BLOCKED", "DENIED", "UNAVAILABLE"];
  return (
    <dl className="grid gap-2 text-xs sm:grid-cols-2">
      {states.map((state) => {
        const copy = ACTION_STATE_COPY_45[state];
        return (
          <div key={state} className="flex gap-2">
            <dt className="w-32 shrink-0 font-medium text-star-ink">{copy.label}</dt>
            <dd className="text-star-muted">{copy.explain}</dd>
          </div>
        );
      })}
    </dl>
  );
}

// ---------------------------------------------------------------------------
// Phase availability
// ---------------------------------------------------------------------------

/**
 * The 503 state for an independently gated phase.
 *
 * Contract §6: the two flags are separate and both default OFF. This is NOT an error state
 * and offers no retry, because nothing the operator can do changes a deployment flag. It also
 * deliberately does not render an empty table: "no transactions" and "transactions are not
 * enabled" are different facts and confusing them would misrepresent the ledger.
 */
export function PhaseUnavailable({ phase, reason }: { phase: "A4" | "A5"; reason?: string }) {
  const title =
    phase === "A4" ? "Products and investments are not enabled" : "Transactions and finance are not enabled";
  return (
    <Card>
      <div className="flex items-start gap-3 p-1">
        <Lock className="mt-0.5 h-5 w-5 shrink-0 text-star-muted" aria-hidden />
        <div className="space-y-2">
          <h3 className="font-medium text-star-ink">{title}</h3>
          <p className="text-sm text-star-muted">
            {reason ??
              `${phase} is switched off on this deployment. This is a release control, not a fault, and the data is not shown because it has not been requested.`}
          </p>
          <p className="text-xs text-star-muted">
            Enabling {phase} is a separate, reviewed rollout and is not affected by anything on this page.
          </p>
        </div>
      </div>
    </Card>
  );
}

/** A generic honest empty state, distinct from loading and from failure. */
export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 rounded-md border border-dashed border-star-line p-4">
      <CircleDot className="mt-0.5 h-4 w-4 shrink-0 text-star-muted" aria-hidden />
      <div className="space-y-1">
        <p className="text-sm font-medium text-star-ink">{title}</p>
        {children && <div className="text-xs text-star-muted">{children}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Evidence input
// ---------------------------------------------------------------------------

/**
 * The settlement-evidence reference field.
 *
 * This is the ONE place an operator types evidence, so it states the rules rather than
 * letting the backend refuse them later:
 *   - a bare number is refused (it is not a reference and leaves no audit trail);
 *   - the value is never persisted client-side, never put in a URL and never logged;
 *   - a MASKED reference is what the record shows afterwards, so the operator knows the full
 *     value will not come back to them.
 *
 * It is a controlled input with no `name`, no `autoComplete`, and `type="text"` — nothing that
 * would let a browser or a password manager remember it.
 */
export function EvidenceField({
  value,
  onChange,
  required = false,
  id = "a45-evidence",
  hint,
}: {
  value: string;
  onChange: (next: string) => void;
  required?: boolean;
  id?: string;
  hint?: string;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="text-sm font-medium text-star-ink">
        Verified external reference{" "}
        {required ? (
          <span className="text-star-danger">*</span>
        ) : (
          <span className="text-star-muted">(optional)</span>
        )}
      </label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        maxLength={80}
        placeholder="e.g. SYNTH-REF-001"
        className="w-full rounded-md border border-star-line bg-transparent px-3 py-2 text-sm"
        aria-describedby={`${id}-hint`}
      />
      <p id={`${id}-hint`} className="text-xs text-star-muted">
        {hint ??
          "The bank or correspondence reference for the real-world movement. A bare number is not accepted. This console shows a masked form afterwards, never the full reference."}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Independence notice
// ---------------------------------------------------------------------------

/**
 * The maker/checker statement shown BEFORE a request is submitted.
 *
 * Contract §5.4: "No same maker/checker." Stating it up front means an operator does not
 * discover it from a 403 after entering a note — and it makes clear that the console is not
 * refusing on a technicality but enforcing a two-person rule.
 */
export function IndependenceNotice({ checkerPermission }: { checkerPermission?: string | null }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-star-line bg-star-surface/40 p-3">
      <ArrowRightLeft className="mt-0.5 h-4 w-4 shrink-0 text-star-muted" aria-hidden />
      <div className="space-y-1 text-xs text-star-muted">
        <p className="font-medium text-star-ink">This becomes a request for someone else to decide.</p>
        <p>
          You are preparing a maker request. A different authorised person must approve it; you cannot approve
          your own request.
          {checkerPermission ? (
            <>
              {" "}
              The approver needs <span className="font-mono">{checkerPermission}</span>.
            </>
          ) : null}
        </p>
        <p>Submitting it now does not execute anything. It files a request in the Approval Center.</p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** A due/effective business date, formatted WITHOUT timezone arithmetic. */
export function BusinessDate({
  value,
  fallback = "Not available",
}: {
  value: string | null | undefined;
  fallback?: string;
}) {
  const text = formatBusinessDate(value, fallback);
  return text === fallback ? (
    <span className="text-star-muted">{text}</span>
  ) : (
    <time dateTime={text}>{text}</time>
  );
}

/** Display the UTC instant on both touch screens and desktop. */
export function Instant({
  value,
  fallback = "Not available",
}: {
  value: string | null | undefined;
  fallback?: string;
}) {
  const text = formatInstant(value, fallback);
  return text === fallback ? (
    <span className="text-star-muted">{text}</span>
  ) : (
    <time className="[overflow-wrap:anywhere]" dateTime={text}>
      {text}
    </time>
  );
}

/** A resolved status pill for any A4/A5 status table. */
export function StatusFromTable({
  table,
  status,
}: {
  table: Readonly<Record<string, { label: string; tone: LabelTone }>>;
  status: string | null | undefined;
}) {
  const resolved = statusLabel(table, status);
  return <StatusPill tone={resolved.tone as Tone}>{resolved.label}</StatusPill>;
}

/**
 * A load-failure state that is visibly a FAILURE.
 *
 * The A3 work established the rule: never assert only the absence of the unsupported-feature
 * copy — a genuine error must look like an error. This renders the code and a retry.
 */
export function LoadFailure({
  title,
  message,
  onRetry,
}: {
  title: string;
  message?: string;
  onRetry?: () => void;
}) {
  return (
    <div className="flex items-start gap-3 rounded-md border border-star-danger/40 bg-star-danger/5 p-4">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-star-danger" aria-hidden />
      <div className="space-y-2">
        <p className="text-sm font-medium text-star-ink">{title}</p>
        {message && <p className="text-xs text-star-muted">{message}</p>}
        {onRetry && (
          <button type="button" onClick={onRetry} className={secondary}>
            Try again
          </button>
        )}
      </div>
    </div>
  );
}

/** A short, factual note used to disclose a limitation the contract imposes. */
export function Limitation({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-star-line p-3">
      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-star-muted" aria-hidden />
      <p className="text-xs text-star-muted">{children}</p>
    </div>
  );
}

/** A "created / awaiting" info band used after a successful maker request. */
export function RequestFiled({
  approvalRequestId,
  children,
}: {
  approvalRequestId?: string | null;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-star-info/40 bg-star-info/5 p-3">
      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-star-info" aria-hidden />
      <div className="space-y-1 text-xs">
        <p className="font-medium text-star-ink">Request filed. Nothing was executed.</p>
        {children}
        {approvalRequestId && (
          <p className="text-star-muted">
            Approval request <span className="font-mono">{approvalRequestId}</span> is now waiting for an
            backend-authorized decision.
          </p>
        )}
      </div>
    </div>
  );
}

/** A count with an honest "0" vs "not measured" distinction. */
export function Count({
  value,
  absent = "Not available",
}: {
  value: number | null | undefined;
  absent?: string;
}) {
  if (value === null || value === undefined) return <span className="text-star-muted">{absent}</span>;
  return <span className="tabular-nums">{value}</span>;
}
