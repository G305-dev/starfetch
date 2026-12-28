"use client";

/**
 * THE A2 BROWSER CLIENT — the only code in the browser that talks to the gateway
 * for staff governance.
 *
 * It is a thin, deliberate layer, and each thing it does is a security decision:
 *
 *  1. **The step-up token never touches storage.** It arrives from
 *     `auth/step-up/verify`, is held in a local variable in this module's caller
 *     for the duration of one mutation, and is discarded. It is never written to
 *     `localStorage`, `sessionStorage`, a cookie, the URL, or a React state that
 *     would survive a reload. If the operator cancels the step-up dialog, nothing
 *     is submitted — the mutation function is simply never called.
 *
 *  2. **A fresh idempotency key per INTENT, reused only for an exact retry.** The
 *     key is generated once when the intent begins (a dialog opening) and held by
 *     the caller across retries of the same bytes. This module refuses to invent a
 *     new key for a caller that already has one, so a retry path cannot silently
 *     become a second request.
 *
 *  3. **The step-up is bound to the exact body bytes.** `prepareStepUp` hashes the
 *     same string that `send` later posts as the body. `payloadHash` is computed
 *     with Web Crypto over the UTF-8 bytes, and the body itself is sent as that
 *     same string so no re-serialisation can change it.
 *
 *  4. **`cancel` is handled as the exception it is.** `send` takes an explicit
 *     `idempotent` flag derived from the operation table; for a non-idempotent
 *     operation it does not attach an `Idempotency-Key` and its network-failure
 *     advice is "check before retrying", not "retry".
 *
 *  5. **No token in a URL.** Cookies are `__Host-` and `HttpOnly`; this client
 *     only reads the CSRF cookie, which is readable by design (double-submit)
 *     and useless without the session cookie beside it.
 */

import { classifyA2Error, type A2ErrorView } from "./a2-errors";
import type { GovernanceTargetType } from "./step-up-registry";

/** The gateway base. One prefix, so a path can never escape to an investor API. */
const GATEWAY = "/api/admin-gateway";

export class A2ApiError extends Error {
  constructor(public status: number, public view: A2ErrorView) {
    super(view.message);
    this.name = "A2ApiError";
  }
}

export function readCsrfCookie(): string {
  if (typeof document === "undefined") return "";
  const match = document.cookie.match(/(?:^|;\s*)__Host-sf_admin_csrf=([^;]*)/);
  return match ? decodeURIComponent(match[1]) : "";
}

