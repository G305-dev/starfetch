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
import { cleanA3Tables } from './a3-cleanup';
import { assertDestructiveTestDatabaseAllowed } from './e2e-db-guard';
import { createTestApp, TestApp } from './test-app';
import { AuthzEvidenceSealer, ClaimValue, digest, EvidenceTable } from '../../src/modules/admin/authz/authz-evidence';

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

/**
 * A2-FAS: the SYNTHETIC authorization-evidence key used by every e2e app. It is fixed (not random per app) because the
 * database side of the boundary (admin_authz.evidence_keys) is provisioned once per test database: by the sandbox
 * privilege setup under the restricted harness, or by `ensureTestEvidenceKey` (owner fixture) otherwise.
 * Synthetic test material only — never a production value.
 */
export const TEST_AUTHZ_EVIDENCE_KEY_ID = 'authz-test-1';
export const TEST_AUTHZ_EVIDENCE_KEY = Buffer.from('starfetch-synthetic-authz-evidence-key-0001', 'utf8');

/**
 * The test-side verifier: fixtures that create rows the boundary protects (seeded ACTIVE staff, synthetic role
 * approvals) seal them exactly as the production verifier would. It is NOT a bypass: the guard still verifies every
 * claim against the row, and suites that prove the boundary use a sealer with a key the database does not know.
 */
export const testSealer = new AuthzEvidenceSealer(TEST_AUTHZ_EVIDENCE_KEY_ID, TEST_AUTHZ_EVIDENCE_KEY);

/**
 * Installs the synthetic key in admin_authz.evidence_keys (idempotent). Works whether the custody role owns the schema
 * (sandbox privilege setup: SET ROLE starfetch_authz, which the owner may do) or the migration owner still does (CI).
 */
export async function ensureTestEvidenceKey(prisma: PrismaService | PrismaClient): Promise<void> {
  assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
  const insert = Prisma.sql`INSERT INTO "admin_authz"."evidence_keys" ("kid", "secret", "status")
    VALUES (${TEST_AUTHZ_EVIDENCE_KEY_ID}, ${TEST_AUTHZ_EVIDENCE_KEY}, 'ACTIVE') ON CONFLICT ("kid") DO NOTHING`;
  const custody = await prisma.$queryRaw<Array<{ owner: string; me: string }>>`
    SELECT pg_get_userbyid(n.nspowner) AS owner, current_user AS me FROM pg_namespace n WHERE n.nspname = 'admin_authz'`;
  if (!custody[0]) throw new Error('admin_authz schema missing: apply the A2-FAS migration first.');
  if (custody[0].owner === custody[0].me) {
    await prisma.$executeRaw(insert);
    return;
  }
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL ROLE "${custody[0].owner.replace(/"/g, '')}"`);
    await tx.$executeRaw(insert);
  });
}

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
      ADMIN_AUTHZ_EVIDENCE_KEY_ID: TEST_AUTHZ_EVIDENCE_KEY_ID,
      ADMIN_AUTHZ_EVIDENCE_KEY: b64u(TEST_AUTHZ_EVIDENCE_KEY),
      ADMIN_RATE_LIMIT_REDIS_REST_URL: 'https://admin-rl.synthetic.test',
      ADMIN_RATE_LIMIT_REDIS_REST_TOKEN: 'synthetic-admin-redis-token-0000',
      ADMIN_STAFF_EMAIL_POLICY: 'any-domain-invitation-only',
    },
  };
}

