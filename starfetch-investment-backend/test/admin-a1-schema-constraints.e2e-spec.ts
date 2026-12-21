import { randomBytes, randomUUID } from 'node:crypto';
import { AdminTestApp, cleanAdminTables, createAdminTestApp, makeAdminEnv, seedActiveStaff } from './utils/admin-test-kit';

/**
 * M1 constraint tests C-01 … C-10 [REAL-PG]: the database itself refuses
 * states the services must never create (defence in depth). Each statement is
 * expected to fail with the stated SQLSTATE. Synthetic rows only.
 *
 * A2-FAS: rows of the nine evidence-protected tables are written through the sealing fixture (`t.fx`) so that the
 * evidence guard accepts them and the constraint under test is what refuses (CHECK and unique constraints are evaluated
 * after the BEFORE triggers). Without evidence the boundary refuses first (42501) — proved in the trust-boundary suite.
 */
describe('Admin A1 — M1 schema constraints (real PostgreSQL)', () => {
  let t: AdminTestApp;

  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv());
  });
  beforeEach(() => cleanAdminTables(t.prisma));
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  const hex = () => randomBytes(32).toString('hex');
  /** SQLSTATE of a sealed Prisma write ('OK' when it succeeds). */
  async function fxState(p: Promise<unknown>): Promise<string> {
    try {
      await p;
      return 'OK';
    } catch (e) {
      const msg = String((e as Error).message);
      if ((e as { code?: string }).code === 'P2002' || /Unique constraint failed/.test(msg)) return '23505';
      const m = /code: \\?"(\w{5})\\?"/.exec(msg) ?? /Code: `(\w+)`/.exec(msg) ?? /\b(\d{5}|[0-9A-Z]{5})\b/.exec(msg);
      return m ? m[1] : msg;
    }
  }
  const session = (s: { staffId: string; factorId: string }, over: Record<string, unknown> = {}) => {
    const now = new Date();
    return t.fx.staffSession.create({
      data: {
        id: randomUUID(), staffAccountId: s.staffId, factorId: s.factorId, tokenHash: hex(), amr: ['pwd', 'otp', 'mfa'], ipClassHash: hex(), ipClassLabel: '203.0.113.x/24',
        mfaVerifiedAt: now, createdAt: now, lastActivityAt: now, idleExpiresAt: new Date(now.getTime() + 15 * 60e3), absoluteExpiresAt: new Date(now.getTime() + 8 * 3600e3), ...over,
      } as never,
    });
  };
  async function sqlState(sql: string): Promise<string> {
    try {
      await t.prisma.$executeRawUnsafe(sql);
      return 'OK';
    } catch (e) {
      const m = /Code: `(\w+)`/.exec(String((e as Error).message)) ?? /(\d{5}|[0-9A-Z]{5})/.exec(String((e as Error).message));
      return m ? m[1] : String(e);
    }
  }

  it('C-01 at most ONE live session per staff member (partial unique index, D-07b) → 23505', async () => {
    const s = await seedActiveStaff(t, 'c01@synthetic.test');
    expect(await fxState(session(s))).toBe('OK');
    expect(await fxState(session(s))).toBe('23505');
  });

  it('C-02 sessions cannot exceed 8 h absolute / 15 min idle, lack MFA in amr, or be recovery sessions → 23514', async () => {
    const s = await seedActiveStaff(t, 'c02@synthetic.test');
    const now = new Date();
    const fixed = { mfaVerifiedAt: now, createdAt: now, lastActivityAt: now };
    expect(await fxState(session(s, { ...fixed, absoluteExpiresAt: new Date(now.getTime() + 8 * 3600e3 + 1000) }))).toBe('23514');
    expect(await fxState(session(s, { ...fixed, idleExpiresAt: new Date(now.getTime() + 16 * 60e3) }))).toBe('23514');
    expect(await fxState(session(s, { amr: ['pwd'] }))).toBe('23514');
    expect(await fxState(session(s, { amr: ['pwd', 'mfa'] }))).toBe('23514');
    expect(await fxState(session(s, { recoveryCodeUsed: true }))).toBe('23514');
  });

  it('C-03 resets > 30 min and invitations > 72 h → 23514; challenge (300 s / 5 attempts) and step-up (5 min) CHECKs present', async () => {
    const s = await seedActiveStaff(t, 'c03@synthetic.test');
    const resetNow = new Date();
    expect(
      await fxState(t.fx.staffPasswordReset.create({ data: { id: randomUUID(), staffAccountId: s.staffId, tokenHash: hex(), expiresAt: new Date(resetNow.getTime() + 31 * 60e3), createdAt: resetNow } })),
    ).toBe('23514');
    expect(
      await sqlState(`INSERT INTO "staff_invitations" ("id","staffAccountId","tokenHash","enrolmentPinHmac","approvalReference","expiresAt","createdAt")
        VALUES (gen_random_uuid(), '${s.staffId}', '${hex()}', '${hex()}', 'SYN-REF', now() + interval '73 hours', now())`),
    ).toBe('23514');
    const cols = await t.prisma.$queryRawUnsafe<Array<{ column_name: string }>>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'staff_auth_challenges'`,
    );
    expect(cols.map((c) => c.column_name)).toEqual(expect.arrayContaining(['attempts', 'expiresAt', 'createdAt']));
    const checks = await t.prisma.$queryRawUnsafe<Array<{ conname: string; def: string }>>(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname IN ('staff_auth_challenges_ttl','staff_auth_challenges_attempts','staff_step_up_grants_ttl')`,
    );
    expect(checks.map((c) => c.conname).sort()).toEqual(['staff_auth_challenges_attempts', 'staff_auth_challenges_ttl', 'staff_step_up_grants_ttl']);
    expect(checks.find((c) => c.conname === 'staff_auth_challenges_ttl')!.def).toMatch(/00:05:00|300/);
    expect(checks.find((c) => c.conname === 'staff_step_up_grants_ttl')!.def).toMatch(/00:05:00|5 min/);
  });

  it('C-04 one ACTIVE and one PENDING factor per staff member; TOTP only in A1 → 23505 / 23514', async () => {
    const s = await seedActiveStaff(t, 'c04@synthetic.test');
    const factor = (status: string, type = 'TOTP') =>
      `INSERT INTO "staff_mfa_factors" ("id","staffAccountId","type","status","secretCiphertext","secretIv","secretAuthTag","keyVersion","confirmedAt")
       VALUES (gen_random_uuid(), '${s.staffId}', '${type}', '${status}', 'x', 'iv', 'tag', 'mfa-test-1', ${status === 'ACTIVE' ? 'now()' : 'NULL'})`;
    expect(
      await fxState(
        t.fx.staffMfaFactor.create({
          data: { id: randomUUID(), staffAccountId: s.staffId, type: 'TOTP', status: 'ACTIVE', secretCiphertext: 'x', secretIv: 'iv', secretAuthTag: 'tag', keyVersion: 'mfa-test-1', confirmedAt: new Date() } as never,
        }),
      ),
    ).toBe('23505');
    expect(await sqlState(factor('PENDING'))).toBe('OK');
    expect(await sqlState(factor('PENDING'))).toBe('23505');
    // TOTP only in A1: a WEBAUTHN row (the enum value exists for later phases) hits the CHECK.
    const s2 = await seedActiveStaff(t, 'c04b@synthetic.test');
    const webauthn = factor('PENDING', 'WEBAUTHN').replace(s.staffId, s2.staffId);
    let message = '';
    try {
      await t.prisma.$executeRawUnsafe(webauthn);
    } catch (e) {
      message = String((e as Error).message);
    }
    expect(message).toContain('23514');
    expect(message).toContain('staff_mfa_factors_totp_only_a1');
  });

  it('C-05 role assignments need bootstrap (Super Admin only) or an approval id; no unknown roles → 23514', async () => {
    const s = await seedActiveStaff(t, 'c05@synthetic.test', []);
    const ra = (roleKey: string, bootstrap: boolean, grantedApprovalId: string | null) =>
      fxState(t.fx.staffRoleAssignment.create({ data: { id: randomUUID(), staffAccountId: s.staffId, roleKey, status: 'ACTIVE', bootstrap, grantedApprovalId } as never }));
    expect(await ra('FINANCE', false, null)).toBe('23514');
    expect(await ra('FINANCE', true, null)).toBe('23514');
    expect(await ra('ROOT', false, '00000000-0000-4000-8000-000000000001')).toBe('23514');
  });

  it('C-06 bootstrap state: singleton id=1, exactly two distinct staff, reference required → 23514', async () => {
    const a = await seedActiveStaff(t, 'c06a@synthetic.test');
    const ins = (id: number, ids: string, ref: string) =>
      `INSERT INTO "admin_bootstrap_state" ("id","status","approvalReference","operatorLabel","staffAccountIds","issuedAt")
       VALUES (${id}, 'INVITATIONS_ISSUED', '${ref}', 'op', ${ids}, now())`;
    expect(await sqlState(ins(2, `ARRAY['${a.staffId}','00000000-0000-4000-8000-000000000002']::uuid[]`, 'SYN-REF'))).toBe('23514');
    expect(await sqlState(ins(1, `ARRAY['${a.staffId}','${a.staffId}']::uuid[]`, 'SYN-REF'))).toBe('23514');
    expect(await sqlState(ins(1, `ARRAY['${a.staffId}']::uuid[]`, 'SYN-REF'))).toBe('23514');
    expect(await sqlState(ins(1, `ARRAY['${a.staffId}','00000000-0000-4000-8000-000000000002']::uuid[]`, ''))).toBe('23514');
  });

  it('C-07 seeded catalogue and role definitions are immutable (UPDATE/DELETE/TRUNCATE) → 55000', async () => {
    // 102 + the four proposed A4/A5 keys (POL-09 / POL-27): products.deactivate.request, transactions.settle.request,
    // maturities.settlement.request and (0.5.0, migration 27) money-flows.verify.
    // Operational closeout (migration 30): + finance.wht.prepare and finance.wht.approve (proposed, POL-09) = 108.
    // Phase A8/A9 (migration 31): + support.internal-notes.write (proposed; catalogued, in no role baseline) = 109.
    expect(await t.prisma.staffPermission.count()).toBe(109);
    expect(await t.prisma.staffRoleDefinition.count()).toBe(7);
    for (const sql of [
      `UPDATE "staff_permissions" SET "nonGrantable" = false WHERE "key" = 'approvals.approve'`,
      `DELETE FROM "staff_permissions" WHERE "key" = 'approvals.approve'`,
      `TRUNCATE "staff_permissions" CASCADE`,
      `UPDATE "staff_role_definitions" SET "permissions" = ARRAY['approvals.approve']`,
      `DELETE FROM "staff_role_definitions"`,
      `TRUNCATE "staff_role_definitions" CASCADE`,
    ]) {
      expect(await sqlState(sql)).toBe('55000');
    }
    expect(await t.prisma.staffPermission.findUniqueOrThrow({ where: { key: 'approvals.approve' } })).toMatchObject({ nonGrantable: true });
  });

  it('C-08 recovery authorizations: A2 replaces the A1 pin with a forward-only status CHECK (definition check; transitions → 55000 are S-31 / A2 suites)', async () => {
    const s = await seedActiveStaff(t, 'c08@synthetic.test');
    const cols = await t.prisma.$queryRawUnsafe<Array<{ column_name: string; is_nullable: string }>>(
      `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_name = 'staff_recovery_authorizations'`,
    );
    expect(cols.map((c) => c.column_name)).toEqual(expect.arrayContaining(['status', 'staffAccountId']));
    const def = await t.prisma.$queryRawUnsafe<Array<{ def: string }>>(
      `SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname IN ('staff_recovery_authorizations_restricted_a1', 'staff_recovery_authorizations_status', 'staff_recovery_authorizations_progress') ORDER BY conname`,
    );
    // Phase A2 migration 20261202120000 drops the A1 pin and allows exactly the three recovery states.
    expect(def.map((d) => (d as { conname?: string }).conname)).toEqual(['staff_recovery_authorizations_progress', 'staff_recovery_authorizations_status']);
    expect(def[1].def).toContain('RESTRICTED_PENDING_SECURITY_REVIEW');
    expect(def[1].def).toContain('RECOVERY_APPROVED_REENROLMENT_PENDING');
    expect(def[1].def).toContain('RECOVERY_COMPLETED');
    expect(s.staffId).toBeTruthy();
  });

  it('C-09 nonces are unique per key id → 23505 (the replay barrier lives in PostgreSQL)', async () => {
    const ins = `INSERT INTO "admin_service_nonces" ("id","keyId","nonce","requestTimestamp","expiresAt") VALUES (gen_random_uuid(), 'bff-test-1', 'synthetic-unique-nonce-00001', now(), now() + interval '6 minutes')`;
    expect(await sqlState(ins)).toBe('OK');
    expect(await sqlState(ins)).toBe('23505');
  });

  it('C-10 no admin table references the investor users table (no shadow users / FK coupling)', async () => {
    const fks = await t.prisma.$queryRawUnsafe<Array<{ src: string; dst: string }>>(`
      SELECT c.conrelid::regclass::text AS src, c.confrelid::regclass::text AS dst
        FROM pg_constraint c
       WHERE c.contype = 'f'
         AND (c.conrelid::regclass::text LIKE 'staff_%' OR c.conrelid::regclass::text LIKE 'admin_%' OR c.conrelid::regclass::text LIKE '"staff_%' OR c.conrelid::regclass::text LIKE '"admin_%')`);
    expect(fks.length).toBeGreaterThan(0);
    expect(fks.filter((f) => !/staff_|admin_/.test(f.dst))).toEqual([]);
  });
});
