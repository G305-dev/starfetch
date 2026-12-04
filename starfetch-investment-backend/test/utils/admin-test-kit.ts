import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import request from 'supertest';
import { PrismaService } from '../../src/infrastructure/database/prisma.service';
import { PasswordService } from '../../src/modules/auth/services/password.service';
import { ADMIN_COOKIES } from '../../src/modules/admin/admin.constants';
import { StaffAccountFlowsService } from '../../src/modules/admin/auth/services/staff-account-flows.service';
import { ADMIN_STAFF_MAILER, StaffMailer } from '../../src/modules/admin/auth/services/staff-mailer';
import { ADMIN_CLOCK, AdminClock } from '../../src/modules/admin/core/admin-clock';
import {
  AdminActivity,
  buildCanonicalString,
  canonicalQuery,
  credentialDigest,
  optionalDigest,
  signCanonical,
} from '../../src/modules/admin/core/canonical-request';
import { MfaSecretCipher } from '../../src/modules/admin/crypto/mfa-secret.cipher';
import { hotp, totpStep } from '../../src/modules/admin/crypto/totp';
import { sha256Hex } from '../../src/modules/admin/crypto/tokens';
import { ADMIN_REDIS_CLIENT, AdminRedisLike } from '../../src/modules/admin/rate-limit/admin-rate-limiter.service';
import { assertDestructiveTestDatabaseAllowed } from './e2e-db-guard';
import { createTestApp, TestApp } from './test-app';

/**
 * Phase A1 admin e2e kit. Real AppModule + real PostgreSQL (starfetch_test).
 * SYNTHETIC parts, stated per test in ADMIN_A1_SECURITY_TEST_REPORT.md:
 *  - Redis: an in-memory fixed-window fake with the same EVAL contract
 *    (no Upstash call is made from tests; production uses Upstash).
 *  - Clock: a mutable clock injected through ADMIN_CLOCK.
 *  - Mailer: a capturing in-memory mailer (no email is ever sent).
 *  - Secrets: freshly generated random values per run.
 */

export class MutableClock implements AdminClock {
  private t: number;
  constructor(start = Date.UTC(2026, 10, 27, 10, 0, 0)) {
    this.t = start;
  }
  now(): Date {
    return new Date(this.t);
  }
  /** Back to a fixed instant (suites that run DB-clock guards reset it per test so the clock never passes real time). */
  set(ms: number): void {
    this.t = ms;
  }
  advance(seconds: number): void {
    this.t += seconds * 1000;
  }
  /** Move to the start of the next 30-second TOTP step (+1 s). */
  nextTotpStep(): void {
    const step = Math.floor(this.t / 30_000);
    this.t = (step + 1) * 30_000 + 1_000;
  }
}

export class FakeAdminRedis implements AdminRedisLike {
  readonly store = new Map<string, { count: number; expiresAt: number }>();
  failing = false;
  calls = 0;
  constructor(private readonly clock: MutableClock) {}
  async eval(_script: string, keys: string[], args: Array<string | number>): Promise<unknown> {
    this.calls += 1;
    if (this.failing) throw new Error('synthetic redis outage');
    const now = this.clock.now().getTime();
    const ttl = Number(args[0]);
    const cur = this.store.get(keys[0]);
    if (!cur || cur.expiresAt <= now) {
      this.store.set(keys[0], { count: 1, expiresAt: now + ttl });
      return [1, ttl];
    }
    cur.count += 1;
    return [cur.count, cur.expiresAt - now];
  }
}

export class CapturingStaffMailer implements StaffMailer {
  readonly enabled = true;
  readonly outbox: Array<{ to: string; resetToken: string }> = [];
  async sendPasswordReset(input: { to: string; resetToken: string }) {
    this.outbox.push({ to: input.to, resetToken: input.resetToken });
    return { accepted: true };
  }
}

export interface AdminEnv {
  hmacKeyId: string;
  hmacKey: Buffer;
  mfaKey: Buffer;
  /** Hardening T7: optional second (non-current) MFA key 'mfa-test-2' in the app keyring. */
  mfaNextKey?: Buffer;
  env: Record<string, string>;
}

