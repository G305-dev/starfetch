import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN_CREDENTIAL, ADMIN_CSRF, ADMIN_PERMISSION, ADMIN_PRE_SESSION, ADMIN_SELF_SERVICE } from '../core/admin-decorators';
import {
  A4A5_APPROVAL_ACTIONS,
  A4A5_POLICY_REGISTER,
  A4A5_PROPOSED_PERMISSION_KEYS,
  A4A5_ROUTE_ACTIONS,
  ADJUSTMENT_REASONS,
  BLOCKER_FALLBACK_LABEL,
  BLOCKER_LABELS,
  BLOCKERS,
  blockerLabel,
  FUNDING_RELEASE_REASONS,
  REVERSAL_REASONS,
  SETTLEMENT_FAILURE_CODES,
  ALL_SETTLEMENT_FAILURE_CODES,
} from './a4a5.constants';
import { AdminA4A5OperationalController, AdminFinanceController, AdminProductsInvestmentsController, FinancialLedgerFeatureGuard, ProductsInvestmentsFeatureGuard } from './admin-a4a5.controllers';
import { AdminGovernanceController } from '../governance/admin-governance.controller';
import { maturityFigures, redemptionFigures, rolloverFigures, simpleInterest } from './a4a5-interest';
import { AUDIT_ACTIONS } from './a4a5.handler';
import { INVESTMENT_HISTORY, MATURITY_HISTORY, PRODUCT_HISTORY } from './products-investments.service';
import { RECON_HISTORY, STATEMENT_DIRECT, TX_HISTORY } from './finance.service';
import { WHT_HISTORY } from './a4a5-operational.service';

/**
 * docs/admin/ADMIN_A4_A5_OPENAPI.{yaml,json} must describe exactly the implemented A4/A5 routes (same 26 operations, methods,
 * required permission, success status, feature gate) and the runtime vocabularies (blockers + labels, action families, reason
 * codes). Nothing invented, nothing missing. Regenerate with docs/admin/tools/gen-a4a5-openapi.py.
 */
type Op = { key: string; permission: string; status: string; feature: string };
type JsonOp = { 'x-starfetch-permission': string; 'x-starfetch-feature': string; 'x-starfetch-approval-actions'?: string[]; responses: Record<string, unknown>; parameters?: Array<{ $ref?: string; name?: string }>; requestBody?: unknown };
type Schema = { type?: string; enum?: string[]; oneOf?: Schema[]; $ref?: string; properties?: Record<string, Schema>; required?: string[] };

const dir = join(__dirname, '..', '..', '..', '..', 'docs', 'admin');
const json = JSON.parse(readFileSync(join(dir, 'ADMIN_A4_A5_OPENAPI.json'), 'utf8')) as {
  paths: Record<string, Record<string, JsonOp>>;
  components: { schemas: Record<string, Schema> };
  'x-starfetch-blocker-labels': Record<string, string>;
  'x-starfetch-blocker-fallback-label': string;
  'x-starfetch-proposed-permissions'?: unknown;
};
const yaml = readFileSync(join(dir, 'ADMIN_A4_A5_OPENAPI.yaml'), 'utf8').replace(/\r\n/g, '\n');

const CONTROLLERS = [
  { cls: AdminProductsInvestmentsController, guard: ProductsInvestmentsFeatureGuard, feature: 'PRODUCTS_INVESTMENTS' },
  { cls: AdminFinanceController, guard: FinancialLedgerFeatureGuard, feature: 'FINANCIAL_LEDGER' },
  // 0.7.0-a4a5-ops operational closeout (WHT remittance, release policy, opening state, balance contract)
  { cls: AdminA4A5OperationalController, guard: FinancialLedgerFeatureGuard, feature: 'FINANCIAL_LEDGER' },
];

function handlersOf(cls: object) {
  const proto = (cls as { prototype: Record<string, unknown> }).prototype;
  return Object.getOwnPropertyNames(proto)
    .map((name) => [name, proto[name]] as const)
    .filter(([n, h]) => n !== 'constructor' && typeof h === 'function' && Reflect.getMetadata(PATH_METADATA, h as object) !== undefined);
}

function implemented(): Op[] {
  return CONTROLLERS.flatMap(({ cls, feature }) => {
    const base = String(Reflect.getMetadata(PATH_METADATA, cls) ?? '').replace(/^\/+|\/+$/g, '');
    return handlersOf(cls).map(([, h]) => {
      const fn = h as object;
      const full = `/${base}/${String(Reflect.getMetadata(PATH_METADATA, fn)).replace(/^\/+/, '')}`.replace(/\/+/g, '/').replace(/:([A-Za-z]+)/g, '{$1}');
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
      const code = Reflect.getMetadata(HTTP_CODE_METADATA, fn) as number | undefined;
      return { key: `${method} ${full.slice('/admin'.length)}`, permission: String(Reflect.getMetadata(ADMIN_PERMISSION, fn)), status: String(code ?? (method === 'POST' ? 201 : 200)), feature };
    });
  }).sort((a, b) => a.key.localeCompare(b.key));
}

