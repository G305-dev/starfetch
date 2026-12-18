import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROLES_KEY } from '../../../common/guards/roles.decorator';
import { KEYED_RATE_LIMIT_KEY } from '../../../common/rate-limit/keyed-rate-limit.decorator';
import { InvestorInboxController } from '../../notifications/investor-inbox.controller';
import { AdminA6LedgerReadsController, AdminA6ObligationsController } from '../a6/admin-a6.controllers';
import { BALANCE_DEFINITIONS, OBLIGATION_DUE_STATES, TRIAL_BALANCE_MAX_RANGE_DAYS } from '../a6/a6-finance-reads.service';
import { ADMIN_CSRF, ADMIN_PERMISSION, ADMIN_SELF_SERVICE } from '../core/admin-decorators';
import { AdminCampaignsController, AdminNotificationsController } from './admin-a7.controllers';
import {
  A7_APPROVAL_ACTIONS,
  A7_BLOCKERS,
  A7_FLAGS,
  A7_LIMITS,
  A7_STEP_UP,
  DEFAULT_SETTINGS,
  DELIVERY_STATUS_LABELS,
  DELIVERY_STATUSES,
  DELIVERY_TRANSITIONS,
  EVENT_TYPES,
  TEMPLATE_VARIABLES,
} from './a7.constants';

/**
 * docs/admin/ADMIN_A6_A7_OPENAPI.{yaml,json} must describe exactly the implemented A6 / A7 / investor-inbox routes (35
 * operations: method, path, permission, success status, feature guard, guard order, CSRF) and the runtime vocabularies.
 * The route / approval / flag / step-up matrices in the document are compared with the controller metadata and the
 * constants. Regenerate with docs/admin/tools/gen-a6a7-openapi.py.
 */
type Row = { method: string; path: string; operationId: string; successStatus: number; permission: string; selfService: boolean; feature: string; featureGuard: string; guards: string[]; csrf: boolean; idempotencyKey: boolean; ifMatch: string | null; stepUp: { operation: string; targetType: string } | null; approvalAction: string | null };
type JsonOp = { operationId: string; 'x-starfetch-permission': string; 'x-starfetch-feature': string; 'x-starfetch-approval-actions'?: string[]; responses: Record<string, unknown>; parameters?: Array<{ $ref?: string; name?: string }> };
type Doc = {
  paths: Record<string, Record<string, JsonOp>>;
  components: { schemas: Record<string, { enum?: unknown[]; properties?: Record<string, { enum?: unknown[] }> }> };
  'x-starfetch-route-matrix': Row[];
  'x-starfetch-action-matrix': Array<{ action: string; makerPermission: string; checkerPermission: string; targetType: string; feature: string; route: string; stepUp: string }>;
  'x-starfetch-flags': Array<{ flag: string; value: string; default: string }>;
  'x-starfetch-step-up-operations': string[];
  'x-starfetch-delivery-status-labels': Record<string, string>;
  'x-starfetch-delivery-transitions': Record<string, string[]>;
  'x-starfetch-suppression-reasons': string[];
  'x-starfetch-dispatch-hold-reasons': string[];
  'x-starfetch-event-types': Array<{ type: string }>;
  'x-starfetch-template-variables': Record<string, string>;
  'x-starfetch-default-settings': unknown;
  'x-starfetch-limits': Record<string, unknown>;
  'x-starfetch-marketing': { d37ConsentStandardApproved: boolean };
  'x-starfetch-a6-balance-definitions': Record<string, string>;
};

const root = join(__dirname, '..', '..', '..', '..');
const dir = join(root, 'docs', 'admin');
const doc = JSON.parse(readFileSync(join(dir, 'ADMIN_A6_A7_OPENAPI.json'), 'utf8')) as Doc;
const yaml = readFileSync(join(dir, 'ADMIN_A6_A7_OPENAPI.yaml'), 'utf8');

const ADMIN = [
  { cls: AdminA6LedgerReadsController, feature: 'FINANCIAL_LEDGER' },
  { cls: AdminA6ObligationsController, feature: 'PRODUCTS_INVESTMENTS' },
  { cls: AdminNotificationsController, feature: 'NOTIFICATIONS' },
  { cls: AdminCampaignsController, feature: 'CAMPAIGNS' },
];

