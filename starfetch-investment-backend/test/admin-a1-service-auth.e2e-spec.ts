import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { AdminNonceStore } from '../src/modules/admin/core/nonce-store.service';
import { ADMIN_TRANSPORT_HEADER_POLICY, AdminServiceAuthGuard } from '../src/modules/admin/core/service-auth.guard';
import {
  AdminTestApp,
  cleanAdminTables,
  createAdminTestApp,
  makeAdminEnv,
  seedActiveStaff,
  SignedAdminClient,
} from './utils/admin-test-kit';

/**
 * Phase A1 security tests S-01 … S-13 — flags, BFF HMAC service auth, nonce
 * store, header/cookie hygiene and body isolation.
 * [REAL-PG] unless marked [SYNTHETIC].
 */
const LOGIN = '/api/v1/admin/auth/login';
const unknownRouteBody = (method: string, url: string) => ({ method, url });

async function expectUnknownRoute(res: request.Response, method: string, url: string) {
  expect(res.status).toBe(404);
  expect(res.body.error.code).toBe('NOT_FOUND');
  expect(res.body.error.message).toBe(`Cannot ${method} ${url}`);
  expect(unknownRouteBody(method, url)).toBeTruthy();
}

describe('Admin A1 — flags (S-01, S-02)', () => {
  it('S-01 [REAL-PG] flags off (default): every admin route is the generic unknown-route 404, no DB write', async () => {
    const t = await createAdminTestApp(null);
    try {
      await cleanAdminTables(t.prisma);
      const c = new SignedAdminClient(t);
      for (const [m, url] of [
        ['POST', LOGIN],
        ['GET', '/api/v1/admin/auth/session'],
        ['POST', '/api/v1/admin/auth/mfa/verify'],
        ['GET', '/api/v1/admin/does-not-exist'],
      ] as const) {
        // Even a correctly signed request is indistinguishable from an unknown route.
        const res = await c.send(m, url, { body: m === 'POST' ? { email: 'x@y.test', password: 'p' } : undefined });
        await expectUnknownRoute(res, m, url);
      }
      const unknown = await request(t.server).get('/api/v1/definitely-unknown');
      expect(unknown.status).toBe(404);
      expect(await t.prisma.adminServiceNonce.count()).toBe(0);
      expect(t.redis.calls).toBe(0);
    } finally {
      await t.app.close();
    }
  });

  it('S-02 [REAL-PG] flags on but misconfigured (missing secret): fail safe to 404; investor API still serves', async () => {
    const env = makeAdminEnv();
    const t = await createAdminTestApp(env, { ADMIN_CSRF_HMAC_SECRET: undefined });
    try {
      const res = await new SignedAdminClient(t).send('POST', LOGIN, { body: { email: 'x@y.test', password: 'p' } });
      await expectUnknownRoute(res, 'POST', LOGIN);
      const health = await request(t.server).get('/api/v1/health');
      expect(health.status).toBeLessThan(500);
    } finally {
      await t.app.close();
    }
  });
});