const b64u = (b: Buffer) => b.toString('base64url');

export function makeAdminEnv(extraHmacKeys: Record<string, Buffer> = {}, opts: { mfaNextKey?: Buffer } = {}): AdminEnv {
  const hmacKey = randomBytes(32);
  const mfaKey = randomBytes(32);
  const mfaKeys: Record<string, string> = { 'mfa-test-1': b64u(mfaKey) };
  if (opts.mfaNextKey) mfaKeys['mfa-test-2'] = b64u(opts.mfaNextKey);
  const hmac: Record<string, string> = { 'bff-test-1': b64u(hmacKey) };
  for (const [k, v] of Object.entries(extraHmacKeys)) hmac[k] = b64u(v);
  return {
    hmacKeyId: 'bff-test-1',
    hmacKey,
    mfaKey,
    mfaNextKey: opts.mfaNextKey,
    env: {
      ADMIN_API_ENABLED: 'approved-v1',
      ADMIN_API_RELEASE_APPROVED: 'true',
      ADMIN_BFF_HMAC_KEYS_JSON: JSON.stringify(hmac),
      ADMIN_MFA_ENCRYPTION_KEYS_JSON: JSON.stringify({ current: 'mfa-test-1', keys: mfaKeys }),
      ADMIN_RECOVERY_CODE_HMAC_SECRET: b64u(randomBytes(32)),
      ADMIN_CSRF_HMAC_SECRET: b64u(randomBytes(32)),
      ADMIN_RATE_LIMIT_HMAC_SECRET: b64u(randomBytes(32)),
      ADMIN_RATE_LIMIT_REDIS_REST_URL: 'https://admin-rl.synthetic.test',
      ADMIN_RATE_LIMIT_REDIS_REST_TOKEN: 'synthetic-admin-redis-token-0000',
      ADMIN_STAFF_EMAIL_POLICY: 'any-domain-invitation-only',
    },
  };
}

const ADMIN_ENV_NAMES = [
  ...Object.keys(makeAdminEnv().env),
  // Phase A2 flags: always cleared before boot and restored afterwards (pass them via envOverrides).
  'ADMIN_STAFF_GOVERNANCE_ENABLED',
  'ADMIN_EMERGENCY_RECOVERY_ENABLED',
  'ADMIN_RECOVERY_AUTHORITY_KEYS_JSON',
  'ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS',
];

export interface AdminTestApp extends TestApp {
  clock: MutableClock;
  redis: FakeAdminRedis;
  staffMailer: CapturingStaffMailer;
  adminEnv: AdminEnv;
}

/** Boots the app with the given admin env (or none = flags off). Restores process.env afterwards. */
export async function createAdminTestApp(adminEnv: AdminEnv | null, envOverrides: Record<string, string | undefined> = {}): Promise<AdminTestApp> {
  const saved = new Map(ADMIN_ENV_NAMES.map((n) => [n, process.env[n]]));
  for (const n of ADMIN_ENV_NAMES) delete process.env[n];
  for (const [k, v] of Object.entries({ ...(adminEnv?.env ?? {}), ...envOverrides })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const clock = new MutableClock();
  const redis = new FakeAdminRedis(clock);
  const staffMailer = new CapturingStaffMailer();
  try {
    const t = await createTestApp({
      providerOverrides: [
        { provide: ADMIN_CLOCK, useValue: clock },
        { provide: ADMIN_REDIS_CLIENT, useValue: redis },
        { provide: ADMIN_STAFF_MAILER, useValue: staffMailer },
      ],
    });
    return { ...t, clock, redis, staffMailer, adminEnv: adminEnv ?? makeAdminEnv() };
  } finally {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  }
}

/**
 * Synthetic fixtures only (isolated test DB): run `fn` with ONE named A2 guard trigger disabled, in a single
 * transaction (ALTER TABLE takes an ACCESS EXCLUSIVE lock, so no concurrent writer can slip past the guard).
 * Production code paths never do this; the A2 e2e suites create these rows through real approvals.
 */
export async function withTestGuardDisabled<T>(prisma: PrismaService, table: string, trigger: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
  if (!/^[a-z_]+$/.test(table) || !/^[a-z0-9_]+$/.test(trigger)) throw new Error('Invalid guard identifier.');
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
    const out = await fn(tx);
    await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
    return out;
  });
}

