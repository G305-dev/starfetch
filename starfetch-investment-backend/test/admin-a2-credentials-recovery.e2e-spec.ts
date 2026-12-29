import { PrismaClient } from '@prisma/client';
import { generateKeyPairSync, KeyObject, randomBytes, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { AdminAuditService } from '../src/modules/admin/audit/admin-audit.service';
import { StaffMfaService } from '../src/modules/admin/auth/services/staff-mfa.service';
import { CREDENTIAL_REISSUE_LIMIT, issueProvisionedCredentials, reissueProvisionedCredentials } from '../src/modules/admin/cli/admin-cli.governance';
import { claimCredentialFiles, closeAll, credentialFileDeliverer, currentPlatform, discard } from '../src/modules/admin/cli/credential-delivery';
import { AdminCryptoService } from '../src/modules/admin/core/admin-crypto.service';
import { base32Decode } from '../src/modules/admin/crypto/totp';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { RecoveryCodeHasher } from '../src/modules/admin/crypto/recovery-code.hasher';
import {
  approveWithAuthority,
  describeEmergencyRequest,
  EmergencyDeps,
  prepareApprovalStatement,
  prepareRequestStatement,
  requestWithAuthority,
} from '../src/modules/admin/governance/emergency-recovery';
import { parseRecoveryAuthorityConfig } from '../src/modules/admin/governance/recovery-authority';
import { PermissionResolver } from '../src/modules/admin/rbac/permission.resolver';
import {
  AdminTestApp,
  approveRoleDefinitionForTest,
  cleanAdminTables,
  createAdminTestApp,
  loginStaff,
  makeAdminEnv,
  SeededStaff,
  seedActiveStaff,
  setCookies,
  SignedAdminClient,
  totpNow,
  testSealer,
} from './utils/admin-test-kit';

/**
 * A2-06 / A2-14 — emergency recovery through offline recovery authorities (E1, E2) and failure-safe credential
 * issuance. Synthetic data only, isolated test database. Every negative path is asserted to change nothing and, where
 * an operator acted, to leave an audit record.
 */
const API = '/api/v1/admin';
const A = `${API}/auth`;
const NEW_PASSWORD = 'synthetic recovered passphrase 77';
const OP = { operatorLabel: 'Synthetic Operator', issueReference: 'CHG-SYNTHETIC-A2-14' };
const CTX = { operator: 'Synthetic Operator', approvalReference: 'SEC-SYNTHETIC-RA-1' };
const COOLOFF = 3600;
/** Scratch root for the real-file delivery test: SF_SCRATCH_DIR when set, else the OS temp dir (Windows: %TEMP%). */
const scratch = process.env.SF_SCRATCH_DIR?.trim() || tmpdir();
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

type Live = Awaited<ReturnType<typeof loginStaff>>;
interface Authority {
  keyId: string;
  holder: string;
  privateKey: KeyObject;
  spki: string;
}
function authority(keyId: string, holder: string): Authority {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { keyId, holder, privateKey, spki: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') };
}
const RA_A = authority('ra-synthetic-a', 'Synthetic Board Chair');
const RA_B = authority('ra-synthetic-b', 'Synthetic External Counsel');
const ROGUE = authority('ra-synthetic-a', 'Rogue');
const keysJson = (...a: Authority[]) => JSON.stringify(a.map((k) => ({ keyId: k.keyId, holder: k.holder, publicKeySpki: k.spki })));
const signWith = (a: Authority, statement: string) => sign(null, Buffer.from(statement, 'utf8'), a.privateKey).toString('base64');

const AUTHORITY_ENV = {
  ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1',
  ADMIN_EMERGENCY_RECOVERY_ENABLED: 'approved-v1',
  ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: keysJson(RA_A, RA_B),
  ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS: String(COOLOFF),
};

describe('Admin A2 emergency recovery + credential issuance (R-01 … R-12)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let hasher: RecoveryCodeHasher;
  /**
   * The operator-CLI side (credential issuance, recovery-authority commands). With ADMIN_TEST_CLI_DATABASE_URL set it
   * is a separate connection AS THE CLI ROLE (least-privilege run); otherwise the owner fixture connection.
   */
  let cli: PrismaClient;
  let n = 0;
  const email = () => `rec${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv(), AUTHORITY_ENV);
    c = new SignedAdminClient(t);
    hasher = t.app.get(AdminCryptoService).hasher;
    const cliUrl = process.env.ADMIN_TEST_CLI_DATABASE_URL?.trim();
    if (cliUrl) {
      cli = new PrismaClient({ datasources: { db: { url: cliUrl } } });
      const [who] = await cli.$queryRaw<Array<{ u: string }>>`SELECT current_user AS u`;
      if (who.u !== decodeURIComponent(new URL(cliUrl).username)) throw new Error(`CLI connection runs as ${who.u}`);
    } else {
      cli = t.prisma;
    }
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
    // The cool-off is also enforced against the DATABASE clock (now()); keep the test clock behind real time.
    t.clock.set(Date.UTC(2026, 10, 27, 10, 0, 0));
  });
  afterAll(async () => {
    if (cli && cli !== t.prisma) await cli.$disconnect();
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  const deps = (env: Record<string, string> = AUTHORITY_ENV): EmergencyDeps => ({
    db: cli,
    authority: parseRecoveryAuthorityConfig(env as NodeJS.ProcessEnv),
    audit: new AdminAuditService(cli as never),
    resolver: new PermissionResolver(cli as never, t.clock),
    now: () => t.clock.now(),
    sealer: testSealer,
  });
  const denied = (reasonCode: string) => t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_RECOVERY_AUTHORITY_DENIED', reasonCode } });

  /** The production situation: the person used a recovery code; the login was refused and the account restricted. */
  async function restrictViaRecoveryCode(s: SeededStaff): Promise<string> {
    const mfa = t.app.get(StaffMfaService);
    const codes = await t.prisma.$transaction((tx) => mfa.issueRecoveryCodes(tx, s.staffId, t.clock.now()));
    const login = await c.send('POST', `${A}/login`, { body: { email: s.email, password: s.password } }).expect(200);
    const ck = setCookies(login);
    const r = await c.send('POST', `${A}/mfa/recovery`, { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)!, body: { code: codes[0] } });
    expect([r.status, r.body.error?.code]).toEqual([403, 'RECOVERY_SECURITY_REVIEW_REQUIRED']);
    const row = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: s.staffId } });
    expect(row.recoveryReviewRequiredAt).not.toBeNull();
    return row.recoveryReviewAuthorizationId!;
  }

  async function stepUp(live: Live, s: SeededStaff, operation: string, targetType: string, targetId: string, targetVersion: number, body: unknown) {
    const st = await c.send('POST', `${API}/governance/step-up`, {
      session: live.session,
      csrf: live.csrf,
      body: { operation, targetType, targetId, targetVersion, payloadHash: sha256Hex(JSON.stringify(body)) },
    });
    expect([st.status, st.body.error?.code]).toEqual([200, undefined]);
    t.clock.nextTotpStep();
    const v = await c
      .send('POST', `${A}/step-up/verify`, { session: live.session, csrf: live.csrf, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } })
      .expect(200);
    return v.body.data.stepUpToken as string;
  }
  const version = async (staffId: string) => (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: staffId } })).version;

  async function emergencyRequest(live: Live, maker: SeededStaff, target: SeededStaff, authId: string, emergency = true) {
    const body = { recoveryAuthorizationId: authId, identityVerification: { method: 'VIDEO_CALL', reference: 'SEC-CASE-E1' }, reason: 'Last unrestricted Super Admin requests recovery.', emergency };
    const v = await version(target.staffId);
    const token = await stepUp(live, maker, 'governance.request.STAFF_RECOVERY_COMPLETE', 'staff_account', target.staffId, v, body);
    return c.send('POST', `${API}/staff/${target.staffId}/recovery-review`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${v}"` });
  }

  async function enrol(inv: { invitationToken: string; enrolmentPin: string }, mail: string, accept = true, password = NEW_PASSWORD) {
    if (accept) await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: inv.invitationToken, password } }).expect(200);
    const login = await c.send('POST', `${A}/login`, { body: { email: mail, password } });
    expect([login.status, login.body.error?.code]).toEqual([200, undefined]);
    const ck = setCookies(login);
    const ch = { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    const en = await c.send('POST', `${A}/mfa/enrol`, { ...ch, body: { method: 'totp', enrolmentPin: inv.enrolmentPin } }).expect(200);
    const secret = base32Decode(new URL(en.body.data.otpauthUri).searchParams.get('secret')!);
    t.clock.nextTotpStep();
    await c.send('POST', `${A}/mfa/enrol/confirm`, { ...ch, body: { enrolmentId: en.body.data.enrolmentId, code: totpNow(secret, t.clock) } }).expect(200);
    t.clock.nextTotpStep();
    return c.send('POST', `${A}/mfa/verify`, { ...ch, body: { method: 'totp', code: totpNow(secret, t.clock) } });
  }

  /** Two Super Admins; the second is recovery-restricted (the production state). */
  async function productionState() {
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const l2old = await loginStaff(t, c, sa2); // a live session that recovery must revoke
    const authId = await restrictViaRecoveryCode(sa2);
    const l1 = await loginStaff(t, c, sa1);
    return { sa1, sa2, l1, l2old, authId };
  }

  /**
   * A2-IR: since the independent recovery authorization, the production state above is resolved by sa1 alone (see
   * admin-a2-independent-recovery.e2e-spec.ts). The staff-made emergency request (E1) remains only for a configuration
   * in which NO ONE can authorize or check a recovery — here: the approved Super Admin definition lacks
   * staff.mfa.reset.approve, so sa1 can request but neither approve nor authorize independently.
   */
  async function lockoutState() {
    const baseline = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'SUPER_ADMIN', status: 'UNAPPROVED_BASELINE' }, orderBy: { version: 'asc' } });
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now(), permissions: baseline.permissions.filter((p) => p !== 'staff.mfa.reset.approve') });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const l2old = await loginStaff(t, c, sa2);
    const authId = await restrictViaRecoveryCode(sa2);
    const l1 = await loginStaff(t, c, sa1);
    return { sa1, sa2, l1, l2old, authId };
  }
  /** Restores the full approved Super Admin definition (sa1 becomes an eligible independent authorizer). */
  const restoreFullSuperAdmin = () => approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });

  // ── E1 ──────────────────────────────────────────────────────────────────────

  it('R-01 E1 (nobody can authorize or check): the only unrestricted Super Admin requests; staff cannot approve; cool-off; one authority signs; old credentials die; NEW password + NEW MFA restore the account', async () => {
    const { sa1, sa2, l1, l2old, authId } = await lockoutState();
    const r = await emergencyRequest(l1, sa1, sa2, authId);
    expect([r.status, r.body.error?.code]).toEqual([202, undefined]);
    expect(r.body.data).toMatchObject({ emergency: true, status: 'PENDING', viewer: { canApprove: false, blockedReason: 'SELF_APPROVAL' } });
    const id = r.body.data.id as string;
    const req = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    expect(req.authorityNotBefore!.getTime() - req.createdAt.getTime()).toBe(COOLOFF * 1000);

    // No staff decision is possible on an emergency request (even by the only other staff member).
    const staffTry = await c.send('POST', `${API}/approvals/${id}/approve`, { ...l1, body: { reason: 'Trying to approve it myself.' }, idempotencyKey: key(), ifMatch: '"1"' });
    expect(staffTry.status).toBeGreaterThanOrEqual(403);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');

    // Cool-off: no statement can even be prepared.
    await expect(prepareApprovalStatement(deps(), { requestId: id, keyId: RA_A.keyId })).rejects.toMatchObject({ code: 'COOLOFF_ACTIVE' });
    const desc = await describeEmergencyRequest(deps(), id);
    expect(desc).toMatchObject({ status: 'PENDING', maker: `staff:${sa1.staffId}`, recoveryRecord: authId, coolOffRemainingSeconds: COOLOFF });
    expect(JSON.stringify(desc)).not.toMatch(/payloadHash|signature|idempotency/i);

    t.clock.advance(COOLOFF + 1);
    const { statement } = await prepareApprovalStatement(deps(), { requestId: id, keyId: RA_A.keyId, validHours: 2 });
    expect(statement).toContain(`targetStaffId:${sa2.staffId}`);
    expect(statement).toContain(`requestId:${id}`);
    const signature = signWith(RA_A, statement);

    const ok = await approveWithAuthority(deps(), { ...CTX, statement, signature, reason: 'Identity verified by the board chair on a video call.', identityVerifiedByAuthority: true });
    expect(ok).toMatchObject({ approvalRequestId: id, targetStaffId: sa2.staffId, authorityId: RA_A.keyId });

    const approved = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    expect([approved.status, approved.checkerKind, approved.authorityKeyId, approved.checkerStaffId]).toEqual(['APPROVED', 'RECOVERY_AUTHORITY', RA_A.keyId, null]);
    expect(approved.authorizationMode).toBe('STANDARD_MAKER_CHECKER_V1');
    expect(approved.authoritySignatureHash).toMatch(/^[0-9a-f]{64}$/);
    // Every old credential is gone.
    const mid = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } });
    expect([mid.status, mid.passwordHash]).toEqual(['INVITED', null]);
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: sa2.staffId, revokedAt: null } })).toBe(0);
    expect(await t.prisma.staffMfaFactor.count({ where: { staffAccountId: sa2.staffId, status: 'ACTIVE' } })).toBe(0);
    expect(await t.prisma.staffRecoveryCode.count({ where: { staffAccountId: sa2.staffId, usedAt: null, invalidatedAt: null } })).toBe(0);
    expect((await c.send('GET', `${API}/staff/${sa2.staffId}`, { session: l2old.session })).status).toBe(401);
    expect((await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: sa2.password } })).status).toBe(401);
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: sa2.staffId, purpose: 'RECOVERY', status: 'OPEN' } })).toBe(1);
    const auditRow = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'STAFF_RECOVERY_AUTHORITY_APPROVED' } });
    expect(json(auditRow.details)).not.toContain(signature);

    // Replay of the same signed statement: the request is closed; nothing changes.
    await expect(approveWithAuthority(deps(), { ...CTX, statement, signature, reason: 'Replaying the same statement.', identityVerifiedByAuthority: true })).rejects.toMatchObject({ code: 'APPROVAL_NOT_PENDING' });

    // Audited credential issuance, then a NEW password + NEW authenticator.
    const issued = await issueProvisionedCredentials(cli, hasher, { email: sa2.email, ...OP, now: t.clock.now() });
    expect(issued.purpose).toBe('RECOVERY');
    const v = await enrol(issued.invitation, sa2.email);
    expect([v.status, v.body.data.roles]).toEqual([200, ['SUPER_ADMIN']]);
    const done = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } });
    expect([done.status, done.recoveryReviewRequiredAt, done.recoveryReviewAuthorizationId]).toEqual(['ACTIVE', null, null]);
    expect((await t.prisma.staffRecoveryAuthorization.findUniqueOrThrow({ where: { id: authId } })).status).toBe('RECOVERY_COMPLETED');
    for (const action of ['STAFF_RECOVERY_EMERGENCY_REQUESTED', 'STAFF_RECOVERY_AUTHORITY_APPROVED', 'STAFF_CREDENTIALS_ISSUED', 'STAFF_RECOVERY_COMPLETED']) {
      expect([action, await t.prisma.adminAuditEvent.count({ where: { action } })]).toEqual([action, 1]);
    }
  });

  it('R-02 E1 negatives: invalid/forged/tampered signatures, unknown key, identity not confirmed, expired statement, stale target — all refused, audited, nothing changed', async () => {
    const { sa1, sa2, l1, authId } = await lockoutState();
    const id = (await emergencyRequest(l1, sa1, sa2, authId)).body.data.id as string;
    t.clock.advance(COOLOFF + 1);
    const { statement } = await prepareApprovalStatement(deps(), { requestId: id, keyId: RA_A.keyId, validHours: 1 });
    const base = { ...CTX, reason: 'Identity verified by the board chair on a video call.', identityVerifiedByAuthority: true };

    // A key that merely claims RA_A's key id.
    await expect(approveWithAuthority(deps(), { ...base, statement, signature: signWith(ROGUE, statement) })).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    // RA_B's valid signature over a statement naming RA_A.
    await expect(approveWithAuthority(deps(), { ...base, statement, signature: signWith(RA_B, statement) })).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    await expect(approveWithAuthority(deps(), { ...base, statement, signature: 'not-base64!' })).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    // A correctly signed statement whose target version was altered.
    const tampered = statement.replace(/targetVersion:(\d+)/, (_m, v: string) => `targetVersion:${Number(v) + 1}`);
    await expect(approveWithAuthority(deps(), { ...base, statement: tampered, signature: signWith(RA_A, tampered) })).rejects.toMatchObject({ code: 'STATEMENT_MISMATCH' });
    // Retargeted to another staff member.
    const retarget = statement.replace(`targetStaffId:${sa2.staffId}`, `targetStaffId:${sa1.staffId}`);
    await expect(approveWithAuthority(deps(), { ...base, statement: retarget, signature: signWith(RA_A, retarget) })).rejects.toMatchObject({ code: 'STATEMENT_MISMATCH' });
    // Key not configured.
    const unknown = statement.replace(`keyId:${RA_A.keyId}`, 'keyId:ra-not-configured');
    await expect(approveWithAuthority(deps(), { ...base, statement: unknown, signature: signWith(RA_A, unknown) })).rejects.toMatchObject({ code: 'UNKNOWN_AUTHORITY' });
    await expect(approveWithAuthority(deps(), { ...base, identityVerifiedByAuthority: false, statement, signature: signWith(RA_A, statement) })).rejects.toMatchObject({ code: 'IDENTITY_NOT_CONFIRMED' });
    await expect(approveWithAuthority(deps(), { ...base, statement: 'garbage', signature: signWith(RA_A, 'garbage') })).rejects.toMatchObject({ code: 'STATEMENT_INVALID' });

    expect(await denied('SIGNATURE_INVALID')).toBe(3);
    expect(await denied('STATEMENT_MISMATCH')).toBe(2);
    expect(await denied('UNKNOWN_AUTHORITY')).toBe(1);
    expect(await denied('IDENTITY_NOT_CONFIRMED')).toBe(1);
    const leaked = await t.prisma.adminAuditEvent.findMany({ where: { action: 'STAFF_RECOVERY_AUTHORITY_DENIED' } });
    expect(json(leaked)).not.toMatch(/SF-ADMIN-RECOVERY|signature"/);

    // Statement expiry (1 h validity).
    t.clock.advance(3601);
    await expect(approveWithAuthority(deps(), { ...base, statement, signature: signWith(RA_A, statement) })).rejects.toMatchObject({ code: 'STATEMENT_EXPIRED' });

    // The target changed after the request: STALE (committed), and the request is closed.
    await t.fx.staffAccount.update({ where: { id: sa2.staffId }, data: { displayName: 'Synthetic Renamed', version: { increment: 1 } } });
    const fresh = await prepareApprovalStatement(deps(), { requestId: id, keyId: RA_A.keyId, validHours: 1 });
    await expect(approveWithAuthority(deps(), { ...base, statement: fresh.statement, signature: signWith(RA_A, fresh.statement) })).rejects.toMatchObject({ code: 'APPROVAL_STALE' });
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('STALE');
    const target = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } });
    expect([target.status, target.recoveryReviewAuthorizationId]).toEqual(['ACTIVE', authId]);
  });

  it('R-03 emergency path refused while an independent authorizer or staff checker exists (API and CLI) and when disabled/misconfigured', async () => {
    const { sa1, sa2, l1, authId } = await lockoutState();
    const id = (await emergencyRequest(l1, sa1, sa2, authId)).body.data.id as string;
    t.clock.advance(COOLOFF + 1);
    const { statement } = await prepareApprovalStatement(deps(), { requestId: id, keyId: RA_A.keyId });
    // A2-IR: the full Super Admin definition is approved after the request: sa1 can now authorize independently.
    await restoreFullSuperAdmin();
    await expect(
      approveWithAuthority(deps(), { ...CTX, statement, signature: signWith(RA_A, statement), reason: 'Identity verified by the board chair.', identityVerifiedByAuthority: true }),
    ).rejects.toMatchObject({ code: 'INDEPENDENT_AUTHORIZATION_AVAILABLE' });
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(await denied('INDEPENDENT_AUTHORIZATION_AVAILABLE')).toBe(1);
    // A third, unrestricted Super Admin appears: an independent staff checker exists as well.
    await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    await expect(
      approveWithAuthority(deps(), { ...CTX, statement, signature: signWith(RA_A, statement), reason: 'Identity verified by the board chair.', identityVerifiedByAuthority: true }),
    ).rejects.toMatchObject({ code: 'INDEPENDENT_CHECKER_AVAILABLE' });
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(await denied('INDEPENDENT_CHECKER_AVAILABLE')).toBe(1);

    // Disabled by default / broken configuration keeps every authority command closed.
    for (const env of [{}, { ADMIN_EMERGENCY_RECOVERY_ENABLED: 'true', ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: keysJson(RA_A) }, { ...AUTHORITY_ENV, ADMIN_EMERGENCY_RECOVERY_COOLOFF_SECONDS: '60' }, { ...AUTHORITY_ENV, ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: keysJson(RA_A, { ...RA_B, holder: 'synthetic  BOARD chair' }) }]) {
      await expect(prepareApprovalStatement(deps(env as Record<string, string>), { requestId: id, keyId: RA_A.keyId })).rejects.toMatchObject({ code: 'EMERGENCY_RECOVERY_DISABLED' });
      await expect(
        approveWithAuthority(deps(env as Record<string, string>), { ...CTX, statement, signature: signWith(RA_A, statement), reason: 'Identity verified by the board chair.', identityVerifiedByAuthority: true }),
      ).rejects.toMatchObject({ code: 'EMERGENCY_RECOVERY_DISABLED' });
    }
  });

  it('R-04 database guard: the cool-off, the decision shape and the signature uniqueness hold even for a direct UPDATE', async () => {
    const { sa1, sa2, l1, authId } = await lockoutState();
    const id = (await emergencyRequest(l1, sa1, sa2, authId)).body.data.id as string;
    const req = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    // Approved "before" the cool-off ended (decidedAt < authorityNotBefore): refused by the trigger.
    await expect(
      t.fx.adminApprovalRequest.update({
        where: { id },
        data: { status: 'APPROVED', version: 2, checkerKind: 'RECOVERY_AUTHORITY', authorityKeyId: RA_A.keyId, authoritySignatureHash: 'a'.repeat(64), decisionReason: 'Direct database approval.', decidedAt: req.createdAt, executedAt: req.createdAt },
      }),
    ).rejects.toThrow(/cool-off/);
    // A staff checker on an emergency request is not a valid decision shape either (no staff checker exists anyway).
    await expect(
      t.fx.adminApprovalRequest.update({
        where: { id },
        data: { status: 'APPROVED', version: 2, checkerKind: 'STAFF', checkerStaffId: sa1.staffId, decisionReason: 'Self approval attempt.', decidedAt: new Date(), executedAt: new Date() },
      }),
    ).rejects.toThrow();
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
  });

  // ── E2 ──────────────────────────────────────────────────────────────────────

  it('R-05 E2 total lockout: authority A requests, authority B approves after the cool-off; A cannot approve its own request; replay refused', async () => {
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    const sa = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const authId = await restrictViaRecoveryCode(sa);
    const input = { email: sa.email, recoveryRecordId: authId, identityMethod: 'IN_PERSON', identityReference: 'SEC-CASE-E2', reason: 'Total lockout: the only Super Admin is restricted.' };

    // One configured key is not enough for E2.
    const oneKey = { ...AUTHORITY_ENV, ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: keysJson(RA_A) };
    await expect(prepareRequestStatement(deps(oneKey), { ...input, keyId: RA_A.keyId })).rejects.toMatchObject({ code: 'SECOND_AUTHORITY_REQUIRED' });

    const { statement: reqStatement } = await prepareRequestStatement(deps(), { ...input, keyId: RA_A.keyId, validHours: 2 });
    // The statement binds the exact request details: a different reason does not verify as the same request.
    await expect(requestWithAuthority(deps(), { ...input, ...CTX, reason: 'A different reason entirely here.', statement: reqStatement, signature: signWith(RA_A, reqStatement) })).rejects.toMatchObject({ code: 'STATEMENT_MISMATCH' });
    await expect(requestWithAuthority(deps(), { ...input, ...CTX, statement: reqStatement, signature: signWith(RA_B, reqStatement) })).rejects.toMatchObject({ code: 'SIGNATURE_INVALID' });
    const reqSig = signWith(RA_A, reqStatement);
    const made = await requestWithAuthority(deps(), { ...input, ...CTX, statement: reqStatement, signature: reqSig });
    const id = made.approvalRequestId as string;
    const row = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    expect([row.makerKind, row.makerStaffId, row.makerAuthorityKeyId, row.emergency]).toEqual(['RECOVERY_AUTHORITY', null, RA_A.keyId, true]);

    // Replay of the REQUEST statement: refused (a request is already pending / the id is used).
    await expect(requestWithAuthority(deps(), { ...input, ...CTX, statement: reqStatement, signature: reqSig })).rejects.toMatchObject({ code: expect.stringMatching(/APPROVAL_ALREADY_PENDING|SIGNATURE_REPLAYED/) });

    // Cool-off, then same-authority misuse.
    await expect(prepareApprovalStatement(deps(), { requestId: id, keyId: RA_B.keyId })).rejects.toMatchObject({ code: 'COOLOFF_ACTIVE' });
    t.clock.advance(COOLOFF + 1);
    await expect(prepareApprovalStatement(deps(), { requestId: id, keyId: RA_A.keyId })).rejects.toMatchObject({ code: 'SAME_AUTHORITY' });
    // A hand-built APPROVE statement for key A (correctly signed by A) is refused too.
    const { statement: forB } = await prepareApprovalStatement(deps(), { requestId: id, keyId: RA_B.keyId });
    const forA = forB.replace(`keyId:${RA_B.keyId}`, `keyId:${RA_A.keyId}`);
    await expect(approveWithAuthority(deps(), { ...CTX, statement: forA, signature: signWith(RA_A, forA), reason: 'Self-approval by authority A.', identityVerifiedByAuthority: true })).rejects.toMatchObject({ code: 'SAME_AUTHORITY' });
    expect(await denied('SAME_AUTHORITY')).toBe(1);

    const ok = await approveWithAuthority(deps(), { ...CTX, statement: forB, signature: signWith(RA_B, forB), reason: 'Identity verified in person by external counsel.', identityVerifiedByAuthority: true });
    expect(ok).toMatchObject({ approvalRequestId: id, authorityId: RA_B.keyId });
    expect(await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'APPROVED', checkerKind: 'RECOVERY_AUTHORITY', authorityKeyId: RA_B.keyId,
      authorizationMode: 'STANDARD_MAKER_CHECKER_V1',
    });
    // Database: a row reusing the request signature digest is impossible.
    await expect(
      t.fx.adminApprovalRequest.create({
        // A2-FAS: freshly sealed (authzEvidence: undefined) so the unique signature digest — not the evidence binding —
        // is what refuses the copy.
        data: { ...row, id: '00000000-0000-4000-8000-0000000000e2', idempotencyKey: `ra_${'f'.repeat(32)}`, payload: row.payload as never, status: 'PENDING', version: 1, targetId: row.targetId, authzEvidence: undefined } as never,
      }),
    ).rejects.toThrow(/makerSignatureHash|Unique constraint/);

    const issued = await issueProvisionedCredentials(cli, hasher, { email: sa.email, ...OP, now: t.clock.now() });
    const v = await enrol(issued.invitation, sa.email);
    expect(v.status).toBe(200);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa.staffId } })).recoveryReviewRequiredAt).toBeNull();
  });

  it('R-06 E2 refused while any staff member can still make the request (STAFF_MAKER_AVAILABLE)', async () => {
    const { sa2, authId } = await productionState();
    const input = { email: sa2.email, recoveryRecordId: authId, identityMethod: 'IN_PERSON', identityReference: 'SEC-CASE-E2B', reason: 'Attempted total-lockout request.' };
    await expect(prepareRequestStatement(deps(), { ...input, keyId: RA_A.keyId })).rejects.toMatchObject({ code: 'STAFF_MAKER_AVAILABLE' });
  });

  // ── Credential issuance (A2-14) ─────────────────────────────────────────────

  async function approvedInvite() {
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    await approveRoleDefinitionForTest(t.prisma, 'OPERATIONS', { now: t.clock.now() });
    const sa1 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const l1 = await loginStaff(t, c, sa1);
    const l2 = await loginStaff(t, c, sa2);
    const mail = email();
    const body = { email: mail, displayName: 'Synthetic Executive Assistant', roleKeys: ['OPERATIONS'], reason: 'Executive assistant onboarding, HR-2201.' };
    const tok = await stepUp(l1, sa1, 'governance.request.STAFF_INVITE', 'staff_directory', 'invite', 0, body);
    const req = await c.send('POST', `${API}/staff/invitations`, { ...l1, body, stepUp: tok, idempotencyKey: key() });
    expect(req.status).toBe(202);
    const id = req.body.data.id as string;
    const dbody = { reason: 'Verified with the line manager.' };
    const dtok = await stepUp(l2, sa2, 'governance.approve', 'admin_approval_request', id, 1, dbody);
    const ok = await c.send('POST', `${API}/approvals/${id}/approve`, { ...l2, body: dbody, stepUp: dtok, idempotencyKey: key(), ifMatch: '"1"' });
    expect(ok.status).toBe(200);
    const staff = await t.prisma.staffAccount.findUniqueOrThrow({ where: { normalizedEmail: mail } });
    return { mail, staffId: staff.id };
  }
  const issueFailures = (reasonCode?: string) => t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_CREDENTIALS_ISSUE_FAILED', ...(reasonCode ? { reasonCode } : {}) } });

  it('R-07 a disk failure during delivery rolls the issue back: ticket stays OPEN, no invitation, failure audited; the retry succeeds', async () => {
    const { mail, staffId } = await approvedInvite();
    const enospc = () => {
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    };
    await expect(issueProvisionedCredentials(cli, hasher, { email: mail, ...OP, now: t.clock.now() }, enospc)).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(await t.prisma.staffProvisioningTicket.count({ where: { staffAccountId: staffId, status: 'OPEN' } })).toBe(1);
    expect(await t.prisma.staffInvitation.count({ where: { staffAccountId: staffId } })).toBe(0);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_CREDENTIALS_ISSUED' } })).toBe(0);
    expect(await issueFailures('FS_ENOSPC')).toBe(1);

    // Partial delivery with REAL files: the link file is written, the PIN write fails (short write) → both removed.
    mkdirSync(scratch, { recursive: true });
    const dir = mkdtempSync(join(scratch, 'r07-'));
    // The REAL production platform checks: POSIX → 0700 directory + uid/mode checks; Windows → icacls per file.
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
    try {
      const platform = currentPlatform();
      const files = claimCredentialFiles(join(dir, 'link.txt'), join(dir, 'pin.txt'), platform);
      let writes = 0;
      const failSecond = ((fd: number, buf: Buffer, off: number, len: number) => {
        writes += 1;
        if (fd === files[1].fd) return 0;
        return writeSync(fd, buf, off, len);
      }) as never;
      const deliver = credentialFileDeliverer(files, 'https://admin.starfetch.test/admin/invitation', failSecond);
      await expect(
        issueProvisionedCredentials(cli, hasher, { email: mail, ...OP, now: t.clock.now() }, deliver).catch((e) => {
          discard(files);
          throw e;
        }),
      ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
      expect(writes).toBeGreaterThan(1);
      expect(existsSync(join(dir, 'link.txt')) || existsSync(join(dir, 'pin.txt'))).toBe(false);
      expect(await t.prisma.staffInvitation.count({ where: { staffAccountId: staffId } })).toBe(0);
      expect(await issueFailures('WRITE_FAILED')).toBe(1);

      // A pre-existing PIN file: nothing is claimed, the first file is removed again, the DB is untouched.
      writeFileSync(join(dir, 'pin.txt'), 'occupied', { mode: 0o600 });
      expect(() => claimCredentialFiles(join(dir, 'link.txt'), join(dir, 'pin.txt'), platform)).toThrow(expect.objectContaining({ code: 'OUTPUT_FILE_EXISTS' }));
      expect(existsSync(join(dir, 'link.txt'))).toBe(false);
      expect(() => claimCredentialFiles(join(dir, 'same.txt'), join(dir, 'same.txt'), platform)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
      expect(existsSync(join(dir, 'same.txt'))).toBe(false);
      rmSync(join(dir, 'pin.txt'));

      // Retry: complete URL in the link file, PIN in the other; both owner-only.
      const ok = claimCredentialFiles(join(dir, 'link.txt'), join(dir, 'pin.txt'), platform);
      const issued = await issueProvisionedCredentials(cli, hasher, { email: mail, ...OP, now: t.clock.now() }, credentialFileDeliverer(ok, 'https://admin.starfetch.test/admin/invitation'));
      closeAll(ok);
      if (process.platform !== 'win32') for (const f of ok) expect(statSync(f.path).mode & 0o777).toBe(0o600);
      const link = readFileSync(join(dir, 'link.txt'), 'utf8').trim();
      expect(link).toBe(`https://admin.starfetch.test/admin/invitation#invitation=${issued.invitation.invitationToken}`);
      expect(new URL(link).hash).toMatch(/^#invitation=[A-Za-z0-9_-]{43}$/);
      expect(readFileSync(join(dir, 'pin.txt'), 'utf8').trim()).toBe(issued.invitation.enrolmentPin);
      const preview = await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: new URL(link).hash.slice('#invitation='.length) } });
      expect(preview.status).toBe(200);
      const auditTxt = json(await t.prisma.adminAuditEvent.findMany({ where: { action: { startsWith: 'STAFF_CREDENTIALS' } } }));
      expect(auditTxt).not.toContain(issued.invitation.invitationToken);
      expect(auditTxt).not.toContain(issued.invitation.enrolmentPin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('R-08 an expired ticket is closed (CANCELLED/EXPIRED) and audited; no credentials are created', async () => {
    const { mail, staffId } = await approvedInvite();
    t.clock.advance(15 * 24 * 3600);
    await expect(issueProvisionedCredentials(cli, hasher, { email: mail, ...OP, now: t.clock.now() })).rejects.toMatchObject({ code: 'TICKET_EXPIRED' });
    const ticket = await t.prisma.staffProvisioningTicket.findFirstOrThrow({ where: { staffAccountId: staffId } });
    expect([ticket.status, ticket.cancelReason]).toEqual(['CANCELLED', 'EXPIRED']);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_CREDENTIALS_TICKET_EXPIRED', targetId: staffId } })).toBe(1);
    expect(await t.prisma.staffInvitation.count({ where: { staffAccountId: staffId } })).toBe(0);
    await expect(issueProvisionedCredentials(cli, hasher, { email: mail, ...OP, now: t.clock.now() })).rejects.toMatchObject({ code: 'NO_OPEN_TICKET' });
  });

  it('R-09 reissue after loss: earlier link + PIN void, sessions revoked, limit 3, reason required, never after enrolment', async () => {
    const { mail, staffId } = await approvedInvite();
    await expect(reissueProvisionedCredentials(cli, hasher, { email: mail, ...OP, reason: 'Lost the link file.', now: t.clock.now() })).rejects.toMatchObject({ code: 'TICKET_STILL_OPEN' });
    const first = await issueProvisionedCredentials(cli, hasher, { email: mail, ...OP, now: t.clock.now() });
    await expect(reissueProvisionedCredentials(cli, hasher, { email: mail, ...OP, reason: 'short', now: t.clock.now() })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    // A failed reissue delivery changes nothing: the first credentials keep working.
    await expect(
      reissueProvisionedCredentials(cli, hasher, { email: mail, ...OP, reason: 'PIN email bounced.', now: t.clock.now() }, () => {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      }),
    ).rejects.toMatchObject({ code: 'EIO' });
    expect((await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: first.invitation.invitationToken } })).status).toBe(200);
    expect(await issueFailures('FS_EIO')).toBe(1);

    let last = first;
    for (let i = 1; i <= CREDENTIAL_REISSUE_LIMIT; i += 1) {
      t.clock.advance(60);
      const r = await reissueProvisionedCredentials(cli, hasher, { email: mail, ...OP, reason: `Delivery failed, attempt ${i}.`, now: t.clock.now() });
      expect(r.reissueCount).toBe(i);
      const old = await c.send('POST', `${A}/invitations/preview`, { body: { invitationToken: last.invitation.invitationToken } });
      expect(old.status).not.toBe(200);
      last = r;
    }
    const prior = await t.prisma.staffInvitation.findMany({ where: { staffAccountId: staffId }, orderBy: { createdAt: 'asc' } });
    expect(prior.filter((x) => x.revokedAt === null)).toHaveLength(1);
    await expect(reissueProvisionedCredentials(cli, hasher, { email: mail, ...OP, reason: 'One more time please.', now: t.clock.now() })).rejects.toMatchObject({ code: 'REISSUE_LIMIT_REACHED' });

    const v = await enrol(last.invitation, mail);
    expect(v.status).toBe(200);
    await expect(reissueProvisionedCredentials(cli, hasher, { email: mail, ...OP, reason: 'After enrolment attempt.', now: t.clock.now() })).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const audits = await t.prisma.adminAuditEvent.findMany({ where: { action: 'STAFF_CREDENTIALS_REISSUED' } });
    expect(audits).toHaveLength(CREDENTIAL_REISSUE_LIMIT);
    expect(json(audits)).not.toContain(last.invitation.invitationToken);
  });

  it('R-10 reissue revokes any session the person already opened with the earlier credentials (recovery purpose, password set, PIN lost)', async () => {
    const { sa1, sa2, l1, authId } = await lockoutState();
    const id = (await emergencyRequest(l1, sa1, sa2, authId)).body.data.id as string;
    t.clock.advance(COOLOFF + 1);
    const { statement } = await prepareApprovalStatement(deps(), { requestId: id, keyId: RA_A.keyId });
    await approveWithAuthority(deps(), { ...CTX, statement, signature: signWith(RA_A, statement), reason: 'Identity verified by the board chair.', identityVerifiedByAuthority: true });
    const first = await issueProvisionedCredentials(cli, hasher, { email: sa2.email, ...OP, now: t.clock.now() });
    // New password set through the first link; the PIN file was then lost before MFA enrolment.
    await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: first.invitation.invitationToken, password: NEW_PASSWORD } }).expect(200);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).status).toBe('PENDING_MFA');
    const r = await reissueProvisionedCredentials(cli, hasher, { email: sa2.email, ...OP, reason: 'Recovery PIN file lost.', now: t.clock.now() });
    expect(r.purpose).toBe('RECOVERY');
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: sa2.staffId, revokedAt: null } })).toBe(0);
    // The old PIN is void; the new PIN completes enrolment with the already-set NEW password.
    const v = await enrol(r.invitation, sa2.email, false);
    expect(v.status).toBe(200);
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).recoveryReviewRequiredAt).toBeNull();
  });

  it('R-12 API: emergency request refused (422 INVALID_STATE) while an independent authorizer or staff checker exists; standard request without a checker gets 409 NO_ELIGIBLE_CHECKER pointing to the independent authorization', async () => {
    const { sa1, sa2, l1, authId } = await productionState();
    // No independent checker: the STANDARD path is refused; the response points to the independent authorization
    // (sa1 is eligible) and still reports whether the emergency path is configured.
    const std = await emergencyRequest(l1, sa1, sa2, authId, false);
    expect([std.status, std.body.error?.code]).toEqual([409, 'NO_ELIGIBLE_CHECKER']);
    expect(std.body.error?.context).toMatchObject({ emergencyRecovery: 'AVAILABLE', independentAuthorization: 'AVAILABLE', independentAuthorizers: 1 });
    // A2-IR: sa1 can authorize independently, so the EMERGENCY path is refused up front.
    const before = await t.prisma.adminApprovalRequest.count();
    const ia = await emergencyRequest(l1, sa1, sa2, authId, true);
    expect([ia.status, ia.body.error?.code]).toEqual([422, 'INVALID_STATE']);
    expect(ia.body.error?.context).toMatchObject({ independentAuthorizers: 1 });
    // A third unrestricted Super Admin with an active authenticator exists: refused (independent checker) as before.
    await seedActiveStaff(t, email(), ['SUPER_ADMIN']);
    const em = await emergencyRequest(l1, sa1, sa2, authId, true);
    expect([em.status, em.body.error?.code]).toEqual([422, 'INVALID_STATE']);
    expect(em.body.error?.context).toMatchObject({ eligibleCheckers: 1 });
    expect(await t.prisma.adminApprovalRequest.count()).toBe(before);
    expect(JSON.stringify(em.body)).not.toMatch(/stack|prisma|sql/i);
  });
});

