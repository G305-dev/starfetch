import request from 'supertest';
import { SignedAdminClient } from './admin-test-kit';
import { loadOpenApiJson, SchemaValidator } from './openapi-validate';

/**
 * Phase A8/A9 runtime contract parity. Every response of an A8 / A9 route sent through an instrumented client is
 * validated STRICTLY against docs/admin/ADMIN_A8_A9_OPENAPI.json (contract 0.8.1-a8a9, the frozen frontend handoff):
 * every returned field documented, envelopes, error shape. Cache-Control is recorded (no-store on success AND denial).
 * CSV retrievals are checked for their media type and integrity headers instead of a JSON schema.
 */
const DOC = loadOpenApiJson('ADMIN_A8_A9_OPENAPI.json');
export const A8A9_OPENAPI = new SchemaValidator(DOC);
const DOC_PATHS = new Set(Object.keys(DOC.paths));
const UUID_SEG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DOC_SEG = /^(ind|ver|corp)_[0-9a-f-]{36}$/;
const PARAM_OF: Record<string, string> = { 'download-grants': 'grantId', tickets: 'ticketId', exports: 'exportId' };

export type A8A9Result = { op: string; status: number; errors: string[]; noStore: boolean; unknownRoute: boolean };
const results: A8A9Result[] = [];
export const a8a9Results = (): readonly A8A9Result[] => results;

/** Maps a request path (with /api/v1 prefix and query) to its documented path, or null when it is not an A8/A9 route. */
export function a8a9DocPath(pathWithQuery: string): string | null {
  const rel = pathWithQuery.replace(/\?.*$/, '').replace(/^\/api\/v1/, '');
  const seg = rel.split('/');
  const doc = seg.map((x, i) => (DOC_SEG.test(x) ? '{documentId}' : UUID_SEG.test(x) ? `{${PARAM_OF[seg[i - 1]] ?? 'id'}}` : x)).join('/');
  return DOC_PATHS.has(doc) ? doc : null;
}

function record(method: string, path: string, res: request.Response): void {
  const doc = a8a9DocPath(path);
  if (!doc) return;
  let errors: string[] = [];
  const csv = /^text\/csv/.test(String(res.headers['content-type'] ?? ''));
  if (csv) {
    if (res.status !== 200) errors.push('text/csv on a non-200 response');
    if (!/^[0-9a-f]{64}$/.test(String(res.headers['x-sf-content-sha256'] ?? ''))) errors.push('missing X-SF-Content-SHA256');
    if (!/^[0-2]$/.test(String(res.headers['x-sf-retrievals-remaining'] ?? ''))) errors.push('missing X-SF-Retrievals-Remaining');
  } else {
    // A retrieval read with a raw-buffer parser: decode its JSON error body before validating.
    const body: unknown = Buffer.isBuffer(res.body) ? JSON.parse(res.body.toString('utf8') || 'null') : res.body;
    try {
      errors = A8A9_OPENAPI.validate(A8A9_OPENAPI.responseSchema(method, doc, res.status), body);
    } catch (e) {
      errors = [`undocumented: ${String((e as Error).message)}`];
    }
  }
  const message = (res.body as { error?: { message?: unknown } } | undefined)?.error?.message;
  const unknownRoute = res.status === 404 && typeof message === 'string' && /^Cannot (GET|POST|PATCH) /.test(message);
  results.push({ op: `${method} ${doc}`, status: res.status, errors, noStore: /\bno-store\b/.test(String(res.headers['cache-control'] ?? '')), unknownRoute });
}

function hook(t: request.Test, method: string, path: string): request.Test {
  const then = t.then.bind(t);
  t.then = ((ok: (v: request.Response) => unknown, ko?: (e: unknown) => unknown) =>
    then((res: request.Response) => {
      record(method, path, res);
      return res;
    }).then(ok, ko)) as typeof t.then;
  return t;
}

/** Wraps a signed admin client so that every A8 / A9 response is validated against the A8/A9 contract. */
export function instrumentA8A9(client: SignedAdminClient): SignedAdminClient {
  const send = client.send.bind(client);
  client.send = (method, path, o = {}) => {
    const r = send(method, path, o);
    return a8a9DocPath(path) ? hook(r, method, path) : r;
  };
  return client;
}

/** Operations documented in the A8/A9 contract (METHOD /path). */
export function documentedA8A9Ops(): string[] {
  return Object.entries(DOC.paths)
    .flatMap(([p, m]) => Object.keys(m).filter((x) => ['get', 'post', 'patch'].includes(x)).map((x) => `${x.toUpperCase()} ${p}`))
    .sort();
}