/** Identity-verified reset of the admin tables (seeded permissions/roles are kept). */
export async function cleanAdminTables(prisma: PrismaService): Promise<void> {
  assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
  await prisma.$transaction(async (tx) => {
    const identity = await tx.$queryRaw<Array<{ db: string; db_user: string }>>`SELECT current_database() AS db, current_user AS db_user`;
    if (identity[0]?.db !== 'starfetch_test' || identity[0]?.db_user !== 'starfetch_test_role') {
      throw new Error('Refusing admin cleanup outside the isolated starfetch_test database.');
    }
    const guarded: Array<[string, string]> = [
      ['admin_audit_events', 'admin_audit_events_append_only'],
      ['staff_recovery_authorizations', 'staff_recovery_authorizations_guard'],
      ['admin_bootstrap_state', 'admin_bootstrap_state_guard'],
      // Hardening: recovery restriction guard, approved role definitions and their approvals.
      ['staff_accounts', 'staff_accounts_recovery_review_guard'],
      ['staff_role_definitions', 'staff_role_definitions_immutable'],
      ['staff_role_approvals', 'staff_role_approvals_immutable'],
      // Phase A2: approval requests, credential tickets, assignment origin and final offboarding.
      ['admin_approval_requests', 'admin_approval_requests_guard'],
      ['staff_provisioning_tickets', 'staff_provisioning_tickets_guard'],
      ['staff_role_assignments', 'staff_role_assignments_origin_guard'],
      ['staff_accounts', 'staff_accounts_offboarded_final'],
    ];
    for (const [table, trigger] of guarded) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
    await tx.staffAccount.updateMany({
      where: { recoveryReviewAuthorizationId: { not: null } },
      data: { recoveryReviewRequiredAt: null, recoveryReviewAuthorizationId: null },
    });
    // Only test-created rows: the migration-seeded UNAPPROVED_BASELINE v1 definitions are kept.
    await tx.staffRoleDefinition.deleteMany({ where: { OR: [{ status: 'APPROVED' }, { version: { gt: 1 } }] } });
    await tx.staffRoleApproval.deleteMany();
    await tx.adminAuditEvent.deleteMany();
    await tx.staffStepUpGrant.deleteMany();
    await tx.staffRecoveryAuthorization.deleteMany();
    await tx.staffAuthChallenge.deleteMany();
    await tx.staffSession.deleteMany();
    await tx.staffRecoveryCode.deleteMany();
    await tx.staffPasswordReset.deleteMany();
    await tx.staffProvisioningTicket.deleteMany();
    await tx.staffInvitation.deleteMany();
    await tx.staffRoleAssignment.deleteMany();
    await tx.staffMfaFactor.deleteMany();
    await tx.adminApprovalRequest.deleteMany();
    await tx.staffAccount.deleteMany();
    await tx.adminServiceNonce.deleteMany();
    await tx.adminBootstrapState.deleteMany();
    for (const [table, trigger] of guarded) await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
  });
}

export interface SendOptions {
  body?: unknown;
  rawBody?: string;
  contentType?: string;
  session?: string;
  challenge?: string;
  csrf?: string;
  stepUp?: string;
  ifMatch?: string;
  idempotencyKey?: string;
  activity?: AdminActivity;
  ip?: string;
  extraHeaders?: Record<string, string>;
  /** Mutate the signed headers before sending (for negative tests). */
  tamper?: (h: Record<string, string>) => void;
  keyId?: string;
  key?: Buffer;
  timestamp?: number;
  nonce?: string;
  /** Request id to sign AND send (default: a fresh UUID). Hardening T8 negative tests sign non-UUID values. */
  requestId?: string;
}