const CROSS_PHASE = new Set(['/governance/capabilities']);

function documented(): Op[] {
  return Object.entries(json.paths)
    .filter(([p]) => !CROSS_PHASE.has(p))
    .flatMap(([p, ops]) =>
      Object.entries(ops).map(([m, op]) => ({
        key: `${m.toUpperCase()} ${p}`,
        permission: op['x-starfetch-permission'],
        status: Object.keys(op.responses).find((s) => /^2\d\d$/.test(s)) ?? '',
        feature: op['x-starfetch-feature'],
      })),
    )
    .sort((a, b) => a.key.localeCompare(b.key));
}

const deref = (s: Schema): Schema => (s.$ref ? deref(json.components.schemas[s.$ref.replace('#/components/schemas/', '')]) : s);
const variants = (name: string) => (deref(json.components.schemas[name]).oneOf ?? [deref(json.components.schemas[name])]).map(deref);

describe('Admin A4/A5 OpenAPI ↔ controller parity', () => {
  it('documents exactly the 40 implemented A4/A5 operations (0.5.0: + interest schedule, interest-period settlement, money-flow verification POST/GET; 0.7.0-a4a5-ops: + 8 operational closeout routes) with permission, success status and feature gate', () => {
    const impl = implemented();
    expect(impl).toHaveLength(40);
    expect(documented()).toEqual(impl);
  });

  it('the YAML rendering lists the same paths as the JSON (one generator, two renderings)', () => {
    for (const p of Object.keys(json.paths)) expect(yaml).toContain(`\n  ${p}:\n`);
    const yamlPaths = [...yaml.matchAll(/^ {2}(\/[^:]+):\s*$/gm)].map((m) => m[1]).sort();
    expect(yamlPaths).toEqual(Object.keys(json.paths).sort());
  });

  it('every maker route documents its action family exactly (A4A5_ROUTE_ACTIONS); every approval action appears once', () => {
    const all = Object.values(json.paths).flatMap((ops) => Object.values(ops).flatMap((o) => o['x-starfetch-approval-actions'] ?? []));
    expect([...all].sort()).toEqual(Object.keys(A4A5_APPROVAL_ACTIONS).sort());
    for (const acts of Object.values(A4A5_ROUTE_ACTIONS)) {
      const route = Object.values(json.paths).flatMap((ops) => Object.values(ops)).find((o) => (o['x-starfetch-approval-actions'] ?? []).includes(acts[0]));
      expect([...(route?.['x-starfetch-approval-actions'] ?? [])].sort()).toEqual([...acts].sort());
    }
  });

  it('every write documents CSRF, and direct creates / patches / maker requests require an Idempotency-Key', () => {
    for (const [p, ops] of Object.entries(json.paths)) {
      for (const [m, op] of Object.entries(ops)) {
        if (m === 'get') continue;
        const refs = (op.parameters ?? []).map((x) => x.$ref ?? x.name);
        expect([`${m} ${p}`, refs]).toEqual([`${m} ${p}`, expect.arrayContaining(['#/components/parameters/CsrfToken', '#/components/parameters/IdempotencyKey'])]);
      }
    }
  });
});