function handlersOf(cls: object) {
  const proto = (cls as { prototype: Record<string, unknown> }).prototype;
  return Object.getOwnPropertyNames(proto)
    .map((name) => [name, proto[name]] as const)
    .filter(([n, h]) => n !== 'constructor' && typeof h === 'function' && Reflect.getMetadata(PATH_METADATA, h as object) !== undefined);
}
const guardNames = (target: object) => ((Reflect.getMetadata(GUARDS_METADATA, target) ?? []) as Array<{ name: string }>).map((g) => g.name);
const fullPath = (cls: object, fn: object) =>
  `/${String(Reflect.getMetadata(PATH_METADATA, cls) ?? '').replace(/^\/+|\/+$/g, '')}/${String(Reflect.getMetadata(PATH_METADATA, fn)).replace(/^\/+/, '')}`
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .replace(/:([A-Za-z]+)/g, '{$1}');

type Impl = { key: string; status: number; permission: string; selfService: boolean; feature: string; csrf: boolean; guards: string[] };
function implemented(): Impl[] {
  const admin = ADMIN.flatMap(({ cls, feature }) =>
    handlersOf(cls).map(([, h]) => {
      const fn = h as object;
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
      const self = Reflect.getMetadata(ADMIN_SELF_SERVICE, fn) !== undefined;
      return {
        key: `${method} ${fullPath(cls, fn)}`,
        status: (Reflect.getMetadata(HTTP_CODE_METADATA, fn) as number | undefined) ?? (method === 'POST' ? 201 : 200),
        permission: self ? 'NONE (staff self-service)' : String(Reflect.getMetadata(ADMIN_PERMISSION, fn)),
        selfService: self,
        feature,
        csrf: Reflect.getMetadata(ADMIN_CSRF, fn) === true,
        guards: guardNames(cls),
      };
    }),
  );
  const investor = handlersOf(InvestorInboxController).map(([, h]) => {
    const fn = h as object;
    const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
    const extra = guardNames(fn);
    return {
      key: `${method} ${fullPath(InvestorInboxController, fn)}`,
      status: (Reflect.getMetadata(HTTP_CODE_METADATA, fn) as number | undefined) ?? (method === 'POST' ? 201 : 200),
      permission: 'ROLE INVESTOR (investor access token)',
      selfService: false,
      feature: 'INVESTOR_INBOX',
      csrf: extra.includes('CookieMutationGuard'),
      guards: [...guardNames(InvestorInboxController).map((g) => (g === 'RolesGuard' ? 'RolesGuard(INVESTOR)' : g)), ...extra],
    };
  });
  return [...admin, ...investor].sort((a, b) => a.key.localeCompare(b.key));
}

const documented = () =>
  doc['x-starfetch-route-matrix']
    .map((r) => ({ key: `${r.method} ${r.path}`, status: r.successStatus, permission: r.permission, selfService: r.selfService, feature: r.feature, csrf: r.csrf, guards: r.guards.map((g) => g.replace(/^KeyedRateLimitGuard\(.*\)$/, 'KeyedRateLimitGuard')) }))
    .sort((a, b) => a.key.localeCompare(b.key));

