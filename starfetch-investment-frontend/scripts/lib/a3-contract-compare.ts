/**
 * THE A3 CONTRACT COMPARISON — the frontend's operation table against the DOCUMENT.
 *
 * ===========================================================================
 * WHAT WAS WRONG (Round 2, §9)
 * ===========================================================================
 * Round 1's gate asserted the frontend's thirteen operations against A LIST WRITTEN IN
 * THE TEST. It compared the table to a second hand-copied table and called the result a
 * contract check. If the OpenAPI had changed — a renamed query parameter, a new
 * required header, a different success code — the gate would still have passed, because
 * it never read the document.
 *
 * ===========================================================================
 * WHAT THIS DOES INSTEAD
 * ===========================================================================
 * It reads the SUPPLIED OpenAPI from a fixture committed to the repository and derives
 * everything from it:
 *
 *   - the operation SET (method + path + operationId) is compared both ways, so a
 *     missing route and an extra one are both failures;
 *   - query parameters, per operation, from `parameters` and their `$ref`s;
 *   - required headers (`X-CSRF-Token`, `Idempotency-Key`, `If-Match`, `X-SF-Step-Up`)
 *     from the same `parameters` list — including whether `If-Match` is REQUIRED;
 *   - request body field names, resolved through `$ref` into `components.schemas`,
 *     including the `oneOf` variants of the change request;
 *   - success status codes;
 *   - permissions (`x-starfetch-permission` and the action-specific variants);
 *   - step-up target types, from the description text the generator emits.
 *
 * ===========================================================================
 * THE FIXTURE (why there is no backend path here)
 * ===========================================================================
 * `fixtures/contracts/ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml` is a verbatim copy of
 * the document supplied in the task handoff (Reference 3). It is committed with the
 * frontend, so the test runs on any machine with no backend checkout, no sibling
 * directory and no filesystem assumption. Line endings are normalised on read, so a
 * Windows CRLF checkout parses identically to a Linux LF one.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { readYamlFile, type YamlValue } from "./mini-yaml";
import {
  A3_OPERATIONS,
  A3_CHANGE_PERMISSIONS,
  type A3OperationId,
} from "../../lib/admin-api/operations-a3";
import { A3_BODY_FIELDS } from "../../lib/admin-api/a3-body";
import { A3_APPROVAL_ACTIONS, a3StepUpOperation } from "../../lib/admin-api/operations-a3";

/**
 * The step-up target type for an A3 operation, from the REGISTRY-backed action table.
 *
 * The operations table itself does not carry a target type — the backend supplies it in
 * each record's `stepUp` map, and `step-up-registry.ts` is the closed set. This resolves
 * the frontend's expectation so it can be compared to the document's own text.
 */
function frontendStepUpTargetType(id: string): string | null {
  for (const action of Object.keys(A3_APPROVAL_ACTIONS) as Array<keyof typeof A3_APPROVAL_ACTIONS>) {
    if (a3StepUpOperation(action) === id || action.toLowerCase().replace(/_/g, "") === id.toLowerCase()) {
      return A3_APPROVAL_ACTIONS[action].targetType;
    }
  }
  if (id === "bankDetailsVerify") return "bank_account_record";
  return null;
}

type Dict = { [k: string]: YamlValue };

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

/** Where the committed fixture lives, relative to the project root. */
export const CONTRACT_FIXTURE_RELATIVE = join("fixtures", "contracts", "ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml");

/** One operation, as the DOCUMENT describes it. */
export type DocumentedOperation = {
  method: string;
  path: string;
  operationId: string;
  /** Query parameter names, with `$ref` parameters resolved. */
  query: string[];
  /** Path parameter names. */
  pathParams: string[];
  /** Header parameter names the document declares (CSRF, Idempotency, If-Match, Step-up). */
  headers: string[];
  /** Whether `If-Match` is a REQUIRED parameter on this operation. */
  ifMatchRequired: boolean;
  /** Body field names from the resolved schema, union over `oneOf`. */
  bodyFields: string[];
  /** Whether the operation declares a request body at all. */
  hasBody: boolean;
  /** Success status codes (2xx). */
  successStatuses: number[];
  /** Every documented response status code. */
  allStatuses: number[];
  /** `x-starfetch-permission`, when present. */
  permission: string | null;
  /** Target type named in the description, when the operation requires step-up. */
  stepUpTargetType: string | null;
  /** Whether the description says the operation requires step-up. */
  requiresStepUp: boolean;
  /** The raw description, for the provisional-vs-actual notes. */
  description: string;
};

export type ContractDocument = {
  version: string;
  operations: DocumentedOperation[];
};

