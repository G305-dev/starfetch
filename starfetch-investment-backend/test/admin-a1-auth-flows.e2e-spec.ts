import request from 'supertest';
import { AdminModule } from '../src/modules/admin/admin.module';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { StaffMfaService } from '../src/modules/admin/auth/services/staff-mfa.service';
import { STEP_UP_OPERATIONS } from '../src/modules/admin/auth/services/staff-mfa-management.service';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { ROLE_BASELINE_V1 } from '../src/modules/admin/rbac/permission-catalogue';
import { PasswordService } from '../src/modules/auth/services/password.service';
import {
  AdminTestApp,
  cleanAdminTables,
  createAdminTestApp,
  loginStaff,
  makeAdminEnv,
  SeededStaff,
  seedActiveStaff,
  setCookies,
  SignedAdminClient,
  totpNow,
  approveRoleDefinitionForTest,
} from './utils/admin-test-kit';

/**
 * Phase A1 security tests S-14 … S-34 (+ S-31b) — login, MFA challenge, sessions,
 * CSRF, recovery (D-20, hardening H-07), step-up and RBAC. [REAL-PG] with synthetic Redis,
 * clock and staff (see admin-test-kit.ts).
 */
const A = '/api/v1/admin/auth';
const STRICT_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

describe('Admin A1 — staff authentication flows', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let n = 0;
  const email = () => `staff${(n += 1)}@synthetic.test`;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv());
    c = new SignedAdminClient(t);
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
    t.redis.failing = false;
  });
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  async function passwordStep(s: SeededStaff, ip?: string) {
    const res = await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password }, ip }).expect(200);
    const ck = setCookies(res);
    return { res, challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
  }
  const verify = (p: { challenge: string; csrf: string }, code: string, ip?: string) =>
    c.send('POST', `${A}/mfa/verify`, { challenge: p.challenge, csrf: p.csrf, body: { method: 'totp', code }, ip });
  const getSession = (session: string, activity: 'navigation' | 'passive' | 'interactive' = 'navigation') =>
    c.send('GET', `${A}/session`, { session, activity });

  it('S-14 generic 401 with one equalized Argon2 verification: unknown, wrong password, suspended, locked', async () => {
    const active = await seedActiveStaff(t, email());
    const suspended = await seedActiveStaff(t, email());
    await t.prisma.staffAccount.update({ where: { id: suspended.staffId }, data: { status: 'SUSPENDED', suspendedAt: t.clock.now() } });
    const locked = await seedActiveStaff(t, email());
    await t.prisma.staffAccount.update({ where: { id: locked.staffId }, data: { lockedUntil: new Date(t.clock.now().getTime() + 600_000) } });
    const pw = t.app.select(AdminModule).get(PasswordService);
    const spy = jest.spyOn(pw, 'verifyOrEqualize');
    const bodies: unknown[] = [];
    for (const [e, p] of [
      ['unknown@synthetic.test', 'whatever-password'],
      [active.email, 'wrong-password-123'],
      [suspended.email, suspended.password],
      [locked.email, locked.password],
    ]) {
      const res = await c.send('POST', `${A}/login`, { body: { email: e, password: p } });
      expect(res.status).toBe(401);
      expect(setCookies(res).size).toBe(0);
      bodies.push({ code: res.body.error.code, message: res.body.error.message, keys: Object.keys(res.body.error).sort() });
    }
    expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    expect((bodies[0] as { code: string }).code).toBe('INVALID_CREDENTIALS');
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRestore();
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_LOGIN_FAILED' } })).toBe(4);
  });

  it('S-15 a correct password never yields a session: challenge cookie + challenge CSRF only', async () => {
    const s = await seedActiveStaff(t, email());
    const p = await passwordStep(s);
    expect(p.res.body.data).toEqual({
      step: 'MFA_REQUIRED',
      challengeExpiresAt: expect.stringMatching(STRICT_UTC),
      methods: ['totp', 'recovery-code'],
      attemptsRemaining: 5,
    });
    const ck = setCookies(p.res);
    expect([...ck.keys()].sort()).toEqual([ADMIN_COOKIES.csrf, ADMIN_COOKIES.challenge].sort());
    expect(JSON.stringify(p.res.body)).not.toMatch(/staffId|permissions|sessionExpiresAt/);
    expect(await t.prisma.staffSession.count()).toBe(0);
    const raw = (p.res.headers['set-cookie'] as unknown as string[]).find((h) => h.startsWith(ADMIN_COOKIES.challenge))!;
    expect(raw).toMatch(/HttpOnly/i);
    expect(raw).toMatch(/Secure/i);
    expect(raw).toMatch(/SameSite=Strict/i);
    expect(raw).toMatch(/Path=\//);
  });

  it('S-16 D-07b: a password-only attempt (and a failed MFA attempt) never revokes the live session', async () => {
    const s = await seedActiveStaff(t, email());
    const first = await loginStaff(t, c, s);
    const p = await passwordStep(s);
    await verify(p, '000000');
    expect((await getSession(first.session)).status).toBe(200);
    expect(await t.prisma.staffSession.count({ where: { revokedAt: null } })).toBe(1);
  });

  it('S-17 login limits: 10 per email per 15 min → 429 with Retry-After; counters keep counting', async () => {
    const s = await seedActiveStaff(t, email());
    for (let i = 0; i < 10; i += 1) expect((await c.send('POST', `${A}/login`, { body: { email: s.email, password: 'wrong-password-x' } })).status).toBe(401);
    const limited = await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.headers['cache-control']).toBe('no-store');
    // A different email from the same IP is still allowed (IP budget is 30).
    expect((await c.send('POST', `${A}/login`, { body: { email: 'other@synthetic.test', password: 'x-password' } })).status).toBe(401);
    t.clock.advance(15 * 60 + 1);
    expect((await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } })).status).toBe(200);
  });

  it('S-18 [SYNTHETIC Redis outage] the admin limiter fails closed (503) — no unlimited fallback', async () => {
    const s = await seedActiveStaff(t, email());
    t.redis.failing = true;
    const res = await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('FEATURE_UNAVAILABLE');
    expect(await t.prisma.staffAuthChallenge.count()).toBe(0);
    // S20: investor surfaces are unaffected by the admin limiter's store.
    expect((await request(t.server).get('/api/v1/health')).status).toBe(200);
    const inv = await request(t.server).post('/api/v1/auth/login').send({ email: 'nobody-investor@synthetic.test', password: 'whatever-password' });
    expect(inv.status).toBe(401);
    expect(inv.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('S-19 correct TOTP issues the session; the challenge is single-use', async () => {
    const s = await seedActiveStaff(t, email());
    t.clock.nextTotpStep();
    const p = await passwordStep(s);
    const code = totpNow(s.totpSecret, t.clock);
    const ok = await verify(p, code);
    expect(ok.status).toBe(200);
    const ck = setCookies(ok);
    expect(ck.get(ADMIN_COOKIES.session)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ck.get(ADMIN_COOKIES.challenge)).toBe('');
    const again = await verify(p, code);
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('MFA_CHALLENGE_INVALID');
    const row = await t.prisma.staffSession.findFirstOrThrow();
    expect(row.tokenHash).toBe(sha256Hex(ck.get(ADMIN_COOKIES.session)!));
    expect(row.amr).toEqual(['pwd', 'otp', 'mfa']);
  });

  it('S-20 a TOTP step is single-use across challenges (next code required)', async () => {
    const s = await seedActiveStaff(t, email());
    t.clock.nextTotpStep();
    const code = totpNow(s.totpSecret, t.clock);
    expect((await verify(await passwordStep(s), code)).status).toBe(200);
    const reuse = await verify(await passwordStep(s), code);
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe('MFA_INVALID_CODE');
    t.clock.nextTotpStep();
    expect((await verify(await passwordStep(s), totpNow(s.totpSecret, t.clock))).status).toBe(200);
  });

  it('S-21 five failures lock the challenge (423); a new login does not reset the failure count', async () => {
    const s = await seedActiveStaff(t, email());
    const p1 = await passwordStep(s);
    const r1 = await verify(p1, '000001');
    expect(r1.status).toBe(401);
    expect(r1.body.error.context).toEqual({ attemptsRemaining: 4 });
    await verify(p1, '000002');
    const p2 = await passwordStep(s);
    expect(p2.res.body.data.attemptsRemaining).toBe(3);
    await verify(p2, '000003');
    await verify(p2, '000004');
    const locked = await verify(p2, '000005');
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('MFA_CHALLENGE_LOCKED');
    // Even the right code is refused on a locked challenge.
    expect((await verify(p2, totpNow(s.totpSecret, t.clock))).status).toBe(423);
  });

  it('S-22 three locked challenges within an hour lock the account for 30 minutes', async () => {
    const s = await seedActiveStaff(t, email());
    for (let i = 0; i < 3; i += 1) {
      const p = await passwordStep(s);
      for (let k = 0; k < 5; k += 1) await verify(p, `00000${k}`);
    }
    const acct = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } });
    expect(acct.lockedUntil!.getTime() - t.clock.now().getTime()).toBeGreaterThan(29 * 60 * 1000);
    expect((await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } })).status).toBe(401);
    t.clock.advance(30 * 60 + 5);
    expect((await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } })).status).toBe(200);
  });

  it('S-23 challenges expire after 300 s; re-issue keeps attempts and never exceeds 15 min from the password', async () => {
    const s = await seedActiveStaff(t, email());
    const p = await passwordStep(s);
    t.clock.advance(301);
    const exp = await verify(p, totpNow(s.totpSecret, t.clock));
    expect(exp.status).toBe(401);
    expect(exp.body.error.code).toBe('MFA_CHALLENGE_EXPIRED');

    let cur = await passwordStep(s);
    await verify(cur, '000009');
    for (let i = 0; i < 3; i += 1) {
      t.clock.advance(280);
      const r = await c.send('POST', `${A}/mfa/challenge`, { challenge: cur.challenge, csrf: cur.csrf }).expect(200);
      expect(r.body.data.attemptsRemaining).toBe(4);
      const ck = setCookies(r);
      cur = { res: r, challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    }
    t.clock.advance(280); // 1120 s > 900 s since the password
    const capped = await c.send('POST', `${A}/mfa/challenge`, { challenge: cur.challenge, csrf: cur.csrf });
    expect(capped.status).toBe(401);
  });

  it('S-24 the challenge is bound to the client IP network class', async () => {
    const s = await seedActiveStaff(t, email());
    t.clock.nextTotpStep();
    const p = await passwordStep(s, '203.0.113.10');
    const other = await verify(p, totpNow(s.totpSecret, t.clock), '198.51.100.10');
    expect(other.status).toBe(401);
    expect(other.body.error.code).toBe('MFA_CHALLENGE_INVALID');
    expect((await verify(p, totpNow(s.totpSecret, t.clock), '203.0.113.77')).status).toBe(200);
  });

  it('S-25 challenge-bound CSRF: missing, frontend-minted, or from another challenge → 403', async () => {
    const s = await seedActiveStaff(t, email());
    const other = await seedActiveStaff(t, email());
    const p = await passwordStep(s);
    const q = await passwordStep(other);
    const code = { method: 'totp', code: totpNow(s.totpSecret, t.clock) };
    for (const csrf of [undefined, '5f0c2b0e-8f1e-4a55-9d7c-1f3c1b6b2c11', q.csrf]) {
      const r = await c.send('POST', `${A}/mfa/verify`, { challenge: p.challenge, csrf, body: code });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('CSRF_REJECTED');
    }
    expect(await t.prisma.staffSession.count()).toBe(0);
  });

  it('S-26 D-07b: a second MFA login supersedes the first atomically (exactly one live session)', async () => {
    const s = await seedActiveStaff(t, email());
    const first = await loginStaff(t, c, s);
    const second = await loginStaff(t, c, s);
    expect((await getSession(first.session)).status).toBe(401);
    expect((await getSession(second.session)).status).toBe(200);
    const rows = await t.prisma.staffSession.findMany({ where: { staffAccountId: s.staffId } });
    expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
    expect(rows.find((r) => r.revokedAt !== null)!.revokeReason).toBe('SUPERSEDED');
    const audit = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_SESSION_ISSUED' }, orderBy: { sequence: 'desc' } });
    expect(JSON.stringify(audit.details)).toContain(rows.find((r) => r.revokedAt !== null)!.id);
  });

  it('S-27 15-min idle (passive polling never extends; navigation does) and 8-h absolute cap', async () => {
    const s = await seedActiveStaff(t, email());
    const a = await loginStaff(t, c, s);
    t.clock.advance(10 * 60);
    expect((await getSession(a.session, 'passive')).status).toBe(200);
    t.clock.advance(5 * 60 + 2);
    expect((await getSession(a.session, 'passive')).status).toBe(401);

    const b = await loginStaff(t, c, s);
    const start = t.clock.now().getTime();
    let ok = 0;
    while (t.clock.now().getTime() - start < 8 * 3600 * 1000 - 14 * 60 * 1000) {
      t.clock.advance(14 * 60);
      expect((await getSession(b.session, 'navigation')).status).toBe(200);
      ok += 1;
    }
    expect(ok).toBeGreaterThan(30);
    t.clock.advance(14 * 60);
    expect((await getSession(b.session, 'navigation')).status).toBe(401);
    const row = await t.prisma.staffSession.findFirstOrThrow({ where: { tokenHash: sha256Hex(b.session) } });
    expect(row.revokeReason).toBe('ABSOLUTE_EXPIRED');
  });

  it('S-28 GET /auth/session contract: identity, permissions, mfaVerified, amr, strict UTC expiries', async () => {
    const s = await seedActiveStaff(t, email(), ['AUDITOR']);
    const a = await loginStaff(t, c, s);
    expect(a.body.data).toEqual((await getSession(a.session)).body.data);
    const d = a.body.data;
    expect(Object.keys(d).sort()).toEqual(
      ['absoluteExpiresAt', 'accountVersion', 'amr', 'displayName', 'idleExpiresAt', 'mfaVerified', 'permissions', 'role', 'roles', 'securityActionRequired', 'sessionExpiresAt', 'staffId'].sort(),
    );
    // H-10: accountVersion is the live account version (step-up targetVersion for account operations).
    expect(d.accountVersion).toBe((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).version);
    expect(d).toMatchObject({ staffId: s.staffId, role: 'STAFF', roles: ['AUDITOR'], mfaVerified: true, amr: ['pwd', 'otp', 'mfa'] });
    for (const k of ['sessionExpiresAt', 'idleExpiresAt', 'absoluteExpiresAt']) expect(d[k]).toMatch(STRICT_UTC);
    expect(d.sessionExpiresAt).toBe(d.idleExpiresAt);
    expect(new Date(d.absoluteExpiresAt).getTime() - new Date(d.idleExpiresAt).getTime()).toBe((8 * 60 - 15) * 60 * 1000);
    expect(JSON.stringify(d)).not.toMatch(/hash|secret|token|password/i);
  });

  it('S-29 session-bound CSRF on logout; the challenge CSRF is useless after login; logout revokes', async () => {
    const s = await seedActiveStaff(t, email());
    t.clock.nextTotpStep();
    const p = await passwordStep(s);
    const v = await verify(p, totpNow(s.totpSecret, t.clock)).expect(200);
    const session = setCookies(v).get(ADMIN_COOKIES.session)!;
    const sessionCsrf = setCookies(v).get(ADMIN_COOKIES.csrf)!;
    expect((await c.send('POST', `${A}/logout`, { session })).status).toBe(403);
    expect((await c.send('POST', `${A}/logout`, { session, csrf: p.csrf })).status).toBe(403);
    expect((await c.send('POST', `${A}/logout`, { session, csrf: sessionCsrf })).status).toBe(200);
    expect((await getSession(session)).status).toBe(401);
  });

  /** Seeds a live step-up grant and a pending step-up challenge on a session (fixture; the real flow is S-32). */
  async function seedStepUpGrant(staffId: string, sessionToken: string) {
    const session = await t.prisma.staffSession.findUniqueOrThrow({ where: { tokenHash: sha256Hex(sessionToken) } });
    const now = t.clock.now();
    const stepUpChallenge = (consumed: boolean) => ({
      staffAccountId: staffId,
      purpose: 'STEP_UP' as const,
      sessionId: session.id,
      ipClassHash: session.ipClassHash,
      operation: 'POST /auth/mfa/totp/rotate',
      targetType: 'staff_account',
      targetId: staffId,
      targetVersion: 1,
      payloadHash: '0'.repeat(64),
      expiresAt: new Date(now.getTime() + 60_000),
      createdAt: now,
      ...(consumed ? { consumedAt: now, consumedReason: 'MFA_VERIFIED' } : {}),
    });
    const pending = await t.prisma.staffAuthChallenge.create({ data: stepUpChallenge(false) });
    const ch = await t.prisma.staffAuthChallenge.create({ data: stepUpChallenge(true) });
    const grant = await t.prisma.staffStepUpGrant.create({
      data: {
        staffAccountId: staffId,
        sessionId: session.id,
        challengeId: ch.id,
        tokenHash: sha256Hex(`grant-${session.id}`),
        operation: 'POST /auth/mfa/totp/rotate',
        targetType: 'staff_account',
        targetId: staffId,
        targetVersion: 1,
        payloadHash: '0'.repeat(64),
        expiresAt: new Date(now.getTime() + 120_000),
        createdAt: now,
      },
    });
    return { grant, pendingChallengeId: pending.id };
  }

  it('S-30 D-20 + H-07: a recovery code yields NO session; the account is restricted and every credential is revoked atomically', async () => {
    const s = await seedActiveStaff(t, email());
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, s.staffId, t.clock.now()));
    expect(codes).toHaveLength(10);
    // Live state that must all die: a session, a step-up grant, a pending step-up challenge and a pending reset.
    const live = await loginStaff(t, c, s);
    const { grant, pendingChallengeId } = await seedStepUpGrant(s.staffId, live.session);
    const reset = await t.prisma.staffPasswordReset.create({
      data: { staffAccountId: s.staffId, tokenHash: sha256Hex('synthetic-reset'), expiresAt: new Date(t.clock.now().getTime() + 600_000), createdAt: t.clock.now() },
    });
    const p = await passwordStep(s);
    const versionBefore = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).version;

    const r = await c.send('POST', `${A}/mfa/recovery`, { challenge: p.challenge, csrf: p.csrf, body: { code: codes[0] } });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('RECOVERY_SECURITY_REVIEW_REQUIRED');
    const auth = await t.prisma.staffRecoveryAuthorization.findFirstOrThrow();
    expect(r.body.error.context).toEqual({ restriction: 'RECOVERY_REVIEW_PENDING', sessionIssued: false, sessionsRevoked: 1, recoveryAuthorizationId: auth.id });
    expect(auth.status).toBe('RESTRICTED_PENDING_SECURITY_REVIEW');
    // All three admin cookies are cleared (empty value, Max-Age=0); none is set.
    const raw = (r.headers['set-cookie'] as unknown as string[]) ?? [];
    for (const name of [ADMIN_COOKIES.session, ADMIN_COOKIES.challenge, ADMIN_COOKIES.csrf]) {
      expect(raw.some((h) => h.startsWith(`${name}=;`) && /Max-Age=0/i.test(h))).toBe(true);
    }
    // Account restricted, version bumped.
    const staff = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } });
    expect(staff.recoveryReviewRequiredAt).not.toBeNull();
    expect(staff.recoveryReviewAuthorizationId).toBe(auth.id);
    expect(staff.version).toBe(versionBefore + 1);
    expect(staff.status).toBe('ACTIVE');
    // Every credential revoked.
    const sessions = await t.prisma.staffSession.findMany({ where: { staffAccountId: s.staffId } });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ revokeReason: 'RECOVERY_RESTRICTED' });
    expect((await getSession(live.session)).status).toBe(401);
    expect((await t.prisma.staffStepUpGrant.findUniqueOrThrow({ where: { id: grant.id } })).consumedAt).not.toBeNull();
    expect((await t.prisma.staffPasswordReset.findUniqueOrThrow({ where: { id: reset.id } })).revokedAt).not.toBeNull();
    expect(await t.prisma.staffAuthChallenge.count({ where: { staffAccountId: s.staffId, purpose: 'LOGIN', consumedAt: null } })).toBe(0);
    expect(await t.prisma.staffAuthChallenge.count({ where: { staffAccountId: s.staffId, consumedAt: null } })).toBe(0);
    expect((await t.prisma.staffAuthChallenge.findUniqueOrThrow({ where: { id: pendingChallengeId } })).consumedReason).toBe('RECOVERY_RESTRICTED');
    expect((await t.prisma.staffAuthChallenge.findUniqueOrThrow({ where: { tokenHash: sha256Hex(p.challenge) } })).consumedReason).toBe('RECOVERY_RESTRICTED');
    // The code is consumed exactly once.
    expect(await mfa.remainingRecoveryCodes(s.staffId)).toBe(9);
    // One audit event carrying the counts (no secrets).
    const ev = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_RECOVERY_CODE_LOGIN_RESTRICTED' } });
    expect(ev.targetId).toBe(auth.id);
    expect(ev.details).toMatchObject({ sessionIssued: false, restriction: 'RECOVERY_REVIEW_PENDING', sessionsRevoked: 1, stepUpGrantsRevoked: 1, challengesRevoked: 1, resetsRevoked: 1 });
    expect(JSON.stringify(ev.details)).not.toContain(codes[0]);
  });

  it('S-31 H-07: a restricted account cannot sign in (correct password → 403, wrong → generic 401), cannot reset, and the restriction cannot be cleared in A1', async () => {
    const s = await seedActiveStaff(t, email());
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, s.staffId, t.clock.now()));
    const p = await passwordStep(s);
    await c.send('POST', `${A}/mfa/recovery`, { challenge: p.challenge, csrf: p.csrf, body: { code: codes[1].toLowerCase() } }).expect(403);
    // The authorization stays immutable and grants nothing.
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "staff_recovery_authorizations" SET "status" = 'APPROVED'`)).rejects.toThrow(/55000|only|cannot|immutable|append/i);
    await expect(t.prisma.$executeRawUnsafe(`DELETE FROM "staff_recovery_authorizations"`)).rejects.toThrow();
    expect((await getSession('x'.repeat(43))).status).toBe(401);

    // Correct password → 403 with no cookies; wrong password → the generic 401.
    const ok = await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } });
    expect(ok.status).toBe(403);
    expect(ok.body.error.code).toBe('RECOVERY_SECURITY_REVIEW_REQUIRED');
    expect(ok.body.error.context).toEqual({ restriction: 'RECOVERY_REVIEW_PENDING', sessionIssued: false });
    expect(ok.headers['set-cookie']).toBeUndefined();
    const bad = await c.send('POST', `${A}/login`, { body: { email: s.email, password: 'wrong-password-123' } });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(await t.prisma.staffAuthChallenge.count({ where: { staffAccountId: s.staffId, consumedAt: null } })).toBe(0);

    // No reset is offered (same generic 202, no token row).
    const resetsBefore = await t.prisma.staffPasswordReset.count();
    expect((await c.send('POST', `${A}/password/reset/request`, { body: { email: s.email } })).status).toBe(202);
    expect(await t.prisma.staffPasswordReset.count()).toBe(resetsBefore);

    // The database refuses to clear or replace the restriction (A2: only by completing an approved recovery).
    await expect(
      t.prisma.$executeRawUnsafe(`UPDATE "staff_accounts" SET "recoveryReviewRequiredAt" = NULL, "recoveryReviewAuthorizationId" = NULL WHERE "id" = '${s.staffId}'`),
    ).rejects.toThrow(/cannot be cleared/);
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "staff_accounts" SET "recoveryReviewRequiredAt" = now() WHERE "id" = '${s.staffId}'`)).rejects.toThrow(/cannot be cleared/);
    // ... and both columns are set together or not at all.
    const other = await seedActiveStaff(t, email());
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "staff_accounts" SET "recoveryReviewRequiredAt" = now() WHERE "id" = '${other.staffId}'`)).rejects.toThrow(/recovery_review_pair/);
    // ... and only with an authorization of the same account.
    const auth = await t.prisma.staffRecoveryAuthorization.findFirstOrThrow();
    await expect(
      t.prisma.$executeRawUnsafe(`UPDATE "staff_accounts" SET "recoveryReviewRequiredAt" = now(), "recoveryReviewAuthorizationId" = '${auth.id}' WHERE "id" = '${other.staffId}'`),
    ).rejects.toThrow(/does not belong|unique/i);
  });

  it('S-31b securityActionRequired is LOW_RECOVERY_CODES at ≤ 2 unused codes, otherwise null (REVIEW_MFA no longer exists)', async () => {
    const s = await seedActiveStaff(t, email());
    const mfa = t.app.get(StaffMfaService);
    await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, s.staffId, t.clock.now()));
    const a = await loginStaff(t, c, s);
    expect(a.body.data.securityActionRequired).toBeNull();
    const ids = (await t.prisma.staffRecoveryCode.findMany({ where: { staffAccountId: s.staffId }, select: { id: true } })).map((r) => r.id);
    await t.prisma.staffRecoveryCode.updateMany({ where: { id: { in: ids.slice(0, 7) } }, data: { usedAt: t.clock.now() } });
    expect((await getSession(a.session)).body.data.securityActionRequired).toBeNull();
    await t.prisma.staffRecoveryCode.updateMany({ where: { id: ids[7] }, data: { usedAt: t.clock.now() } });
    expect((await getSession(a.session)).body.data.securityActionRequired).toBe('LOW_RECOVERY_CODES');
  });

  it('S-32 step-up: bound to operation, target, version and payload; single use; 5-minute TTL', async () => {
    const s = await seedActiveStaff(t, email());
    const a = await loginStaff(t, c, s);
    const version = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).version;
    const emptyDigest = sha256Hex('');
    const grant = async (targetVersion = version, payloadHash = emptyDigest) => {
      const st = await c
        .send('POST', `${A}/step-up`, {
          session: a.session,
          csrf: a.csrf,
          body: { operation: STEP_UP_OPERATIONS.regenerateRecoveryCodes, targetType: 'staff_account', targetId: s.staffId, targetVersion, payloadHash },
        })
        .expect(200);
      t.clock.nextTotpStep();
      const v = await c
        .send('POST', `${A}/step-up/verify`, { session: a.session, csrf: a.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } })
        .expect(200);
      return v.body.data.stepUpToken as string;
    };
    const regen = (stepUp?: string, body?: unknown) =>
      c.send('POST', `${A}/mfa/recovery-codes/regenerate`, { session: a.session, csrf: a.csrf, stepUp, body });

    const missing = await regen();
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe('STEP_UP_REQUIRED');

    // H-10: a stale targetVersion is refused at step-up START (409 + currentVersion) — no TOTP code is spent.
    const stale = await c.send('POST', `${A}/step-up`, {
      session: a.session,
      csrf: a.csrf,
      body: { operation: STEP_UP_OPERATIONS.regenerateRecoveryCodes, targetType: 'staff_account', targetId: s.staffId, targetVersion: version + 7, payloadHash: emptyDigest },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('RESOURCE_VERSION_STALE');
    expect(stale.body.error.context).toEqual({ currentVersion: version });
    // A grant whose target changes before use is refused (403 STEP_UP_INVALID).
    const outdated = await grant();
    await t.prisma.staffAccount.update({ where: { id: s.staffId }, data: { version: { increment: 1 } } });
    expect((await regen(outdated)).body.error.code).toBe('STEP_UP_INVALID');
    await t.prisma.staffAccount.update({ where: { id: s.staffId }, data: { version } });

    const token = await grant();
    const wrongPayload = await regen(token, { extra: true });
    expect(wrongPayload.status).toBe(403);
    expect(wrongPayload.body.error.code).toBe('STEP_UP_INVALID');
    const ok = await regen(token);
    expect(ok.status).toBe(200);
    expect(ok.body.data.recoveryCodes).toHaveLength(10);
    expect((await regen(token)).body.error.code).toBe('STEP_UP_INVALID');

    // New version after regeneration; a fresh grant expires after 5 minutes.
    const v2 = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).version;
    expect(v2).toBe(version + 1);
    const late = await grant(v2);
    t.clock.advance(5 * 60 + 1);
    await getSession(a.session, 'navigation');
    expect((await regen(late)).body.error.code).toBe('STEP_UP_INVALID');
  });

  it('S-33 the last authenticator cannot be removed (409) and the failed action does not burn the grant', async () => {
    const s = await seedActiveStaff(t, email());
    const a = await loginStaff(t, c, s);
    // H-10: factor step-ups bind the FACTOR version.
    const version = (await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: s.factorId } })).version;
    const st = await c
      .send('POST', `${A}/step-up`, {
        session: a.session,
        csrf: a.csrf,
        body: { operation: STEP_UP_OPERATIONS.revokeFactor, targetType: 'staff_mfa_factor', targetId: s.factorId, targetVersion: version, payloadHash: sha256Hex('') },
      })
      .expect(200);
    t.clock.nextTotpStep();
    const v = await c
      .send('POST', `${A}/step-up/verify`, { session: a.session, csrf: a.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } })
      .expect(200);
    const r = await c.send('POST', `${A}/mfa/factors/${s.factorId}/revoke`, { session: a.session, csrf: a.csrf, stepUp: v.body.data.stepUpToken });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('LAST_FACTOR');
    expect(await t.prisma.staffStepUpGrant.count({ where: { consumedAt: null } })).toBe(1);
    expect((await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: s.factorId } })).status).toBe('ACTIVE');
    // Step-up targets are restricted to the caller's own account/factors.
    const foreign = await c.send('POST', `${A}/step-up`, {
      session: a.session,
      csrf: a.csrf,
      body: { operation: STEP_UP_OPERATIONS.regenerateRecoveryCodes, targetType: 'staff_account', targetId: '00000000-0000-4000-8000-000000000000', targetVersion: 1, payloadHash: sha256Hex('') },
    });
    expect(foreign.status).toBe(400);
  });

  it('S-34 RBAC: permissions are resolved from the DB per request; approved definitions only; suspension closes the session', async () => {
    const s = await seedActiveStaff(t, email(), ['OPERATIONS']);
    const a = await loginStaff(t, c, s);
    // H-08: the seeded UNAPPROVED_BASELINE confers nothing (no fallback).
    expect(a.body.data.roles).toEqual(['OPERATIONS']);
    expect(a.body.data.permissions).toEqual([]);
    // An approved, effective definition takes effect on the very next request (no cache).
    await approveRoleDefinitionForTest(t.prisma, 'OPERATIONS', { now: t.clock.now() });
    const approved = await getSession(a.session);
    expect(approved.body.data.permissions).toEqual([...ROLE_BASELINE_V1.OPERATIONS].sort());
    expect(approved.body.data.permissions).not.toContain('approvals.approve');
    await t.prisma.staffRoleAssignment.updateMany({ where: { staffAccountId: s.staffId }, data: { status: 'REVOKED', revokedAt: t.clock.now() } });
    const after = await getSession(a.session);
    expect(after.body.data.permissions).toEqual([]);
    // A0 S14 (offboard mid-session): a challenge opened before the suspension is also dead afterwards.
    t.clock.nextTotpStep();
    const pending = await passwordStep(s);
    await t.prisma.staffAccount.update({ where: { id: s.staffId }, data: { status: 'SUSPENDED', suspendedAt: t.clock.now() } });
    expect((await getSession(a.session)).status).toBe(401);
    const late = await verify(pending, totpNow(s.totpSecret, t.clock));
    expect(late.status).toBe(401);
    expect(late.body.error.code).toBe('MFA_CHALLENGE_INVALID');
  });
});
