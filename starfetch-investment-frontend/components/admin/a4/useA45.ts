"use client";

/**
 * A4/A5 DATA HOOKS — reads that discard stale responses, and a mutation hook that cannot
 * double-submit.
 *
 * These mirror `components/admin/a3/useA3.ts` deliberately: the same `{ key, status, value,
 * error }` shape, the same request-key trick for discarding an older in-flight response, and
 * the same refusal to treat a mutation's own response body as the new state.
 *
 * THE THREE PROPERTIES THAT MATTER
 * --------------------------------
 *  1. **A filter change starts a NEW request and ignores the old one.** `useA45List` keys on
 *     the serialised query, so a slow response for "page 1, status BOOKED" cannot overwrite
 *     the table showing "page 2, status DRAFT". Without the key, a fast operator sees the
 *     wrong rows under the right heading — the worst possible failure mode for a financial
 *     table, because the rows look plausible.
 *
 *  2. **A mutation freezes its body and its key.** `useA45Mutation` takes the exact body text
 *     at the moment the operator confirms, mints one idempotency key, and reuses that key for
 *     a retry of the SAME bytes only. An unresolved transaction draft survives list refresh
 *     and must match the complete reviewed intent following a document reload.
 *
 *  3. **A stale version is a dead end, not a retry.** §3: "no auto-resubmission after stale
 *     state." A 409/428 leaves the phase at `stale` with the new version, and the UI must
 *     refresh deliberately. Nothing here retries.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  readA45One,
  readA45Page,
  readA45NestedPage,
  submitA45Mutation,
  isStaleVersion,
  currentVersionFrom,
} from "@/lib/admin-api/a45-client";
import { a3ErrorView } from "@/lib/admin-api/a3-client";
import { Intent45, reserveDraft45, type Write45 } from "@/lib/admin-api/a45-intent";
import { A2ApiError, newIdempotencyKey } from "@/lib/admin-api/a2-client";
import type { A2ErrorView } from "@/lib/admin-api/a2-errors";

type Status = "loading" | "ready" | "error" | "unavailable";

function classify(error: unknown): { status: Status; view: A2ErrorView } {
  const view = a3ErrorView(error);
  // A 503 FEATURE_UNAVAILABLE is a DISABLED PHASE, not a failure: the page shows the
  // "not enabled" state rather than an error with a retry that cannot help.
  return { status: view.code === "FEATURE_UNAVAILABLE" ? "unavailable" : "error", view };
}

/** One A4/A5 resource. */
export function useA45Resource<T>(path: string | null, revision = 0) {
  const [state, setState] = useState<{ key: string; status: Status; value?: T; error?: A2ErrorView }>({
    key: "",
    status: "loading",
  });
  const [refresh, setRefresh] = useState(0);
  const requestKey = `${path ?? ""}#${revision}:${refresh}`;

  useEffect(() => {
    if (!path) {
      setState({ key: requestKey, status: "loading" });
      return;
    }
    const controller = new AbortController();
    setState({ key: requestKey, status: "loading" });
    readA45One<T>(path, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setState({ key: requestKey, status: "ready", value });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if ((error as Error)?.name === "AbortError") return;
        const { status, view } = classify(error);
        setState({ key: requestKey, status, error: view });
      });
    return () => controller.abort();
  }, [path, requestKey]);

  const settled = state.key === requestKey ? state : { key: requestKey, status: "loading" as Status };
  return { ...settled, retry: useCallback(() => setRefresh((n) => n + 1), []) };
}

/**
 * A paged A4/A5 list.
 *
 * `query` is serialised into the request key, so changing a filter starts a new request and
 * discards any older in-flight response. Empty values are dropped by the client, so
 * `{ status: "" }` is the same request as `{}` — which matters because a blank filter must not
 * become a literal empty-string filter the backend rejects.
 */
