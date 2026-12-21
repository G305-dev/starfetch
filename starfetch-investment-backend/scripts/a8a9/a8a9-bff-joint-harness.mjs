#!/usr/bin/env node
/**
 * Phase A8/A9 — Next BFF ↔ Nest joint test harness (SANDBOX / STAGING ONLY). Plan: docs/admin/A8A9_BFF_NEST_JOINT_TEST_PLAN.md.
 *
 * Talks to the BFF exactly as the browser does (session cookie + CSRF header), never to Nest directly, and checks what the
 * BFF hands back against the frozen contract docs/admin/ADMIN_A8_A9_OPENAPI.json (0.8.1-a8a9):
 *   - every probed route answers with a documented status, a JSON envelope ({data} or {error}) whose top-level required
 *     keys match the documented schema, and Cache-Control: no-store;
 *   - mode "off": every A8/A9 route answers 503 (flags off, before authorization);
 *   - CSV pass-through (optional, consumes ONE of the 3 retrievals of a READY export you own): text/csv, attachment,
 *     no-store, X-SF-Content-SHA256 equal to the SHA-256 of the bytes received, X-SF-Retrievals-Remaining present.
 *
 * Never prints cookies, CSRF tokens, signed URLs or CSV content. No dependencies (Node ≥ 20, global fetch).
 *
 *   node scripts/a8a9/a8a9-bff-joint-harness.mjs --self-test
 *   A8A9_BFF_BASE_URL=https://admin.staging.example A8A9_BFF_COOKIE='<cookie header>' A8A9_BFF_CSRF='<token>' \
 *     A8A9_MODE=on [A8A9_REPORT_EXPORT_ID=<uuid>] node scripts/a8a9/a8a9-bff-joint-harness.mjs
 *
 * Exit 0 = A8A9_BFF_JOINT_OK, 1 = failures (listed), 2 = bad configuration.
 */
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOC = JSON.parse(readFileSync(join(ROOT, 'docs', 'admin', 'ADMIN_A8_A9_OPENAPI.json'), 'utf8'));
const FIXTURES = JSON.parse(readFileSync(join(ROOT, 'docs', 'admin', 'ADMIN_A8_A9_FIXTURES.json'), 'utf8'));
const PREFIX = process.env.A8A9_BFF_API_PREFIX ?? '/api/v1'; // the BFF's proxy prefix in front of /admin/...

/** Read-only probes (safe to repeat; no state change). */
const PROBES = [
  ['GET', '/admin/documents?pageSize=5'],
  ['GET', '/admin/support/tickets?pageSize=5'],
  ['GET', '/admin/reports/catalogue'],
  ['GET', '/admin/audit-logs?pageSize=5'],
  ['GET', '/admin/audit-logs/verify'],
  ['GET', '/admin/dashboard/summary'],
  ['GET', '/admin/settings'],
  ['GET', '/admin/settings/integration-status'],
];

function deref(s) {
  let cur = s;
  for (let i = 0; i < 20 && cur && typeof cur.$ref === 'string'; i += 1) {
    const ref = cur.$ref;
    cur = ref.startsWith('#/components/responses/') ? DOC.components.responses[ref.split('/').pop()] : DOC.components.schemas[ref.split('/').pop()];
  }
  return cur;
}
/** Top-level required keys of a (possibly allOf-composed) schema. */
function requiredKeys(s) {
  const d = deref(s) ?? {};
  const out = new Set(d.required ?? []);
  for (const part of d.allOf ?? []) for (const k of requiredKeys(part)) out.add(k);
  return out;
}
function responseSchema(method, docPath, status) {
  const op = DOC.paths[docPath]?.[method.toLowerCase()];
  if (!op) return { error: `undocumented operation ${method} ${docPath}` };
  const r = deref(op.responses[String(status)]);
  if (!r) return { error: `undocumented status ${status} for ${method} ${docPath}` };
  const json = r.content?.['application/json']?.schema;
  return { schema: json ?? null, csv: Boolean(r.content?.['text/csv']) };
}
/** Shallow envelope check: {data: <schema required keys>} for 2xx, {error: {code, message}} otherwise. */
export function checkEnvelope(schema, body) {
  const errs = [];
  if (!schema) return errs;
  for (const k of requiredKeys(schema)) if (!(k in (body ?? {}))) errs.push(`missing top-level "${k}"`);
  const props = deref(schema)?.properties ?? {};
  for (const part of deref(schema)?.allOf ?? []) Object.assign(props, deref(part)?.properties ?? {});
  if (props.data && body?.data && typeof body.data === 'object') {
    for (const k of requiredKeys(props.data)) if (!(k in body.data)) errs.push(`missing data."${k}"`);
  }
  if (props.error && body?.error) for (const k of requiredKeys(props.error)) if (!(k in body.error)) errs.push(`missing error."${k}"`);
  return errs;
}

