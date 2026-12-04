import { randomBytes } from 'node:crypto';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { StaffMfaService } from '../src/modules/admin/auth/services/staff-mfa.service';
import { issueProvisionedCredentials } from '../src/modules/admin/cli/admin-cli.governance';
import { AdminCryptoService } from '../src/modules/admin/core/admin-crypto.service';
import { base32Decode } from '../src/modules/admin/crypto/totp';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { RecoveryCodeHasher } from '../src/modules/admin/crypto/recovery-code.hasher';
import { ALL_PERMISSION_KEYS, NON_GRANTABLE_PERMISSION_KEYS, SUPER_ADMIN_FORBIDDEN_PERMISSIONS } from '../src/modules/admin/rbac/permission-catalogue';
import {
  AdminTestApp,
  approveRoleDefinitionForTest,
  cleanAdminTables,
  createAdminTestApp,
  loginStaff,
  makeAdminEnv,
  SeededStaff,
  seedActiveStaff,
  setCookies,
  SignedAdminClient,
  totpNow,
} from './utils/admin-test-kit';

/**
 * Phase A2 staff governance (G-01 … G-19) [REAL-PG]. Every mutation is a maker-checker request; nothing changes
 * until an independent checker approves; credentials only ever leave through the operator CLI.
 */
const API = '/api/v1/admin';
const A = `${API}/auth`;
const NEW_PASSWORD = 'synthetic long passphrase 42';
const OP = { operatorLabel: 'Synthetic Operator', issueReference: 'CHG-SYNTHETIC-A2' };
const SECRET_FIELDS = /passwordHash|secretCiphertext|tokenHash|enrolmentPinHmac|codeHmac|ipClassHash|eventHash|prevHash|idempotencyKey|requestDigest|makerSessionId|checkerSessionId/;

type Live = { session: string; csrf: string };
const NON_GRANTABLE = new Set<string>(NON_GRANTABLE_PERMISSION_KEYS);
/** A grantable catalogue permission that is not in `held` (deterministic: first in catalogue order). */
const grantableNotIn = (held: readonly string[]) => ALL_PERMISSION_KEYS.find((p) => !NON_GRANTABLE.has(p) && !held.includes(p))!;

