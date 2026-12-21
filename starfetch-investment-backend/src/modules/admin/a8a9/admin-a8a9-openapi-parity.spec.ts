import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_CSRF, ADMIN_PERMISSION } from '../core/admin-decorators';
import { ALL_PERMISSION_KEYS } from '../rbac/permission-catalogue';
import { A8A9_FEATURE_GUARDS, A8A9_GUARD_FEATURE } from './a8a9-common';
import {
  A8A9_CONTROLLERS,
  AdminA8AuditLogsController,
  AdminA8DashboardController,
  AdminA8DocumentDownloadsController,
  AdminA8DocumentsController,
  AdminA8ReportsController,
  AdminA8SupportController,
  AdminA8SupportIntakeController,
  AdminA9SettingsController,
} from './admin-a8a9.controllers';
import {
  A8A9_APPROVAL_ACTIONS,
  A8A9_AUDIT_ACTIONS,
  A8A9_BLOCKERS,
  A8A9_FLAGS,
  A8A9_LIMITS,
  A8A9_PROPOSED_PERMISSION_KEYS,
  A8A9_ROUTES,
  AUDIT_EXPORT_COLUMNS,
  D34_WATERMARK_APPROVED,
  D35_SUPPORT_INTAKE_APPROVED,
  D45_RETENTION_AND_SLA_APPROVED,
  DASHBOARD_TILES,
  DEFAULT_GENERAL_SETTINGS,
  DEFAULT_SECURITY_SETTINGS,
  REPORT_CATALOGUE,
  SECURITY_FLOORS,
  SETTINGS_BOUNDS,
  SUPER_ADMIN_CHECKED_ACTIONS,
} from './a8a9.constants';

/**
 * docs/admin/ADMIN_A8_A9_OPENAPI.{yaml,json} (contract 0.8.1-a8a9, frozen for the frontend handoff) must describe exactly
 * the implemented A8 / A9 routes: 27 operations — method, path, success status, permission, feature, feature guard,
 * guard order and CSRF — and the runtime vocabularies (approval matrix, flags, blockers, limits, report catalogue, audit
 * export columns, dashboard tiles, settings bounds / defaults / floors, audit actions, frozen decisions, proposed
 * permissions). If a controller drifts from the contract this spec fails. Regenerate the document with
 * docs/admin/tools/gen-a8a9-openapi.py (a contract change is a handoff change: tell the frontend).
 */
type Row = {
  method: string;
  path: string;
  operationId: string;
  successStatus: number;
  permission: string;
  feature: string;
  flags: string[];
  guards: string[];
  csrf: boolean;
  idempotencyKey: boolean;
  ifMatch: string | null;
  stepUp: { operation: string[]; targetType: string } | null;
  approvalActions: string[];
};
type JsonOp = { operationId: string; responses: Record<string, unknown>; parameters?: Array<{ $ref?: string; name?: string }>; 'x-starfetch-approval-actions'?: string[] };
type Doc = {
  info: { version: string };
  paths: Record<string, Record<string, JsonOp>>;
  components: { schemas: Record<string, { enum?: unknown[]; properties?: Record<string, { enum?: unknown[] }> }> };
  'x-starfetch-route-matrix': Row[];
  'x-starfetch-action-matrix': Array<{ action: string; maker: string; checker: string; targetType: string; feature: string; superAdminChecker: boolean; stepUpOperation: string }>;
  'x-starfetch-flags': Array<{ flag: string; feature: string; default: string; enabledValue: string }>;
  'x-starfetch-proposed-permissions': string[];
  'x-starfetch-report-catalogue': Record<string, unknown>;
  'x-starfetch-audit-export-columns': string[];
  'x-starfetch-dashboard-tiles': Array<{ key: string; sourcePermission: string; feature: string }>;
  'x-starfetch-settings': { bounds: Record<string, unknown>; defaults: Record<string, unknown>; floors: Record<string, unknown> };
  'x-starfetch-blockers': string[];
  'x-starfetch-audit-actions': string[];
  'x-starfetch-decisions': Record<string, boolean>;
  'x-starfetch-limits': Record<string, unknown>;
};

const root = join(__dirname, '..', '..', '..', '..');
const dir = join(root, 'docs', 'admin');
const doc = JSON.parse(readFileSync(join(dir, 'ADMIN_A8_A9_OPENAPI.json'), 'utf8')) as Doc;
const yaml = readFileSync(join(dir, 'ADMIN_A8_A9_OPENAPI.yaml'), 'utf8');

