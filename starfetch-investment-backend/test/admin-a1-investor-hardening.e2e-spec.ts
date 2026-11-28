import { UserRole } from '@prisma/client';
import request from 'supertest';
import { AccessTokenService } from '../src/modules/auth/services/access-token.service';
import { cleanDatabase, cookieJar, CSRF_COOKIE, REFRESH_COOKIE } from './utils/test-app';
import { AdminTestApp, cleanAdminTables, createAdminTestApp, makeAdminEnv, SignedAdminClient } from './utils/admin-test-kit';

/**
 * Admin A1 item 14 — investor-auth hardening (S-35 … S-41). [REAL-PG]
 * The investor login/refresh/access-token surfaces can never produce or
 * honour STAFF/ADMIN authority, and investor credentials never reach the
 * admin surface. Synthetic investors only.
 */
const PASSWORD = 'a perfectly valid passphrase';
const ORIGIN = 'http://localhost:3000';

describe('Admin A1 — investor auth hardening (item 14)', () => {
  let t: AdminTestApp;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv());
    tokens = t.app.get(AccessTokenService);
  });
  beforeEach(async () => {
    await cleanDatabase(t.prisma);
    await cleanAdminTables(t.prisma);
  });
  afterAll(async () => {
    await cleanDatabase(t.prisma);
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  async function verifiedInvestor(email: string) {
    const reg = await request(t.server)
      .post('/api/v1/auth/register')
      .send({ firstName: 'Synthetic', lastName: 'Investor', email, password: PASSWORD })
      .expect(201);
    await request(t.server)
      .post('/api/v1/auth/email/verify')
      .send({ verificationId: reg.body.data.verificationId, code: t.mailer.latestFor(email)!.code })
      .expect(200);
    const login = await request(t.server).post('/api/v1/auth/login').send({ email, password: PASSWORD }).expect(200);
    const jar = cookieJar(login);
    return {
      userId: login.body.data.user.id as string,
      token: login.body.data.accessToken as string,
      refresh: jar.get(REFRESH_COOKIE)!.value,
      csrf: jar.get(CSRF_COOKIE)!.value,
    };
  }
  const refresh = (c: { refresh: string; csrf: string }) =>
    request(t.server)
      .post('/api/v1/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `${REFRESH_COOKIE}=${c.refresh}; ${CSRF_COOKIE}=${c.csrf}`)
      .set('X-CSRF-Token', c.csrf);
  const me = (token: string) => request(t.server).get('/api/v1/me').set('Authorization', `Bearer ${token}`);

  it('S-35 investor login refuses STAFF and ADMIN with the same generic 401 as a wrong password', async () => {
    const staff = await verifiedInvestor('s35-staff@synthetic.test');
    const admin = await verifiedInvestor('s35-admin@synthetic.test');
    await t.prisma.user.update({ where: { id: staff.userId }, data: { role: UserRole.STAFF } });
    await t.prisma.user.update({ where: { id: admin.userId }, data: { role: UserRole.ADMIN } });
    const shape = (r: request.Response) => ({ status: r.status, code: r.body.error?.code, message: r.body.error?.message, cookies: r.headers['set-cookie'] ?? null });
    const wrong = shape(await request(t.server).post('/api/v1/auth/login').send({ email: 's35-staff@synthetic.test', password: 'not the password at all' }));
    const asStaff = shape(await request(t.server).post('/api/v1/auth/login').send({ email: 's35-staff@synthetic.test', password: PASSWORD }));
    const asAdmin = shape(await request(t.server).post('/api/v1/auth/login').send({ email: 's35-admin@synthetic.test', password: PASSWORD }));
    expect(wrong).toEqual({ status: 401, code: 'INVALID_CREDENTIALS', message: expect.any(String), cookies: null });
    expect(asStaff).toEqual(wrong);
    expect(asAdmin).toEqual(wrong);
    // Login created no new session for the elevated users.
    expect(await t.prisma.authSession.count({ where: { userId: staff.userId } })).toBe(1);
  });

  it('S-36 refresh never issues a STAFF/ADMIN token and revokes the session', async () => {
    const inv = await verifiedInvestor('s36@synthetic.test');
    await t.prisma.user.update({ where: { id: inv.userId }, data: { role: UserRole.ADMIN } });
    const res = await refresh(inv);
    expect(res.status).toBe(401);
    expect(res.body.data).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toMatch(/accessToken/);
    const s = await t.prisma.authSession.findFirstOrThrow({ where: { userId: inv.userId } });
    expect(s.revokedAt).not.toBeNull();
    expect(s.revokeReason).toBe('NON_INVESTOR_REFRESH_DENIED');
    expect(await t.prisma.refreshToken.count({ where: { sessionId: s.id, revokedAt: null } })).toBe(0);
    // Demoting back does not resurrect the revoked session.
    await t.prisma.user.update({ where: { id: inv.userId }, data: { role: UserRole.INVESTOR } });
    expect((await refresh(inv)).status).toBe(401);
  });

  it('S-37 an outstanding INVESTOR token stops working after any role change (no stale authority)', async () => {
    const inv = await verifiedInvestor('s37@synthetic.test');
    expect((await me(inv.token)).status).toBe(200);
    await t.prisma.user.update({ where: { id: inv.userId }, data: { role: UserRole.STAFF } });
    expect((await me(inv.token)).status).toBe(401);
  });

  it('S-38 a STAFF-claim token is refused once the DB role is INVESTOR again (claim must equal DB role)', async () => {
    const inv = await verifiedInvestor('s38@synthetic.test');
    const p = await tokens.verify(inv.token);
    const forged = await tokens.sign({ userId: inv.userId, sessionId: p.sessionId, role: UserRole.ADMIN });
    expect((await me(forged)).status).toBe(401);
    expect((await me(inv.token)).status).toBe(200);
  });

  it('S-39 investor credentials gain nothing on the admin surface (bearer → 404; investor email → generic 401, no shadow staff)', async () => {
    const inv = await verifiedInvestor('s39@synthetic.test');
    const c = new SignedAdminClient(t);
    // Even a correctly HMAC-signed BFF request carrying an investor bearer is refused at the service boundary.
    const withBearer = await request(t.server)
      .get('/api/v1/admin/auth/session')
      .set({ ...c.headers('GET', '/api/v1/admin/auth/session', {}).headers, Authorization: `Bearer ${inv.token}` });
    expect(withBearer.status).toBe(404);
    // Unsigned investor bearer.
    expect((await request(t.server).get('/api/v1/admin/auth/session').set('Authorization', `Bearer ${inv.token}`)).status).toBe(404);
    // Investor email/password at the staff login: generic 401, and no staff identity is ever created.
    const r = await c.send('POST', '/api/v1/admin/auth/login', { body: { email: 's39@synthetic.test', password: PASSWORD } });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(await t.prisma.staffAccount.count()).toBe(0);
    expect((await t.prisma.user.findUniqueOrThrow({ where: { id: inv.userId } })).role).toBe(UserRole.INVESTOR);
    // A0 S3: a users.role = ADMIN row with no staff_accounts row still cannot sign in to admin.
    await t.prisma.user.update({ where: { id: inv.userId }, data: { role: UserRole.ADMIN } });
    const asAdmin = await c.send('POST', '/api/v1/admin/auth/login', { body: { email: 's39@synthetic.test', password: PASSWORD } });
    expect(asAdmin.status).toBe(401);
    expect(asAdmin.body).toEqual({ error: expect.objectContaining({ code: 'INVALID_CREDENTIALS' }) });
    expect(await t.prisma.staffAccount.count()).toBe(0);
  });

  it('S-40 normal investor login / refresh / me are unchanged', async () => {
    const inv = await verifiedInvestor('s40@synthetic.test');
    const r = await refresh(inv).expect(200);
    expect(r.body.data.accessToken).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect((await me(r.body.data.accessToken)).body.data.role).toBe('INVESTOR');
  });
  /**
   * S-41 (T5). A "legacy" investor access token whose role claim MATCHES a
   * STAFF/ADMIN users.role (the shape the pre-admin investor platform could
   * issue) gains no admin authority and no staff-review authority, and a
   * refresh attempt leaves nothing usable. Mutations carry a valid investor
   * CSRF pair and valid bodies so they are refused by AUTHORIZATION, not by
   * CSRF or validation.
   * Finding H-15 (documented, investor-owned, unchanged): the legacy queue
   * GET /staff/verification-documents filters each row through DenyAll and
   * answers 200 with an empty list instead of 403 — no data, no event.
   */
  it.each([UserRole.STAFF, UserRole.ADMIN])('S-41/%s a matching-role legacy investor token gains no admin or staff-review authority; refresh leaves nothing usable', async (role) => {
    const addr = `s41-${role.toLowerCase()}@synthetic.test`;
    const inv = await verifiedInvestor(addr);
    await t.prisma.user.update({ where: { id: inv.userId }, data: { role } });
    const p = await tokens.verify(inv.token);
    const legacy = await tokens.sign({ userId: inv.userId, sessionId: p.sessionId, role });
    const as = (r: request.Test) => r.set('Authorization', `Bearer ${legacy}`).set('Origin', ORIGIN).set('Cookie', `${CSRF_COOKIE}=${inv.csrf}`).set('X-CSRF-Token', inv.csrf);
    const doc = '00000000-0000-4000-8000-000000000041';
    const decision = { decision: 'ACCEPT', reasonCode: 'SYNTHETIC_DOCUMENT_CLEAR' };
    const forbidden = (res: request.Response) => {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    };

    // Own profile only (claim = DB role); nothing more.
    expect((await as(request(t.server).get('/api/v1/me'))).status).toBe(200);
    // Staff review: every individual-KYC route and every verification-document mutation → 403.
    forbidden(await as(request(t.server).get('/api/v1/staff/individual-kyc/documents')));
    forbidden(await as(request(t.server).post(`/api/v1/staff/individual-kyc/documents/${doc}/review`)).send({}));
    forbidden(await as(request(t.server).post(`/api/v1/staff/individual-kyc/documents/${doc}/view-authorization`)).send({}));
    forbidden(await as(request(t.server).post(`/api/v1/staff/individual-kyc/documents/${doc}/decision`)).send(decision));
    forbidden(await as(request(t.server).post(`/api/v1/staff/verification-documents/${doc}/view-authorization`)).send({}));
    forbidden(await as(request(t.server).post(`/api/v1/staff/verification-documents/${doc}/decision`)).send(decision));
    // H-15: the legacy queue answers 200 with an empty list (DenyAll per row) — no data exposure.
    const queue = await as(request(t.server).get('/api/v1/staff/verification-documents'));
    expect(queue.status).toBe(200);
    expect(queue.body).toEqual({ data: { documents: [] }, meta: { requestId: expect.any(String) } });

    // Admin surface: unsigned or HMAC-signed, the bearer is worthless (404); the investor password opens no staff login.
    expect((await as(request(t.server).get('/api/v1/admin/auth/session'))).status).toBe(404);
    const c = new SignedAdminClient(t);
    const signed = await request(t.server)
      .get('/api/v1/admin/auth/session')
      .set({ ...c.headers('GET', '/api/v1/admin/auth/session', {}).headers, Authorization: `Bearer ${legacy}` });
    expect(signed.status).toBe(404);
    const staffLogin = await c.send('POST', '/api/v1/admin/auth/login', { body: { email: addr, password: PASSWORD } });
    expect(staffLogin.status).toBe(401);
    expect(staffLogin.body.error.code).toBe('INVALID_CREDENTIALS');

    // Refresh: denied, session revoked, and the legacy access token dies with it.
    const rf = await refresh(inv);
    expect(rf.status).toBe(401);
    expect(JSON.stringify(rf.body)).not.toMatch(/accessToken/);
    const session = await t.prisma.authSession.findUniqueOrThrow({ where: { id: p.sessionId } });
    expect(session.revokeReason).toBe('NON_INVESTOR_REFRESH_DENIED');
    expect((await as(request(t.server).get('/api/v1/me'))).status).toBe(401);
    expect((await as(request(t.server).get('/api/v1/staff/verification-documents'))).status).toBe(401);
    expect((await as(request(t.server).get('/api/v1/staff/individual-kyc/documents'))).status).toBe(401);

    // Nothing was created on either side.
    expect(await t.prisma.staffAccount.count()).toBe(0);
    // The only admin audit rows are the refused staff-login attempt(s): no actor, no success.
    const audit = await t.prisma.adminAuditEvent.findMany();
    expect(audit.length).toBeGreaterThan(0);
    for (const e of audit) expect([e.actorStaffId, e.sessionId, e.outcome === 'SUCCESS']).toEqual([null, null, false]);
    expect(await t.prisma.individualKycDocumentReviewEvent.count()).toBe(0);
  });
});