describe('Admin A1 — HMAC service authentication (S-03 … S-13, S-08b)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  const oldKey = randomBytes(32);

  beforeAll(async () => {
    const env = makeAdminEnv({ 'bff-test-0': oldKey });
    t = await createAdminTestApp(env);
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

  const loginBody = { email: 'nobody@synthetic.test', password: 'not-a-real-password' };

  it('S-03 unsigned and partially signed requests → unknown-route 404, no nonce row', async () => {
    await expectUnknownRoute(await request(t.server).post(LOGIN).send(loginBody), 'POST', LOGIN);
    await expectUnknownRoute(await c.send('POST', LOGIN, { body: loginBody, tamper: (h) => delete h['X-SF-Admin-Signature'] }), 'POST', LOGIN);
    await expectUnknownRoute(await c.send('POST', LOGIN, { body: loginBody, tamper: (h) => (h['X-SF-Admin-Client'] = 'browser') }), 'POST', LOGIN);
    expect(await t.prisma.adminServiceNonce.count()).toBe(0);
  });

  it('S-04 wrong key, tampered body, path, query, IP, activity or request id → 404', async () => {
    await expectUnknownRoute(await c.send('POST', LOGIN, { body: loginBody, key: randomBytes(32) }), 'POST', LOGIN);
    const signed = c.headers('POST', LOGIN, { body: loginBody });
    const tampered = await request(t.server).post(LOGIN).set(signed.headers).send(JSON.stringify({ ...loginBody, email: 'other@synthetic.test' }));
    expect(tampered.status).toBe(404);
    // Same bytes, different digest header
    const bodyDigest = await c.send('POST', LOGIN, { body: loginBody, tamper: (h) => (h['X-SF-Admin-Content-SHA256'] = 'a'.repeat(64)) });
    expect(bodyDigest.status).toBe(404);
    const s2 = c.headers('POST', LOGIN, { body: loginBody });
    expect((await request(t.server).post('/api/v1/admin/auth/logout').set(s2.headers).send(s2.payload)).status).toBe(404);
    const s3 = c.headers('GET', '/api/v1/admin/auth/session?a=1');
    expect((await request(t.server).get('/api/v1/admin/auth/session?a=2').set(s3.headers)).status).toBe(404);
    expect((await c.send('POST', LOGIN, { body: loginBody, tamper: (h) => (h['X-SF-Admin-Client-IP'] = '198.51.100.1') })).status).toBe(404);
    expect((await c.send('POST', LOGIN, { body: loginBody, tamper: (h) => (h['X-SF-Admin-Activity'] = 'passive') })).status).toBe(404);
    expect((await c.send('POST', LOGIN, { body: loginBody, tamper: (h) => (h['X-Request-ID'] = 'abcdefgh-not-the-signed-one') })).status).toBe(404);
    expect(await t.prisma.adminServiceNonce.count()).toBe(0);
  });

  it('S-05 timestamp window ±60 s: 60 s accepted, 61 s rejected in both directions', async () => {
    const now = Math.floor(t.clock.now().getTime() / 1000);
    expect((await c.send('POST', LOGIN, { body: loginBody, timestamp: now - 60 })).status).toBe(401);
    expect((await c.send('POST', LOGIN, { body: loginBody, timestamp: now + 60 })).status).toBe(401);
    expect((await c.send('POST', LOGIN, { body: loginBody, timestamp: now - 61 })).status).toBe(404);
    expect((await c.send('POST', LOGIN, { body: loginBody, timestamp: now + 61 })).status).toBe(404);
  });

  it('S-06 nonce: single use (replay → 404), stored only after verification, retained ≥ window + margin', async () => {
    const nonce = randomBytes(18).toString('base64url');
    expect((await c.send('POST', LOGIN, { body: loginBody, nonce })).status).toBe(401);
    expect((await c.send('POST', LOGIN, { body: loginBody, nonce })).status).toBe(404);
    // A bad signature with a fresh nonce writes nothing.
    await c.send('POST', LOGIN, { body: loginBody, nonce: randomBytes(18).toString('base64url'), key: randomBytes(32) });
    const rows = await t.prisma.adminServiceNonce.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0].expiresAt.getTime() - rows[0].requestTimestamp.getTime()).toBe((60 + 300) * 1000);
    // Same nonce under a different key id is a different (keyId, nonce) pair.
    expect((await c.send('POST', LOGIN, { body: loginBody, nonce, keyId: 'bff-test-0', key: oldKey })).status).toBe(401);
  });

  it('S-07 duplicate single-value headers and duplicate query keys → 404', async () => {
    const s = c.headers('POST', LOGIN, { body: loginBody });
    const dup = await request(t.server)
      .post(LOGIN)
      .set({ ...s.headers })
      // Node sends an array value as two header lines (superagent types only allow this for Cookie).
      .set('X-SF-Admin-Nonce' as 'Cookie', [s.headers['X-SF-Admin-Nonce'], s.headers['X-SF-Admin-Nonce']])
      .send(s.payload);
    expect(dup.status).toBe(404);
    const q = await c.send('GET', '/api/v1/admin/auth/session?x=1&x=2');
    expect(q.status).toBe(404);
  });

  it('S-08 browser/bearer headers (T1 policy: single Sec-Fetch-Mode: cors tolerated), foreign cookies and ambiguous credentials → 404', async () => {
    const forbidden: Array<Record<string, string>> = [{ Origin: 'https://evil.test' }, { Referer: 'https://evil.test/' }, { Authorization: 'Bearer x' }, { 'Sec-Fetch-Site': 'cross-site' }];
    for (const extra of forbidden) {
      expect((await c.send('POST', LOGIN, { body: loginBody, extraHeaders: extra })).status).toBe(404);
    }
    expect((await c.send('POST', LOGIN, { body: loginBody, extraHeaders: { Cookie: 'sf_refresh=abc' } })).status).toBe(404);
    expect((await c.send('GET', '/api/v1/admin/auth/session', { session: 'a'.repeat(43), challenge: 'b'.repeat(43) })).status).toBe(404);

    // T1 / H-05 transport-header policy.
    expect(ADMIN_TRANSPORT_HEADER_POLICY.rejected).toEqual(['origin', 'referer', 'authorization', 'sec-fetch-site', 'sec-fetch-dest', 'sec-fetch-user']);
    expect(ADMIN_TRANSPORT_HEADER_POLICY.toleratedSingle).toEqual({ 'sec-fetch-mode': 'cors' });
    for (const extra of [{ 'Sec-Fetch-Dest': 'empty' }, { 'Sec-Fetch-User': '?1' }, { 'Sec-Fetch-Site': 'same-origin' }] as Array<Record<string, string>>) {
      expect((await c.send('POST', LOGIN, { body: loginBody, extraHeaders: extra })).status).toBe(404);
    }
    for (const mode of ['navigate', 'no-cors', 'same-origin', 'websocket', 'CORS', '']) {
      expect((await c.send('POST', LOGIN, { body: loginBody, extraHeaders: { 'Sec-Fetch-Mode': mode } })).status).toBe(404);
    }
    // A single `Sec-Fetch-Mode: cors` (added by server-side fetch runtimes) is tolerated and changes nothing.
    expect((await c.send('POST', LOGIN, { body: loginBody, extraHeaders: { 'Sec-Fetch-Mode': 'cors' } })).status).toBe(401);
    // ... but not twice (Node would otherwise join the values).
    const s = c.headers('POST', LOGIN, { body: loginBody });
    const dupMode = await request(t.server)
      .post(LOGIN)
      .set({ ...s.headers })
      .set('Sec-Fetch-Mode' as 'Cookie', ['cors', 'cors'])
      .send(s.payload);
    expect(dupMode.status).toBe(404);
    // Tolerated together with any rejected header is still rejected.
    expect((await c.send('POST', LOGIN, { body: loginBody, extraHeaders: { 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Site': 'same-site' } })).status).toBe(404);
  });

  it('S-08b X-Request-ID (T8, H-06): mandatory UUID, identical to the signed value, echoed; investor middleware unchanged', async () => {
    // Missing: signed as the absent marker and not sent → 404.
    await expectUnknownRoute(
      await c.send('POST', LOGIN, { body: loginBody, requestId: '-', tamper: (h) => delete h['X-Request-ID'] }),
      'POST',
      LOGIN,
    );
    // Correctly SIGNED but not a UUID (each one passes the investor middleware's free-form shape, so it reaches the guard unchanged) → 404.
    for (const bad of [
      'req-vector-0001',
      'abcdefgh-not-a-uuid',
      '00000000-0000-0000-0000-000000000000', // version 0 (nil)
      '0b9f4c1e-7d2a-9e3b-9c5d-1a2b3c4d5e01', // version 9
      '0b9f4c1e-7d2a-4e3b-cc5d-1a2b3c4d5e01', // variant not RFC 4122
      '0b9f4c1e7d2a4e3b9c5d1a2b3c4d5e01', // no hyphens
      '0b9f4c1e-7d2a-4e3b-9c5d-1a2b3c4d5e01x', // trailing garbage
    ]) {
      const res = await c.send('POST', LOGIN, { body: loginBody, requestId: bad });
      expect({ bad, status: res.status }).toEqual({ bad, status: 404 });
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    // A valid UUID that differs from the signed one → 404.
    expect((await c.send('POST', LOGIN, { body: loginBody, tamper: (h) => (h['X-Request-ID'] = randomUUID()) })).status).toBe(404);
    expect(await t.prisma.adminServiceNonce.count()).toBe(0);

    // Accepted: reaches authentication (401) and is echoed in the header and the error envelope.
    const v4 = randomUUID();
    const denied = await c.send('POST', LOGIN, { body: loginBody, requestId: v4 });
    expect(denied.status).toBe(401);
    expect(denied.headers['x-request-id']).toBe(v4);
    expect(denied.body.error.requestId).toBe(v4);
    // Upper-case and other RFC versions (v7 here) are accepted verbatim.
    const v7 = '01934F2A-7B3C-7D4E-8F50-6A7B8C9D0E1F';
    const deniedV7 = await c.send('POST', LOGIN, { body: loginBody, requestId: v7 });
    expect(deniedV7.status).toBe(401);
    expect(deniedV7.headers['x-request-id']).toBe(v7);
    // Success envelope echoes it in meta.requestId.
    const staff = await seedActiveStaff(t, 'request-id@synthetic.test');
    const okId = randomUUID();
    const ok = await c.send('POST', LOGIN, { body: { email: staff.email, password: staff.password }, requestId: okId });
    expect(ok.status).toBe(200);
    expect(ok.headers['x-request-id']).toBe(okId);
    expect(ok.body.meta.requestId).toBe(okId);
    expect(await t.prisma.adminServiceNonce.count()).toBe(3);

    // Investor surface unchanged: free-form ids in the conservative shape are still honoured; unsafe ones are replaced.
    const inv = await request(t.server).get('/api/v1/health').set('X-Request-ID', 'req-vector-0001');
    expect(inv.headers['x-request-id']).toBe('req-vector-0001');
    const unsafe = await request(t.server).get('/api/v1/health').set('X-Request-ID', 'bad id!');
    expect(unsafe.headers['x-request-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('S-09 D-51: the legacy X-SF-CSRF header is rejected (alone or with X-CSRF-Token)', async () => {
    const alone = await c.send('POST', LOGIN, { body: loginBody, extraHeaders: { 'X-SF-CSRF': 'x' } });
    expect(alone.status).toBe(403);
    expect(alone.body.error.code).toBe('CSRF_REJECTED');
    const both = await c.send('POST', LOGIN, { body: loginBody, csrf: 'y', extraHeaders: { 'X-SF-CSRF': 'x' } });
    expect(both.status).toBe(403);
  });

  it('S-10 key rotation: both configured key ids verify; an unknown key id is rejected', async () => {
    expect((await c.send('POST', LOGIN, { body: loginBody })).status).toBe(401);
    expect((await c.send('POST', LOGIN, { body: loginBody, keyId: 'bff-test-0', key: oldKey })).status).toBe(401);
    expect((await c.send('POST', LOGIN, { body: loginBody, keyId: 'bff-retired', key: oldKey })).status).toBe(404);
  });

  it('S-11 [SYNTHETIC nonce-store failure] a nonce DB failure rejects the request with 503 (no fallback)', async () => {
    const guard = t.app.get(AdminServiceAuthGuard);
    const store = t.app.get(AdminNonceStore);
    const spy = jest.spyOn(store, 'consume').mockResolvedValueOnce('unavailable');
    const res = await c.send('POST', LOGIN, { body: loginBody });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('FEATURE_UNAVAILABLE');
    spy.mockRestore();
    expect(guard).toBeDefined();
    // And the real store maps a DB error to 'unavailable' rather than throwing.
    const prismaSpy = jest.spyOn(t.app.get(PrismaService).adminServiceNonce, 'createMany').mockRejectedValueOnce(new Error('db down'));
    expect(await store.consume('k', 'n'.repeat(22), t.clock.now())).toBe('unavailable');
    prismaSpy.mockRestore();
  });

  it('S-12 body handling: non-JSON → 415, malformed JSON → 400, >64 KiB → 404; investor parsing unchanged', async () => {
    const media = await c.send('POST', LOGIN, { rawBody: 'email=x', contentType: 'application/x-www-form-urlencoded' });
    expect(media.status).toBe(415);
    const bad = await c.send('POST', LOGIN, { rawBody: '{"email":' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    const arr = await c.send('POST', LOGIN, { rawBody: '[1,2]' });
    expect(arr.status).toBe(400);
    const big = await c.send('POST', LOGIN, { body: { email: 'a@b.test', password: 'p', pad: 'x'.repeat(70 * 1024) } });
    expect(big.status).toBe(404);
    // Investor route: 70 KiB JSON still parsed by the 1 MB investor parser
    // (rejected by validation as an unknown field — not by a body-size limit).
    const investor = await request(t.server).post('/api/v1/auth/login').send({ email: 'a@b.test', password: 'p', pad: 'x'.repeat(70 * 1024) });
    expect(investor.status).toBe(400);
    expect(investor.body.error.code).toBe('VALIDATION_FAILED');
    // Investor urlencoded parsing is still active.
    const form = await request(t.server).post('/api/v1/auth/login').type('form').send('email=a%40b.test&password=wrong-password');
    expect([400, 401]).toContain(form.status);
  });

  it('S-13 validation happens only after service auth (unsigned malformed body is 404, signed is 400)', async () => {
    expect((await request(t.server).post(LOGIN).send({ email: 'not-an-email' })).status).toBe(404);
    const signed = await c.send('POST', LOGIN, { body: { email: 'not-an-email', password: 'x', extra: 1 } });
    expect(signed.status).toBe(400);
    expect(signed.body.error.code).toBe('VALIDATION_FAILED');
    // Staff seeding sanity for later suites.
    await seedActiveStaff(t, 'probe@synthetic.test');
  });
});
