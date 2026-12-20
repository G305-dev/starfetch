import { randomBytes } from 'node:crypto';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { issueProvisionedCredentials } from '../src/modules/admin/cli/admin-cli.governance';
import { AdminCryptoService } from '../src/modules/admin/core/admin-crypto.service';
import { base32Decode } from '../src/modules/admin/crypto/totp';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { RecoveryCodeHasher } from '../src/modules/admin/crypto/recovery-code.hasher';
import { ALL_PERMISSION_KEYS, NON_GRANTABLE_PERMISSION_KEYS, ROLE_BASELINE_V1, SUPER_ADMIN_FORBIDDEN_PERMISSIONS } from '../src/modules/admin/rbac/permission-catalogue';
import {
  AdminTestApp,
  approveRoleDefinitionForTest,
  cleanAdminTables,
  createAdminTestApp,
  loginStaff,
  makeAdminEnv,
  seedActiveStaff,
  setCookies,
  SignedAdminClient,
  totpNow,
} from './utils/admin-test-kit';

/**
 * A4/A5 operational closeout — governance [REAL-PG, synthetic identities only].
 *
 * OPS-C*: role-editor concurrency. A stale effective-permission snapshot can never silently remove newer grants:
 *   latest-version If-Match (unchanged, 409 RESOURCE_VERSION_STALE) + the additive effective-version binding
 *   (expectedEffectiveVersion: 428 when required and missing, 409 ROLE_EFFECTIVE_VERSION_STALE when it differs, both
 *   audited) + the approval-time re-check (STALE EFFECTIVE_VERSION_CHANGED).
 * OPS-G1: the supervised onboarding pathway from the production-like state (only the bootstrap-copied SUPER_ADMIN v2
 *   with 36 permissions and no finance.read is effective; every other role is an UNAPPROVED_BASELINE that confers
 *   nothing): explicit reviewed initial definition of a non-Super-Admin governance-checker role → invite → independent
 *   approval → CLI credential delivery → activation with MFA → Super Admin finance.read expansion approved by the
 *   independent non-Super-Admin checker, while a Super Admin checker stays refused (ROLE_CO_BENEFICIARY). No bootstrap,
 *   no direct SQL grant, no self-approval.
 * OPS_KEEP_DB=1 leaves the final OPS-G1 state in the isolated test database (used to exercise the read-only
 * verification script against a realistic synthetic state).
 */
const API = '/api/v1/admin';
const A = `${API}/auth`;
const NEW_PASSWORD = 'synthetic long passphrase 42';
const OP = { operatorLabel: 'Synthetic Operator', issueReference: 'CHG-SYNTHETIC-OPS' };
/** Reviewed minimal permission set for the independent governance checker (initial COMPLIANCE definition). */
const CHECKER_SET = ['approvals.read', 'staff.permissions.approve', 'staff.read'];
type Live = { session: string; csrf: string };
const EXCLUDED = new Set<string>([...NON_GRANTABLE_PERMISSION_KEYS, ...SUPER_ADMIN_FORBIDDEN_PERMISSIONS, 'finance.read']);
/** A grantable, Super-Admin-allowed catalogue key outside `held` (deterministic; never finance.read). */
const unrelatedAddition = (held: readonly string[]) => ALL_PERMISSION_KEYS.find((p) => !EXCLUDED.has(p) && !held.includes(p))!;

