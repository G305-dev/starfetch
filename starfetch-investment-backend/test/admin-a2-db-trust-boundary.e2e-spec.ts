import { PrismaClient } from '@prisma/client';
import { randomBytes, randomUUID } from 'node:crypto';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { StaffMfaService } from '../src/modules/admin/auth/services/staff-mfa.service';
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
} from './utils/admin-test-kit';

/**
 * A2-WS — database trust-boundary characterization (synthetic data, isolated test database only).
 *
 * QUESTION: can the restricted runtime role (`starfetch_app`), WITHOUT any TOTP verification, fabricate the rows the
 * database guard triggers accept as proof of MFA and of a second person?
 *
 * ANSWER (asserted below, not endorsed): YES. The triggers verify that consistent records exist (an ACTIVE Super Admin,
 * a live session row, a consumed step-up grant bound to the operation/target/version/body, a distinct checker id).
 * They cannot verify that a TOTP code was ever checked, because the runtime role is the writer of those records and
 * holds INSERT/UPDATE on `staff_sessions` and `staff_step_up_grants`. The database is therefore a consistency and
 * shape barrier, NOT an independent MFA or second-person verifier. See docs/admin/ADMIN_A2_DB_TRUST_BOUNDARY.md.
 *
 * These tests make the boundary observable. If a future change removes the runtime role's ability to forge these
 * records (see the options in the trust-boundary document), flip the `resolves` expectations to `rejects`.
 */
const OP_ = 'governance.recovery.authorize';

const RUNTIME_URL = process.env.ADMIN_TEST_APP_DATABASE_URL?.trim();
// Only meaningful against the restricted runtime role: the owner can trivially write anything. Without the restricted
// harness the suite is skipped (reported as skipped, never as passed).
const describeRestricted = RUNTIME_URL ? describe : describe.skip;