const ADMIN_ENV_NAMES = [
  ...Object.keys(makeAdminEnv().env),
  // Management-approved permanent Super Admin policy release gate (synthetic references only in tests).
  'ADMIN_SUPER_ADMIN_FULL_AUTHORITY_ENABLED',
  'ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_APPROVED',
  'ADMIN_SUPER_ADMIN_FULL_AUTHORITY_COMPLIANCE_REFERENCE',
  // Phase A2 flags: always cleared before boot and restored afterwards (pass them via envOverrides).
  'ADMIN_STAFF_GOVERNANCE_ENABLED',
  'ADMIN_EMERGENCY_RECOVERY_ENABLED',
  'ADMIN_RECOVERY_AUTHORITY_KEYS_JSON',
  'ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS',
  // Phase A3 flag.
  'ADMIN_INVESTOR_ACCOUNTS_ENABLED',
  // Phase A4/A5 flags, policy mode and reference-digest keyring.
  'ADMIN_PRODUCTS_INVESTMENTS_ENABLED',
  'ADMIN_A4A5_READ_ONLY_ENABLED',
  'ADMIN_FINANCIAL_LEDGER_ENABLED',
  'ADMIN_A4A5_POLICY_MODE',
  'ADMIN_LEDGER_REFERENCE_DIGEST_KEY',
  'ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID',
  'ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS',
  // Phase A7 flags (all default OFF) and the SMTP host the e-mail channel depends on.
  'ADMIN_NOTIFICATIONS_ENABLED',
  'ADMIN_CAMPAIGNS_ENABLED',
  'NOTIFICATION_EVENTS_ENABLED',
  'NOTIFICATION_DISPATCH_ENABLED',
  'NOTIFICATION_EMAIL_ENABLED',
  'INVESTOR_INBOX_ENABLED',
  'MARKETING_DELIVERY_ENABLED',
  'SMTP_HOST',
  // Phase A8/A9 flags (all default OFF).
  'ADMIN_DOCUMENTS_ENABLED',
  'ADMIN_DOCUMENT_DOWNLOADS_ENABLED',
  'ADMIN_SUPPORT_ENABLED',
  'ADMIN_SUPPORT_MANUAL_INTAKE_ENABLED',
  'ADMIN_REPORTS_ENABLED',
  'ADMIN_AUDIT_LOGS_ENABLED',
  'ADMIN_EXPORT_WORKER_ENABLED',
  'ADMIN_DASHBOARD_ENABLED',
  'ADMIN_SETTINGS_ENABLED',
];

export interface AdminTestApp extends TestApp {
  clock: MutableClock;
  redis: FakeAdminRedis;
  staffMailer: CapturingStaffMailer;
  adminEnv: AdminEnv;
  /** A2-FAS: owner fixture client that seals protected-table writes with the synthetic key (see sealingFixtureClient). */
  fx: ReturnType<typeof sealingFixtureClient>;
}

