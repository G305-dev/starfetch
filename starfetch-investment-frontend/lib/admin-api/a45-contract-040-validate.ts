/** Strict 0.4.0 schema boundary. This module does not grant permissions or make requests.
 * Runtime routing remains Stage 0 until semantic checks and pipeline migration are complete.
 */
import { OPERATIONS_040, SCHEMAS_040 } from "./a45-contract-040-schema";
import { validSchema45 } from "./a45-stage0-validate";

type Operation040 = { method: string; path: string; responses: Record<string, unknown>; request: unknown };
const ops: Readonly<Record<string, Operation040>> = OPERATIONS_040;
/** Resolve a contract id by exact method and path. No dynamic route guessing. */
export function operationId040(method: string, path: string): string | null {
  const entries = Object.entries(ops).filter(([, op]) => op.method === method && op.path === path);
  return entries.length === 1 ? entries[0][0] : null;
}
// The schema validator accepts unknown schema inputs and rejects missing references.
const schemas = SCHEMAS_040 as unknown as Parameters<typeof validSchema45>[3];
export function validResponseSchema040(operationId: string, status: number, value: unknown): boolean {
  if (!Object.hasOwn(ops, operationId)) return false;
  const responses = ops[operationId].responses;
  const schema = Object.hasOwn(responses, String(status)) ? responses[String(status)] : responses.default;
  return schema !== undefined && validSchema45(schema, value, 0, schemas);
}
export function validRequestSchema040(operationId: string, value: unknown): boolean {
  if (!Object.hasOwn(ops, operationId)) return false;
  const schema = ops[operationId].request;
  return schema !== null && schema !== undefined && validSchema45(schema, value, 0, schemas);
}

/** Validate the data portion of a capabilities response already unwrapped by A2. */
export function validCapabilitiesData040(value: unknown): boolean {
  return validSchema45(SCHEMAS_040.Capabilities, value, 0, schemas);
}

/** Validate a financial approval's optional authorised safe summary. */
export function validApprovalDetails040(value: unknown, action: string): boolean {
  return validSchema45(SCHEMAS_040.A4A5ApprovalDetails, value, 0, schemas) &&
    typeof value === "object" && value !== null && !Array.isArray(value) &&
    (value as {action?:unknown}).action === action;
}
