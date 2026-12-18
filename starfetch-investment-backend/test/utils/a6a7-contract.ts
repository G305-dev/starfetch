import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { SendOptions, SignedAdminClient } from './admin-test-kit';
import { loadOpenApiJson, SchemaValidator } from './openapi-validate';

/**
 * Phase A6/A7 runtime contract parity. Every response of an A6 / A7 / investor-inbox route sent through an instrumented
 * client is validated STRICTLY against docs/admin/ADMIN_A6_A7_OPENAPI.json (every returned field documented, envelopes,
 * error shape) and its Cache-Control is recorded (no-store is required on success AND denial). The coverage tests
 * (NT-21, A6-04) assert the collected results.
 *
 * Optional fixture capture (sandbox evidence only): when A67_FIXTURE_CAPTURE_DIR is set, each validated exchange is
 * appended as one JSON line (operation, status, request body + which protocol headers were present, response body).
 * Token values (session, CSRF, step-up, bearer) are never written. docs/admin/tools/gen-a6a7-fixtures.py builds the
 * published fixtures from these captures.
 */
const DOC = loadOpenApiJson('ADMIN_A6_A7_OPENAPI.json');
export const A6A7_OPENAPI = new SchemaValidator(DOC);
const DOC_PATHS = new Set(Object.keys(DOC.paths));
const UUID_SEG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PARAM_OF: Record<string, string> = {
  templates: 'templateId',
  'template-versions': 'versionId',
  requests: 'requestId',
  deliveries: 'deliveryId',
  inbox: 'messageId',
  notifications: 'messageId', // /me/notifications/{messageId}
  campaigns: 'campaignId',
  'account-balances': 'accountId',
};

/** `unknownRoute`: the generic Nest unknown-route 404 ("Cannot GET …") — byte-identical by design (gate off / unsigned), so it is the only response allowed without no-store. */
export type ContractResult = { op: string; status: number; errors: string[]; noStore: boolean; unknownRoute: boolean };
const results: ContractResult[] = [];
export const a6a7Results = (): readonly ContractResult[] => results;

/** Maps a request path (with /api/v1 prefix and query) to its documented path, or null when it is not an A6/A7 route. */
export function a6a7DocPath(pathWithQuery: string): string | null {
  const rel = pathWithQuery.replace(/\?.*$/, '').replace(/^\/api\/v1/, '');
  const seg = rel.split('/');
  const doc = seg.map((x, i) => (UUID_SEG.test(x) ? `{${PARAM_OF[seg[i - 1]] ?? 'id'}}` : x)).join('/');
  return DOC_PATHS.has(doc) ? doc : null;
}

function capture(op: string, method: string, path: string, o: SendOptions | { body?: unknown; bearer?: boolean; csrf?: boolean }, res: request.Response): void {
  const dir = process.env.A67_FIXTURE_CAPTURE_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const so = o as SendOptions & { bearer?: boolean };
  const headers: Record<string, string> = {};
  if (so.idempotencyKey !== undefined) headers['Idempotency-Key'] = '<idempotency-key>';
  if (so.ifMatch !== undefined) headers['If-Match'] = so.ifMatch;
  if (so.stepUp !== undefined) headers['X-SF-Step-Up'] = '<step-up-token>';
  if (so.csrf !== undefined) headers['X-CSRF-Token'] = '<csrf-token>';
  if (so.bearer) headers.Authorization = 'Bearer <investor-access-token>';
  const line = {
    operation: op,
    status: res.status,
    path,
    request: { headers, body: so.body === undefined ? null : so.body },
    response: res.body as unknown,
    cacheControl: String(res.headers['cache-control'] ?? ''),
  };
  appendFileSync(join(dir, `${process.pid}.jsonl`), `${JSON.stringify(line)}\n`);
}

function record(method: string, path: string, o: SendOptions | { body?: unknown; bearer?: boolean; csrf?: boolean }, res: request.Response): void {
  const doc = a6a7DocPath(path);
  if (!doc) return;
  let errors: string[];
  try {
    errors = A6A7_OPENAPI.validate(A6A7_OPENAPI.responseSchema(method, doc, res.status), res.body);
  } catch (e) {
    errors = [`undocumented: ${String((e as Error).message)}`];
  }
  const op = `${method} ${doc}`;
  const message = (res.body as { error?: { message?: unknown } } | undefined)?.error?.message;
  const unknownRoute = res.status === 404 && typeof message === 'string' && /^Cannot (GET|POST|PATCH) /.test(message);
  results.push({ op, status: res.status, errors, noStore: /\bno-store\b/.test(String(res.headers['cache-control'] ?? '')), unknownRoute });
  if (errors.length === 0) capture(op, method, path, o, res);
}

function hook(t: request.Test, method: string, path: string, o: SendOptions | { body?: unknown; bearer?: boolean; csrf?: boolean }): request.Test {
  const then = t.then.bind(t);
  t.then = ((ok: (v: request.Response) => unknown, ko?: (e: unknown) => unknown) =>
    then((res: request.Response) => {
      record(method, path, o, res);
      return res;
    }).then(ok, ko)) as typeof t.then;
  return t;
}

/** Wraps a signed admin client so that every A6 / A7 response is validated against the A6/A7 contract. */
export function instrumentA6A7(client: SignedAdminClient): SignedAdminClient {
  const send = client.send.bind(client);
  client.send = (method, path, o = {}) => {
    const r = send(method, path, o);
    return a6a7DocPath(path) ? hook(r, method, path, o) : r;
  };
  return client;
}

/** Tracks a raw supertest call of the investor inbox (investor realm). */
export function trackInvestor(t: request.Test, method: 'GET' | 'POST', path: string, o: { body?: unknown; bearer?: boolean; csrf?: boolean } = {}): request.Test {
  return hook(t, method, path, o);
}

/** Operations documented in the A6/A7 contract (METHOD /path). */
export function documentedA6A7Ops(filter: (path: string) => boolean = () => true): string[] {
  return Object.entries(DOC.paths)
    .filter(([p]) => filter(p))
    .flatMap(([p, m]) => Object.keys(m).filter((x) => ['get', 'post', 'patch'].includes(x)).map((x) => `${x.toUpperCase()} ${p}`))
    .sort();
}