export function useA45List<T>(
  path: string | null,
  query: Record<string, string | number | undefined>,
  revision = 0,
) {
  const serialised = useMemo(
    () => JSON.stringify(Object.entries(query).filter(([, v]) => v !== undefined && v !== "")),
    [query],
  );
  const [state, setState] = useState<{
    key: string;
    status: Status;
    items?: T[];
    meta?: { page: number; pageSize: number; total: number; totalPages: number };
    error?: A2ErrorView;
  }>({ key: "", status: "loading" });
  const [refresh, setRefresh] = useState(0);
  const requestKey = `${path ?? ""}?${serialised}#${revision}:${refresh}`;

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setState({ key: requestKey, status: "loading" });
    const parsed = JSON.parse(serialised) as Array<[string, string | number]>;
    const effective = Object.fromEntries(parsed);
    readA45Page<T>(path, effective, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setState({ key: requestKey, status: "ready", items: result.items, meta: result.meta });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if ((error as Error)?.name === "AbortError") return;
        const { status, view } = classify(error);
        setState({ key: requestKey, status, error: view });
      });
    return () => controller.abort();
  }, [path, requestKey, serialised]);

  const settled = state.key === requestKey ? state : { key: requestKey, status: "loading" as Status };
  return { ...settled, retry: useCallback(() => setRefresh((n) => n + 1), []) };
}

/**
 * A nested page read, for `GET /finance/statements/{statementId}` whose lines live inside the
 * detail object.
 */
export function useA45NestedPage<D, T>(
  path: string | null,
  query: Record<string, string | number | undefined>,
  extract: (detail: D) => unknown,
  revision = 0,
) {
  const serialised = useMemo(
    () => JSON.stringify(Object.entries(query).filter(([, v]) => v !== undefined && v !== "")),
    [query],
  );
  const [state, setState] = useState<{
    key: string;
    status: Status;
    detail?: D;
    items?: T[];
    meta?: { page: number; pageSize: number; total: number; totalPages: number };
    error?: A2ErrorView;
  }>({ key: "", status: "loading" });
  const [refresh, setRefresh] = useState(0);
  const requestKey = `${path ?? ""}?${serialised}#${revision}:${refresh}`;

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setState({ key: requestKey, status: "loading" });
    const parsed = Object.fromEntries(JSON.parse(serialised) as Array<[string, string | number]>);
    readA45NestedPage<D, T>(path, parsed, extract, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          setState({
            key: requestKey,
            status: "ready",
            detail: result.detail,
            items: result.items,
            meta: result.meta,
          });
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if ((error as Error)?.name === "AbortError") return;
        const { status, view } = classify(error);
        setState({ key: requestKey, status, error: view });
      });
    return () => controller.abort();
    // `extract` is intentionally excluded: it is a stable module-level function at every call
    // site, and including it would re-run the effect on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, requestKey, serialised]);

  const settled = state.key === requestKey ? state : { key: requestKey, status: "loading" as Status };
  return { ...settled, retry: useCallback(() => setRefresh((n) => n + 1), []) };
}

// ---------------------------------------------------------------------------
// The mutation
// ---------------------------------------------------------------------------

export type MutationPhase45 = "idle" | "submitting" | "filed" | "applied" | "uncertain" | "stale" | "failed";

export type MutationState45 = {
  phase: MutationPhase45;
  error?: A2ErrorView;
  /** The approval request a 202 filed. */
  approvalRequestId?: string | null;
  /** The version the backend says is now current, after a 409/428. */
  currentVersion?: number | null;
  recoveryNotice?: string;
};

/**
 * A single A4/A5 mutation.
 *
 * Call `submit` with the EXACT body text and the step-up token the dialog returned. The hook
 * does not serialise, does not add fields and does not retry.
 *
 * The synchronous lock also covers the asynchronous digest before the request.
 * A document reload requires explicit review and a separate retry click.
 */