describe('Admin A4/A5 contract vocabularies = runtime constants', () => {
  it('Blocker is a string union equal to BLOCKERS; labels are the runtime English labels; unknown codes get the fallback', () => {
    const b = json.components.schemas.Blocker;
    expect(b.type).toBe('string');
    expect([...(b.enum ?? [])].sort()).toEqual(Object.keys(BLOCKERS).sort());
    expect(json['x-starfetch-blocker-labels']).toEqual(BLOCKER_LABELS);
    expect(json['x-starfetch-blocker-fallback-label']).toBe(BLOCKER_FALLBACK_LABEL);
    expect(blockerLabel('NOT_A_REAL_BLOCKER')).toBe(BLOCKER_FALLBACK_LABEL);
  });

  it('reason codes: FUNDING_RELEASE, TRANSACTION_REVERSE, settlement failure and adjustment enums equal the runtime lists', () => {
    const inv = variants('InvestmentChangeBody').find((v) => v.properties?.action?.enum?.[0] === 'INVESTMENT_FUNDING_RELEASE');
    expect(inv?.required).toContain('reasonCode');
    expect(inv?.properties?.reasonCode?.enum).toEqual([...FUNDING_RELEASE_REASONS]);
    const rev = variants('TransactionChangeBody').find((v) => v.properties?.action?.enum?.[0] === 'TRANSACTION_REVERSE');
    expect(rev?.properties?.reasonCode?.enum).toEqual([...REVERSAL_REASONS]);
    const failed = variants('TransactionChangeBody').find((v) => v.properties?.outcome?.enum?.[0] === 'FAILED');
    expect(failed?.properties?.failureCode?.enum).toEqual([...SETTLEMENT_FAILURE_CODES]);
    // Responses may also carry the server-only ACCOUNT_NOT_TRANSACTABLE (CC-15).
    const settlement = deref(json.components.schemas.TransactionDetail).properties?.settlement as { oneOf?: Array<{ properties?: Record<string, { enum?: unknown[] }> }> };
    const recorded = (settlement?.oneOf ?? []).find((v) => v.properties?.failureCode);
    expect(recorded?.properties?.failureCode?.enum).toEqual([...ALL_SETTLEMENT_FAILURE_CODES, null]);
    expect(deref(json.components.schemas.AdjustmentBody).properties?.reasonCode?.enum).toEqual([...ADJUSTMENT_REASONS]);
  });

  it('documents the proposed permission keys', () => {
    expect(JSON.stringify(json['x-starfetch-proposed-permissions'])).toEqual(expect.stringContaining(A4A5_PROPOSED_PERMISSION_KEYS[0]));
    for (const k of A4A5_PROPOSED_PERMISSION_KEYS) expect(JSON.stringify(json['x-starfetch-proposed-permissions'])).toContain(k);
  });
});

describe('every A4/A5 route is explicitly classified and feature-gated', () => {
  for (const { cls, guard } of CONTROLLERS) {
    it(`${cls.name} runs its feature guard after the session/CSRF guards and before authorization`, () => {
      const guards = (Reflect.getMetadata(GUARDS_METADATA, cls) ?? []) as Array<{ name: string }>;
      expect(guards).toContain(guard);
      const names = guards.map((g) => g.name);
      expect(names.indexOf(guard.name)).toBeGreaterThan(names.indexOf('AdminCsrfGuard'));
      expect(names.indexOf(guard.name)).toBeLessThan(names.indexOf('AdminAuthorizationGuard'));
    });
    it.each(handlersOf(cls).map(([n, h]) => [n, h] as const))(`${cls.name}.%s: staff session + permission; CSRF on writes`, (_n, h) => {
      const fn = h as object;
      expect([ADMIN_PRE_SESSION, ADMIN_SELF_SERVICE, ADMIN_PERMISSION].filter((k) => Reflect.getMetadata(k, fn) !== undefined)).toEqual([ADMIN_PERMISSION]);
      expect(Reflect.getMetadata(ADMIN_CREDENTIAL, fn) ?? Reflect.getMetadata(ADMIN_CREDENTIAL, cls)).toBe('session');
      if (RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number] !== 'GET') expect(Reflect.getMetadata(ADMIN_CSRF, fn)).toBe(true);
    });
  }
});

// ── 0.4.0 semantic contract tests (Emmanuel findings 1–4, worked examples, policy register) ──────────────────────────────
type Fixture = {
  operation: string;
  operationId: string;
  status: number;
  request: { headers?: Record<string, string>; body?: Record<string, unknown> } | null;
  response: { data?: Record<string, unknown> | null; error?: unknown };
};
const fxDir = join(dir, 'fixtures', 'a4a5');
const fixtures: Array<[string, Fixture]> = readdirSync(fxDir)
  .filter((f) => f.endsWith('.json') && f !== 'index.json')
  .map((f) => [f, JSON.parse(readFileSync(join(fxDir, f), 'utf8')) as Fixture]);
const opOf = (operation: string) => {
  const [m, p] = operation.split(' ');
  return json.paths[p]?.[m.toLowerCase()];
};