/** A signing BFF stand-in implementing SF-ADMIN-HMAC-V1 exactly as documented. */
export class SignedAdminClient {
  constructor(
    private readonly t: AdminTestApp,
    private readonly defaults: { ip: string } = { ip: '203.0.113.10' },
  ) {}

  headers(method: string, pathWithQuery: string, o: SendOptions = {}): { headers: Record<string, string>; payload: string } {
    const payload = o.rawBody ?? (o.body === undefined ? '' : JSON.stringify(o.body));
    const q = pathWithQuery.indexOf('?');
    const path = q < 0 ? pathWithQuery : pathWithQuery.slice(0, q);
    const cq = canonicalQuery(q < 0 ? '' : pathWithQuery.slice(q + 1));
    const requestId = o.requestId ?? randomUUID();
    const ts = String(o.timestamp ?? Math.floor(this.t.clock.now().getTime() / 1000));
    const nonce = o.nonce ?? randomBytes(18).toString('base64url');
    const ip = o.ip ?? this.defaults.ip;
    const activity = o.activity ?? 'interactive';
    const keyId = o.keyId ?? this.t.adminEnv.hmacKeyId;
    const contentSha256 = sha256Hex(Buffer.from(payload, 'utf8'));
    const canonical = buildCanonicalString({
      keyId,
      method,
      path,
      canonicalQuery: cq.ok ? cq.value : '',
      timestamp: ts,
      nonce,
      contentSha256,
      clientIp: ip,
      requestId,
      activity,
      credentialDigest: o.session !== undefined ? credentialDigest('session', o.session) : credentialDigest(o.challenge !== undefined ? 'challenge' : null, o.challenge),
      csrfDigest: optionalDigest(o.csrf),
      stepUpDigest: optionalDigest(o.stepUp),
      versionDigest: optionalDigest(o.ifMatch),
      idempotencyDigest: optionalDigest(o.idempotencyKey),
    });
    const headers: Record<string, string> = {
      'X-SF-Admin-Client': 'bff-v1',
      'X-SF-Admin-Key-Id': keyId,
      'X-SF-Admin-Timestamp': ts,
      'X-SF-Admin-Nonce': nonce,
      'X-SF-Admin-Client-IP': ip,
      'X-SF-Admin-Activity': activity,
      'X-SF-Admin-Content-SHA256': contentSha256,
      'X-SF-Admin-Signature': signCanonical(o.key ?? this.t.adminEnv.hmacKey, canonical),
      'X-Request-ID': requestId,
    };
    const cookies: string[] = [];
    if (o.session !== undefined) cookies.push(`${ADMIN_COOKIES.session}=${o.session}`);
    if (o.challenge !== undefined) cookies.push(`${ADMIN_COOKIES.challenge}=${o.challenge}`);
    if (cookies.length) headers.Cookie = cookies.join('; ');
    if (o.csrf !== undefined) headers['X-CSRF-Token'] = o.csrf;
    if (o.stepUp !== undefined) headers['X-SF-Step-Up'] = o.stepUp;
    if (o.ifMatch !== undefined) headers['If-Match'] = o.ifMatch;
    if (o.idempotencyKey !== undefined) headers['Idempotency-Key'] = o.idempotencyKey;
    if (payload) headers['Content-Type'] = o.contentType ?? 'application/json';
    Object.assign(headers, o.extraHeaders ?? {});
    o.tamper?.(headers);
    return { headers, payload };
  }

  send(method: 'GET' | 'POST', pathWithQuery: string, o: SendOptions = {}): request.Test {
    const { headers, payload } = this.headers(method, pathWithQuery, o);
    let r = method === 'GET' ? request(this.t.server).get(pathWithQuery) : request(this.t.server).post(pathWithQuery);
    for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
    if (payload) r = r.send(payload);
    return r;
  }
}

export function setCookies(res: request.Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const h of (res.headers['set-cookie'] as unknown as string[] | undefined) ?? []) {
    const [pair] = h.split(';');
    const eq = pair.indexOf('=');
    out.set(pair.slice(0, eq).trim(), decodeURIComponent(pair.slice(eq + 1).trim()));
  }
  return out;
}

