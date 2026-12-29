import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_CREDENTIAL, ADMIN_CSRF, ADMIN_PERMISSION, ADMIN_PRE_SESSION, ADMIN_SELF_SERVICE } from '../core/admin-decorators';
import { AdminGovernanceController } from './admin-governance.controller';

/**
 * docs/admin/ADMIN_A2_GOVERNANCE_OPENAPI.yaml must describe exactly the implemented governance routes: same 30
 * operations, same methods, and the same required permission per operation (x-starfetch-permission). Nothing invented.
 */
type Op = { key: string; permission: string };

function implementedOperations(): Op[] {
  const base = String(Reflect.getMetadata(PATH_METADATA, AdminGovernanceController) ?? '').replace(/^\/+|\/+$/g, '');
  const proto = AdminGovernanceController.prototype as unknown as Record<string, unknown>;
  const ops: Op[] = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    const handler = proto[name];
    if (name === 'constructor' || typeof handler !== 'function') continue;
    const path = Reflect.getMetadata(PATH_METADATA, handler);
    const method = Reflect.getMetadata(METHOD_METADATA, handler);
    if (path === undefined || method === undefined) continue;
    const full = `/${base}/${String(path).replace(/^\/+/, '')}`.replace(/\/+/g, '/').replace(/:([A-Za-z]+)/g, '{$1}');
    expect(full.startsWith('/admin/')).toBe(true);
    const perm = Reflect.getMetadata(ADMIN_PERMISSION, handler);
    ops.push({ key: `${RequestMethod[method as number]} ${full.slice('/admin'.length)}`, permission: typeof perm === 'string' ? perm : 'SELF_SERVICE' });
  }
  return ops.sort((a, b) => a.key.localeCompare(b.key));
}

function documentedOperations(): Op[] {
  const yaml = readFileSync(join(__dirname, '..', '..', '..', '..', 'docs', 'admin', 'ADMIN_A2_GOVERNANCE_OPENAPI.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const paths = yaml.slice(yaml.indexOf('\npaths:\n'), yaml.indexOf('\ncomponents:\n'));
  const ops: Op[] = [];
  let current = '';
  let last: Op | null = null;
  for (const line of paths.split('\n')) {
    const p = /^ {2}(\/[^:]+):\s*$/.exec(line);
    if (p) current = p[1];
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m) {
      last = { key: `${m[1].toUpperCase()} ${current}`, permission: '' };
      ops.push(last);
    }
    const x = /^ {6}x-starfetch-permission:\s*(\S+)\s*$/.exec(line);
    if (x && last) last.permission = x[1];
  }
  return ops.sort((a, b) => a.key.localeCompare(b.key));
}

describe('Admin A2 governance OpenAPI ↔ controller parity', () => {
  it('documents exactly the 30 implemented operations with their required permission', () => {
    const impl = implementedOperations();
    expect(impl).toHaveLength(30);
    expect(documentedOperations()).toEqual(impl);
  });
});

describe('R1 — every governance route is explicitly classified', () => {
  const proto = AdminGovernanceController.prototype as unknown as Record<string, unknown>;
  const handlers = Object.getOwnPropertyNames(proto)
    .map((name) => [name, proto[name]] as const)
    .filter(([n, h]) => n !== 'constructor' && typeof h === 'function' && Reflect.getMetadata(PATH_METADATA, h as object) !== undefined);

  it('finds all 30 route handlers', () => expect(handlers).toHaveLength(30));

  it.each(handlers.map(([n, h]) => [n, h] as const))('%s', (_name, h) => {
    const fn = h as object;
    const classes = [ADMIN_PRE_SESSION, ADMIN_SELF_SERVICE, ADMIN_PERMISSION].filter((k) => Reflect.getMetadata(k, fn) !== undefined);
    expect(classes).toHaveLength(1);
    expect(classes[0]).not.toBe(ADMIN_PRE_SESSION);
    const credential = Reflect.getMetadata(ADMIN_CREDENTIAL, fn) ?? Reflect.getMetadata(ADMIN_CREDENTIAL, AdminGovernanceController);
    expect(credential).toBe('session');
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
    if (method !== 'GET') expect(Reflect.getMetadata(ADMIN_CSRF, fn)).toBe(true);
  });
});
