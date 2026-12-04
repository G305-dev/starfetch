import { PrismaClient } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { issueProvisionedCredentials } from '../src/modules/admin/cli/admin-cli.governance';
import { verifyAuditChain } from '../src/modules/admin/cli/admin-cli.operations';
import { AdminCryptoService } from '../src/modules/admin/core/admin-crypto.service';
import { base32Decode } from '../src/modules/admin/crypto/totp';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { AdminTestApp, createAdminTestApp, loginStaff, makeAdminEnv, SeededStaff, setCookies, SignedAdminClient, totpNow } from './utils/admin-test-kit';

/**
 * A1→A2 UPGRADE REHEARSAL — stage 3 (decision A2-16). Runs ONLY when REHEARSAL_STATE points at the state file written
 * by stage 1 (docs/admin/ADMIN_A2_UPGRADE_REHEARSAL.md); otherwise the suite is skipped. It never cleans or resets
 * anything: it works on the rows the A1 CODE created before `prisma migrate deploy` applied the A2 migration, on the
 * isolated loopback starfetch_test database only.
 *
 * Proves, on migrated A1 data (two bootstrap Super Admins, SA-2 recovery-restricted by a recovery-code login):
 *   U-01 A1 credentials and the A1 session of the unrestricted Super Admin keep working after the upgrade;
 *   U-02 the restriction survives the upgrade (SA-2 cannot sign in; no staff path can lift it);
 *   U-03 (A2-IR correction) the restricted Super Admin is recovered by the unrestricted one through the INDEPENDENT
 *        RECOVERY AUTHORIZATION — with emergency recovery DISABLED (the production plan): step-up bound to SA-2 →
 *        executed at once (no checker, decisionMode INDEPENDENT_AUTHORIZATION) → old credentials revoked → audited
 *        credential issuance → NEW password + NEW authenticator; old password, A1 recovery codes and TOTP are dead;
 *   U-04 the audit chain, including every A1 event, is intact afterwards.
 * With ADMIN_TEST_APP_DATABASE_URL / ADMIN_TEST_CLI_DATABASE_URL set, the app and the CLI steps run as the restricted
 * runtime roles.
 */
const STATE_FILE = process.env.REHEARSAL_STATE?.trim();
const describeRehearsal = STATE_FILE ? describe : describe.skip;

const API = '/api/v1/admin';
const A = `${API}/auth`;
const NEW_PASSWORD = 'synthetic recovered passphrase after upgrade 91';
const OP_AUTHORIZE = 'governance.recovery.authorize';
// The production plan: governance enabled, emergency recovery NOT configured (A2-IR makes it unnecessary here).
const GOVERNANCE_ENV = {
  ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1',
  ADMIN_EMERGENCY_RECOVERY_ENABLED: undefined,
  ADMIN_RECOVERY_AUTHORITY_KEYS_JSON: undefined,
};

interface RehearsalState {
  adminEnv: { hmacKeyId: string; hmacKey: string; mfaKey: string; env: Record<string, string> };
  clockAtEndMs: number;
  sa1: { staffId: string; email: string; password: string; totpSecret: string; session: string; sessionIdleExpiresAt: string };
  sa2: { staffId: string; email: string; password: string; totpSecret: string; recoveryCodes: string[]; authorizationId: string };
}

