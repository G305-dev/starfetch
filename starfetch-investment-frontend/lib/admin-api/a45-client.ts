/**
 * A4/A5 CLIENT BOUNDARY — the ONE place the A4/A5 surface talks to the network.
 *
 * Contract §2: "adapt only at a single explicit API boundary." This is that boundary.
 * Read operations reuse the A3 transport. Writes use the shared A2 send function with a
 * closed A4/A5 method and path check, including the single draft PATCH.
 *
 *   1. `serializeA45Body`, which emits keys in the TABLE's declared order rather than the
 *      caller's insertion order. The step-up digest covers the exact bytes, so a retry must
 *      produce the same bytes; ordering by table makes that true regardless of how the form
 *      happened to assemble the object.
 *   2. `A45_PATH`, the only place a browser-facing path is constructed, so a component
 *      cannot invent one.
 *   3. `isPhaseUnavailable`, which recognises the 503 `FEATURE_UNAVAILABLE` that means
 *      "this phase is switched off" and keeps it distinct from a generic failure — the
 *      distinction the UI needs in order to show a truthful disabled state.
 */

import { A2ApiError, readOne, readPage, readA3Page, refetchA3 } from "./a3-client";
import { send } from "./a2-client";
import { a45Operation, a45OperationPath, type A45Operation, type A45PathParam } from "./operations-a45";
import { A45_BODY_FIELDS, validateA45Body } from "./a45-body";
import { matchA4Route, matchA5Route } from "./a45-routes";
import type { PageMeta } from "./contracts";
import type { A2ErrorView } from "./a2-errors";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Build a browser-facing path from a table id.
 *
 * Every page uses this, so a path cannot be typed by hand. `a45OperationPath` substitutes
 * and validates the UUID; `a45Operation` resolves the row so an unknown id throws here
 * rather than becoming a 404 at runtime.
 */
