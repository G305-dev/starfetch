import { Prisma, PrismaClient } from '@prisma/client';
import { spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { StaffMfaService } from '../src/modules/admin/auth/services/staff-mfa.service';
import { AuthzEvidenceSealer, ClaimValue } from '../src/modules/admin/authz/authz-evidence';
import {
  AdminTestApp,
  approveRoleDefinitionForTest,
  cleanAdminTables,
  createAdminTestApp,
  makeAdminEnv,
  SeededStaff,
  seedActiveStaff,
  setCookies,
  SignedAdminClient,
  TEST_AUTHZ_EVIDENCE_KEY,
  TEST_AUTHZ_EVIDENCE_KEY_ID,
  testSealer,
} from './utils/admin-test-kit';

/**
 * A2-FAS — database authorization boundary (synthetic data, isolated test database only).
 *
 * QUESTION (A2-WS TB-02/TB-03): can the restricted runtime role (`starfetch_app`), holding ONLY its database
 * credential, fabricate the rows the database accepts as proof of MFA, step-up and an independent second person?
 *
 * A2-WS answer: yes (characterized). A2-FAS answer, asserted here: NO. Every widening write to the nine protected
 * tables must carry evidence MACed with ADMIN_AUTHZ_EVIDENCE_KEY — a key held by the backend/CLI process environment
 * and, inside PostgreSQL, only by the NOLOGIN custody role `starfetch_authz` (schema `admin_authz`) that the runtime
 * role can neither read nor become. The SECURITY DEFINER guards verify the MAC, the binding (table, operation, row,
 * every protected column value), freshness, and single use (append-only ledger, UNIQUE(mac)).
 *
 * What this does NOT claim (see docs/admin/ADMIN_A2_AUTHZ_BOUNDARY.md): a compromised BACKEND process holds the key
 * and can mint evidence. That case is not prevented by the database; it is RECORDED in a ledger the runtime role
 * cannot rewrite, and reconciled by the separately credentialed auditor and exported to the external audit sink.
 *
 * Writes that try to forge go through `rt` — a separate connection AS THE RUNTIME ROLE (`t.prisma` is the owner
 * fixture connection under the restricted harness). The auditor checks go through `aud` (auditor credential).
 */
const RUNTIME_URL = process.env.ADMIN_TEST_APP_DATABASE_URL?.trim();
const CLI_URL = process.env.ADMIN_TEST_CLI_DATABASE_URL?.trim();
const AUDITOR_URL =
  process.env.ADMIN_TEST_AUDITOR_DATABASE_URL?.trim() || 'postgresql://starfetch_admin_auditor:sf_aud_sandbox_pw@127.0.0.1:5432/starfetch_test?schema=public';
// Only meaningful against the restricted runtime role: the owner can trivially write anything. Without the restricted
// harness the suite is skipped (reported as skipped, never as passed).
const describeRestricted = RUNTIME_URL ? describe : describe.skip;

const OP_RECOVERY = 'governance.recovery.authorize';
/** A key the database does not know — what an attacker without the evidence key can produce at best. */
const attacker = new AuthzEvidenceSealer(TEST_AUTHZ_EVIDENCE_KEY_ID, randomBytes(32));

/** Hand-built evidence with full control of every claim field (to probe the verifier's individual checks). */
function craft(key: Buffer, kid: string, claim: Record<string, unknown>): string {
  const bytes = Buffer.from(JSON.stringify(claim), 'utf8');
  return `v1.${kid}.${bytes.toString('base64url')}.${AuthzEvidenceSealer.mac(key, bytes)}`;
}

/** Expects a refusal whose database message matches `re` (SQLSTATE 42501 for both privilege and boundary refusals). */
async function refusedWith(p: Promise<unknown>, re: RegExp): Promise<string> {
  let msg = '';
  try {
    await p;
  } catch (e) {
    msg = String((e as Error).message);
  }
  expect(msg).toMatch(re);
  return msg;
}

/** Raw query with BigInt → string (jest workers cannot serialize BigInt in failure messages). */
async function q<T = Record<string, unknown>>(db: PrismaClient, sql: string, ...args: unknown[]): Promise<T[]> {
  const rows = await db.$queryRawUnsafe<Record<string, unknown>[]>(sql, ...args);
  return rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]))) as T[];
}

/** Highest ledger seq. ledger_entries() returns at most 10 000 rows per call, so page through (the ledger only grows). */
async function ledgerMaxSeq(db: PrismaClient): Promise<number> {
  let from = 0;
  for (;;) {
    const [r] = await q<{ m: string | null; n: string }>(db, `SELECT max("seq")::bigint AS m, count(*)::bigint AS n FROM "admin_authz"."ledger_entries"($1, 10000)`, from);
    if (r.m === null) return from;
    from = Number(r.m);
    if (Number(r.n) < 10000) return from;
  }
}

const REQUIRED = /AUTHZ_EVIDENCE_REQUIRED/;
const INVALID = /AUTHZ_EVIDENCE_INVALID/;
const BOUNDARY = /AUTHZ_BOUNDARY/;
const DENIED = /permission denied/;

