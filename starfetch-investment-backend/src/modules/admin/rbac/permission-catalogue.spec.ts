import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  A0_ADDITIONAL_PERMISSION_KEYS,
  A4A5_PROPOSED_PERMISSION_KEYS,
  A8A9_PROPOSED_PERMISSION_KEYS,
  A4A5_SUPER_ADMIN_FORBIDDEN_ADDITIONS,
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
const m45 = readdirSync(migrationDir).find((d) => d.endsWith('_admin_a4a5_products_ledger'))!;
const a4a5Sql = readFileSync(join(migrationDir, m45, 'migration.sql'), 'utf8');
// 0.5.0: migration 27 seeds the fourth proposed key (money-flows.verify) and replaces the deny-list function again (29 → 30).
const m27 = readdirSync(migrationDir).find((d) => d.endsWith('_admin_a4a5_final_policy'))!;
const finalPolicySql = readFileSync(join(migrationDir, m27, 'migration.sql'), 'utf8');
// Operational closeout: migration 30 seeds the two WHT remittance keys and replaces the deny-list function again (30 → 32).
const m30 = readdirSync(migrationDir).find((d) => d.endsWith('_admin_a4a5_wht_remittance'))!;
const whtSql = readFileSync(join(migrationDir, m30, 'migration.sql'), 'utf8');
const m31 = readdirSync(migrationDir).find((d) => d.endsWith('_admin_a8a9_documents_support_exports_settings'))!;
const a8a9Sql = readFileSync(join(migrationDir, m31, 'migration.sql'), 'utf8');
const m32 = readdirSync(migrationDir).find((d) => d.endsWith('_admin_sa_full_authority'))!;
const saFullSql = readFileSync(join(migrationDir, m32, 'migration.sql'), 'utf8');
const forbiddenKeysIn = (sql: string, marker: string): string[] => {
  const fn = sql.slice(sql.indexOf(marker));
  const body = fn.slice(fn.indexOf('ARRAY['), fn.indexOf(']::text[]'));
  return [...body.matchAll(/'([a-z0-9.-]+)'/g)].map((m) => m[1]);
};

