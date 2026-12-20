import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SECURITY_EVENT_CATEGORIES } from './governance.constants';

/**
 * A2-FAS — frontend contract regression (OpenAPI 1.2.0-a2-ops + Emmanuel's handoff ↔ implementation).
 *
 * The published contract and the backend must agree on the details the frontend branches on: statuses of
 * ROLE_CONFLICT / APPROVAL_EXPIRED / RESOURCE_VERSION_STALE / missing If-Match / invalid step-up, the eight security
 * event categories, and the cancellation headers. Text-level checks only (no YAML dependency), so the suite runs the
 * same on Windows and Linux. Operation/permission parity is admin-a2-openapi-parity.spec.ts.
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const YAML = readFileSync(join(ROOT, 'docs', 'admin', 'ADMIN_A2_GOVERNANCE_OPENAPI.yaml'), 'utf8').replace(/\r\n/g, '\n');
const HANDOFF = readFileSync(join(ROOT, 'docs', 'admin', 'EMMANUEL_ADMIN_A2_FRONTEND_HANDOFF.md'), 'utf8').replace(/\r\n/g, '\n');
const SRC = (f: string) => readFileSync(join(__dirname, f), 'utf8').replace(/\r\n/g, '\n');

type Operation = { key: string; text: string; params: string[]; codes: string[]; body: string | null };

function operations(): Operation[] {
  const paths = YAML.slice(YAML.indexOf('\npaths:\n'), YAML.indexOf('\ncomponents:\n'));
  const ops: Operation[] = [];
  let path = '';
  let cur: Operation | null = null;
  for (const line of paths.split('\n')) {
    const p = /^ {2}(\/[^:]+):\s*$/.exec(line);
    if (p) path = p[1];
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m) {
      cur = { key: `${m[1].toUpperCase()} ${path}`, text: '', params: [], codes: [], body: null };
      ops.push(cur);
      continue;
    }
    if (!cur) continue;
    cur.text += `${line}\n`;
    const ref = /^ {6}- \$ref: '#\/components\/parameters\/([A-Za-z]+)'/.exec(line);
    if (ref) cur.params.push(ref[1]);
    const code = /^ {8}'(\d{3})':\s*$/.exec(line);
    if (code) cur.codes.push(code[1]);
    const body = /^ {14}\$ref: '#\/components\/schemas\/([A-Za-z]+Body)'/.exec(line);
    if (body) cur.body = body[1];
  }
  return ops;
}

function component(kind: 'responses' | 'schemas', name: string): string {
  const start = YAML.indexOf(`\n    ${name}:\n`, YAML.indexOf(`\n  ${kind}:\n`));
  expect(start).toBeGreaterThan(0);
  const next = YAML.slice(start + 1).search(/\n {4}[A-Za-z0-9]+:\n/);
  return YAML.slice(start, next < 0 ? undefined : start + 1 + next);
}

function enumAfter(text: string, anchor: string): string[] {
  const at = text.indexOf(anchor);
  expect(at).toBeGreaterThanOrEqual(0);
  const lines = text.slice(at).split('\n');
  const start = lines.findIndex((l) => /^\s*enum:\s*$/.test(l));
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    const v = /^\s*- ([A-Z_]+)\s*$/.exec(l);
    if (!v) break;
    out.push(v[1]);
  }
  return out;
}

const CATEGORIES = ['FAILED_AUTH', 'MFA_RESETS', 'RECOVERY', 'SESSION_REVOCATIONS', 'PERMISSION_CHANGES', 'INVITATIONS', 'STATUS_CHANGES', 'MAKER_CHECKER'];

describe('A2-FAS frontend contract 1.2.0-a2-ops ↔ implementation', () => {
  const ops = operations();
  const op = (key: string) => {
    const o = ops.find((x) => x.key === key);
    expect(o).toBeDefined();
    return o!;
  };

  it('C-01 is version 1.2.0-a2-ops with 30 operations, in both the OpenAPI document and the handoff', () => {
    expect(/^info:\n(?: {2}.*\n)*? {2}version: 1\.2\.0-a2-ops\n/m.test(YAML)).toBe(true);
    expect(ops).toHaveLength(30);
    expect(HANDOFF).toContain('1.2.0-a2-ops');
  });

  it('C-02 the eight security-event categories match the implementation everywhere they are published', () => {
    expect(Object.keys(SECURITY_EVENT_CATEGORIES)).toEqual(CATEGORIES);
    expect(enumAfter(op('GET /security/events').text, '- name: category')).toEqual(CATEGORIES);
    expect(enumAfter(component('schemas', 'SecurityEvent'), 'category:')).toEqual(CATEGORIES);
    expect(enumAfter(component('schemas', 'SecuritySummary'), 'propertyNames:')).toEqual(CATEGORIES);
    for (const c of CATEGORIES) expect(HANDOFF).toContain(c);
    expect(YAML).not.toMatch(/- APPROVALS\n/);
  });

  it('C-03 ROLE_CONFLICT is 422 (not 409), in the contract and in the code', () => {
    expect(component('responses', 'E422')).toContain('ROLE_CONFLICT');
    expect(component('responses', 'E409')).not.toContain('ROLE_CONFLICT');
    expect(YAML).not.toMatch(/409 ROLE_CONFLICT/);
    expect(HANDOFF).toMatch(/422 `?ROLE_CONFLICT/);
    const exec = SRC('governance-executor.ts');
    const uses = exec.match(/ADMIN_ERROR\.ROLE_CONFLICT, HttpStatus\.[A-Z_]+/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    expect(new Set(uses)).toEqual(new Set(['ADMIN_ERROR.ROLE_CONFLICT, HttpStatus.UNPROCESSABLE_ENTITY']));
  });

  it('C-04 APPROVAL_EXPIRED and RESOURCE_VERSION_STALE are 409; no A2 operation documents or emits 410/412', () => {
    const e409 = component('responses', 'E409');
    expect(e409).toContain('APPROVAL_EXPIRED');
    expect(e409).toContain('RESOURCE_VERSION_STALE');
    expect(YAML).not.toMatch(/\n {4}E41[02]:\n/);
    for (const o of ops) expect(o.codes.filter((c) => c === '410' || c === '412')).toEqual([]);
    const governance = readdirSync(__dirname).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'));
    for (const f of governance) expect(SRC(f)).not.toMatch(/HttpStatus\.(GONE|PRECONDITION_FAILED)\b/);
    expect(SRC('approval.service.ts')).toMatch(/HttpStatus\.CONFLICT, ADMIN_ERROR\.APPROVAL_EXPIRED/);
    expect(SRC(join('..', 'core', 'admin-errors.ts'))).toMatch(/HttpStatus\.CONFLICT, ADMIN_ERROR\.RESOURCE_VERSION_STALE/);
  });

  it('C-05 every operation with If-Match documents 409 and 428 (missing/invalid If-Match); step-up operations document 403 STEP_UP_INVALID', () => {
    expect(component('responses', 'E428')).toContain('PRECONDITION_REQUIRED');
    expect(component('responses', 'E403')).toContain('STEP_UP_INVALID');
    const withIfMatch = ops.filter((o) => o.params.includes('IfMatch'));
    expect(withIfMatch.length).toBeGreaterThan(10);
    for (const o of withIfMatch) expect([o.key, o.codes.includes('409'), o.codes.includes('428')]).toEqual([o.key, true, true]);
    for (const o of ops.filter((x) => x.params.includes('StepUp'))) expect([o.key, o.codes.includes('403')]).toEqual([o.key, true]);
    expect(SRC('approval.service.ts')).toMatch(/HttpStatus\.PRECONDITION_REQUIRED, ADMIN_ERROR\.PRECONDITION_REQUIRED/);
  });

  it('C-06 approval cancellation needs CSRF + If-Match only: no Idempotency-Key, no step-up — in the contract and in the code', () => {
    const cancel = op('POST /approvals/{id}/cancel');
    expect(cancel.params).toEqual(['ApprovalId', 'CsrfToken', 'IfMatch']);
    expect(cancel.body).toBe('CancelBody');
    expect(component('schemas', 'CancelBody')).not.toMatch(/required:/);
    for (const k of ['POST /approvals/{id}/approve', 'POST /approvals/{id}/reject']) {
      expect(op(k).params).toEqual(['ApprovalId', 'CsrfToken', 'IdempotencyKey', 'IfMatch', 'StepUp']);
    }
    const svc = SRC('approval.service.ts');
    const start = svc.indexOf('  async cancel(');
    const end = svc.indexOf('\n  }\n', start);
    const body = svc.slice(start, end);
    expect(body.length).toBeGreaterThan(100);
    expect(body).not.toMatch(/idempotencyKey|IDEMPOTENCY_KEY_REQUIRED|stepUp|consumeGrant/);
    expect(body).toMatch(/PRECONDITION_REQUIRED/);
  });

  it('C-07 the maker request / decision / independent recovery statuses the frontend relies on are unchanged (202 / 200 / 200)', () => {
    expect(op('POST /staff/{staffId}/suspend').codes).toContain('202');
    expect(op('POST /approvals/{id}/approve').codes).toContain('200');
    expect(op('POST /staff/{staffId}/recovery-authorization').codes).toContain('200');
    expect(op('POST /staff/{staffId}/recovery-authorization').params).toEqual(expect.arrayContaining(['IdempotencyKey', 'IfMatch', 'StepUp']));
  });
});