describeRestricted('Admin A2-FAS database authorization boundary (TB-01 … TB-17; restricted runtime role)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let rt: PrismaClient;
  let aud: PrismaClient;
  let n = 0;
  const email = () => `tb${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;
  const hex = () => randomBytes(32).toString('hex');

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv(), {
      ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1',
      ADMIN_EMERGENCY_RECOVERY_ENABLED: undefined,
      ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: undefined,
    });
    c = new SignedAdminClient(t);
    rt = new PrismaClient({ datasources: { db: { url: RUNTIME_URL! } } });
    aud = new PrismaClient({ datasources: { db: { url: AUDITOR_URL } } });
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
    t.clock.set(Date.UTC(2026, 10, 28, 9, 0, 0));
    // Evidence freshness is deliberately based on real wall time, NOT the synthetic auth clock.
    // If the test VM/laptop has suspended or its clock drifted, fail with diagnostics; never mint stale
    // evidence or widen the database's freshness limits to make the test pass.
    const before = Date.now();
    const [sample] = await t.prisma.$queryRaw<{ epochMs: string }[]>`
      SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::text AS "epochMs"`;
    const after = Date.now();
    const pg = Number(sample?.epochMs);
    if (!Number.isFinite(pg) || after < before || after - before > 10_000 || pg < before - 2_000 || pg > after + 2_000) {
      throw new Error(`AUTHZ_TEST_CLOCK_UNSTABLE: Node before=${before}, PostgreSQL=${pg}, Node after=${after}. Keep the test machine awake and check its clock; no freshness limit changed.`);
    }
  });
  afterAll(async () => {
    await rt?.$disconnect();
    await aud?.$disconnect();
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  async function whoAmI(db: PrismaClient): Promise<{ user: string; superuser: boolean }> {
    const rows = await db.$queryRaw<{ u: string; s: boolean }[]>`SELECT current_user::text AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s`;
    return { user: rows[0].u, superuser: rows[0].s };
  }

  async function restrictViaRecoveryCode(s: SeededStaff): Promise<string> {
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, s.staffId, t.clock.now()));
    const login = await c.send('POST', '/api/v1/admin/auth/login', { body: { email: s.email, password: s.password } }).expect(200);
    const ck = setCookies(login);
    const r = await c.send('POST', '/api/v1/admin/auth/mfa/recovery', { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)!, body: { code: codes[0] } });
    expect([r.status, r.body.error?.code]).toEqual([403, 'RECOVERY_SECURITY_REVIEW_REQUIRED']);
    return (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).recoveryReviewAuthorizationId!;
  }

  function sessionData(staffId: string, factorId: string, now: Date) {
    return {
      id: randomUUID(), staffAccountId: staffId, tokenHash: hex(), factorId, amr: ['pwd', 'mfa', 'otp'], recoveryCodeUsed: false,
      mfaVerifiedAt: now, createdAt: now, lastActivityAt: now, idleExpiresAt: new Date(now.getTime() + 900e3),
      absoluteExpiresAt: new Date(now.getTime() + 8 * 3600e3), ipClassHash: 'a'.repeat(64), ipClassLabel: 'synthetic',
    };
  }

  function sessionClaims(d: ReturnType<typeof sessionData>): Record<string, ClaimValue> {
    return {
      staffAccountId: d.staffAccountId, tokenHash: d.tokenHash, factorId: d.factorId, amr: d.amr, recoveryCodeUsed: d.recoveryCodeUsed,
      mfaVerifiedAt: d.mfaVerifiedAt.getTime(), createdAt: d.createdAt.getTime(), absoluteExpiresAt: d.absoluteExpiresAt.getTime(), ipClassHash: d.ipClassHash,
    };
  }

  /** A genuine session of `s` (what the MFA verifier writes after a real TOTP check), via the sealing owner fixture. */
  async function realSession(s: SeededStaff, now = t.clock.now()): Promise<string> {
    const d = sessionData(s.staffId, s.factorId, now);
    await t.fx.staffSession.create({ data: d });
    return d.id;
  }

  /** A genuine consumed step-up grant (verifier-sealed), as left behind by a real step-up + governance request. */
  async function realGrant(s: SeededStaff, sessionId: string, operation: string, target: { type: string; id: string; version: number }, payloadHash: string) {
    const now = t.clock.now();
    const g = await t.fx.staffStepUpGrant.create({
      data: {
        staffAccountId: s.staffId, sessionId, challengeId: randomUUID(), tokenHash: hex(), operation, targetType: target.type, targetId: target.id,
        targetVersion: target.version, payloadHash, expiresAt: new Date(now.getTime() + 300e3), createdAt: now,
      },
    });
    await rt.staffStepUpGrant.update({ where: { id: g.id }, data: { consumedAt: now } }); // consumption is restrictive: no evidence
    return g.id;
  }

  async function passwordReset(staffId: string, evidence?: string, id = randomUUID(), tokenHash = hex(), expiresAt = new Date(Date.now() + 1200e3)) {
    return rt.staffPasswordReset.create({ data: { id, staffAccountId: staffId, tokenHash, expiresAt, createdAt: new Date(), authzEvidence: evidence } });
  }

  /** Runs the monitoring job (separate process, as in production) against `dir`. */
  function runMonitor(dir: string, url: string, extra: string[] = []) {
    const r = spawnSync(process.execPath, [join(__dirname, '..', 'scripts', 'admin-authz-monitor.mjs'), '--dir', dir, ...extra], {
      env: { ...process.env, ADMIN_AUDITOR_DATABASE_URL: url },
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024, // incident summaries can be large (one finding per affected entry)
    });
    const line = r.stdout.trim().split('\n').pop() ?? '{}';
    type Finding = { finding: string; seq?: string; batch?: number; fields?: string[]; detail?: string };
    return {
      code: r.status,
      out: JSON.parse(line) as Record<string, unknown> & { exportHead?: unknown; exportFindings?: Finding[]; reconcileFindings?: unknown[]; ledgerProblems?: unknown[]; lateEntries?: string[]; exported?: number; error?: string },
    };
  }

  /** Every exported ledger record in `dir` (batch header lines skipped). */
  function exportedRecords(dir: string): Record<string, string>[] {
    return readdirSync(dir)
      .filter((f) => /^batch-\d{10}\.ndjson$/.test(f))
      .sort()
      .flatMap((f) => readFileSync(join(dir, f), 'utf8').trim().split('\n').slice(1))
      .map((l) => JSON.parse(l) as Record<string, string>);
  }

  /**
   * Ledger access as the fixture owner WITHOUT superuser rights: the owner holds no privilege in admin_authz and only
   * reaches it through its non-inherited SET membership in the custody role (residual risk R1, as in production).
   */
  async function asCustody<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return t.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "starfetch_authz"`);
      return fn(tx);
    });
  }

  async function ledgerSeqOf(rowId: string): Promise<string> {
    const r = await asCustody((tx) => tx.$queryRawUnsafe<{ seq: bigint }[]>('SELECT "seq" FROM "admin_authz"."evidence_ledger" WHERE "rowId" = $1 ORDER BY "seq" DESC LIMIT 1', rowId));
    return String(r[0].seq);
  }

  // ── TB-01 ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  it('TB-01 the forged writes run as the restricted runtime role (not superuser, not the owner, not the custody role)', async () => {
    const me = await whoAmI(rt);
    expect(me.superuser).toBe(false);
    expect(me.user).toBe(decodeURIComponent(new URL(RUNTIME_URL!).username));
    const owner = await whoAmI(t.prisma as unknown as PrismaClient);
    expect(me.user).not.toBe(owner.user);
    const custody = await rt.$queryRaw<{ m: boolean; r: boolean }[]>`
      SELECT pg_has_role(current_user, 'starfetch_authz', 'MEMBER') AS m, has_schema_privilege(current_user, 'admin_authz', 'USAGE') AS r`;
    expect(custody[0]).toEqual({ m: false, r: false });
    await refusedWith(rt.$queryRawUnsafe(`SELECT "secret" FROM "admin_authz"."evidence_keys"`), DENIED);
    await refusedWith(rt.$executeRawUnsafe(`SET ROLE "starfetch_authz"`), DENIED);
  });

  // ── TB-02 / TB-03: the A2-WS characterizations, now refusal regressions ───────────────────────────────────────────

  it('TB-02 REFUSED: the runtime role can no longer fabricate a session, a step-up grant or a single-authorizer recovery approval without TOTP', async () => {
    const now = t.clock.now();
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const authId = await restrictViaRecoveryCode(sa2);
    const v = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).version;
    expect(await t.prisma.staffAuthChallenge.count({ where: { staffAccountId: sa1.staffId } })).toBe(0);

    // 1. Session: no evidence / attacker-keyed evidence / evidence under an unknown key id.
    const d = sessionData(sa1.staffId, sa1.factorId, now);
    await refusedWith(rt.staffSession.create({ data: d }), REQUIRED);
    await refusedWith(rt.staffSession.create({ data: { ...d, authzEvidence: attacker.seal('staff_sessions', 'I', d.id, sessionClaims(d)) } }), INVALID);
    const other = new AuthzEvidenceSealer('authz-attacker-1', randomBytes(32));
    await refusedWith(rt.staffSession.create({ data: { ...d, authzEvidence: other.seal('staff_sessions', 'I', d.id, sessionClaims(d)) } }), INVALID);
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: sa1.staffId } })).toBe(0);

    // 2. Even riding a GENUINE live session of SA-1, a grant cannot be fabricated or created pre-consumed.
    const sessionId = await realSession(sa1);
    const payloadHash = 'd'.repeat(64);
    const grant = {
      id: randomUUID(), staffAccountId: sa1.staffId, sessionId, challengeId: randomUUID(), tokenHash: hex(), operation: OP_RECOVERY,
      targetType: 'staff_account', targetId: sa2.staffId, targetVersion: v, payloadHash, expiresAt: new Date(now.getTime() + 300e3), createdAt: now,
    };
    await refusedWith(rt.staffStepUpGrant.create({ data: grant }), REQUIRED);
    await refusedWith(rt.staffStepUpGrant.create({ data: { ...grant, consumedAt: now } }), BOUNDARY);

    // 3. The approval request and the single-authorizer approval.
    const payload = { recoveryAuthorizationId: authId, identityVerification: { method: 'VIDEO_CALL', reference: 'FORGED-CASE' } };
    const req = {
      id: randomUUID(), action: 'STAFF_RECOVERY_COMPLETE', targetType: 'staff_account', targetId: sa2.staffId, targetStaffId: sa2.staffId, targetVersion: v, payload, payloadHash,
      reason: 'Forged by the runtime role.', makerKind: 'STAFF' as const, makerStaffId: sa1.staffId, makerSessionId: sessionId, makerPermission: 'staff.mfa.reset.request',
      checkerPermission: 'staff.mfa.reset.approve', idempotencyKey: key(), expiresAt: new Date(now.getTime() + 3600e3), createdAt: now,
    };
    await refusedWith(rt.adminApprovalRequest.create({ data: req }), REQUIRED);
    // A genuine request (real maker grant) exists: approving it as SINGLE_AUTHORIZER still needs the verifier's evidence.
    const makerGrant = await realGrant(sa1, sessionId, OP_RECOVERY, { type: 'staff_account', id: sa2.staffId, version: v }, payloadHash);
    await t.fx.adminApprovalRequest.create({ data: { ...req, idempotencyKey: key() } });
    expect(makerGrant).toBeTruthy();
    const approve = {
      status: 'APPROVED' as const, version: 2, checkerKind: 'SINGLE_AUTHORIZER' as const, decisionReason: 'Forged single authorization.',
      decisionDetails: { identityVerified: true, authorizerStepUpGrantId: makerGrant }, decidedAt: now, executedAt: now,
    };
    await refusedWith(rt.adminApprovalRequest.update({ where: { id: req.id }, data: approve }), REQUIRED);
    const claims = { status: 'APPROVED', checkerKind: 'SINGLE_AUTHORIZER', checkerStaffId: null, checkerSessionId: null, authorizationMode: 'STANDARD_MAKER_CHECKER_V1', authorityKeyId: null, authoritySignatureHash: null, decidedAt: now.getTime() };
    await refusedWith(rt.adminApprovalRequest.update({ where: { id: req.id }, data: { ...approve, authzEvidence: attacker.seal('admin_approval_requests', 'U', req.id, claims) } }), INVALID);
    // Even GENUINELY keyed evidence (a compromised backend) must name the authorizer's consumed recovery grant — the
    // same one the decision record names; a different or non-existent grant is refused.
    await refusedWith(
      t.fx.adminApprovalRequest.update({ where: { id: req.id }, data: { ...approve, authzEvidence: testSealer.seal('admin_approval_requests', 'U', req.id, claims, { authorizerGrant: randomUUID() }) } }),
      BOUNDARY,
    );
    await refusedWith(
      t.fx.adminApprovalRequest.update({
        where: { id: req.id },
        data: { ...approve, decisionDetails: { identityVerified: true, authorizerStepUpGrantId: randomUUID() }, authzEvidence: testSealer.seal('admin_approval_requests', 'U', req.id, claims, { authorizerGrant: makerGrant }) },
      }),
      /./,
    );
        // Re-presenting the request's own (genuine, insert) evidence is not fresh checker evidence.
    const own = (await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: req.id } })).authzEvidence!;
    await refusedWith(rt.adminApprovalRequest.update({ where: { id: req.id }, data: { ...approve, authzEvidence: own } }), REQUIRED);
    // …and genuine evidence minted for a DIFFERENT row (e.g. copied from another request's approval) is mis-bound.
    await refusedWith(
      rt.adminApprovalRequest.update({ where: { id: req.id }, data: { ...approve, authzEvidence: testSealer.seal('admin_approval_requests', 'U', randomUUID(), claims) } }),
      /bound to a different/,
    );

    // 4. The downstream recovery transition still refuses a non-approved request; SA-2 stays restricted.
    await refusedWith(
      rt.staffRecoveryAuthorization.update({ where: { id: authId }, data: { status: 'RECOVERY_APPROVED_REENROLMENT_PENDING', approvalRequestId: req.id, approvedAt: now } }),
      /./,
    );
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe('PENDING');
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).recoveryReviewAuthorizationId).toBe(authId);
  });

  it('TB-03 REFUSED: the runtime role can no longer record a maker-checker approval by a "checker" who never acted, nor assign a role', async () => {
    const now = t.clock.now();
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now });
    const maker = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const checker = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const target = await seedActiveStaff(t, email(), ['AUDITOR']);
    const v = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: target.staffId } })).version;
    const payloadHash = 'e'.repeat(64);
    const req = {
      id: randomUUID(), action: 'STAFF_ROLE_GRANT', targetType: 'staff_account', targetId: target.staffId, targetStaffId: target.staffId, targetVersion: v,
      payload: { roleKey: 'SUPER_ADMIN' }, payloadHash, reason: 'Role grant request.', makerKind: 'STAFF' as const, makerStaffId: maker.staffId,
      makerPermission: 'staff.role.assign.request', checkerPermission: 'staff.permissions.approve', idempotencyKey: key(), expiresAt: new Date(now.getTime() + 3600e3), createdAt: now,
    };
    await refusedWith(rt.adminApprovalRequest.create({ data: req }), REQUIRED);

    // Genuine maker request (maker has a real session and a consumed request grant).
    const makerSession = await realSession(maker);
    await realGrant(maker, makerSession, 'governance.request.STAFF_ROLE_GRANT', { type: 'staff_account', id: target.staffId, version: v }, payloadHash);
    await t.fx.adminApprovalRequest.create({ data: { ...req, makerSessionId: makerSession } });

    const approve = { status: 'APPROVED' as const, version: 2, checkerKind: 'STAFF' as const, checkerStaffId: checker.staffId, decisionReason: 'Forged checker decision.', decidedAt: now, executedAt: now };
    // (a) no evidence, (b) attacker-keyed evidence.
    await refusedWith(rt.adminApprovalRequest.update({ where: { id: req.id }, data: approve }), REQUIRED);
    const claims = { status: 'APPROVED', checkerKind: 'STAFF', checkerStaffId: checker.staffId, checkerSessionId: null, authorizationMode: 'STANDARD_MAKER_CHECKER_V1', authorityKeyId: null, authoritySignatureHash: null, decidedAt: now.getTime() };
    await refusedWith(rt.adminApprovalRequest.update({ where: { id: req.id }, data: { ...approve, authzEvidence: attacker.seal('admin_approval_requests', 'U', req.id, claims) } }), INVALID);
    // (c) Even GENUINELY keyed evidence (i.e. a compromised backend) cannot approve without the checker's consumed
    //     governance.approve grant for this request and version: the guard re-checks the step-up binding.
    await refusedWith(
      t.fx.adminApprovalRequest.update({ where: { id: req.id }, data: { ...approve, authzEvidence: testSealer.seal('admin_approval_requests', 'U', req.id, claims) } }),
      BOUNDARY,
    );
    // The role assignment the forged approval would have produced: refused by the A2 origin guard (no executed approval)…
    const ra = { staffAccountId: target.staffId, roleKey: 'SUPER_ADMIN', status: 'ACTIVE' as const, activatedAt: now, grantedApprovalId: req.id };
    await refusedWith(rt.staffRoleAssignment.create({ data: ra }), /AUTHZ_EVIDENCE_REQUIRED|requires an executed independent approval/);
    // …and independently by the evidence guard: with the origin guard switched off (owner DDL, rolled back), an unsealed
    // assignment — ordinary or bootstrap — is still refused, even for the table owner.
    for (const row of [ra, { staffAccountId: target.staffId, roleKey: 'SUPER_ADMIN', status: 'ACTIVE' as const, activatedAt: now, bootstrap: true }]) {
      await refusedWith(
        t.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`ALTER TABLE "staff_role_assignments" DISABLE TRIGGER "staff_role_assignments_origin_guard"`);
          await tx.staffRoleAssignment.create({ data: row });
        }),
        REQUIRED,
      );
    }
    // Maker == checker stays refused, even with valid evidence.
    const self = { ...approve, checkerStaffId: maker.staffId };
    await refusedWith(
      t.fx.adminApprovalRequest.update({ where: { id: req.id }, data: { ...self, authzEvidence: testSealer.seal('admin_approval_requests', 'U', req.id, { ...claims, checkerStaffId: maker.staffId }) } }),
      /./,
    );
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe('PENDING');
    expect(await t.prisma.staffRoleAssignment.count({ where: { staffAccountId: target.staffId, roleKey: 'SUPER_ADMIN' } })).toBe(0);
  });

  // ── TB-04: the HMAC primitive ─────────────────────────────────────────────────────────────────────────────────────

  it('TB-04 the in-database HMAC-SHA256 matches RFC 4231 test cases 1, 2, 6, 7 and Node for random inputs', async () => {
    const vectors: Array<[string, string, string]> = [
      ['0b'.repeat(20), Buffer.from('Hi There').toString('hex'), 'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7'],
      [Buffer.from('Jefe').toString('hex'), Buffer.from('what do ya want for nothing?').toString('hex'), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'],
      ['aa'.repeat(131), Buffer.from('Test Using Larger Than Block-Size Key - Hash Key First').toString('hex'), '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54'],
      [
        'aa'.repeat(131),
        Buffer.from('This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.').toString('hex'),
        '9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2',
      ],
    ];
    for (let i = 0; i < 6; i += 1) {
      const k = randomBytes(16 + i * 17);
      const m = randomBytes(i * 50);
      vectors.push([k.toString('hex'), m.toString('hex'), createHmac('sha256', k).update(m).digest('hex')]);
    }
    // Executed as the custody role (the only role with EXECUTE; the fixture owner may SET ROLE to it in the sandbox).
    const got = await t.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "starfetch_authz"`);
      const out: string[] = [];
      for (const [k, m] of vectors) {
        const r = await tx.$queryRawUnsafe<{ h: string }[]>(`SELECT encode("admin_authz"."hmac_sha256"(decode($1, 'hex'), decode($2, 'hex')), 'hex') AS h`, m, k);
        out.push(r[0].h);
      }
      return out;
    });
    expect(got).toEqual(vectors.map((v) => v[2]));
    // The runtime role cannot even call it (no oracle).
    await refusedWith(rt.$queryRawUnsafe(`SELECT "admin_authz"."hmac_sha256"('\\x00'::bytea, '\\x00'::bytea)`), DENIED);
  });

  // ── TB-05: every verifier check, one at a time ────────────────────────────────────────────────────────────────────

  it('TB-05 the verifier refuses missing, malformed, wrong-key, unknown-kid, retired-kid, stale, future, mis-bound, incomplete and tampered evidence; accepts genuine evidence once', async () => {
    const s = await seedActiveStaff(t, email());
    const id = randomUUID();
    const tokenHash = hex();
    const expiresAt = new Date(Date.now() + 1200e3);
    const claimsOf = (o: Partial<Record<string, ClaimValue>> = {}) => ({ staffAccountId: s.staffId, tokenHash, expiresAt: expiresAt.getTime(), ...o });
    const base = (o: Record<string, unknown> = {}) => ({ v: 1, t: 'staff_password_resets', op: 'I', id, iat: Date.now(), n: randomBytes(16).toString('base64url'), c: claimsOf(), ...o });
    const K = TEST_AUTHZ_EVIDENCE_KEY;
    const kid = TEST_AUTHZ_EVIDENCE_KEY_ID;

    await refusedWith(passwordReset(s.staffId, undefined, id, tokenHash, expiresAt), REQUIRED);
    await refusedWith(passwordReset(s.staffId, 'v1.authz-test-1.not-a-claim', id, tokenHash, expiresAt), INVALID);
    await refusedWith(passwordReset(s.staffId, craft(randomBytes(32), kid, base()), id, tokenHash, expiresAt), /does not verify/);
    await refusedWith(passwordReset(s.staffId, craft(K, 'authz-unknown-9', base()), id, tokenHash, expiresAt), /unknown or retired/);
    // A retired key no longer verifies (key rotation: install new → deploy → retire old).
    const retired = `authz-retired-${randomBytes(4).toString('hex')}`;
    const rk = randomBytes(32);
    await t.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "starfetch_authz"`);
      await tx.$executeRawUnsafe(`INSERT INTO "admin_authz"."evidence_keys" ("kid", "secret", "status", "retiredAt") VALUES ($1, $2, 'RETIRED', now())`, retired, rk);
    });
    await refusedWith(passwordReset(s.staffId, craft(rk, retired, base()), id, tokenHash, expiresAt), /unknown or retired/);
    await refusedWith(passwordReset(s.staffId, craft(K, kid, base({ iat: Date.now() - 301_000 })), id, tokenHash, expiresAt), /not fresh/);
    await refusedWith(passwordReset(s.staffId, craft(K, kid, base({ iat: Date.now() + 60_000 })), id, tokenHash, expiresAt), /not fresh/);
    await refusedWith(passwordReset(s.staffId, craft(K, kid, base({ n: 'short' })), id, tokenHash, expiresAt), /bound to a different/);
    await refusedWith(passwordReset(s.staffId, craft(K, kid, base({ t: 'staff_sessions' })), id, tokenHash, expiresAt), /bound to a different/);
    await refusedWith(passwordReset(s.staffId, craft(K, kid, base({ op: 'U' })), id, tokenHash, expiresAt), /bound to a different/);
    await refusedWith(passwordReset(s.staffId, craft(K, kid, base({ id: randomUUID() })), id, tokenHash, expiresAt), /bound to a different/);
    await refusedWith(passwordReset(s.staffId, craft(K, kid, base({ c: { staffAccountId: s.staffId, tokenHash } })), id, tokenHash, expiresAt), /does not cover column expiresAt/);
    // Tampering: genuine evidence, but the written row differs from what was verified (token, staff member, expiry).
    const genuine = craft(K, kid, base());
    await refusedWith(passwordReset(s.staffId, genuine, id, hex(), expiresAt), /column tokenHash differs/);
    const victim = await seedActiveStaff(t, email());
    await refusedWith(passwordReset(victim.staffId, genuine, id, tokenHash, expiresAt), /column staffAccountId differs/);
    await refusedWith(passwordReset(s.staffId, genuine, id, tokenHash, new Date(expiresAt.getTime() + 60e3)), /column expiresAt differs/);
    // A byte flipped in the claim invalidates the MAC.
    const [v1, k1, b1, m1] = genuine.split('.');
    const flipped = Buffer.from(b1, 'base64url');
    flipped[flipped.length - 3] ^= 1;
    await refusedWith(passwordReset(s.staffId, [v1, k1, flipped.toString('base64url'), m1].join('.'), id, tokenHash, expiresAt), INVALID);

    // Genuine evidence is accepted — even when the runtime role performs the write (it is the backend's ordinary path)…
    await expect(passwordReset(s.staffId, genuine, id, tokenHash, expiresAt)).resolves.toMatchObject({ id });
    // …exactly once: the same evidence is refused for the same row (before the primary-key check) and anywhere else.
    await refusedWith(passwordReset(s.staffId, genuine, id, tokenHash, expiresAt), /AUTHZ_EVIDENCE_REPLAYED/);
    await refusedWith(passwordReset(s.staffId, genuine, randomUUID(), tokenHash, expiresAt), /bound to a different/);
    // After the write only attempts / consumption / revocation may move.
    await refusedWith(rt.staffPasswordReset.update({ where: { id }, data: { expiresAt: new Date(expiresAt.getTime() + 60e3) } }), BOUNDARY);
    await refusedWith(rt.staffPasswordReset.update({ where: { id }, data: { tokenHash: hex() } }), BOUNDARY);
    await expect(rt.staffPasswordReset.update({ where: { id }, data: { attempts: 1, revokedAt: new Date() } })).resolves.toMatchObject({ attempts: 1 });
  });

  // ── TB-06 … TB-09: direct writes per protected table ──────────────────────────────────────────────────────────────

  it('TB-06 sessions and step-up grants: protected columns are immutable, revocation is final, consumption is one-time; restrictive updates need no evidence', async () => {
    const s = await seedActiveStaff(t, email());
    const other = await seedActiveStaff(t, email());
    const sid = await realSession(s);
    await refusedWith(rt.staffSession.update({ where: { id: sid }, data: { tokenHash: hex() } }), BOUNDARY);
    await refusedWith(rt.staffSession.update({ where: { id: sid }, data: { absoluteExpiresAt: new Date(t.clock.now().getTime() + 9 * 3600e3) } }), /./);
    await refusedWith(rt.staffSession.update({ where: { id: sid }, data: { staffAccountId: other.staffId } }), BOUNDARY);
    await refusedWith(rt.staffSession.update({ where: { id: sid }, data: { amr: ['pwd', 'mfa', 'webauthn'] } }), BOUNDARY);
    // factorId moves only to the SAME staff member's ACTIVE factor.
    await refusedWith(rt.staffSession.update({ where: { id: sid }, data: { factorId: other.factorId } }), BOUNDARY);
    const pending = await rt.staffMfaFactor.create({ data: { staffAccountId: s.staffId, type: 'TOTP', status: 'PENDING', secretCiphertext: 'x', secretIv: 'x', secretAuthTag: 'x', keyVersion: 'mfa-v1' } });
    await refusedWith(rt.staffSession.update({ where: { id: sid }, data: { factorId: pending.id } }), BOUNDARY);
    // Activity / idle expiry move freely within the CHECKs; revocation is restrictive and final.
    await expect(rt.staffSession.update({ where: { id: sid }, data: { lastActivityAt: t.clock.now() } })).resolves.toBeDefined();
    await expect(rt.staffSession.update({ where: { id: sid }, data: { revokedAt: t.clock.now(), revokeReason: 'LOGOUT' } })).resolves.toBeDefined();
    await refusedWith(rt.staffSession.update({ where: { id: sid }, data: { revokedAt: null, revokeReason: null } }), BOUNDARY);
    // A grant needs a LIVE session of the same staff member, even with genuine evidence.
    const now = t.clock.now();
    const g = {
      id: randomUUID(), staffAccountId: s.staffId, sessionId: sid, challengeId: randomUUID(), tokenHash: hex(), operation: 'governance.approve',
      targetType: 'admin_approval_request', targetId: randomUUID(), targetVersion: 1, payloadHash: 'a'.repeat(64), expiresAt: new Date(now.getTime() + 300e3), createdAt: now,
    };
    await refusedWith(t.fx.staffStepUpGrant.create({ data: g }), /needs a live session/);
    const live = await realSession(s);
    const gid = await realGrant(s, live, 'governance.approve', { type: 'admin_approval_request', id: g.targetId, version: 1 }, g.payloadHash);
    await refusedWith(rt.staffStepUpGrant.update({ where: { id: gid }, data: { consumedAt: null } }), BOUNDARY);
    await refusedWith(rt.staffStepUpGrant.update({ where: { id: gid }, data: { payloadHash: 'b'.repeat(64) } }), BOUNDARY);
    await refusedWith(rt.staffStepUpGrant.update({ where: { id: gid }, data: { targetVersion: 2 } }), BOUNDARY);
  });

  it('TB-07 the session factor move: allowed onto the same staff member\'s ACTIVE factor (authenticator rotation), never on a revoked session', async () => {
    const s = await seedActiveStaff(t, email());
    const revoked = await realSession(s);
    await rt.staffSession.update({ where: { id: revoked }, data: { revokedAt: t.clock.now(), revokeReason: 'LOGOUT' } });
    const sid = await realSession(s);
    // Rotation (as the step-up-verified rotateConfirm does): old factor REVOKED (restrictive), new factor ACTIVE with evidence.
    await rt.staffMfaFactor.update({ where: { id: s.factorId }, data: { status: 'REVOKED', revokedAt: t.clock.now() } });
    const nf = await t.fx.staffMfaFactor.create({
      data: { staffAccountId: s.staffId, type: 'TOTP', status: 'ACTIVE', confirmedAt: t.clock.now(), secretCiphertext: 'x', secretIv: 'x', secretAuthTag: 'x', keyVersion: 'mfa-v1' },
    });
    await expect(rt.staffSession.update({ where: { id: sid }, data: { factorId: nf.id } })).resolves.toMatchObject({ factorId: nf.id });
    await refusedWith(rt.staffSession.update({ where: { id: revoked }, data: { factorId: nf.id } }), BOUNDARY);
    // The revoked factor cannot be revived; the TOTP replay counter cannot move backwards.
    await refusedWith(rt.staffMfaFactor.update({ where: { id: s.factorId }, data: { status: 'ACTIVE', revokedAt: null } }), BOUNDARY);
    await rt.staffMfaFactor.update({ where: { id: nf.id }, data: { lastUsedStep: 1000 } });
    await refusedWith(rt.staffMfaFactor.update({ where: { id: nf.id }, data: { lastUsedStep: 999 } }), BOUNDARY);
  });

  it('TB-08 accounts, authenticators, role assignments and role approvals: widening writes need evidence; restrictive ones do not', async () => {
    const s = await seedActiveStaff(t, email());
    const now = t.clock.now();
    // Accounts.
    await refusedWith(rt.staffAccount.create({ data: { email: email(), normalizedEmail: `n${n}@synthetic.test`, displayName: 'Forged', status: 'ACTIVE' } }), REQUIRED);
    await refusedWith(rt.staffAccount.update({ where: { id: s.staffId }, data: { passwordHash: '$argon2id$v=19$m=65536,t=3,p=1$forged$forged' } }), REQUIRED);
    await refusedWith(rt.staffAccount.update({ where: { id: s.staffId }, data: { email: 'attacker@synthetic.test', normalizedEmail: 'attacker@synthetic.test' } }), REQUIRED);
    await refusedWith(rt.staffAccount.update({ where: { id: s.staffId }, data: { isBootstrapIdentity: true } }), /./);
    await refusedWith(rt.staffAccount.update({ where: { id: s.staffId }, data: { authzEvidence: null } }), BOUNDARY);
    await expect(rt.staffAccount.update({ where: { id: s.staffId }, data: { status: 'SUSPENDED', suspendedAt: now } })).resolves.toMatchObject({ status: 'SUSPENDED' });
    await refusedWith(rt.staffAccount.update({ where: { id: s.staffId }, data: { status: 'ACTIVE', suspendedAt: null } }), REQUIRED);
    // Authenticators: an ACTIVE factor cannot be inserted or a pending one activated without the verifier.
    const t2 = await seedActiveStaff(t, email());
    const enc = { secretCiphertext: 'x', secretIv: 'x', secretAuthTag: 'x', keyVersion: 'mfa-v1' };
    await refusedWith(rt.staffMfaFactor.create({ data: { staffAccountId: t2.staffId, type: 'TOTP', status: 'ACTIVE', confirmedAt: now, ...enc } }), REQUIRED);
    const pf = await rt.staffMfaFactor.create({ data: { staffAccountId: t2.staffId, type: 'TOTP', status: 'PENDING', ...enc } });
    await refusedWith(rt.staffMfaFactor.update({ where: { id: pf.id }, data: { status: 'ACTIVE', confirmedAt: now } }), REQUIRED);
    await refusedWith(rt.staffMfaFactor.update({ where: { id: t2.factorId }, data: { staffAccountId: s.staffId } }), BOUNDARY);
    // Re-encryption (key rotation, CLI) changes only ciphertext: allowed without evidence.
    await expect(rt.staffMfaFactor.update({ where: { id: t2.factorId }, data: { secretCiphertext: 'y', keyVersion: 'mfa-v2' } })).resolves.toBeDefined();
    // Role assignments: creation needs evidence; evidence is immutable; revocation is restrictive.
    await refusedWith(rt.staffRoleAssignment.create({ data: { staffAccountId: t2.staffId, roleKey: 'FINANCE', status: 'PENDING_APPROVAL', grantedApprovalId: randomUUID() } }), /AUTHZ_EVIDENCE_REQUIRED|./);
    const ra = await t.prisma.staffRoleAssignment.findFirstOrThrow({ where: { staffAccountId: t2.staffId } });
    await refusedWith(rt.staffRoleAssignment.update({ where: { id: ra.id }, data: { authzEvidence: null } }), BOUNDARY);
    await expect(rt.staffRoleAssignment.update({ where: { id: ra.id }, data: { status: 'REVOKED', revokedAt: now } })).resolves.toMatchObject({ status: 'REVOKED' });
    // Role approvals (the record an approved role definition must reference).
    await refusedWith(
      rt.staffRoleApproval.create({
        data: { kind: 'A2_MAKER_CHECKER', roleKey: 'AUDITOR', approvalReference: 'CHG-FORGED', makerStaffId: s.staffId, checkerStaffId: t2.staffId, approvalRequestId: randomUUID(), approvedAt: now },
      }),
      /AUTHZ_|request|approval/,
    );
  });

  it('TB-09 auth challenges: LOGIN/ENROLMENT challenges need the password verifier; bindings are immutable; STEP_UP challenges carry no evidence', async () => {
    const s = await seedActiveStaff(t, email());
    const now = t.clock.now();
    const login = { staffAccountId: s.staffId, purpose: 'LOGIN' as const, tokenHash: hex(), ipClassHash: 'a'.repeat(64), passwordVerifiedAt: now, createdAt: now, expiresAt: new Date(now.getTime() + 300e3) };
    await refusedWith(rt.staffAuthChallenge.create({ data: login }), REQUIRED);
    const enrol = await t.fx.staffAuthChallenge.create({ data: { ...login, purpose: 'ENROLMENT' } });
    await refusedWith(rt.staffAuthChallenge.update({ where: { id: enrol.id }, data: { purpose: 'LOGIN' } }), REQUIRED);
    await refusedWith(rt.staffAuthChallenge.update({ where: { id: enrol.id }, data: { passwordVerifiedAt: new Date(now.getTime() + 1000) } }), BOUNDARY);
    await refusedWith(rt.staffAuthChallenge.update({ where: { id: enrol.id }, data: { expiresAt: new Date(now.getTime() + 200e3) } }), BOUNDARY);
    await refusedWith(rt.staffAuthChallenge.update({ where: { id: enrol.id }, data: { staffAccountId: (await seedActiveStaff(t, email())).staffId } }), BOUNDARY);
    // Another staff member's PENDING factor cannot be attached as the enrolment factor.
    const victim = await seedActiveStaff(t, email());
    const pf = await rt.staffMfaFactor.create({ data: { staffAccountId: victim.staffId, type: 'TOTP', status: 'PENDING', secretCiphertext: 'x', secretIv: 'x', secretAuthTag: 'x', keyVersion: 'mfa-v1' } });
    await refusedWith(rt.staffAuthChallenge.update({ where: { id: enrol.id }, data: { enrolmentFactorId: pf.id } }), BOUNDARY);
    // Attempts only grow; consumption is restrictive.
    await expect(rt.staffAuthChallenge.update({ where: { id: enrol.id }, data: { attempts: 1 } })).resolves.toBeDefined();
    await refusedWith(rt.staffAuthChallenge.update({ where: { id: enrol.id }, data: { attempts: 0 } }), BOUNDARY);
    await expect(rt.staffAuthChallenge.update({ where: { id: enrol.id }, data: { consumedAt: now, consumedReason: 'TEST' } })).resolves.toBeDefined();
  });

  // ── TB-10 … TB-14: replay, concurrency, CLI, ledger, reconciliation ──────────────────────────────────────────────

  it('TB-10 concurrency: the same genuine evidence presented on two connections at once is accepted exactly once', async () => {
    const s = await seedActiveStaff(t, email());
    const id = randomUUID();
    const tokenHash = hex();
    const expiresAt = new Date(Date.now() + 1200e3);
    const ev = testSealer.seal('staff_password_resets', 'I', id, { staffAccountId: s.staffId, tokenHash, expiresAt: expiresAt.getTime() });
    const rt2 = new PrismaClient({ datasources: { db: { url: RUNTIME_URL! } } });
    const seqBefore = await ledgerMaxSeq(aud);
    try {
      const results = await Promise.allSettled([passwordReset(s.staffId, ev, id, tokenHash, expiresAt), rt2.staffPasswordReset.create({ data: { id, staffAccountId: s.staffId, tokenHash, expiresAt, createdAt: new Date(), authzEvidence: ev } })]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(String(loser.reason?.message)).toMatch(/AUTHZ_EVIDENCE_REPLAYED|Unique constraint|duplicate key/);
      const mac = ev.split('.')[3];
      const n2 = await q<{ n: string }>(aud, `SELECT count(*)::bigint AS n FROM "admin_authz"."ledger_entries"($2, 10000) WHERE "mac" = $1`, mac, seqBefore);
      expect(Number(n2[0].n)).toBe(1);
    } finally {
      await rt2.$disconnect();
    }
  });

  it('TB-11 the restricted CLI role is bound by the same boundary', async () => {
    if (!CLI_URL) return;
    const cli = new PrismaClient({ datasources: { db: { url: CLI_URL } } });
    try {
      const s = await seedActiveStaff(t, email());
      const me = await whoAmI(cli);
      expect(me.superuser).toBe(false);
      await refusedWith(cli.staffRoleAssignment.create({ data: { staffAccountId: s.staffId, roleKey: 'SUPER_ADMIN', status: 'ACTIVE', activatedAt: t.clock.now(), bootstrap: true } }), /AUTHZ_|permission denied/);
      await refusedWith(cli.staffAccount.update({ where: { id: s.staffId }, data: { passwordHash: 'forged' } }), REQUIRED);
      await refusedWith(cli.$queryRawUnsafe(`SELECT "secret" FROM "admin_authz"."evidence_keys"`), DENIED);
    } finally {
      await cli.$disconnect();
    }
  });

  it('TB-12 the ledger: genuine logins are recorded with the writing role; the runtime and owner cannot rewrite it; the auditor sees metadata only and every MAC re-verifies', async () => {
    const s = await seedActiveStaff(t, email());
    const before = [{ m: String(await ledgerMaxSeq(aud)) }];
    // A real login through the API (password → challenge → TOTP → session), served by the runtime role.
    const login = await c.send('POST', '/api/v1/admin/auth/login', { body: { email: s.email, password: s.password } }).expect(200);
    const ck = setCookies(login);
    t.clock.nextTotpStep();
    const { totpNow } = await import('./utils/admin-test-kit');
    await c.send('POST', '/api/v1/admin/auth/mfa/verify', { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)!, body: { method: 'totp', code: totpNow(s.totpSecret, t.clock) } }).expect(200);
    const session = await t.prisma.staffSession.findFirstOrThrow({ where: { staffAccountId: s.staffId } });
    const entries = await q<{ seq: string; tableName: string; rowId: string; dbUser: string; operation: string }>(
      aud,
      `SELECT * FROM "admin_authz"."ledger_entries"($1, 10000)`,
      Number(before[0].m ?? 0),
    );
    const sessEntry = entries.find((e) => e.tableName === 'staff_sessions' && e.rowId === session.id.toLowerCase());
    expect(sessEntry).toMatchObject({ operation: 'I', dbUser: decodeURIComponent(new URL(RUNTIME_URL!).username) });
    expect(entries.some((e) => e.tableName === 'staff_auth_challenges')).toBe(true);
    expect(Object.keys(entries[0]).sort()).toEqual(['dbUser', 'entryHash', 'kid', 'mac', 'operation', 'recordedAt', 'rowId', 'seq', 'tableName']);
    // Every ledger MAC and entry hash re-verifies (auditor function; no key material leaves the database).
    expect(await q(aud, `SELECT * FROM "admin_authz"."verify_ledger"(0, 9223372036854775807)`)).toEqual([]);
    // Nobody but the custody role can touch the ledger; even the custody role cannot UPDATE/DELETE it.
    await refusedWith(aud.$queryRawUnsafe(`SELECT * FROM "admin_authz"."evidence_ledger"`), DENIED);
    await refusedWith(aud.$queryRawUnsafe(`SELECT * FROM "admin_authz"."evidence_keys"`), DENIED);
    await refusedWith(rt.$executeRawUnsafe(`DELETE FROM "admin_authz"."evidence_ledger"`), DENIED);
    // The documented fixture owner is NOSUPERUSER: it has no privilege in admin_authz (permission denied). Were it a
    // superuser (privileges bypassed), the append-only trigger would still refuse its DML; a superuser could disable that
    // trigger — the documented residual risk that the external export/reconciliation covers. Even as the custody role
    // the ledger stays append-only:
    await refusedWith(t.prisma.$executeRawUnsafe(`UPDATE "admin_authz"."evidence_ledger" SET "dbUser" = 'x'`), /permission denied|AUTHZ_LEDGER_APPEND_ONLY/);
    await refusedWith(
      t.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE "starfetch_authz"`);
        await tx.$executeRawUnsafe(`DELETE FROM "admin_authz"."evidence_ledger" WHERE "seq" = $1`, Number(sessEntry!.seq));
      }),
      /AUTHZ_LEDGER_APPEND_ONLY/,
    );
    await refusedWith(rt.$queryRawUnsafe(`SELECT * FROM "admin_authz"."reconcile"()`), DENIED);
  });

  it('TB-13 reconciliation: legitimate activity reconciles clean; a row written by bypassing the guard with owner DDL is reported', async () => {
    const s = await seedActiveStaff(t, email());
    await realSession(s);
    expect(await q(aud, `SELECT * FROM "admin_authz"."reconcile"()`)).toEqual([]);
    // The owner credential (NOT in runtime) can disable a guard: that is the residual risk the reconciliation detects.
    const forged = randomUUID();
    const fake = randomUUID();
    const reset = (id: string, authzEvidence?: string) => ({ id, staffAccountId: s.staffId, tokenHash: hex(), createdAt: new Date(), expiresAt: new Date(Date.now() + 600e3), authzEvidence });
    try {
      await t.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE "staff_password_resets" DISABLE TRIGGER "zz_authz_evidence_guard"`);
        await tx.staffPasswordReset.create({ data: reset(forged) });
        await tx.staffPasswordReset.create({ data: reset(fake, attacker.seal('staff_password_resets', 'I', fake, {})) });
        await tx.$executeRawUnsafe(`ALTER TABLE "staff_password_resets" ENABLE TRIGGER "zz_authz_evidence_guard"`);
      });
      const findings = await q<{ tableName: string; rowId: string; finding: string }>(aud, `SELECT * FROM "admin_authz"."reconcile"() ORDER BY "finding"`);
      expect(findings).toEqual([
        { tableName: 'staff_password_resets', rowId: fake, finding: 'EVIDENCE_NOT_IN_LEDGER' },
        { tableName: 'staff_password_resets', rowId: forged, finding: 'MISSING_EVIDENCE' },
      ]);
    } finally {
      await t.prisma.staffPasswordReset.deleteMany({ where: { id: { in: [forged, fake] } } });
    }
    expect(await q(aud, `SELECT * FROM "admin_authz"."reconcile"()`)).toEqual([]);
    // Upgrade bookkeeping: the boundary install time is recorded once and is immutable.
    const info = await q<{ n: string }>(t.prisma as unknown as PrismaClient, `SELECT count(*)::bigint AS n FROM "admin_authz"."boundary_info"`).catch(() => null);
    if (info) expect(Number(info[0].n)).toBe(1);
  });

  it('TB-14 the guards stay enabled and apply to the table owner too (no silent owner path)', async () => {
    const rows = await t.prisma.$queryRawUnsafe<Array<{ rel: string; en: string }>>(
      `SELECT c.relname AS rel, t.tgenabled::text AS en FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = 'zz_authz_evidence_guard' ORDER BY 1`,
    );
    expect(rows.map((r) => r.rel).sort()).toEqual([
      'admin_approval_requests',
      // Phase A3 extends the boundary to the investor-account tables (ADMIN_A3_AUTHZ_GUARDS.sql); Phase A4/A5 to the
      // product, investment and ledger tables (ADMIN_A4A5_AUTHZ_GUARDS.sql); Phase A7 to the notification / outbox /
      // consent tables (ADMIN_A7_AUTHZ_GUARDS.sql).
      'bank_account_records', 'bank_statements', 'financial_settlements', 'financial_transactions',
      'investment_account_backfill_runs', 'investment_account_quarantine', 'investment_accounts', 'investment_interest_periods', 'investment_maturities', 'investment_redemptions', 'investment_rollovers', 'investments',
      'investor_deactivations', 'ledger_currencies', 'ledger_journals', 'ledger_reservations', 'marketing_consent_events', 'money_flow_verifications',
      'notification_deliveries', 'notification_delivery_attempts', 'notification_events', 'notification_messages', 'notification_request_versions',
      'notification_requests', 'notification_settings_versions', 'notification_template_versions', 'notification_templates', 'portfolios',
      'product_term_versions', 'products', 'reconciliation_items',
      'staff_accounts', 'staff_auth_challenges', 'staff_mfa_factors', 'staff_password_resets',
      'staff_role_approvals', 'staff_role_assignments', 'staff_sessions', 'staff_step_up_grants',
      // Operational closeout (migration 30, ADMIN_A4A5_AUTHZ_GUARDS.sql 1g6).
      'wht_remittance_batches',
      // Phase A8/A9 (migration 31, ADMIN_A8A9_AUTHZ_GUARDS.sql): documents, support, exports, settings.
      'admin_setting_versions', 'document_access_grants', 'report_export_artifacts', 'report_export_jobs', 'report_export_retrievals',
      'support_internal_notes', 'support_messages', 'support_ticket_events', 'support_tickets',
    ].sort());
    expect(rows.every((r) => r.en === 'O')).toBe(true);
    const s = await seedActiveStaff(t, email());
    await refusedWith(t.prisma.staffPasswordReset.create({ data: { staffAccountId: s.staffId, tokenHash: hex(), expiresAt: new Date(Date.now() + 1200e3), createdAt: new Date() } }), REQUIRED);
  });

  it('TB-15 the independent monitoring job (auditor credential): exports new ledger entries append-only, reconciles clean, alerts on an owner-DDL bypass, refuses any credential that can write the protected tables', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fas-monitor-'));
    const monitor = (url: string, extra: string[] = []) => runMonitor(dir, url, extra);
    try {
      const s = await seedActiveStaff(t, email());
      await realSession(s);
      const first = monitor(AUDITOR_URL, ['--full']);
      expect([first.code, first.out.status, first.out.dbUser]).toEqual([0, 'CLEAN', 'starfetch_admin_auditor']);
      expect(Number(first.out.exported)).toBeGreaterThan(0);
      const files = readdirSync(dir);
      expect(files.length).toBeGreaterThan(0);
      const lines = exportedRecords(dir);
      expect(Object.keys(lines[0]).sort()).toEqual(['dbUser', 'entryHash', 'kid', 'mac', 'operation', 'recordedAt', 'rowId', 'seq', 'tableName']);
      expect(lines.some((l) => l.tableName === 'staff_sessions')).toBe(true);
      // Idempotent: nothing new → nothing exported, nothing overwritten.
      const second = monitor(AUDITOR_URL);
      expect([second.code, second.out.exported]).toEqual([0, 0]);
      expect(readdirSync(dir)).toEqual(files);
      // An owner-DDL bypass becomes a finding (exit 2 = alert).
      const forged = randomUUID();
      try {
        await t.prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`ALTER TABLE "staff_password_resets" DISABLE TRIGGER "zz_authz_evidence_guard"`);
          await tx.staffPasswordReset.create({ data: { id: forged, staffAccountId: s.staffId, tokenHash: hex(), createdAt: new Date(), expiresAt: new Date(Date.now() + 600e3) } });
          await tx.$executeRawUnsafe(`ALTER TABLE "staff_password_resets" ENABLE TRIGGER "zz_authz_evidence_guard"`);
        });
        const alert = monitor(AUDITOR_URL);
        expect([alert.code, alert.out.status]).toEqual([2, 'FINDINGS']);
        expect(alert.out.reconcileFindings).toEqual([{ tableName: 'staff_password_resets', rowId: forged, finding: 'MISSING_EVIDENCE' }]);
      } finally {
        await t.prisma.staffPasswordReset.deleteMany({ where: { id: forged } });
      }
      // The job refuses any credential that can write the protected tables — runtime, CLI and owner/superuser alike
      // (fail closed, exit 1, no URL in the output).
      for (const url of [RUNTIME_URL!, CLI_URL!, process.env.DATABASE_URL!]) {
        const r = monitor(url);
        expect([r.code, r.out.status]).toEqual([1, 'ERROR']);
        expect(String(r.out.error)).toMatch(/refusing to run (as a superuser|with a credential that can write the protected tables)/);
        expect(JSON.stringify(r.out)).not.toMatch(/postgres(ql)?:\/\//);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ── TB-16 ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  it('TB-16 late commit: a ledger entry whose transaction commits AFTER a higher sequence number was exported is exported by the next run (no high-water-mark loss, no duplicates)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fas-monitor-late-'));
    try {
      const a = await seedActiveStaff(t, email());
      const b = await seedActiveStaff(t, email());
      expect(runMonitor(dir, AUDITOR_URL).out.status).toBe('CLEAN');
      const resetOf = (staffId: string) => {
        const id = randomUUID();
        const tokenHash = hex();
        const expiresAt = new Date(Date.now() + 1200e3);
        return { id, tokenHash, expiresAt, ev: testSealer.seal('staff_password_resets', 'I', id, { staffAccountId: staffId, tokenHash, expiresAt: expiresAt.getTime() }) };
      };
      const ra = resetOf(a.staffId);
      const rb = resetOf(b.staffId);
      // Connection 1 (runtime role): the guarded insert takes ledger seq k, and the transaction stays OPEN.
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let inserted!: () => void;
      const insertedP = new Promise<void>((r) => (inserted = r));
      const held = rt.$transaction(
        async (tx) => {
          await tx.staffPasswordReset.create({ data: { id: ra.id, staffAccountId: a.staffId, tokenHash: ra.tokenHash, expiresAt: ra.expiresAt, createdAt: new Date(), authzEvidence: ra.ev } });
          inserted();
          await gate;
        },
        { timeout: 180_000, maxWait: 10_000 },
      );
      await insertedP;
      let seqB: string;
      try {
        // Connection 2 (runtime role): takes seq k+1 and commits first.
        await passwordReset(b.staffId, rb.ev, rb.id, rb.tokenHash, rb.expiresAt);
        seqB = await ledgerSeqOf(rb.id);
        const first = runMonitor(dir, AUDITOR_URL);
        expect([first.code, first.out.status, first.out.exported]).toEqual([0, 'CLEAN', 1]);
        expect(exportedRecords(dir).map((r) => r.rowId)).toContain(rb.id);
        expect(exportedRecords(dir).map((r) => r.rowId)).not.toContain(ra.id); // invisible: not committed yet
      } finally {
        // The lower sequence number commits now (always: a failed assertion must not leave the transaction open).
        release();
        await held;
      }
      const seqA = await ledgerSeqOf(ra.id);
      expect(BigInt(seqA)).toBeLessThan(BigInt(seqB));
      const second = runMonitor(dir, AUDITOR_URL);
      expect([second.code, second.out.status, second.out.exported, second.out.lateEntries]).toEqual([0, 'CLEAN', 1, [seqA]]);
      const third = runMonitor(dir, AUDITOR_URL, ['--full']);
      expect([third.code, third.out.status, third.out.exported]).toEqual([0, 'CLEAN', 0]);
      const seqs = exportedRecords(dir).map((r) => r.seq);
      expect(new Set(seqs).size).toBe(seqs.length); // no duplicates
      expect(seqs).toEqual(expect.arrayContaining([seqA, seqB]));
      const ledger = await asCustody((tx) => tx.$queryRawUnsafe<{ n: string }[]>('SELECT count(*)::text AS n FROM "admin_authz"."evidence_ledger"'));
      expect(String(seqs.length)).toBe(ledger[0].n); // the export is complete
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ── TB-17 ─────────────────────────────────────────────────────────────────────────────────────────────────────────

  it('TB-17 historical comparison and export integrity: an owner-DDL rewrite / deletion of an exported ledger entry (invisible to verify_ledger and reconcile) and a tampered or removed export object are findings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fas-monitor-hist-'));
    const legacyDir = mkdtempSync(join(tmpdir(), 'fas-monitor-legacy-'));
    const LEDGER = '"admin_authz"."evidence_ledger"';
    let saved: Record<string, unknown>[] = [];
    try {
      const s = await seedActiveStaff(t, email());
      const kept = randomUUID();
      const gone = randomUUID();
      for (const [id, tokenHash] of [[kept, hex()], [gone, hex()]] as Array<[ReturnType<typeof randomUUID>, string]>) {
        const expiresAt = new Date(Date.now() + 1200e3);
        await passwordReset(s.staffId, testSealer.seal('staff_password_resets', 'I', id, { staffAccountId: s.staffId, tokenHash, expiresAt: expiresAt.getTime() }), id, tokenHash, expiresAt);
      }
      const seqKept = await ledgerSeqOf(kept);
      const seqGone = await ledgerSeqOf(gone);
      expect(runMonitor(dir, AUDITOR_URL, ['--full']).out.status).toBe('CLEAN');
      expect(runMonitor(dir, AUDITOR_URL).out.exported).toBe(0); // repeated run: idempotent

      // Historical rewrite by the owner acting through its SET membership in the custody role (append-only triggers
      // disabled — residual risk R1): entry `kept` is attributed to another role
      // with a RECOMPUTED, consistent entryHash; entry `gone` is deleted together with its row. Both are internally
      // consistent afterwards — only the comparison with the independently exported records can see them.
      saved = await asCustody((tx) => tx.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT * FROM ${LEDGER} WHERE "seq" IN ($1::bigint, $2::bigint) ORDER BY "seq"`, seqKept, seqGone));
      await t.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE "starfetch_authz"`); // the owner acting through its custody membership (R1)
        await tx.$executeRawUnsafe(`ALTER TABLE ${LEDGER} DISABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(
          `UPDATE ${LEDGER} SET "dbUser" = 'starfetch_admin_cli',
             "entryHash" = encode(sha256(convert_to(concat_ws('|', "seq"::text, "tableName", "operation", "rowId", 'starfetch_admin_cli', "kid", "mac",
                                                   floor(extract(epoch FROM "recordedAt") * 1000)::bigint::text), 'UTF8')), 'hex')
           WHERE "seq" = $1::bigint`,
          seqKept,
        );
        await tx.$executeRawUnsafe(`DELETE FROM ${LEDGER} WHERE "seq" = $1::bigint`, seqGone);
        await tx.$executeRawUnsafe(`ALTER TABLE ${LEDGER} ENABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(`RESET ROLE`);
        await tx.staffPasswordReset.delete({ where: { id: gone } }); // the protected row: owner
      });
      const alert = runMonitor(dir, AUDITOR_URL, ['--full']);
      expect([alert.code, alert.out.status, alert.out.exported]).toEqual([2, 'FINDINGS', 0]);
      expect(alert.out.reconcileFindings).toEqual([]); // DB-internal checks are blind to this rewrite …
      expect(alert.out.ledgerProblems).toEqual([]);
      expect(alert.out.exportFindings!.map((f) => [f.finding, f.seq, f.fields ?? null])).toEqual([
        ['EXPORTED_ENTRY_ALTERED', seqKept, ['dbUser', 'entryHash']], // … the exported copy is not
        ['EXPORTED_ENTRY_MISSING', seqGone, null],
      ]);

      // Restore the ledger (owner via custody membership), then the job is clean again.
      await asCustody(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE ${LEDGER} DISABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(`DELETE FROM ${LEDGER} WHERE "seq" IN ($1::bigint, $2::bigint)`, seqKept, seqGone);
        await tx.$executeRawUnsafe(`INSERT INTO ${LEDGER} SELECT * FROM jsonb_populate_recordset(NULL::${LEDGER}, $1::jsonb)`, JSON.stringify(saved, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
        await tx.$executeRawUnsafe(`ALTER TABLE ${LEDGER} ENABLE TRIGGER USER`);
      });
      saved = [];
      expect(runMonitor(dir, AUDITOR_URL, ['--full']).out.status).toBe('CLEAN');

      // Export integrity: an edited export object is detected even when the DB is untouched.
      const first = join(dir, 'batch-0000000001.ndjson');
      const original = readFileSync(first, 'utf8');
      chmodSync(first, 0o640);
      const ls = original.split('\n');
      ls[1] = JSON.stringify({ ...(JSON.parse(ls[1]) as Record<string, string>), dbUser: 'tampered_role' });
      writeFileSync(first, ls.join('\n'));
      const edited = runMonitor(dir, AUDITOR_URL);
      expect([edited.code, edited.out.status]).toEqual([2, 'FINDINGS']);
      expect(edited.out.exportFindings!.map((f) => f.finding)).toEqual(expect.arrayContaining(['EXPORT_FILE_ALTERED', 'EXPORTED_ENTRY_ALTERED']));
      writeFileSync(first, original);
      expect(runMonitor(dir, AUDITOR_URL).out.status).toBe('CLEAN');
      // A removed NEWEST batch is invisible to the hash chain; the previous run's exportHead (kept outside the
      // destination by the scheduler) detects it.
      const extra = randomUUID();
      const extraHash = hex();
      const extraExp = new Date(Date.now() + 1200e3);
      await passwordReset(s.staffId, testSealer.seal('staff_password_resets', 'I', extra, { staffAccountId: s.staffId, tokenHash: extraHash, expiresAt: extraExp.getTime() }), extra, extraHash, extraExp);
      const grown = runMonitor(dir, AUDITOR_URL);
      expect([grown.code, grown.out.exported]).toEqual([0, 1]);
      const head = grown.out.exportHead as { batch: number; sha256: string };
      expect(head.batch).toBe(2);
      expect(runMonitor(dir, AUDITOR_URL, ['--expect-head', `${head.batch}:${head.sha256}`]).out.status).toBe('CLEAN');
      rmSync(join(dir, 'batch-0000000002.ndjson'));
      const truncated = runMonitor(dir, AUDITOR_URL, ['--expect-head', `${head.batch}:${head.sha256}`]);
      expect([truncated.code, truncated.out.status]).toEqual([2, 'FINDINGS']);
      expect(truncated.out.exportFindings!.map((f) => f.finding)).toEqual(['EXPORT_TRUNCATED']);
      // A removed MIDDLE batch breaks the chain (finding); its entries are re-exported rather than lost.
      const before = exportedRecords(dir).length;
      rmSync(first);
      const removed = runMonitor(dir, AUDITOR_URL);
      expect([removed.code, removed.out.status]).toEqual([2, 'FINDINGS']);
      expect(removed.out.exportFindings!.some((f) => f.finding === 'EXPORT_CHAIN_BROKEN' && f.batch === 2)).toBe(true);
      expect(Number(removed.out.exported)).toBeGreaterThan(0);
      const after = exportedRecords(dir).map((r) => r.seq);
      expect(after.length).toBe(before);
      expect(new Set(after).size).toBe(after.length);

      // A destination with pre-correction exports (no header/chain) is refused, not silently ignored (exit 1).
      writeFileSync(join(legacyDir, 'ledger-000000000001-000000000002.ndjson'), '{}\n');
      const legacy = runMonitor(legacyDir, AUDITOR_URL);
      expect([legacy.code, legacy.out.status]).toEqual([1, 'ERROR']);
      expect(String(legacy.out.error)).toMatch(/pre-correction ledger-\*\.ndjson exports/);
    } finally {
      if (saved.length) {
        // A failed assertion above must not leave the shared test ledger rewritten.
        await asCustody(async (tx) => {
          await tx.$executeRawUnsafe(`ALTER TABLE ${LEDGER} DISABLE TRIGGER USER`);
          await tx.$executeRawUnsafe(`DELETE FROM ${LEDGER} WHERE "seq" = ANY($1::bigint[])`, saved.map((r) => String(r.seq)));
          await tx.$executeRawUnsafe(`INSERT INTO ${LEDGER} SELECT * FROM jsonb_populate_recordset(NULL::${LEDGER}, $1::jsonb)`, JSON.stringify(saved, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
          await tx.$executeRawUnsafe(`ALTER TABLE ${LEDGER} ENABLE TRIGGER USER`);
        });
      }
      rmSync(dir, { recursive: true, force: true });
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
