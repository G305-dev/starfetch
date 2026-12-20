import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { policyBlockers, releasePolicyView } from './a4a5-common';
import { EMPTY_RELEASE_STATE, ReleaseDecision, releaseBlocker, ReleaseInputs, releaseStatusOf } from './a4a5-release-policy';
import { openingValue, OPENING_STATE_CHECKLIST } from './a4a5-operational.service';
import {
  A4A5_ACTION_DEPENDENCIES,
  A4A5_APPROVAL_ACTIONS,
  A4A5_POLICY_REGISTER,
  A4A5_REGISTER_BASELINE_APPROVED,
  A4A5_RELEASE_ACTIONS,
  A4A5_RELEASE_PINS,
  A4A5_THREE_PERSON_ACTIONS,
  A4A5_TRANSITIONS,
  BLOCKERS,
  WHT_CANCEL_REASONS,
  WHT_CLASSIFICATIONS,
  WHT_CORRECTION_REASONS,
  WHT_FAILURE_CODES,
  WHT_BATCH_STATUSES,
} from './a4a5.constants';
import { WHT_BATCH_CLAIM_COLUMNS, whtBatchClaims, whtReleaseValue, whtScheduleHash, whtScheduleLineText, WhtAllocationLine } from './wht';

/**
 * Operational closeout — release-policy activation, the reserve / release invariant, the WHT schedule hash and the batch
 * evidence columns (code ↔ migration 30 ↔ guard SQL).
 */
const backendRoot = join(__dirname, '..', '..', '..', '..');
const migrationDir = join(backendRoot, 'prisma', 'migrations');
const m30 = readFileSync(join(migrationDir, readdirSync(migrationDir).find((d) => d.endsWith('_admin_a4a5_wht_remittance'))!, 'migration.sql'), 'utf8');
const guards = readFileSync(join(backendRoot, 'docs', 'admin', 'sql', 'ADMIN_A4A5_AUTHZ_GUARDS.sql'), 'utf8');
const checkList = (name: string) => {
  const m = new RegExp(`CONSTRAINT "${name}" CHECK \\([^;]*?IN \\(([^)]*)\\)`).exec(m30);
  expect(m).not.toBeNull();
  return [...m![1].matchAll(/'([A-Z_]+)'/g)].map((x) => x[1]);
};

const decision = (over: Partial<ReleaseDecision> = {}): ReleaseDecision => ({
  id: '00000000-0000-4000-8000-0000000000d1',
  decisionKey: 'POL-01',
  effectiveVersion: 1,
  approvedValueSha256: 'a'.repeat(64),
  approvedValue: {},
  intact: true,
  approverName: 'Synthetic Owner',
  approverRole: 'Synthetic role',
  decidedOn: '2026-12-01',
  scope: 'synthetic test scope',
  evidenceReference: 'TEST-ONLY',
  evidenceSha256: 'b'.repeat(64),
  contentHash: 'c'.repeat(64),
  supersedesDecisionId: null,
  recordedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});
const inputs = (status: string, pin?: { effectiveVersion: number; approvedValueSha256: string }, baseline: string[] = []): ReleaseInputs => ({
  register: { 'POL-01': { status } },
  baseline,
  pins: pin ? { 'POL-01': pin } : {},
});
const pin1 = { effectiveVersion: 1, approvedValueSha256: 'a'.repeat(64) };

