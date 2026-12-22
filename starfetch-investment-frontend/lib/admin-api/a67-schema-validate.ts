/** A6/A7 closed schema subset, shared by body, query and response boundaries.
 * No runtime fixtures or network/schema resolution. Unknown schema operators fail closed.
 */
import { STAGE0_SCHEMAS } from "./a45-stage0-schema";
import { isBusinessDate, isUtcInstant } from "./a45-money";

export type Row45 = Record<string, unknown>;
export const object45 = (x: unknown): x is Row45 => !!x && typeof x === "object" && !Array.isArray(x);
type Schema = {
  $ref?: string; type?: string | string[]; enum?: unknown[]; oneOf?: Schema[];
  properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean | Schema;
  items?: Schema; minItems?: number; maxItems?: number; uniqueItems?: boolean; minProperties?: number;
  minimum?: number; maximum?: number; minLength?: number; maxLength?: number; pattern?: string; format?: string;
  title?: string; example?: unknown; default?: unknown;
};
const registry = STAGE0_SCHEMAS as unknown as Record<string, Schema>;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function validSchema67(schema: unknown, value: unknown, depth = 0, schemas: Record<string, Schema> = registry): boolean {
  if (!object45(schema) || depth > 40) return false;
  const s = schema as Schema;
  if (s.$ref) {
    if (!s.$ref.startsWith("#/components/schemas/")) return false;
    // Forward-compatible blocker text, always treated as a blocker by the UI.
    if (s.$ref.endsWith("/Blocker")) return typeof value === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(value);
    return validSchema67(schemas[s.$ref.split("/").pop()!], value, depth + 1, schemas);
  }
  if (s.oneOf) return s.oneOf.filter(x => validSchema67(x, value, depth + 1, schemas)).length === 1;
  if (s.enum && !s.enum.includes(value)) return false;
  const types = Array.isArray(s.type) ? s.type : [s.type];
  if (value === null) return types.includes("null");
  if (typeof value === "string" && types.includes("string")) {
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return false;
    if (s.minLength !== undefined && Array.from(value).length < s.minLength) return false;
    if (s.maxLength !== undefined && Array.from(value).length > s.maxLength) return false;
    if (s.pattern && !new RegExp(s.pattern).test(value)) return false;
    if (s.pattern === "^\\d{4}-\\d{2}-\\d{2}$" && !isBusinessDate(value)) return false;
    if (s.format === "uuid" && !uuid.test(value)) return false;
    if (s.format === "date-time" && !isUtcInstant(value)) return false;
    if (s.format && !["uuid", "date-time"].includes(s.format)) return false;
    return true;
  }
  if (typeof value === "number" && (types.includes("integer") || types.includes("number"))) {
    return Number.isFinite(value) && (!types.includes("integer") || Number.isSafeInteger(value)) &&
      (s.minimum === undefined || value >= s.minimum) && (s.maximum === undefined || value <= s.maximum);
  }
  if (typeof value === "boolean") return types.includes("boolean");
  if (Array.isArray(value) && types.includes("array")) {
    return (s.minItems === undefined || value.length >= s.minItems) && (s.maxItems === undefined || value.length <= s.maxItems) &&
      (!s.uniqueItems || new Set(value.map(x => JSON.stringify(x))).size === value.length) &&
      !!s.items && value.every(x => validSchema67(s.items,x,depth+1,schemas));
  }
  if (object45(value) && types.includes("object")) {
    const props = s.properties ?? {};
    return (s.minProperties === undefined || Object.keys(value).length >= s.minProperties) &&
      (s.required ?? []).every(k => Object.hasOwn(value,k)) &&
      Object.entries(value).every(([k,v]) => !["__proto__","constructor","prototype"].includes(k) &&
        (Object.hasOwn(props,k) ? validSchema67(props[k],v,depth+1,schemas) :
          typeof s.additionalProperties === "object" ? validSchema67(s.additionalProperties,v,depth+1,schemas) : s.additionalProperties !== false));
  }
  return false;
}
export function validNamed67(name: keyof typeof STAGE0_SCHEMAS, value: unknown) {
  return validSchema67(registry[name],value);
}
