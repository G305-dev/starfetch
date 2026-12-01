import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  A0_ADDITIONAL_PERMISSION_KEYS,
  ALL_PERMISSION_KEYS,
  FRONTEND_PERMISSION_KEYS,
  NON_GRANTABLE_PERMISSION_KEYS,
  ROLE_BASELINE_V1,
  STAFF_ROLE_KEYS,
  SUPER_ADMIN_FORBIDDEN_PERMISSIONS,
} from './permission-catalogue';
import { PermissionResolver } from './permission.resolver';

/** [SYNTHETIC — static + mocked DB] A1 item 13. */

const backendRoot = join(__dirname, '..', '..', '..', '..');
const migrationDir = join(backendRoot, 'prisma', 'migrations');
const m1 = readdirSync(migrationDir).find((d) => d.endsWith('_admin_a1_staff_security_foundation'))!;
const migrationSql = readFileSync(join(migrationDir, m1, 'migration.sql'), 'utf8');
const mh = readdirSync(migrationDir).find((d) => d.endsWith('_admin_a1_security_hardening'))!;
const hardeningSql = readFileSync(join(migrationDir, mh, 'migration.sql'), 'utf8');

describe('permission catalogue lock-step', () => {
  it('has 83 frontend keys + A0 additions, all unique', () => {
    expect(FRONTEND_PERMISSION_KEYS).toHaveLength(83);
    expect(new Set(ALL_PERMISSION_KEYS).size).toBe(ALL_PERMISSION_KEYS.length);
    expect(ALL_PERMISSION_KEYS).toHaveLength(83 + A0_ADDITIONAL_PERMISSION_KEYS.length);
  });

  it('matches the PERMISSIONS map in the merged frontend contracts (when the monorepo is present)', () => {
    const contracts = join(backendRoot, '..', 'starfetch-investment-frontend', 'lib', 'admin-api', 'contracts.ts');
    if (!existsSync(contracts)) return; // backend-only checkout: the fixed list above is the contract
    const src = readFileSync(contracts, 'utf8');
    const block = src.slice(src.indexOf('export const PERMISSIONS'), src.indexOf('export const LEGACY_PERMISSION_KEYS'));
    const keys = [...block.matchAll(/:\s*'([a-z0-9.-]+)'/g)].map((m) => m[1]);
    expect(new Set(keys)).toEqual(new Set(FRONTEND_PERMISSION_KEYS));
  });

  it('matches the M1 staff_permissions seed exactly (same keys, same non-grantable flags)', () => {
    const seed = [...migrationSql.matchAll(/\('([a-z0-9.-]+)', (true|false), '(frontend|a0-additional)'\)/g)];
    expect(new Set(seed.map((m) => m[1]))).toEqual(new Set(ALL_PERMISSION_KEYS));
    const nonGrantable = seed.filter((m) => m[2] === 'true').map((m) => m[1]);
    expect(new Set(nonGrantable)).toEqual(new Set(NON_GRANTABLE_PERMISSION_KEYS));
  });

  it('seeds role definitions only (UNAPPROVED_BASELINE v1) and no role assignments', () => {
    for (const role of STAFF_ROLE_KEYS) {
      expect(migrationSql).toMatch(new RegExp(`'${role}', 1, '\\{[^']*\\}'::text\\[\\], 'UNAPPROVED_BASELINE', NULL, NULL`));
    }
    expect(migrationSql).not.toMatch(/INSERT INTO "staff_role_assignments"/);
    expect(migrationSql).not.toMatch(/INSERT INTO "staff_accounts"/);
  });

  it('no role holds a non-grantable or unknown key; no global approvals.approve', () => {
    const known = new Set(ALL_PERMISSION_KEYS);
    for (const [role, perms] of Object.entries(ROLE_BASELINE_V1)) {
      for (const p of perms) {
        expect({ role, p, known: known.has(p) }).toEqual({ role, p, known: true });
        expect(NON_GRANTABLE_PERMISSION_KEYS as readonly string[]).not.toContain(p);
      }
    }
  });

  it('D-46: Super Admin holds no financial or compliance approval', () => {
    const sa = ROLE_BASELINE_V1.SUPER_ADMIN;
    const approvals = sa.filter((p) => /\.(approve|final|book|verify)$/.test(p) || p.includes('compliance'));
    expect(new Set(approvals)).toEqual(new Set(['settings.change.approve', 'staff.permissions.approve', 'staff.mfa.reset.approve']));
    for (const p of sa) expect(p).not.toMatch(/^(investments|transactions|portfolios|kyc|payouts|reconciliation)\.[a-z.-]*(approve|book|verify|final)/);
  });

  it('H-08: the 27-key Super Admin deny-list equals the database function exactly, uses known keys, and the reviewed SA baseline holds none of them', () => {
    const fn = hardeningSql.slice(hardeningSql.indexOf('CREATE FUNCTION "staff_super_admin_forbidden_permissions"'));
    const body = fn.slice(fn.indexOf('ARRAY['), fn.indexOf(']::text[]'));
    const sqlKeys = [...body.matchAll(/'([a-z0-9.-]+)'/g)].map((m) => m[1]);
    expect(SUPER_ADMIN_FORBIDDEN_PERMISSIONS).toHaveLength(27);
    expect(new Set(SUPER_ADMIN_FORBIDDEN_PERMISSIONS).size).toBe(27);
    expect([...sqlKeys].sort()).toEqual([...SUPER_ADMIN_FORBIDDEN_PERMISSIONS].sort());
    const known = new Set(ALL_PERMISSION_KEYS);
    for (const k of SUPER_ADMIN_FORBIDDEN_PERMISSIONS) expect({ k, known: known.has(k) }).toEqual({ k, known: true });
    expect(ROLE_BASELINE_V1.SUPER_ADMIN.filter((p) => (SUPER_ADMIN_FORBIDDEN_PERMISSIONS as readonly string[]).includes(p))).toEqual([]);
    expect(ROLE_BASELINE_V1.SUPER_ADMIN).toHaveLength(36);
  });
});