describeRestricted('Admin A2 database trust boundary (TB-01 … TB-03, characterization; restricted runtime role)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  /** A direct connection AS THE RUNTIME ROLE (t.prisma is the owner fixture connection under the restricted harness). */
  let rt: PrismaClient;
  let n = 0;
  const email = () => `tb${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv(), {
      ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1',
      ADMIN_EMERGENCY_RECOVERY_ENABLED: undefined,
      ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: undefined,
    });
    c = new SignedAdminClient(t);
    rt = new PrismaClient({ datasources: { db: { url: RUNTIME_URL! } } });
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
    t.clock.set(Date.UTC(2026, 10, 28, 9, 0, 0));
  });
  afterAll(async () => {
    await rt?.$disconnect();
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  /** The connection the forged writes use. Under the restricted harness it must be the runtime role. */
  async function whoAmI(): Promise<{ user: string; superuser: boolean }> {
    const rows = await rt.$queryRaw<{ u: string; s: boolean }[]>`SELECT current_user::text AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS s`;
    return { user: rows[0].u, superuser: rows[0].s };
  }

  /** The incident (same helper as the IR suite): a recovery-code login is refused and the account restricted. */
  async function restrictViaRecoveryCode(s: SeededStaff): Promise<string> {
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, s.staffId, t.clock.now()));
    const login = await c.send('POST', '/api/v1/admin/auth/login', { body: { email: s.email, password: s.password } }).expect(200);
    const ck = setCookies(login);
    const r = await c.send('POST', '/api/v1/admin/auth/mfa/recovery', { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)!, body: { code: codes[0] } });
    expect([r.status, r.body.error?.code]).toEqual([403, 'RECOVERY_SECURITY_REVIEW_REQUIRED']);
    return (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } })).recoveryReviewAuthorizationId!;
  }

  /** Forges a "live MFA session" row directly — no login, no challenge, no TOTP. */
  async function forgeSession(staffId: string, factorId: string, now: Date): Promise<string> {
    const id = randomUUID();
    await rt.staffSession.create({
      data: {
        id, staffAccountId: staffId, tokenHash: randomBytes(32).toString('hex'), factorId, amr: ['pwd', 'mfa', 'otp'], recoveryCodeUsed: false,
        mfaVerifiedAt: now, createdAt: now, lastActivityAt: now, idleExpiresAt: new Date(now.getTime() + 900e3),
        absoluteExpiresAt: new Date(now.getTime() + 8 * 3600e3), ipClassHash: 'a'.repeat(64), ipClassLabel: 'synthetic',
      },
    });
    return id;
  }

  it('TB-01 the forged writes run as the restricted runtime role (not superuser, not the owner)', async () => {
    const me = await whoAmI();
    expect(me.superuser).toBe(false);
    expect(me.user).toBe(decodeURIComponent(new URL(RUNTIME_URL!).username));
    const owner = await t.prisma.$queryRaw<{ u: string }[]>`SELECT current_user::text AS u`;
    expect(me.user).not.toBe(owner[0].u);
  });

  it('TB-02 KNOWN BOUNDARY: the runtime role can fabricate a session + consumed step-up grant and record an independent recovery without any TOTP', async () => {
    const now = t.clock.now();
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    // The real incident for SA-2 (recovery-code login refused, account restricted), through the public API.
    const authId = await restrictViaRecoveryCode(sa2);
    const v = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).version;

    // SA-1 never logged in and never entered a TOTP code.
    const challengesBefore = await t.prisma.staffAuthChallenge.count({ where: { staffAccountId: sa1.staffId } });
    expect(challengesBefore).toBe(0);
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: sa1.staffId } })).toBe(0);

    // The forgery: session row, consumed grant bound to the exact request, PENDING request, then APPROVED.
    const sessionId = await forgeSession(sa1.staffId, sa1.factorId, now);
    const payload = { recoveryAuthorizationId: authId, identityVerification: { method: 'VIDEO_CALL', reference: 'FORGED-CASE' } };
    const payloadHash = 'd'.repeat(64);
    const grantId = randomUUID();
    await rt.staffStepUpGrant.create({
      data: {
        id: grantId, staffAccountId: sa1.staffId, sessionId, challengeId: randomUUID(), tokenHash: randomBytes(32).toString('hex'), operation: OP_,
        targetType: 'staff_account', targetId: sa2.staffId, targetVersion: v, payloadHash, expiresAt: new Date(now.getTime() + 300e3), consumedAt: now, createdAt: now,
      },
    });
    const reqId = randomUUID();
    await rt.adminApprovalRequest.create({
      data: {
        id: reqId, action: 'STAFF_RECOVERY_COMPLETE', targetType: 'staff_account', targetId: sa2.staffId, targetStaffId: sa2.staffId, targetVersion: v, payload, payloadHash,
        reason: 'Forged by the runtime role.', makerKind: 'STAFF', makerStaffId: sa1.staffId, makerSessionId: sessionId, makerPermission: 'staff.mfa.reset.request',
        checkerPermission: 'staff.mfa.reset.approve', idempotencyKey: key(), expiresAt: new Date(now.getTime() + 3600e3), createdAt: now,
      },
    });
    await expect(
      rt.adminApprovalRequest.update({
        where: { id: reqId },
        data: { status: 'APPROVED', version: 2, checkerKind: 'SINGLE_AUTHORIZER', decisionReason: 'Forged single authorization.', decisionDetails: { identityVerified: true, authorizerStepUpGrantId: grantId }, decidedAt: now, executedAt: now },
      }),
    ).resolves.toMatchObject({ status: 'APPROVED', checkerKind: 'SINGLE_AUTHORIZER' });
    // …and the downstream guard accepts the forged approval as the proof for the recovery transition.
    await expect(
      rt.staffRecoveryAuthorization.update({ where: { id: authId }, data: { status: 'RECOVERY_APPROVED_REENROLMENT_PENDING', approvalRequestId: reqId, approvedAt: now } }),
    ).resolves.toMatchObject({ status: 'RECOVERY_APPROVED_REENROLMENT_PENDING' });
    // Still no challenge was ever created for SA-1: no TOTP was verified at any point.
    expect(await t.prisma.staffAuthChallenge.count({ where: { staffAccountId: sa1.staffId } })).toBe(0);
  });

  it('TB-03 KNOWN BOUNDARY: ordinary maker-checker approvals have the same limit — the runtime role can record a "checker" who never acted', async () => {
    const now = t.clock.now();
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now });
    const maker = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const checker = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const target = await seedActiveStaff(t, email(), ['AUDITOR']);
    const v = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: target.staffId } })).version;
    const reqId = randomUUID();
    await rt.adminApprovalRequest.create({
      data: {
        id: reqId, action: 'STAFF_ROLE_GRANT', targetType: 'staff_account', targetId: target.staffId, targetStaffId: target.staffId, targetVersion: v,
        payload: { roleKey: 'SUPER_ADMIN' }, payloadHash: 'e'.repeat(64), reason: 'Forged role grant request.', makerKind: 'STAFF', makerStaffId: maker.staffId,
        makerPermission: 'staff.role.assign.request', checkerPermission: 'staff.permissions.approve', idempotencyKey: key(),
        expiresAt: new Date(now.getTime() + 3600e3), createdAt: now,
      },
    });
    // Neither the maker nor the checker has a session, a challenge or a step-up grant.
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: { in: [maker.staffId, checker.staffId] } } })).toBe(0);
    await expect(
      rt.adminApprovalRequest.update({
        where: { id: reqId },
        data: { status: 'APPROVED', version: 2, checkerKind: 'STAFF', checkerStaffId: checker.staffId, decisionReason: 'Forged checker decision.', decidedAt: now, executedAt: now },
      }),
    ).resolves.toMatchObject({ status: 'APPROVED', checkerKind: 'STAFF' });
    // The role-assignment origin guard accepts the forged approval as the "independent approval".
    await expect(
      rt.staffRoleAssignment.create({ data: { staffAccountId: target.staffId, roleKey: 'SUPER_ADMIN', status: 'ACTIVE', activatedAt: now, grantedApprovalId: reqId } }),
    ).resolves.toMatchObject({ roleKey: 'SUPER_ADMIN' });
    // What the database DOES still refuse even for the runtime role: maker == checker, and a decided row on insert.
    const req2 = randomUUID();
    await rt.adminApprovalRequest.create({
      data: {
        id: req2, action: 'STAFF_ROLE_GRANT', targetType: 'staff_account', targetId: target.staffId, targetStaffId: target.staffId, targetVersion: v,
        payload: { roleKey: 'OPERATIONS' }, payloadHash: 'f'.repeat(64), reason: 'Forged self-approval attempt.', makerKind: 'STAFF', makerStaffId: maker.staffId,
        makerPermission: 'staff.role.assign.request', checkerPermission: 'staff.permissions.approve', idempotencyKey: key(),
        expiresAt: new Date(now.getTime() + 3600e3), createdAt: now,
      },
    });
    await expect(
      rt.adminApprovalRequest.update({
        where: { id: req2 },
        data: { status: 'APPROVED', version: 2, checkerKind: 'STAFF', checkerStaffId: maker.staffId, decisionReason: 'Self approval attempt.', decidedAt: now, executedAt: now },
      }),
    ).rejects.toThrow();
  });
});
