import { PrismaClient } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { StaffMfaService } from '../src/modules/admin/auth/services/staff-mfa.service';
import { issueProvisionedCredentials } from '../src/modules/admin/cli/admin-cli.governance';
import { AdminCryptoService } from '../src/modules/admin/core/admin-crypto.service';
import { base32Decode } from '../src/modules/admin/crypto/totp';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { RecoveryCodeHasher } from '../src/modules/admin/crypto/recovery-code.hasher';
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
 * A2-IR — independent recovery authorization (owner policy change). One ACTIVE, unrestricted Super Admin holding
 * staff.mfa.reset.request + staff.mfa.reset.approve authorizes the recovery of ANOTHER recovery-restricted account;
 * no checker, never recorded as a two-person approval. Synthetic data only; isolated test database. The emergency
 * (recovery-authority) path stays DISABLED in this suite: the normal path must not depend on it.
 */
const API = '/api/v1/admin';
const A = `${API}/auth`;
const OP_ = 'governance.recovery.authorize';
const NEW_PASSWORD = 'synthetic independent recovery passphrase 31';
const OP = { operatorLabel: 'Synthetic Operator', issueReference: 'CHG-SYNTHETIC-A2-IR' };
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

type Live = Awaited<ReturnType<typeof loginStaff>>;