export function totpNow(secret: Buffer, clock: MutableClock, offsetSteps = 0): string {
  return hotp(secret, totpStep(clock.now().getTime()) + BigInt(offsetSteps));
}

export interface SeededStaff {
  staffId: string;
  email: string;
  password: string;
  totpSecret: Buffer;
  factorId: string;
}

/**
 * Creates an ACTIVE synthetic staff member with a known password and TOTP
 * secret directly in PostgreSQL (test fixture; production staff exist only via
 * the bootstrap CLI / A2 invitation workflow). Non-SUPER_ADMIN roles carry a
 * synthetic grantedApprovalId to satisfy the A1 origin CHECK.
 */
export async function seedActiveStaff(t: AdminTestApp, email: string, roles: string[] = ['AUDITOR']): Promise<SeededStaff> {
  const password = `synthetic-${randomBytes(6).toString('hex')}-pass`;
  const passwordHash = await new PasswordService().hash(password);
  const totpSecret = randomBytes(20);
  const factorId = randomUUID();
  const now = t.clock.now();
  const staff = await t.prisma.staffAccount.create({
    data: {
      email,
      normalizedEmail: email.trim().toLowerCase(),
      displayName: `Synthetic ${email.split('@')[0]}`,
      passwordHash,
      status: 'ACTIVE',
      activatedAt: now,
      passwordChangedAt: now,
    },
  });
  const cipher = new MfaSecretCipher({ current: 'mfa-test-1', keys: new Map([['mfa-test-1', t.adminEnv.mfaKey]]) });
  const enc = cipher.encrypt(totpSecret, staff.id, factorId);
  await t.prisma.staffMfaFactor.create({
    data: {
      id: factorId,
      staffAccountId: staff.id,
      type: 'TOTP',
      status: 'ACTIVE',
      secretCiphertext: enc.ciphertext,
      secretIv: enc.iv,
      secretAuthTag: enc.authTag,
      keyVersion: enc.keyVersion,
      createdAt: now,
      confirmedAt: now,
    },
  });
  await withTestGuardDisabled(t.prisma, 'staff_role_assignments', 'staff_role_assignments_origin_guard', async (tx) => {
    for (const roleKey of roles) {
      await tx.staffRoleAssignment.create({
        data: {
          staffAccountId: staff.id,
          roleKey,
          status: 'ACTIVE',
          activatedAt: now,
          ...(roleKey === 'SUPER_ADMIN' ? { bootstrap: true } : { grantedApprovalId: randomUUID() }),
        },
      });
    }
  });
  return { staffId: staff.id, email, password, totpSecret, factorId };
}

/** Full password + TOTP login. Advances the clock to a fresh TOTP step first. */
/**
 * Test fixture for H-08: an APPROVED, effective definition of `roleKey`
 * (default: that role's seeded baseline permissions), linked to an
 * A2_MAKER_CHECKER approval with two distinct synthetic staff ids — the shape
 * A2 will produce. Production has no such path in A1 (only the one-time CLI
 * approval of the Super Admin definition).
 */
export async function approveRoleDefinitionForTest(
  prisma: PrismaService,
  roleKey: string,
  opts: { now: Date; permissions?: string[]; effectiveAt?: Date },
): Promise<{ definitionId: string; approvalId: string; version: number }> {
  const baseline = await prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey, status: 'UNAPPROVED_BASELINE' }, orderBy: { version: 'asc' } });
  const latest = await prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey }, orderBy: { version: 'desc' } });
  const approval = await withTestGuardDisabled(prisma, 'staff_role_approvals', 'staff_role_approvals_a2_guard', (tx) =>
    tx.staffRoleApproval.create({
      data: {
        kind: 'A2_MAKER_CHECKER',
        roleKey,
        approvalReference: 'CHG-SYNTHETIC-RBAC',
        makerStaffId: randomUUID(),
        checkerStaffId: randomUUID(),
        approvalRequestId: randomUUID(),
        approvedAt: opts.now,
      },
    }),
  );
  const def = await prisma.staffRoleDefinition.create({
    data: {
      roleKey,
      version: latest.version + 1,
      permissions: opts.permissions ?? baseline.permissions,
      status: 'APPROVED',
      approvalId: approval.id,
      effectiveAt: opts.effectiveAt ?? opts.now,
      createdAt: opts.now,
    },
  });
  return { definitionId: def.id, approvalId: approval.id, version: def.version };
}