const ADMIN = [
  { cls: AdminA8DocumentsController, feature: 'DOCUMENTS' },
  { cls: AdminA8DocumentDownloadsController, feature: 'DOCUMENT_DOWNLOADS' },
  { cls: AdminA8SupportController, feature: 'SUPPORT' },
  { cls: AdminA8SupportIntakeController, feature: 'SUPPORT_MANUAL_INTAKE' },
  { cls: AdminA8ReportsController, feature: 'REPORTS' },
  { cls: AdminA8AuditLogsController, feature: 'AUDIT_LOGS' },
  { cls: AdminA8DashboardController, feature: 'DASHBOARD' },
  { cls: AdminA9SettingsController, feature: 'SETTINGS' },
];

function handlersOf(cls: object) {
  const proto = (cls as { prototype: Record<string, unknown> }).prototype;
  return Object.getOwnPropertyNames(proto)
    .map((name) => [name, proto[name]] as const)
    .filter(([n, h]) => n !== 'constructor' && typeof h === 'function' && Reflect.getMetadata(PATH_METADATA, h as object) !== undefined);
}
type GuardClass = { name: string; [A8A9_GUARD_FEATURE]?: string };
const guardClasses = (target: object) => (Reflect.getMetadata(GUARDS_METADATA, target) ?? []) as GuardClass[];
/** The contract names the per-feature gate `A8A9FeatureGuard(<FEATURE>)`; the runtime class carries the feature as a static. */
const guardNames = (target: object) => guardClasses(target).map((g) => (g[A8A9_GUARD_FEATURE] ? `A8A9FeatureGuard(${g[A8A9_GUARD_FEATURE]})` : g.name));
const fullPath = (cls: object, fn: object) =>
  `/${String(Reflect.getMetadata(PATH_METADATA, cls) ?? '').replace(/^\/+|\/+$/g, '')}/${String(Reflect.getMetadata(PATH_METADATA, fn)).replace(/^\/+/, '')}`
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .replace(/:([A-Za-z]+)/g, '{$1}');

type Impl = { key: string; status: number; permission: string; feature: string; csrf: boolean; guards: string[] };
function implemented(): Impl[] {
  return ADMIN.flatMap(({ cls, feature }) =>
    handlersOf(cls).map(([, h]) => {
      const fn = h as object;
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
      return {
        key: `${method} ${fullPath(cls, fn)}`,
        status: (Reflect.getMetadata(HTTP_CODE_METADATA, fn) as number | undefined) ?? (method === 'POST' ? 201 : 200),
        permission: String(Reflect.getMetadata(ADMIN_PERMISSION, fn)),
        feature,
        csrf: Reflect.getMetadata(ADMIN_CSRF, fn) === true,
        guards: guardNames(cls),
      };
    }),
  ).sort((a, b) => a.key.localeCompare(b.key));
}
const documented = () =>
  doc['x-starfetch-route-matrix']
    .map((r) => ({ key: `${r.method} ${r.path}`, status: r.successStatus, permission: r.permission, feature: r.feature, csrf: r.csrf, guards: r.guards }))
    .sort((a, b) => a.key.localeCompare(b.key));

