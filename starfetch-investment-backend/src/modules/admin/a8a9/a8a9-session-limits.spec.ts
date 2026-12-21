import { ADMIN_POLICY } from '../admin.constants';
import { StaffSessionService } from '../auth/services/staff-session.service';
import { A8A9SettingsStore } from './a8a9-settings';
import { SESSION_LIMITS_CACHE_MS, SessionLimitsProvider } from './a8a9-session-limits';

/**
 * Phase A9 session limits: an approved security setting can only SHORTEN staff sessions (min with the code floors),
 * reaches sessions within ≤ 30 s (cache), is invalidated when a security version executes, and every failure falls back
 * to the floors (fail safe = never longer).
 */
class Clock {
  t = Date.parse('2026-12-20T10:00:00Z');
  now() {
    return new Date(this.t);
  }
}

function store(opts: { enabled?: boolean; row?: { idleTimeoutMinutes: number; absoluteTimeoutHours: number } | null; fail?: boolean } = {}) {
  const calls = { n: 0 };
  const prisma = {
    adminSettingVersion: {
      findFirst: async () => {
        calls.n += 1;
        if (opts.fail) throw new Error('db down');
        if (!opts.row) return null;
        return { versionNo: 1, settings: { schemaVersion: 1, ...opts.row }, approvalRequestId: '00000000-0000-4000-8000-000000000001', createdAt: new Date() };
      },
    },
  };
  const config = { a8a9Enabled: (f: string) => f === 'SETTINGS' && opts.enabled !== false };
  const clock = new Clock();
  const s = new A8A9SettingsStore(prisma as never, config as never, clock as never);
  return { s, clock, calls, opts };
}

const FLOORS = { idleSeconds: 15 * 60, absoluteSeconds: 8 * 3600 };

describe('A9 settings → session limits (A8A9SettingsStore.limits)', () => {
  it('feature off → the code floors, without reading the database', async () => {
    const { s, calls } = store({ enabled: false, row: { idleTimeoutMinutes: 5, absoluteTimeoutHours: 1 } });
    expect(await s.limits()).toEqual(FLOORS);
    expect(calls.n).toBe(0);
  });

  it('no approved version (v0 defaults) → the floors', async () => {
    expect(await store({ row: null }).s.limits()).toEqual(FLOORS);
  });

  it('an approved tighter setting applies (seconds)', async () => {
    expect(await store({ row: { idleTimeoutMinutes: 10, absoluteTimeoutHours: 4 } }).s.limits()).toEqual({ idleSeconds: 600, absoluteSeconds: 4 * 3600 });
  });

  it('a corrupt row above the floor or below the bound is clamped (never longer than the floor, never below the minimum)', async () => {
    expect(await store({ row: { idleTimeoutMinutes: 999, absoluteTimeoutHours: 99 } }).s.limits()).toEqual(FLOORS);
    expect(await store({ row: { idleTimeoutMinutes: 1, absoluteTimeoutHours: 0 } }).s.limits()).toEqual({ idleSeconds: 5 * 60, absoluteSeconds: 3600 });
  });

  it('a read failure → the floors', async () => {
    expect(await store({ fail: true }).s.limits()).toEqual(FLOORS);
  });

  it(`cached for < ${SESSION_LIMITS_CACHE_MS} ms, re-read after the window, and invalidate() forces a re-read`, async () => {
    const h = store({ row: { idleTimeoutMinutes: 10, absoluteTimeoutHours: 4 } });
    await h.s.limits();
    h.opts.row = { idleTimeoutMinutes: 6, absoluteTimeoutHours: 2 };
    h.clock.t += SESSION_LIMITS_CACHE_MS - 1;
    expect((await h.s.limits()).idleSeconds).toBe(600);
    expect(h.calls.n).toBe(1);
    h.clock.t += 1;
    expect((await h.s.limits()).idleSeconds).toBe(360);
    expect(h.calls.n).toBe(2);
    h.opts.row = { idleTimeoutMinutes: 5, absoluteTimeoutHours: 1 };
    h.s.invalidate();
    expect(await h.s.limits()).toEqual({ idleSeconds: 300, absoluteSeconds: 3600 });
    expect(h.calls.n).toBe(3);
  });
});

describe('StaffSessionService limits = min(code floor, provider)', () => {
  const svc = (p?: SessionLimitsProvider) => new StaffSessionService(null as never, null as never, null as never, new Clock() as never, null as never, p);
  const limits = (s: StaffSessionService) => (s as unknown as { limits(): Promise<{ idleSeconds: number; absoluteSeconds: number }> }).limits();
  const floors = { idleSeconds: ADMIN_POLICY.sessionIdleSeconds, absoluteSeconds: ADMIN_POLICY.sessionAbsoluteSeconds };

  it('no provider bound → the floors', async () => {
    expect(await limits(svc())).toEqual(floors);
  });
  it('a shorter provider value wins', async () => {
    expect(await limits(svc({ limits: async () => ({ idleSeconds: 300, absoluteSeconds: 3600 }) }))).toEqual({ idleSeconds: 300, absoluteSeconds: 3600 });
  });
  it('a longer provider value can never extend a session', async () => {
    expect(await limits(svc({ limits: async () => ({ idleSeconds: 99_999, absoluteSeconds: 999_999 }) }))).toEqual(floors);
  });
  it('a provider error → the floors', async () => {
    expect(
      await limits(
        svc({
          limits: async () => {
            throw new Error('boom');
          },
        }),
      ),
    ).toEqual(floors);
  });
});