describe('Operational closeout — release-policy activation', () => {
  it('RP-01 pending / principle-approved / unsupported entries never release, whatever is recorded', () => {
    const state = new Map([['POL-01', decision()]]);
    for (const s of ['PENDING', 'PRINCIPLE_APPROVED', 'UNSUPPORTED']) expect(releaseBlocker('POL-01', state, inputs(s, pin1))).toBe(BLOCKERS.RELEASE_POLICY_NOT_ACTIVE);
  });

  it('RP-02 APPROVED in code but no pin, or no recorded decision → RELEASE_POLICY_NOT_ACTIVE (absent)', () => {
    expect(releaseBlocker('POL-01', new Map([['POL-01', decision()]]), inputs('APPROVED'))).toBe(BLOCKERS.RELEASE_POLICY_NOT_ACTIVE);
    expect(releaseBlocker('POL-01', EMPTY_RELEASE_STATE, inputs('APPROVED', pin1))).toBe(BLOCKERS.RELEASE_POLICY_NOT_ACTIVE);
  });

  it('RP-03 a newer recorded version than the pin is STALE; an older one or another value is MISMATCH; tampering is INTEGRITY', () => {
    expect(releaseBlocker('POL-01', new Map([['POL-01', decision({ effectiveVersion: 2 })]]), inputs('APPROVED', pin1))).toBe(BLOCKERS.RELEASE_POLICY_STALE);
    expect(releaseBlocker('POL-01', new Map([['POL-01', decision()]]), inputs('APPROVED', { effectiveVersion: 2, approvedValueSha256: 'a'.repeat(64) }))).toBe(BLOCKERS.RELEASE_POLICY_MISMATCH);
    expect(releaseBlocker('POL-01', new Map([['POL-01', decision({ approvedValueSha256: 'd'.repeat(64) })]]), inputs('APPROVED', pin1))).toBe(BLOCKERS.RELEASE_POLICY_MISMATCH);
    expect(releaseBlocker('POL-01', new Map([['POL-01', decision({ intact: false })]]), inputs('APPROVED', pin1))).toBe(BLOCKERS.RELEASE_DECISION_INTEGRITY);
  });

  it('RP-04 exactly the pinned version and value hash, intact → released; register-baseline approvals keep their recorded source', () => {
    expect(releaseBlocker('POL-01', new Map([['POL-01', decision()]]), inputs('APPROVED', pin1))).toBeNull();
    expect(releaseBlocker('POL-01', EMPTY_RELEASE_STATE, inputs('APPROVED', undefined, ['POL-01']))).toBeNull();
  });

  it('RP-05 this release pins nothing and the baseline is exactly the six DEC-1 / DEC-2 approvals (no synthetic production policy)', () => {
    expect(A4A5_RELEASE_PINS).toEqual({});
    expect([...A4A5_REGISTER_BASELINE_APPROVED].sort()).toEqual(Object.entries(A4A5_POLICY_REGISTER).filter(([, p]) => p.status === 'APPROVED').map(([id]) => id).sort());
  });

  it('RP-06 production: every money action stays blocked; a recorded but unpinned decision changes nothing (bypass attempt)', () => {
    const state = new Map(Object.keys(A4A5_POLICY_REGISTER).map((id) => [id, decision({ decisionKey: id })]));
    for (const a of Object.keys(A4A5_APPROVAL_ACTIONS) as Array<keyof typeof A4A5_APPROVAL_ACTIONS>) {
      expect(policyBlockers(a, false, state)).toEqual(policyBlockers(a, false));
      if (A4A5_APPROVAL_ACTIONS[a].policies.length && A4A5_APPROVAL_ACTIONS[a].feature !== 'A4') expect(policyBlockers(a, false).length).toBeGreaterThan(0);
    }
  });

  it('RP-07 the published status distinguishes baseline, blocked and synthetic; the blocker is null only when usable', () => {
    expect(releaseStatusOf('POL-04', EMPTY_RELEASE_STATE, false).activation).toBe('BASELINE_APPROVED');
    expect(releaseStatusOf('POL-26', EMPTY_RELEASE_STATE, false)).toMatchObject({ activation: 'BLOCKED', blocker: BLOCKERS.POLICY_NOT_CONFIGURED });
    expect(releaseStatusOf('POL-09', EMPTY_RELEASE_STATE, false)).toMatchObject({ activation: 'BLOCKED', blocker: BLOCKERS.PERMISSION_NOT_APPROVED });
    expect(releaseStatusOf('POL-20', EMPTY_RELEASE_STATE, true)).toMatchObject({ activation: 'BLOCKED', blocker: BLOCKERS.POLICY_NOT_CONFIGURED });
    expect(releaseStatusOf('POL-26', EMPTY_RELEASE_STATE, true)).toMatchObject({ activation: 'SYNTHETIC_TEST_ONLY', blocker: null });
  });
});