describe('Admin A2 staff governance (G-01 … G-19)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let hasher: RecoveryCodeHasher;
  let n = 0;
  const email = () => `gov${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv(), { ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1' });
    c = new SignedAdminClient(t);
    hasher = t.app.get(AdminCryptoService).hasher;
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
  });
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  /** Two independent Super Admins (approved definition) and a COMPLIANCE member (approved definition). */
  async function team() {
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    await approveRoleDefinitionForTest(t.prisma, 'COMPLIANCE', { now: t.clock.now() });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const comp = await seedActiveStaff(t, email(), ['COMPLIANCE']);
    return { sa1, sa2, comp, l1: await loginStaff(t, c, sa1), l2: await loginStaff(t, c, sa2), lc: await loginStaff(t, c, comp) };
  }

  async function stepUp(live: Live, s: SeededStaff, operation: string, targetType: string, targetId: string, targetVersion: number, body: unknown) {
    const st = await c.send('POST', `${API}/governance/step-up`, {
      session: live.session,
      csrf: live.csrf,
      body: { operation, targetType, targetId, targetVersion, payloadHash: sha256Hex(JSON.stringify(body)) },
    });
    expect([st.status, st.body.error?.code]).toEqual([200, undefined]);
    t.clock.nextTotpStep();
    const v = await c
      .send('POST', `${A}/step-up/verify`, { session: live.session, csrf: live.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } })
      .expect(200);
    return v.body.data.stepUpToken as string;
  }

  const version = async (staffId: string) => (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: staffId } })).version;

  /** Maker request on a staff member: step-up + Idempotency-Key + If-Match. */
  async function staffRequest(live: Live, s: SeededStaff, action: string, path: string, targetId: string, body: Record<string, unknown>, opts: { idem?: string; ifMatch?: string } = {}) {
    const v = await version(targetId);
    const token = await stepUp(live, s, `governance.request.${action}`, 'staff_account', targetId, v, body);
    return c.send('POST', `${API}/staff/${targetId}/${path}`, { ...live, body, stepUp: token, idempotencyKey: opts.idem ?? key(), ifMatch: opts.ifMatch ?? `"${v}"` });
  }

  async function decide(live: Live, s: SeededStaff, id: string, decision: 'approve' | 'reject', body: Record<string, unknown> = { reason: 'Verified with the line manager.' }) {
    const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    const token = await stepUp(live, s, `governance.${decision}`, 'admin_approval_request', id, r.version, body);
    return c.send('POST', `${API}/approvals/${id}/${decision}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${r.version}"` });
  }

  async function invite(live: Live, s: SeededStaff, body: Record<string, unknown>, idem = key()) {
    const token = await stepUp(live, s, 'governance.request.STAFF_INVITE', 'staff_directory', 'invite', 0, body);
    return c.send('POST', `${API}/staff/invitations`, { ...live, body, stepUp: token, idempotencyKey: idem });
  }

  async function enrol(inv: { invitationToken: string; enrolmentPin: string }, mail: string, accept = true, password = NEW_PASSWORD) {
    if (accept) await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: inv.invitationToken, password } }).expect(200);
    const login = await c.send('POST', `${A}/login`, { body: { email: mail, password } });
    expect([login.status, login.body.error?.code]).toEqual([200, undefined]);
    const ck = setCookies(login);
    const ch = { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    const en = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: inv.enrolmentPin } }).expect(200);
    const secret = base32Decode(new URL(en.body.data.otpauthUri).searchParams.get('secret')!);
    t.clock.nextTotpStep();
    const confirm = await c.send('POST', `${A}/mfa/enrol/confirm`, { ...ch, body: { enrolmentId: en.body.data.enrolmentId, code: totpNow(secret, t.clock) } });
    expect([confirm.status, confirm.body.error?.code]).toEqual([200, undefined]);
    t.clock.nextTotpStep();
    const verify = await c.send('POST', `${A}/mfa/verify`, { ...ch, body: { method: 'totp', code: totpNow(secret, t.clock) } }).expect(200);
    return { secret, verify, confirm };
  }

  // ── Invitation lifecycle ──────────────────────────────────────────────────

  it('G-01 invite: request changes nothing; self-approval 403 (audited); independent approval creates the INVITED account + OPEN ticket; the CLI issues credentials; enrolment activates the approved role', async () => {
    const { sa1, sa2, l1, l2 } = await team();
    const mail = email();
    const body = { email: mail, displayName: 'Synthetic New Analyst', roleKeys: ['COMPLIANCE'], reason: 'New compliance analyst, HR ticket HR-1042.' };
    const req = await invite(l1, sa1, body);
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    expect(req.body.data).toMatchObject({ action: 'STAFF_INVITE', status: 'PENDING', version: 1, viewer: { canApprove: false, canCancel: true, blockedReason: 'SELF_APPROVAL' } });
    expect(await t.prisma.staffAccount.count({ where: { normalizedEmail: mail } })).toBe(0);
    const id = req.body.data.id as string;

    // The governance step-up itself refuses the maker (403) before a code is spent.
    const selfStepUp = await c.send('POST', `${API}/governance/step-up`, {
      ...l1,
      body: { operation: 'governance.approve', targetType: 'admin_approval_request', targetId: id, targetVersion: 1, payloadHash: sha256Hex('{}') },
    });
    expect(selfStepUp.status).toBe(403);
    const selfDirect = await c.send('POST', `${API}/approvals/${id}/approve`, { ...l1, body: { reason: 'x'.repeat(12) }, idempotencyKey: key(), ifMatch: '"1"' });
    expect([selfDirect.status, selfDirect.body.error.code]).toEqual([403, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_APPROVAL_DECISION_DENIED', reasonCode: 'SELF_APPROVAL' } })).toBe(1);

    const ok = await decide(l2, sa2, id, 'approve');
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    expect(ok.body.data).toMatchObject({ status: 'APPROVED', executionResult: { roles: ['COMPLIANCE'], credentialDelivery: 'OPERATOR_CLI' } });
    expect(JSON.stringify(ok.body)).not.toMatch(/invitationToken|enrolmentPin|pin"/i);
    const staff = await t.prisma.staffAccount.findUniqueOrThrow({ where: { normalizedEmail: mail }, include: { roleAssignments: true } });
    expect([staff.status, staff.passwordHash]).toEqual(['INVITED', null]);
    expect(staff.roleAssignments.map((a) => [a.roleKey, a.status, a.grantedApprovalId])).toEqual([['COMPLIANCE', 'PENDING_ACTIVATION', id]]);
    expect(await t.prisma.staffInvitation.count({ where: { staffAccountId: staff.id } })).toBe(0);
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: staff.id, status: 'OPEN', purpose: 'ONBOARDING' } })).toBe(1);

    // A second decision is refused (single use).
    const again = await c.send('POST', `${API}/approvals/${id}/reject`, { ...l2, body: { reason: 'Changed my mind entirely.' }, idempotencyKey: key(), ifMatch: '"2"' });
    expect([again.status, again.body.error.code]).toEqual([409, 'APPROVAL_NOT_PENDING']);

    const issued = await issueProvisionedCredentials(t.prisma, hasher, { email: mail, ...OP, now: t.clock.now() });
    expect(issued.purpose).toBe('ONBOARDING');
    await expect(issueProvisionedCredentials(t.prisma, hasher, { email: mail, ...OP, now: t.clock.now() })).rejects.toMatchObject({ code: 'NO_OPEN_TICKET' });
    const e = await enrol(issued.invitation, mail);
    expect(e.verify.body.data).toMatchObject({ roles: ['COMPLIANCE'] });
    expect(e.verify.body.data.permissions).toContain('staff.read');
    const active = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: staff.id }, include: { roleAssignments: true } });
    expect([active.status, active.roleAssignments[0].status]).toEqual(['ACTIVE', 'ACTIVE']);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: { in: ['STAFF_APPROVAL_REQUESTED', 'STAFF_APPROVAL_APPROVED', 'STAFF_INVITED', 'STAFF_CREDENTIALS_ISSUED'] } } })).toBe(4);
  });

  it('G-02 Idempotency-Key: same body replays the same request; a different body is 422; missing key 400; a second invite for the same email is 409 while pending', async () => {
    const { sa1, l1 } = await team();
    const body = { email: email(), displayName: 'Synthetic Replay', roleKeys: ['COMPLIANCE'], reason: 'Replay test for HR-2001.' };
    const idem = key();
    const first = await invite(l1, sa1, body, idem);
    expect(first.status).toBe(202);
    const replay = await c.send('POST', `${API}/staff/invitations`, { ...l1, body, idempotencyKey: idem });
    expect([replay.status, replay.body.data.id, replay.body.data.idempotentReplay]).toEqual([202, first.body.data.id, true]);
    const changed = await c.send('POST', `${API}/staff/invitations`, { ...l1, body: { ...body, displayName: 'Other' }, idempotencyKey: idem });
    expect([changed.status, changed.body.error.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const none = await c.send('POST', `${API}/staff/invitations`, { ...l1, body });
    expect([none.status, none.body.error.code]).toEqual([400, 'IDEMPOTENCY_KEY_REQUIRED']);
    const dup = await invite(l1, sa1, { ...body, reason: 'Second attempt HR-2001.' });
    expect([dup.status, dup.body.error.code]).toEqual([409, 'APPROVAL_ALREADY_PENDING']);
    expect(await t.prisma.adminApprovalRequest.count()).toBe(1);
  });

  // ── Suspension, staleness, step-up binding, cancel ───────────────────────

  it('G-03 suspend: If-Match required (428) and checked (409); approval suspends and closes every session of the target in the same transaction', async () => {
    const { sa1, sa2, comp, l1, l2, lc } = await team();
    const body = { reason: 'Device reported lost, ticket SEC-77.' };
    const noMatch = await c.send('POST', `${API}/staff/${comp.staffId}/suspend`, { ...l1, body, idempotencyKey: key() });
    expect([noMatch.status, noMatch.body.error.code]).toEqual([428, 'PRECONDITION_REQUIRED']);
    const stale = await staffRequest(l1, sa1, 'STAFF_SUSPEND', 'suspend', comp.staffId, body, { ifMatch: '"99"' });
    expect([stale.status, stale.body.error.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
    t.redis.store.clear();
    const req = await staffRequest(l1, sa1, 'STAFF_SUSPEND', 'suspend', comp.staffId, body);
    expect(req.status).toBe(202);
    // Nothing changed yet.
    expect((await c.send('GET', `${A}/session`, { session: lc.session })).status).toBe(200);
    const ok = await decide(l2, sa2, req.body.data.id, 'approve');
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: comp.staffId } })).status).toBe('SUSPENDED');
    expect((await c.send('GET', `${A}/session`, { session: lc.session })).status).toBe(401);
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: comp.staffId, revokedAt: null } })).toBe(0);
  });

  it('G-04 a target that changed after the request makes approval STALE (committed, 409) and changes nothing', async () => {
    const { sa1, sa2, comp, l1, l2 } = await team();
    const req = await staffRequest(l1, sa1, 'STAFF_SESSIONS_REVOKE', 'sessions/revoke', comp.staffId, { reason: 'Suspicious login seen, SEC-78.' });
    expect(req.status).toBe(202);
    await t.prisma.staffAccount.update({ where: { id: comp.staffId }, data: { version: { increment: 1 } } });
    const r = await decide(l2, sa2, req.body.data.id, 'approve');
    expect([r.status, r.body.error.code, r.body.error.context?.status]).toEqual([409, 'RESOURCE_VERSION_STALE', 'STALE']);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: req.body.data.id } })).status).toBe('STALE');
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: comp.staffId, revokedAt: null } })).toBe(1);
  });

  it('G-05 step-up is bound to operation, target, version and exact body; a token for one request cannot authorise another', async () => {
    const { sa1, comp, l1 } = await team();
    const v = await version(comp.staffId);
    const body = { reason: 'Device reported lost, ticket SEC-79.' };
    const token = await stepUp(l1, sa1, 'governance.request.STAFF_SUSPEND', 'staff_account', comp.staffId, v, body);
    const wrongOp = await c.send('POST', `${API}/staff/${comp.staffId}/offboard`, { ...l1, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect(wrongOp.status).toBeGreaterThanOrEqual(400);
    const wrongBody = await c.send('POST', `${API}/staff/${comp.staffId}/suspend`, { ...l1, body: { reason: 'A different reason text.' }, stepUp: token, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect(wrongBody.status).toBeGreaterThanOrEqual(400);
    const noToken = await c.send('POST', `${API}/staff/${comp.staffId}/suspend`, { ...l1, body, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect(noToken.status).toBeGreaterThanOrEqual(400);
    expect(await t.prisma.adminApprovalRequest.count()).toBe(0);
    // Self-targets are refused outright.
    const self = await c.send('POST', `${API}/governance/step-up`, {
      ...l1,
      body: { operation: 'governance.request.STAFF_SUSPEND', targetType: 'staff_account', targetId: sa1.staffId, targetVersion: 1, payloadHash: sha256Hex('{}') },
    });
    expect(self.status).toBe(400);
  });

  it('G-06 only the maker can cancel; reject records the checker; closed requests cannot be decided again', async () => {
    const { sa1, sa2, comp, l1, l2 } = await team();
    const a = await staffRequest(l1, sa1, 'STAFF_SUSPEND', 'suspend', comp.staffId, { reason: 'Leave of absence, HR-9.' });
    const id = a.body.data.id as string;
    const byOther = await c.send('POST', `${API}/approvals/${id}/cancel`, { ...l2, body: {}, ifMatch: '"1"' });
    expect([byOther.status, byOther.body.error.code]).toEqual([403, 'FORBIDDEN']);
    const cancelled = await c.send('POST', `${API}/approvals/${id}/cancel`, { ...l1, body: {}, ifMatch: '"1"' });
    expect([cancelled.status, cancelled.body.data.status]).toEqual([200, 'CANCELLED']);
    t.redis.store.clear();
    const b = await staffRequest(l1, sa1, 'STAFF_SUSPEND', 'suspend', comp.staffId, { reason: 'Leave of absence, HR-10.' });
    const rej = await decide(l2, sa2, b.body.data.id, 'reject', { reason: 'Not supported by HR yet.' });
    expect([rej.status, rej.body.data.status, rej.body.data.checker.staffId]).toEqual([200, 'REJECTED', sa2.staffId]);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: comp.staffId } })).status).toBe('ACTIVE');
  });

  it('G-07 permissions: COMPLIANCE may request a suspension but cannot approve; nobody may decide a request about themselves', async () => {
    const { sa1, sa2, comp, l1, l2, lc } = await team();
    const req = await staffRequest(lc, comp, 'STAFF_SUSPEND', 'suspend', sa1.staffId, { reason: 'Policy breach review, CMP-3.' });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    const id = req.body.data.id as string;
    const affected = await c.send('POST', `${API}/approvals/${id}/approve`, { ...l1, body: { reason: 'It is me, approving.' }, idempotencyKey: key(), ifMatch: '"1"' });
    expect([affected.status, affected.body.error.code]).toEqual([403, 'AFFECTED_PARTY_FORBIDDEN']);
    // COMPLIANCE cannot invite.
    const inv = await c.send('POST', `${API}/staff/invitations`, { ...lc, body: { email: email(), displayName: 'X', roleKeys: ['AUDITOR'], reason: 'Not allowed for me.' }, idempotencyKey: key() });
    expect(inv.status).toBe(403);
    const ok = await decide(l2, sa2, id, 'approve');
    expect([ok.status, ok.body.data.status]).toEqual([200, 'APPROVED']);
  });

  // ── Roles ────────────────────────────────────────────────────────────────

  it('G-08 role grant: a conflicting combination is refused at request time; an approved grant takes effect on the next request', async () => {
    const { sa1, sa2, comp, l1, l2, lc } = await team();
    const conflict = await staffRequest(l1, sa1, 'STAFF_ROLE_GRANT', 'roles/grant', sa2.staffId, { roleKey: 'FINANCE', reason: 'Cover for finance lead.' });
    expect([conflict.status, conflict.body.error.code]).toEqual([422, 'ROLE_CONFLICT']);
    expect(conflict.body.error.context.conflicts).toBeDefined();
    await approveRoleDefinitionForTest(t.prisma, 'OPERATIONS', { now: t.clock.now() });
    const req = await staffRequest(l1, sa1, 'STAFF_ROLE_GRANT', 'roles/grant', comp.staffId, { roleKey: 'OPERATIONS', reason: 'Joins operations rota, OPS-5.' });
    expect(req.status).toBe(202);
    const ok = await decide(l2, sa2, req.body.data.id, 'approve');
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    const s = await c.send('GET', `${A}/session`, { session: lc.session });
    // Role grants bump the staff version; the existing session stays valid and sees the new role.
    expect(s.status).toBe(200);
    expect(s.body.data.roles).toEqual(['COMPLIANCE', 'OPERATIONS']);
  });

  it('G-09 role definition change: a holder cannot approve an expansion of their own role; an independent checker can, and the new version is effective immediately', async () => {
    const { sa1, sa2, comp, l1, l2, lc } = await team();
    const roleVersion = (await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'COMPLIANCE' }, orderBy: { version: 'desc' } })).version;
    const current = (await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'COMPLIANCE' }, orderBy: { version: 'desc' } })).permissions;
    const addition = grantableNotIn(current);
    const body = { permissions: [...current, addition].sort(), reason: 'Extra read access for compliance, CHG-12.' };
    const token = await stepUp(l1, sa1, 'governance.request.ROLE_DEFINITION_CHANGE', 'staff_role', 'COMPLIANCE', roleVersion, body);
    const req = await c.send('POST', `${API}/roles/COMPLIANCE/definition-changes`, { ...l1, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${roleVersion}"` });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    expect([req.body.data.details.added, req.body.data.details.removed]).toEqual([[addition], []]);
    const ok = await decide(l2, sa2, req.body.data.id, 'approve');
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    const latest = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'COMPLIANCE' }, orderBy: { version: 'desc' }, include: { approval: true } });
    expect([latest.version, latest.status, latest.approval?.kind, latest.approval?.approvalRequestId]).toEqual([roleVersion + 1, 'APPROVED', 'A2_MAKER_CHECKER', req.body.data.id]);
    expect((await c.send('GET', `${A}/session`, { session: lc.session })).body.data.permissions).toContain(addition);
    // Identical definition → 422 (nothing to approve).
    t.redis.store.clear();
    const sameBody = { permissions: [...current, addition].sort(), reason: 'No-op change attempt, CHG-14.' };
    const sameToken = await stepUp(l1, sa1, 'governance.request.ROLE_DEFINITION_CHANGE', 'staff_role', 'COMPLIANCE', roleVersion + 1, sameBody);
    const same = await c.send('POST', `${API}/roles/COMPLIANCE/definition-changes`, { ...l1, body: sameBody, stepUp: sameToken, idempotencyKey: key(), ifMatch: `"${roleVersion + 1}"` });
    expect([same.status, same.body.error.code]).toEqual([422, 'INVALID_STATE']);
    void comp;

    // Expansion of SUPER_ADMIN: sa2 holds the role → co-beneficiary → 403.
    t.redis.store.clear();
    const saVersion = (await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'SUPER_ADMIN' }, orderBy: { version: 'desc' } })).version;
    const saPerms = (await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'SUPER_ADMIN' }, orderBy: { version: 'desc' } })).permissions;
    const extra = grantableNotIn([...saPerms, ...SUPER_ADMIN_FORBIDDEN_PERMISSIONS]);
    {
      const saBody = { permissions: [...saPerms, extra].sort(), reason: 'Expansion test, CHG-13.' };
      const saToken = await stepUp(l1, sa1, 'governance.request.ROLE_DEFINITION_CHANGE', 'staff_role', 'SUPER_ADMIN', saVersion, saBody);
      const saReq = await c.send('POST', `${API}/roles/SUPER_ADMIN/definition-changes`, { ...l1, body: saBody, stepUp: saToken, idempotencyKey: key(), ifMatch: `"${saVersion}"` });
      expect([saReq.status, saReq.body.error?.code]).toEqual([202, undefined]);
      const deny = await c.send('POST', `${API}/approvals/${saReq.body.data.id}/approve`, { ...l2, body: { reason: 'Approve my own role.' }, idempotencyKey: key(), ifMatch: '"1"' });
      expect([deny.status, deny.body.error.code]).toEqual([403, 'AFFECTED_PARTY_FORBIDDEN']);
    }
  });

  // ── MFA reset and recovery ───────────────────────────────────────────────

  it('G-10 MFA reset: needs identityVerified; keeps the password, revokes the factor and sessions, and re-enrols through a CLI-issued PIN', async () => {
    const { sa1, sa2, comp, l1, l2, lc } = await team();
    const body = { identityVerification: { method: 'VIDEO_CALL', reference: 'SEC-CASE-501' }, reason: 'Phone replaced, verified by video.' };
    const req = await staffRequest(l1, sa1, 'STAFF_MFA_RESET', 'mfa-reset', comp.staffId, body);
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    const noConfirm = await decide(l2, sa2, req.body.data.id, 'approve');
    expect([noConfirm.status, noConfirm.body.error.code]).toEqual([400, 'VALIDATION_FAILED']);
    t.redis.store.clear();
    const ok = await decide(l2, sa2, req.body.data.id, 'approve', { reason: 'Identity confirmed on video.', identityVerified: true });
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    const s = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: comp.staffId } });
    expect(s.status).toBe('PENDING_MFA');
    expect(s.passwordHash).not.toBeNull();
    expect((await c.send('GET', `${A}/session`, { session: lc.session })).status).toBe(401);
    expect(await t.prisma.staffMfaFactor.count({ where: { staffAccountId: comp.staffId, status: 'ACTIVE' } })).toBe(0);
    const issued = await issueProvisionedCredentials(t.prisma, hasher, { email: comp.email, ...OP, now: t.clock.now() });
    expect(issued.purpose).toBe('MFA_RESET');
    // Old password (no invitation acceptance needed), new authenticator; the old factor's codes are useless.
    const e = await enrol(issued.invitation, comp.email, false, comp.password);
    expect(e.verify.body.data.roles).toEqual(['COMPLIANCE']);
    const after = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: comp.staffId } });
    expect(after.status).toBe('ACTIVE');
    expect(await t.prisma.staffMfaFactor.count({ where: { staffAccountId: comp.staffId, status: 'ACTIVE', id: { not: comp.factorId } } })).toBe(1);
  });

  it('G-11 recovery: a restricted account needs an independent approval; after the CLI issues a recovery invitation, a NEW password and NEW authenticator complete it and clear the restriction', async () => {
    const { sa1, sa2, comp, l1, l2 } = await team();
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, comp.staffId, t.clock.now()));
    const login = await c.send('POST', `${A}/login`, { body: { email: comp.email, password: comp.password } }).expect(200);
    const ck = setCookies(login);
    await c.send('POST', `${A}/mfa/recovery`, { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)!, body: { code: codes[0] } }).expect(403);
    const restricted = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: comp.staffId } });
    const authId = restricted.recoveryReviewAuthorizationId!;
    expect(authId).toBeTruthy();

    const details = await c.send('GET', `${API}/staff/${comp.staffId}`, { session: l1.session });
    expect(details.body.data.recovery).toMatchObject({ restricted: true, recoveryAuthorizationId: authId, status: 'RESTRICTED_PENDING_SECURITY_REVIEW' });
    // Risk-increasing actions are blocked by the review; suspension (risk-reducing) stays available.
    expect(details.body.data.availableActions.STAFF_MFA_RESET).toMatchObject({ state: 'RECOVERY_RESTRICTED', reason: 'INVALID_STATE' });
    expect(details.body.data.availableActions.STAFF_SUSPEND.state).toBe('AVAILABLE');

    const body = { recoveryAuthorizationId: authId, identityVerification: { method: 'IN_PERSON', reference: 'SEC-CASE-777' }, reason: 'Recovery code used from a new phone.' };
    const req = await staffRequest(l1, sa1, 'STAFF_RECOVERY_COMPLETE', 'recovery-review', comp.staffId, body);
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    const ok = await decide(l2, sa2, req.body.data.id, 'approve', { reason: 'Identity checked in person.', identityVerified: true });
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    const mid = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: comp.staffId } });
    expect([mid.status, mid.passwordHash, mid.recoveryReviewAuthorizationId]).toEqual(['INVITED', null, authId]);
    expect((await t.prisma.staffRecoveryAuthorization.findUniqueOrThrow({ where: { id: authId } })).status).toBe('RECOVERY_APPROVED_REENROLMENT_PENDING');
    // The old password no longer exists.
    expect((await c.send('POST', `${A}/login`, { body: { email: comp.email, password: comp.password } })).status).toBe(401);

    const issued = await issueProvisionedCredentials(t.prisma, hasher, { email: comp.email, ...OP, now: t.clock.now() });
    expect(issued.purpose).toBe('RECOVERY');
    const e = await enrol(issued.invitation, comp.email);
    expect(e.verify.status).toBe(200);
    const done = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: comp.staffId } });
    expect([done.status, done.recoveryReviewRequiredAt, done.recoveryReviewAuthorizationId]).toEqual(['ACTIVE', null, null]);
    const auth = await t.prisma.staffRecoveryAuthorization.findUniqueOrThrow({ where: { id: authId } });
    expect([auth.status, auth.approvalRequestId]).toEqual(['RECOVERY_COMPLETED', req.body.data.id]);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_RECOVERY_COMPLETED' } })).toBe(1);
  });

  it('G-12 recovery with no independent checker: 409 NO_ELIGIBLE_CHECKER (emergency disabled; independent authorization reported AVAILABLE)', async () => {
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, sa2.staffId, t.clock.now()));
    const login = await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: sa2.password } }).expect(200);
    const ck = setCookies(login);
    await c.send('POST', `${A}/mfa/recovery`, { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)!, body: { code: codes[0] } }).expect(403);
    const authId = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).recoveryReviewAuthorizationId!;
    const l1 = await loginStaff(t, c, sa1);
    const v = await version(sa2.staffId);
    const body = { recoveryAuthorizationId: authId, identityVerification: { method: 'IN_PERSON', reference: 'SEC-CASE-778' }, reason: 'Only two super admins exist.' };
    const r = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-review`, { ...l1, body, idempotencyKey: key(), ifMatch: `"${v}"` });
    // A2-IR (additive context): SA-1 itself qualifies as an independent recovery authorizer.
    expect([r.status, r.body.error.code, r.body.error.context]).toEqual([409, 'NO_ELIGIBLE_CHECKER', { emergencyRecovery: 'DISABLED', independentAuthorization: 'AVAILABLE', independentAuthorizers: 1 }]);
  });

  // ── Reads ────────────────────────────────────────────────────────────────

  it('G-13 directory, details, sessions, history, roles, permissions: paginated, filtered and free of secrets', async () => {
    const { comp, l1, lc } = await team();
    const dir = await c.send('GET', `${API}/staff?role=COMPLIANCE&page=1&pageSize=10`, { session: l1.session }).expect(200);
    expect(dir.body.data).toMatchObject({ total: 1, page: 1, pageSize: 10 });
    expect(dir.body.data.items[0]).toMatchObject({ id: comp.staffId, status: 'ACTIVE', mfaEnrolled: true, roles: [{ roleKey: 'COMPLIANCE', status: 'ACTIVE' }] });
    expect((await c.send('GET', `${API}/staff?pageSize=500`, { session: l1.session })).status).toBe(400);
    const det = await c.send('GET', `${API}/staff/${comp.staffId}`, { session: l1.session }).expect(200);
    expect(det.body.data).toMatchObject({ etag: expect.stringMatching(/^"\d+"$/), liveSessions: 1 });
    expect(det.body.data.availableActions.STAFF_SUSPEND).toMatchObject({ state: 'AVAILABLE', stepUp: { operation: 'governance.request.STAFF_SUSPEND' } });
    const all = [
      det,
      dir,
      await c.send('GET', `${API}/staff/${comp.staffId}/sessions`, { session: l1.session }).expect(200),
      await c.send('GET', `${API}/staff/${comp.staffId}/history`, { session: l1.session }).expect(200),
      await c.send('GET', `${API}/staff/${comp.staffId}/effective-permissions`, { session: l1.session }).expect(200),
      await c.send('GET', `${API}/roles`, { session: l1.session }).expect(200),
      await c.send('GET', `${API}/roles/COMPLIANCE`, { session: l1.session }).expect(200),
      await c.send('GET', `${API}/permissions`, { session: l1.session }).expect(200),
    ];
    for (const r of all) expect(JSON.stringify(r.body)).not.toMatch(SECRET_FIELDS);
    expect(JSON.stringify(all[2].body)).not.toMatch(/203\.0\.113/);
    // COMPLIANCE has staff.read but not staff.sessions.read? (catalogue-driven) — and never a 500.
    const own = await c.send('GET', `${API}/staff/${comp.staffId}`, { session: lc.session });
    expect([200, 403]).toContain(own.status);
    if (own.status === 200) expect(own.body.data.availableActions.STAFF_SUSPEND).toMatchObject({ state: 'DENIED', reason: 'OWN_ACCOUNT' });
    expect((await c.send('GET', `${API}/staff/00000000-0000-4000-8000-000000000000`, { session: l1.session })).status).toBe(404);
  });

  it('G-14 Approval Center list/get and security monitoring: filters, viewer state, history; no hashes, digests or keys', async () => {
    const { sa1, comp, l1, l2 } = await team();
    const req = await staffRequest(l1, sa1, 'STAFF_SUSPEND', 'suspend', comp.staffId, { reason: 'Monitoring test, SEC-80.' });
    const list = await c.send('GET', `${API}/approvals?status=PENDING`, { session: l2.session }).expect(200);
    expect(list.body.data.items.map((i: { id: string }) => i.id)).toEqual([req.body.data.id]);
    expect(list.body.data.items[0].viewer).toMatchObject({ canApprove: true, canReject: true, canCancel: false, blockedReason: null });
    const get = await c.send('GET', `${API}/approvals/${req.body.data.id}`, { session: l1.session }).expect(200);
    expect(get.body.data.history.map((h: { action: string }) => h.action)).toEqual(['STAFF_APPROVAL_REQUESTED']);
    expect((await c.send('GET', `${API}/approvals?status=BOGUS`, { session: l1.session })).status).toBe(400);
    const ev = await c.send('GET', `${API}/security/events?category=APPROVALS`, { session: l1.session });
    expect([200, 400]).toContain(ev.status);
    const anyEv = await c.send('GET', `${API}/security/events`, { session: l1.session }).expect(200);
    expect(anyEv.body.data.total).toBeGreaterThan(0);
    const sum = await c.send('GET', `${API}/security/summary`, { session: l1.session }).expect(200);
    expect(sum.body.data).toMatchObject({ pendingApprovals: 1, auditChain: 'INTACT' });
    for (const r of [list, get, anyEv, sum]) expect(JSON.stringify(r.body)).not.toMatch(SECRET_FIELDS);
  });

  it('G-15 database: approval rows cannot be deleted or rewritten; assignments need an executed approval; tickets need an approved request', async () => {
    const { sa1, comp, l1 } = await team();
    const req = await staffRequest(l1, sa1, 'STAFF_SUSPEND', 'suspend', comp.staffId, { reason: 'DB guard test, SEC-81.' });
    const id = req.body.data.id as string;
    await expect(t.prisma.$executeRawUnsafe(`DELETE FROM "admin_approval_requests" WHERE "id" = '${id}'`)).rejects.toThrow();
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "admin_approval_requests" SET "reason" = 'rewritten reason text' WHERE "id" = '${id}'`)).rejects.toThrow();
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "admin_approval_requests" SET "status" = 'APPROVED', "version" = 2 WHERE "id" = '${id}'`)).rejects.toThrow();
    await expect(t.prisma.staffRoleAssignment.create({ data: { staffAccountId: comp.staffId, roleKey: 'AUDITOR', status: 'ACTIVE', grantedApprovalId: id } })).rejects.toThrow(/executed independent approval/);
    await expect(
      t.prisma.staffProvisioningTicket.create({ data: { id: id, staffAccountId: comp.staffId, purpose: 'ONBOARDING', approvalRequestId: id, expiresAt: new Date(t.clock.now().getTime() + 3_600_000), createdAt: t.clock.now() } }),
    ).rejects.toThrow(/executed approval/);
  });
  // ── Additional negatives (final A2) ──────────────────────────────────────

  it('G-17 concurrent approvals: two eligible checkers approve the same request at the same instant; exactly one wins, the change executes once', async () => {
    const { sa1, sa2, l1, l2, comp, lc } = await team();
    const target = await seedActiveStaff(t, email(), ['COMPLIANCE']);
    const req = await staffRequest(lc, comp, 'STAFF_SUSPEND', 'suspend', target.staffId, { reason: 'Leaked laptop, SEC-77.' });
    expect(req.status).toBe(202);
    const id = req.body.data.id as string;
    const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    const body = { reason: 'Verified with the line manager.' };
    // Both checkers hold valid step-up tokens for the same request version before either decides.
    const tok1 = await stepUp(l1, sa1, 'governance.approve', 'admin_approval_request', id, r.version, body);
    const tok2 = await stepUp(l2, sa2, 'governance.approve', 'admin_approval_request', id, r.version, body);
    const [a, b] = await Promise.all([
      c.send('POST', `${API}/approvals/${id}/approve`, { ...l1, body, stepUp: tok1, idempotencyKey: key(), ifMatch: `"${r.version}"` }),
      c.send('POST', `${API}/approvals/${id}/approve`, { ...l2, body, stepUp: tok2, idempotencyKey: key(), ifMatch: `"${r.version}"` }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = a.status === 409 ? a : b;
    expect(['APPROVAL_NOT_PENDING', 'RESOURCE_VERSION_STALE', 'CONFLICT', 'PRECONDITION_FAILED']).toContain(loser.body.error.code);
    const after = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    expect([after.status, after.version]).toEqual(['APPROVED', r.version + 1]);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: target.staffId } })).status).toBe('SUSPENDED');
    const approvals = await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_APPROVAL_APPROVED', targetId: target.staffId } });
    const executed = await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_SUSPENDED', targetId: target.staffId } });
    expect([approvals, executed]).toEqual([1, 1]);
  });

  it('G-18 role escalation: nobody can request roles for themselves; read-only staff cannot request; separation of duties and the independent checker stop escalation through a colleague; non-grantable permissions cannot be added to a role', async () => {
    const { sa1, l1, comp, lc } = await team();
    await approveRoleDefinitionForTest(t.prisma, 'FINANCE', { now: t.clock.now() });
    const before = await t.prisma.adminApprovalRequest.count();
    // (a) A Super Admin requesting a role for their own account.
    const v1 = await version(sa1.staffId);
    const selfBody = { roleKey: 'INVESTMENT_MANAGER', reason: 'Self-elevation attempt (negative test).' };
    // Layer 1: no step-up can even be started for one's own account.
    const selfStep = await c.send('POST', `${API}/governance/step-up`, {
      ...l1,
      body: { operation: 'governance.request.STAFF_ROLE_GRANT', targetType: 'staff_account', targetId: sa1.staffId, targetVersion: v1, payloadHash: sha256Hex(JSON.stringify(selfBody)) },
    });
    expect([selfStep.status, selfStep.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    // Layer 2: the request endpoint refuses its own account regardless of the step-up token.
    const self = await c.send('POST', `${API}/staff/${sa1.staffId}/roles/grant`, { ...l1, body: selfBody, stepUp: 'x'.repeat(43), idempotencyKey: key(), ifMatch: `"${v1}"` });
    expect([self.status, self.body.error?.code, self.body.error?.context?.reason]).toEqual([403, 'FORBIDDEN', 'OWN_ACCOUNT']);
    // (b1) AUDITOR (read-only) holds no maker permission: no step-up for a role grant, for anyone.
    await approveRoleDefinitionForTest(t.prisma, 'AUDITOR', { now: t.clock.now() });
    const aud = await seedActiveStaff(t, email(), ['AUDITOR']);
    const la = await loginStaff(t, c, aud);
    const audBody = { roleKey: 'SUPER_ADMIN', reason: 'Escalation attempt (negative test).' };
    const audStep = await c.send('POST', `${API}/governance/step-up`, {
      ...la,
      body: { operation: 'governance.request.STAFF_ROLE_GRANT', targetType: 'staff_account', targetId: comp.staffId, targetVersion: await version(comp.staffId), payloadHash: sha256Hex(JSON.stringify(audBody)) },
    });
    expect([audStep.status, audStep.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    // (b2) COMPLIANCE may initiate role requests (baseline maker permission) but separation of duties stops
    //      SUPER_ADMIN being added to a COMPLIANCE holder (422 ROLE_CONFLICT) …
    const colleague = await seedActiveStaff(t, email(), ['COMPLIANCE']);
    const conflict = await staffRequest(lc, comp, 'STAFF_ROLE_GRANT', 'roles/grant', colleague.staffId, { roleKey: 'SUPER_ADMIN', reason: 'Escalation via colleague (negative test).' });
    expect([conflict.status, conflict.body.error?.code]).toEqual([422, 'ROLE_CONFLICT']);
    // … and a COMPLIANCE maker can never approve a role grant (no staff.permissions.approve; maker ≠ checker).
    await approveRoleDefinitionForTest(t.prisma, 'MARKETING', { now: t.clock.now() });
    const mkt = await seedActiveStaff(t, email(), ['MARKETING']);
    const pending = await staffRequest(lc, comp, 'STAFF_ROLE_GRANT', 'roles/grant', mkt.staffId, { roleKey: 'SUPER_ADMIN', reason: 'Escalation needing an independent checker.' });
    expect(pending.status).toBe(202);
    expect(pending.body.data.viewer).toMatchObject({ canApprove: false });
    const pr = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: pending.body.data.id } });
    const cStep = await c.send('POST', `${API}/governance/step-up`, {
      ...lc,
      body: { operation: 'governance.approve', targetType: 'admin_approval_request', targetId: pr.id, targetVersion: pr.version, payloadHash: sha256Hex(JSON.stringify({ reason: 'Self-approval attempt.' })) },
    });
    expect([cStep.status, cStep.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    expect(await t.prisma.staffRoleAssignment.count({ where: { staffAccountId: mkt.staffId, roleKey: 'SUPER_ADMIN' } })).toBe(0);
    expect(pr.status).toBe('PENDING');
    const beforeDef = await t.prisma.adminApprovalRequest.count();
    // (c) A role-definition change that adds a non-grantable permission (e.g. a global approver key) is refused.
    const def = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'COMPLIANCE' }, orderBy: { version: 'desc' } });
    const nonGrantable = NON_GRANTABLE_PERMISSION_KEYS[0];
    const body = { permissions: [...def.permissions, nonGrantable].sort(), reason: 'Escalation via definition (negative test).' };
    const tok = await stepUp(l1, sa1, 'governance.request.ROLE_DEFINITION_CHANGE', 'staff_role', 'COMPLIANCE', def.version, body);
    const r = await c.send('POST', `${API}/roles/COMPLIANCE/definition-changes`, { ...l1, body, stepUp: tok, idempotencyKey: key(), ifMatch: `"${def.version}"` });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).toBeLessThan(500);
    expect(await t.prisma.adminApprovalRequest.count()).toBe(beforeDef);
    expect(beforeDef).toBe(before + 1); // only the legitimately pending (unapproved) MARKETING request exists
    expect(await t.prisma.staffRoleAssignment.count({ where: { staffAccountId: { in: [sa1.staffId, comp.staffId] }, roleKey: { in: ['SUPER_ADMIN', 'INVESTMENT_MANAGER'] }, status: 'ACTIVE' } })).toBe(1); // sa1's own SA only
  });

  it('G-19 last Super Admin: a request that would leave no active, unrestricted Super Admin is refused (409 LAST_SUPER_ADMIN_PROTECTED) and nothing is recorded', async () => {
    const { sa1, sa2, comp, lc } = await team();
    // SA-2 is out of service (suspended, e.g. by the CLI emergency suspension): SA-1 is the last active Super Admin.
    await t.prisma.staffAccount.update({ where: { id: sa2.staffId }, data: { status: 'SUSPENDED', version: { increment: 1 } } });
    const before = await t.prisma.adminApprovalRequest.count();
    const r = await staffRequest(lc, comp, 'STAFF_SUSPEND', 'suspend', sa1.staffId, { reason: 'Attempt to suspend the last Super Admin.' });
    expect([r.status, r.body.error?.code]).toEqual([409, 'LAST_SUPER_ADMIN_PROTECTED']);
    expect(await t.prisma.adminApprovalRequest.count()).toBe(before);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa1.staffId } })).status).toBe('ACTIVE');
  });

});

describe('Admin A2 governance feature flag (G-16)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv());
    c = new SignedAdminClient(t);
  });
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  it('G-16 with ADMIN_STAFF_GOVERNANCE_ENABLED unset every A2 route answers 503 FEATURE_UNAVAILABLE after auth; capabilities still answers; unauthenticated stays 401', async () => {
    await cleanAdminTables(t.prisma);
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    const sa = await seedActiveStaff(t, 'flag-off@synthetic.test', ['SUPER_ADMIN']);
    const l = await loginStaff(t, c, sa);
    for (const path of ['/staff', '/approvals', '/roles', '/permissions', '/security/events']) {
      const r = await c.send('GET', `${API}${path}`, { session: l.session });
      expect([path, r.status, r.body.error?.code, r.body.error?.context]).toEqual([path, 503, 'FEATURE_UNAVAILABLE', { feature: 'STAFF_GOVERNANCE' }]);
    }
    const cap = await c.send('GET', `${API}/governance/capabilities`, { session: l.session }).expect(200);
    expect(cap.body.data).toMatchObject({ governance: 'UNAVAILABLE', emergencyRecovery: 'DISABLED', credentialDelivery: 'OPERATOR_CLI' });
    expect((await c.send('GET', `${API}/staff`)).status).toBe(401);
  });

});