export async function loginStaff(t: AdminTestApp, c: SignedAdminClient, s: SeededStaff, ip?: string) {
  t.clock.nextTotpStep();
  const login = await c.send('POST', '/api/v1/admin/auth/login', { body: { email: s.email, password: s.password }, ip }).expect(200);
  const lc = setCookies(login);
  const challenge = lc.get(ADMIN_COOKIES.challenge)!;
  const challengeCsrf = lc.get(ADMIN_COOKIES.csrf)!;
  const verify = await c
    .send('POST', '/api/v1/admin/auth/mfa/verify', {
      challenge,
      csrf: challengeCsrf,
      body: { method: 'totp', code: totpNow(s.totpSecret, t.clock) },
      ip,
    })
    .expect(200);
  const vc = setCookies(verify);
  return { session: vc.get(ADMIN_COOKIES.session)!, csrf: vc.get(ADMIN_COOKIES.csrf)!, body: verify.body };
}

// ── Hardening: concurrency harness (tests K-01 … K-12) ─────────────────────

/**
 * A separate PrismaClient on the same isolated test database, for the lock
 * "gate", the pg_locks observer and concurrent CLI calls. Never share the
 * application's client for these: its pool is busy with the requests under
 * test.
 */
export function sideClient(): PrismaClient {
  assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
  return new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } });
}

/**
 * Opens a READ COMMITTED transaction on `gate`, runs `lockSql` (a row lock or
 * an advisory lock) and holds it until `release()` is called.
 */
export async function holdLock(gate: PrismaClient, lockSql: Prisma.Sql): Promise<{ release: () => Promise<void> }> {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let ready!: () => void;
  let failed!: (e: unknown) => void;
  const acquired = new Promise<void>((r, j) => {
    ready = r;
    failed = j;
  });
  const done = gate
    .$transaction(
      async (tx) => {
        await tx.$queryRaw(lockSql);
        ready();
        await released;
      },
      { timeout: 120_000, maxWait: 10_000 },
    )
    .catch((e) => failed(e));
  await acquired;
  return {
    release: async () => {
      release();
      await done;
    },
  };
}

export const lockStaffRowSql = (staffId: string) => Prisma.sql`SELECT "id" FROM "staff_accounts" WHERE "id" = ${staffId}::uuid FOR UPDATE`;
export const advisoryLockSql = (name: string) => Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${name}))::text AS locked`;

/**
 * Waits until at least `n` lock requests are NOT granted (i.e. the
 * concurrent transactions are really blocked behind the gate), proving the
 * race is exercised rather than accidentally serialised by timing.
 * pg_locks (not pg_stat_activity) works across roles.
 */
export async function waitForLockWaiters(observer: PrismaClient, n: number, timeoutMs = 15_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await observer.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
    const waiting = Number(rows[0]?.n ?? 0);
    if (waiting >= n) return waiting;
    if (Date.now() > deadline) throw new Error(`Expected ${n} blocked lock request(s), saw ${waiting}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Starts a supertest request immediately (supertest is lazy until awaited/then-ed). */
export function start(r: request.Test): Promise<request.Response> {
  return new Promise((resolve, reject) => r.then(resolve, reject));
}

/**
 * Hardening T10 (H-12): password-reset issuance runs after the 202 in a tracked background job. Await every
 * outstanding job before asserting on reset rows, mail or audit events.
 */
export async function drainAdminBackground(t: AdminTestApp): Promise<void> {
  await t.app.get(StaffAccountFlowsService).drainBackgroundWork();
}