describe('Operational closeout — reserve / release dependency (funding and WHT allocations)', () => {
  it('RA-01 every reserving action has a release action with NO policy dependency, in the same feature, never three-person', () => {
    for (const [reserve, releases] of Object.entries(A4A5_RELEASE_ACTIONS)) {
      for (const r of releases ?? []) {
        const spec = A4A5_APPROVAL_ACTIONS[r as keyof typeof A4A5_APPROVAL_ACTIONS];
        expect(spec).toBeDefined();
        expect(spec.policies).toEqual([]);
        expect(spec.feature).toBe(A4A5_APPROVAL_ACTIONS[reserve as keyof typeof A4A5_APPROVAL_ACTIONS].feature);
        expect(A4A5_THREE_PERSON_ACTIONS as readonly string[]).not.toContain(r);
        expect(policyBlockers(r as never, false)).toEqual([]);
      }
    }
  });

  it('RA-02 a reserving action is blocked whenever its consuming action is (CC-13: a policy gap never strands money)', () => {
    expect(A4A5_ACTION_DEPENDENCIES.INVESTMENT_FUNDING_VERIFY).toEqual(['INVESTMENT_BOOK']);
    expect(A4A5_ACTION_DEPENDENCIES.WHT_REMITTANCE_AUTHORIZE).toEqual(['WHT_REMITTANCE_SETTLE']);
    for (const [a, deps] of Object.entries(A4A5_ACTION_DEPENDENCIES)) {
      const mine = new Set(policyBlockers(a as never, false));
      for (const d of deps ?? []) for (const b of policyBlockers(d as never, false)) expect(mine.has(b)).toBe(true);
    }
  });

  it('RA-03 the WHT state machine in code equals migration 30 (statuses, failure / cancel / correction codes, transitions)', () => {
    expect(checkList('wht_remittance_batches_status')).toEqual([...WHT_BATCH_STATUSES]);
    expect(checkList('wht_remittance_batches_failure_code')).toEqual([...WHT_FAILURE_CODES]);
    expect(checkList('wht_remittance_batches_cancel_code')).toEqual([...WHT_CANCEL_REASONS]);
    expect(checkList('wht_remittance_batches_correction_code')).toEqual([...WHT_CORRECTION_REASONS]);
    expect(checkList('wht_remittance_allocations_class')).toEqual(Object.values(WHT_CLASSIFICATIONS));
    const pairs = A4A5_TRANSITIONS.filter((t) => t.subject === 'wht_remittance_batch' && t.via !== 'DIRECT').flatMap((t) => (t.from as readonly string[]).map((f) => `${f}->${t.to}`));
    const ok = m30.slice(m30.indexOf('ok := (OLD."status", NEW."status") IN ('), m30.indexOf('IF NOT ok THEN'));
    const sqlPairs = [...ok.matchAll(/\('([A-Z]+)', '([A-Z]+)'\)/g)].map((x) => `${x[1]}->${x[2]}`);
    expect(new Set(pairs)).toEqual(new Set(sqlPairs));
  });
});

