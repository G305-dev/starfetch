import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import request from 'supertest';
import { StaffMfaService } from '../../src/modules/admin/auth/services/staff-mfa.service';
import { ADMIN_COOKIES } from '../../src/modules/admin/admin.constants';
import {
  AdminTestApp,
  cleanAdminTables,
  createAdminTestApp,
  drainAdminBackground,
  makeAdminEnv,
  seedActiveStaff,
  setCookies,
  SignedAdminClient,
} from '../utils/admin-test-kit';

/**
 * Hardening T10 (H-12) — account-enumeration timing study for POST /auth/login and POST /auth/password/reset/request.
 *
 * NOT part of the regular e2e run (the e2e testRegex is `.e2e-spec.ts$`). Run explicitly:
 *   npx jest --config ./test/jest-e2e.json --runInBand --testRegex 'timing\.study\.ts$' test/studies/admin-a1-timing.study.ts
 * Options: ADMIN_TIMING_ROUNDS_LOGIN (40), ADMIN_TIMING_ROUNDS_RESET (60), ADMIN_TIMING_MAILER_DELAY_MS (0),
 *          ADMIN_TIMING_OUT=<file.json> (raw summary).
 *
 * Method: real app, real PostgreSQL, production Argon2id, in-process HTTP with signed requests (no network jitter, so
 * differences are measured MORE sharply than a remote attacker could). Categories are interleaved in a fresh random
 * order every round after a warm-up; the rate-limit store is cleared before each request so throttling never shapes
 * the result; lock-out state is reset outside the timed window. Statistic: median difference to the unknown-email
 * baseline with a bootstrap 95% CI (2,000 resamples). "Distinguishable" = the CI excludes 0 AND |Δ| exceeds 10% of the
 * baseline median (reset: max(1 ms, 10%)). The harness asserts that no category is distinguishable.
 */
const A = '/api/v1/admin/auth';
const ROUNDS_LOGIN = Number(process.env.ADMIN_TIMING_ROUNDS_LOGIN ?? 40);
const ROUNDS_RESET = Number(process.env.ADMIN_TIMING_ROUNDS_RESET ?? 60);
const MAILER_DELAY_MS = Number(process.env.ADMIN_TIMING_MAILER_DELAY_MS ?? 0);
const WARMUP = 3;
const RESAMPLES = 2000;

interface Row {
  category: string;
  n: number;
  statuses: string;
  p10: number;
  median: number;
  p90: number;
  dMedian: number;
  ci95: [number, number];
  distinguishable: boolean;
}

const round2 = (x: number) => Math.round(x * 100) / 100;
function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
const median = (xs: number[]) => quantile([...xs].sort((a, b) => a - b), 0.5);