describe('Admin A2 emergency recovery is off by default (R-11)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv(), { ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1', ADMIN_EMERGENCY_RECOVERY_ENABLED: undefined, ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: undefined });
    c = new SignedAdminClient(t);
  });
  beforeEach(() => cleanAdminTables(t.prisma));
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  it('R-11 without explicit enablement the API refuses emergency requests (503 FEATURE_UNAVAILABLE) and the CLI refuses every authority command', async () => {
    expect(parseRecoveryAuthorityConfig({} as NodeJS.ProcessEnv)).toEqual({ state: 'disabled', problems: [] });
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
    const sa1 = await seedActiveStaff(t, 'off1@synthetic.test', ['SUPER_ADMIN']);
    const sa2 = await seedActiveStaff(t, 'off2@synthetic.test', ['SUPER_ADMIN']);
    const l1 = await loginStaff(t, c, sa1);
    const v = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).version;
    const body = { recoveryAuthorizationId: '00000000-0000-4000-8000-000000000001', identityVerification: { method: 'IN_PERSON', reference: 'SEC-OFF' }, reason: 'Emergency path while disabled.', emergency: true };
    const r = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-review`, { ...l1, body, idempotencyKey: `idem_${randomBytes(12).toString('hex')}`, ifMatch: `"${v}"` });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(await t.prisma.adminApprovalRequest.count()).toBe(0);
    const off: EmergencyDeps = {
      db: t.prisma as never,
      authority: parseRecoveryAuthorityConfig({} as NodeJS.ProcessEnv),
      audit: new AdminAuditService(t.prisma as never),
      resolver: new PermissionResolver(t.prisma as never, t.clock),
      now: () => t.clock.now(),
      sealer: testSealer,
    };
    const anyId = '00000000-0000-4000-8000-000000000002';
    await expect(describeEmergencyRequest(off, anyId)).rejects.toMatchObject({ code: 'EMERGENCY_RECOVERY_DISABLED' });
    await expect(prepareApprovalStatement(off, { requestId: anyId, keyId: RA_A.keyId })).rejects.toMatchObject({ code: 'EMERGENCY_RECOVERY_DISABLED' });
    const reqInput = { email: sa2.email, recoveryRecordId: anyId, identityMethod: 'IN_PERSON', identityReference: 'SEC-OFF', reason: 'Emergency path while disabled.' };
    await expect(prepareRequestStatement(off, { ...reqInput, keyId: RA_A.keyId })).rejects.toMatchObject({ code: 'EMERGENCY_RECOVERY_DISABLED' });
    await expect(requestWithAuthority(off, { ...reqInput, ...CTX, statement: 'x', signature: 'x' })).rejects.toMatchObject({ code: 'EMERGENCY_RECOVERY_DISABLED' });
    await expect(approveWithAuthority(off, { ...CTX, statement: 'x', signature: 'x', reason: 'Identity verified by the board chair.', identityVerifiedByAuthority: true })).rejects.toMatchObject({ code: 'EMERGENCY_RECOVERY_DISABLED' });
  });
});