describe('Admin A6/A7 OpenAPI ↔ controller parity', () => {
  it('documents exactly the 35 implemented operations (3 A6 + 21 notifications + 8 campaigns + 3 investor inbox): method, path, permission, success status, feature, CSRF, guard chain', () => {
    const impl = implemented();
    expect(impl).toHaveLength(35);
    expect(documented()).toEqual(impl);
  });

  it('the paths / operations of the document equal the route matrix; operationIds are unique; success status documented', () => {
    const ops = Object.entries(doc.paths).flatMap(([p, m]) => Object.entries(m).map(([k, o]) => ({ key: `${k.toUpperCase()} ${p}`, o })));
    expect(ops.map((x) => x.key).sort()).toEqual(doc['x-starfetch-route-matrix'].map((r) => `${r.method} ${r.path}`).sort());
    expect(new Set(ops.map((x) => x.o.operationId)).size).toBe(35);
    for (const r of doc['x-starfetch-route-matrix']) expect(Object.keys(doc.paths[r.path][r.method.toLowerCase()].responses)).toContain(String(r.successStatus));
  });

  it('the YAML rendering lists the same paths as the JSON (one generator, two renderings)', () => {
    const yamlPaths = [...yaml.matchAll(/^ {2}(\/[^:]+):\s*$/gm)].map((m) => m[1]).sort();
    expect(yamlPaths).toEqual(Object.keys(doc.paths).sort());
  });

  it('every admin controller runs: service auth → session → CSRF → feature gate → authorization; the investor inbox: gate → no-store → access token → RolesGuard(INVESTOR)', () => {
    for (const { cls } of ADMIN) {
      const g = guardNames(cls);
      expect(g[0]).toBe('AdminServiceAuthGuard');
      expect(g.slice(1, 3)).toEqual(['StaffCredentialGuard', 'AdminCsrfGuard']);
      expect(g[4]).toBe('AdminAuthorizationGuard');
    }
    expect(guardNames(InvestorInboxController)).toEqual(['InvestorInboxFeatureGuard', 'InvestorInboxNoStoreGuard', 'AccessTokenGuard', 'RolesGuard']);
    expect(Reflect.getMetadata(ROLES_KEY, InvestorInboxController)).toEqual(['INVESTOR']);
  });

  it('writes: CSRF on every POST/PATCH; Idempotency-Key + If-Match + step-up exactly where the runtime requires them', () => {
    for (const r of doc['x-starfetch-route-matrix']) {
      const o = doc.paths[r.path][r.method.toLowerCase()];
      const refs = (o.parameters ?? []).map((x) => x.$ref ?? x.name);
      if (r.method !== 'GET') expect([r.operationId, r.csrf]).toEqual([r.operationId, true]);
      expect([r.operationId, refs.includes('#/components/parameters/IdempotencyKey')]).toEqual([r.operationId, r.idempotencyKey]);
      expect([r.operationId, refs.includes('#/components/parameters/IfMatch')]).toEqual([r.operationId, r.ifMatch !== null]);
      expect([r.operationId, refs.includes('#/components/parameters/StepUp')]).toEqual([r.operationId, r.stepUp !== null]);
    }
    const sensitive = Object.fromEntries(doc['x-starfetch-route-matrix'].filter((r) => r.stepUp).map((r) => [r.operationId, r.stepUp!.operation]));
    expect(sensitive.cancelNotificationRequest).toBe(A7_STEP_UP.cancel.operation);
    expect(sensitive.cancelCampaign).toBe(A7_STEP_UP.campaignCancel.operation);
    expect(sensitive.publishCampaign).toBe(A7_STEP_UP.publish.operation);
  });

  it('the investor mark-read rate limit and CSRF in the contract equal the decorator metadata', () => {
    const fn = (InvestorInboxController.prototype as unknown as Record<string, object>).read;
    expect(guardNames(fn)).toEqual(['CookieMutationGuard', 'KeyedRateLimitGuard']);
    const meta = Reflect.getMetadata(KEYED_RATE_LIMIT_KEY, fn) as { bucket: string; limit: number; windowSeconds: number };
    expect(doc['x-starfetch-limits'].markReadRateLimit).toEqual({ bucket: meta.bucket, limit: meta.limit, windowSeconds: meta.windowSeconds });
  });
});

describe('Admin A6/A7 matrices and vocabularies = runtime constants', () => {
  it('approval matrix = A7_APPROVAL_ACTIONS (maker, checker, target type, feature, step-up), one maker route per action', () => {
    expect(doc['x-starfetch-action-matrix'].map((a) => ({ action: a.action, maker: a.makerPermission, checker: a.checkerPermission, targetType: a.targetType, feature: a.feature }))).toEqual(
      Object.entries(A7_APPROVAL_ACTIONS).map(([action, v]) => ({ action, maker: v.maker, checker: v.checker, targetType: v.targetType, feature: v.feature })),
    );
    for (const a of doc['x-starfetch-action-matrix']) expect(a.stepUp).toBe(`governance.request.${a.action}`);
    const all = Object.values(doc.paths).flatMap((m) => Object.values(m).flatMap((o) => o['x-starfetch-approval-actions'] ?? []));
    expect([...all].sort()).toEqual(Object.keys(A7_APPROVAL_ACTIONS).sort());
  });

  it('step-up operations = governance.request.<A7 action> + A7_STEP_UP', () => {
    expect([...doc['x-starfetch-step-up-operations']].sort()).toEqual([...Object.keys(A7_APPROVAL_ACTIONS).map((a) => `governance.request.${a}`), ...Object.values(A7_STEP_UP).map((s) => s.operation)].sort());
  });

  it('flag matrix lists every A7 flag (exact value approved-v1, default OFF) and the A6 full gates', () => {
    const flags = doc['x-starfetch-flags'];
    for (const f of Object.values(A7_FLAGS)) expect(flags.find((x) => x.flag === f)).toMatchObject({ value: 'approved-v1', default: 'OFF' });
    for (const f of ['ADMIN_FINANCIAL_LEDGER_ENABLED', 'ADMIN_PRODUCTS_INVESTMENTS_ENABLED', 'A7_NOTIFICATION_DISPATCH_SCHEDULE_ENABLED']) expect(flags.some((x) => x.flag === f && x.default === 'OFF')).toBe(true);
    expect(doc['x-starfetch-marketing'].d37ConsentStandardApproved).toBe(false);
  });

  it('blockers, delivery states / labels / transitions, event types, template variables, default settings, limits = constants', () => {
    expect(doc.components.schemas.A7Blocker.enum).toEqual(Object.values(A7_BLOCKERS));
    expect(doc['x-starfetch-delivery-status-labels']).toEqual(DELIVERY_STATUS_LABELS);
    expect(doc['x-starfetch-delivery-transitions']).toEqual(DELIVERY_TRANSITIONS);
    expect(doc.components.schemas.DeliveryListItem.properties?.status.enum).toEqual([...DELIVERY_STATUSES]);
    expect(doc['x-starfetch-event-types'].map((e) => e.type)).toEqual(Object.keys(EVENT_TYPES));
    expect(doc['x-starfetch-template-variables']).toEqual(TEMPLATE_VARIABLES);
    expect(doc['x-starfetch-default-settings']).toEqual(DEFAULT_SETTINGS);
    for (const [k, v] of Object.entries(A7_LIMITS)) expect([k, doc['x-starfetch-limits'][k]]).toEqual([k, v]);
    expect(doc['x-starfetch-limits'].trialBalanceMaxRangeDays).toBe(TRIAL_BALANCE_MAX_RANGE_DAYS);
    expect(doc['x-starfetch-a6-balance-definitions']).toEqual(BALANCE_DEFINITIONS);
    expect(doc.components.schemas.Obligation.properties?.dueState.enum).toEqual([...OBLIGATION_DUE_STATES]);
  });

  it('suppression and hold reasons = the string literals of the dispatcher', () => {
    const src = readFileSync(join(__dirname, 'notification-dispatcher.ts'), 'utf8');
    const supp = [...new Set([...src.matchAll(/status: 'SUPPRESSED', reason: '([A-Z_]+)'/g)].map((m) => m[1]))].sort();
    expect(doc['x-starfetch-suppression-reasons']).toEqual(supp);
    for (const r of doc['x-starfetch-dispatch-hold-reasons']) expect(src).toContain(`'${r}'`);
  });
});