export function useA45Mutation() {
  const [state, setState] = useState<MutationState45>({ phase: "idle" });
  const guard = useRef(new Intent45());
  const submitting = useRef(false);
  const reset = useCallback(() => {
    if (submitting.current || state.phase === "uncertain") return;
    guard.current = new Intent45();
    setState({ phase: "idle" });
  }, [state.phase]);
  const submit = useCallback(async (intent: Write45, stepUpToken: string, retry: boolean) => {
    if (submitting.current) return;
    submitting.current = true;
    try {
      let draft: Awaited<ReturnType<typeof reserveDraft45>> = null;
      if (intent.operation === "transactionPrepare") {
        setState({ phase: "submitting" });
        try {
          draft = await reserveDraft45(intent, retry, window.sessionStorage, newIdempotencyKey);
        } catch {
          setState({
            phase: retry ? "uncertain" : "failed",
            recoveryNotice:
              "Draft recovery is unavailable. Check the transaction list before continuing. No request was sent.",
          });
          return;
        }
        if (!draft) {
          setState({
            phase: retry ? "uncertain" : "failed",
            recoveryNotice:
              "Another draft in this tab has an unknown outcome. Check the transaction list and re-enter the original details to recover it. No request was sent.",
          });
          return;
        }
      }
      const idempotencyKey = guard.current.begin(intent, retry, () => draft?.key ?? newIdempotencyKey());
      if (!idempotencyKey || (draft && idempotencyKey !== draft.key)) {
        if (draft)
          setState({ phase: "uncertain", recoveryNotice: "Check the existing draft. No request was sent." });
        return;
      }
      if (draft?.restored && !retry) {
        guard.current.finish("unknown");
        setState({ phase: "uncertain" });
        return;
      }
      setState({ phase: "submitting" });
      try {
        const result = await submitA45Mutation<{ id?: string; makerStaffId?: string; verifiedByStaffId?: string; approvalRequestId?: string; requestPayloadHash?: string }>({
          ...intent,
          stepUpToken,
          idempotencyKey,
        });
        if (result.status === 202 && (!result.data.id || result.data.makerStaffId !== intent.actor))
          throw new Error("Unconfirmed receipt");
        if(intent.operation === "moneyFlowVerify"){
          const body=JSON.parse(intent.bodyText) as {approvalRequestId?:unknown;requestPayloadHash?:unknown};
          if(result.data.verifiedByStaffId!==intent.actor || result.data.approvalRequestId!==body.approvalRequestId || result.data.requestPayloadHash!==body.requestPayloadHash)throw new Error("Unconfirmed verification receipt");
        }
        draft?.release();
        guard.current.finish("done");
        setState({ phase: result.status === 202 ? "filed" : "applied", approvalRequestId: result.data.id });
      } catch (error) {
        const view = a3ErrorView(error);
        const status = error instanceof A2ApiError ? error.status : 0;
        const stale = status === 428 || isStaleVersion(view);
        const unknown =
          !stale &&
          (status === 0 ||
            (status >= 500 && view.code !== "FEATURE_UNAVAILABLE") ||
            view.code === "NETWORK_ERROR" ||
            view.code === "UPSTREAM_UNREACHABLE");
        // A refused retry cannot prove the first attempt was never accepted.
        if (!unknown && !retry) draft?.release();
        const patchUnknown = unknown && intent.operation === "productDraftUpdate";
        const unresolved = !patchUnknown && (unknown || (retry && !!draft));
        guard.current.finish(unresolved ? "unknown" : stale || patchUnknown ? "stale" : "denied");
        setState({
          phase: unresolved ? "uncertain" : stale || patchUnknown ? "stale" : "failed",
          error: view,
          currentVersion: currentVersionFrom(view),
        });
      }
    } finally {
      submitting.current = false;
    }
  }, []);
  return { ...state, submit, reset };
}

export function useA45Search(minLength: number, delayMs = 300) {
  const [raw, setRaw] = useState("");
  const [settled, setSettled] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSettled(raw.trim()), delayMs);
    return () => clearTimeout(timer);
  }, [raw, delayMs]);
  const effective = settled.length >= minLength ? settled : "";
  return { raw, setRaw, value: effective, pending: raw.trim() !== settled };
}
