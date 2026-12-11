"use client";

/**
 * THE A3 BROWSER CLIENT — reads, the paged-list adapter, and the one place an A3
 * mutation is dispatched.
 *
 * It reuses `send`, `newIdempotencyKey`, `startStepUp`, `verifyStepUp` and
 * `A2ApiError` from `a2-client.ts` rather than reimplementing them. That is not
 * brevity for its own sake: the step-up token must never touch storage, the
 * idempotency key must be minted once per intent and reused only for an exact
 * retry, and the URL must never carry a token. Those are properties of the shared
 * client, and a second copy is a second chance to get one of them wrong.
 *
 * WHAT IS NEW HERE
 * ----------------
 *  1. **The paged-list adapter.** A3 lists return `{ items, page, pageSize, total }`;
 *     the existing `list<T>()` helper and every table on the eighteen sections
 *     expect `{ data: T[], meta: PageMeta }`. `adaptA3Page` is the whole of that
 *     translation, in one function, with the contract's own formula:
 *     `totalPages = max(1, ceil(total / pageSize))`.
 *
 *     The `max(1, …)` is not defensive padding: an EMPTY list has `total = 0` and
 *     `ceil(0 / 25) = 0`, so without it every empty state would render "Page 1 of 0"
 *     and the Pager's Next button would compute nonsense.
 *
 *  2. **The nested transaction page is NOT adapted.** `PortfolioDetail.transactions`
 *     is an independent `{items,page,pageSize,total}` whose page belongs to that
 *     sub-list, not to the portfolio list. Flattening it into the outer `PageMeta`
 *     would make the holdings table's pager move the transactions, so it keeps its
 *     own shape and its own state.
 *
 *  3. **The mutation takes an ALREADY-OBTAINED step-up token.** This is the A2
 *     pattern, deliberately: `StepUpDialogA3` performs the two-step governance
 *     re-authentication and hands the token to its caller, which submits
 *     immediately. There is no module-level hook, no stored token and no path from
 *     "cancel" to a mutation — cancelling simply never produces a token.
 *
 *  4. **The body bytes are hashed once and sent unchanged.** `bodyText` is produced
 *     by `serializeA3Body` in the caller, hashed by the dialog's `startStepUp`, and
 *     posted verbatim by `send`. Nothing re-serialises in between.
 */

import { A2ApiError, newIdempotencyKey, send } from "./a2-client";
import type { A2ErrorView } from "./a2-errors";
import type { A3Page } from "./a3-contracts";
import type { PageMeta } from "./contracts";

export { newIdempotencyKey, startStepUp, verifyStepUp, A2ApiError } from "./a2-client";

// ---------------------------------------------------------------------------
// The paged-list adapter
// ---------------------------------------------------------------------------

/**
 * The ONE translation from an A3 page to the existing `PageMeta` contract.
 *
 * Returns the exact envelope every existing table already consumes, so an A3
 * section renders through the shared `Pager` and needs no page type of its own.
 */
export function adaptA3Page<T>(payload: A3Page<T>): { data: T[]; meta: PageMeta } {
  const { items, page, pageSize, total } = payload;
  return {
    data: items,
    meta: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
  };
}

/**
 * Validates the SHAPE of an A3 page before adapting it.
 *
 * A malformed page (a non-array `items`, a non-finite `total`, a `pageSize` of 0
 * that would divide by zero) becomes a clear 502 rather than `NaN` in a pager.
 * `pageSize < 1` is refused for exactly that reason.
 */
export function readA3Page<T>(value: unknown): A3Page<T> | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  if (!Array.isArray(candidate.items)) return null;
  const { page, pageSize, total } = candidate;
  if (typeof page !== "number" || !Number.isInteger(page) || page < 1) return null;
  if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1) return null;
  if (typeof total !== "number" || !Number.isInteger(total) || total < 0) return null;
  return { items: candidate.items as T[], page, pageSize, total };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** A single-resource A3 read. Returns the resource, or throws a classified `A2ApiError`. */
export async function readOne<T>(path: string, signal?: AbortSignal): Promise<T> {
  const result = await send<T>({ method: "GET", path, signal });
  return result.data;
}

/**
 * A paged A3 read, adapted to the shared `PageMeta` contract.
 *
 * Throws `A2ApiError(502, INVALID_RESPONSE)` when the page shape is wrong, so a
 * backend contract change surfaces as a named error rather than a table that
 * renders "NaN records".
 */
export async function readPage<T>(
  path: string,
  query?: Record<string, string | number | undefined>,
  signal?: AbortSignal,
): Promise<{ items: T[]; meta: PageMeta }> {
  const result = await send<unknown>({ method: "GET", path, query, signal });
  const page = readA3Page<T>(result.data);
  if (!page) {
    throw new A2ApiError(502, {
      code: "INVALID_RESPONSE",
      message: "The server's list response did not match the paging contract.",
      kind: "unknown",
    });
  }
  const adapted = adaptA3Page(page);
  return { items: adapted.data, meta: adapted.meta };
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export type A3MutationOptions = {
  /** The concrete browser path, e.g. `/accounts/<uuid>/change-requests`. */
  path: string;
  /** The EXACT body string produced by `serializeA3Body`. Never re-serialised here. */
  bodyText: string;
  /** The token `StepUpDialogA3` just obtained for these exact bytes. */
  stepUpToken: string;
  /** The record's `etag`, VERBATIM — quoted, as the backend emitted it. */
  ifMatch: string | null;
  /**
   * The idempotency key. Minted once when the intent begins and reused only for an
   * exact retry of the SAME bytes; `undefined` mints a fresh one here.
   */
  idempotencyKey?: string;
  signal?: AbortSignal;
};

export type A3MutationResult<T> = {
  data: T;
  /** The HTTP status, so a caller can distinguish 202 (queued) from 200 (applied). */
  status: number;
  requestId?: string;
  idempotencyKey: string;
};

/**
 * Dispatches ONE step-up-protected A3 write.
 *
 * The caller has already collected the code through the dialog; this function posts
 * the unchanged body with the exact headers the operation's table row requires. It
 * does not retry, does not refetch and does not decide what the operator sees next —
 * the component does, because only the component knows what it was displaying.
 */
export async function submitA3Mutation<T>(options: A3MutationOptions): Promise<A3MutationResult<T>> {
  const idempotencyKey = options.idempotencyKey ?? newIdempotencyKey();
  const result = await send<T>({
    method: "POST",
    path: options.path,
    bodyText: options.bodyText,
    stepUpToken: options.stepUpToken,
    // The bank-details change request accepts If-Match optionally; every other A3
    // write requires it. Passing null omits the header, which is correct only for
    // that one operation — and `send` omits a null rather than sending `null`.
    ...(options.ifMatch ? { ifMatch: options.ifMatch } : {}),
    idempotencyKey,
    signal: options.signal,
  });
  return { data: result.data, status: result.status, requestId: result.requestId, idempotencyKey };
}

/**
 * A non-step-up A3 read used after a mutation to REFETCH the record.
 *
 * Named for what it is, so no caller is tempted to treat a mutation's response body
 * as the new state: a 202 means "submitted", and the only truthful source for the
 * record afterwards is a fresh read.
 */
export async function refetchA3<T>(path: string, signal?: AbortSignal): Promise<T> {
  return readOne<T>(path, signal);
}

/** Narrows an unknown throw to a classified view the UI can switch on. */
export function a3ErrorView(error: unknown): A2ErrorView {
  if (error instanceof A2ApiError) return error.view;
  return {
    code: "NETWORK_ERROR",
    message: "The admin service could not be reached.",
    kind: "retry-later",
  };
}