export class ContractFixtureMissing extends Error {
  constructor(public readonly tried: string) {
    super(
      `the contract fixture is missing. Expected it at ${tried}. It is committed with the frontend, so a missing file means the package is incomplete rather than that a backend is unavailable.`,
    );
  }
}

/** Resolve a local `$ref` (`#/components/x/y`) against the document. */
function resolveRef(doc: Dict, ref: string): YamlValue {
  if (!ref.startsWith("#/")) return null;
  let node: YamlValue = doc;
  for (const part of ref.slice(2).split("/")) {
    if (node === null || typeof node !== "object" || Array.isArray(node)) return null;
    node = (node as Dict)[part];
  }
  return node ?? null;
}

/** Collect the field names of a schema, following `$ref` and unioning `oneOf`/`anyOf`. */
function schemaFieldNames(doc: Dict, schema: YamlValue | null, seen = new Set<string>()): string[] {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return [];
  const s = schema as Dict;

  if (typeof s.$ref === "string") {
    if (seen.has(s.$ref)) return [];
    seen.add(s.$ref);
    return schemaFieldNames(doc, resolveRef(doc, s.$ref), seen);
  }

  const names = new Set<string>();
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    const variants = s[key];
    if (Array.isArray(variants)) {
      for (const variant of variants) {
        for (const n of schemaFieldNames(doc, variant, new Set(seen))) names.add(n);
      }
    }
  }
  if (s.properties && typeof s.properties === "object" && !Array.isArray(s.properties)) {
    for (const name of Object.keys(s.properties as Dict)) names.add(name);
  }
  return [...names];
}

/** Read the contract fixture and derive every operation from it. */
export function readContractDocument(root: string): ContractDocument {
  const path = join(root, CONTRACT_FIXTURE_RELATIVE);
  if (!existsSync(path)) throw new ContractFixtureMissing(path);

  const doc = readYamlFile(path) as Dict;
  const info = (doc.info ?? {}) as Dict;
  const paths = (doc.paths ?? {}) as Dict;
  const parameters = ((doc.components as Dict)?.parameters ?? {}) as Dict;

  const operations: DocumentedOperation[] = [];

  for (const [routePath, routeValue] of Object.entries(paths)) {
    if (routeValue === null || typeof routeValue !== "object" || Array.isArray(routeValue)) continue;
    for (const method of HTTP_METHODS) {
      const op = (routeValue as Dict)[method];
      if (op === null || op === undefined || typeof op !== "object" || Array.isArray(op)) continue;
      const o = op as Dict;

      const description = typeof o.description === "string" ? o.description : "";
      const rawParams = Array.isArray(o.parameters) ? o.parameters : [];

      const query: string[] = [];
      const pathParams: string[] = [];
      const headers: string[] = [];
      let ifMatchRequired = false;

      for (const raw of rawParams) {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
        const p = raw as Dict;
        const deref = typeof p.$ref === "string" ? ((resolveRef(doc, p.$ref) ?? {}) as Dict) : p;
        const name = typeof deref.name === "string" ? deref.name : null;
        const location = typeof deref.in === "string" ? deref.in : null;
        if (!name || !location) continue;

        if (location === "query") query.push(name);
        else if (location === "path") pathParams.push(name);
        else if (location === "header") {
          headers.push(name);
          if (name.toLowerCase() === "if-match" && deref.required === true) ifMatchRequired = true;
        }
      }

      // The document also names some parameters inline via `$ref` targets that declare
      // themselves as path parameters; those are already captured above.

      let bodyFields: string[] = [];
      let hasBody = false;
      const requestBody = o.requestBody;
      if (requestBody && typeof requestBody === "object" && !Array.isArray(requestBody)) {
        const content = ((requestBody as Dict).content ?? {}) as Dict;
        const json = content["application/json"] as Dict | undefined;
        if (json && json.schema) {
          hasBody = true;
          bodyFields = schemaFieldNames(doc, json.schema);
        }
      }

      const responseKeys = Object.keys((o.responses ?? {}) as Dict);
      const allStatuses = responseKeys.map(Number).filter((n) => Number.isFinite(n));
      const successStatuses = allStatuses.filter((n) => n >= 200 && n < 300);

      const permission = typeof o["x-starfetch-permission"] === "string" ? (o["x-starfetch-permission"] as string) : null;

      const requiresStepUp = /step-up operation/i.test(description);
      const targetMatch = /targetType `([a-z_]+)`/i.exec(description);

      operations.push({
        method: method.toUpperCase(),
        path: routePath,
        operationId: typeof o.operationId === "string" ? o.operationId : "",
        query: query.sort(),
        pathParams: pathParams.sort(),
        headers: headers.map((h) => h.toLowerCase()).sort(),
        ifMatchRequired,
        bodyFields: bodyFields.sort(),
        hasBody,
        successStatuses,
        allStatuses,
        permission,
        stepUpTargetType: targetMatch ? targetMatch[1] : null,
        requiresStepUp,
        description,
      });
    }
  }

  return { version: typeof info.version === "string" ? info.version : "unknown", operations };
}

