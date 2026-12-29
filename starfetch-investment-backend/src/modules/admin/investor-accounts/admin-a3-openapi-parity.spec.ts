import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_CREDENTIAL, ADMIN_CSRF, ADMIN_PERMISSION, ADMIN_PRE_SESSION, ADMIN_SELF_SERVICE } from '../core/admin-decorators';
import { A3_APPROVAL_ACTIONS, ACCOUNT_STATUS_FILTERS, BLOCKER_FALLBACK_LABEL, BLOCKER_LABELS, BLOCKERS, blockerLabel, INVESTOR_IDENTITY_TYPES, KYC_STATUSES } from './investor-accounts.constants';
import { AdminInvestorAccountsController, InvestorAccountsFeatureGuard } from './admin-investor-accounts.controller';

/**
 * docs/admin/ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml must describe exactly the implemented A3 routes: same 13 operations,
 * same methods, the same required permission (x-starfetch-permission) and the same success status. Nothing invented.
 */
type Op = { key: string; permission: string; status: string };

const proto = AdminInvestorAccountsController.prototype as unknown as Record<string, unknown>;
const handlers = Object.getOwnPropertyNames(proto)
  .map((name) => [name, proto[name]] as const)
  .filter(([n, h]) => n !== 'constructor' && typeof h === 'function' && Reflect.getMetadata(PATH_METADATA, h as object) !== undefined);

