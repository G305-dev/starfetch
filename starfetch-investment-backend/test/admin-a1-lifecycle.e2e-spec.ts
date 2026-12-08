import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { AdminAuditService } from '../src/modules/admin/audit/admin-audit.service';
import { STEP_UP_OPERATIONS } from '../src/modules/admin/auth/services/staff-mfa-management.service';
import {
  AdminCliError,
  bootstrapSuperAdmins,
  emergencySuspend,
  purgeExpiredNonces,
  reissueBootstrapInvitation,
  verifyAuditChain,
} from '../src/modules/admin/cli/admin-cli.operations';
import { AdminCryptoService } from '../src/modules/admin/core/admin-crypto.service';
import { RecoveryCodeHasher } from '../src/modules/admin/crypto/recovery-code.hasher';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { base32Decode } from '../src/modules/admin/crypto/totp';
import {
  AdminTestApp,
  cleanAdminTables,
  createAdminTestApp,
  drainAdminBackground,
  loginStaff,
  makeAdminEnv,
  seedActiveStaff,
  setCookies,
  SignedAdminClient,
  totpNow,
  testSealer,
} from './utils/admin-test-kit';

/**
 * Phase A1 lifecycle tests L-01 … L-16 [REAL-PG]: bootstrap CLI (D-17),
 * invitation → enrolment → first session, password reset (D-20), TOTP
 * rotation, emergency suspension, audit chain + immutability, nonce purge.
 * Synthetic identities only (`*.synthetic.test`); the two bootstrap
 * identities are placeholders for David and Emmanuel — never their real
 * addresses, and no credential is ever transferred.
 */
const A = '/api/v1/admin/auth';
const OP = { operatorLabel: 'synthetic-operator', approvalReference: 'SYN-APPROVAL-001', sealer: testSealer };
const IDS = [
  { email: 'sa-one@synthetic.test', displayName: 'Synthetic Super Admin One' },
  { email: 'sa-two@synthetic.test', displayName: 'Synthetic Super Admin Two' },
];
const NEW_PASSWORD = 'synthetic long passphrase 42';

