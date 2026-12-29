import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { STEP_UP_OPERATIONS } from '../src/modules/admin/auth/services/staff-mfa-management.service';
import { StaffMfaService } from '../src/modules/admin/auth/services/staff-mfa.service';
import { AdminCliError, approveSuperAdminDefinition, bootstrapSuperAdmins, emergencySuspend } from '../src/modules/admin/cli/admin-cli.operations';
import { mfaKeyRetirementCheck, mfaKeyUsage, mfaReencrypt } from '../src/modules/admin/cli/mfa-reencrypt.operations';
import { AdminCryptoService } from '../src/modules/admin/core/admin-crypto.service';
import { ADMIN_ADVISORY_LOCKS } from '../src/modules/admin/core/staff-locks';
import { MfaKeyring, MfaSecretCipher } from '../src/modules/admin/crypto/mfa-secret.cipher';
import { RecoveryCodeHasher } from '../src/modules/admin/crypto/recovery-code.hasher';
import { base32Decode } from '../src/modules/admin/crypto/totp';
import { ROLE_BASELINE_V1, SUPER_ADMIN_FORBIDDEN_PERMISSIONS } from '../src/modules/admin/rbac/permission-catalogue';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import {
  advisoryLockSql,
  AdminTestApp,
  approveRoleDefinitionForTest,
  cleanAdminTables,
  createAdminTestApp,
  drainAdminBackground,
  holdLock,
  lockStaffRowSql,
  loginStaff,
  makeAdminEnv,
  SeededStaff,
  seedActiveStaff,
  setCookies,
  sideClient,
  SignedAdminClient,
  start,
  totpNow,
  waitForLockWaiters,
  withTestGuardDisabled,
  testSealer,
} from './utils/admin-test-kit';

/**
 * Phase A1 HARDENING tests.
 *  K-01 … K-12  concurrency and isolation (T3/T4; decisions H-01 … H-04).
 *  R-01 … R-05  RBAC: approved, effective definitions only; one-time CLI approval; 27-key deny-list (T6, H-08).
 *  F-01, F-02   step-up target discovery: GET mfa/factors, factor version staleness (T6, H-10).
 *  M-01 … M-04  MFA key rotation tooling (T7, H-11).
 *  T-01         password-reset request answered without waiting for the staff lock; deferred issuance re-checks under it (T10, H-12).
 *
 * Every K test holds the contended lock from a separate "gate" client, starts
 * the competing operations in a fixed order, and uses a separate observer
 * client to prove through pg_locks that they are genuinely BLOCKED before the
 * gate is released. [REAL-PG]
 */
const A = '/api/v1/admin/auth';
const OP = { operatorLabel: 'Synthetic Operator', approvalReference: 'CHG-SYNTHETIC-0001', sealer: testSealer };
const IDS = [
  { email: 'sa-one@synthetic.test', displayName: 'Synthetic Super Admin One' },
  { email: 'sa-two@synthetic.test', displayName: 'Synthetic Super Admin Two' },
];
const NEW_PASSWORD = 'synthetic long passphrase 42';