describe('A4/A5 fixtures are semantically consistent (not only schema-valid)', () => {
  it('has fixtures for every operation, including the 0.4.0 quotes and capabilities', () => {
    const ids = new Set(fixtures.map(([, f]) => f.operationId));
    for (const id of ['getRedemptionQuote', 'getRolloverQuote', 'getCapabilities', 'updateProductDraft', 'requestInvestmentChange']) expect(ids).toContain(id);
  });

  it('finding 1: updateProductDraft echoes the patched fields', () => {
    const [, f] = fixtures.find(([n]) => n === 'updateProductDraft.200.json')!;
    for (const [k, v] of Object.entries(f.request?.body ?? {})) if (k !== 'terms') expect([k, f.response.data?.[k]]).toEqual([k, v]);
  });

  it('finding 2: every stepUp binding of a resource carries the version and etag of that same response', () => {
    let checked = 0;
    for (const [name, f] of fixtures) {
      const d = f.response.data;
      if (!d || typeof d.version !== 'number' || !d.stepUp) continue;
      expect([name, d.etag]).toEqual([name, `"${d.version}"`]);
      for (const [a, b] of Object.entries(d.stepUp as Record<string, { targetVersion: number; operation: string }>)) {
        expect([name, a, b.targetVersion, b.operation]).toEqual([name, a, d.version, `governance.request.${a}`]);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('finding 3: every write fixture sends the headers its operation requires (CSRF, Idempotency-Key, If-Match, step-up)', () => {
    for (const [name, f] of fixtures) {
      if (f.operation.startsWith('GET') || !f.request) continue;
      const h = f.request.headers ?? {};
      const refs = (opOf(f.operation)?.parameters ?? []).map((x) => x.$ref ?? x.name);
      expect([name, 'X-CSRF-Token' in h]).toEqual([name, true]);
      expect([name, 'Idempotency-Key' in h]).toEqual([name, refs.includes('#/components/parameters/IdempotencyKey')]);
      if (refs.includes('#/components/parameters/IfMatch')) expect([name, /^"\d+"$/.test(h['If-Match'] ?? '')]).toEqual([name, true]);
      if (refs.includes('#/components/parameters/StepUp')) expect([name, 'X-SF-Step-Up' in h]).toEqual([name, true]);
    }
  });

  it('maker fixtures: the approval target version equals the If-Match sent', () => {
    for (const [name, f] of fixtures) {
      if (f.status !== 202 || !f.request?.headers?.['If-Match']) continue;
      const target = (f.response.data as { target: { version: number } }).target;
      expect([name, `"${target.version}"`]).toEqual([name, f.request.headers['If-Match']]);
    }
  });

  it('history events are runtime audit action names', () => {
    const known = new Set<string>([...AUDIT_ACTIONS, ...PRODUCT_HISTORY, ...INVESTMENT_HISTORY, ...MATURITY_HISTORY, ...TX_HISTORY, ...RECON_HISTORY, ...STATEMENT_DIRECT, ...WHT_HISTORY]);
    for (const [name, f] of fixtures) {
      for (const e of ((f.response.data?.history as Array<{ event: string }>) ?? [])) expect([name, known.has(e.event)]).toEqual([name, true]);
    }
  });

  it('a PARTIAL redemption request is not terminal; a FULL one is', () => {
    const [, p] = fixtures.find(([n]) => n === 'requestInvestmentChange.202.redemption-partial.json')!;
    const d = (p.response.data as { details: Record<string, unknown> }).details;
    expect([d.redemptionType, d.toStatus]).toEqual(['PARTIAL', 'BOOKED']);
  });
});

describe('0.4.0 worked examples equal the runtime interest library (exact integer arithmetic)', () => {
  const W = (json as unknown as { 'x-starfetch-worked-examples': Record<string, Record<string, unknown>> })['x-starfetch-worked-examples'];
  const wht = { rateBps: 1000, base: 'GROSS_INTEREST' as const };
  const day = (n: number) => new Date(Date.UTC(2026, 11, 2) + n * 86_400_000);
  it.each(['fullRedemption', 'partialRedemption', 'repeatedPartialRedemption'])('%s', (k) => {
    const w = W[k];
    const f = redemptionFigures({
      outstandingPrincipalMinor: BigInt(w.outstandingBeforeMinor as string),
      redeemPrincipalMinor: BigInt(w.principalMinor as string),
      annualRateBps: w.annualRateBps as number,
      dayBasis: 365n,
      startDate: day(0),
      valueDate: day(w.daysElapsed as number),
      penaltyBps: 3000,
      wht,
    });
    expect({
      type: f.type,
      interest: f.grossInterestMinor.toString(),
      penalty: f.penaltyMinor.toString(),
      tax: f.taxWithheldMinor.toString(),
      net: f.netPayableMinor.toString(),
      after: f.outstandingAfterMinor.toString(),
    }).toEqual({
      type: w.redemptionType,
      interest: w.accruedInterestMinor,
      penalty: w.penaltyMinor,
      tax: w.taxWithheldMinor,
      net: w.netPayableMinor,
      after: w.outstandingAfterMinor,
    });
    expect(f.penaltyMinor <= f.grossInterestMinor).toBe(true); // never charged on principal
    if (w.remainingExpectedReturnMinor) expect(simpleInterest(f.outstandingAfterMinor, w.annualRateBps as number, w.tenorDays as number, 365n).toString()).toBe(w.remainingExpectedReturnMinor);
  });
  it('maturity settlement with WHT and both rollover options', () => {
    const m = W.maturitySettlementWithWht;
    const gross = simpleInterest(25_000_000n, 1250, 182, 365n);
    expect(gross.toString()).toBe(m.grossInterestMinor);
    const mf = maturityFigures(25_000_000n, gross, wht);
    expect([mf.taxWithheldMinor.toString(), mf.netPayableMinor.toString()]).toEqual([m.taxWithheldMinor, m.netPayableMinor]);
    const lines = m.journal as Array<[string, string, string]>;
    const dr = lines.filter((l) => l[1] === 'DEBIT').reduce((a, l) => a + BigInt(l[2]), 0n);
    const cr = lines.filter((l) => l[1] === 'CREDIT').reduce((a, l) => a + BigInt(l[2]), 0n);
    expect(dr).toBe(cr);
    for (const [k, opt] of [['rolloverPrincipalOnly', 'PRINCIPAL_ONLY'], ['rolloverPrincipalPlusNetInterest', 'PRINCIPAL_PLUS_NET_INTEREST']] as const) {
      const r = rolloverFigures(25_000_000n, gross, wht, opt);
      expect([r.newPrincipalMinor.toString(), r.cashCreditMinor.toString(), r.taxWithheldMinor.toString()]).toEqual([W[k].newPrincipalMinor, W[k].cashCreditMinor, W[k].taxWithheldMinor]);
    }
  });
});

describe('0.4.0 policy register: approvals carry their source; nothing else is marked approved', () => {
  const reg = (json as unknown as { 'x-starfetch-policy-register': Array<{ id: string; status: string; source: string | null }> })['x-starfetch-policy-register'];
  it('equals the runtime register', () => {
    expect(reg.map((r) => [r.id, r.status])).toEqual(Object.entries(A4A5_POLICY_REGISTER).map(([k, v]) => [k, v.status]));
  });
  it('APPROVED = exactly the management decisions, each with a source; WHT (POL-16) and every accounting / compliance / staffing policy stay PENDING', () => {
    expect(reg.filter((r) => r.status === 'APPROVED').map((r) => r.id)).toEqual(['POL-04', 'POL-05', 'POL-21', 'POL-22', 'POL-23', 'POL-24']);
    // 0.5.0 (DEC-2): commercial direction only — PRINCIPLE_APPROVED still blocks production; detailed policy is NOT approved.
    expect(reg.filter((r) => r.status === 'PRINCIPLE_APPROVED').map((r) => r.id)).toEqual(['POL-03', 'POL-06', 'POL-19', 'POL-27']);
    for (const r of reg) expect([r.id, r.status === 'APPROVED' || r.status === 'PRINCIPLE_APPROVED' ? !!r.source : r.source === null]).toEqual([r.id, true]);
    for (const id of ['POL-01', 'POL-02', 'POL-07', 'POL-08', 'POL-09', 'POL-15', 'POL-16', 'POL-17', 'POL-18', 'POL-25', 'POL-26']) expect(reg.find((r) => r.id === id)?.status).toBe('PENDING');
    expect(reg.find((r) => r.id === 'POL-20')?.status).toBe('UNSUPPORTED');
  });
});

describe('GET /governance/capabilities is documented and matches the runtime route', () => {
  it('route metadata: GET admin/governance/capabilities, self-service (no permission), session credential', () => {
    const fn = (AdminGovernanceController.prototype as unknown as Record<string, object>).capabilities;
    expect(Reflect.getMetadata(PATH_METADATA, fn)).toBe('governance/capabilities');
    expect(RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number]).toBe('GET');
    expect(Reflect.getMetadata(ADMIN_PERMISSION, fn)).toBeUndefined();
    expect(Reflect.getMetadata(ADMIN_SELF_SERVICE, fn)).toBeTruthy();
    const op = json.paths['/governance/capabilities'].get;
    expect(op['x-starfetch-feature']).toBe('NONE');
    const cap = deref(json.components.schemas.Capabilities);
    expect(cap.required).toEqual(expect.arrayContaining(['viewer', 'features', 'directActions']));
    expect(Object.keys(deref(cap.properties!.directActions).properties ?? {}).sort()).toEqual(['INVESTMENT_PREPARE', 'PRODUCT_DRAFT_CREATE', 'STATEMENT_IMPORT', 'TRANSACTION_PREPARE']);
  });
});