describeRehearsal('A1→A2 upgrade rehearsal on migrated A1 data (U-01 … U-04)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let cli: PrismaClient;
  let st: RehearsalState;
  let sa1: SeededStaff;
  let sa2: SeededStaff;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    st = JSON.parse(readFileSync(STATE_FILE!, 'utf8')) as RehearsalState;
    const fresh = makeAdminEnv();
    const adminEnv = {
      ...fresh,
      // The A1 deployment's secrets: MFA ciphertexts and recovery-code HMACs were produced with these.
      mfaKey: Buffer.from(st.adminEnv.mfaKey, 'base64'),
      env: { ...fresh.env, ...st.adminEnv.env, ADMIN_BFF_HMAC_KEYS_JSON: fresh.env.ADMIN_BFF_HMAC_KEYS_JSON },
    };
    t = await createAdminTestApp(adminEnv, GOVERNANCE_ENV);
    c = new SignedAdminClient(t);
    // Continue the A1 timeline (kept behind real time, so DB now() is past every cool-off boundary).
    t.clock.set(st.clockAtEndMs + 5_000);
    const cliUrl = process.env.ADMIN_TEST_CLI_DATABASE_URL?.trim();
    cli = cliUrl ? new PrismaClient({ datasources: { db: { url: cliUrl } } }) : (t.prisma as unknown as PrismaClient);
    sa1 = { staffId: st.sa1.staffId, email: st.sa1.email, password: st.sa1.password, totpSecret: Buffer.from(st.sa1.totpSecret, 'base64'), factorId: '' };
    sa2 = { staffId: st.sa2.staffId, email: st.sa2.email, password: st.sa2.password, totpSecret: Buffer.from(st.sa2.totpSecret, 'base64'), factorId: '' };
  });
  afterAll(async () => {
    if (cli && cli !== (t.prisma as unknown)) await cli.$disconnect();
    await t?.app.close();
  });


  let l1: Awaited<ReturnType<typeof loginStaff>>;
  let a1EventCount = 0;

  it('U-01 A1 credentials and the A1 session of the unrestricted Super Admin keep working after the upgrade', async () => {
    a1EventCount = await t.prisma.adminAuditEvent.count();
    const stillIdle = t.clock.now() < new Date(st.sa1.sessionIdleExpiresAt);
    const old = await c.send('GET', `${A}/session`, { session: st.sa1.session });
    // The A1 session is honoured exactly as A1 would (15-minute idle policy measured on the A1 timeline).
    expect(old.status).toBe(stillIdle ? 200 : 401);
    l1 = await loginStaff(t, c, sa1);
    expect(l1.body.data.roles).toEqual(['SUPER_ADMIN']);
    const caps = await c.send('GET', `${API}/governance/capabilities`, { session: l1.session });
    expect(caps.body.data).toMatchObject({ governance: 'ENABLED', emergencyRecovery: 'DISABLED', independentRecoveryAuthorization: { allowed: true, reason: null } });
  });

  it('U-02 the recovery restriction survives the upgrade and no staff path lifts it', async () => {
    const login = await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: sa2.password } });
    let refused = login.body.error?.code as string | undefined;
    if (login.status === 200) {
      const ck = setCookies(login);
      t.clock.nextTotpStep();
      const v = await c.send('POST', `${A}/mfa/verify`, { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)!, body: { method: 'totp', code: totpNow(sa2.totpSecret, t.clock) } });
      expect(v.status).toBe(403);
      refused = v.body.error?.code;
    }
    expect(refused).toBe('RECOVERY_SECURITY_REVIEW_REQUIRED');
    const rec = await c.send('GET', `${API}/staff/${sa2.staffId}`, { session: l1.session }).expect(200);
    expect(rec.body.data.status).toBe('ACTIVE');
    // Reinstating / re-enabling around the review is refused by the database guard.
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "staff_accounts" SET "recoveryReviewRequiredAt" = NULL, "recoveryReviewAuthorizationId" = NULL WHERE "id" = $1::uuid`, sa2.staffId)).rejects.toThrow(/recovery security review cannot be cleared/);
    // Standard recovery needs an independent checker: there is none (SA-1 would be the maker).
    const body = { recoveryAuthorizationId: st.sa2.authorizationId, identityVerification: { method: 'VIDEO_CALL', reference: 'SEC-CASE-UPGRADE-1' }, reason: 'Restricted Super Admin recovery after the A2 upgrade.' };
    const v = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).version;
    const token = await stepUp(body, v);
    const r = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-review`, { ...l1, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect([r.status, r.body.error?.code]).toEqual([409, 'NO_ELIGIBLE_CHECKER']);
    // …but SA-1 qualifies as an independent authorizer (the migrated APPROVED SUPER_ADMIN definition), so the emergency
    // path is neither configured nor needed.
    expect(r.body.error?.context).toMatchObject({ emergencyRecovery: 'DISABLED', independentAuthorization: 'AVAILABLE', independentAuthorizers: 1 });
    const em = { ...body, emergency: true };
    const r2 = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-review`, { ...l1, body: em, stepUp: await stepUp(em, v), idempotencyKey: key(), ifMatch: `"${v}"` });
    expect([r2.status, r2.body.error?.code]).toEqual([503, 'FEATURE_UNAVAILABLE']);
    const rec2 = await c.send('GET', `${API}/staff/${sa2.staffId}`, { session: l1.session }).expect(200);
    expect(rec2.body.data.availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION).toMatchObject({ state: 'AVAILABLE', decisionMode: 'INDEPENDENT_AUTHORIZATION' });
    // SA-2 cannot be its own authorizer (it cannot even sign in), and nothing changed.
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).version).toBe(v);
  });

  async function stepUp(body: unknown, targetVersion: number, operation = 'governance.request.STAFF_RECOVERY_COMPLETE') {
    const s = await c.send('POST', `${API}/governance/step-up`, {
      ...l1,
      body: { operation, targetType: 'staff_account', targetId: sa2.staffId, targetVersion, payloadHash: sha256Hex(JSON.stringify(body)) },
    });
    expect([s.status, s.body.error?.code]).toEqual([200, undefined]);
    t.clock.nextTotpStep();
    const v = await c.send('POST', `${A}/step-up/verify`, { ...l1, body: { challengeId: s.body.data.challengeId, code: totpNow(sa1.totpSecret, t.clock) } }).expect(200);
    return v.body.data.stepUpToken as string;
  }

  it('U-03 the unrestricted Super Admin independently authorizes the recovery (emergency disabled); NEW password and NEW authenticator', async () => {
    const body = {
      recoveryAuthorizationId: st.sa2.authorizationId,
      identityVerification: { method: 'VIDEO_CALL', reference: 'SEC-CASE-UPGRADE-1' },
      identityVerified: true,
      reason: 'Restricted Super Admin recovery after the A2 upgrade (independent authorization).',
    };
    const v = (await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } })).version;
    const token = await stepUp(body, v, OP_AUTHORIZE);
    const r = await c.send('POST', `${API}/staff/${sa2.staffId}/recovery-authorization`, { ...l1, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${v}"` });
    expect([r.status, r.body.error?.code]).toEqual([200, undefined]);
    expect(r.body.data).toMatchObject({ status: 'APPROVED', emergency: false, decisionMode: 'INDEPENDENT_AUTHORIZATION', authorization: 'INDEPENDENT', checker: null, authorizer: { staffId: sa1.staffId } });
    const row = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: r.body.data.id as string } });
    expect([row.checkerKind, row.checkerStaffId, row.makerStaffId]).toEqual(['SINGLE_AUTHORIZER', null, sa1.staffId]);
    const mid = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } });
    expect([mid.status, mid.passwordHash]).toEqual(['INVITED', null]);
    expect(await t.prisma.staffMfaFactor.count({ where: { staffAccountId: sa2.staffId, status: 'ACTIVE' } })).toBe(0);
    expect(await t.prisma.staffRecoveryCode.count({ where: { staffAccountId: sa2.staffId, usedAt: null, invalidatedAt: null } })).toBe(0);
    expect(await t.prisma.staffSession.count({ where: { staffAccountId: sa2.staffId, revokedAt: null } })).toBe(0);

    const issued = await issueProvisionedCredentials(cli, t.app.get(AdminCryptoService).hasher, {
      email: sa2.email,
      operatorLabel: 'Synthetic Operator',
      issueReference: 'CHG-SYNTHETIC-UPGRADE-ISSUE',
      now: t.clock.now(),
    });
    expect(issued.purpose).toBe('RECOVERY');
    // The OLD password no longer works even before re-enrolment.
    expect((await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: sa2.password } })).status).toBe(401);

    await c.send('POST', `${A}/invitations/accept`, { body: { invitationToken: issued.invitation.invitationToken, password: NEW_PASSWORD } }).expect(200);
    const login = await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: NEW_PASSWORD } }).expect(200);
    const ck = setCookies(login);
    const ch = { challenge: ck.get(ADMIN_COOKIES.challenge)!, csrf: ck.get(ADMIN_COOKIES.csrf)! };
    // An A1 recovery code (unused before the recovery) is dead.
    const oldCode = await c.send('POST', `${A}/mfa/recovery`, { ...ch, body: { code: st.sa2.recoveryCodes[1] } });
    expect(oldCode.status).toBeGreaterThanOrEqual(400);
    const login2 = await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: NEW_PASSWORD } }).expect(200);
    const ck2 = setCookies(login2);
    const ch2 = { challenge: ck2.get(ADMIN_COOKIES.challenge)!, csrf: ck2.get(ADMIN_COOKIES.csrf)! };
    const en = await c.send('POST', `${A}/mfa/enrol`, { ...ch2, body: { method: 'totp', enrolmentPin: issued.invitation.enrolmentPin } }).expect(200);
    const secret = base32Decode(new URL(en.body.data.otpauthUri).searchParams.get('secret')!);
    expect(secret.equals(sa2.totpSecret)).toBe(false);
    t.clock.nextTotpStep();
    await c.send('POST', `${A}/mfa/enrol/confirm`, { ...ch2, body: { enrolmentId: en.body.data.enrolmentId, code: totpNow(secret, t.clock) } }).expect(200);
    t.clock.nextTotpStep();
    const fin = await c.send('POST', `${A}/mfa/verify`, { ...ch2, body: { method: 'totp', code: totpNow(secret, t.clock) } });
    expect([fin.status, fin.body.data?.roles]).toEqual([200, ['SUPER_ADMIN']]);

    const done = await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa2.staffId } });
    expect([done.status, done.recoveryReviewRequiredAt, done.recoveryReviewAuthorizationId]).toEqual(['ACTIVE', null, null]);
    expect((await t.prisma.staffRecoveryAuthorization.findUniqueOrThrow({ where: { id: st.sa2.authorizationId } })).status).toBe('RECOVERY_COMPLETED');
    // The old authenticator is dead: a code from the A1 secret is refused at the next login.
    const login3 = await c.send('POST', `${A}/login`, { body: { email: sa2.email, password: NEW_PASSWORD } }).expect(200);
    const ck3 = setCookies(login3);
    t.clock.nextTotpStep();
    const oldTotp = await c.send('POST', `${A}/mfa/verify`, { challenge: ck3.get(ADMIN_COOKIES.challenge)!, csrf: ck3.get(ADMIN_COOKIES.csrf)!, body: { method: 'totp', code: totpNow(sa2.totpSecret, t.clock) } });
    expect(oldTotp.status).toBe(401);
    // SA-1 is untouched: two usable Super Admins again.
    expect((await t.prisma.staffAccount.findUniqueOrThrow({ where: { id: sa1.staffId } })).status).toBe('ACTIVE');
  });

  it('U-04 the audit chain — every A1 event plus the recovery trail — is intact', async () => {
    expect(await verifyAuditChain(cli as never)).toBeNull();
    const trail = await t.prisma.adminAuditEvent.findMany({ where: { sequence: { gt: BigInt(a1EventCount) } }, orderBy: { sequence: 'asc' }, select: { action: true } });
    const actions = trail.map((x) => x.action);
    for (const a of ['STAFF_RECOVERY_INDEPENDENTLY_AUTHORIZED', 'STAFF_RECOVERY_APPROVED', 'STAFF_CREDENTIALS_ISSUED', 'STAFF_RECOVERY_COMPLETED']) expect(actions).toContain(a);
    expect(actions).not.toContain('STAFF_RECOVERY_EMERGENCY_REQUESTED');
    expect(actions).not.toContain('STAFF_RECOVERY_AUTHORITY_APPROVED');
  });
});
