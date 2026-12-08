/**
 * A2 BODY READING — the server half.
 *
 * Everything about WHAT a body may contain lives in `a2-body-shared.ts`, which has
 * no framework imports so the browser can use the same rules to serialise and hash.
 * This module only reads bytes off the request, bounds them, and forwards them
 * unchanged.
 *
 * THE ONE PLACE THIS DELIBERATELY DIFFERS FROM A1
 * -----------------------------------------------
 * A1's `readBody` re-serialises the body from the allowed fields (`JSON.stringify`
 * of a rebuilt object). That is safe there because no A1 body is hash-bound.
 *
 * A2 is different. Every step-up-protected mutation carries `X-SF-Step-Up` bound to
 * the **SHA-256 of the exact body bytes**. If this module re-serialised, key order
 * or whitespace could change and the hash would no longer match — producing a
 * `403 STEP_UP_INVALID` that looks like a security failure and is actually a
 * formatting difference.
 *
 * So this module validates hard and then forwards the ORIGINAL bytes:
 *   - unknown keys are REJECTED (not stripped), so the forwarded bytes can only
 *     contain fields the operation declares;
 *   - every declared field is type- and range-checked by the shared rules;
 *   - the text is returned verbatim.
 */

import { NextResponse, type NextRequest } from "next/server";
import { fail, NO_STORE } from "./bff";
import type { A2Operation } from "./operations-a2";
import { A2_BODY_FIELDS, OPTIONAL_BODY, validateFields } from "./a2-body-shared";

export type BodyReadResult =
  | { ok: true; text: string; parsed: Record<string, unknown> }
  | { ok: false; response: NextResponse };

/** A 422 with a named field error. Server-side only: it needs `NextResponse`. */
function invalid(message: string): { ok: false; response: NextResponse } {
  return { ok: false, response: fail(422, "VALIDATION_FAILED", message) };
}

/**
 * Reads and validates an A2 request body, returning the ORIGINAL bytes.
 *
 * Rejections, in the order they are checked: oversized (by declared length AND
 * actual length — `Content-Length` can lie), wrong content type, malformed JSON,
 * not an object, an undeclared key, then each field's own rules.
 */
export async function readA2Body(
  request: NextRequest,
  op: A2Operation,
  maxBytes: number,
): Promise<BodyReadResult> {
  const allowed = A2_BODY_FIELDS[op.id];
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, response: fail(413, "PAYLOAD_TOO_LARGE", "Request too large") };
  }

  let text: string;
  try {
    text = await request.text();
  } catch {
    return { ok: false, response: fail(400, "INVALID_BODY", "Request body could not be read") };
  }
  if (text.length > maxBytes) return { ok: false, response: fail(413, "PAYLOAD_TOO_LARGE", "Request too large") };

  if (allowed === null) {
    if (text.length > 0) return { ok: false, response: fail(400, "UNEXPECTED_BODY", "This operation does not accept a request body") };
    return { ok: true, text: "", parsed: {} };
  }

  // The optional-body case: an absent body becomes `{}`, which is exactly what the
  // contract asks the client to send when it has no reason.
  if (text.length === 0) {
    if (OPTIONAL_BODY.has(op.id)) return { ok: true, text: "{}", parsed: {} };
    return { ok: false, response: fail(400, "INVALID_BODY", "A request body is required") };
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return { ok: false, response: fail(415, "UNSUPPORTED_MEDIA_TYPE", "Send application/json") };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, response: fail(400, "INVALID_JSON", "Malformed JSON body") };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: fail(422, "VALIDATION_FAILED", "Expected a JSON object") };
  }

  const record = parsed as Record<string, unknown>;
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) {
    // NAMED, because this only ever reaches our own client code and a field name
    // is what makes the bug findable. The value is never echoed.
    return { ok: false, response: fail(422, "VALIDATION_FAILED", `Unsupported field: ${unexpected[0]}`) };
  }

  const fieldError = validateFields(op.id, record);
  if (fieldError) return invalid(fieldError);

  // VERBATIM. See the module comment: the step-up grant is bound to these bytes.
  return { ok: true, text, parsed: record };
}

/** Re-exported so the route can answer an empty-body error consistently. */
export { fail, NO_STORE };

/**
 * The shared rules, re-exported under the names the rest of the app already uses.
 * Importers see one module; the framework-free implementation lives in
 * `a2-body-shared.ts` so a client component can import it without dragging
 * `next/server` into the browser bundle.
 */
export {
  A2_BODY_FIELDS,
  OPTIONAL_BODY,
  serializeA2Body,
  validateFields,
  validReason,
  validIdentityVerification,
  approveRequiresIdentity,
} from "./a2-body-shared";
export type { IdentityVerification } from "./a2-body-shared";