function implementedOperations(): Op[] {
  const base = String(Reflect.getMetadata(PATH_METADATA, AdminInvestorAccountsController) ?? '').replace(/^\/+|\/+$/g, '');
  return handlers
    .map(([, h]) => {
      const fn = h as object;
      const full = `/${base}/${String(Reflect.getMetadata(PATH_METADATA, fn)).replace(/^\/+/, '')}`.replace(/\/+/g, '/').replace(/:([A-Za-z]+)/g, '{$1}');
      expect(full.startsWith('/admin/')).toBe(true);
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
      const code = Reflect.getMetadata(HTTP_CODE_METADATA, fn) as number | undefined;
      return { key: `${method} ${full.slice('/admin'.length)}`, permission: String(Reflect.getMetadata(ADMIN_PERMISSION, fn)), status: String(code ?? (method === 'POST' ? 201 : 200)) };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
}

function documented() {
  const text = readFileSync(join(__dirname, '..', '..', '..', '..', 'docs', 'admin', 'ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const paths = text.slice(text.indexOf('\npaths:\n'), text.indexOf('\ncomponents:\n'));
  const ops: Array<Op & { actions: string[] }> = [];
  let current = '';
  let last: (Op & { actions: string[] }) | null = null;
  let inResponses = false;
  let inActions = false;
  for (const line of paths.split('\n')) {
    const p = /^ {2}(\/[^:]+):\s*$/.exec(line);
    if (p) current = p[1];
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m) {
      last = { key: `${m[1].toUpperCase()} ${current}`, permission: '', status: '', actions: [] };
      ops.push(last);
      inResponses = false;
    }
    if (!last) continue;
    const x = /^ {6}x-starfetch-permission:\s*(\S+)\s*$/.exec(line);
    if (x) last.permission = x[1];
    if (/^ {6}[^\s-]/.test(line)) {
      inResponses = /^ {6}responses:\s*$/.test(line);
      inActions = /^ {6}x-starfetch-approval-actions:\s*$/.test(line);
    }
    const a = /^ {6}- (\S+)\s*$/.exec(line);
    if (inActions && a) last.actions.push(a[1]);
    const s = /^ {8}'?(2\d\d)'?:\s*$/.exec(line);
    if (inResponses && s && !last.status) last.status = s[1];
  }
  return ops.sort((a, b) => a.key.localeCompare(b.key));
}

describe('Admin A3 investor-accounts OpenAPI ↔ controller parity', () => {
  it('documents exactly the 13 implemented operations with their permission and success status', () => {
    const impl = implementedOperations();
    expect(impl).toHaveLength(13);
    expect(documented().map(({ key, permission, status }) => ({ key, permission, status }))).toEqual(impl);
  });

  it('documents every A3 approval action exactly once across the maker routes', () => {
    const actions = documented().flatMap((o) => o.actions).sort();
    expect(actions).toEqual(Object.keys(A3_APPROVAL_ACTIONS).sort());
  });
});

describe('every A3 route is explicitly classified and feature-gated', () => {
  it('finds all 13 route handlers', () => expect(handlers).toHaveLength(13));

  it('the class runs the A3 feature guard', () => {
    const guards = (Reflect.getMetadata(GUARDS_METADATA, AdminInvestorAccountsController) ?? []) as unknown[];
    expect(guards).toContain(InvestorAccountsFeatureGuard);
  });

  it.each(handlers.map(([n, h]) => [n, h] as const))('%s', (_name, h) => {
    const fn = h as object;
    const classes = [ADMIN_PRE_SESSION, ADMIN_SELF_SERVICE, ADMIN_PERMISSION].filter((k) => Reflect.getMetadata(k, fn) !== undefined);
    expect(classes).toEqual([ADMIN_PERMISSION]);
    const credential = Reflect.getMetadata(ADMIN_CREDENTIAL, fn) ?? Reflect.getMetadata(ADMIN_CREDENTIAL, AdminInvestorAccountsController);
    expect(credential).toBe('session');
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
    if (method !== 'GET') expect(Reflect.getMetadata(ADMIN_CSRF, fn)).toBe(true);
  });
});

describe('A3 contract parity (acceptance correction P1-4)', () => {
  const dir = join(__dirname, '..', '..', '..', '..', 'docs', 'admin');
  const json = JSON.parse(readFileSync(join(dir, 'ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.json'), 'utf8')) as {
    paths: Record<string, Record<string, { 'x-starfetch-permission': string; parameters: Array<{ $ref?: string }> }>>;
    components: { schemas: Record<string, { type?: string; enum?: string[] }>; parameters: Record<string, { required?: boolean }> };
    'x-starfetch-blocker-labels': Record<string, string>;
    'x-starfetch-blocker-fallback-label': string;
  };

  it('the JSON rendering describes the same operations and permissions as the YAML (one generator, two renderings)', () => {
    const fromJson = Object.entries(json.paths)
      .flatMap(([path, ops]) => Object.entries(ops).map(([m, op]) => ({ key: `${m.toUpperCase()} ${path}`, permission: op['x-starfetch-permission'] })))
      .sort((a, b) => a.key.localeCompare(b.key));
    expect(fromJson).toEqual(documented().map(({ key, permission }) => ({ key, permission })));
  });

  it('Blocker is a string union equal to the runtime BLOCKERS; every code has the runtime English label; unknown codes get the fallback', () => {
    const b = json.components.schemas.Blocker;
    expect(b.type).toBe('string');
    expect([...(b.enum ?? [])].sort()).toEqual(Object.keys(BLOCKERS).sort());
    expect(json['x-starfetch-blocker-labels']).toEqual(BLOCKER_LABELS);
    expect(json['x-starfetch-blocker-fallback-label']).toBe(BLOCKER_FALLBACK_LABEL);
    for (const code of Object.keys(BLOCKERS)) expect(blockerLabel(code)).toBe(BLOCKER_LABELS[code as keyof typeof BLOCKER_LABELS]);
    expect(blockerLabel('A_CODE_ADDED_LATER')).toBe(BLOCKER_FALLBACK_LABEL);
    expect(blockerLabel('constructor')).toBe(BLOCKER_FALLBACK_LABEL); // no prototype lookups
    expect(new Set(Object.values(BLOCKER_LABELS)).size).toBe(Object.keys(BLOCKER_LABELS).length); // deterministic and distinct
  });

  it('bank adoption requires an explicit If-Match (428 when missing), like every other maker request', () => {
    const op = json.paths['/accounts/{accountId}/bank-details/change-requests'].post;
    expect(op.parameters.map((p) => p.$ref)).toContain('#/components/parameters/IfMatch');
    expect(json.components.parameters.IfMatch.required).toBe(true);
  });

  it('investor list enums (row fields and query filters) equal the backend constants; JOINT is never an identity type', () => {
    const doc = json as unknown as {
      paths: Record<string, { get: { parameters: Array<{ name?: string; schema?: { enum?: string[] } }> } }>;
      components: { schemas: Record<string, { properties?: Record<string, { enum?: string[] }> }> };
    };
    const row = doc.components.schemas.InvestorItem.properties ?? {};
    const filter = (name: string) => doc.paths['/investors'].get.parameters.find((p) => p.name === name)?.schema?.enum;
    expect(row.accountType?.enum).toEqual([...INVESTOR_IDENTITY_TYPES]);
    expect(filter('accountType')).toEqual([...INVESTOR_IDENTITY_TYPES]);
    expect(row.accountStatus?.enum).toEqual([...ACCOUNT_STATUS_FILTERS]);
    expect(filter('accountStatus')).toEqual([...ACCOUNT_STATUS_FILTERS]);
    expect(filter('kycStatus')).toEqual([...KYC_STATUSES]);
    expect(filter('jointMember')).toEqual(['true', 'false']);
    expect(INVESTOR_IDENTITY_TYPES).not.toContain('JOINT');
  });
});