describe('Admin A8/A9 OpenAPI ↔ controller parity', () => {
  it('documents exactly the 27 implemented operations: method, path, success status, permission, feature, CSRF, guard chain', () => {
    const impl = implemented();
    expect(impl).toHaveLength(27);
    expect(documented()).toEqual(impl);
    expect(doc.info.version).toBe('0.8.1-a8a9');
  });

  it('the controllers registered in AdminModule are exactly the eight A8/A9 controllers', () => {
    expect([...A8A9_CONTROLLERS].map((c) => c.name).sort()).toEqual(ADMIN.map((a) => a.cls.name).sort());
  });

  it('A8A9_ROUTES (the code route table) = the controllers (method, path, permission, feature)', () => {
    const table = A8A9_ROUTES.map(([m, p, perm, f]) => ({ key: `${m} /admin/${p}`.replace(/:([A-Za-z]+)/g, '{$1}'), permission: perm, feature: f })).sort((a, b) => a.key.localeCompare(b.key));
    expect(table).toEqual(implemented().map(({ key, permission, feature }) => ({ key, permission, feature })));
  });

  it('the paths / operations of the document equal the route matrix; operationIds unique; success status documented', () => {
    const ops = Object.entries(doc.paths).flatMap(([p, m]) => Object.entries(m).map(([k, o]) => ({ key: `${k.toUpperCase()} ${p}`, o })));
    expect(ops.filter((x) => x.key !== 'GET /admin/approvals/{id}').map((x) => x.key).sort()).toEqual(doc['x-starfetch-route-matrix'].map((r) => `${r.method} ${r.path}`).sort());
    expect(new Set(ops.map((x) => x.o.operationId)).size).toBe(28);
    expect(doc.paths['/admin/approvals/{id}'].get.operationId).toBe('getA8A9ApprovalReview');
    expect(Object.keys(doc.paths['/admin/approvals/{id}'].get.responses)).toContain('200');
    expect(Object.keys(doc.paths)).toHaveLength(27);
    for (const r of doc['x-starfetch-route-matrix']) {
      const op = doc.paths[r.path][r.method.toLowerCase()];
      expect(op.operationId).toBe(r.operationId);
      expect(Object.keys(op.responses)).toContain(String(r.successStatus));
    }
  });

  it('the YAML rendering lists the same paths as the JSON (one generator, two renderings)', () => {
    const yamlPaths = [...yaml.matchAll(/^ {2}(\/[^:]+):\s*$/gm)].map((m) => m[1]).sort();
    expect(yamlPaths).toEqual(Object.keys(doc.paths).sort());
    expect(yaml).toContain('0.8.1-a8a9');
  });

  it('every controller runs: service auth → session → CSRF → its own A8/A9 feature gate → authorization', () => {
    for (const { cls, feature } of ADMIN) {
      expect(guardNames(cls)).toEqual(['AdminServiceAuthGuard', 'StaffCredentialGuard', 'AdminCsrfGuard', `A8A9FeatureGuard(${feature})`, 'AdminAuthorizationGuard']);
      expect(guardClasses(cls)[3]).toBe(A8A9_FEATURE_GUARDS[feature as keyof typeof A8A9_FEATURE_GUARDS]);
    }
  });

  it('writes: CSRF on every POST; Idempotency-Key / If-Match / step-up parameters exactly where the matrix says', () => {
    for (const r of doc['x-starfetch-route-matrix']) {
      const o = doc.paths[r.path][r.method.toLowerCase()];
      const refs = (o.parameters ?? []).map((x) => x.$ref ?? x.name);
      if (r.method !== 'GET') expect([r.operationId, r.csrf]).toEqual([r.operationId, true]);
      else expect([r.operationId, r.csrf]).toEqual([r.operationId, false]);
      expect([r.operationId, refs.includes('#/components/parameters/IdempotencyKey')]).toEqual([r.operationId, r.idempotencyKey]);
      expect([r.operationId, refs.includes('#/components/parameters/IfMatch')]).toEqual([r.operationId, r.ifMatch !== null]);
      expect([r.operationId, refs.includes('#/components/parameters/StepUp')]).toEqual([r.operationId, r.stepUp !== null]);
    }
  });

  it('success statuses: makers 202, support writes / manual intake 201, assign / escalate / view / redeem / retrievals 200', () => {
    const s = Object.fromEntries(doc['x-starfetch-route-matrix'].map((r) => [`${r.method} ${r.path}`, r.successStatus]));
    for (const p of ['/admin/documents/{documentId}/download-requests', '/admin/reports/exports', '/admin/audit-logs/exports', '/admin/settings/change-requests']) expect([p, s[`POST ${p}`]]).toEqual([p, 202]);
    for (const p of ['/admin/support/tickets/{ticketId}/responses', '/admin/support/tickets/{ticketId}/internal-notes', '/admin/support/manual-intake']) expect([p, s[`POST ${p}`]]).toEqual([p, 201]);
    for (const p of [
      '/admin/support/tickets/{ticketId}/assign',
      '/admin/support/tickets/{ticketId}/escalate',
      '/admin/documents/{documentId}/view',
      '/admin/documents/{documentId}/download-grants/{grantId}/redeem',
      '/admin/reports/exports/{exportId}/retrievals',
      '/admin/audit-logs/exports/{exportId}/retrievals',
    ])
      expect([p, s[`POST ${p}`]]).toEqual([p, 200]);
  });

  it('the maker routes carry their approval action; manual intake needs support.respond; notes need the ungranted proposed key', () => {
    const byOp = Object.fromEntries(doc['x-starfetch-route-matrix'].map((r) => [r.operationId, r]));
    const all = doc['x-starfetch-route-matrix'].flatMap((r) => r.approvalActions);
    expect([...all].sort()).toEqual(Object.keys(A8A9_APPROVAL_ACTIONS).sort());
    expect(doc['x-starfetch-route-matrix'].find((r) => r.path === '/admin/support/manual-intake')?.permission).toBe('support.respond');
    expect(doc['x-starfetch-route-matrix'].find((r) => r.method === 'POST' && r.path === '/admin/support/tickets/{ticketId}/internal-notes')?.permission).toBe('support.internal-notes.write');
    expect(doc['x-starfetch-route-matrix'].find((r) => r.path === '/admin/settings/integration-status')?.permission).toBe('settings.integration.read');
    expect(Object.keys(byOp)).toHaveLength(27);
  });
});

