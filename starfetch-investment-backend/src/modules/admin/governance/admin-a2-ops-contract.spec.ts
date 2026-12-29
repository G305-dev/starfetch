import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_ERROR } from '../core/admin-errors';

/**
 * A4/A5 operational closeout — role-editor effective-version binding (contract 1.2.0-a2-ops ↔ implementation).
 * Runtime behaviour: test/admin-a4a5-ops-governance.e2e-spec.ts (OPS-C1 … OPS-C4).
 */
const ROOT = join(__dirname, '..', '..', '..', '..');
const YAML = readFileSync(join(ROOT, 'docs', 'admin', 'ADMIN_A2_GOVERNANCE_OPENAPI.yaml'), 'utf8').replace(/\r\n/g, '\n');
const HANDOFF = readFileSync(join(ROOT, 'docs', 'admin', 'EMMANUEL_ADMIN_A2_FRONTEND_HANDOFF.md'), 'utf8').replace(/\r\n/g, '\n');
const SRC = (f: string) => readFileSync(join(__dirname, f), 'utf8').replace(/\r\n/g, '\n');

/** Text of one components.<kind>.<name> block (same approach as admin-a2-contract.spec.ts; no YAML dependency). */
function component(kind: 'responses' | 'schemas', name: string): string {
  const start = YAML.indexOf(`\n    ${name}:\n`, YAML.indexOf(`\n  ${kind}:\n`));
  expect(start).toBeGreaterThan(0);
  const next = YAML.slice(start + 1).search(/\n {4}[A-Za-z0-9]+:\n/);
  return YAML.slice(start, next < 0 ? undefined : start + 1 + next);
}
/** Text of one path item. */
function pathItem(path: string): string {
  const start = YAML.indexOf(`\n  ${path}:\n`);
  expect(start).toBeGreaterThan(0);
  const next = YAML.slice(start + 1).search(/\n {2}\/[^\n]*:\n|\ncomponents:\n/);
  return YAML.slice(start, start + 1 + next);
}

describe('A2 ops contract 1.2.0-a2-ops — role-editor effective-version binding', () => {

  it('OPS-K1 the error code exists in the code and the contract', () => {
    expect(ADMIN_ERROR.ROLE_EFFECTIVE_VERSION_STALE).toBe('ROLE_EFFECTIVE_VERSION_STALE');
    expect(component('schemas', 'ErrorCode')).toMatch(/\n {6}- ROLE_EFFECTIVE_VERSION_STALE(\n|$)/);
    expect(component('responses', 'E409')).toContain('ROLE_EFFECTIVE_VERSION_STALE');
    expect(component('responses', 'E428')).toContain('expectedEffectiveVersion');
  });

  it('OPS-K2 request body and role read document the binding fields', () => {
    const body = component('schemas', 'RoleDefinitionBody');
    expect(body).toContain('      required:\n      - permissions\n      - reason\n      properties:');
    expect(body).toMatch(/\n {8}expectedEffectiveVersion:\n {10}type:\n {10}- integer\n {10}- 'null'\n {10}minimum: 1\n {10}maximum: 999999999\n/);
    const detail = component('schemas', 'RoleDetail');
    for (const f of ['etag', 'latestVersion', 'effectiveVersion', 'effectivePermissions', 'readAt']) expect(detail).toMatch(new RegExp(`\\n {8}${f}:\\n`));
    const op = pathItem('/roles/{roleKey}/definition-changes');
    for (const code of ['428', '409', '422']) expect(op).toContain(`        '${code}':\n`);
    for (const k of ['REMOVES_EFFECTIVE_PERMISSIONS', 'INITIAL_DEFINITION', 'ROLE_EFFECTIVE_VERSION_STALE', 'EMPTY_INITIAL_DEFINITION', 'EFFECTIVE_VERSION_CHANGED', 'NOT_REQUIRED', 'BOUND']) {
      expect(op).toContain(k);
    }
  });

  it('OPS-K3 the implementation emits exactly the documented statuses, codes and reason codes', () => {
    const svc = SRC('approval.service.ts');
    const start = svc.indexOf('  private async bindRoleDefinition(');
    const body = svc.slice(start, svc.indexOf('\n  }\n', start));
    expect(body).toMatch(/HttpStatus\.PRECONDITION_REQUIRED,\s*ADMIN_ERROR\.PRECONDITION_REQUIRED/);
    expect(body).toMatch(/HttpStatus\.CONFLICT, ADMIN_ERROR\.ROLE_EFFECTIVE_VERSION_STALE/);
    expect(body).toMatch(/HttpStatus\.UNPROCESSABLE_ENTITY, ADMIN_ERROR\.INVALID_STATE/);
    for (const s of ["'REMOVES_EFFECTIVE_PERMISSIONS'", "'INITIAL_DEFINITION'", "'EMPTY_INITIAL_DEFINITION'", "'BOUND'", "'NOT_REQUIRED'"]) expect(body).toContain(s);
    expect(svc).toContain("'EFFECTIVE_VERSION_CHANGED'");
    expect(svc).toContain("action: 'STAFF_APPROVAL_REQUEST_DENIED'");
  });

  it('OPS-K4 the handoff tells the editor exactly what to send and how to react', () => {
    expect(HANDOFF).toContain('### 6.4 Role editor: effective-version binding (1.2.0-a2-ops)');
    expect(HANDOFF).toContain('expectedEffectiveVersion: effectiveVersion');
    expect(HANDOFF).toContain('Start the checkbox state from **`effectivePermissions`**');
    for (const s of ['409 ROLE_EFFECTIVE_VERSION_STALE', '428 PRECONDITION_REQUIRED', 'EMPTY_INITIAL_DEFINITION', 'EFFECTIVE_VERSION_CHANGED', 'never auto-retry']) expect(HANDOFF).toContain(s);
  });
});