describe('A4/A5 operational closeout — governance (OPS-R0 gated, OPS-C1 … OPS-C4, OPS-G1)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let hasher: RecoveryCodeHasher;
  let n = 0;
  const email = () => `ops${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv(), { ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1' });
    c = new SignedAdminClient(t);
    hasher = t.app.get(AdminCryptoService).hasher;
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
    t.clock.set(Date.UTC(2026, 10, 27, 10, 0, 0));
  });
  afterAll(async () => {
    if (process.env.OPS_KEEP_DB !== '1') await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  async function stepUp(live: Live, secret: Buffer, operation: string, targetType: string, targetId: string, targetVersion: number, body: unknown) {
    const st = await c.send('POST', `${API}/governance/step-up`, {
      session: live.session,
      csrf: live.csrf,
      body: { operation, targetType, targetId, targetVersion, payloadHash: sha256Hex(JSON.stringify(body)) },
    });
    expect([st.status, st.body.error?.code]).toEqual([200, undefined]);
    t.clock.nextTotpStep();
    const v = await c.send('POST', `${A}/step-up/verify`, { session: live.session, csrf: live.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(secret, t.clock) } }).expect(200);
    return v.body.data.stepUpToken as string;
  }

  const latestVersion = async (roleKey: string) => (await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey }, orderBy: { version: 'desc' } })).version;

  /** POST /roles/{roleKey}/definition-changes with a fresh step-up bound to `stepUpVersion` (default = If-Match). */
  async function roleChange(live: Live, secret: Buffer, roleKey: string, body: Record<string, unknown>, ifMatch: number, stepUpVersion = ifMatch) {
    const token = await stepUp(live, secret, 'governance.request.ROLE_DEFINITION_CHANGE', 'staff_role', roleKey, stepUpVersion, body);
    return c.send('POST', `${API}/roles/${roleKey}/definition-changes`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${ifMatch}"` });
  }

  async function decide(live: Live, secret: Buffer, id: string, decision: 'approve' | 'reject' | 'cancel', body: Record<string, unknown> = { reason: 'Reviewed against the change ticket.' }) {
    const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    if (decision === 'cancel') return c.send('POST', `${API}/approvals/${id}/cancel`, { ...live, body, idempotencyKey: key(), ifMatch: `"${r.version}"` });
    const token = await stepUp(live, secret, `governance.${decision}`, 'admin_approval_request', id, r.version, body);
    return c.send('POST', `${API}/approvals/${id}/${decision}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${r.version}"` });
  }

  /** Production-like start: SUPER_ADMIN v2 = baseline copy (36, no finance.read); two Super Admins. */
  async function productionLike() {
    const sa = await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    expect(sa.version).toBe(2);
    expect(ROLE_BASELINE_V1.SUPER_ADMIN).toHaveLength(36);
    expect(ROLE_BASELINE_V1.SUPER_ADMIN).not.toContain('finance.read');
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    return { sa1, sa2, l1: await loginStaff(t, c, sa1), l2: await loginStaff(t, c, sa2) };
  }

  /** productionLike + an already-approved minimal COMPLIANCE checker (fixture) for the concurrency tests. */
  async function withChecker() {
    const base = await productionLike();
    await approveRoleDefinitionForTest(t.prisma, 'COMPLIANCE', { now: t.clock.now(), permissions: CHECKER_SET });
    const chk = await seedActiveStaff(t, email(), ['COMPLIANCE']);
    return { ...base, chk, lc: await loginStaff(t, c, chk) };
  }

  const deniedCount = (reasonCode: string) => t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_APPROVAL_REQUEST_DENIED', outcome: 'DENIED', reasonCode } });

  /**
   * OPS-R0 (gated: OPS_FIXTURE=prodlike, run alone with OPS_KEEP_DB=1) — leaves the production-like state in the isolated DB
   * for the read-only verification script harness ($W2/scripts/ps-verify-harness.sh): SUPER_ADMIN v2 (36, no finance.read),
   * two Super Admins, no independent checker, and one PENDING Super Admin expansion that no eligible checker can approve.
   */
  (process.env.OPS_FIXTURE === 'prodlike' ? it : it.skip)('OPS-R0 fixture: production-like governance state for the read-only verification script', async () => {
    // The script judges expiry against the database clock, so the fixture runs just behind real time.
    t.clock.set(Date.now() - 10 * 60 * 1000);
    const { sa1, l1 } = await productionLike();
    const r = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', { permissions: [...ROLE_BASELINE_V1.SUPER_ADMIN, 'finance.read'].sort(), expectedEffectiveVersion: 2, reason: 'Finance read for oversight, CHG-OPS-R0.' }, 2);
    expect(r.status).toBe(202);
  });

  it('OPS-C1 role read: effectiveVersion, effectivePermissions and readAt describe the definition effective NOW; etag stays the latest version', async () => {
    const { l1 } = await productionLike();
    const r = await c.send('GET', `${API}/roles/SUPER_ADMIN`, { session: l1.session });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ roleKey: 'SUPER_ADMIN', latestVersion: 2, etag: '"2"', effectiveVersion: 2 });
    expect(r.body.data.effectivePermissions).toEqual([...ROLE_BASELINE_V1.SUPER_ADMIN].sort());
    expect(r.body.data.readAt).toBe(t.clock.now().toISOString());
    const comp = await c.send('GET', `${API}/roles/COMPLIANCE`, { session: l1.session });
    expect(comp.body.data).toMatchObject({ latestVersion: 1, etag: '"1"', effectiveVersion: null, effectivePermissions: [] });
  });

  it('OPS-C2 a stale effective snapshot cannot silently remove a newer grant (If-Match 409, binding 409 / 428, audited; a reload preserves it; an intentional removal is explicit)', async () => {
    const { sa1, l1, chk, lc } = await withChecker();
    // Editor E1 loads SUPER_ADMIN at T0.
    const t0 = (await c.send('GET', `${API}/roles/SUPER_ADMIN`, { session: l1.session })).body.data;
    const staleList: string[] = t0.effectivePermissions;
    expect([t0.etag, t0.effectiveVersion, staleList.includes('finance.read')]).toEqual(['"2"', 2, false]);

    // Meanwhile a governed change adds finance.read (v3), approved by the independent checker → effective immediately.
    const grant = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', { permissions: [...staleList, 'finance.read'].sort(), expectedEffectiveVersion: 2, reason: 'Finance read for oversight, CHG-OPS-1.' }, 2);
    expect([grant.status, grant.body.error?.code]).toEqual([202, undefined]);
    expect(grant.body.data.details).toMatchObject({ added: ['finance.read'], removed: [], baseVersion: 2, expectedEffectiveVersion: 2, effectiveVersionBinding: 'BOUND' });
    const ok = await decide(lc, chk.totpSecret, grant.body.data.id, 'approve');
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    expect(await latestVersion('SUPER_ADMIN')).toBe(3);

    // E1 now saves its stale list plus an unrelated addition → this would drop finance.read.
    const extra = unrelatedAddition(staleList);
    const staleBody = { permissions: [...staleList, extra].sort(), reason: 'Unrelated addition from a stale screen.' };
    // (a) old etag → the unchanged latest-version If-Match refuses it.
    t.redis.store.clear();
    const a = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', staleBody, 2, 3);
    expect([a.status, a.body.error.code, a.body.error.context?.currentVersion]).toEqual([409, 'RESOURCE_VERSION_STALE', 3]);
    // (b) refreshed etag only, binding to the stale effective version → 409 ROLE_EFFECTIVE_VERSION_STALE (audited).
    t.redis.store.clear();
    const b = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', { ...staleBody, expectedEffectiveVersion: 2 }, 3);
    expect([b.status, b.body.error.code]).toEqual([409, 'ROLE_EFFECTIVE_VERSION_STALE']);
    expect(b.body.error.context).toMatchObject({ currentEffectiveVersion: 3, expectedEffectiveVersion: 2, latestVersion: 3 });
    expect(await deniedCount('ROLE_EFFECTIVE_VERSION_STALE')).toBe(1);
    const staleAudit = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_APPROVAL_REQUEST_DENIED', reasonCode: 'ROLE_EFFECTIVE_VERSION_STALE' } });
    expect([staleAudit.targetType, staleAudit.targetId, staleAudit.details]).toEqual(['staff_role', 'SUPER_ADMIN', { action: 'ROLE_DEFINITION_CHANGE', targetVersion: 3, roleVersion: 3 }]);
    // (c) refreshed etag, no binding, list removes an effective grant → 428 (audited).
    t.redis.store.clear();
    const cc = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', staleBody, 3);
    expect([cc.status, cc.body.error.code]).toEqual([428, 'PRECONDITION_REQUIRED']);
    expect(cc.body.error.context).toMatchObject({ field: 'expectedEffectiveVersion', reasonCode: 'REMOVES_EFFECTIVE_PERMISSIONS', currentEffectiveVersion: 3 });
    expect(await deniedCount('EFFECTIVE_VERSION_REQUIRED')).toBe(1);
    // Nothing was created by the refused attempts.
    expect(await t.prisma.adminApprovalRequest.count({ where: { action: 'ROLE_DEFINITION_CHANGE', status: 'PENDING' } })).toBe(0);

    // (d) proper reload: finance.read is preserved, the diff is the single addition.
    t.redis.store.clear();
    const t1 = (await c.send('GET', `${API}/roles/SUPER_ADMIN`, { session: l1.session })).body.data;
    expect([t1.etag, t1.effectiveVersion, t1.effectivePermissions.includes('finance.read')]).toEqual(['"3"', 3, true]);
    const d = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', { permissions: [...t1.effectivePermissions, extra].sort(), expectedEffectiveVersion: 3, reason: 'Unrelated addition after reload.' }, 3);
    expect([d.status, d.body.error?.code]).toEqual([202, undefined]);
    expect(d.body.data.details).toMatchObject({ added: [extra], removed: [], baseVersion: 3 });
    expect(d.body.data.details.permissions).toContain('finance.read');
    expect((await decide(l1, sa1.totpSecret, d.body.data.id, 'cancel', { reason: 'Superseded by the removal test.' })).status).toBe(200);

    // (e) an intentional removal with the correct binding is accepted and shown to the checker explicitly.
    t.redis.store.clear();
    const e = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', { permissions: t1.effectivePermissions.filter((p: string) => p !== 'finance.read'), expectedEffectiveVersion: 3, reason: 'Intentional removal, CHG-OPS-2.' }, 3);
    expect([e.status, e.body.error?.code]).toEqual([202, undefined]);
    expect(e.body.data.details).toMatchObject({ added: [], removed: ['finance.read'], baseVersion: 3, effectiveVersionBinding: 'BOUND' });
  });

  it('OPS-C3 additions without the binding stay compatible (recorded NOT_REQUIRED); a malformed binding is 400', async () => {
    const { sa1, l1 } = await withChecker();
    const cur = (await c.send('GET', `${API}/roles/COMPLIANCE`, { session: l1.session })).body.data;
    const bad = await roleChange(l1, sa1.totpSecret, 'COMPLIANCE', { permissions: [...cur.effectivePermissions, 'audit.read'].sort(), expectedEffectiveVersion: '2', reason: 'Malformed binding test.' }, 2);
    expect([bad.status, bad.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    t.redis.store.clear();
    const r = await roleChange(l1, sa1.totpSecret, 'COMPLIANCE', { permissions: [...cur.effectivePermissions, 'audit.read'].sort(), reason: 'Audit read for the checker, CHG-OPS-3.' }, 2);
    expect([r.status, r.body.error?.code]).toEqual([202, undefined]);
    expect(r.body.data.details).toMatchObject({ added: ['audit.read'], removed: [], baseVersion: 2, effectiveVersionBinding: 'NOT_REQUIRED' });
  });

  it('OPS-C4 approval re-checks the effective version the diff was computed against (STALE EFFECTIVE_VERSION_CHANGED)', async () => {
    const { sa1, l1, chk, lc } = await withChecker();
    // A later definition v3 that becomes effective only in the future (synthetic: the A2 executor always uses "now").
    const future = new Date(t.clock.now().getTime() + 3_600_000);
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now(), effectiveAt: future, permissions: [...ROLE_BASELINE_V1.SUPER_ADMIN, 'finance.read'] });
    const r = (await c.send('GET', `${API}/roles/SUPER_ADMIN`, { session: l1.session })).body.data;
    expect([r.etag, r.effectiveVersion]).toEqual(['"3"', 2]);
    const req = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', { permissions: [...r.effectivePermissions, unrelatedAddition(r.effectivePermissions)].sort(), expectedEffectiveVersion: 2, reason: 'Change based on v2, CHG-OPS-4.' }, 3);
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    expect(req.body.data.details.baseVersion).toBe(2);
    t.clock.advance(3_601);
    const lc2 = await loginStaff(t, c, chk);
    void lc;
    const res = await decide(lc2, chk.totpSecret, req.body.data.id, 'approve');
    expect([res.status, res.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
    const closed = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: req.body.data.id } });
    expect([closed.status, (closed.decisionDetails as Record<string, unknown>)?.staleReason]).toEqual(['STALE', 'EFFECTIVE_VERSION_CHANGED']);
    expect(await latestVersion('SUPER_ADMIN')).toBe(3);
  });

  it('OPS-G1 supervised onboarding: reviewed initial checker role → invite → activation → SA finance.read approved by the independent non-Super-Admin; SA co-beneficiary stays refused', async () => {
    const { sa1, sa2, l1, l2 } = await productionLike();

    // 1. Initial COMPLIANCE definition: explicit confirmation required (never a silent draft/empty default).
    const missing = await roleChange(l1, sa1.totpSecret, 'COMPLIANCE', { permissions: CHECKER_SET, reason: 'Initial governance-checker definition, CHG-OPS-10.' }, 1);
    expect([missing.status, missing.body.error.code, missing.body.error.context?.reasonCode]).toEqual([428, 'PRECONDITION_REQUIRED', 'INITIAL_DEFINITION']);
    t.redis.store.clear();
    const empty = await roleChange(l1, sa1.totpSecret, 'COMPLIANCE', { permissions: [], expectedEffectiveVersion: null, reason: 'Empty initial definition (negative).' }, 1);
    expect([empty.status, empty.body.error.code, empty.body.error.context?.reasonCode]).toEqual([422, 'INVALID_STATE', 'EMPTY_INITIAL_DEFINITION']);
    expect(await deniedCount('EMPTY_INITIAL_DEFINITION')).toBe(1);
    t.redis.store.clear();
    const init = await roleChange(l1, sa1.totpSecret, 'COMPLIANCE', { permissions: CHECKER_SET, expectedEffectiveVersion: null, reason: 'Initial governance-checker definition, CHG-OPS-10.' }, 1);
    expect([init.status, init.body.error?.code]).toEqual([202, undefined]);
    expect(init.body.data.details).toMatchObject({ roleKey: 'COMPLIANCE', permissions: CHECKER_SET, added: CHECKER_SET, removed: [], baseVersion: null, expectedEffectiveVersion: null, effectiveVersionBinding: 'BOUND' });
    const self = await c.send('POST', `${API}/approvals/${init.body.data.id}/approve`, { ...l1, body: { reason: 'Approving my own request.' }, idempotencyKey: key(), ifMatch: '"1"' });
    expect([self.status, self.body.error.code]).toEqual([403, 'SELF_APPROVAL_FORBIDDEN']);
    const initOk = await decide(l2, sa2.totpSecret, init.body.data.id, 'approve');
    expect([initOk.status, initOk.body.error?.code]).toEqual([200, undefined]);
    const comp = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'COMPLIANCE' }, orderBy: { version: 'desc' }, include: { approval: true } });
    expect([comp.version, comp.status, comp.permissions, comp.approval?.kind, comp.approval?.makerStaffId, comp.approval?.checkerStaffId]).toEqual([
      2,
      'APPROVED',
      CHECKER_SET,
      'A2_MAKER_CHECKER',
      sa1.staffId,
      sa2.staffId,
    ]);

    // 2. Invite a separate (synthetic) person into COMPLIANCE: maker sa1, independent checker sa2.
    const mail = email();
    const invBody = { email: mail, displayName: 'Synthetic Governance Checker', roleKeys: ['COMPLIANCE'], reason: 'Independent governance checker, HR-OPS-77.' };
    t.redis.store.clear();
    const invToken = await stepUp(l1, sa1.totpSecret, 'governance.request.STAFF_INVITE', 'staff_directory', 'invite', 0, invBody);
    const inv = await c.send('POST', `${API}/staff/invitations`, { ...l1, body: invBody, stepUp: invToken, idempotencyKey: key() });
    expect([inv.status, inv.body.error?.code]).toEqual([202, undefined]);
    const invOk = await decide(l2, sa2.totpSecret, inv.body.data.id, 'approve');
    expect([invOk.status, invOk.body.error?.code]).toEqual([200, undefined]);

    // 3. Operator CLI delivers credentials (two channels); the person sets a password and enrols MFA.
    const issued = await issueProvisionedCredentials(t.prisma, hasher, { email: mail, ...OP, now: t.clock.now() });
    await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: issued.invitation.invitationToken, password: NEW_PASSWORD } }).expect(200);
    const login = await c.send('POST', `${A}/login`, { body: { email: mail, password: NEW_PASSWORD } });
    expect(login.status).toBe(200);
    const ck = setCookies(login);
    const ch = { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    const en = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: issued.invitation.enrolmentPin } }).expect(200);
    const secret = base32Decode(new URL(en.body.data.otpauthUri).searchParams.get('secret')!);
    t.clock.nextTotpStep();
    await c.send('POST', `${A}/mfa/enrol/confirm`, { ...ch, body: { enrolmentId: en.body.data.enrolmentId, code: totpNow(secret, t.clock) } }).expect(200);
    t.clock.nextTotpStep();
    const verify = await c.send('POST', `${A}/mfa/verify`, { ...ch, body: { method: 'totp', code: totpNow(secret, t.clock) } }).expect(200);
    expect(verify.body.data.roles).toEqual(['COMPLIANCE']);
    expect([...verify.body.data.permissions].sort()).toEqual(CHECKER_SET);
    const vc = setCookies(verify);
    const lp: Live = { session: vc.get(ADMIN_COOKIES.session)!, csrf: vc.get(ADMIN_COOKIES.csrf)! };

    // 4. Super Admin finance.read expansion through governance (only that key; nothing else).
    t.redis.store.clear();
    const sa = (await c.send('GET', `${API}/roles/SUPER_ADMIN`, { session: l1.session })).body.data;
    const forbiddenTry = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', { permissions: [...sa.effectivePermissions, 'finance.approve'].sort(), expectedEffectiveVersion: 2, reason: 'Forbidden money permission (negative).' }, 2);
    expect([forbiddenTry.status, forbiddenTry.body.error.code]).toEqual([422, 'INVALID_STATE']);
    t.redis.store.clear();
    const exp = await roleChange(l1, sa1.totpSecret, 'SUPER_ADMIN', { permissions: [...sa.effectivePermissions, 'finance.read'].sort(), expectedEffectiveVersion: 2, reason: 'Finance read-only oversight, CHG-OPS-11.' }, 2);
    expect([exp.status, exp.body.error?.code]).toEqual([202, undefined]);
    expect(exp.body.data.details).toMatchObject({ added: ['finance.read'], removed: [], baseVersion: 2 });
    // A Super Admin checker is a co-beneficiary → refused (audited ROLE_CO_BENEFICIARY), the request stays PENDING.
    const view = await c.send('GET', `${API}/approvals/${exp.body.data.id}`, { session: l2.session });
    expect(view.body.data.viewer).toMatchObject({ canApprove: false, blockedReason: 'ROLE_CO_BENEFICIARY' });
    const co = await c.send('POST', `${API}/approvals/${exp.body.data.id}/approve`, { ...l2, body: { reason: 'Approve my own role.' }, idempotencyKey: key(), ifMatch: '"1"' });
    expect([co.status, co.body.error.code]).toEqual([403, 'AFFECTED_PARTY_FORBIDDEN']);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_APPROVAL_DECISION_DENIED', reasonCode: 'ROLE_CO_BENEFICIARY' } })).toBe(1);
    // The independent non-Super-Admin checker approves with their own step-up.
    const pv = await c.send('GET', `${API}/approvals/${exp.body.data.id}`, { session: lp.session });
    expect(pv.body.data.viewer).toMatchObject({ canApprove: true });
    const done = await decide(lp, secret, exp.body.data.id, 'approve', { reason: 'Reviewed: read-only finance oversight only.' });
    expect([done.status, done.body.error?.code]).toEqual([200, undefined]);
    const v3 = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'SUPER_ADMIN' }, orderBy: { version: 'desc' }, include: { approval: true } });
    expect([v3.version, v3.permissions.length, v3.permissions.includes('finance.read'), v3.approval?.makerStaffId, v3.effectiveAt?.toISOString()]).toEqual([
      3,
      37,
      true,
      sa1.staffId,
      t.clock.now().toISOString(),
    ]);
    const s1 = await c.send('GET', `${A}/session`, { session: l1.session });
    expect(s1.body.data.permissions).toContain('finance.read');
    expect(s1.body.data.permissions).not.toEqual(expect.arrayContaining(['finance.approve', 'finance.reconcile', 'finance.reconcile.approve']));
    // Evidence trail: every step is an audited, maker-checker request (no bootstrap, no direct grant).
    expect(await t.prisma.staffRoleApproval.count({ where: { kind: { not: 'A2_MAKER_CHECKER' } } })).toBe(0);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_ROLE_DEFINITION_APPROVED' } })).toBe(2);
  });
});