export function A45_PATH(operationId: string, values: Partial<Record<A45PathParam, string>> = {}): string {
  const op = a45Operation(operationId);
  if (!op) throw new Error(`A45_PATH: unknown operation ${operationId}`);
  return a45OperationPath(op, values);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** One A4/A5 resource by path. */
export async function readA45One<T>(path: string, signal?: AbortSignal): Promise<T> {
  return readOne<T>(path, signal);
}

/** One paged A4/A5 list, adapted to the shared `PageMeta`. */
export async function readA45Page<T>(
  path: string,
  query?: Record<string, string | number | undefined>,
  signal?: AbortSignal,
): Promise<{ items: T[]; meta: PageMeta }> {
  return readPage<T>(path, query, signal);
}

/**
 * A paged read for an operation whose page is NESTED inside a detail object.
 *
 * `GET /finance/statements/{statementId}` returns a summary plus `lines: A45Page<T>` (§4:
 * "statement summary + redacted line items (paged via query; no raw file response)"). The
 * shared `readPage` expects the envelope's `data` to BE the page, so this variant reads the
 * whole detail and extracts the nested page, validating its shape rather than assuming it.
 */
export async function readA45NestedPage<D, T>(
  path: string,
  query: Record<string, string | number | undefined>,
  extract: (detail: D) => unknown,
  signal?: AbortSignal,
): Promise<{ detail: D; items: T[]; meta: PageMeta }> {
  const result = await send<D>({ method: "GET", path, query, signal });
  const detail = result.data;
  const nested = readA3Page<T>(extract(detail));
  if (!nested) {
    throw new A2ApiError(502, {
      code: "INVALID_RESPONSE",
      message: "The server's list response did not match the paging contract.",
      kind: "unknown",
    });
  }
  return {
    detail,
    items: nested.items,
    meta: {
      page: nested.page,
      pageSize: nested.pageSize,
      total: nested.total,
      // Derived the same way the shared adapter does, so pagination controls agree.
      totalPages: nested.pageSize > 0 ? Math.max(1, Math.ceil(nested.total / nested.pageSize)) : 1,
    },
  };
}

/** A fresh read of a record after a mutation — never the mutation's own body as state. */
export async function refetchA45<T>(path: string, signal?: AbortSignal): Promise<T> {
  return refetchA3<T>(path, signal);
}

// ---------------------------------------------------------------------------
// Body serialisation
// ---------------------------------------------------------------------------

/**
 * Serialise a mutation body in the TABLE's declared key order.
 *
 * `undefined` values are omitted, so a control the operator did not use does not appear as
 * `null` — which the backend would read as "explicitly cleared", a different instruction.
 *
 * Throws for an operation with no declared body, so a caller cannot post to a read.
 */
export function serializeA45Body(operationId: string, fields: Record<string, unknown>): string {
  const allowed = A45_BODY_FIELDS[operationId];
  if (!allowed) throw new Error(`Operation ${operationId} accepts no body`);
  if (!Array.isArray(allowed) || Object.keys(fields).some((key) => !allowed.includes(key)))
    throw new Error("Undeclared field");
  const ordered: Record<string, unknown> = {};
  for (const key of allowed) {
    const value = fields[key];
    if (value !== undefined) ordered[key] = value;
  }
  return JSON.stringify(ordered);
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

/** A step-up-protected A4/A5 write. Same transport, same guarantees, as A3. */
export async function submitA45Mutation<T>(options: {
  operation: string;
  path: string;
  bodyText: string;
  stepUpToken: string;
  ifMatch: string | null;
  idempotencyKey?: string;
  signal?: AbortSignal;
}): Promise<{ data: T; status: number; requestId?: string; idempotencyKey: string }> {
  const op = a45Operation(options.operation);
  if (!op || op.method === "GET" || !options.idempotencyKey) throw new Error("Unknown write");
  const match = (op.gate === "A4" ? matchA4Route : matchA5Route)(options.path.slice(1).split("/"), op.method);
  if (
    !match.ok ||
    match.operation !== op.id ||
    options.path !== A45_PATH(op.id, match.path) ||
    !validateA45Body(op.id, JSON.parse(options.bodyText)).ok ||
    !!options.stepUpToken !== op.stepUp ||
    !!options.ifMatch !== (op.ifMatch === "required")
  )
    throw new Error("Invalid write");
  const result = await send<T>({ ...options, idempotencyKey: op.idempotency === "required" ? options.idempotencyKey : undefined, ifMatch: options.ifMatch ?? undefined, method: op.method });
  if (result.status !== op.successStatus || !result.requestId)
    throw new A2ApiError(502, {
      code: "INVALID_RESPONSE",
      kind: "unknown",
      message: "Check the record before retrying.",
    });
  return { ...result, idempotencyKey: options.idempotencyKey };
}

// ---------------------------------------------------------------------------
// Error presentation helpers
// ---------------------------------------------------------------------------

/**
 * Is this error the phase being switched off?
 *
 * §6 makes each phase a separate default-off gate. An operator who lands on an A5 page
 * before the flag is set must see "this is not enabled on this deployment", not a generic
 * error — and must NOT see an empty table, which would read as "there is no money".
 */
export function isPhaseUnavailable(error: A2ErrorView | null | undefined): boolean {
  if (!error) return false;
  return error.code === "FEATURE_UNAVAILABLE";
}

/**
 * Is this error an independent-actor refusal?
 *
 * §5.4: "No same maker/checker." The backend answers 403 with an independence code when the
 * same person tries to approve their own request. Recognising it lets the UI explain WHO
 * must act instead of showing a bare "forbidden" that reads like a permissions bug.
 */
export function isIndependenceRefusal(error: A2ErrorView | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "SELF_APPROVAL_FORBIDDEN" || error.code === "INDEPENDENT_ACTOR_REQUIRED") return true;
  const blockers = (error as unknown as { blockers?: string[] }).blockers;
  return Array.isArray(blockers) && blockers.includes("INDEPENDENT_ACTOR_REQUIRED");
}

/** Is this a stale-version conflict that requires a REFRESH before any retry? */
export function isStaleVersion(error: A2ErrorView | null | undefined): boolean {
  if (!error) return false;
  // `currentVersion` is only populated on 409/428 by the shared classifier, so its
  // presence is the reliable signal; the code covers the explicit case.
  return (
    error.code === "PRECONDITION_REQUIRED" ||
    error.code === "RESOURCE_VERSION_STALE" ||
    ["QUOTE_CHANGED", "APPROVAL_ALREADY_PENDING", "CONFLICTING_REQUEST_PENDING"].includes(error.code ?? "") ||
    (Array.isArray((error as {blockers?:unknown}).blockers) && ((error as {blockers:string[]}).blockers).some(code => ["QUOTE_CHANGED", "APPROVAL_ALREADY_PENDING", "CONFLICTING_REQUEST_PENDING"].includes(code))) ||
    typeof error.currentVersion === "number"
  );
}

/** The version the backend says is now current, when it told us. */
export function currentVersionFrom(error: A2ErrorView | null | undefined): number | null {
  if (!error) return null;
  const value = (error as unknown as { currentVersion?: unknown }).currentVersion;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d{1,12}$/.test(value)) return Number(value);
  return null;
}

/** The approval request a maker action produced, when the backend returned one. */
export function approvalRequestIdFrom(error: A2ErrorView | null | undefined): string | null {
  if (!error) return null;
  const value = (error as unknown as { approvalRequestId?: unknown }).approvalRequestId;
  return typeof value === "string" && value.length > 0 && value.length <= 80 ? value : null;
}

export type { A45Operation };