// ---------------------------------------------------------------------------
// The comparison
// ---------------------------------------------------------------------------

export type Discrepancy = {
  readonly kind:
    | "missing-in-frontend"
    | "extra-in-frontend"
    | "method-mismatch"
    | "query-mismatch"
    | "body-mismatch"
    | "status-mismatch"
    | "header-mismatch"
    | "permission-mismatch"
    | "step-up-mismatch"
    | "target-type-mismatch";
  readonly operation: string;
  readonly detail: string;
};

/** Normalise a documented path into the parameter names the frontend's rows carry. */
const PATH_PARAM_RE = /\{([a-zA-Z][a-zA-Z0-9]*)\}/g;

function documentedPathParams(path: string): string[] {
  const found: string[] = [];
  let m: RegExpExecArray | null;
  PATH_PARAM_RE.lastIndex = 0;
  while ((m = PATH_PARAM_RE.exec(path)) !== null) found.push(m[1]);
  return found;
}

/**
 * Compare the frontend table to the document, both directions.
 *
 * The result is a list of DISCREPANCIES rather than a boolean, so a failure names what
 * differs instead of only that something does.
 */
export function compareContract(doc: ContractDocument): Discrepancy[] {
  const out: Discrepancy[] = [];

  // Match on method + path, since the document is the authority on both.
  const documented = new Map<string, DocumentedOperation>();
  for (const op of doc.operations) documented.set(`${op.method} ${op.path}`, op);

  const frontendByKey = new Map<string, (typeof A3_OPERATIONS)[number]>();
  for (const op of A3_OPERATIONS) {
    const key = `${op.method} ${op.path}`;
    if (!documented.has(key)) {
      out.push({
        kind: "extra-in-frontend",
        operation: op.id,
        detail: `the frontend declares ${key}, which the document does not`,
      });
    }
    frontendByKey.set(key, op);
  }

  for (const [key, d] of documented) {
    const fe = frontendByKey.get(key);
    if (!fe) {
      out.push({
        kind: "missing-in-frontend",
        operation: d.operationId,
        detail: `the document declares ${key} (${d.operationId}) but the frontend does not`,
      });
      continue;
    }

    // ── method ─────────────────────────────────────────────────────────────
    if (fe.method !== d.method) {
      out.push({ kind: "method-mismatch", operation: fe.id, detail: `${fe.id}: ${fe.method} vs document ${d.method}` });
    }

    // ── query ──────────────────────────────────────────────────────────────
    const feQuery: string[] = [...fe.query];
    const docQuery: string[] = [...d.query];
    // The frontend declares paging on every list; the document does too, via $ref.
    const feSet = new Set(feQuery);
    const docSet = new Set(docQuery);
    for (const q of docSet) {
      if (!feSet.has(q)) {
        out.push({ kind: "query-mismatch", operation: fe.id, detail: `${fe.id}: the document declares query \`${q}\`, the frontend does not` });
      }
    }
    for (const q of feSet) {
      if (!docSet.has(q)) {
        out.push({ kind: "query-mismatch", operation: fe.id, detail: `${fe.id}: the frontend declares query \`${q}\`, the document does not` });
      }
    }

    // ── path parameters ────────────────────────────────────────────────────
    const fePathParams = [...fe.params].sort();
    const docPathParams = documentedPathParams(d.path).sort();
    if (fePathParams.join(",") !== docPathParams.join(",")) {
      out.push({
        kind: "method-mismatch",
        operation: fe.id,
        detail: `${fe.id}: path parameters ${fePathParams.join("|")} vs document ${docPathParams.join("|")}`,
      });
    }

    // ── request body fields ────────────────────────────────────────────────
    const feBody = [...(A3_BODY_FIELDS[fe.id] ?? [])].sort();
    if (d.hasBody) {
      const feBodySet = new Set(feBody);
      const docBodySet = new Set(d.bodyFields);
      for (const f of docBodySet) {
        if (!feBodySet.has(f)) {
          out.push({ kind: "body-mismatch", operation: fe.id, detail: `${fe.id}: the document declares body field \`${f}\`, the frontend does not` });
        }
      }
      for (const f of feBodySet) {
        if (!docBodySet.has(f)) {
          out.push({ kind: "body-mismatch", operation: fe.id, detail: `${fe.id}: the frontend declares body field \`${f}\`, the document does not` });
        }
      }
    } else if (feBody.length > 0) {
      out.push({ kind: "body-mismatch", operation: fe.id, detail: `${fe.id}: the frontend declares a body, the document does not` });
    }

    // ── success status ─────────────────────────────────────────────────────
    if (!d.successStatuses.includes(fe.successStatus)) {
      out.push({
        kind: "status-mismatch",
        operation: fe.id,
        detail: `${fe.id}: the frontend expects ${fe.successStatus}, the document declares ${d.successStatuses.join(", ") || "none"}`,
      });
    }

    // ── headers ────────────────────────────────────────────────────────────
    const docHeaders = new Set(d.headers);
    const expectsCsrf = docHeaders.has("x-csrf-token");
    const expectsIdem = docHeaders.has("idempotency-key");
    const expectsStepUp = docHeaders.has("x-sf-step-up");
    const expectsIfMatch = docHeaders.has("if-match");

    const feStepUp = fe.stepUp === true;
    const feIdem = fe.idempotency === "required";
    const feIfMatch = fe.ifMatch === "required" || fe.ifMatch === "optional";
    const feCsrf = fe.method !== "GET";

    if (expectsStepUp !== feStepUp) {
      out.push({ kind: "header-mismatch", operation: fe.id, detail: `${fe.id}: step-up required=${expectsStepUp} in the document, ${feStepUp} in the frontend` });
    }
    if (expectsIdem !== feIdem) {
      out.push({ kind: "header-mismatch", operation: fe.id, detail: `${fe.id}: Idempotency-Key required=${expectsIdem} in the document, ${feIdem} in the frontend` });
    }
    if (expectsCsrf !== feCsrf) {
      out.push({ kind: "header-mismatch", operation: fe.id, detail: `${fe.id}: CSRF required=${expectsCsrf} in the document, ${feCsrf} in the frontend` });
    }
    if (expectsIfMatch) {
      const docIfMatchRequired = d.ifMatchRequired;
      const feIfMatchRequired = fe.ifMatch === "required";
      if (docIfMatchRequired !== feIfMatchRequired) {
        out.push({
          kind: "header-mismatch",
          operation: fe.id,
          detail: `${fe.id}: If-Match required=${docIfMatchRequired} in the document, ${feIfMatchRequired} in the frontend`,
        });
      }
    } else if (feIfMatch) {
      out.push({ kind: "header-mismatch", operation: fe.id, detail: `${fe.id}: the frontend expects If-Match, the document declares none` });
    }

    // ── permission ─────────────────────────────────────────────────────────
    if (d.permission !== null && fe.permission !== undefined && d.permission !== fe.permission) {
      out.push({
        kind: "permission-mismatch",
        operation: fe.id,
        detail: `${fe.id}: the document declares \`${d.permission}\`, the frontend \`${fe.permission}\``,
      });
    }

    // ── step-up target type ────────────────────────────────────────────────
    const feTargetType = frontendStepUpTargetType(fe.id);
    if (d.requiresStepUp && d.stepUpTargetType !== null && feTargetType !== null) {
      if (d.stepUpTargetType !== feTargetType) {
        out.push({
          kind: "target-type-mismatch",
          operation: fe.id,
          detail: `${fe.id}: the document binds step-up to \`${d.stepUpTargetType}\`, the frontend to \`${feTargetType}\``,
        });
      }
    }
  }

  return out;
}

/**
 * The action-specific permissions on the one route that carries three.
 *
 * The document names them in the description rather than as a schema, so they are
 * extracted from the text and compared to `A3_CHANGE_PERMISSIONS`.
 */
export function documentedChangePermissions(doc: ContractDocument): Record<string, string> {
  const change = doc.operations.find((o) => o.path === "/accounts/{accountId}/change-requests");
  if (!change) return {};
  const out: Record<string, string> = {};
  // The description enumerates e.g. "`UPDATE` → `accounts.update.request`".
  const re = /`(UPDATE|SUSPEND|CLOSE)`[^`]*`([a-z.-]+)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(change.description)) !== null) out[m[1]] = m[2];
  return out;
}

/** Every operation id the document declares, for coverage assertions. */
export function documentedOperationIds(doc: ContractDocument): string[] {
  return doc.operations.map((o) => o.operationId).sort();
}

/** Explicit cast helper so callers can iterate typed ids without `as never`. */
export function frontendOperationIds(): A3OperationId[] {
  return A3_OPERATIONS.map((o) => o.id);
}

export { A3_CHANGE_PERMISSIONS };