describe('Operational closeout — WHT schedule hash and batch evidence', () => {
  const line = (n: number, amount: bigint): WhtAllocationLine => ({
    lineNo: n,
    sourceJournalId: '00000000-0000-4000-8000-00000000000A'.replace('A', String(n)),
    sourceLineNo: 3,
    sourceType: 'MATURITY_SETTLEMENT',
    investmentId: '00000000-0000-4000-8000-0000000000aa',
    investmentAccountId: '00000000-0000-4000-8000-0000000000bb',
    currency: 'NGN',
    amountMinor: amount,
    whtPolicyCode: 'SYNTHETIC_WHT',
    whtRateBps: 1000,
    taxableBaseMinor: amount * 10n,
    classification: 'INTEREST_AT_MATURITY',
    creditPostedOn: '2026-11-30',
  });

  it('WHT-01 one line = the 13 fields joined by "|" (uuids lowercase); lines in lineNo order joined by "\\n"; SHA-256 hex', () => {
    expect(whtScheduleLineText(line(1, 500n))).toBe('1|00000000-0000-4000-8000-000000000001|3|MATURITY_SETTLEMENT|00000000-0000-4000-8000-0000000000aa|00000000-0000-4000-8000-0000000000bb|NGN|500|SYNTHETIC_WHT|1000|5000|INTEREST_AT_MATURITY|2026-11-30');
    const expected = createHash('sha256').update(`${whtScheduleLineText(line(1, 500n))}\n${whtScheduleLineText(line(2, 700n))}`).digest('hex');
    expect(whtScheduleHash([line(2, 700n), line(1, 500n)])).toBe(expected);
    expect(whtScheduleHash([])).toBe(createHash('sha256').update('').digest('hex'));
  });

  it('WHT-02 the database hash function hashes the same fields in the same order', () => {
    const fn = m30.slice(m30.indexOf('CREATE FUNCTION "wht_schedule_hash"'), m30.indexOf('$$;', m30.indexOf('CREATE FUNCTION "wht_schedule_hash"')));
    const fields = [...fn.slice(fn.indexOf("concat_ws('|',")).matchAll(/a\."([A-Za-z]+)"/g)].map((x) => x[1]).slice(0, 13);
    expect(fields).toEqual(['lineNo', 'sourceJournalId', 'sourceLineNo', 'sourceType', 'investmentId', 'investmentAccountId', 'currency', 'amountMinor', 'whtPolicyCode', 'whtRateBps', 'taxableBaseMinor', 'classification', 'creditPostedOn']);
    expect(fn).toContain("E'\\n' ORDER BY a.\"lineNo\"");
  });

  it('WHT-03 the batch claims cover exactly the guard columns (ADMIN_A4A5_AUTHZ_GUARDS.sql 1g6)', () => {
    const g = guards.slice(guards.indexOf('"guard_wht_remittance_batches"'));
    const cols = /cols TEXT\[\] := ARRAY\[([\s\S]*?)\];/.exec(g)![1];
    const sqlCols = [...cols.matchAll(/'([A-Za-z]+)'/g)].map((x) => x[1]);
    expect(sqlCols).toEqual([...WHT_BATCH_CLAIM_COLUMNS]);
    const claims = whtBatchClaims({
      batchReference: 'SFW-0123456789', currency: 'NGN', authorityCode: 'SYNTH', periodStart: new Date('2026-11-01T00:00:00Z'), periodEnd: new Date('2026-11-30T00:00:00Z'),
      amountMinor: 1200n, allocationCount: 2, scheduleHash: 'e'.repeat(64), whtPolicyCode: 'SYNTHETIC_WHT', policyBasis: 'SYNTHETIC_TEST_ONLY', releaseDecisionId: null,
      clearingAccountCode: '1010', status: 'DRAFT', version: 1, preparedByStaffId: 's', preparedSessionId: 'x', authorizeApprovalId: null, settleApprovalId: null,
      failureCode: null, statementLineId: null, referenceKeyId: null, referenceDigest: null, valueDate: null, journalId: null, cancelApprovalId: null,
      cancelReasonCode: null, correctionApprovalId: null, correctionReasonCode: null, correctionJournalId: null,
    });
    expect(Object.keys(claims)).toEqual([...WHT_BATCH_CLAIM_COLUMNS]);
    expect(claims).toMatchObject({ periodStart: '2026-11-01', periodEnd: '2026-11-30', amountMinor: 1200, valueDate: null });
  });

  it('WHT-04 the POL-26 release value is used only when complete (no authority / clearing account is ever assumed)', () => {
    expect(whtReleaseValue(null)).toBeNull();
    expect(whtReleaseValue({ authorityCodes: ['A1'], whtPolicyCodes: ['P'] })).toBeNull();
    expect(whtReleaseValue({ authorityCodes: [], whtPolicyCodes: ['P'], clearingAccountCode: '1010' })).toBeNull();
    expect(whtReleaseValue({ authorityCodes: ['A1'], whtPolicyCodes: ['P'], clearingAccountCode: 1010 })).toBeNull();
    expect(whtReleaseValue({ authorityCodes: ['A1'], whtPolicyCodes: ['P'], clearingAccountCode: '1010' })).toEqual({ authorityCodes: ['A1'], whtPolicyCodes: ['P'], clearingAccountCode: '1010' });
  });

  it('WHT-05 four WHT actions: authorise and correction are three-person, cancel has no policy, settle is verified by settlement verifiers', () => {
    expect(A4A5_APPROVAL_ACTIONS.WHT_REMITTANCE_CANCEL.policies).toEqual([]);
    expect(A4A5_THREE_PERSON_ACTIONS).toEqual(expect.arrayContaining(['WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CORRECTION']));
    expect(A4A5_APPROVAL_ACTIONS.WHT_REMITTANCE_SETTLE.checker).toBe('transactions.settle.verify');
    expect(A4A5_APPROVAL_ACTIONS.WHT_REMITTANCE_SETTLE.independentOf).toEqual(['WHT_REMITTANCE_AUTHORIZE']);
    expect(A4A5_APPROVAL_ACTIONS.WHT_REMITTANCE_CORRECTION.independentOf).toEqual(['WHT_REMITTANCE_SETTLE']);
  });
});