function selfTest() {
  // The published fixtures must pass the harness's own envelope checks (proves the checker reads the contract right).
  const fails = [];
  let n = 0;
  for (const [name, f] of Object.entries(FIXTURES.fixtures)) {
    const schema = { type: 'object', required: [f.envelope], properties: { [f.envelope]: { $ref: `#/components/schemas/${f.schema}` } } };
    const errs = checkEnvelope(schema, { [f.envelope]: f.value });
    if (errs.length) fails.push(`${name}: ${errs.join('; ')}`);
    // Negative control: dropping a required key must be detected.
    const req = [...requiredKeys({ $ref: `#/components/schemas/${f.schema}` })];
    if (req.length) {
      const broken = { ...f.value };
      delete broken[req[0]];
      if (checkEnvelope(schema, { [f.envelope]: broken }).length === 0) fails.push(`${name}: negative control not detected`);
    }
    n += 1;
  }
  for (const [m, p] of PROBES) if (responseSchema(m, p.replace(/\?.*$/, ''), 200).error) fails.push(`probe not in contract: ${m} ${p}`);
  if (fails.length) {
    console.log(`A8A9_BFF_HARNESS_SELF_TEST_FAILED\n${fails.join('\n')}`);
    process.exit(1);
  }
  console.log(`A8A9_BFF_HARNESS_SELF_TEST_OK: ${n} fixtures, ${PROBES.length} probes, negative controls detected`);
}

async function live() {
  const base = process.env.A8A9_BFF_BASE_URL;
  const cookie = process.env.A8A9_BFF_COOKIE;
  const csrf = process.env.A8A9_BFF_CSRF;
  const mode = process.env.A8A9_MODE ?? 'on';
  if (!base || !cookie || !['on', 'off'].includes(mode)) {
    console.error('Set A8A9_BFF_BASE_URL, A8A9_BFF_COOKIE (and A8A9_BFF_CSRF for the CSV probe); A8A9_MODE=on|off.');
    process.exit(2);
  }
  const host = new URL(base).hostname;
  const allowed = new RegExp(process.env.A8A9_HARNESS_ALLOW_HOST ?? '^(localhost|127\\.0\\.0\\.1|[a-z0-9.-]*(staging|sandbox|local)[a-z0-9.-]*)$', 'i');
  if (!allowed.test(host)) {
    console.error(`Refusing host ${host}: sandbox / staging only (override with A8A9_HARNESS_ALLOW_HOST if this really is a test host).`);
    process.exit(2);
  }
  const headers = { cookie, accept: 'application/json' };
  const results = [];
  const fail = (what, why) => results.push({ what, ok: false, why });
  const pass = (what) => results.push({ what, ok: true });

  for (const [method, path] of PROBES) {
    const what = `${method} ${path}`;
    const res = await globalThis.fetch(`${base}${PREFIX}${path}`, { method, headers, redirect: 'manual' });
    const cc = res.headers.get('cache-control') ?? '';
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      fail(what, `non-JSON body (HTTP ${res.status}, content-type ${res.headers.get('content-type')})`);
      continue;
    }
    if (!/\bno-store\b/.test(cc)) fail(what, `Cache-Control "${cc}" lacks no-store`);
    if (mode === 'off' && res.status !== 503) fail(what, `expected 503 with flags off, got ${res.status}`);
    const rs = responseSchema(method, path.replace(/\?.*$/, ''), res.status);
    if (rs.error) {
      fail(what, rs.error);
      continue;
    }
    const errs = checkEnvelope(rs.schema, body);
    if (errs.length) fail(what, `HTTP ${res.status}: ${errs.join('; ')}`);
    else pass(`${what} → ${res.status}`);
  }

  const exportId = process.env.A8A9_REPORT_EXPORT_ID;
  if (mode === 'on' && exportId) {
    const what = `POST /admin/reports/exports/${exportId}/retrievals (CSV pass-through)`;
    if (!csrf) fail(what, 'A8A9_BFF_CSRF is required');
    else {
      const res = await globalThis.fetch(`${base}${PREFIX}/admin/reports/exports/${exportId}/retrievals`, {
        method: 'POST',
        headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json', accept: 'text/csv' },
        body: '{}',
        redirect: 'manual',
      });
      const bytes = Buffer.from(await res.arrayBuffer());
      const why = [];
      if (res.status !== 200) why.push(`HTTP ${res.status}`);
      if (!/^text\/csv/.test(res.headers.get('content-type') ?? '')) why.push(`content-type ${res.headers.get('content-type')}`);
      if (!/^attachment/.test(res.headers.get('content-disposition') ?? '')) why.push('no attachment disposition');
      if (!/\bno-store\b/.test(res.headers.get('cache-control') ?? '')) why.push('no no-store');
      const digest = res.headers.get('x-sf-content-sha256');
      if (!digest || digest !== createHash('sha256').update(bytes).digest('hex')) why.push('X-SF-Content-SHA256 missing or not the SHA-256 of the bytes received (body altered or buffered/re-encoded by the BFF?)');
      if (!/^[0-2]$/.test(res.headers.get('x-sf-retrievals-remaining') ?? '')) why.push('X-SF-Retrievals-Remaining missing');
      if (why.length) fail(what, why.join('; '));
      else pass(`${what} → 200, ${bytes.length} bytes, digest verified, remaining ${res.headers.get('x-sf-retrievals-remaining')}`);
    }
  }

  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.what}${r.ok ? '' : `  — ${r.why}`}`);
  const bad = results.filter((r) => !r.ok).length;
  console.log(bad ? `A8A9_BFF_JOINT_FAILED: ${bad} of ${results.length} checks failed` : `A8A9_BFF_JOINT_OK: ${results.length} checks (mode ${mode})`);
  process.exit(bad ? 1 : 0);
}

if (process.argv.includes('--self-test')) selfTest();
else await live();