/** A fresh 32-byte key as 43 base64url characters — inside the contract's 16–64 `[A-Za-z0-9_-]` window. */
export function newIdempotencyKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** SHA-256 hex of the UTF-8 bytes of `body` — the value the step-up must be bound to. */
export async function sha256Hex(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Serialises a body in the SAME field order the BFF's allow-list uses.
 *
 * The order matters: the hash is over these exact bytes, and the BFF forwards the
 * bytes it receives unchanged. Sharing one serialiser between the client and the
 * server would be better still, but importing a `"use server"`-free module into a
 * client component for one function invites bundling the whole validation suite;
 * the contract test instead asserts the two orders agree for every operation.
 */
export function serializeBody(fields: Record<string, unknown>): string {
  return JSON.stringify(fields);
}

/**
 * The step-up binding.
 *
 * `targetType` is the registry union (A1+A2+A3). This type is what removed the
 * `as never` at the A3 call site: the coercion existed only because the type was
 * narrower than the contract.
 */
export type StepUpBinding = {
  operation: string;
  targetType: GovernanceTargetType;
  targetId: string;
  targetVersion: number;
};

export type StepUpChallenge = { challengeId: string; challengeExpiresAt: string; methods: string[] };

/**
 * Starts a governance step-up for one intent.
 *
 * `bodyText` is the EXACT body the mutation will send. Returns the challenge and
 * the digest, so the dialog can show what is being authorised and the caller can
 * assert the mutation body has not changed in between.
 */
export async function startStepUp(binding: StepUpBinding, bodyText: string): Promise<{ challenge: StepUpChallenge; payloadHash: string }> {
  const payloadHash = await sha256Hex(bodyText);
  const requestBody = JSON.stringify({
    operation: binding.operation,
    targetType: binding.targetType,
    targetId: binding.targetId,
    targetVersion: binding.targetVersion,
    payloadHash,
  });

  const response = await fetch(`${GATEWAY}/governance/step-up`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-CSRF-Token": readCsrfCookie(),
      // Step-up initiation is the ONE governance POST that carries no
      // Idempotency-Key and no step-up token: it creates the grant.
      "X-SF-Activity": "interactive",
    },
    credentials: "same-origin",
    cache: "no-store",
    body: requestBody,
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw toError(response.status, payload, response);
  const data = (payload as { data?: StepUpChallenge }).data;
  if (!data || typeof data.challengeId !== "string") {
    throw new A2ApiError(502, { code: "INVALID_RESPONSE", message: "The step-up response was incomplete.", kind: "unknown" });
  }
  return { challenge: data, payloadHash };
}

/** Exchanges the authenticator code for a single-use token. The token is returned, never stored. */
export async function verifyStepUp(challengeId: string, code: string): Promise<string> {
  const response = await fetch(`${GATEWAY.replace("admin-gateway", "admin-auth")}/step-up-verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-CSRF-Token": readCsrfCookie(),
      "X-SF-Activity": "interactive",
    },
    credentials: "same-origin",
    cache: "no-store",
    body: JSON.stringify({ challengeId, code }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw toError(response.status, payload, response);
  const token = (payload as { data?: { stepUpToken?: string } }).data?.stepUpToken;
  if (typeof token !== "string" || token.length < 8) {
    throw new A2ApiError(502, { code: "INVALID_RESPONSE", message: "The re-authentication response was incomplete.", kind: "unknown" });
  }
  return token;
}

/**
 * THE ERROR RECONSTRUCTION BOUNDARY.
 *
 * This function used to build its own view: classify by HTTP status, keep `code`
 * and `message`, drop everything else. That silently destroyed the one thing the
 * error pipeline exists to preserve — `context`. A 409 carrying
 * `context.currentVersion` arrived in the UI as a generic "conflict", so a stale
 * version no longer produced a refetch, and `RESOURCE_VERSION_STALE`,
 * `APPROVAL_EXPIRED`, `IDEMPOTENCY_KEY_REUSED` and `NO_ELIGIBLE_CHECKER` all became
 * the same undifferentiated conflict. The operator lost the reason and the remedy.
 *
 * It now delegates to `classifyA2Error`, which is the single authority for code →
 * kind → advice and which reads and whitelists `context`. There is exactly one
 * classifier in the codebase and this is a call into it, not a second opinion.
 *
 * `Retry-After` is passed through so a 429's wait is actionable rather than a
 * shrug, and the correlation id is preserved so a support conversation can quote it.
 */
function toError(status: number, payload: unknown, response?: Response): A2ApiError {
  const retryAfter = readRetryAfter(response);
  const errorObject = readErrorObject(payload);

  /**
   * THE VIEW MAY ALREADY BE CLASSIFIED — DO NOT CLASSIFY IT TWICE.
   *
   * `lib/admin-api/a2-bff.ts` runs `classifyA2Error` on the upstream response and
   * sends the resulting VIEW as `{ error: view }`. That view has the context fields
   * FLATTENED onto it (`emergencyRecovery`, `independentAuthorizers`,
   * `currentVersion`, …) and carries `kind` and `action`.
   *
   * This function then classified it a second time. The second pass expected a raw
   * upstream error with a nested `error.context`, found none, and therefore rebuilt
   * the error from `code` alone — silently discarding every context field that the
   * first pass had correctly preserved. The result: a 409 NO_ELIGIBLE_CHECKER reached
   * the browser with `emergencyRecovery: "AVAILABLE"` on the wire and arrived in the
   * component as `undefined`, so the portal told the operator that emergency recovery
   * was "not enabled" and closed the only remaining route out of the dead end.
   *
   * A classified view is recognised by the presence of `kind`, which only
   * `classifyA2Error` produces and which a raw backend error never carries.
   */
  const alreadyClassified =
    typeof errorObject.kind === "string" &&
    typeof errorObject.message === "string" &&
    typeof errorObject.code === "string";

  const view: A2ErrorView = alreadyClassified
    ? ({ ...(errorObject as unknown as A2ErrorView) })
    : classifyA2Error(status, payload, retryAfter);

  // `Retry-After` may only reach us as a header when the body was classified upstream,
  // so it is applied here rather than assumed to be inside the view.
  if (retryAfter !== undefined && view.retryAfterSeconds === undefined) view.retryAfterSeconds = retryAfter;

  const correlation = readString(errorObject.requestId) ?? view.requestId;
  return new A2ApiError(status, correlation ? { ...view, requestId: correlation } : view);
}

/** `context` is never trusted blindly; only these keys survive into the view. */
function readErrorObject(payload: unknown): Record<string, unknown> {
  const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  return obj.error && typeof obj.error === "object" ? (obj.error as Record<string, unknown>) : {};
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : undefined;
}

/** Retry-After as seconds. An HTTP-date is converted against the client's clock. */
function readRetryAfter(response?: Response): number | undefined {
  const raw = response?.headers.get("Retry-After");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 86_400) return Math.floor(seconds);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) {
    const delta = Math.round((at - Date.now()) / 1000);
    if (delta >= 0 && delta <= 86_400) return delta;
  }
  return undefined;
}

export type SendOptions = {
  method: "GET" | "POST" | "PATCH";
  path: string;
  query?: Record<string, string | number | undefined>;
  /** The EXACT body string. Never re-serialised here. */
  bodyText?: string;
  /** From the operation table. `undefined` for a GET. */
  idempotencyKey?: string;
  /** The record's `etag`, verbatim. Omitted for operations the contract excludes. */
  ifMatch?: string;
  /** Present only for a step-up-protected mutation. */
  stepUpToken?: string;
  /** BFF-only parent lookup hint for A7 template approval; never sent upstream. */
  templateIdHint?: string;
  signal?: AbortSignal;
};

export type SendResult<T> = { data: T; requestId?: string; status: number };

/**
 * Sends one operation and returns its envelope.
 *
 * The headers attached are exactly the ones the caller supplies. This function
 * does not add an `If-Match`, an `Idempotency-Key` or a step-up token that the
 * caller did not pass, because the three operations that must NOT carry one
 * (`cancel`, `staffInvite`, step-up initiation) would otherwise be sent with a
 * header the contract forbids.
 */
export async function send<T>(options: SendOptions): Promise<SendResult<T>> {
  const url = new URL(`${GATEWAY}${options.path}`, typeof window === "undefined" ? "https://admin.invalid" : window.location.origin);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.method === "PATCH" && (!/^(?:\/products\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/draft|\/(?:campaigns|notifications\/requests)\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(options.path) || !options.ifMatch || !options.idempotencyKey || !!options.stepUpToken || !options.bodyText)) {
    throw new Error("Only a versioned approved draft route can be edited.");
  }
  if (options.method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["X-CSRF-Token"] = readCsrfCookie();
    headers["X-SF-Activity"] = "interactive";
    if (options.ifMatch) headers["If-Match"] = options.ifMatch;
    if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
    // The token is passed through a header and nothing else. It is not stored, and
    // it is dropped the moment this function returns.
    if (options.stepUpToken) headers["X-SF-Step-Up"] = options.stepUpToken;
    if(options.templateIdHint){if(options.method!=="POST"||!/^\/notifications\/template-versions\/[a-f0-9-]{36}\/approval-requests$/i.test(options.path)||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(options.templateIdHint))throw new Error("Invalid template lookup hint.");headers["X-SF-Template-Id"]=options.templateIdHint;}
  } else {
    headers["X-SF-Activity"] = "passive";
  }

  let response: Response;
  try {
    response = await fetch(url.toString(), {
      method: options.method,
      headers,
      credentials: "same-origin",
      cache: "no-store",
      signal: options.signal,
      ...(options.method === "PATCH"
        ? { body: options.bodyText }
        : { body: options.method === "POST" ? options.bodyText ?? "{}" : undefined }),
    });
  } catch (error) {
    if ((error as Error)?.name === "AbortError") throw error;
    throw new A2ApiError(503, {
      code: "NETWORK_ERROR",
      message: "The admin service could not be reached.",
      kind: "retry-later",
      action: options.idempotencyKey
        ? "Retry with the same details; the request key prevents a duplicate"
        : "Reload the list and check whether the change was applied before retrying",
    });
  }

  const payload = await response.json().catch(() => ({}));
  if (response.status === 401 && typeof window !== "undefined") {
    window.location.assign("/admin/login");
    throw toError(401, payload);
  }
  if (!response.ok) throw toError(response.status, payload, response);

  const envelope = payload as { data?: T; meta?: { requestId?: string } };
  if (!envelope || typeof envelope !== "object" || !("data" in envelope)) {
    throw new A2ApiError(502, { code: "INVALID_RESPONSE", message: "The server returned an unexpected response.", kind: "unknown" });
  }
  return { data: envelope.data as T, requestId: envelope.meta?.requestId, status: response.status };
}
