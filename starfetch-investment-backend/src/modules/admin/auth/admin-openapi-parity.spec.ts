import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ADMIN_CREDENTIAL,
  ADMIN_CSRF,
  ADMIN_PERMISSION,
  ADMIN_PRE_SESSION,
  ADMIN_SELF_SERVICE,
} from '../core/admin-decorators';
import { AdminAuthController } from './admin-auth.controller';

/**
 * docs/admin/ADMIN_A1_OPENAPI.yaml must describe exactly the implemented
 * routes (A1 item 17): same 22 operations (21 A1 + GET mfa/factors from hardening H-10), same methods, nothing invented.
 */
function implementedOperations(): string[] {
  const base = String(Reflect.getMetadata(PATH_METADATA, AdminAuthController) ?? '').replace(/^\/+|\/+$/g, '');
  const proto = AdminAuthController.prototype as unknown as Record<string, unknown>;
  const ops: string[] = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    const handler = proto[name];
    if (name === 'constructor' || typeof handler !== 'function') continue;
    const path = Reflect.getMetadata(PATH_METADATA, handler);
    const method = Reflect.getMetadata(METHOD_METADATA, handler);
    if (path === undefined || method === undefined) continue;
    const full = `/${base}/${String(path).replace(/^\/+/, '')}`.replace(/\/+/g, '/').replace(/:([A-Za-z]+)/g, '{$1}');
    // The OpenAPI server URL already ends in /api/v1/admin.
    expect(full.startsWith('/admin/')).toBe(true);
    ops.push(`${RequestMethod[method as number]} ${full.slice('/admin'.length)}`);
  }
  return ops.sort();
}

function documentedOperations(): string[] {
  const yaml = readFileSync(join(__dirname, '..', '..', '..', '..', 'docs', 'admin', 'ADMIN_A1_OPENAPI.yaml'), 'utf8').replace(/\r\n/g, '\n');
  const paths = yaml.slice(yaml.indexOf('\npaths:\n'), yaml.indexOf('\ncomponents:\n'));
  const ops: string[] = [];
  let current = '';
  for (const line of paths.split('\n')) {
    const p = /^ {2}(\/[^:]+):\s*$/.exec(line);
    if (p) current = p[1];
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m) ops.push(`${m[1].toUpperCase()} ${current}`);
  }
  return ops.sort();
}

describe('Admin A1 OpenAPI ↔ controller parity', () => {
  it('documents exactly the 22 implemented operations', () => {
    const impl = implementedOperations();
    expect(impl).toHaveLength(22);
    expect(documentedOperations()).toEqual(impl);
  });
});

/**
 * R1 (permission matrix §7): every admin route declares exactly one access
 * classification — @PreSession, @StaffSelfService or @RequirePermission — and
 * one credential kind. Session routes are never @PreSession; every mutating
 * route that carries a credential requires CSRF. A new undecorated route fails here.
 */
describe('R1 — every admin route is explicitly classified', () => {
  const proto = AdminAuthController.prototype as unknown as Record<string, unknown>;
  const handlers = Object.getOwnPropertyNames(proto)
    .map((name) => [name, proto[name]] as const)
    .filter(([n, h]) => n !== 'constructor' && typeof h === 'function' && Reflect.getMetadata(PATH_METADATA, h as object) !== undefined);

  it('finds all 22 route handlers', () => expect(handlers).toHaveLength(22));

  it.each(handlers.map(([n, h]) => [n, h] as const))('%s', (_name, h) => {
    const fn = h as object;
    const classes = [ADMIN_PRE_SESSION, ADMIN_SELF_SERVICE, ADMIN_PERMISSION].filter((k) => Reflect.getMetadata(k, fn) !== undefined);
    expect(classes).toHaveLength(1);
    const credential = Reflect.getMetadata(ADMIN_CREDENTIAL, fn);
    expect(['none', 'challenge', 'session']).toContain(credential);
    if (credential === 'session') expect(classes[0]).not.toBe(ADMIN_PRE_SESSION);
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
    if (method !== 'GET' && credential !== 'none') expect(Reflect.getMetadata(ADMIN_CSRF, fn)).toBe(true);
    // A1 exposes no permission-gated business route (A2+).
    expect(Reflect.getMetadata(ADMIN_PERMISSION, fn)).toBeUndefined();
  });
});