describe('Admin A2-IR independent recovery authorization (IR-01 … IR-12)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let hasher: RecoveryCodeHasher;
  let cli: PrismaClient;
  let n = 0;
  const email = () => `ir${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv(), { ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1', ADMIN_EMERGENCY_RECOVERY_ENABLED: undefined, ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: undefined });
    c = new SignedAdminClient(t);
    hasher = t.app.get(AdminCryptoService).hasher;
    const cliUrl = process.env.ADMIN_TEST_CLI_DATABASE_URL?.trim();
    cli = cliUrl ? new PrismaClient({ datasources: { db: { url: cliUrl } } }) : t.prisma;
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
    t.clock.set(Date.UTC(2026, 10, 28, 9, 0, 0));
  });
  afterAll(async () => {
    if (cli && cli !== t.prisma) await cli.$disconnect();
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  /** The incident: the person used a recovery code; the login was refused, the account restricted. */
  async function restrictViaRecoveryCode(s: SeededStaff): Promise<string> {
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, s.staffId, t.clock.now()));
    const login = await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } }).expect(200);
    const ck = setCookies(login);
    const r = await c.send('POST', `${A}/mfa/recovery`, { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)!, body: { code: codes[0] } });
    expect([r.status, r.body.error?.code]).toEqual([403, 'RECOVERY_SECURITY_REVIEW_REQUIRED']);
    expect(setCookies(r).get(ADMIN_COOKIES.session)).toBeFalsy(); // a recovery code never yields a session
    const row = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } });
    expect(row.recoveryReviewRequiredAt).not.toBeNull();
    return row.recoveryReviewAuthorizationId!;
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
  const authBody = (authId: string, ref = 'SEC-CASE-IR-1') => ({
    recoveryAuthorizationId: authId,
    identityVerification: { method: 'VIDEO_CALL', reference: ref },
    reason: 'Identity confirmed on a video call; recovery code use was the person themself.',
    identityVerified: true,
  });
  /** Full independent authorization: step-up bound to the operation, then the POST. */
  async function authorize(live: Live, actor: SeededStaff, target: SeededStaff, authId: string, o: { body?: Record<string, unknown>; idem?: string } = {}) {
    const body = o.body ?? authBody(authId);
    const v = await version(target.staffId);
    const token = await stepUp(live, actor, OP_, 'staff_account', target.staffId, v, body);
    return c.send('POST', `${API}/staff/${target.staffId}/recovery-authorization`, { ...live, body, stepUp: token, idempotencyKey: o.idem ?? key(), ifMatch: `"${v}"` });
  }

  async function enrol(inv: { invitationToken: string; enrolmentPin: string }, mail: string) {
    await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: inv.invitationToken, password: NEW_PASSWORD } }).expect(200);
    const mid = await t.prisma.staffAccount.findUniqueOrThrow({ where: { normalizedEmail: mail } });
    // New password set, no authenticator yet: still restricted, still no session.
    expect([mid.status, mid.recoveryReviewRequiredAt !== null]).toEqual(['PENDING_MFA', true]);
    const login = await c.send('POST', `${A}/login`, { body: { email: mail, password: NEW_PASSWORD } });
    expect([login.status, login.body.error?.code]).toEqual([200, undefined]);
    const ck = setCookies(login);
    const ch = { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    const en = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: inv.enrolmentPin } }).expect(200);
    const secret = base32Decode(new URL(en.body.data.otpauthUri).searchParams.get('secret')!);
    t.clock.nextTotpStep();
    await c.send('POST', `${A}/mfa/enrol/confirm`, { ...ch, body: { enrolmentId: en.body.data.enrolmentId, code: totpNow(secret, t.clock) } }).expect(200);
    t.clock.nextTotpStep();
    return c.send('POST', `${A}/mfa/verify`, { ...ch, body: { method: 'totp', code: totpNow(secret, t.clock) } });
  }

  /** The production incident: two Super Admins; SA-A (sa2) used a recovery code and is restricted. */
  async function incident() {
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const l2old = await loginStaff(t, c, sa2);
    const authId = await restrictViaRecoveryCode(sa2);
    const l1 = await loginStaff(t, c, sa1);
    return { sa1, sa2, l1, l2old, authId };
  }
  const liveSessionId = async (staffId: string) => (await t.prisma.staffSession.findFirstOrThrow({ where: { staffAccountId: staffId, revokedAt: null }, orderBy: { createdAt: 'desc' } })).id;
  const unchanged = async (staffId: string, authId: string) => {
    const s = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: staffId } });
    expect([s.status, s.recoveryReviewAuthorizationId]).toEqual(['ACTIVE', authId]);
    expect((await t.prisma.staffRecoveryAuthorization.findUniqueOrThrow({ where: { id: authId } })).status).toBe('RESTRICTED_PENDING_SECURITY_REVIEW');
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: staffId } })).toBe(0);
  };

  it('IR-01 incident: SA-B independently authorizes SA-A; credentials die; RECOVERY ticket; CLI issues; NEW password + NEW TOTP lift the restriction; recorded as INDEPENDENT_AUTHORIZATION with no checker', async () => {
    const { sa1, sa2, l1, l2old, authId } = await incident();
    // The restriction revoked SA-A's sessions.
    expect((await c.send('GET', `${API}/staff/${sa2.staffId}`, { session: l2old.session })).status).toBe(401);

    // Discovery: capabilities, the staff record and the standard (two-person) route all point to the new path.
    const cap = await c.send('GET', `${API}/governance/capabilities`, { session: l1.session }).expect(200);
    expect(cap.body.data.independentRecoveryAuthorization).toMatchObject({ allowed: true, reason: null, decisionMode: 'INDEPENDENT_AUTHORIZATION', stepUpOperation: OP_ });
    expect(cap.body.data.emergencyRecovery).toBe('DISABLED');
    const rec = await c.send('GET', `${API}/staff/${sa2.staffId}`, { session: l1.session }).expect(200);
    const v0 = rec.body.data.version as number;
    expect(rec.body.data.availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION).toEqual({
      state: 'AVAILABLE',
      requiredPermission: 'staff.mfa.reset.approve',
      requiredPermissions: ['staff.mfa.reset.request', 'staff.mfa.reset.approve'],
      decisionMode: 'INDEPENDENT_AUTHORIZATION',
      stepUp: { operation: OP_, targetType: 'staff_account', targetId: sa2.staffId, targetVersion: v0 },
    });
    expect(rec.body.data.recovery).toMatchObject({ restricted: true, recoveryAuthorizationId: authId, status: 'RESTRICTED_PENDING_SECURITY_REVIEW', decisionMode: null });
    const stdBody = { recoveryAuthorizationId: authId, identityVerification: { method: 'VIDEO_CALL', reference: 'SEC-CASE-IR-1' }, reason: 'Standard two-person recovery request attempt.' };
    const stdTok = await stepUp(l1, sa1, 'governance.request.STAFF_RECOVERY_COMPLETE', 'staff_account', sa2.staffId, v0, stdBody);
    const std = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-review`, { ...l1, body: stdBody, stepUp: stdTok, idempotencyKey: key(), ifMatch: `"${v0}"` });
    expect([std.status, std.body.error?.code]).toEqual([409, 'NO_ELIGIBLE_CHECKER']);
    expect(std.body.error.context).toEqual({ emergencyRecovery: 'DISABLED', independentAuthorization: 'AVAILABLE', independentAuthorizers: 1 });

    // The independent authorization.
    const r = await authorize(l1, sa1, sa2, authId);
    expect([r.status, r.body.error?.code]).toEqual([200, undefined]);
    expect(r.body.data).toMatchObject({
      action: 'STAFF_RECOVERY_COMPLETE',
      status: 'APPROVED',
      decisionMode: 'INDEPENDENT_AUTHORIZATION',
      authorization: 'INDEPENDENT',
      authorizer: { kind: 'STAFF', staffId: sa1.staffId },
      maker: { kind: 'STAFF', staffId: sa1.staffId },
      checker: null,
      emergency: false,
      viewer: { canApprove: false, canReject: false, canCancel: false, blockedReason: 'NOT_PENDING' },
      executionResult: { status: 'INVITED', recoveryStatus: 'RECOVERY_APPROVED_REENROLMENT_PENDING', credentialDelivery: 'OPERATOR_CLI', decisionMode: 'INDEPENDENT_AUTHORIZATION' },
    });
    const id = r.body.data.id as string;
    const row = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    expect([row.checkerKind, row.checkerStaffId, row.checkerSessionId, row.authorityKeyId, row.makerStaffId, row.version]).toEqual(['SINGLE_AUTHORIZER', null, null, null, sa1.staffId, 2]);
    expect(row.decidedAt).toEqual(row.createdAt);
    expect(row.decisionDetails).toMatchObject({ decisionMode: 'INDEPENDENT_AUTHORIZATION', identityVerified: true });

    // Every old credential is gone; the restriction stays.
    const mid = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } });
    expect([mid.status, mid.passwordHash, mid.recoveryReviewAuthorizationId]).toEqual(['INVITED', null, authId]);
    expect(mid.recoveryReviewRequiredAt).not.toBeNull();
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: sa2.staffId, revokedAt: null } })).toBe(0);
    expect(await t.prisma.staffMfaFactor.count({ where: { staffAccountId: sa2.staffId, status: { in: ['ACTIVE', 'PENDING'] } } })).toBe(0);
    expect(await t.prisma.staffRecoveryCode.count({ where: { staffAccountId: sa2.staffId, usedAt: null, invalidatedAt: null } })).toBe(0);
    expect(await t.prisma.staffStepUpGrant.count({ where: { staffAccountId: sa2.staffId, consumedAt: null } })).toBe(0);
    expect(await t.prisma.staffAuthChallenge.count({ where: { staffAccountId: sa2.staffId, consumedAt: null } })).toBe(0);
    expect(await t.prisma.staffPasswordReset.count({ where: { staffAccountId: sa2.staffId, consumedAt: null, revokedAt: null } })).toBe(0);
    expect((await t.prisma.staffRecoveryAuthorization.findUniqueOrThrow({ where: { id: authId } })).status).toBe('RECOVERY_APPROVED_REENROLMENT_PENDING');
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: sa2.staffId, purpose: 'RECOVERY', status: 'OPEN', approvalRequestId: id } })).toBe(1);
    expect((await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: sa2.password } })).status).toBe(401);

    // Approval Center: final, never pending; filterable; not "decided" by anyone; cannot be decided.
    const listed = await c.send('GET', `${API}/approvals?decisionMode=INDEPENDENT_AUTHORIZATION`, { session: l1.session }).expect(200);
    expect(listed.body.data.items.map((x: { id: string }) => x.id)).toEqual([id]);
    expect((await c.send('GET', `${API}/approvals?status=PENDING`, { session: l1.session }).expect(200)).body.data.total).toBe(0);
    expect((await c.send('GET', `${API}/approvals?mine=decided`, { session: l1.session }).expect(200)).body.data.total).toBe(0);
    expect((await c.send('GET', `${API}/approvals?decisionMode=BOGUS`, { session: l1.session })).status).toBe(400);
    const dec = await c.send('POST', `${API}/approvals/${id}/approve`, { ...l1, body: { reason: 'Trying to decide it again.', identityVerified: true }, idempotencyKey: key(), ifMatch: '"2"' });
    expect(dec.status).toBeGreaterThanOrEqual(403);
    const after = await c.send('GET', `${API}/staff/${sa2.staffId}`, { session: l1.session }).expect(200);
    expect(after.body.data.recovery).toMatchObject({ status: 'RECOVERY_APPROVED_REENROLMENT_PENDING', approvalRequestId: id, decisionMode: 'INDEPENDENT_AUTHORIZATION' });
    expect(after.body.data.availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION).toMatchObject({ state: 'UNAVAILABLE', reason: 'RECOVERY_ALREADY_AUTHORIZED' });

    // Operator issues link + PIN through the existing CLI path; NEW password + NEW authenticator complete it.
    const issued = await issueProvisionedCredentials(cli, hasher, { email: sa2.email, ...OP, now: t.clock.now() });
    expect(issued.purpose).toBe('RECOVERY');
    const v = await enrol(issued.invitation, sa2.email);
    expect([v.status, v.body.data.roles]).toEqual([200, ['SUPER_ADMIN']]);
    const done = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } });
    expect([done.status, done.recoveryReviewRequiredAt, done.recoveryReviewAuthorizationId]).toEqual(['ACTIVE', null, null]);
    expect((await t.prisma.staffRecoveryAuthorization.findUniqueOrThrow({ where: { id: authId } })).status).toBe('RECOVERY_COMPLETED');
    const oldTotp = await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: sa2.password } });
    expect(oldTotp.status).toBe(401);

    // Audit: who, whom, why, identity reference, outcome; never a two-person approval; chain intact; no secrets.
    for (const action of ['STAFF_RECOVERY_CODE_LOGIN_RESTRICTED', 'STAFF_RECOVERY_INDEPENDENTLY_AUTHORIZED', 'STAFF_RECOVERY_APPROVED', 'STAFF_CREDENTIALS_ISSUED', 'STAFF_RECOVERY_COMPLETED']) {
      expect([action, await t.prisma.adminAuditEvent.count({ where: { action } })]).toEqual([action, 1]);
    }
    expect(await t.prisma.adminAuditEvent.count({ where: { action: { in: ['STAFF_APPROVAL_APPROVED', 'STAFF_APPROVAL_REQUESTED'] } } })).toBe(0);
    const ev = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_RECOVERY_INDEPENDENTLY_AUTHORIZED' } });
    expect([ev.actorKind, ev.actorStaffId, ev.targetId, ev.outcome]).toEqual(['STAFF', sa1.staffId, sa2.staffId, 'SUCCESS']);
    expect(ev.details).toMatchObject({
      approvalRequestId: id,
      decisionMode: 'INDEPENDENT_AUTHORIZATION',
      checkerKind: 'SINGLE_AUTHORIZER',
      recoveryRecord: authId,
      identityMethod: 'VIDEO_CALL',
      identityReference: 'SEC-CASE-IR-1',
      reason: authBody(authId).reason,
    });
    expect((await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_RECOVERY_APPROVED' } })).details).toMatchObject({ decisionMode: 'INDEPENDENT_AUTHORIZATION', emergency: false });
    expect((await t.prisma.$queryRaw<Array<{ b: bigint | null }>>`SELECT admin_audit_chain_first_break() AS b`)[0].b).toBeNull();
    const all = json(await t.prisma.adminAuditEvent.findMany());
    expect(all).not.toContain(issued.invitation.invitationToken);
    expect(all).not.toContain(issued.invitation.enrolmentPin);
    const mon = await c.send('GET', `${API}/security/events?category=RECOVERY`, { session: l1.session }).expect(200);
    expect(mon.body.data.items.map((x: { action: string }) => x.action)).toContain('STAFF_RECOVERY_INDEPENDENTLY_AUTHORIZED');
  });

  it('IR-02 a normal (non-Super-Admin) staff account is recovered the same way and keeps its own role', async () => {
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    await approveRoleDefinitionForTest(t.prisma, 'OPERATIONS', { now: t.clock.now() });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const ops = await seedActiveStaff(t, email(), ['OPERATIONS']);
    const authId = await restrictViaRecoveryCode(ops);
    const l1 = await loginStaff(t, c, sa1);
    const r = await authorize(l1, sa1, ops, authId);
    expect([r.status, r.body.data?.decisionMode]).toEqual([200, 'INDEPENDENT_AUTHORIZATION']);
    const issued = await issueProvisionedCredentials(cli, hasher, { email: ops.email, ...OP, now: t.clock.now() });
    const v = await enrol(issued.invitation, ops.email);
    expect([v.status, v.body.data.roles]).toEqual([200, ['OPERATIONS']]);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: ops.staffId } })).recoveryReviewRequiredAt).toBeNull();
  });

  it('IR-03 self-authorization is impossible: API (403 OWN_ACCOUNT, step-up refused) and database (maker ≠ target)', async () => {
    const { sa1, l1, sa2, authId } = await incident();
    const body = authBody(authId);
    const st = await c.send('POST', `${API}/governance/step-up`, { session: l1.session, csrf: l1.csrf, body: { operation: OP_, targetType: 'staff_account', targetId: sa1.staffId, targetVersion: await version(sa1.staffId), payloadHash: sha256Hex(JSON.stringify(body)) } });
    expect(st.status).toBe(400);
    const self = await c.send('POST', `${API}/staff/${sa1.staffId}/recovery-authorization`, { ...l1, body, stepUp: 'x'.repeat(43), idempotencyKey: key(), ifMatch: '"1"' });
    expect([self.status, self.body.error?.context?.reason]).toEqual([403, 'OWN_ACCOUNT']);
    // The restricted person cannot obtain any session from which to act.
    expect((await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: sa2.password } })).body.data?.session).toBeUndefined();
    // Database: an approval row whose maker is the target is refused outright. Since A2-FAS two layers refuse it: the
    // evidence boundary first (the restricted target has no live session, so no consumed maker step-up grant can exist
    // → AUTHZ_BOUNDARY), and behind it the maker ≠ target CHECK, whose definition is asserted below.
    await expect(
      t.fx.adminApprovalRequest.create({
        data: {
          id: randomUUID(), action: 'STAFF_RECOVERY_COMPLETE', targetType: 'staff_account', targetId: sa2.staffId, targetStaffId: sa2.staffId, targetVersion: 1,
          payload: { recoveryAuthorizationId: authId }, payloadHash: 'a'.repeat(64), reason: 'Self recovery attempt.', makerKind: 'STAFF', makerStaffId: sa2.staffId,
          makerPermission: 'staff.mfa.reset.request', checkerPermission: 'staff.mfa.reset.approve', idempotencyKey: key(), expiresAt: new Date(t.clock.now().getTime() + 3600e3), createdAt: t.clock.now(),
        },
      }),
    ).rejects.toThrow(/AUTHZ_BOUNDARY: a staff-made approval request must be backed by the maker's consumed step-up grant/);
    const chk = await t.prisma.$queryRawUnsafe<Array<{ conname: string; def: string }>>(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'admin_approval_requests'::regclass AND conname LIKE '%maker_not_target%'`,
    );
    expect(chk).toHaveLength(1);
    expect(chk[0].def).toMatch(/makerStaffId/);
    expect(chk[0].def).toMatch(/targetStaffId/);
    await unchanged(sa2.staffId, authId);
  });

  it('IR-04 ineligible actors are refused and audited: no permission, not a Super Admin, only one of the two permissions, suspended, restricted', async () => {
    const { sa1, sa2, authId } = await incident();
    const body = authBody(authId);
    // (a) An OPERATIONS member: no recovery permission at all (route guard).
    await approveRoleDefinitionForTest(t.prisma, 'OPERATIONS', { now: t.clock.now() });
    const ops = await seedActiveStaff(t, email(), ['OPERATIONS']);
    const lo = await loginStaff(t, c, ops);
    const a = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...lo, body, stepUp: 'x'.repeat(43), idempotencyKey: key(), ifMatch: '"1"' });
    expect(a.status).toBe(403);
    const capOps = await c.send('GET', `${API}/governance/capabilities`, { session: lo.session }).expect(200);
    expect(capOps.body.data.independentRecoveryAuthorization).toMatchObject({ allowed: false, reason: 'NOT_SUPER_ADMIN' });
    const sto = await c.send('POST', `${API}/governance/step-up`, { session: lo.session, csrf: lo.csrf, body: { operation: OP_, targetType: 'staff_account', targetId: sa2.staffId, targetVersion: await version(sa2.staffId), payloadHash: sha256Hex(JSON.stringify(body)) } });
    expect(sto.status).toBe(403);

    // (b) A Super Admin whose approved definition grants staff.mfa.reset.approve but NOT staff.mfa.reset.request.
    const baseline = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'SUPER_ADMIN', status: 'UNAPPROVED_BASELINE' }, orderBy: { version: 'asc' } });
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now(), permissions: baseline.permissions.filter((p) => p !== 'staff.mfa.reset.request') });
    const l1 = await loginStaff(t, c, sa1);
    const b = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l1, body, stepUp: 'x'.repeat(43), idempotencyKey: key(), ifMatch: `"${await version(sa2.staffId)}"` });
    expect([b.status, b.body.error?.code, b.body.error?.context?.reason]).toEqual([403, 'RECOVERY_AUTHORIZER_INELIGIBLE', 'MISSING_PERMISSION']);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_RECOVERY_AUTHORIZATION_DENIED', reasonCode: 'MISSING_PERMISSION' } })).toBe(1);
    const rec = await c.send('GET', `${API}/staff/${sa2.staffId}`, { session: l1.session }).expect(200);
    expect(rec.body.data.availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION).toMatchObject({ state: 'DENIED', reason: 'MISSING_PERMISSION' });
    // (c) …and without staff.mfa.reset.approve the route guard refuses (FORBIDDEN).
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now(), permissions: baseline.permissions.filter((p) => p !== 'staff.mfa.reset.approve') });
    const c2 = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l1, body, stepUp: 'x'.repeat(43), idempotencyKey: key(), ifMatch: `"${await version(sa2.staffId)}"` });
    expect(c2.status).toBe(403);

    // (d) A suspended Super Admin: the live session dies with the suspension; nothing can be authorized.
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    const sa3 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const l3 = await loginStaff(t, c, sa3);
    const tok = await stepUp(l3, sa3, OP_, 'staff_account', sa2.staffId, await version(sa2.staffId), body);
    await t.fx.staffAccount.update({ where: { id: sa3.staffId }, data: { status: 'SUSPENDED', suspendedAt: t.clock.now(), version: { increment: 1 } } });
    const d = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l3, body, stepUp: tok, idempotencyKey: key(), ifMatch: `"${await version(sa2.staffId)}"` });
    expect([401, 403]).toContain(d.status);

    // (e) A recovery-restricted Super Admin cannot act either (its sessions were revoked by the restriction).
    const sa4 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const l4 = await loginStaff(t, c, sa4);
    await restrictViaRecoveryCode(sa4);
    const e = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l4, body, stepUp: 'x'.repeat(43), idempotencyKey: key(), ifMatch: `"${await version(sa2.staffId)}"` });
    expect([401, 403]).toContain(e.status);
    await unchanged(sa2.staffId, authId);
  });

  it('IR-05 step-up: missing, wrongly bound (operation, body, target), expired and replayed tokens are refused; nothing changes', async () => {
    const { sa1, sa2, l1, authId } = await incident();
    const body = authBody(authId);
    const v = await version(sa2.staffId);
    const post = (stepUpTok: string | undefined, b: unknown = body, target = sa2.staffId, ver = v) =>
      c.send('POST', `${API}/staff/${target}/recovery-authorization`, { ...l1, body: b, stepUp: stepUpTok, idempotencyKey: key(), ifMatch: `"${ver}"` });

    expect((await post(undefined)).body.error?.code).toBe('STEP_UP_REQUIRED');
    // A grant for the two-person REQUEST operation is not an authorization grant.
    const wrongOp = await stepUp(l1, sa1, 'governance.request.STAFF_RECOVERY_COMPLETE', 'staff_account', sa2.staffId, v, body);
    expect((await post(wrongOp)).body.error?.code).toBe('STEP_UP_INVALID');
    // Bound to a different body (e.g. another identity reference).
    const otherBody = await stepUp(l1, sa1, OP_, 'staff_account', sa2.staffId, v, authBody(authId, 'SEC-CASE-OTHER'));
    expect((await post(otherBody)).body.error?.code).toBe('STEP_UP_INVALID');
    // A stale version is refused at step-up start already.
    const stale = await c.send('POST', `${API}/governance/step-up`, { session: l1.session, csrf: l1.csrf, body: { operation: OP_, targetType: 'staff_account', targetId: sa2.staffId, targetVersion: v + 5, payloadHash: sha256Hex(JSON.stringify(body)) } });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
    // Expired.
    const expiring = await stepUp(l1, sa1, OP_, 'staff_account', sa2.staffId, v, body);
    t.clock.advance(5 * 60 + 1); // grant TTL 5 min (the session idles out only after longer)
    expect((await post(expiring)).body.error?.code).toBe('STEP_UP_INVALID');
    await unchanged(sa2.staffId, authId);
    // Bound to another target: a second restricted account.
    const l1b = await loginStaff(t, c, sa1);
    const sa5 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const auth5 = await restrictViaRecoveryCode(sa5);
    const good = await stepUp(l1b, sa1, OP_, 'staff_account', sa2.staffId, v, body);
    const cross = await c.send('POST', `${API}/staff/${sa5.staffId}/recovery-authorization`, { ...l1b, body: authBody(auth5), stepUp: good, idempotencyKey: key(), ifMatch: `"${await version(sa5.staffId)}"` });
    expect(cross.body.error?.code).toBe('STEP_UP_INVALID');
    // The correct grant works once; replaying it (new Idempotency-Key) is refused.
    const ok = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l1b, body, stepUp: good, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect(ok.status).toBe(200);
    const replay = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l1b, body, stepUp: good, idempotencyKey: key(), ifMatch: `"${await version(sa2.staffId)}"` });
    expect(replay.status).toBe(409);
    expect(replay.body.error?.code).toBe('RECOVERY_ALREADY_AUTHORIZED');
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: sa2.staffId } })).toBe(1);
    await unchanged(sa5.staffId, auth5);
  });

  it('IR-06 headers, idempotency, stale versions and concurrency: exactly one authorization and one ticket', async () => {
    const { sa1, sa2, l1, authId } = await incident();
    const body = authBody(authId);
    const v = await version(sa2.staffId);
    const tok = await stepUp(l1, sa1, OP_, 'staff_account', sa2.staffId, v, body);
    const base = { ...l1, body, stepUp: tok };
    expect((await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...base, ifMatch: `"${v}"` })).body.error?.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect((await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...base, idempotencyKey: key() })).body.error?.code).toBe('PRECONDITION_REQUIRED');
    const st = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...base, idempotencyKey: key(), ifMatch: `"${v - 1}"` });
    expect([st.status, st.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
    const noConfirm = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l1, body: { ...body, identityVerified: false }, stepUp: tok, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect(noConfirm.status).toBe(400);
    await unchanged(sa2.staffId, authId);

    // Two eligible Super Admins race for the same account.
    const sa3 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const l3 = await loginStaff(t, c, sa3);
    const tok3 = await stepUp(l3, sa3, OP_, 'staff_account', sa2.staffId, v, body);
    const k1 = key();
    const [r1, r3] = await Promise.all([
      c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...base, idempotencyKey: k1, ifMatch: `"${v}"` }),
      c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l3, body, stepUp: tok3, idempotencyKey: key(), ifMatch: `"${v}"` }),
    ]);
    expect([r1.status, r3.status].sort()).toEqual([200, 409]);
    expect(await t.prisma.adminApprovalRequest.count({ where: { checkerKind: 'SINGLE_AUTHORIZER' } })).toBe(1);
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: sa2.staffId } })).toBe(1);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_RECOVERY_INDEPENDENTLY_AUTHORIZED' } })).toBe(1);

    // Idempotent replay of the winner (same key, same body) returns the original; a different body is 422.
    const winner = r1.status === 200 ? { live: l1, k: k1 } : null;
    if (winner) {
      const again = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...base, idempotencyKey: k1, ifMatch: `"${v}"` });
      expect([again.status, again.body.data?.idempotentReplay, again.body.data?.id]).toEqual([200, true, r1.body.data.id]);
      const diff = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l1, body: authBody(authId, 'SEC-CASE-DIFF'), stepUp: tok, idempotencyKey: k1, ifMatch: `"${v}"` });
      expect([diff.status, diff.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    }
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: sa2.staffId } })).toBe(1);
  });

  it('IR-07 target eligibility: unrestricted, suspended-and-restricted and pending-request targets are refused', async () => {
    const { sa1, sa2, l1, authId } = await incident();
    // Unrestricted target.
    const sa3 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const free = await authorize(l1, sa1, sa3, authId);
    expect([free.status, free.body.error?.code]).toEqual([422, 'INVALID_STATE']);
    // Pending two-person recovery request for sa2 (sa3 made it; sa1 is the eligible checker): no second route.
    const v = await version(sa2.staffId);
    const l3 = await loginStaff(t, c, sa3);
    const stdBody = { recoveryAuthorizationId: authId, identityVerification: { method: 'IN_PERSON', reference: 'SEC-CASE-IR-7' }, reason: 'Two-person recovery request by sa3.' };
    const stdTok = await stepUp(l3, sa3, 'governance.request.STAFF_RECOVERY_COMPLETE', 'staff_account', sa2.staffId, v, stdBody);
    const req = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-review`, { ...l3, body: stdBody, stepUp: stdTok, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect([req.status, req.body.data?.decisionMode, req.body.data?.status]).toEqual([202, 'MAKER_CHECKER', 'PENDING']);
    const rec = await c.send('GET', `${API}/staff/${sa2.staffId}`, { session: l1.session }).expect(200);
    expect(rec.body.data.availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION).toMatchObject({ state: 'PENDING_APPROVAL', approvalRequestId: req.body.data.id });
    const dup = await authorize(l1, sa1, sa2, authId);
    expect([dup.status, dup.body.error?.code, dup.body.error?.context?.approvalRequestId]).toEqual([409, 'APPROVAL_ALREADY_PENDING', req.body.data.id]);
    await c.send('POST', `${API}/approvals/${req.body.data.id}/cancel`, { ...l3, body: { reason: 'Withdrawn: independent authorization instead.' }, ifMatch: '"1"' }).expect(200);
    // Suspended while restricted: one person must not also lift a suspension → the two-person route.
    await t.fx.staffAccount.update({ where: { id: sa2.staffId }, data: { status: 'SUSPENDED', suspendedAt: t.clock.now(), version: { increment: 1 } } });
    const susp = await authorize(l1, sa1, sa2, authId);
    expect([susp.status, susp.body.error?.code, susp.body.error?.context?.alternative]).toEqual([422, 'INVALID_STATE', 'MAKER_CHECKER']);
    expect((await t.prisma.staffRecoveryAuthorization.findUniqueOrThrow({ where: { id: authId } })).status).toBe('RESTRICTED_PENDING_SECURITY_REVIEW');
    expect(await t.prisma.adminApprovalRequest.count({ where: { checkerKind: 'SINGLE_AUTHORIZER' } })).toBe(0);
  });

  it('IR-08 credential delivery failure keeps the ticket OPEN and the restriction in place; the retry succeeds once', async () => {
    const { sa1, sa2, l1, authId } = await incident();
    expect((await authorize(l1, sa1, sa2, authId)).status).toBe(200);
    const enospc = () => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    };
    await expect(issueProvisionedCredentials(cli, hasher, { email: sa2.email, ...OP, now: t.clock.now() }, enospc)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: sa2.staffId, status: 'OPEN' } })).toBe(1);
    expect(await t.prisma.staffInvitation.count({ where: { staffAccountId: sa2.staffId, revokedAt: null } })).toBe(0);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).recoveryReviewRequiredAt).not.toBeNull();
    const issued = await issueProvisionedCredentials(cli, hasher, { email: sa2.email, ...OP, now: t.clock.now() });
    expect(issued.purpose).toBe('RECOVERY');
    await expect(issueProvisionedCredentials(cli, hasher, { email: sa2.email, ...OP, now: t.clock.now() })).rejects.toBeDefined();
    expect(await t.prisma.staffInvitation.count({ where: { staffAccountId: sa2.staffId, revokedAt: null } })).toBe(1);
    expect((await enrol(issued.invitation, sa2.email)).status).toBe(200);
  });

  it('IR-09 a NEW password and a NEW authenticator are both required; the database refuses any shortcut', async () => {
    const { sa1, sa2, l1, authId } = await incident();
    expect((await authorize(l1, sa1, sa2, authId)).status).toBe(200);
    // Completing the record without new credentials, or clearing the restriction directly: refused by triggers.
    await expect(t.prisma.staffRecoveryAuthorization.update({ where: { id: authId }, data: { status: 'RECOVERY_COMPLETED', completedAt: t.clock.now() } })).rejects.toThrow(/new password and a newly enrolled authenticator/);
    await expect(t.fx.staffAccount.update({ where: { id: sa2.staffId }, data: { recoveryReviewRequiredAt: null, recoveryReviewAuthorizationId: null, status: 'ACTIVE' } })).rejects.toThrow(/cannot be cleared/);
    // Password set but no authenticator yet: still restricted, no session.
    const issued = await issueProvisionedCredentials(cli, hasher, { email: sa2.email, ...OP, now: t.clock.now() });
    await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: issued.invitation.invitationToken, password: NEW_PASSWORD } }).expect(200);
    const s = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } });
    expect([s.status, s.recoveryReviewRequiredAt !== null]).toEqual(['PENDING_MFA', true]);
    await expect(t.prisma.staffRecoveryAuthorization.update({ where: { id: authId }, data: { status: 'RECOVERY_COMPLETED', completedAt: t.clock.now() } })).rejects.toThrow(/newly enrolled authenticator/);
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: sa2.staffId, revokedAt: null } })).toBe(0);
  });

  it('IR-10 ordinary governance keeps its independent checker: requests stay PENDING, and the single-authorizer shape is refused for every other action', async () => {
    const { sa1, l1 } = await incident();
    const sa3 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    for (const [path, action, b] of [
      ['suspend', 'STAFF_SUSPEND', { reason: 'Synthetic suspension request.' }],
      ['mfa-reset', 'STAFF_MFA_RESET', { reason: 'Synthetic MFA reset request.', identityVerification: { method: 'IN_PERSON', reference: 'SEC-CASE-IR-10' } }],
    ] as const) {
      const v = await version(sa3.staffId);
      const tok = await stepUp(l1, sa1, `governance.request.${action}`, 'staff_account', sa3.staffId, v, b);
      const r = await c.send('POST', `${API}/staff/${sa3.staffId}/${path}`, { ...l1, body: b, stepUp: tok, idempotencyKey: key(), ifMatch: `"${v}"` });
      expect([action, r.status, r.body.data?.status, r.body.data?.decisionMode, r.body.data?.checker]).toEqual([action, 202, 'PENDING', 'MAKER_CHECKER', null]);
      // Direct write: turning the pending request into a single-authorizer decision is refused by the CHECK.
      await expect(
        t.fx.adminApprovalRequest.update({
          where: { id: r.body.data.id },
          data: { status: 'APPROVED', version: 2, checkerKind: 'SINGLE_AUTHORIZER', decisionReason: 'Direct single approval.', decisionDetails: { identityVerified: true, authorizerStepUpGrantId: randomUUID() }, decidedAt: t.clock.now(), executedAt: t.clock.now() },
        }),
      ).rejects.toThrow();
      expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: r.body.data.id } })).status).toBe('PENDING');
      await c.send('POST', `${API}/approvals/${r.body.data.id}/cancel`, { ...l1, body: { reason: 'Synthetic cleanup of request.' }, ifMatch: '"1"' }).expect(200);
    }
    // The maker still cannot approve its own ordinary request.
    const v = await version(sa3.staffId);
    const b = { reason: 'Synthetic suspension request 2.' };
    const tok = await stepUp(l1, sa1, 'governance.request.STAFF_SUSPEND', 'staff_account', sa3.staffId, v, b);
    const r = await c.send('POST', `${API}/staff/${sa3.staffId}/suspend`, { ...l1, body: b, stepUp: tok, idempotencyKey: key(), ifMatch: `"${v}"` });
    const self = await c.send('POST', `${API}/approvals/${r.body.data.id}/approve`, { ...l1, body: { reason: 'Approving my own request.' }, idempotencyKey: key(), ifMatch: '"1"' });
    expect([self.status, self.body.error?.code]).toEqual([403, 'SELF_APPROVAL_FORBIDDEN']);
  });

  it('IR-11 database invariants stop direct-write bypasses of the single-authorizer path', async () => {
    const { sa1, sa2, authId } = await incident();
    const sessionId = await liveSessionId(sa1.staffId);
    const v = await version(sa2.staffId);
    const payload = { recoveryAuthorizationId: authId, identityVerification: { method: 'VIDEO_CALL', reference: 'SEC-CASE-DB' } };
    const payloadHash = 'b'.repeat(64);
    const now = t.clock.now();
    const pending = async (maker: string, makerSession: string) => {
      const id = randomUUID();
      // A2-FAS: a staff-made request needs the maker's consumed step-up grant (same target, version and body), so the
      // IR guards below — not the evidence boundary — are what this test exercises.
      await grant({ staff: maker, session: makerSession, operation: 'governance.request.STAFF_RECOVERY_COMPLETE' });
      await t.fx.adminApprovalRequest.create({
        data: {
          id, action: 'STAFF_RECOVERY_COMPLETE', targetType: 'staff_account', targetId: sa2.staffId, targetStaffId: sa2.staffId, targetVersion: v, payload, payloadHash,
          reason: 'Direct database recovery attempt.', makerKind: 'STAFF', makerStaffId: maker, makerSessionId: makerSession, makerPermission: 'staff.mfa.reset.request',
          checkerPermission: 'staff.mfa.reset.approve', idempotencyKey: key(), expiresAt: new Date(now.getTime() + 3600e3), createdAt: now,
        },
      });
      return id;
    };
    const grant = async (o: { staff?: string; session?: string; operation?: string; payloadHash?: string; consumed?: boolean } = {}) => {
      const id = randomUUID();
      await t.fx.staffStepUpGrant.create({
        data: {
          id, staffAccountId: o.staff ?? sa1.staffId, sessionId: o.session ?? sessionId, challengeId: randomUUID(), tokenHash: randomBytes(32).toString('hex'), operation: o.operation ?? OP_,
          targetType: 'staff_account', targetId: sa2.staffId, targetVersion: v, payloadHash: o.payloadHash ?? payloadHash, expiresAt: new Date(now.getTime() + 300e3),
          consumedAt: null, createdAt: now,
        },
      });
      // A2-FAS: a grant is born unconsumed (sealed); consumption is a separate restrictive update.
      if (o.consumed !== false) await t.fx.staffStepUpGrant.update({ where: { id }, data: { consumedAt: now } });
      return id;
    };
    const cancel = (id: string) =>
      t.fx.adminApprovalRequest.update({ where: { id }, data: { status: 'CANCELLED', version: 2, decidedAt: now, decisionReason: 'Synthetic cleanup.' } });
    const approve = (id: string, grantId: string, extra: Record<string, unknown> = {}) =>
      t.fx.adminApprovalRequest.update({
        where: { id },
        data: { status: 'APPROVED', version: 2, checkerKind: 'SINGLE_AUTHORIZER', decisionReason: 'Direct single authorization.', decisionDetails: { identityVerified: true, authorizerStepUpGrantId: grantId }, decidedAt: now, executedAt: now, ...extra },
      });

    // Inserting a decided row is impossible.
    await expect(
      t.fx.adminApprovalRequest.create({
        data: {
          id: randomUUID(), action: 'STAFF_RECOVERY_COMPLETE', targetType: 'staff_account', targetId: sa2.staffId, targetStaffId: sa2.staffId, targetVersion: v, payload, payloadHash,
          reason: 'Direct insert as approved.', makerKind: 'STAFF', makerStaffId: sa1.staffId, makerSessionId: sessionId, makerPermission: 'staff.mfa.reset.request', checkerPermission: 'staff.mfa.reset.approve',
          idempotencyKey: key(), status: 'APPROVED', version: 1, checkerKind: 'SINGLE_AUTHORIZER', decisionReason: 'Inserted approved.', decisionDetails: { identityVerified: true, authorizerStepUpGrantId: randomUUID() },
          decidedAt: now, executedAt: now, expiresAt: new Date(now.getTime() + 3600e3), createdAt: now,
        },
      }),
    ).rejects.toThrow(/created PENDING/);

    const id = await pending(sa1.staffId, sessionId);
    await expect(approve(id, randomUUID())).rejects.toThrow(/fresh step-up/); // no such grant
    await expect(approve(id, await grant({ operation: 'governance.request.STAFF_RECOVERY_COMPLETE' }))).rejects.toThrow(/fresh step-up/);
    await expect(approve(id, await grant({ payloadHash: 'c'.repeat(64) }))).rejects.toThrow(/fresh step-up/);
    await expect(approve(id, await grant({ consumed: false }))).rejects.toThrow(/fresh step-up/);
    const valid = await grant();
    // A checker identity, a rejection, a later decision time or an unconfirmed identity check are not valid shapes.
    await expect(approve(id, valid, { checkerStaffId: sa2.staffId })).rejects.toThrow();
    await expect(approve(id, valid, { status: 'REJECTED', executedAt: null })).rejects.toThrow();
    await expect(approve(id, valid, { decidedAt: new Date(now.getTime() + 1000), executedAt: new Date(now.getTime() + 1000) })).rejects.toThrow();
    await expect(approve(id, valid, { decisionDetails: { identityVerified: false, authorizerStepUpGrantId: valid } })).rejects.toThrow();
    // A revoked authorizer session.
    await t.fx.staffSession.update({ where: { id: sessionId }, data: { revokedAt: now, revokeReason: 'TEST' } });
    await expect(approve(id, valid)).rejects.toThrow(/live MFA session/);
    // A2-FAS: revocation is final (a revoked session cannot be revived, not even by the owner), so continue with a
    // fresh login, a new request and a new grant on the new session.
    await expect(t.fx.staffSession.update({ where: { id: sessionId }, data: { revokedAt: null, revokeReason: null } })).rejects.toThrow(/revocation is final/);
    await cancel(id);
    await loginStaff(t, c, sa1);
    const sessionB = await liveSessionId(sa1.staffId);
    const idB = await pending(sa1.staffId, sessionB);
    const validB = await grant({ session: sessionB });
    // The authorizer loses a recovery permission (definition change) → refused.
    const baseline = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'SUPER_ADMIN', status: 'UNAPPROVED_BASELINE' }, orderBy: { version: 'asc' } });
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: new Date(now.getTime() - 1000), permissions: baseline.permissions.filter((p) => p !== 'staff.mfa.reset.approve') });
    await expect(approve(idB, validB)).rejects.toThrow(/recovery permissions/);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: idB } })).status).toBe('PENDING');
    await cancel(idB); // one pending recovery request per target (unique index)
    // A non-Super-Admin maker (OPERATIONS) with an otherwise valid grant and session → refused.
    await approveRoleDefinitionForTest(t.prisma, 'OPERATIONS', { now: t.clock.now() });
    const ops = await seedActiveStaff(t, email(), ['OPERATIONS']);
    await loginStaff(t, c, ops);
    const opsSession = await liveSessionId(ops.staffId);
    const id2 = await pending(ops.staffId, opsSession);
    await expect(approve(id2, await grant({ staff: ops.staffId, session: opsSession }))).rejects.toThrow(/Only an active, unrestricted Super Admin/);
    await cancel(id2);
    // A recovery-restricted maker → refused.
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    const sa6 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    await loginStaff(t, c, sa6);
    const s6 = await liveSessionId(sa6.staffId);
    const id3 = await pending(sa6.staffId, s6);
    // A2-FAS: the grant is obtained while sa6 still has a live session (a grant cannot be created afterwards); the
    // restriction then makes it unusable.
    const g6 = await grant({ staff: sa6.staffId, session: s6 });
    await restrictViaRecoveryCode(sa6);
    await expect(approve(id3, g6)).rejects.toThrow(/Only an active, unrestricted Super Admin|live MFA session/);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: id3 } })).status).toBe('PENDING');
    await cancel(id3);
    await unchanged(sa2.staffId, authId);
    // An independently authorized request can back a RECOVERY ticket only (never onboarding / MFA reset).
    const l1b = await loginStaff(t, c, sa1);
    const ok = await authorize(l1b, sa1, sa2, authId);
    expect(ok.status).toBe(200);
    await t.prisma.staffProvisioningTicket.updateMany({ where: { staffAccountId: sa2.staffId, status: 'OPEN' }, data: { status: 'CANCELLED', cancelledAt: now, cancelReason: 'TEST' } });
    await expect(
      t.prisma.staffProvisioningTicket.create({ data: { id: randomUUID(), staffAccountId: sa2.staffId, purpose: 'ONBOARDING', approvalRequestId: ok.body.data.id, expiresAt: new Date(now.getTime() + 3600e3), createdAt: now } }),
    ).rejects.toThrow(/executed approval/);
  });

  it('IR-12 the emergency path stays disabled by default and is not needed: the standard route reports DISABLED, the emergency flag is refused (503)', async () => {
    const { sa1, sa2, l1, authId } = await incident();
    const body = { recoveryAuthorizationId: authId, identityVerification: { method: 'VIDEO_CALL', reference: 'SEC-CASE-IR-12' }, reason: 'Emergency flag attempt while disabled.', emergency: true };
    const v = await version(sa2.staffId);
    const tok = await stepUp(l1, sa1, 'governance.request.STAFF_RECOVERY_COMPLETE', 'staff_account', sa2.staffId, v, body);
    const em = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-review`, { ...l1, body, stepUp: tok, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect([em.status, em.body.error?.code]).toEqual([503, 'FEATURE_UNAVAILABLE']);
    expect((await authorize(l1, sa1, sa2, authId)).status).toBe(200);
  });
});