/** Deterministic PRNG (mulberry32) so a re-run with the same samples gives the same CI. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapCi(base: number[], other: number[], rnd: () => number): [number, number] {
  const diffs: number[] = [];
  const pick = (xs: number[]) => xs[Math.floor(rnd() * xs.length)];
  for (let i = 0; i < RESAMPLES; i += 1) {
    const b = Array.from({ length: base.length }, () => pick(base));
    const o = Array.from({ length: other.length }, () => pick(other));
    diffs.push(median(o) - median(b));
  }
  diffs.sort((x, y) => x - y);
  return [quantile(diffs, 0.025), quantile(diffs, 0.975)];
}

function summarise(samples: Map<string, { ms: number[]; statuses: Set<number> }>, baseline: string, minAbsMs: number): Row[] {
  const rnd = prng(0x5f3759df);
  const base = samples.get(baseline)!.ms;
  const baseMedian = median(base);
  const threshold = Math.max(minAbsMs, 0.1 * baseMedian);
  return [...samples.entries()].map(([category, s]) => {
    const sorted = [...s.ms].sort((a, b) => a - b);
    const d = median(s.ms) - baseMedian;
    const ci = category === baseline ? ([0, 0] as [number, number]) : bootstrapCi(base, s.ms, rnd);
    const excludesZero = ci[0] > 0 || ci[1] < 0;
    return {
      category,
      n: s.ms.length,
      statuses: [...s.statuses].sort().join(','),
      p10: round2(quantile(sorted, 0.1)),
      median: round2(quantile(sorted, 0.5)),
      p90: round2(quantile(sorted, 0.9)),
      dMedian: round2(d),
      ci95: [round2(ci[0]), round2(ci[1])],
      distinguishable: category !== baseline && excludesZero && Math.abs(d) > threshold,
    };
  });
}

function shuffled<T>(xs: T[]): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

async function timed(make: () => request.Test): Promise<{ ms: number; status: number }> {
  const r = make();
  const t0 = performance.now();
  const res = await r;
  return { ms: performance.now() - t0, status: res.status };
}

describe('Admin A1 timing study (H-12) — not part of the regular e2e run', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  const out: Record<string, unknown> = {};

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv());
    c = new SignedAdminClient(t);
    await cleanAdminTables(t.prisma);
    if (MAILER_DELAY_MS > 0) {
      const send = t.staffMailer.sendPasswordReset.bind(t.staffMailer);
      t.staffMailer.sendPasswordReset = async (input) => {
        await new Promise((r) => setTimeout(r, MAILER_DELAY_MS));
        return send(input);
      };
    }
  });
  afterAll(async () => {
    if (process.env.ADMIN_TIMING_OUT) writeFileSync(process.env.ADMIN_TIMING_OUT, JSON.stringify(out, null, 2) + '\n');
    await drainAdminBackground(t);
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  it('login: no account state is distinguishable from an unknown email', async () => {
    const seed = (label: string) => seedActiveStaff(t, `timing-${label}@synthetic.test`);
    const active = await seed('active');
    const suspended = await seed('suspended');
    const locked = await seed('locked');
    const invited = await seed('invited');
    const restricted = await seed('restricted');
    await t.prisma.staffAccount.update({ where: { id: suspended.staffId }, data: { status: 'SUSPENDED', suspendedAt: t.clock.now() } });
    await t.prisma.staffAccount.update({ where: { id: invited.staffId }, data: { status: 'INVITED', passwordHash: null } });
    // Restricted through the real recovery path (H-07), so the state is exactly what production produces.
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, restricted.staffId, t.clock.now()));
    const pw = await c.send('POST', `${A}/login`, { body: { email: restricted.email, password: restricted.password } }).expect(200);
    const ck = setCookies(pw);
    const rec = await c.send('POST', `${A}/mfa/recovery`, {
      challenge: ck.get(ADMIN_COOKIES.challenge)!,
      csrf: ck.get(ADMIN_COOKIES.csrf)!,
      body: { code: codes[0] },
    });
    expect(rec.body.error?.code).toBe('RECOVERY_SECURITY_REVIEW_REQUIRED');

    const wrong = 'definitely-not-the-password-1';
    const login = (email: string, password: string) => () => c.send('POST', `${A}/login`, { body: { email, password } });
    const categories: Array<[string, () => request.Test]> = [
      ['unknown-email', login('nobody-timing@synthetic.test', wrong)],
      ['active-wrong-password', login(active.email, wrong)],
      ['suspended-correct-password', login(suspended.email, suspended.password)],
      ['locked-correct-password', login(locked.email, locked.password)],
      ['invited-no-password', login(invited.email, wrong)],
      ['restricted-wrong-password', login(restricted.email, wrong)],
    ];
    const resetLockout = async () => {
      await t.prisma.staffAccount.updateMany({ where: { id: { in: [active.staffId, restricted.staffId] } }, data: { lockedUntil: null } });
      await t.prisma.staffAccount.update({ where: { id: locked.staffId }, data: { lockedUntil: new Date(t.clock.now().getTime() + 3_600_000) } });
    };
    const samples = new Map(categories.map(([k]) => [k, { ms: [] as number[], statuses: new Set<number>() }]));
    for (let round = 0; round < WARMUP + ROUNDS_LOGIN; round += 1) {
      for (const [category, make] of shuffled(categories)) {
        await resetLockout();
        t.redis.store.clear();
        const r = await timed(make);
        if (round >= WARMUP) {
          samples.get(category)!.ms.push(r.ms);
          samples.get(category)!.statuses.add(r.status);
        }
      }
    }
    const table = summarise(samples, 'unknown-email', 0);
    out.login = { rounds: ROUNDS_LOGIN, argon2: 'argon2id m=19456 t=2 p=1', table };
    console.log(`LOGIN (${ROUNDS_LOGIN} rounds)\n${JSON.stringify(table, null, 1)}`);
    for (const row of table) expect({ category: row.category, statuses: row.statuses }).toEqual({ category: row.category, statuses: '401' });
    expect(table.filter((r) => r.distinguishable).map((r) => r.category)).toEqual([]);
  });

  it('password reset request: an ACTIVE account is not distinguishable from an unknown email', async () => {
    const active = await seedActiveStaff(t, 'timing-reset-active@synthetic.test');
    const suspended = await seedActiveStaff(t, 'timing-reset-suspended@synthetic.test');
    await t.prisma.staffAccount.update({ where: { id: suspended.staffId }, data: { status: 'SUSPENDED', suspendedAt: t.clock.now() } });
    const reset = (email: string) => () => c.send('POST', `${A}/password/reset/request`, { body: { email } });
    const categories: Array<[string, () => request.Test]> = [
      ['unknown-email', reset('nobody-reset@synthetic.test')],
      ['active', reset(active.email)],
      ['suspended', reset(suspended.email)],
    ];
    const samples = new Map(categories.map(([k]) => [k, { ms: [] as number[], statuses: new Set<number>() }]));
    t.staffMailer.outbox.length = 0;
    for (let round = 0; round < WARMUP + ROUNDS_RESET; round += 1) {
      for (const [category, make] of shuffled(categories)) {
        t.redis.store.clear();
        const r = await timed(make);
        if (round >= WARMUP) {
          samples.get(category)!.ms.push(r.ms);
          samples.get(category)!.statuses.add(r.status);
        }
      }
    }
    await drainAdminBackground(t);
    const table = summarise(samples, 'unknown-email', 1);
    const outbox = t.staffMailer.outbox.filter((m) => m.to === active.email).length;
    out.reset = { rounds: ROUNDS_RESET, mailer: MAILER_DELAY_MS > 0 ? `capturing + ${MAILER_DELAY_MS} ms` : 'capturing (instant)', table };
    out.resetOutbox = outbox;
    console.log(`RESET (${ROUNDS_RESET} rounds, mailer delay ${MAILER_DELAY_MS} ms, mails to active: ${outbox})\n${JSON.stringify(table, null, 1)}`);
    for (const row of table) expect({ category: row.category, statuses: row.statuses }).toEqual({ category: row.category, statuses: '202' });
    // Every accepted ACTIVE request still issues a mail (the fix must not trade delivery for timing).
    expect(outbox).toBe(WARMUP + ROUNDS_RESET);
    expect(table.filter((r) => r.distinguishable).map((r) => r.category)).toEqual([]);
  });
});