describe('PermissionResolver (deny by default, DB-resolved)', () => {
  const STAFF = '55555555-5555-4555-8555-555555555555';
  type Def = { roleKey: string; status: string; approvalId?: string | null; effectiveAt: Date | null; permissions: string[]; version: number };
  const APPROVAL = '66666666-6666-4666-8666-666666666666';
  const NOW = new Date('2026-11-27T10:00:00.000Z');
  const clock = { now: () => NOW };
  const mk = (o: { status?: string; roles?: string[]; defs?: Def[] }) =>
    ({
      staffAccount: { findUnique: jest.fn().mockResolvedValue(o.status ? { status: o.status } : null) },
      staffRoleAssignment: { findMany: jest.fn().mockResolvedValue((o.roles ?? []).map((roleKey) => ({ roleKey }))) },
      staffRoleDefinition: { findMany: jest.fn().mockResolvedValue(o.defs ?? []) },
    }) as never;

  it('returns nothing for unknown, suspended or role-less staff', async () => {
    expect(await new PermissionResolver(mk({})).resolve(STAFF)).toEqual({ roles: [], permissions: [] });
    expect(await new PermissionResolver(mk({ status: 'SUSPENDED', roles: ['SUPER_ADMIN'] })).resolve(STAFF)).toEqual({ roles: [], permissions: [] });
    expect(await new PermissionResolver(mk({ status: 'ACTIVE' })).resolve(STAFF)).toEqual({ roles: [], permissions: [] });
  });

  it('uses the APPROVED, effective definition and strips unknown / non-grantable keys', async () => {
    const r = await new PermissionResolver(
      mk({
        status: 'ACTIVE',
        roles: ['AUDITOR', 'NOT_A_ROLE'],
        defs: [
          { roleKey: 'AUDITOR', status: 'APPROVED', approvalId: APPROVAL, effectiveAt: NOW, version: 2, permissions: ['audit.read', 'approvals.approve', 'made.up'] },
          { roleKey: 'AUDITOR', status: 'UNAPPROVED_BASELINE', effectiveAt: null, version: 1, permissions: ['admin.dashboard.read'] },
        ],
      }),
      clock,
    ).resolve(STAFF);
    expect(r).toEqual({ roles: ['AUDITOR'], permissions: ['audit.read'] });
  });

  it('H-08 / R-01: no fallback — a baseline, an unlinked or a not-yet-effective definition confers nothing; the query asks for approved + effective only', async () => {
    const db = mk({
      status: 'ACTIVE',
      roles: ['AUDITOR', 'SUPER_ADMIN'],
      defs: [
        { roleKey: 'AUDITOR', status: 'UNAPPROVED_BASELINE', effectiveAt: null, version: 1, permissions: ['audit.read'] },
        { roleKey: 'AUDITOR', status: 'APPROVED', approvalId: null, effectiveAt: NOW, version: 3, permissions: ['audit.read'] },
        { roleKey: 'SUPER_ADMIN', status: 'APPROVED', approvalId: APPROVAL, effectiveAt: new Date(NOW.getTime() + 1), version: 2, permissions: ['staff.read'] },
      ],
    });
    expect(await new PermissionResolver(db, clock).resolve(STAFF)).toEqual({ roles: ['AUDITOR', 'SUPER_ADMIN'], permissions: [] });
    const where = (db as unknown as { staffRoleDefinition: { findMany: jest.Mock } }).staffRoleDefinition.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ roleKey: { in: ['AUDITOR', 'SUPER_ADMIN'] }, status: 'APPROVED', approvalId: { not: null }, effectiveAt: { lte: NOW } });
  });

  it('isGrantable is false for non-grantable and unknown keys', () => {
    expect(PermissionResolver.isGrantable('approvals.approve')).toBe(false);
    expect(PermissionResolver.isGrantable('nope')).toBe(false);
    expect(PermissionResolver.isGrantable('audit.read')).toBe(true);
  });
});