describe('Admin A8/A9 matrices and vocabularies = runtime constants', () => {
  it('approval matrix = A8A9_APPROVAL_ACTIONS (maker, checker, target type, feature, Super Admin checker, step-up operation)', () => {
    expect(doc['x-starfetch-action-matrix']).toEqual(
      Object.entries(A8A9_APPROVAL_ACTIONS).map(([action, v]) => ({
        action,
        maker: v.maker,
        checker: v.checker,
        targetType: v.targetType,
        feature: v.feature,
        superAdminChecker: (SUPER_ADMIN_CHECKED_ACTIONS as readonly string[]).includes(action),
        stepUpOperation: `governance.request.${action}`,
      })),
    );
  });

  it('flag matrix = A8A9_FLAGS (exact value approved-v1, default OFF); the unresolved decisions stay false', () => {
    expect(doc['x-starfetch-flags']).toEqual(Object.entries(A8A9_FLAGS).map(([feature, flag]) => ({ flag, feature, default: 'OFF', enabledValue: 'approved-v1' })));
    expect(doc['x-starfetch-decisions']).toEqual({ D35_SUPPORT_INTAKE_APPROVED, D34_WATERMARK_APPROVED, D45_RETENTION_AND_SLA_APPROVED });
    expect(Object.values(doc['x-starfetch-decisions'])).toEqual([false, false, false]);
  });

  it('proposed permissions = A8A9_PROPOSED_PERMISSION_KEYS and every route permission exists in the code catalogue', () => {
    expect(doc['x-starfetch-proposed-permissions']).toEqual([...A8A9_PROPOSED_PERMISSION_KEYS]);
    const keys = new Set<string>(ALL_PERMISSION_KEYS as readonly string[]);
    for (const r of doc['x-starfetch-route-matrix']) expect([r.operationId, keys.has(r.permission)]).toEqual([r.operationId, true]);
    for (const a of Object.values(A8A9_APPROVAL_ACTIONS)) expect([a.maker, a.checker].every((k) => keys.has(k))).toBe(true);
  });

  it('blockers, limits, report catalogue, audit export columns, dashboard tiles, settings, audit actions = constants', () => {
    expect(doc['x-starfetch-blockers']).toEqual(Object.values(A8A9_BLOCKERS));
    for (const [k, v] of Object.entries(A8A9_LIMITS)) expect([k, doc['x-starfetch-limits'][k]]).toEqual([k, v]);
    expect(doc['x-starfetch-report-catalogue']).toEqual(JSON.parse(JSON.stringify(REPORT_CATALOGUE)));
    expect(doc['x-starfetch-audit-export-columns']).toEqual([...AUDIT_EXPORT_COLUMNS]);
    expect(doc['x-starfetch-dashboard-tiles']).toEqual(DASHBOARD_TILES.map(([key, sourcePermission, feature]) => ({ key, sourcePermission, feature })));
    expect(doc['x-starfetch-settings']).toEqual(
      JSON.parse(JSON.stringify({ bounds: SETTINGS_BOUNDS, defaults: { general: DEFAULT_GENERAL_SETTINGS, security: DEFAULT_SECURITY_SETTINGS }, floors: SECURITY_FLOORS })),
    );
    expect(doc['x-starfetch-audit-actions']).toEqual([...A8A9_AUDIT_ACTIONS]);
  });

  it('the database limits match the code: download window ≤ 15 min, signed URL ≤ 60 s, ≤ 3 retrievals, ≤ 3 attempts, ≤ 50 000 rows, ≤ 5 MiB', () => {
    const m31 = readFileSync(join(root, 'prisma', 'migrations', '20261221090000_admin_a8a9_documents_support_exports_settings', 'migration.sql'), 'utf8');
    expect(A8A9_LIMITS.downloadWindowMinutesMax).toBe(15);
    expect(m31).toContain(`"expiresAt" <= "issuedAt" + interval '${A8A9_LIMITS.downloadWindowMinutesMax} minutes'`);
    expect(A8A9_LIMITS.signedUrlSecondsMax).toBe(60);
    expect(m31).toContain(`"urlExpiresAt" <= "redeemedAt" + interval '${A8A9_LIMITS.signedUrlSecondsMax} seconds'`);
    expect(m31).toContain(`"expiresAt" <= "issuedAt" + interval '${A8A9_LIMITS.signedUrlSecondsMax} seconds'`);
    expect(m31).toContain(`>= ${A8A9_LIMITS.exportRetrievalsMax} THEN`);
    expect(m31).toContain(`"attempts" BETWEEN 0 AND ${A8A9_LIMITS.exportAttemptsMax}`);
    expect(m31).toContain(`"rowCount" BETWEEN 0 AND ${A8A9_LIMITS.exportRowsMax}`);
    expect(m31).toContain(`"byteCount" BETWEEN 0 AND ${A8A9_LIMITS.exportBytesMax}`);
  });
});