describe('permission catalogue lock-step', () => {
  it('has 83 frontend keys + A0 additions + the 6 A4/A5 proposed keys (0.5.0: + money-flows.verify; m30: + finance.wht.prepare / finance.wht.approve), all unique', () => {
    expect(FRONTEND_PERMISSION_KEYS).toHaveLength(83);
    expect(A4A5_PROPOSED_PERMISSION_KEYS).toHaveLength(6);
    expect(new Set(ALL_PERMISSION_KEYS).size).toBe(ALL_PERMISSION_KEYS.length);
    expect(A8A9_PROPOSED_PERMISSION_KEYS).toEqual(['support.internal-notes.write']);
    expect(ALL_PERMISSION_KEYS).toHaveLength(83 + A0_ADDITIONAL_PERMISSION_KEYS.length + A4A5_PROPOSED_PERMISSION_KEYS.length + A8A9_PROPOSED_PERMISSION_KEYS.length);
  });

  it('matches the PERMISSIONS map in the merged frontend contracts (when the monorepo is present)', () => {
    const contracts = join(backendRoot, '..', 'starfetch-investment-frontend', 'lib', 'admin-api', 'contracts.ts');
    if (!existsSync(contracts)) return; // backend-only checkout: the fixed list above is the contract
    const src = readFileSync(contracts, 'utf8');
    const block = src.slice(src.indexOf('export const PERMISSIONS'), src.indexOf('export const LEGACY_PERMISSION_KEYS'));
    const keys = [...block.matchAll(/:\s*'([a-z0-9.-]+)'/g)].map((m) => m[1]);
    expect(new Set(keys)).toEqual(new Set(FRONTEND_PERMISSION_KEYS));
  });

  it('matches the M1 + A4/A5 staff_permissions seeds exactly (same keys, same non-grantable flags)', () => {
    const seed = [
      ...migrationSql.matchAll(/\('([a-z0-9.-]+)', (true|false), '(frontend|a0-additional)'\)/g),
      ...a4a5Sql.matchAll(/\('([a-z0-9.-]+)', (true|false), '(a4a5-proposed)'\)/g),
      ...finalPolicySql.matchAll(/\('([a-z0-9.-]+)', (true|false), '(a4a5-proposed)'\)/g),
      ...whtSql.matchAll(/\('([a-z0-9.-]+)', (true|false), '(a4a5-proposed)'\)/g),
      ...a8a9Sql.matchAll(/\('([a-z0-9.-]+)', (true|false), '(a8a9-proposed)'\)/g),
    ];
    expect(seed.filter((m) => m[3] === 'a4a5-proposed').map((m) => m[1])).toEqual([...A4A5_PROPOSED_PERMISSION_KEYS]);
    expect(seed.filter((m) => m[3] === 'a8a9-proposed').map((m) => m[1])).toEqual([...A8A9_PROPOSED_PERMISSION_KEYS]);
    expect(seed).toHaveLength(ALL_PERMISSION_KEYS.length);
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

  it('A4/A5: the proposed keys are in no role baseline (POL-09 PENDING)', () => {
    for (const [role, perms] of Object.entries(ROLE_BASELINE_V1)) {
      for (const k of [...A4A5_PROPOSED_PERMISSION_KEYS, ...A8A9_PROPOSED_PERMISSION_KEYS]) expect({ role, k, held: perms.includes(k) }).toEqual({ role, k, held: false });
    }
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

  it('SA-FULL-AUTHORITY-V1 keeps the reviewed role baseline immutable and grants full authority only through the active-role release gate', () => {
    expect(ROLE_BASELINE_V1.SUPER_ADMIN).toHaveLength(36);
    expect(SUPER_ADMIN_FORBIDDEN_PERMISSIONS).toHaveLength(32);
    expect(saFullSql).toContain("'SUPER_ADMIN_SINGLE_ACTOR_V1'");
    expect(saFullSql).toContain('admin_is_super_admin_single_actor_request');
    expect(saFullSql).not.toMatch(/CREATE OR REPLACE FUNCTION "staff_super_admin_forbidden_permissions"/);
  });

  it('migrations 1–31 and the gate-off role-definition path retain the historical Super Admin deny-list', () => {
    const original = forbiddenKeysIn(hardeningSql, 'CREATE FUNCTION "staff_super_admin_forbidden_permissions"');
    const historicalLatest = forbiddenKeysIn(whtSql, 'CREATE OR REPLACE FUNCTION "staff_super_admin_forbidden_permissions"');
    expect(original).toHaveLength(27);
    expect(historicalLatest).toHaveLength(32);
    expect([...historicalLatest].sort()).toEqual([...original, ...A4A5_SUPER_ADMIN_FORBIDDEN_ADDITIONS].sort());
    expect([...historicalLatest].sort()).toEqual([...SUPER_ADMIN_FORBIDDEN_PERMISSIONS].sort());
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

  it('SA-FULL-AUTHORITY-V1 gives every catalogue permission to an ACTIVE assigned Super Admin only when the policy release gate is on', async () => {
    const db = mk({ status: 'ACTIVE', roles: ['SUPER_ADMIN'] });
    const config = { superAdminFullAuthorityEnabled: true } as never;
    const r = await new PermissionResolver(db, clock, config).resolve(STAFF);
    expect(r).toEqual({ roles: ['SUPER_ADMIN'], permissions: ALL_PERMISSION_KEYS.filter((key) => !(NON_GRANTABLE_PERMISSION_KEYS as readonly string[]).includes(key)).sort() });
    expect((db as unknown as { staffRoleDefinition: { findMany: jest.Mock } }).staffRoleDefinition.findMany).not.toHaveBeenCalled();
  });

  it('the full-authority gate does not bypass approved, effective role definitions for non-Super-Admin roles', async () => {
    const db = mk({ status: 'ACTIVE', roles: ['AUDITOR'], defs: [{ roleKey: 'AUDITOR', status: 'APPROVED', approvalId: APPROVAL, effectiveAt: NOW, version: 1, permissions: ['audit.read'] }] });
    const r = await new PermissionResolver(db, clock, { superAdminFullAuthorityEnabled: true } as never).resolve(STAFF);
    expect(r).toEqual({ roles: ['AUDITOR'], permissions: ['audit.read'] });
  });

  it('R-01: outside the Super Admin full-authority release, a baseline, an unlinked or a not-yet-effective definition confers nothing', async () => {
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
