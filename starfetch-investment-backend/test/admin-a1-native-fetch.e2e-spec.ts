import { randomBytes } from 'node:crypto';
import { createServer, IncomingHttpHeaders, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import {
  AdminTestApp,
  cleanAdminTables,
  createAdminTestApp,
  makeAdminEnv,
  seedActiveStaff,
  SendOptions,
  SignedAdminClient,
  totpNow,
} from './utils/admin-test-kit';

/**
 * Hardening T1 (decision H-05) — the service channel used through Node's
 * NATIVE `fetch` (undici), exactly as a server-side BFF would call it.
 * undici adds `Sec-Fetch-Mode: cors` to every request; the backend tolerates
 * one such header and nothing else. Supertest never sends it, so these tests
 * run against a real listening socket. [REAL-PG]
 */
const LOGIN = '/api/v1/admin/auth/login';

function cookiesOf(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const h of res.headers.getSetCookie()) {
    const [pair] = h.split(';');
    const eq = pair.indexOf('=');
    out.set(pair.slice(0, eq).trim(), decodeURIComponent(pair.slice(eq + 1).trim()));
  }
  return out;
}

describe('Admin A1 hardening — native fetch transport (N-00 … N-03)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let base: string;

  const nativeSend = async (method: 'GET' | 'POST', path: string, o: SendOptions = {}, mutate?: (h: Record<string, string>) => void) => {
    const { headers, payload } = c.headers(method, path, o);
    mutate?.(headers);
    return fetch(base + path, { method, headers, body: payload || undefined, redirect: 'manual' });
  };

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv());
    c = new SignedAdminClient(t);
    await new Promise<void>((resolve) => (t.server as Server).listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${((t.server as Server).address() as AddressInfo).port}`;
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
  });
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  it('N-00 native fetch really sends exactly one `Sec-Fetch-Mode: cors` (the reason for the tolerance)', async () => {
    let seen: { headers: IncomingHttpHeaders; raw: string[] } | undefined;
    const echo = createServer((req, res) => {
      seen = { headers: req.headers, raw: req.rawHeaders };
      res.end('ok');
    });
    await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
    try {
      await (await fetch(`http://127.0.0.1:${(echo.address() as AddressInfo).port}/`, { method: 'POST', body: '{}' })).text();
    } finally {
      await new Promise((resolve) => echo.close(resolve));
    }
    expect(seen?.headers['sec-fetch-mode']).toBe('cors');
    expect(seen?.raw.filter((_, i) => i % 2 === 0 && seen!.raw[i].toLowerCase() === 'sec-fetch-mode')).toHaveLength(1);
    // None of the rejected browser headers are added by the runtime.
    for (const h of ['origin', 'referer', 'authorization', 'sec-fetch-site', 'sec-fetch-dest', 'sec-fetch-user']) expect(seen?.headers[h]).toBeUndefined();
  });

  it('N-01 a full login → MFA → session → logout flow works over native fetch', async () => {
    const s = await seedActiveStaff(t, 'native.fetch@synthetic.test', ['AUDITOR']);
    t.clock.nextTotpStep();
    const login = await nativeSend('POST', LOGIN, { body: { email: s.email, password: s.password } });
    expect(login.status).toBe(200);
    const lc = cookiesOf(login);
    const verify = await nativeSend('POST', '/api/v1/admin/auth/mfa/verify', {
      challenge: lc.get(ADMIN_COOKIES.challenge)!,
      csrf: lc.get(ADMIN_COOKIES.csrf)!,
      body: { method: 'totp', code: totpNow(s.totpSecret, t.clock) },
    });
    expect(verify.status).toBe(200);
    const vc = cookiesOf(verify);
    const session = vc.get(ADMIN_COOKIES.session)!;
    const csrf = vc.get(ADMIN_COOKIES.csrf)!;
    const me = await nativeSend('GET', '/api/v1/admin/auth/session', { session });
    expect(me.status).toBe(200);
    expect(((await me.json()) as { data: { staffId: string } }).data.staffId).toBe(s.staffId);
    const out = await nativeSend('POST', '/api/v1/admin/auth/logout', { session, csrf });
    expect(out.status).toBeLessThan(300);
    expect((await nativeSend('GET', '/api/v1/admin/auth/session', { session })).status).toBe(401);
  });

  it('N-02 unsigned, wrong-key and replayed requests are still the unknown-route 404 over native fetch', async () => {
    const body = JSON.stringify({ email: 'nobody@synthetic.test', password: 'x' });
    const unsigned = await fetch(base + LOGIN, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    expect(unsigned.status).toBe(404);
    expect(((await unsigned.json()) as { error: { code: string } }).error.code).toBe('NOT_FOUND');
    expect((await nativeSend('POST', LOGIN, { body: { email: 'nobody@synthetic.test', password: 'x' }, key: randomBytes(32) })).status).toBe(404);
    const nonce = randomBytes(18).toString('base64url');
    expect((await nativeSend('POST', LOGIN, { body: { email: 'nobody@synthetic.test', password: 'x' }, nonce })).status).toBe(401);
    expect((await nativeSend('POST', LOGIN, { body: { email: 'nobody@synthetic.test', password: 'x' }, nonce })).status).toBe(404);
  });

  it('N-03 forwarded browser headers and CSRF protections are unaffected by the tolerance', async () => {
    const body = { email: 'nobody@synthetic.test', password: 'x' };
    for (const extra of [{ Origin: 'https://admin.synthetic.test' }, { Referer: 'https://admin.synthetic.test/' }, { 'Sec-Fetch-Site': 'same-origin' }, { Authorization: 'Bearer x' }]) {
      expect((await nativeSend('POST', LOGIN, { body }, (h) => Object.assign(h, extra))).status).toBe(404);
    }
    // undici OVERWRITES a caller-supplied Sec-Fetch-Mode with `cors` (verified here), so a forwarded browser
    // value never reaches the backend through native fetch; other values over raw sockets are covered by S-08.
    expect((await nativeSend('POST', LOGIN, { body }, (h) => (h['Sec-Fetch-Mode'] = 'navigate'))).status).toBe(401);
    // X-Forwarded-For never replaces the signed client IP: rate limiting/auditing still use the signed value.
    expect((await nativeSend('POST', LOGIN, { body }, (h) => (h['X-Forwarded-For'] = '198.51.100.77'))).status).toBe(401);

    const s = await seedActiveStaff(t, 'native.csrf@synthetic.test', ['AUDITOR']);
    t.clock.nextTotpStep();
    const lc = cookiesOf(await nativeSend('POST', LOGIN, { body: { email: s.email, password: s.password } }));
    const verify = await nativeSend('POST', '/api/v1/admin/auth/mfa/verify', {
      challenge: lc.get(ADMIN_COOKIES.challenge)!,
      body: { method: 'totp', code: totpNow(s.totpSecret, t.clock) },
    });
    expect(verify.status).toBe(403);
    expect(((await verify.json()) as { error: { code: string } }).error.code).toBe('CSRF_REJECTED');
  });
});