/** Boots the app with the given admin env (or none = flags off). Restores process.env afterwards. */
export async function createAdminTestApp(
  adminEnv: AdminEnv | null,
  envOverrides: Record<string, string | undefined> = {},
  /** Phase A3: extra provider overrides (e.g. a synthetic bank-details source). */
  providerOverrides: Array<{ provide: unknown; useValue: unknown }> = [],
): Promise<AdminTestApp> {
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
        ...providerOverrides,
      ],
    });
    await ensureTestEvidenceKey(t.prisma);
    return { ...t, clock, redis, staffMailer, adminEnv: adminEnv ?? makeAdminEnv(), fx: sealingFixtureClient(t.prisma) };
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
  // A2-FAS: the evidence guard (zz_authz_evidence_guard) is never the trigger disabled here; the fixture's writes are
  // sealed with the synthetic key by the sealing client instead.
  if (trigger === 'zz_authz_evidence_guard') throw new Error('Use a sealed fixture write, not a disabled evidence guard.');
  return sealingFixtureClient(prisma).$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "${table}" DISABLE TRIGGER "${trigger}"`);
    const out = await fn(tx as unknown as Prisma.TransactionClient);
    await tx.$executeRawUnsafe(`ALTER TABLE "${table}" ENABLE TRIGGER "${trigger}"`);
    return out;
  });
}

/** Identity-verified reset of the admin tables (seeded permissions/roles are kept). The fixture-only transaction
 * needs time for the complete M32 table cleanup on slower Windows runners; no application timeout is changed. */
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
    // Phase A3: account-of-record rows reference approval requests and staff (RESTRICT) — emptied first.
    await cleanA3Tables(tx);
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
  }, { timeout: 120_000, maxWait: 10_000 });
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

  send(method: 'GET' | 'POST' | 'PATCH', pathWithQuery: string, o: SendOptions = {}): request.Test {
    const { headers, payload } = this.headers(method, pathWithQuery, o);
    // Phase A4: PATCH (product draft staging) is signed exactly like POST.
    let r = method === 'GET' ? request(this.t.server).get(pathWithQuery) : method === 'PATCH' ? request(this.t.server).patch(pathWithQuery) : request(this.t.server).post(pathWithQuery);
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
  const staffId = randomUUID();
  const normalizedEmail = email.trim().toLowerCase();
  const staff = await t.prisma.staffAccount.create({
    data: {
      id: staffId,
      email,
      normalizedEmail,
      displayName: `Synthetic ${email.split('@')[0]}`,
      passwordHash,
      status: 'ACTIVE',
      activatedAt: now,
      passwordChangedAt: now,
      authzEvidence: testSealer.seal('staff_accounts', 'I', staffId, {
        email,
        normalizedEmail,
        status: 'ACTIVE',
        passwordHash: digest(passwordHash),
        isBootstrapIdentity: false,
      }),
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
      authzEvidence: testSealer.seal('staff_mfa_factors', 'I', factorId, { staffAccountId: staff.id, type: 'TOTP', status: 'ACTIVE' }),
    },
  });
  await withTestGuardDisabled(t.prisma, 'staff_role_assignments', 'staff_role_assignments_origin_guard', async (tx) => {
    for (const roleKey of roles) {
      const id = randomUUID();
      const bootstrap = roleKey === 'SUPER_ADMIN';
      const grantedApprovalId = bootstrap ? null : randomUUID();
      await tx.staffRoleAssignment.create({
        data: {
          id,
          staffAccountId: staff.id,
          roleKey,
          status: 'ACTIVE',
          activatedAt: now,
          bootstrap,
          grantedApprovalId,
          authzEvidence: testSealer.seal('staff_role_assignments', 'I', id, { staffAccountId: staff.id, roleKey, status: 'ACTIVE', grantedApprovalId, bootstrap }),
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
  const approvalId = randomUUID();
  const makerStaffId = randomUUID();
  const checkerStaffId = randomUUID();
  const approvalRequestId = randomUUID();
  const approval = await withTestGuardDisabled(prisma, 'staff_role_approvals', 'staff_role_approvals_a2_guard', (tx) =>
    tx.staffRoleApproval.create({
      data: {
        id: approvalId,
        kind: 'A2_MAKER_CHECKER',
        roleKey,
        approvalReference: 'CHG-SYNTHETIC-RBAC',
        makerStaffId,
        checkerStaffId,
        approvalRequestId,
        approvedAt: opts.now,
        authzEvidence: testSealer.seal('staff_role_approvals', 'I', approvalId, {
          kind: 'A2_MAKER_CHECKER',
          roleKey,
          approvalRequestId,
          makerStaffId,
          checkerStaffId,
        }),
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

// ── A2-FAS: sealing fixture client ─────────────────────────────────────────────────────────────────────────────────

/** The evidence each protected model needs — mirrors the guards in 20261210120000_admin_a2_authz_evidence_boundary. */
const EVIDENCE_SPEC: Record<string, { table: EvidenceTable; insert: string[]; ts: string[]; digest: string[] }> = {
  StaffSession: {
    table: 'staff_sessions',
    insert: ['staffAccountId', 'tokenHash', 'factorId', 'amr', 'recoveryCodeUsed', 'mfaVerifiedAt', 'createdAt', 'absoluteExpiresAt', 'ipClassHash'],
    ts: ['mfaVerifiedAt', 'createdAt', 'absoluteExpiresAt'],
    digest: [],
  },
  StaffStepUpGrant: {
    table: 'staff_step_up_grants',
    insert: ['staffAccountId', 'sessionId', 'challengeId', 'tokenHash', 'operation', 'targetType', 'targetId', 'targetVersion', 'payloadHash', 'expiresAt', 'createdAt'],
    ts: ['expiresAt', 'createdAt'],
    digest: [],
  },
  AdminApprovalRequest: {
    table: 'admin_approval_requests',
    insert: ['action', 'targetType', 'targetId', 'targetStaffId', 'targetVersion', 'payloadHash', 'makerKind', 'makerStaffId', 'makerSessionId',
      'makerAuthorityKeyId', 'makerSignatureHash', 'makerPermission', 'checkerPermission', 'authorizationMode', 'emergency', 'expiresAt'],
    ts: ['expiresAt', 'decidedAt'],
    digest: [],
  },
  StaffRoleAssignment: { table: 'staff_role_assignments', insert: ['staffAccountId', 'roleKey', 'status', 'grantedApprovalId', 'bootstrap'], ts: [], digest: [] },
  StaffRoleApproval: { table: 'staff_role_approvals', insert: ['kind', 'roleKey', 'approvalRequestId', 'makerStaffId', 'checkerStaffId'], ts: [], digest: [] },
  StaffAccount: { table: 'staff_accounts', insert: ['email', 'normalizedEmail', 'status', 'passwordHash', 'isBootstrapIdentity'], ts: [], digest: ['passwordHash'] },
  StaffMfaFactor: { table: 'staff_mfa_factors', insert: ['staffAccountId', 'type', 'status'], ts: [], digest: [] },
  StaffPasswordReset: { table: 'staff_password_resets', insert: ['staffAccountId', 'tokenHash', 'expiresAt'], ts: ['expiresAt'], digest: [] },
  StaffAuthChallenge: {
    table: 'staff_auth_challenges',
    insert: ['staffAccountId', 'purpose', 'tokenHash', 'ipClassHash', 'enrolmentFactorId', 'passwordVerifiedAt', 'expiresAt'],
    ts: ['passwordVerifiedAt', 'expiresAt'],
    digest: [],
  },
};

function claimOf(spec: (typeof EVIDENCE_SPEC)[string], col: string, v: unknown): ClaimValue {
  if (v === undefined || v === null) return null;
  if (spec.ts.includes(col)) return v instanceof Date ? v.getTime() : new Date(v as string).getTime();
  if (spec.digest.includes(col)) return digest(String(v));
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'bigint') return Number(v);
  return v as ClaimValue;
}

/** Literal @default values (and now()/uuid()) from the Prisma datamodel, so a fixture's claim matches the stored row. */
function fillDefaults(model: string, data: Record<string, unknown>, cols: string[]): void {
  const m = Prisma.dmmf.datamodel.models.find((x) => x.name === model);
  if (!m) return;
  for (const col of ['id', 'createdAt', ...cols]) {
    if (data[col] !== undefined) continue;
    const f = m.fields.find((x) => x.name === col);
    if (!f) continue;
    const d = f.default as unknown;
    if (d && typeof d === 'object' && 'name' in (d as object)) {
      const fn = (d as { name: string }).name;
      if (fn === 'uuid') data[col] = randomUUID();
      else if (fn === 'now') data[col] = new Date();
    } else if (d !== undefined) data[col] = d;
    else if (!f.isRequired) data[col] = null;
  }
  // Database-generated ids (dbgenerated gen_random_uuid()) are made client-side so the claim can bind to them.
  if (data.id === undefined) data.id = randomUUID();
}

/** A consumed step-up grant that a guard would accept as the x-binding (fixtures only; the guard re-checks it). */
async function findGrant(base: PrismaClient | PrismaService, where: Prisma.StaffStepUpGrantWhereInput): Promise<string | undefined> {
  const g = await base.staffStepUpGrant.findFirst({ where: { ...where, consumedAt: { not: null } }, orderBy: { createdAt: 'desc' }, select: { id: true } });
  return g?.id;
}

/**
 * Owner FIXTURE client that seals writes to the nine protected tables with the synthetic test key, the way the real
 * verifier would after its checks. Suites that characterise OTHER guards (approval shapes, IR invariants, origin
 * guards) keep their meaning: the evidence guard fires last (zz_), so their own guard still refuses first. Suites that
 * prove the evidence boundary itself never use this client (they write through the runtime role, unsealed or with
 * fabricated evidence). Only create/update are sealed; updateMany on a widening transition is refused, as in production.
 */
export function sealingFixtureClient(base: PrismaService | PrismaClient, sealer: Pick<AuthzEvidenceSealer, 'seal'> = testSealer) {
  return (base as PrismaClient).$extends({
    query: {
      $allModels: {
        async create({ model, args, query }) {
          const spec = EVIDENCE_SPEC[model];
          const data = args.data as Record<string, unknown>;
          if (!spec || data.authzEvidence !== undefined) return query(args);
          if (model === 'StaffMfaFactor' && (data.status ?? 'PENDING') === 'PENDING') return query(args);
          if (model === 'StaffAuthChallenge' && data.purpose === 'STEP_UP') return query(args);
          fillDefaults(model, data, spec.insert);
          const c: Record<string, ClaimValue> = {};
          for (const col of spec.insert) c[col] = claimOf(spec, col, data[col]);
          let x: Record<string, string> | undefined;
          if (model === 'AdminApprovalRequest' && data.makerKind === 'STAFF') {
            const ops = [`governance.request.${String(data.action)}`, ...(data.action === 'STAFF_RECOVERY_COMPLETE' ? ['governance.recovery.authorize'] : [])];
            const g = await findGrant(base, {
              staffAccountId: data.makerStaffId as string,
              sessionId: (data.makerSessionId as string | null) ?? undefined,
              operation: { in: ops },
              payloadHash: data.payloadHash as string,
              targetVersion: data.targetVersion as number,
              ...(data.action === 'STAFF_INVITE'
                ? { targetType: 'staff_directory', targetId: 'invite' }
                : { targetType: data.targetType as string, targetId: data.targetId as string }),
            });
            if (g) x = { makerGrant: g };
          }
          data.authzEvidence = sealer.seal(spec.table, 'I', String(data.id), c, x);
          return query(args);
        },
        async update({ model, args, query }) {
          const spec = EVIDENCE_SPEC[model];
          const data = args.data as Record<string, unknown>;
          if (!spec || data.authzEvidence !== undefined) return query(args);
          const delegate = (base as unknown as Record<string, { findUnique(a: unknown): Promise<Record<string, unknown> | null> }>)[model[0].toLowerCase() + model.slice(1)];
          const row = await delegate.findUnique({ where: args.where });
          if (!row) return query(args);
          const merged = { ...row, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v === null || typeof v !== 'object' || v instanceof Date || Array.isArray(v))) };
          let cols: string[] = [];
          let x: Record<string, string> | undefined;
          if (model === 'StaffAccount') {
            if (data.status !== undefined && data.status !== row.status && ['ACTIVE', 'PENDING_MFA'].includes(String(data.status))) cols.push('status');
            if (data.passwordHash !== undefined && data.passwordHash !== null && data.passwordHash !== row.passwordHash) cols.push('passwordHash');
            for (const k of ['email', 'normalizedEmail', 'isBootstrapIdentity']) if (data[k] !== undefined && data[k] !== row[k]) cols.push(k);
          } else if (model === 'StaffMfaFactor' && data.status === 'ACTIVE' && row.status !== 'ACTIVE') {
            cols = ['staffAccountId', 'status'];
          } else if (model === 'StaffAuthChallenge' && data.purpose === 'LOGIN' && row.purpose !== 'LOGIN') {
            cols = ['staffAccountId', 'purpose'];
          } else if (model === 'AdminApprovalRequest' && data.status === 'APPROVED' && row.status !== 'APPROVED') {
            cols = ['status', 'checkerKind', 'checkerStaffId', 'checkerSessionId', 'authorizationMode', 'authorityKeyId', 'authoritySignatureHash', 'decidedAt'];
            if (merged.checkerKind === 'STAFF') {
              const g = await findGrant(base, {
                staffAccountId: merged.checkerStaffId as string,
                sessionId: (merged.checkerSessionId as string | null) ?? undefined,
                operation: 'governance.approve',
                targetType: 'admin_approval_request',
                targetId: String(row.id),
                targetVersion: row.version as number,
              });
              if (g) x = { checkerGrant: g };
            }
            if (merged.checkerKind === 'SINGLE_AUTHORIZER') {
              const details = (data.decisionDetails ?? row.decisionDetails) as Record<string, unknown> | null;
              const g = details && typeof details.authorizerStepUpGrantId === 'string' ? details.authorizerStepUpGrantId : undefined;
              if (g) x = { authorizerGrant: g };
            }
          }
          if (cols.length === 0) return query(args);
          const c: Record<string, ClaimValue> = {};
          for (const col of cols) c[col] = claimOf(spec, col, merged[col]);
          data.authzEvidence = sealer.seal(spec.table, 'U', String(row.id), c, x);
          return query(args);
        },
      },
    },
  });
}