describe('Admin A1 hardening (K-01 … K-12, R-01 … R-05, F-01, F-02, M-01 … M-04, T-01)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let gate: PrismaClient;
  let observer: PrismaClient;
  let hasher: RecoveryCodeHasher;
  let n = 0;
  const email = () => `hardening${(n += 1)}@synthetic.test`;
  const savedUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    // A larger application pool, so every blocked request holds a connection and is visible in pg_locks.
    process.env.DATABASE_URL = `${savedUrl}${savedUrl!.includes('?') ? '&' : '?'}connection_limit=12`;
    // T7: the app keyring also holds 'mfa-test-2' (current stays mfa-test-1), so migrated rows remain usable.
    t = await createAdminTestApp(makeAdminEnv({}, { mfaNextKey: randomBytes(32) }));
    c = new SignedAdminClient(t);
    gate = sideClient();
    observer = sideClient();
    hasher = t.app.get(AdminCryptoService).hasher;
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
    t.redis.failing = false;
  });
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await Promise.all([gate.$disconnect(), observer.$disconnect()]);
    await t.app.close();
    process.env.DATABASE_URL = savedUrl;
  });

  async function passwordStep(s: { email: string; password: string }) {
    const res = await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } }).expect(200);
    const ck = setCookies(res);
    return { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
  }
  const wrongCode = (s: SeededStaff) => totpNow(s.totpSecret, t.clock, 40);
  const liveSessions = (staffId: string) => t.prisma.staffSession.count({ where: { staffAccountId: staffId, revokedAt: null } });
  const statuses = (rs: request.Response[]) => rs.map((r) => r.status).sort();

  /** Runs the operations behind a held lock in a deterministic queue order, then releases. */
  async function race<T>(lockSql: Prisma.Sql, ops: Array<() => Promise<T>>): Promise<Array<PromiseSettledResult<T>>> {
    const held = await holdLock(gate, lockSql);
    const base = await waitForLockWaiters(observer, 0);
    const running: Array<Promise<T>> = [];
    try {
      for (const [i, op] of ops.entries()) {
        running.push(op());
        await waitForLockWaiters(observer, base + i + 1);
      }
    } finally {
      await held.release();
    }
    return Promise.allSettled(running);
  }
  const value = <T>(r: PromiseSettledResult<T>): T => {
    if (r.status !== 'fulfilled') throw r.reason;
    return r.value;
  };

  it('K-01 two MFA verifications of the same challenge race: exactly one session, the other 401', async () => {
    const s = await seedActiveStaff(t, email());
    t.clock.nextTotpStep();
    const p = await passwordStep(s);
    const code = totpNow(s.totpSecret, t.clock);
    const send = () => start(c.send('POST', `${A}/mfa/verify`, { ...p, body: { method: 'totp', code } }));
    const [a, b] = (await race(lockStaffRowSql(s.staffId), [send, send])).map(value);
    expect(statuses([a, b])).toEqual([200, 401]);
    expect(await liveSessions(s.staffId)).toBe(1);

    // A real deadlock (gate: challenge → staff; app: staff → challenge) is
    // answered 409 CONFLICT, never 500, and nothing is half-applied. The gate
    // waits with a long deadlock_timeout so the APP backend is the victim.
    // deadlock_timeout is a superuser-level parameter: a NOSUPERUSER fixture owner needs the platform administrator's
    // `GRANT SET ON PARAMETER deadlock_timeout TO <owner>` (PostgreSQL 15+; ADMIN_A2_WINDOWS_LOCAL_VERIFICATION.md §1).
    const [{ ok: canSetDeadlockTimeout }] = await gate.$queryRaw<Array<{ ok: boolean }>>`SELECT has_parameter_privilege('deadlock_timeout', 'SET') AS ok`;
    if (!canSetDeadlockTimeout) {
      throw new Error('K-01 fixture precondition: the fixture owner cannot SET deadlock_timeout. As the local platform administrator run: GRANT SET ON PARAMETER deadlock_timeout TO starfetch_test_role;');
    }
    t.clock.nextTotpStep();
    const p2 = await passwordStep(s);
    const ch2 = await t.prisma.staffAuthChallenge.findUniqueOrThrow({ where: { tokenHash: sha256Hex(p2.challenge) } });
    let gateHasChallenge!: () => void;
    let appIsBlocked!: () => void;
    const gateReady = new Promise<void>((r) => (gateHasChallenge = r));
    const appBlocked = new Promise<void>((r) => (appIsBlocked = r));
    const gateTx = gate.$transaction(
      async (tx) => {
        await tx.$executeRaw`SET LOCAL deadlock_timeout = '20s'`;
        await tx.$queryRaw`SELECT "id" FROM "staff_auth_challenges" WHERE "id" = ${ch2.id}::uuid FOR UPDATE`;
        gateHasChallenge();
        await appBlocked;
        await tx.$queryRaw(lockStaffRowSql(s.staffId));
      },
      { timeout: 60_000 },
    );
    await gateReady;
    const base = await waitForLockWaiters(observer, 0);
    const victim = start(c.send('POST', `${A}/mfa/verify`, { ...p2, body: { method: 'totp', code: totpNow(s.totpSecret, t.clock) } }));
    await waitForLockWaiters(observer, base + 1);
    appIsBlocked();
    const v = await victim;
    await gateTx;
    expect(v.status).toBe(409);
    expect(v.body.error.code).toBe('CONFLICT');
    expect(await liveSessions(s.staffId)).toBe(1);
    expect((await t.prisma.staffAuthChallenge.findUniqueOrThrow({ where: { id: ch2.id } })).consumedAt).toBeNull();
  });

  it('K-02 a new login racing an MFA verification keeps the invariants (≤ 1 live session, ≤ 1 live challenge, replacements linked)', async () => {
    const s = await seedActiveStaff(t, email());
    t.clock.nextTotpStep();
    const p = await passwordStep(s);
    const code = totpNow(s.totpSecret, t.clock);
    const [verify, login] = (
      await race(lockStaffRowSql(s.staffId), [
        () => start(c.send('POST', `${A}/mfa/verify`, { ...p, body: { method: 'totp', code } })),
        () => start(c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } })),
      ])
    ).map(value);
    expect(verify.status).toBe(200);
    expect(login.status).toBe(200);
    expect(await liveSessions(s.staffId)).toBe(1); // a password step never touches sessions (D-07b)
    expect(await t.prisma.staffAuthChallenge.count({ where: { staffAccountId: s.staffId, purpose: 'LOGIN', consumedAt: null } })).toBe(1);
    // Every REPLACED challenge names its successor.
    const replaced = await t.prisma.staffAuthChallenge.findMany({ where: { staffAccountId: s.staffId, consumedReason: 'REPLACED' } });
    for (const r of replaced) expect(r.replacedById).not.toBeNull();
  });

  it('K-03 a recovery restriction that commits first stops a queued step-up action on the old session (no codes issued to a restricted account)', async () => {
    const s = await seedActiveStaff(t, email());
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, s.staffId, t.clock.now()));
    const live = await loginStaff(t, c, s);
    const version = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).version;
    const st = await c
      .send('POST', `${A}/step-up`, {
        session: live.session,
        csrf: live.csrf,
        body: { operation: STEP_UP_OPERATIONS.regenerateRecoveryCodes, targetType: 'staff_account', targetId: s.staffId, targetVersion: version, payloadHash: sha256Hex('') },
      })
      .expect(200);
    t.clock.nextTotpStep();
    const grant = await c
      .send('POST', `${A}/step-up/verify`, { session: live.session, csrf: live.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } })
      .expect(200);
    const p = await passwordStep(s);
    const [recovery, regen] = (
      await race(lockStaffRowSql(s.staffId), [
        () => start(c.send('POST', `${A}/mfa/recovery`, { ...p, body: { code: codes[0] } })),
        () => start(c.send('POST', `${A}/mfa/recovery-codes/regenerate`, { session: live.session, csrf: live.csrf, stepUp: grant.body.data.stepUpToken })),
      ])
    ).map(value);
    expect(recovery.status).toBe(403);
    expect(recovery.body.error.code).toBe('RECOVERY_SECURITY_REVIEW_REQUIRED');
    expect(regen.status).toBe(401);
    expect(await liveSessions(s.staffId)).toBe(0);
    // The original set minus the used code — nothing was re-issued to the restricted account.
    expect(await t.prisma.staffRecoveryCode.count({ where: { staffAccountId: s.staffId, usedAt: null, invalidatedAt: null } })).toBe(codes.length - 1);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_RECOVERY_CODES_REGENERATED' } })).toBe(0);
  });

  it('K-04 a wrong code racing a challenge re-issue is CARRIED to the replacement (never lost)', async () => {
    const s = await seedActiveStaff(t, email());
    const p = await passwordStep(s);
    const [reissue, wrong] = (
      await race(lockStaffRowSql(s.staffId), [
        () => start(c.send('POST', `${A}/mfa/challenge`, { ...p })),
        () => start(c.send('POST', `${A}/mfa/verify`, { ...p, body: { method: 'totp', code: wrongCode(s) } })),
      ])
    ).map(value);
    expect(reissue.status).toBe(200);
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe('MFA_INVALID_CODE');
    expect(wrong.body.error.context.attemptsRemaining).toBe(4);
    const old = await t.prisma.staffAuthChallenge.findUniqueOrThrow({ where: { tokenHash: sha256Hex(p.challenge) } });
    expect(old.consumedReason).toBe('REPLACED');
    const successor = await t.prisma.staffAuthChallenge.findUniqueOrThrow({ where: { id: old.replacedById! } });
    expect(successor.tokenHash).toBe(sha256Hex(setCookies(reissue).get(ADMIN_COOKIES.challenge)!));
    expect(successor.attempts).toBe(1);
    const ev = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_MFA_CODE_REJECTED' } });
    expect(ev.targetId).toBe(successor.id);
    expect(ev.details).toMatchObject({ carriedFromChallengeId: old.id });
  });

  it('K-05 a re-issue queued behind a wrong code carries the COMMITTED count (not the stale one it read first)', async () => {
    const s = await seedActiveStaff(t, email());
    const p = await passwordStep(s);
    const [wrong, reissue] = (
      await race(lockStaffRowSql(s.staffId), [
        () => start(c.send('POST', `${A}/mfa/verify`, { ...p, body: { method: 'totp', code: wrongCode(s) } })),
        () => start(c.send('POST', `${A}/mfa/challenge`, { ...p })),
      ])
    ).map(value);
    expect(wrong.status).toBe(401);
    expect(reissue.status).toBe(200);
    expect(reissue.body.data.attemptsRemaining).toBe(4);
    const successor = await t.prisma.staffAuthChallenge.findUniqueOrThrow({ where: { tokenHash: sha256Hex(setCookies(reissue).get(ADMIN_COOKIES.challenge)!) } });
    expect(successor.attempts).toBe(1);
    const ev = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_MFA_CHALLENGE_REISSUED' } });
    expect(ev.details).toMatchObject({ attemptsCarried: 1 });
  });

  it('K-06 concurrent wrong reset codes are all counted under the staff lock; the 5th revokes the token', async () => {
    const s = await seedActiveStaff(t, email());
    const before = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } });
    const resetToken = randomBytes(32).toString('base64url');
    const reset = await t.fx.staffPasswordReset.create({
      data: { staffAccountId: s.staffId, tokenHash: sha256Hex(resetToken), attempts: 2, expiresAt: new Date(t.clock.now().getTime() + 600_000), createdAt: t.clock.now() },
    });
    const send = () => start(c.send('POST', `${A}/password/reset/complete`, { body: { resetToken, newPassword: NEW_PASSWORD, code: wrongCode(s) } }));
    const rs = (await race(lockStaffRowSql(s.staffId), [send, send, send])).map(value);
    expect(rs.map((r) => r.status)).toEqual([401, 401, 401]);
    expect(rs.map((r) => r.body.error.context.attemptsRemaining).sort()).toEqual([0, 1, 2]);
    const row = await t.prisma.staffPasswordReset.findUniqueOrThrow({ where: { id: reset.id } });
    expect(row.attempts).toBe(5);
    expect(row.revokedAt).not.toBeNull();
    // The correct code is now useless.
    t.clock.nextTotpStep();
    const late = await c.send('POST', `${A}/password/reset/complete`, { body: { resetToken, newPassword: NEW_PASSWORD, code: totpNow(s.totpSecret, t.clock) } });
    expect(late.status).toBeGreaterThanOrEqual(400);
    const after = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } });
    expect(after.passwordHash).toBe(before.passwordHash);
  });

  it('K-07 concurrent audit writers at READ COMMITTED queue on the chain lock and produce a contiguous, verifiable chain', async () => {
    const writers = [sideClient(), sideClient(), sideClient()];
    try {
      // async wrapper: a PrismaPromise is lazy and would not start until awaited.
      const insert = (db: PrismaClient, i: number) => async () =>
        db.$executeRaw`INSERT INTO "admin_audit_events" ("id", "actorKind", "action", "outcome", "details")
                         VALUES (gen_random_uuid(), 'SYSTEM', 'K07_CONCURRENT', 'SUCCESS', ${JSON.stringify({ writer: i })}::jsonb)`;
      const results = await race(advisoryLockSql('starfetch.admin_audit_events.chain'), writers.map((w, i) => insert(w, i)));
      for (const r of results) expect(r.status).toBe('fulfilled');
      // And a burst without the gate.
      await Promise.all(Array.from({ length: 12 }, (_, i) => insert(writers[i % 3], 100 + i)()));
      const seqs = (await t.prisma.adminAuditEvent.findMany({ select: { sequence: true }, orderBy: { sequence: 'asc' } })).map((r) => Number(r.sequence));
      expect(seqs.length).toBe(15);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => seqs[0] + i));
      const broken = await t.prisma.$queryRaw<Array<{ b: bigint | null }>>`SELECT admin_audit_chain_first_break() AS b`;
      expect(broken[0].b).toBeNull();
    } finally {
      await Promise.all(writers.map((w) => w.$disconnect()));
    }
  });

  it('K-08 suspending the last two Super Admins concurrently without acknowledgement: exactly one succeeds (id-ordered locks, no 40001)', async () => {
    const one = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const two = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sessions = new Map([
      [one.staffId, await loginStaff(t, c, one)],
      [two.staffId, await loginStaff(t, c, two)],
    ]);
    const dbs = [sideClient(), sideClient()];
    try {
      const suspend = (db: PrismaClient, who: SeededStaff) => () =>
        emergencySuspend(db, { email: who.email, reason: 'synthetic K-08', ...OP, acknowledgeLastSuperAdmin: false, now: t.clock.now() });
      const firstId = [one.staffId, two.staffId].sort()[0];
      const results = await race(lockStaffRowSql(firstId), [suspend(dbs[0], one), suspend(dbs[1], two)]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(ok).toHaveLength(1);
      expect(failed).toHaveLength(1);
      expect(failed[0].reason).toBeInstanceOf(AdminCliError);
      expect((failed[0].reason as AdminCliError).code).toBe('LAST_SUPER_ADMIN');
      expect(await t.prisma.staffAccount.count({ where: { id: { in: [one.staffId, two.staffId] }, status: 'ACTIVE' } })).toBe(1);
      // The suspended account's former session can no longer reach step-up or MFA management (401).
      const suspended = await t.prisma.staffAccount.findFirstOrThrow({ where: { id: { in: [one.staffId, two.staffId] }, status: 'SUSPENDED' } });
      const old = sessions.get(suspended.id)!;
      const stepUp = await c.send('POST', `${A}/step-up`, {
        session: old.session,
        csrf: old.csrf,
        body: { operation: STEP_UP_OPERATIONS.rotateTotp, targetType: 'staff_account', targetId: suspended.id, targetVersion: suspended.version, payloadHash: sha256Hex('') },
      });
      expect(stepUp.status).toBe(401);
      expect((await c.send('POST', `${A}/mfa/recovery-codes/regenerate`, { session: old.session, csrf: old.csrf, stepUp: 'x'.repeat(43) })).status).toBe(401);
    } finally {
      await Promise.all(dbs.map((d) => d.$disconnect()));
    }
  });

  it('K-09 two concurrent bootstraps wait on the advisory lock: exactly one succeeds, the other BOOTSTRAP_CLOSED', async () => {
    const dbs = [sideClient(), sideClient()];
    try {
      const run = (db: PrismaClient) => () => bootstrapSuperAdmins(db, hasher, { ...OP, identities: IDS, now: t.clock.now() });
      const results = await race(advisoryLockSql(ADMIN_ADVISORY_LOCKS.bootstrap), [run(dbs[0]), run(dbs[1])]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(failed).toHaveLength(1);
      expect((failed[0].reason as AdminCliError).code).toBe('BOOTSTRAP_CLOSED');
      expect(await t.prisma.staffAccount.count()).toBe(2);
      expect(await t.prisma.adminBootstrapState.count()).toBe(1);

      // Both bootstrap identities confirm enrolment concurrently: each confirmation
      // waits on the same advisory lock, so the second always sees the first and
      // the bootstrap completes exactly once.
      const { staff } = value(results.find((r) => r.status === 'fulfilled')!);
      const pending: Array<{ ch: { challenge: string; csrf: string }; enrolmentId: string; secret: Buffer }> = [];
      for (const who of staff) {
        await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: who.invitation.invitationToken, password: NEW_PASSWORD } }).expect(200);
        const ch = await passwordStep({ email: who.email, password: NEW_PASSWORD });
        const enrol = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: who.invitation.enrolmentPin } }).expect(200);
        pending.push({ ch, enrolmentId: enrol.body.data.enrolmentId as string, secret: base32Decode(new URL(enrol.body.data.otpauthUri).searchParams.get('secret')!) });
      }
      t.clock.nextTotpStep();
      const confirms = (
        await race(
          advisoryLockSql(ADMIN_ADVISORY_LOCKS.bootstrap),
          pending.map((x) => () => start(c.send('POST', `${A}/mfa/enrol/confirm`, { ...x.ch, body: { enrolmentId: x.enrolmentId, code: totpNow(x.secret, t.clock) } }))),
        )
      ).map(value);
      expect(confirms.map((r) => r.status)).toEqual([200, 200]);
      expect((await t.prisma.adminBootstrapState.findUniqueOrThrow({ where: { id: 1 } })).status).toBe('COMPLETED');
      expect(await t.prisma.staffRoleAssignment.count({ where: { roleKey: 'SUPER_ADMIN', status: 'ACTIVE' } })).toBe(2);
      expect(await t.prisma.adminAuditEvent.count({ where: { action: { contains: 'BOOTSTRAP_COMPLETED' } } })).toBe(1);
    } finally {
      await Promise.all(dbs.map((d) => d.$disconnect()));
    }
  });

  it('K-10 one step-up grant presented twice concurrently: exactly one action, version bumped once', async () => {
    const s = await seedActiveStaff(t, email());
    const live = await loginStaff(t, c, s);
    const version = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).version;
    const st = await c
      .send('POST', `${A}/step-up`, {
        session: live.session,
        csrf: live.csrf,
        body: { operation: STEP_UP_OPERATIONS.regenerateRecoveryCodes, targetType: 'staff_account', targetId: s.staffId, targetVersion: version, payloadHash: sha256Hex('') },
      })
      .expect(200);
    t.clock.nextTotpStep();
    const g = await c
      .send('POST', `${A}/step-up/verify`, { session: live.session, csrf: live.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } })
      .expect(200);
    const regen = () => start(c.send('POST', `${A}/mfa/recovery-codes/regenerate`, { session: live.session, csrf: live.csrf, stepUp: g.body.data.stepUpToken }));
    const rs = (await race(lockStaffRowSql(s.staffId), [regen, regen])).map(value);
    expect(rs[0].status).toBe(200);
    expect(rs[1].status).toBeGreaterThanOrEqual(403);
    expect(rs[1].status).toBeLessThan(500);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).version).toBe(version + 1);
    expect(await t.prisma.staffRecoveryCode.count({ where: { staffAccountId: s.staffId, usedAt: null, invalidatedAt: null } })).toBe(10);
  });

  it('K-11 wrong enrolment PINs queued ahead of the correct PIN revoke the invitation; the correct PIN then creates nothing', async () => {
    const { staff } = await bootstrapSuperAdmins(t.prisma, hasher, { ...OP, identities: IDS, now: t.clock.now() });
    const one = staff[0];
    await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: one.invitation.invitationToken, password: NEW_PASSWORD } }).expect(200);
    const ch = await passwordStep({ email: one.email, password: NEW_PASSWORD });
    const wrongPin = one.invitation.enrolmentPin === '00000000' ? '11111111' : '00000000';
    const enrol = (pin: string) => () => start(c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: pin } }));
    for (let i = 0; i < 2; i += 1) expect((await enrol(wrongPin)()).status).toBe(403);
    const rs = (await race(lockStaffRowSql(one.staffId), [enrol(wrongPin), enrol(wrongPin), enrol(wrongPin), enrol(one.invitation.enrolmentPin)])).map(value);
    expect(rs.slice(0, 3).map((r) => r.status)).toEqual([403, 403, 403]);
    expect(rs.slice(0, 3).map((r) => r.body.error.context.attemptsRemaining).sort()).toEqual([0, 1, 2]);
    expect(rs[3].status).toBe(401);
    expect(JSON.stringify(rs[3].body)).not.toContain('otpauth');
    const inv = await t.prisma.staffInvitation.findUniqueOrThrow({ where: { id: one.invitation.invitationId } });
    expect(inv.pinAttempts).toBe(5);
    expect(inv.revokeReason).toBe('PIN_ATTEMPTS_EXCEEDED');
    expect(await t.prisma.staffMfaFactor.count({ where: { staffAccountId: one.staffId } })).toBe(0);
  });

  it('K-12 the audit chain refuses REPEATABLE READ and SERIALIZABLE writers (0A000); admin code never sets an isolation level', async () => {
    const insert = Prisma.sql`INSERT INTO "admin_audit_events" ("id", "actorKind", "action", "outcome") VALUES (gen_random_uuid(), 'SYSTEM', 'K12', 'SUCCESS')`;
    for (const isolationLevel of [Prisma.TransactionIsolationLevel.RepeatableRead, Prisma.TransactionIsolationLevel.Serializable]) {
      await expect(t.prisma.$transaction((tx) => tx.$executeRaw(insert), { isolationLevel })).rejects.toThrow(/must be written under READ COMMITTED/);
    }
    await expect(t.prisma.$transaction((tx) => tx.$executeRaw(insert), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })).resolves.toBe(1);
    await expect(t.prisma.$executeRaw(insert)).resolves.toBe(1);
    // Static guard: no admin source passes an isolation level (H-01).
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('.spec.ts') && /isolationLevel|TransactionIsolationLevel/.test(readFileSync(p, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''))) offenders.push(p);
      }
    };
    walk(join(__dirname, '../src/modules/admin'));
    walk(join(__dirname, '../src/admin-cli'));
    expect(offenders).toEqual([]);
  });

  // ── RBAC (T6, H-08) ──────────────────────────────────────────────────────

  const getSession = (live: { session: string }) => c.send('GET', `${A}/session`, { session: live.session, activity: 'navigation' });
  const refused = async (p: Promise<unknown>, re: RegExp) => {
    const e = await p.then(
      () => null,
      (err: unknown) => err,
    );
    expect(e).not.toBeNull();
    expect(String((e as Error).message)).toMatch(re);
  };

  it('R-01 the seeded baselines confer NOTHING (no fallback); the one-time CLI approval makes exactly the reviewed 36 Super Admin keys effective on the next request', async () => {
    const sa = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const auditor = await seedActiveStaff(t, email(), ['AUDITOR']);
    const live = await loginStaff(t, c, sa);
    expect(live.body.data).toMatchObject({ roles: ['SUPER_ADMIN'], permissions: [] });
    const r = await approveSuperAdminDefinition(t.prisma, { ...OP, now: t.clock.now() });
    expect(r).toMatchObject({ version: 2, baselineVersion: 1, permissionCount: 36 });
    const after = await getSession(live).expect(200);
    expect(after.body.data.permissions).toEqual([...ROLE_BASELINE_V1.SUPER_ADMIN].sort());
    for (const k of SUPER_ADMIN_FORBIDDEN_PERMISSIONS) expect(after.body.data.permissions).not.toContain(k);
    // Other roles are unaffected: still nothing without their own approved definition.
    expect((await loginStaff(t, c, auditor)).body.data).toMatchObject({ roles: ['AUDITOR'], permissions: [] });
    // Linkage + audit.
    const def = await t.prisma.staffRoleDefinition.findUniqueOrThrow({ where: { id: r.definitionId }, include: { approval: true } });
    expect(def).toMatchObject({ roleKey: 'SUPER_ADMIN', status: 'APPROVED', approvalId: r.approvalId });
    expect(def.approval).toMatchObject({ kind: 'BOOTSTRAP_SUPER_ADMIN_DEFINITION', roleKey: 'SUPER_ADMIN', approvalReference: OP.approvalReference, operatorLabel: OP.operatorLabel });
    const ev = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_ROLE_DEFINITION_BOOTSTRAP_APPROVED' } });
    expect(ev).toMatchObject({ actorKind: 'CLI', targetId: r.definitionId, reasonCode: 'H-08' });
    expect(ev.details).toMatchObject({ role: 'SUPER_ADMIN', version: 2, baselineVersion: 1, permissionCount: 36 });
  });

  it('R-02 the CLI approval runs exactly once: two concurrent runs serialise on the advisory lock (one ALREADY_APPROVED); later runs and a second bootstrap approval row are refused', async () => {
    const dbs = [sideClient(), sideClient()];
    try {
      const run = (db: PrismaClient) => () => approveSuperAdminDefinition(db, { ...OP, now: t.clock.now() });
      const results = await race(advisoryLockSql(ADMIN_ADVISORY_LOCKS.roleDefinitions), [run(dbs[0]), run(dbs[1])]);
      expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
      const failed = results.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
      expect((failed[0].reason as AdminCliError).code).toBe('ALREADY_APPROVED');
    } finally {
      await Promise.all(dbs.map((d) => d.$disconnect()));
    }
    await expect(approveSuperAdminDefinition(t.prisma, { ...OP, now: t.clock.now() })).rejects.toMatchObject({ code: 'ALREADY_APPROVED' });
    expect(await t.prisma.staffRoleApproval.count({ where: { kind: 'BOOTSTRAP_SUPER_ADMIN_DEFINITION' } })).toBe(1);
    expect(await t.prisma.staffRoleDefinition.count({ where: { roleKey: 'SUPER_ADMIN', status: 'APPROVED' } })).toBe(1);
    // DB backstop: the partial unique index allows one bootstrap approval, ever.
    await refused(
      t.fx.staffRoleApproval.create({ data: { kind: 'BOOTSTRAP_SUPER_ADMIN_DEFINITION', roleKey: 'SUPER_ADMIN', approvalReference: 'CHG-SECOND', operatorLabel: 'Someone Else', approvedAt: t.clock.now() } }),
      /Unique constraint/,
    );
    // Approvals are insert-only.
    for (const sql of [`UPDATE "staff_role_approvals" SET "approvalReference" = 'CHG-EDITED'`, `DELETE FROM "staff_role_approvals"`, `TRUNCATE "staff_role_approvals" CASCADE`]) {
      await refused(t.prisma.$executeRawUnsafe(sql), /./);
    }
    expect(await t.prisma.staffRoleApproval.count()).toBe(1);
  });

  it('R-03 none of the 27 forbidden keys can ever be in an APPROVED Super Admin definition (DB trigger, every key); the CLI refuses a contaminated baseline and writes nothing', async () => {
    const base = [...ROLE_BASELINE_V1.SUPER_ADMIN];
    for (const k of SUPER_ADMIN_FORBIDDEN_PERMISSIONS) {
      await refused(
        t.fx.$transaction(async (tx) => {
          // A2: synthetic approval (request-mirror guard bypassed in this rolled-back transaction only).
          await tx.$executeRawUnsafe(`ALTER TABLE "staff_role_approvals" DISABLE TRIGGER "staff_role_approvals_a2_guard"`);
          const ap = await tx.staffRoleApproval.create({
            data: { kind: 'A2_MAKER_CHECKER', roleKey: 'SUPER_ADMIN', approvalReference: 'CHG-R03', makerStaffId: randomUUID(), checkerStaffId: randomUUID(), approvalRequestId: randomUUID(), approvedAt: t.clock.now() },
          });
          await tx.staffRoleDefinition.create({
            data: { roleKey: 'SUPER_ADMIN', version: 50, permissions: [...base, k], status: 'APPROVED', approvalId: ap.id, effectiveAt: t.clock.now() },
          });
        }),
        new RegExp(`forbidden permission ${k.replace(/[.]/g, '\\.')}`),
      );
    }
    // The deny-list is Super Admin specific: e.g. a FINANCE definition may hold finance.approve.
    await expect(approveRoleDefinitionForTest(t.prisma, 'FINANCE', { now: t.clock.now(), permissions: ['finance.read', 'finance.approve'] })).resolves.toBeDefined();
    // A contaminated newer baseline: the CLI refuses and nothing is written.
    await t.prisma.staffRoleDefinition.create({ data: { roleKey: 'SUPER_ADMIN', version: 2, permissions: [...base, 'investments.approve'], status: 'UNAPPROVED_BASELINE' } });
    await expect(approveSuperAdminDefinition(t.prisma, { ...OP, now: t.clock.now() })).rejects.toMatchObject({ code: 'FORBIDDEN_PERMISSION' });
    expect(await t.prisma.staffRoleApproval.count({ where: { roleKey: 'SUPER_ADMIN' } })).toBe(0);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_ROLE_DEFINITION_BOOTSTRAP_APPROVED' } })).toBe(0);
  });

  it('R-04 an approval must belong to the same role; only APPROVED rows may carry one; a not-yet-effective definition confers nothing until its time', async () => {
    const ap = await withTestGuardDisabled(t.prisma, 'staff_role_approvals', 'staff_role_approvals_a2_guard', (tx) =>
      tx.staffRoleApproval.create({
        data: { kind: 'A2_MAKER_CHECKER', roleKey: 'AUDITOR', approvalReference: 'CHG-R04', makerStaffId: randomUUID(), checkerStaffId: randomUUID(), approvalRequestId: randomUUID(), approvedAt: t.clock.now() },
      }),
    );
    await refused(
      t.prisma.staffRoleDefinition.create({ data: { roleKey: 'MARKETING', version: 9, permissions: ['campaigns.read'], status: 'APPROVED', approvalId: ap.id, effectiveAt: t.clock.now() } }),
      /must reference an approval record for the same role/,
    );
    await refused(
      t.prisma.staffRoleDefinition.create({ data: { roleKey: 'AUDITOR', version: 9, permissions: ['audit.read'], status: 'UNAPPROVED_BASELINE', approvalId: ap.id } }),
      /Only APPROVED role definitions may reference an approval/,
    );
    await refused(
      t.prisma.staffRoleDefinition.create({ data: { roleKey: 'AUDITOR', version: 9, permissions: ['audit.read'], status: 'APPROVED', effectiveAt: t.clock.now() } }),
      /./,
    );
    // An unbound same-actor role approval is still refused by the M32 policy trigger.
    const same = randomUUID();
    await refused(
      // Isolate the M32 policy trigger by bypassing only the earlier request-mirror guard in this owner fixture.
      withTestGuardDisabled(t.prisma, 'staff_role_approvals', 'staff_role_approvals_a2_guard', (tx) =>
        tx.staffRoleApproval.create({
          data: { kind: 'A2_MAKER_CHECKER', roleKey: 'AUDITOR', approvalReference: 'CHG-SELF', makerStaffId: same, checkerStaffId: same, approvalRequestId: randomUUID(), approvedAt: t.clock.now() },
        }),
      ),
      /A same-actor role-definition approval requires its signed Super Admin single-actor request/,
    );
    expect(await t.prisma.staffRoleApproval.count({ where: { approvalReference: 'CHG-SELF' } })).toBe(0);
    // Future effectiveAt: nothing now; the permissions appear once the clock passes it.
    const s = await seedActiveStaff(t, email(), ['AUDITOR']);
    await approveRoleDefinitionForTest(t.prisma, 'AUDITOR', { now: t.clock.now(), permissions: ['audit.read'], effectiveAt: new Date(t.clock.now().getTime() + 3_600_000) });
    expect((await loginStaff(t, c, s)).body.data.permissions).toEqual([]);
    t.clock.advance(3_601);
    expect((await loginStaff(t, c, s)).body.data.permissions).toEqual(['audit.read']);
  });

  it('R-05 the newest approved version wins; revoked or pending assignments and roles without an approved definition contribute nothing', async () => {
    const s = await seedActiveStaff(t, email(), ['AUDITOR', 'FINANCE']);
    await withTestGuardDisabled(t.prisma, 'staff_role_assignments', 'staff_role_assignments_origin_guard', (tx) =>
      tx.staffRoleAssignment.create({ data: { staffAccountId: s.staffId, roleKey: 'MARKETING', status: 'PENDING_APPROVAL', grantedApprovalId: randomUUID() } }),
    );
    await approveRoleDefinitionForTest(t.prisma, 'MARKETING', { now: t.clock.now(), permissions: ['campaigns.read'] });
    await approveRoleDefinitionForTest(t.prisma, 'AUDITOR', { now: t.clock.now(), permissions: ['audit.read'] });
    const live = await loginStaff(t, c, s);
    expect(live.body.data).toMatchObject({ roles: ['AUDITOR', 'FINANCE'], permissions: ['audit.read'] });
    await approveRoleDefinitionForTest(t.prisma, 'AUDITOR', { now: t.clock.now(), permissions: ['admin.dashboard.read', 'audit.read'] });
    expect((await getSession(live)).body.data.permissions).toEqual(['admin.dashboard.read', 'audit.read']);
    await t.prisma.staffRoleAssignment.updateMany({ where: { staffAccountId: s.staffId, roleKey: 'AUDITOR' }, data: { status: 'REVOKED', revokedAt: t.clock.now() } });
    expect((await getSession(live)).body.data).toMatchObject({ roles: ['FINANCE'], permissions: [] });
  });

  // ── Step-up target discovery (T6, H-10) ─────────────────────────────────

  async function stepUpToken(live: { session: string; csrf: string }, s: SeededStaff, operation: string, targetType: string, targetId: string, targetVersion: number) {
    const st = await c.send('POST', `${A}/step-up`, { session: live.session, csrf: live.csrf, body: { operation, targetType, targetId, targetVersion, payloadHash: sha256Hex('') } });
    expect(st.status).toBe(200);
    t.clock.nextTotpStep();
    const v = await c
      .send('POST', `${A}/step-up/verify`, { session: live.session, csrf: live.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } })
      .expect(200);
    return v.body.data.stepUpToken as string;
  }
  const listFactors = (live: { session: string }) => c.send('GET', `${A}/mfa/factors`, { session: live.session, activity: 'navigation' });

  it('F-01 GET mfa/factors lists only the caller\'s live factors with id, version and isCurrent — never secret material; session required', async () => {
    const s = await seedActiveStaff(t, email());
    const other = await seedActiveStaff(t, email());
    const live = await loginStaff(t, c, s);
    const r = await listFactors(live).expect(200);
    expect(r.body.data.factors).toHaveLength(1);
    const f = r.body.data.factors[0];
    expect(Object.keys(f).sort()).toEqual(['confirmedAt', 'createdAt', 'id', 'isCurrent', 'status', 'type', 'version']);
    expect(f).toMatchObject({ id: s.factorId, type: 'totp', status: 'ACTIVE', version: 1, isCurrent: true });
    expect(JSON.stringify(r.body)).not.toContain(other.factorId);
    const raw = JSON.stringify(r.body);
    for (const forbiddenKey of ['"secretCiphertext"', '"secretIv"', '"secretAuthTag"', '"keyVersion"', '"lastUsedStep"', '"staffAccountId"']) expect(raw).not.toContain(forbiddenKey);
    // During a rotation the PENDING factor is listed too (not current).
    const version = live.body.data.accountVersion as number;
    const token = await stepUpToken(live, s, STEP_UP_OPERATIONS.rotateTotp, 'staff_account', s.staffId, version);
    const rot = await c.send('POST', `${A}/mfa/totp/rotate`, { session: live.session, csrf: live.csrf, stepUp: token }).expect(200);
    const during = (await listFactors(live).expect(200)).body.data.factors;
    expect(during.map((x: { id: string; status: string; isCurrent: boolean }) => [x.id, x.status, x.isCurrent])).toEqual([
      [s.factorId, 'ACTIVE', true],
      [rot.body.data.enrolmentId, 'PENDING', false],
    ]);
    // Session required.
    const anon = await c.send('GET', `${A}/mfa/factors`);
    expect(anon.status).toBe(401);
  });

  it('F-02 every factor status change bumps its version; a factor grant goes stale when the factor changes; a stale targetVersion is refused at start (409)', async () => {
    const s = await seedActiveStaff(t, email());
    const live = await loginStaff(t, c, s);
    const rotate = async () => {
      const acct = (await getSession(live)).body.data.accountVersion as number;
      const token = await stepUpToken(live, s, STEP_UP_OPERATIONS.rotateTotp, 'staff_account', s.staffId, acct);
      const r = await c.send('POST', `${A}/mfa/totp/rotate`, { session: live.session, csrf: live.csrf, stepUp: token }).expect(200);
      return { id: r.body.data.enrolmentId as string, secret: base32Decode(new URL(r.body.data.otpauthUri).searchParams.get('secret')!) };
    };
    const p1 = await rotate();
    expect((await listFactors(live)).body.data.factors.find((x: { id: string }) => x.id === p1.id).version).toBe(1);
    // A grant to revoke the PENDING factor at version 1 …
    const g = await stepUpToken(live, s, STEP_UP_OPERATIONS.revokeFactor, 'staff_mfa_factor', p1.id, 1);
    // … goes stale when a second rotation replaces that pending factor (PENDING → REVOKED, version 2).
    const p2 = await rotate();
    const stale = await c.send('POST', `${A}/mfa/factors/${p1.id}/revoke`, { session: live.session, csrf: live.csrf, stepUp: g });
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe('STEP_UP_INVALID');
    // Confirming p2: old ACTIVE → REVOKED (v2), p2 PENDING → ACTIVE (v2); the session moves to p2.
    t.clock.nextTotpStep();
    await c.send('POST', `${A}/mfa/totp/rotate/confirm`, { session: live.session, csrf: live.csrf, body: { enrolmentId: p2.id, code: totpNow(p2.secret, t.clock) } }).expect(200);
    const versions = Object.fromEntries((await t.prisma.staffMfaFactor.findMany({ where: { staffAccountId: s.staffId } })).map((f) => [f.id, [f.status, f.version]]));
    expect(versions).toEqual({ [s.factorId]: ['REVOKED', 2], [p1.id]: ['REVOKED', 2], [p2.id]: ['ACTIVE', 2] });
    const now = (await listFactors(live).expect(200)).body.data.factors;
    expect(now).toEqual([expect.objectContaining({ id: p2.id, status: 'ACTIVE', version: 2, isCurrent: true })]);
    // Step-up start with the old factor version → 409 + currentVersion.
    const st = await c.send('POST', `${A}/step-up`, {
      session: live.session,
      csrf: live.csrf,
      body: { operation: STEP_UP_OPERATIONS.revokeFactor, targetType: 'staff_mfa_factor', targetId: p2.id, targetVersion: 1, payloadHash: sha256Hex('') },
    });
    expect(st.status).toBe(409);
    expect(st.body.error).toMatchObject({ code: 'RESOURCE_VERSION_STALE', context: { currentVersion: 2 } });
  });

  // ── MFA key rotation (T7, H-11) ─────────────────────────────────────────

  const K1 = 'mfa-test-1';
  const K2 = 'mfa-test-2';
  /** The operator's keyring v+1: both keys, current = the new one. */
  const keyring = (): MfaKeyring => ({ current: K2, keys: new Map([[K1, t.adminEnv.mfaKey], [K2, t.adminEnv.mfaNextKey!]]) });
  const RUN = { operatorLabel: 'Synthetic Operator', approvalReference: 'CHG-SYNTHETIC-MFA-1' };
  const envelope = (f: { secretCiphertext: string; secretIv: string; secretAuthTag: string; keyVersion: string }) => ({
    ciphertext: f.secretCiphertext,
    iv: f.secretIv,
    authTag: f.secretAuthTag,
    keyVersion: f.keyVersion,
  });
  /** Extra K1 factor rows (PENDING / REVOKED) with random secrets. */
  async function extraFactor(staffId: string, status: 'PENDING' | 'REVOKED') {
    const id = randomUUID();
    const enc = new MfaSecretCipher({ current: K1, keys: keyring().keys }).encrypt(randomBytes(20), staffId, id);
    await t.fx.staffMfaFactor.create({
      data: {
        id,
        staffAccountId: staffId,
        type: 'TOTP',
        status,
        secretCiphertext: enc.ciphertext,
        secretIv: enc.iv,
        secretAuthTag: enc.authTag,
        keyVersion: enc.keyVersion,
        createdAt: t.clock.now(),
        ...(status === 'REVOKED' ? { revokedAt: t.clock.now() } : {}),
      },
    });
    return id;
  }
  const plaintexts = async () => {
    const c2 = new MfaSecretCipher(keyring());
    const rows = await t.prisma.staffMfaFactor.findMany();
    return new Map(rows.map((r) => [r.id, c2.decrypt(envelope(r), r.staffAccountId, r.id).toString('hex')]));
  };

  it('M-01 dry run writes nothing; bounded batches resume; re-run is idempotent; same plaintext under the new key, version unchanged, all statuses, no secret output; retirement gate', async () => {
    const a = await seedActiveStaff(t, email());
    const b = await seedActiveStaff(t, email());
    const d = await seedActiveStaff(t, email());
    await extraFactor(a.staffId, 'REVOKED');
    await extraFactor(b.staffId, 'PENDING');
    const before = await t.prisma.staffMfaFactor.findMany({ orderBy: { id: 'asc' } });
    const plainBefore = await plaintexts();
    expect(before).toHaveLength(5);

    const usage = await mfaKeyUsage(t.prisma, keyring());
    expect(usage).toEqual({
      current: K2,
      rowsOnUnknownKeys: 0,
      usage: [
        // Ordered by key, then by the enum's declaration order (PENDING, ACTIVE, REVOKED).
        { keyVersion: K1, status: 'PENDING', rows: 1, configured: true },
        { keyVersion: K1, status: 'ACTIVE', rows: 3, configured: true },
        { keyVersion: K1, status: 'REVOKED', rows: 1, configured: true },
      ],
    });
    expect(await mfaKeyRetirementCheck(t.prisma, keyring(), K1)).toEqual({ key: K1, allowed: false, reason: 'ROWS_DEPEND_ON_KEY', dependentRows: 5 });
    expect(await mfaKeyRetirementCheck(t.prisma, keyring(), K2)).toMatchObject({ allowed: false, reason: 'CURRENT_KEY' });

    const dry = await mfaReencrypt(t.prisma, { keyring: keyring(), from: K1, to: K2, dryRun: true, ...RUN });
    expect(dry).toMatchObject({ dryRun: true, scanned: 5, migrated: 0, failed: [], remainingOnSource: 5 });
    expect(await t.prisma.staffMfaFactor.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_MFA_SECRETS_REENCRYPTED' } })).toBe(0);

    const first = await mfaReencrypt(t.prisma, { keyring: keyring(), from: K1, to: K2, dryRun: false, batchSize: 2, maxBatches: 1, ...RUN });
    expect(first).toMatchObject({ batches: 1, scanned: 2, migrated: 2, skippedConcurrent: 0, failed: [], remainingOnSource: 3 });
    const rest = await mfaReencrypt(t.prisma, { keyring: keyring(), from: K1, to: K2, dryRun: false, batchSize: 2, ...RUN });
    expect(rest).toMatchObject({ batches: 2, scanned: 3, migrated: 3, failed: [], remainingOnSource: 0 });
    const again = await mfaReencrypt(t.prisma, { keyring: keyring(), from: K1, to: K2, dryRun: false, ...RUN });
    expect(again).toMatchObject({ batches: 0, scanned: 0, migrated: 0, remainingOnSource: 0 });

    const after = await t.prisma.staffMfaFactor.findMany({ orderBy: { id: 'asc' } });
    expect(await plaintexts()).toEqual(plainBefore);
    for (const [i, row] of after.entries()) {
      expect(row.keyVersion).toBe(K2);
      expect(row.version).toBe(before[i].version);
      expect(row.status).toBe(before[i].status);
      expect(row.secretIv).not.toBe(before[i].secretIv);
      // AAD binding: the envelope opens only for its own factor.
      const other = after[(i + 1) % after.length];
      expect(() => new MfaSecretCipher(keyring()).decrypt(envelope(row), row.staffAccountId, other.id)).toThrow();
    }
    // Audit: one event per batch, counts only — no ciphertext, IV, tag or key bytes anywhere.
    const events = await t.prisma.adminAuditEvent.findMany({ where: { action: 'STAFF_MFA_SECRETS_REENCRYPTED' }, orderBy: { sequence: 'asc' } });
    expect(events.map((e) => [e.outcome, (e.details as { migrated: number }).migrated])).toEqual([
      ['SUCCESS', 2],
      ['SUCCESS', 2],
      ['SUCCESS', 1],
    ]);
    const out = JSON.stringify([events.map((e) => e.details), dry, first, rest, again], (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    for (const r of [...before, ...after]) for (const secretish of [r.secretCiphertext, r.secretIv, r.secretAuthTag]) expect(out).not.toContain(secretish);
    for (const k of keyring().keys.values()) {
      expect(out).not.toContain(k.toString('base64'));
      expect(out).not.toContain(k.toString('base64url'));
    }
    expect((await t.prisma.$queryRaw<Array<{ b: bigint | null }>>`SELECT admin_audit_chain_first_break() AS b`)[0].b).toBeNull();
    // The old key may now be retired; sign-in still works on the migrated factor.
    expect(await mfaKeyRetirementCheck(t.prisma, keyring(), K1)).toEqual({ key: K1, allowed: true, reason: null, dependentRows: 0 });
    for (const s of [a, d]) expect((await loginStaff(t, c, s)).body.data.staffId).toBe(s.staffId);
  });

  it('M-02 an undecryptable row is reported by id only, left untouched and audited FAILED; the source key stays non-retirable', async () => {
    const good = await seedActiveStaff(t, email());
    const bad = await seedActiveStaff(t, email());
    await t.fx.staffMfaFactor.update({ where: { id: bad.factorId }, data: { secretAuthTag: randomBytes(16).toString('base64') } });
    const corrupt = await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: bad.factorId } });
    const dry = await mfaReencrypt(t.prisma, { keyring: keyring(), from: K1, to: K2, dryRun: true, ...RUN });
    expect(dry).toMatchObject({ scanned: 2, migrated: 0, failed: [bad.factorId] });
    const run = await mfaReencrypt(t.prisma, { keyring: keyring(), from: K1, to: K2, dryRun: false, ...RUN });
    expect(run).toMatchObject({ scanned: 2, migrated: 1, failed: [bad.factorId], remainingOnSource: 1 });
    expect(await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: bad.factorId } })).toEqual(corrupt);
    expect((await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: good.factorId } })).keyVersion).toBe(K2);
    const ev = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_MFA_SECRETS_REENCRYPTED' } });
    expect(ev).toMatchObject({ outcome: 'FAILED', reasonCode: 'DECRYPT_FAILED' });
    expect(ev.details).toMatchObject({ failedFactorIds: [bad.factorId], migrated: 1 });
    expect(await mfaKeyRetirementCheck(t.prisma, keyring(), K1)).toEqual({ key: K1, allowed: false, reason: 'ROWS_DEPEND_ON_KEY', dependentRows: 1 });
  });

  it('M-03 two concurrent runs serialise on the staff lock and migrate each row exactly once (CAS)', async () => {
    const s = await seedActiveStaff(t, email());
    const plain = (await plaintexts()).get(s.factorId);
    const dbs = [sideClient(), sideClient()];
    try {
      const run = (db: PrismaClient) => () => mfaReencrypt(db, { keyring: keyring(), from: K1, to: K2, dryRun: false, ...RUN });
      const reports = (await race(lockStaffRowSql(s.staffId), [run(dbs[0]), run(dbs[1])])).map(value);
      expect(reports.map((r) => r.migrated).sort()).toEqual([0, 1]);
      expect(reports.map((r) => r.skippedConcurrent).sort()).toEqual([0, 1]);
      expect(reports.every((r) => r.failed.length === 0 && r.remainingOnSource === 0)).toBe(true);
    } finally {
      await Promise.all(dbs.map((d) => d.$disconnect()));
    }
    const row = await t.prisma.staffMfaFactor.findUniqueOrThrow({ where: { id: s.factorId } });
    expect(row.keyVersion).toBe(K2);
    expect((await plaintexts()).get(s.factorId)).toBe(plain);
  });

  it('M-04 argument validation: explicit, different, configured keys; bounded batches; operator and approval reference required; nothing written on refusal', async () => {
    await seedActiveStaff(t, email());
    const base = { keyring: keyring(), from: K1, to: K2, dryRun: false, ...RUN };
    const cases: Array<[Partial<typeof base> & Record<string, unknown>, string]> = [
      [{ to: K1 }, 'SAME_KEY'],
      [{ from: 'mfa-unknown' }, 'KEY_NOT_CONFIGURED'],
      [{ to: 'mfa-unknown' }, 'KEY_NOT_CONFIGURED'],
      [{ from: '' }, 'INVALID_ARGUMENT'],
      [{ batchSize: 0 }, 'INVALID_ARGUMENT'],
      [{ batchSize: 501 }, 'INVALID_ARGUMENT'],
      [{ batchSize: 1.5 }, 'INVALID_ARGUMENT'],
      [{ maxBatches: 0 }, 'INVALID_ARGUMENT'],
      [{ operatorLabel: ' ' }, 'INVALID_ARGUMENT'],
      [{ approvalReference: 'x' }, 'INVALID_ARGUMENT'],
    ];
    for (const [override, code] of cases) {
      await expect(mfaReencrypt(t.prisma, { ...base, ...override } as typeof base)).rejects.toMatchObject({ code });
    }
    await expect(mfaKeyRetirementCheck(t.prisma, keyring(), '')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await t.prisma.staffMfaFactor.count({ where: { keyVersion: K2 } })).toBe(0);
    expect(await t.prisma.adminAuditEvent.count()).toBe(0);
  });

  it('T-01 reset request (H-12): the 202 returns while the staff row is locked; a suspension that wins the lock means no token, no mail, no audit', async () => {
    const within = <T>(p: Promise<T>, ms: number) =>
      Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no response within ${ms} ms`)), ms))]);
    const resetRequest = (to: string) => within(start(c.send('POST', `${A}/password/reset/request`, { body: { email: to } })), 5_000);
    const resetAudit = (staffId: string) =>
      t.prisma.adminAuditEvent.findMany({
        where: { targetId: staffId, action: { in: ['STAFF_PASSWORD_RESET_REQUESTED', 'STAFF_PASSWORD_RESET_EMAIL'] } },
        orderBy: { sequence: 'asc' },
      });
    t.staffMailer.outbox.length = 0;

    // 1. A suspension holds the staff row. The request is answered anyway (it never waits for the lock) …
    const victim = await seedActiveStaff(t, email());
    let lockTaken!: () => void;
    const taken = new Promise<void>((r) => (lockTaken = r));
    let commitSuspension!: () => void;
    const go = new Promise<void>((r) => (commitSuspension = r));
    const suspension = gate.$transaction(
      async (tx) => {
        await tx.$queryRaw(lockStaffRowSql(victim.staffId));
        lockTaken();
        await go;
        await tx.staffAccount.update({
          where: { id: victim.staffId },
          data: { status: 'SUSPENDED', suspendedAt: t.clock.now(), version: { increment: 1 } },
        });
      },
      { timeout: 60_000 },
    );
    await taken;
    const base = await waitForLockWaiters(observer, 0);
    const res = await resetRequest(victim.email);
    expect(res.status).toBe(202);
    // … and the issuance job is now queued behind the suspension's row lock (proved via pg_locks).
    await waitForLockWaiters(observer, base + 1);
    expect(t.staffMailer.outbox).toHaveLength(0);
    commitSuspension();
    await suspension;
    await drainAdminBackground(t);
    // The job re-checked under the lock: no token, no mail, no audit event.
    expect(t.staffMailer.outbox).toHaveLength(0);
    expect(await t.prisma.staffPasswordReset.count({ where: { staffAccountId: victim.staffId } })).toBe(0);
    expect(await resetAudit(victim.staffId)).toHaveLength(0);

    // 2. Contrast: the same held lock WITHOUT a suspension — once released, exactly one token, one mail, two audit events.
    const control = await seedActiveStaff(t, email());
    const held = await holdLock(gate, lockStaffRowSql(control.staffId));
    const base2 = await waitForLockWaiters(observer, 0);
    expect((await resetRequest(control.email)).status).toBe(202);
    await waitForLockWaiters(observer, base2 + 1);
    expect(t.staffMailer.outbox).toHaveLength(0);
    await held.release();
    await drainAdminBackground(t);
    expect(t.staffMailer.outbox.map((m) => m.to)).toEqual([control.email]);
    expect(await t.prisma.staffPasswordReset.count({ where: { staffAccountId: control.staffId, revokedAt: null } })).toBe(1);
    expect((await resetAudit(control.staffId)).map((e) => [e.action, e.outcome, e.reasonCode])).toEqual([
      ['STAFF_PASSWORD_RESET_REQUESTED', 'SUCCESS', null],
      ['STAFF_PASSWORD_RESET_EMAIL', 'SUCCESS', 'TRANSPORT_ACCEPTED'],
    ]);
  });
});