// ── fixtures (captured from restricted-role e2e runs; synthetic sandbox data) ─────────────────────────────────────────
type Fixture = { operation: string; operationId: string; status: number; request: { path: string; headers: Record<string, string>; body: unknown }; response: Record<string, unknown> };
const fxDir = join(dir, 'fixtures', 'a6a7');
const fixtures: Array<[string, Fixture]> = existsSync(fxDir)
  ? readdirSync(fxDir)
      .filter((f) => f.endsWith('.json') && f !== 'index.json')
      .sort()
      .map((f) => [f, JSON.parse(readFileSync(join(fxDir, f), 'utf8')) as Fixture])
  : [];

describe('A6/A7 fixtures', () => {
  it('every operation has a success fixture (publishCampaign: its documented 422 MARKETING_DELIVERY_BLOCKED) and the combined file equals the directory', () => {
    const ids = new Set(fixtures.filter(([, f]) => f.status < 300).map(([, f]) => f.operationId));
    const all = doc['x-starfetch-route-matrix'].map((r) => r.operationId);
    expect(all.filter((id) => id !== 'publishCampaign' && !ids.has(id))).toEqual([]);
    const pub = fixtures.find(([, f]) => f.operationId === 'publishCampaign' && f.status === 422)?.[1];
    expect((pub?.response.error as { context?: { blockers?: string[] } })?.context?.blockers).toEqual(['MARKETING_DELIVERY_BLOCKED']);
    const combined = JSON.parse(readFileSync(join(dir, 'ADMIN_A6_A7_FIXTURES.json'), 'utf8')) as { fixtures: Record<string, Fixture> };
    expect(Object.keys(combined.fixtures).sort()).toEqual(fixtures.map(([n]) => n.replace(/\.json$/, '')).sort());
    for (const [n, f] of fixtures) expect(combined.fixtures[n.replace(/\.json$/, '')]).toEqual(f);
  });

  it('fixture file name = operationId.status[.variant]; operation and operationId agree with the document', () => {
    for (const [n, f] of fixtures) {
      expect(n.startsWith(`${f.operationId}.${f.status}`)).toBe(true);
      const [m, p] = f.operation.split(' ');
      expect(doc.paths[p]?.[m.toLowerCase()]?.operationId).toBe(f.operationId);
    }
  });

  it('no secret material in fixtures (tokens, hashes of credentials, sandbox passwords, connection strings)', () => {
    const raw = fixtures.map(([, f]) => JSON.stringify(f)).join('\n');
    expect(raw).not.toMatch(/passwordHash|tokenHash|authzEvidence|leaseToken|sf_[a-z]+_sandbox_pw|postgresql:\/\/|SMTP_PASS|totpSecret|smtp\.sandbox\.invalid/);
    for (const [, f] of fixtures) for (const v of Object.values(f.request.headers)) expect(v).toMatch(/^(<[a-z-]+>|Bearer <investor-access-token>|W?\/?"?\d+"?)$/);
  });
});