describe('Operational closeout — POL-13 opening state', () => {
  it('OS-01 the recorded value is accepted only when well-formed (signed minor units as strings; no float, no unknown shape)', () => {
    expect(openingValue(undefined)).toBeNull();
    expect(openingValue({ cutoffDate: '2026-12-01', positions: [{ currency: 'NGN', ledgerAccountCode: '2010', balanceMinor: 100 }] })).toBeNull();
    expect(openingValue({ cutoffDate: '01/12/2026', positions: [] })).toBeNull();
    expect(openingValue({ cutoffDate: '2026-12-01', positions: [{ currency: 'NGN', ledgerAccountCode: '2010', balanceMinor: '-0050' }] })).toEqual({ cutoffDate: '2026-12-01', positions: [{ currency: 'NGN', ledgerAccountCode: '2010', balanceMinor: '-50' }] });
    expect(OPENING_STATE_CHECKLIST.map((c) => c.id)).toEqual(['OS-1', 'OS-2', 'OS-3', 'OS-4', 'OS-5', 'OS-6']);
  });
});

describe('operational closeout contract fixtures are the runtime answer (no drift)', () => {
  const tools = join(__dirname, '..', '..', '..', '..', 'docs', 'admin', 'tools');
  const fx = join(__dirname, '..', '..', '..', '..', 'docs', 'admin', 'fixtures', 'a4a5');
  const read = (f: string) => JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>;

  it('a4a5_ops_runtime_snapshot.json equals releasePolicyView() for a database without decisions (production and synthetic)', () => {
    const snap = read(join(tools, 'a4a5_ops_runtime_snapshot.json'));
    expect(snap).toEqual(JSON.parse(JSON.stringify({ production: releasePolicyView(EMPTY_RELEASE_STATE, false), synthetic: releasePolicyView(EMPTY_RELEASE_STATE, true) })));
  });

  it('getReleasePolicy.200.production fixture = runtime entries and actions; production blocks every money action', () => {
    const data = (read(join(fx, 'getReleasePolicy.200.production.json')).response as { data: { entries: unknown; actions: Array<{ action: string; blockers: string[] }> } }).data;
    const live = JSON.parse(JSON.stringify(releasePolicyView(EMPTY_RELEASE_STATE, false)));
    expect(data.entries).toEqual(live.entries);
    expect(data.actions).toEqual(live.actions);
    for (const a of ['WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_SETTLE', 'WHT_REMITTANCE_CORRECTION', 'TRANSACTION_SETTLE', 'INVESTMENT_BOOK']) {
      expect([a, data.actions.find((x) => x.action === a)!.blockers.length > 0]).toEqual([a, true]);
    }
  });

  it('the WHT fixtures carry the real schedule hash of their pinned allocation', () => {
    const d = (read(join(fx, 'getWhtRemittanceBatch.200.posted.json')).response as { data: { scheduleHash: string; allocations: Array<Record<string, unknown>> } }).data;
    const lines = d.allocations.map((a) => ({ ...a, investmentAccountId: a.accountId, amountMinor: BigInt(a.amountMinor as string), taxableBaseMinor: BigInt(a.taxableBaseMinor as string) })) as unknown as WhtAllocationLine[];
    expect(whtScheduleHash(lines)).toBe(d.scheduleHash);
    const s = (read(join(fx, 'getWhtSchedule.200.eligible.json')).response as { data: { proposal: { scheduleHash: string } } }).data;
    expect(s.proposal.scheduleHash).toBe(d.scheduleHash);
  });
});
