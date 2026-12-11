import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Minimal, dependency-free JSON-Schema (OpenAPI 3.1 subset) validator for the generated admin OpenAPI documents —
 * covers exactly the keywords the generators emit: $ref, allOf, oneOf, type (incl. type arrays with "null"), enum,
 * required, properties, additionalProperties, items, pattern, minLength/maxLength, minimum/maximum, maxItems, format
 * (uuid, date-time).
 *
 * STRICT mode (the default for runtime-response checks): an object schema that lists `properties` and does not say
 * `additionalProperties: true` rejects any key it does not document — so every field the runtime returns must be in
 * the OpenAPI document (the document stays additive for clients; the strictness is a test-side contract check).
 */
export type JsonSchema = Record<string, unknown>;
export type OpenApiDoc = { paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema: JsonSchema }> }> }>>; components: { schemas: Record<string, JsonSchema>; responses: Record<string, { content: Record<string, { schema: JsonSchema }> }> } };

export function loadOpenApiJson(file: string): OpenApiDoc {
  return JSON.parse(readFileSync(join(__dirname, '..', '..', 'docs', 'admin', file), 'utf8')) as OpenApiDoc;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

export class SchemaValidator {
  constructor(private readonly doc: OpenApiDoc) {}

  private deref(s: JsonSchema): JsonSchema {
    let cur = s;
    for (let i = 0; i < 20 && typeof cur.$ref === 'string'; i += 1) {
      const name = (cur.$ref as string).replace('#/components/schemas/', '');
      const next = this.doc.components.schemas[name];
      if (!next) throw new Error(`unresolved $ref ${String(cur.$ref)}`);
      cur = next;
    }
    return cur;
  }

  /** All property names an (allOf-composed) schema documents, and whether it is open. */
  private documentedKeys(s: JsonSchema): { keys: Set<string>; open: boolean } {
    const d = this.deref(s);
    const keys = new Set<string>(Object.keys((d.properties as Record<string, unknown>) ?? {}));
    let open = d.additionalProperties === true || (typeof d.additionalProperties === 'object' && d.additionalProperties !== null) || (!d.properties && !d.allOf && !d.oneOf);
    for (const part of (d.allOf as JsonSchema[]) ?? []) {
      const sub = this.documentedKeys(part);
      sub.keys.forEach((k) => keys.add(k));
      open = open || sub.open;
    }
    return { keys, open };
  }

  validate(schema: JsonSchema, value: unknown, path = '$', strict = true): string[] {
    const s = this.deref(schema);
    const errs: string[] = [];
    if (Array.isArray(s.allOf)) {
      for (const part of s.allOf as JsonSchema[]) errs.push(...this.validate(part, value, path, false));
      if (strict && typeOf(value) === 'object') {
        const { keys, open } = this.documentedKeys(s);
        if (!open) for (const k of Object.keys(value as object)) if (!keys.has(k)) errs.push(`${path}.${k}: not documented`);
        // Strictness of nested objects: validate each documented property strictly once, against its own schema.
        for (const part of s.allOf as JsonSchema[]) {
          const p = (this.deref(part).properties as Record<string, JsonSchema>) ?? {};
          for (const [k, ps] of Object.entries(p)) if ((value as Record<string, unknown>)[k] !== undefined) errs.push(...this.nestedStrict(ps, (value as Record<string, unknown>)[k], `${path}.${k}`));
        }
      }
      return [...new Set(errs)];
    }
    if (Array.isArray(s.oneOf)) {
      const results = (s.oneOf as JsonSchema[]).map((o) => this.validate(o, value, path, strict));
      if (!results.some((r) => r.length === 0)) errs.push(`${path}: matches no oneOf alternative (${results.map((r) => r[0]).join(' | ')})`);
      return errs;
    }
    if (s.type !== undefined) {
      const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
      const t = typeOf(value);
      if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) return [`${path}: expected ${types.join('|')}, got ${t}`];
    }
    if (Array.isArray(s.enum) && !(s.enum as unknown[]).includes(value)) errs.push(`${path}: ${JSON.stringify(value)} not in enum`);
    if (typeof value === 'string') {
      if (typeof s.pattern === 'string' && !new RegExp(s.pattern).test(value)) errs.push(`${path}: does not match ${s.pattern}`);
      if (typeof s.minLength === 'number' && value.length < s.minLength) errs.push(`${path}: shorter than ${s.minLength}`);
      if (typeof s.maxLength === 'number' && value.length > s.maxLength) errs.push(`${path}: longer than ${s.maxLength}`);
      if (s.format === 'uuid' && !UUID.test(value)) errs.push(`${path}: not a uuid`);
      if (s.format === 'date-time' && !DATE_TIME.test(value)) errs.push(`${path}: not a UTC date-time`);
    }
    if (typeof value === 'number') {
      if (typeof s.minimum === 'number' && value < s.minimum) errs.push(`${path}: below ${s.minimum}`);
      if (typeof s.maximum === 'number' && value > s.maximum) errs.push(`${path}: above ${s.maximum}`);
    }
    if (Array.isArray(value)) {
      if (typeof s.maxItems === 'number' && value.length > s.maxItems) errs.push(`${path}: more than ${s.maxItems} items`);
      if (s.items) value.forEach((v, i) => errs.push(...this.validate(s.items as JsonSchema, v, `${path}[${i}]`, strict)));
    }
    if (typeOf(value) === 'object') {
      const obj = value as Record<string, unknown>;
      for (const r of (s.required as string[]) ?? []) if (obj[r] === undefined) errs.push(`${path}.${r}: required`);
      const props = (s.properties as Record<string, JsonSchema>) ?? {};
      for (const [k, v] of Object.entries(obj)) {
        if (props[k]) errs.push(...this.validate(props[k], v, `${path}.${k}`, strict));
        else if (typeof s.additionalProperties === 'object' && s.additionalProperties !== null) errs.push(...this.validate(s.additionalProperties as JsonSchema, v, `${path}.${k}`, strict));
        else if (strict && s.properties && s.additionalProperties !== true) errs.push(`${path}.${k}: not documented`);
      }
    }
    return errs;
  }

  private nestedStrict(ps: JsonSchema, v: unknown, path: string): string[] {
    // Only the "not documented" findings of a strict pass (type errors were already reported by the member pass).
    return this.validate(ps, v, path, true).filter((e) => e.endsWith('not documented'));
  }

  /** The schema of `data` for a documented operation + status, or the error schema for an error status. */
  responseSchema(method: string, path: string, status: number): JsonSchema {
    const op = this.doc.paths[path]?.[method.toLowerCase()];
    if (!op) throw new Error(`operation ${method} ${path} is not documented`);
    const r = op.responses[String(status)] as { $ref?: string; content?: Record<string, { schema: JsonSchema }> } | undefined;
    if (!r) throw new Error(`status ${status} is not documented for ${method} ${path}`);
    const resolved = r.$ref ? this.doc.components.responses[r.$ref.replace('#/components/responses/', '')] : r;
    return resolved.content!['application/json'].schema;
  }
}