describe('Admin A1 — lifecycle (bootstrap, enrolment, reset, rotation, suspension, audit)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let hasher: RecoveryCodeHasher;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv());
    c = new SignedAdminClient(t);
    hasher = t.app.get(AdminCryptoService).hasher;
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
    t.redis.failing = false;
    t.staffMailer.outbox.length = 0;
  });
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  const bootstrap = () => bootstrapSuperAdmins(t.prisma, hasher, { ...OP, identities: IDS, now: t.clock.now() });
  const expectCliError = async (p: Promise<unknown>, code: string) => {
    const e = await p.then(
      () => null,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(AdminCliError);
    expect((e as AdminCliError).code).toBe(code);
  };

  /** Invitation → password → enrolment (PIN) → confirm → first MFA session. */
  async function enrolViaHttp(inv: { invitationToken: string; enrolmentPin: string }, email: string) {
    const preview = await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: inv.invitationToken } }).expect(200);
    const accept = await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: inv.invitationToken, password: NEW_PASSWORD } }).expect(200);
    const login = await c.send('POST', `${A}/login`, { body: { email, password: NEW_PASSWORD } }).expect(200);
    const ck = setCookies(login);
    const ch = { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    const enrol = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: inv.enrolmentPin } }).expect(200);
    const secret = base32Decode(new URL(enrol.body.data.otpauthUri).searchParams.get('secret')!);
    t.clock.nextTotpStep();
    const code = totpNow(secret, t.clock);
    const confirm = await c.send('POST', `${A}/mfa/enrol/confirm`, { ...ch, body: { enrolmentId: enrol.body.data.enrolmentId, code } }).expect(200);
    const reuse = await c.send('POST', `${A}/mfa/verify`, { ...ch, body: { method: 'totp', code } });
    t.clock.nextTotpStep();
    const verify = await c.send('POST', `${A}/mfa/verify`, { ...ch, body: { method: 'totp', code: totpNow(secret, t.clock) } }).expect(200);
    const vck = setCookies(verify);
    return { preview, accept, login, enrol, confirm, reuse, verify, secret, session: vck.get(ADMIN_COOKIES.session)!, csrf: vck.get(ADMIN_COOKIES.csrf)! };
  }

  it('L-01 bootstrap creates exactly two INVITED identities with latent (PENDING_ACTIVATION) Super Admin and nothing else', async () => {
    const r = await bootstrap();
    expect(r.staff).toHaveLength(2);
    const staff = await t.prisma.staffAccount.findMany({ orderBy: { email: 'asc' } });
    expect(staff.map((s) => [s.email, s.status, s.passwordHash, s.isBootstrapIdentity])).toEqual([
      ['sa-one@synthetic.test', 'INVITED', null, true],
      ['sa-two@synthetic.test', 'INVITED', null, true],
    ]);
    const roles = await t.prisma.staffRoleAssignment.findMany();
    expect(roles.map((x) => [x.roleKey, x.status, x.bootstrap])).toEqual([
      ['SUPER_ADMIN', 'PENDING_ACTIVATION', true],
      ['SUPER_ADMIN', 'PENDING_ACTIVATION', true],
    ]);
    expect(await t.prisma.staffSession.count()).toBe(0);
    expect(await t.prisma.staffMfaFactor.count()).toBe(0);
    const state = await t.prisma.adminBootstrapState.findUniqueOrThrow({ where: { id: 1 } });
    expect(state).toMatchObject({ status: 'INVITATIONS_ISSUED', approvalReference: OP.approvalReference, operatorLabel: OP.operatorLabel });
    expect([...state.staffAccountIds].sort()).toEqual(staff.map((s) => s.id).sort());
    // Token and PIN are printed once and never stored: only digests exist.
    const invs = await t.prisma.staffInvitation.findMany();
    for (const s of r.staff) {
      expect(s.invitation.invitationToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(s.invitation.enrolmentPin).toMatch(/^[0-9]{8}$/);
      const row = invs.find((i) => i.id === s.invitation.invitationId)!;
      expect(row.tokenHash).toBe(sha256Hex(s.invitation.invitationToken));
      expect(row.enrolmentPinHmac).not.toContain(s.invitation.enrolmentPin);
      expect(row.expiresAt.getTime() - t.clock.now().getTime()).toBe(72 * 3600 * 1000);
    }
    const dump = JSON.stringify(await t.prisma.$queryRawUnsafe(`SELECT row_to_json(x)::text AS j FROM (SELECT * FROM "staff_invitations") x`));
    for (const s of r.staff) {
      expect(dump).not.toContain(s.invitation.invitationToken);
      expect(dump).not.toContain(s.invitation.enrolmentPin);
    }
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_BOOTSTRAP_INVITATION_ISSUED', actorKind: 'CLI' } })).toBe(2);
    // No investor (users) row was created or touched: no shadow users.
    expect(await t.prisma.user.count({ where: { email: { in: IDS.map((i) => i.email) } } })).toBe(0);
  });

  it('L-02 bootstrap can never run twice — sequentially or concurrently — and cannot be reopened', async () => {
    const [a, b] = await Promise.allSettled([bootstrap(), bootstrap()]);
    const ok = [a, b].filter((x) => x.status === 'fulfilled');
    const failed = [a, b].filter((x) => x.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toBeInstanceOf(AdminCliError);
    expect((failed[0].reason as AdminCliError).code).toBe('BOOTSTRAP_CLOSED');
    expect(await t.prisma.staffAccount.count()).toBe(2);
    await expectCliError(bootstrap(), 'BOOTSTRAP_CLOSED');
    // The singleton cannot be deleted, truncated, or moved backwards.
    await expect(t.prisma.$executeRawUnsafe(`DELETE FROM "admin_bootstrap_state"`)).rejects.toThrow();
    await expect(t.prisma.$executeRawUnsafe(`TRUNCATE "admin_bootstrap_state"`)).rejects.toThrow();
    await t.prisma.$executeRawUnsafe(`UPDATE "admin_bootstrap_state" SET "status" = 'COMPLETED', "completedAt" = now() WHERE "id" = 1`);
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "admin_bootstrap_state" SET "status" = 'INVITATIONS_ISSUED', "completedAt" = NULL WHERE "id" = 1`)).rejects.toThrow();
  });

  it('L-03 bootstrap refuses invalid input and leaves NO rows when anything fails mid-transaction', async () => {
    await expectCliError(bootstrapSuperAdmins(t.prisma, hasher, { ...OP, identities: [IDS[0]] }), 'INVALID_ARGUMENT');
    await expectCliError(bootstrapSuperAdmins(t.prisma, hasher, { ...OP, identities: [...IDS, { email: 'x3@synthetic.test', displayName: 'Third' }] }), 'INVALID_ARGUMENT');
    await expectCliError(
      bootstrapSuperAdmins(t.prisma, hasher, { ...OP, identities: [IDS[0], { email: 'SA-ONE@Synthetic.Test', displayName: 'Dup' }] }),
      'INVALID_ARGUMENT',
    );
    await expectCliError(bootstrapSuperAdmins(t.prisma, hasher, { ...OP, approvalReference: '', identities: IDS }), 'INVALID_ARGUMENT');
    // D-18: no dot/plus stripping — these are DISTINCT identities and accepted as such.
    const exploding = { hashEnrolmentPin: () => { throw new Error('synthetic failure after staff rows were written'); } } as unknown as RecoveryCodeHasher;
    await expect(bootstrapSuperAdmins(t.prisma, exploding, { ...OP, identities: IDS })).rejects.toThrow(/synthetic failure/);
    for (const n of await Promise.all([
      t.prisma.staffAccount.count(),
      t.prisma.staffRoleAssignment.count(),
      t.prisma.staffInvitation.count(),
      t.prisma.adminBootstrapState.count(),
      t.prisma.adminAuditEvent.count(),
    ])) {
      expect(n).toBe(0);
    }
    // After a failed attempt bootstrap is still available (nothing was claimed).
    await bootstrap();
    expect(await t.prisma.staffAccount.count()).toBe(2);
  });

  it('L-04 bootstrap is refused when any staff account already exists', async () => {
    await seedActiveStaff(t, 'pre-existing@synthetic.test');
    await expectCliError(bootstrap(), 'BOOTSTRAP_CLOSED');
    expect(await t.prisma.adminBootstrapState.count()).toBe(0);
  });

  it('L-05 invitation → enrolment → first session; PIN separate from token; enrolment yields no session; both done → COMPLETED', async () => {
    const r = await bootstrap();
    const [one, two] = r.staff;
    const e1 = await enrolViaHttp(one.invitation, one.email);
    expect(e1.preview.body.data).toEqual({ maskedEmail: expect.stringMatching(/^s\*+@synthetic\.test$/), displayName: one.displayName, expiresAt: expect.any(String) });
    expect(JSON.stringify(e1.preview.body)).not.toMatch(/pin|token/i);
    expect(e1.accept.body.data).toEqual({ step: 'SIGN_IN_TO_ENROL' });
    expect(setCookies(e1.accept).size).toBe(0);
    expect(e1.login.body.data.step).toBe('MFA_ENROLMENT_REQUIRED');
    expect(e1.enrol.body.data).toMatchObject({ digits: 6, period: 30, algorithm: 'SHA1', otpauthUri: expect.stringMatching(/^otpauth:\/\/totp\//) });
    expect(e1.confirm.body.data.step).toBe('MFA_REQUIRED');
    expect(e1.confirm.body.data.recoveryCodes).toHaveLength(10);
    expect(setCookies(e1.confirm).get(ADMIN_COOKIES.session)).toBeUndefined();
    // The confirmation code cannot be replayed for login in the same step.
    expect(e1.reuse.status).toBe(401);
    expect(e1.reuse.body.error.code).toBe('MFA_INVALID_CODE');
    expect(e1.verify.body.data.roles).toEqual(['SUPER_ADMIN']);
    expect(e1.verify.body.data.permissions).not.toContain('approvals.approve');
    // D-46: no financial or compliance approval keys for Super Admin.
    expect(e1.verify.body.data.permissions.filter((p: string) => /^(approvals|transactions|withdrawals|deposits|kyc)\.(approve|reject|decide)/.test(p))).toEqual([]);
    expect((await t.prisma.adminBootstrapState.findUniqueOrThrow({ where: { id: 1 } })).status).toBe('INVITATIONS_ISSUED');
    // The invitation (and PIN) are spent: the token no longer previews.
    expect((await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: one.invitation.invitationToken } })).status).toBe(404);

    await enrolViaHttp(two.invitation, two.email);
    const state = await t.prisma.adminBootstrapState.findUniqueOrThrow({ where: { id: 1 } });
    expect(state.status).toBe('COMPLETED');
    expect(state.completedAt).not.toBeNull();
    expect(await t.prisma.staffRoleAssignment.count({ where: { status: 'ACTIVE', roleKey: 'SUPER_ADMIN' } })).toBe(2);
    await expectCliError(reissueBootstrapInvitation(t.prisma, hasher, { ...OP, email: one.email }), 'BOOTSTRAP_CLOSED');
  });

  it('L-06 five wrong PINs revoke the invitation; the correct PIN is then useless', async () => {
    const [one] = (await bootstrap()).staff;
    await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: one.invitation.invitationToken, password: NEW_PASSWORD } }).expect(200);
    const ck = setCookies(await c.send('POST', `${A}/login`, { body: { email: one.email, password: NEW_PASSWORD } }).expect(200));
    const ch = { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    // A0 S9: invitation link + password but NO PIN → no provisioning payload, account stays PENDING_MFA.
    const noPin = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp' } });
    expect(noPin.status).toBe(400);
    expect(noPin.body.error.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(noPin.body)).not.toContain('otpauth');
    expect(await t.prisma.staffMfaFactor.count({ where: { staffAccountId: one.staffId } })).toBe(0);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: one.staffId } })).status).toBe('PENDING_MFA');
    const wrong = one.invitation.enrolmentPin === '00000000' ? '11111111' : '00000000';
    for (let i = 4; i >= 0; i -= 1) {
      const r = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: wrong } });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('ENROLMENT_PIN_INVALID');
      expect(r.body.error.context.attemptsRemaining).toBe(i);
    }
    const inv = await t.prisma.staffInvitation.findUniqueOrThrow({ where: { id: one.invitation.invitationId } });
    expect(inv.revokeReason).toBe('PIN_ATTEMPTS_EXCEEDED');
    expect((await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: one.invitation.enrolmentPin } })).status).toBe(401);
    // Recovery path is an operator re-issue (new token + new PIN), never a bypass.
    const re = await reissueBootstrapInvitation(t.prisma, hasher, { ...OP, email: one.email, now: t.clock.now() });
    expect(re.invitation.enrolmentPin).toMatch(/^[0-9]{8}$/);
    const ok = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: re.invitation.enrolmentPin } });
    expect(ok.status).toBe(200);
  });

  it('L-07 invitations expire after 72 h; re-issue supersedes the old token; non-bootstrap emails are refused', async () => {
    const [one] = (await bootstrap()).staff;
    t.clock.advance(72 * 3600 + 1);
    expect((await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: one.invitation.invitationToken } })).status).toBe(404);
    expect((await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: one.invitation.invitationToken, password: NEW_PASSWORD } })).status).toBe(404);
    const re = await reissueBootstrapInvitation(t.prisma, hasher, { ...OP, email: one.email, now: t.clock.now() });
    expect(re.invitation.invitationToken).not.toBe(one.invitation.invitationToken);
    expect((await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: re.invitation.invitationToken } })).status).toBe(200);
    expect((await t.prisma.adminBootstrapState.findUniqueOrThrow({ where: { id: 1 } })).reissueCount).toBe(1);
    await expectCliError(reissueBootstrapInvitation(t.prisma, hasher, { ...OP, email: 'stranger@synthetic.test' }), 'NOT_A_BOOTSTRAP_IDENTITY');
  });

  it('L-08 invitation preview/accept: 20 per IP per hour; weak passwords refused; no public registration route', async () => {
    const [one] = (await bootstrap()).staff;
    const weak = await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: one.invitation.invitationToken, password: 'short' } });
    expect(weak.status).toBe(400);
    for (let i = 0; i < 20; i += 1) {
      expect((await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: one.invitation.invitationToken }, ip: '203.0.113.50' })).status).toBe(200);
    }
    expect((await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: one.invitation.invitationToken }, ip: '203.0.113.50' })).status).toBe(429);
    expect((await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: one.invitation.invitationToken }, ip: '203.0.113.51' })).status).toBe(200);
    for (const path of ['/register', '/signup', '/invitations', '/staff']) {
      expect((await c.send('POST', `${A}${path}`, { body: { email: 'x@synthetic.test' } })).status).toBe(404);
    }
  });

  it('L-09 password reset: generic 202, 3 per hour, 30-min token, TOTP required (never a recovery code), revokes sessions', async () => {
    const s = await seedActiveStaff(t, 'reset@synthetic.test');
    const live = await loginStaff(t, c, s);
    const unknown = await c.send('POST', `${A}/password/reset/request`, { body: { email: 'nobody@synthetic.test' } });
    const known = await c.send('POST', `${A}/password/reset/request`, { body: { email: s.email } });
    expect([unknown.status, known.status]).toEqual([202, 202]);
    expect(unknown.body.data).toEqual(known.body.data);
    // H-12: issuance runs after the 202 (tracked background job).
    await drainAdminBackground(t);
    expect(t.staffMailer.outbox).toHaveLength(1);
    const token = t.staffMailer.outbox[0].resetToken;
    // Recovery-code format is not accepted by the DTO (D-20).
    const rc = await c.send('POST', `${A}/password/reset/complete`, { body: { resetToken: token, newPassword: NEW_PASSWORD, code: 'ABCD-EFGH-JKLM' } });
    expect(rc.status).toBe(400);
    expect(rc.body.error.code).toBe('VALIDATION_FAILED');
    const bad = await c.send('POST', `${A}/password/reset/complete`, { body: { resetToken: token, newPassword: NEW_PASSWORD, code: '000000' } });
    expect(bad.status).toBe(401);
    t.clock.nextTotpStep();
    const ok = await c.send('POST', `${A}/password/reset/complete`, { body: { resetToken: token, newPassword: NEW_PASSWORD, code: totpNow(s.totpSecret, t.clock) } });
    expect(ok.status).toBe(200);
    expect((await c.send('GET', `${A}/session`, { session: live.session })).status).toBe(401);
    expect((await c.send('POST', `${A}/password/reset/complete`, { body: { resetToken: token, newPassword: NEW_PASSWORD, code: totpNow(s.totpSecret, t.clock, 1) } })).status).toBe(404);
    // The new password works, and still needs MFA (no session from the reset).
    expect((await c.send('POST', `${A}/login`, { body: { email: s.email, password: NEW_PASSWORD } })).body.data.step).toBe('MFA_REQUIRED');
    // 3 per hour per email: further requests are silently dropped (still 202).
    await c.send('POST', `${A}/password/reset/request`, { body: { email: s.email } });
    await c.send('POST', `${A}/password/reset/request`, { body: { email: s.email } });
    await c.send('POST', `${A}/password/reset/request`, { body: { email: s.email } }).expect(202);
    await drainAdminBackground(t);
    expect(t.staffMailer.outbox).toHaveLength(3);
    // Expiry after 30 minutes.
    const last = t.staffMailer.outbox[2].resetToken;
    t.clock.advance(30 * 60 + 1);
    t.clock.nextTotpStep();
    expect((await c.send('POST', `${A}/password/reset/complete`, { body: { resetToken: last, newPassword: `${NEW_PASSWORD}!`, code: totpNow(s.totpSecret, t.clock) } })).status).toBe(404);
    // Transport acceptance is audited as accepted — never "delivered".
    const mailAudit = await t.prisma.adminAuditEvent.findMany({ where: { action: 'STAFF_PASSWORD_RESET_EMAIL' } });
    expect(mailAudit.every((a) => a.reasonCode === 'TRANSPORT_ACCEPTED')).toBe(true);
  });

  it('L-10 TOTP rotation keeps the old factor until confirmation, then revokes it and every other session', async () => {
    const s = await seedActiveStaff(t, 'rotate@synthetic.test');
    const other = await loginStaff(t, c, s);
    const a = await loginStaff(t, c, s); // supersedes `other` (D-07b) — re-check below anyway
    const version = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).version;
    const st = await c
      .send('POST', `${A}/step-up`, {
        session: a.session,
        csrf: a.csrf,
        body: { operation: STEP_UP_OPERATIONS.rotateTotp, targetType: 'staff_account', targetId: s.staffId, targetVersion: version, payloadHash: sha256Hex('') },
      })
      .expect(200);
    t.clock.nextTotpStep();
    const grant = await c
      .send('POST', `${A}/step-up/verify`, { session: a.session, csrf: a.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } })
      .expect(200);
    const rot = await c.send('POST', `${A}/mfa/totp/rotate`, { session: a.session, csrf: a.csrf, stepUp: grant.body.data.stepUpToken }).expect(200);
    const newSecret = base32Decode(new URL(rot.body.data.otpauthUri).searchParams.get('secret')!);
    // Before confirmation the OLD factor is still the active one.
    expect((await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: s.factorId } })).status).toBe('ACTIVE');
    const wrong = await c.send('POST', `${A}/mfa/totp/rotate/confirm`, { session: a.session, csrf: a.csrf, body: { enrolmentId: rot.body.data.enrolmentId, code: totpNow(s.totpSecret, t.clock, 1) } });
    expect(wrong.status).toBe(401);
    expect((await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: s.factorId } })).status).toBe('ACTIVE');
    t.clock.nextTotpStep();
    await c.send('POST', `${A}/mfa/totp/rotate/confirm`, { session: a.session, csrf: a.csrf, body: { enrolmentId: rot.body.data.enrolmentId, code: totpNow(newSecret, t.clock) } }).expect(200);
    expect((await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: s.factorId } })).status).toBe('REVOKED');
    expect((await c.send('GET', `${A}/session`, { session: a.session })).status).toBe(200);
    expect((await c.send('GET', `${A}/session`, { session: other.session })).status).toBe(401);
    // Login now requires the NEW authenticator.
    const ck = setCookies(await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } }).expect(200));
    t.clock.nextTotpStep();
    const ch = { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    expect((await c.send('POST', `${A}/mfa/verify`, { ...ch, body: { method: 'totp', code: totpNow(s.totpSecret, t.clock) } })).status).toBe(401);
    expect((await c.send('POST', `${A}/mfa/verify`, { ...ch, body: { method: 'totp', code: totpNow(newSecret, t.clock) } })).status).toBe(200);
  });

  it('L-11 emergency suspension revokes sessions; the last Super Admin needs explicit acknowledgement and no bypass is created', async () => {
    const [one, two] = (await bootstrap()).staff;
    const s1 = await enrolViaHttp(one.invitation, one.email);
    await enrolViaHttp(two.invitation, two.email);
    const r1 = await emergencySuspend(t.prisma, { ...OP, email: one.email, reason: 'synthetic drill', acknowledgeLastSuperAdmin: false, now: t.clock.now() });
    expect(r1).toMatchObject({ sessionsRevoked: 1, wasLastActiveSuperAdmin: false });
    expect((await c.send('GET', `${A}/session`, { session: s1.session })).status).toBe(401);
    expect((await c.send('POST', `${A}/login`, { body: { email: one.email, password: NEW_PASSWORD } })).status).toBe(401);
    await expectCliError(emergencySuspend(t.prisma, { ...OP, email: two.email, reason: 'synthetic drill', acknowledgeLastSuperAdmin: false }), 'LAST_SUPER_ADMIN');
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: two.staffId } })).status).toBe('ACTIVE');
    const r2 = await emergencySuspend(t.prisma, { ...OP, email: two.email, reason: 'synthetic drill', acknowledgeLastSuperAdmin: true, now: t.clock.now() });
    expect(r2.wasLastActiveSuperAdmin).toBe(true);
    expect(await t.prisma.staffAccount.count()).toBe(2); // nobody created or promoted
    expect(await t.prisma.staffAccount.count({ where: { status: 'ACTIVE' } })).toBe(0);
    await expectCliError(bootstrap(), 'BOOTSTRAP_CLOSED'); // suspension never reopens bootstrap
    await expectCliError(emergencySuspend(t.prisma, { ...OP, email: two.email, reason: 'again', acknowledgeLastSuperAdmin: true }), 'INVALID_STATE');
    const ev = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_EMERGENCY_SUSPENDED', targetId: two.staffId } });
    expect(ev.reasonCode).toBe('LAST_SUPER_ADMIN_ACKNOWLEDGED');
  });

  it('L-12 audit hash chain verifies; UPDATE/DELETE/TRUNCATE are blocked; owner-level tampering is DETECTED (not prevented)', async () => {
    const [one] = (await bootstrap()).staff;
    await enrolViaHttp(one.invitation, one.email);
    expect(await verifyAuditChain(t.prisma)).toBeNull();
    const seqs = (await t.prisma.adminAuditEvent.findMany({ orderBy: { sequence: 'asc' }, select: { sequence: true } })).map((r) => Number(r.sequence));
    expect(seqs).toEqual(seqs.map((_, i) => seqs[0] + i)); // gap-free
    for (const sql of [`UPDATE "admin_audit_events" SET "action" = 'X'`, `DELETE FROM "admin_audit_events"`, `TRUNCATE "admin_audit_events"`]) {
      await expect(t.prisma.$executeRawUnsafe(sql)).rejects.toThrow();
    }
    // Simulate a table owner disabling the trigger (possible for the DB owner — documented):
    const victim = seqs[1];
    await t.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "admin_audit_events" DISABLE TRIGGER "admin_audit_events_append_only"`);
      await tx.$executeRawUnsafe(`UPDATE "admin_audit_events" SET "action" = 'TAMPERED' WHERE "sequence" = ${victim}`);
      await tx.$executeRawUnsafe(`ALTER TABLE "admin_audit_events" ENABLE TRIGGER "admin_audit_events_append_only"`);
    });
    expect(Number(await verifyAuditChain(t.prisma))).toBe(victim);
  });

  it('L-13 concurrent audit writes keep one gap-free chain (concurrency-safe sequence)', async () => {
    const audit = t.app.get(AdminAuditService);
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        t.prisma.$transaction((tx) => audit.record(tx, { actorKind: 'SYSTEM', action: 'SYNTHETIC_CONCURRENCY_PROBE', outcome: 'SUCCESS', reasonCode: `P${i}` })),
      ),
    );
    expect(await t.prisma.adminAuditEvent.count()).toBe(12);
    expect(await verifyAuditChain(t.prisma)).toBeNull();
  });

  it('L-14 an audit failure aborts the mutation (logout stays undone)', async () => {
    const s = await seedActiveStaff(t, 'auditfail@synthetic.test');
    const a = await loginStaff(t, c, s);
    const audit = t.app.get(AdminAuditService);
    const spy = jest.spyOn(audit, 'record').mockRejectedValueOnce(new Error('synthetic audit outage'));
    const r = await c.send('POST', `${A}/logout`, { session: a.session, csrf: a.csrf });
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect((await t.prisma.staffSession.findFirstOrThrow({ where: { staffAccountId: s.staffId } })).revokedAt).toBeNull();
    expect((await c.send('GET', `${A}/session`, { session: a.session })).status).toBe(200);
  });

  it('L-15 no secrets in the audit trail or in logs', async () => {
    const logs: string[] = [];
    const capture = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    const spies = [jest.spyOn(process.stdout, 'write'), jest.spyOn(process.stderr, 'write')].map((sp) =>
      sp.mockImplementation(((chunk: unknown) => {
        capture(chunk);
        return true;
      }) as never),
    );
    let secrets: string[] = [];
    try {
      const [one] = (await bootstrap()).staff;
      const e = await enrolViaHttp(one.invitation, one.email);
      await c.send('POST', `${A}/password/reset/request`, { body: { email: one.email } });
      // H-12: the reset job (token, audit, mail) must finish inside the capture window.
      await drainAdminBackground(t);
      expect(t.staffMailer.outbox).toHaveLength(1); // the reset token below is really part of the secret list
      secrets = [
        one.invitation.invitationToken,
        one.invitation.enrolmentPin,
        NEW_PASSWORD,
        e.session,
        e.csrf,
        e.secret.toString('hex'),
        new URL(e.enrol.body.data.otpauthUri).searchParams.get('secret')!,
        ...e.confirm.body.data.recoveryCodes,
        ...t.staffMailer.outbox.map((m) => m.resetToken),
      ];
    } finally {
      spies.forEach((sp) => sp.mockRestore());
    }
    const audit = JSON.stringify(await t.prisma.$queryRawUnsafe(`SELECT row_to_json(x)::text AS j FROM (SELECT * FROM "admin_audit_events") x`));
    const allLogs = logs.join('\n');
    for (const s of secrets) {
      expect(audit).not.toContain(s);
      expect(allLogs).not.toContain(s);
    }
  });

  it('L-16 nonce purge removes only rows past retention', async () => {
    const now = t.clock.now();
    await t.prisma.adminServiceNonce.createMany({
      data: [
        { keyId: 'bff-test-1', nonce: 'synthetic-expired-nonce-0001', requestTimestamp: new Date(now.getTime() - 400_000), expiresAt: new Date(now.getTime() - 40_000) },
        { keyId: 'bff-test-1', nonce: 'synthetic-live-nonce-0000002', requestTimestamp: now, expiresAt: new Date(now.getTime() + 360_000) },
      ],
    });
    expect(await purgeExpiredNonces(t.prisma, now)).toBe(1);
    expect((await t.prisma.adminServiceNonce.findMany()).map((n) => n.nonce)).toEqual(['synthetic-live-nonce-0000002']);
  });
});
