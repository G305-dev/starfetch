import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { runAccountBackfill, verifyAccountBackfill } from '../src/modules/admin/investor-accounts/account-backfill';
import { A3_BANK_SOURCE, BankSourceOwner, BankSourcePort, BankSourceResult, KmsBankSourceReader } from '../src/modules/admin/investor-accounts/bank-source.reader';
import { IndividualKycPayload } from '../src/modules/individual-kyc/individual-kyc.contract';
import { INDIVIDUAL_KYC_ENCRYPTION, IndividualKycEncryptedPayload, TestIndividualKycEncryptionProvider } from '../src/modules/individual-kyc/individual-kyc-encryption';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { assertDestructiveTestDatabaseAllowed } from './utils/e2e-db-guard';
import { loadOpenApiJson, SchemaValidator } from './utils/openapi-validate';
import { cleanDatabase, cookieJar, CSRF_COOKIE, REFRESH_COOKIE } from './utils/test-app';
import {
  AdminTestApp,
  approveRoleDefinitionForTest,
  cleanAdminTables,
  createAdminTestApp,
  loginStaff,
  makeAdminEnv,
  SeededStaff,
  seedActiveStaff,
  SignedAdminClient,
  testSealer,
  totpNow,
} from './utils/admin-test-kit';

/**
 * Phase A3 — Investor & Account Management and read-only Portfolio Management [REAL-PG].
 * Every effect is a maker-checker approval executed under the database custody guards; the bank verification is an
 * independent, step-up-bound direct action. Synthetic investors and a synthetic bank-details source only.
 */
const API = '/api/v1/admin';
const A = `${API}/auth`;
const PASSWORD = 'a perfectly valid passphrase';
const ORIGIN = 'http://localhost:3000';
const SECRET_FIELDS = /passwordHash|tokenHash|authzEvidence|accountNumber"|idempotencyKey|requestDigest|makerSessionId|checkerSessionId|encryptedPayload/;

type Live = { session: string; csrf: string };

/**
 * Synthetic bank-details source BACKED BY THE REAL SOURCE ROW: identity (profile id + version + APPROVED) is read
 * from individual_kyc_profiles exactly like the database checks it; only the decrypted bank name / last 4 are
 * synthetic. `set()` = the investor revises their bank details: the KYC row version moves (a new source revision).
 * IA-27 sets `real` to the production KmsBankSourceReader (resolved against the app's own encryption providers), so
 * the same flow runs on real encrypted KYC envelopes — see also bank-source.reader.spec.ts (corporate masking API).
 */
class DbBackedBankSource implements BankSourcePort {
  readonly details = new Map<string, { bankName: string; last4: string }>();
  real: BankSourcePort | null = null;
  constructor(private readonly db: () => AdminTestApp['prisma']) {}
  async set(userId: string, bankName: string, last4: string) {
    this.details.set(userId, { bankName, last4 });
    await kycFixture(this.db(), userId, `UPDATE "individual_kyc_profiles" SET "version" = "version" + 1 WHERE "investorUserId" = $1::uuid`);
  }
  async read(owner: BankSourceOwner): Promise<BankSourceResult> {
    if (this.real) return this.real.read(owner);
    if (owner.kind === 'JOINT') return { state: 'UNAVAILABLE', reason: 'JOINT_BANK_SOURCE_NOT_SUPPORTED' };
    if (owner.kind !== 'INDIVIDUAL' || !owner.userId) return { state: 'MISSING' };
    const row = await this.db().individualKycProfile.findUnique({ where: { investorUserId: owner.userId }, select: { id: true, version: true, status: true } });
    if (!row) return { state: 'MISSING' };
    if (row.status !== 'APPROVED') return { state: 'NOT_APPROVED' };
    const d = this.details.get(owner.userId);
    if (!d) return { state: 'MISSING' };
    return { state: 'OK', snapshot: { source: 'INDIVIDUAL_KYC', sourceRecordId: row.id, sourceVersion: row.version, bankName: d.bankName, last4: d.last4 } };
  }
}

/**
 * Synthetic KYC fixture write (individual KYC approval/revision has no workflow the tests can drive): the KYC guards
 * are disabled for ONE statement inside an identity-checked transaction on the synthetic database. Creates the row
 * (DRAFT) first if needed.
 */
async function kycFixture(db: AdminTestApp['prisma'], userId: string, sql: string, ...params: unknown[]) {
  assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
  if (!(await db.individualKycProfile.findUnique({ where: { investorUserId: userId } }))) await db.individualKycProfile.create({ data: { investorUserId: userId } });
  await db.$transaction(async (tx) => {
    const who = await tx.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
    if (who[0].db !== 'starfetch_test') throw new Error('refusing fixture outside starfetch_test');
    await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profiles" DISABLE TRIGGER "individual_kyc_profiles_update_guard"`);
    await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profiles" DISABLE TRIGGER "individual_kyc_profile_version_audit_guard"`);
    await tx.$executeRawUnsafe(sql, userId, ...params);
    await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profiles" ENABLE TRIGGER "individual_kyc_profiles_update_guard"`);
    await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profiles" ENABLE TRIGGER "individual_kyc_profile_version_audit_guard"`);
  });
}

describe('Admin A3 investor & account management (IA-01 … IA-12, IA-14)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  const bank = new DbBackedBankSource(() => t.prisma);
  /** The app's individual KYC encryption port: the real synthetic-envelope provider; `denied` = KMS AccessDenied. */
  const kycReal = new TestIndividualKycEncryptionProvider('test', randomBytes(32));
  const kycEncryption = {
    denied: false,
    encrypt: (p: string, id: string, u: string) => kycReal.encrypt(p, id, u),
    decrypt: (e: IndividualKycEncryptedPayload, id: string, u: string) => (kycEncryption.denied ? Promise.reject(new Error('AccessDeniedException (synthetic)')) : kycReal.decrypt(e, id, u)),
  };
  let n = 0;
  const email = (p = 'ia') => `${p}${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    t = await createAdminTestApp(
      makeAdminEnv(),
      { ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1', ADMIN_INVESTOR_ACCOUNTS_ENABLED: 'approved-v1' },
      [
        { provide: A3_BANK_SOURCE, useValue: bank },
        { provide: INDIVIDUAL_KYC_ENCRYPTION, useValue: kycEncryption },
      ],
    );
    c = new SignedAdminClient(t);
  });

  /** The synthetic KYC fixtures (IA-05 …) are removed explicitly: cleanDatabase does not own the KYC tables. */
  async function cleanKyc() {
    assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
    await t.prisma.$transaction(async (tx) => {
      const who = await tx.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
      if (who[0].db !== 'starfetch_test') throw new Error('refusing cleanup outside starfetch_test');
      await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profile_events" DISABLE TRIGGER "individual_kyc_profile_events_no_mutation"`);
      await tx.$executeRawUnsafe(`DELETE FROM "individual_kyc_profile_events"`);
      await tx.$executeRawUnsafe(`DELETE FROM "individual_kyc_documents"`);
      await tx.$executeRawUnsafe(`DELETE FROM "individual_kyc_profiles"`);
      await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profile_events" ENABLE TRIGGER "individual_kyc_profile_events_no_mutation"`);
    });
  }
  async function cleanAll() {
    await cleanAdminTables(t.prisma); // A3 rows reference approvals and users (RESTRICT): emptied here first
    await cleanKyc();
    await cleanDatabase(t.prisma);
  }

  beforeEach(async () => {
    await cleanAll();
    t.redis.store.clear();
    bank.details.clear();
    bank.real = null;
    kycEncryption.denied = false;
  });
  afterAll(async () => {
    await cleanAll();
    await t.app.close();
  });

  // ── Fixtures ───────────────────────────────────────────────────────────

  /** Two OPERATIONS members (maker, independent verifier), one COMPLIANCE checker and a MARKETING member (no access). */
  async function team() {
    for (const r of ['OPERATIONS', 'COMPLIANCE', 'MARKETING']) await approveRoleDefinitionForTest(t.prisma, r, { now: t.clock.now() });
    const ops1 = await seedActiveStaff(t, email('ops'), ['OPERATIONS']);
    const ops2 = await seedActiveStaff(t, email('ops'), ['OPERATIONS']);
    const comp = await seedActiveStaff(t, email('comp'), ['COMPLIANCE']);
    const mkt = await seedActiveStaff(t, email('mkt'), ['MARKETING']);
    return {
      ops1,
      ops2,
      comp,
      mkt,
      l1: await loginStaff(t, c, ops1),
      l2: await loginStaff(t, c, ops2),
      lc: await loginStaff(t, c, comp),
      lm: await loginStaff(t, c, mkt),
    };
  }
  type Team = Awaited<ReturnType<typeof team>>;

  async function verifiedInvestor(mail = email('inv')) {
    const reg = await request(t.server).post('/api/v1/auth/register').send({ firstName: 'Synthetic', lastName: 'Investor', email: mail, password: PASSWORD }).expect(201);
    await request(t.server)
      .post('/api/v1/auth/email/verify')
      .send({ verificationId: reg.body.data.verificationId, code: t.mailer.latestFor(mail)!.code })
      .expect(200);
    const login = await request(t.server).post('/api/v1/auth/login').send({ email: mail, password: PASSWORD }).expect(200);
    const jar = cookieJar(login);
    const userId = login.body.data.user.id as string;
    await t.prisma.user.update({ where: { id: userId }, data: { primaryAccountType: 'INDIVIDUAL' } });
    return { userId, email: mail, token: login.body.data.accessToken as string, refresh: jar.get(REFRESH_COOKIE)!.value, csrf: jar.get(CSRF_COOKIE)!.value };
  }

  /** A portfolio with holdings/transactions (minor units). */
  async function portfolioFor(owner: { userId?: string; jointAccountId?: string }, holdings: bigint[] = [150_000n, 2_500_000n], txs: bigint[] = [2_650_000n]) {
    const p = await t.prisma.portfolio.create({ data: { userId: owner.userId ?? null, jointAccountId: owner.jointAccountId ?? null } });
    for (const v of holdings) await t.prisma.holding.create({ data: { portfolioId: p.id, instrumentLabel: 'Synthetic Fund', valueMinor: v, asOf: new Date('2026-10-01T00:00:00Z') } });
    for (const v of txs) await t.prisma.transaction.create({ data: { portfolioId: p.id, type: 'DEPOSIT', status: 'COMPLETED', amountMinor: v, occurredAt: new Date('2026-09-30T10:00:00Z') } });
    return p.id;
  }

  /**
   * Synthetic final KYC approval. Individual KYC approval has no workflow in this release (the database refuses it),
   * so the fixture sets it with the KYC lifecycle guards disabled inside one identity-checked transaction.
   */
  async function approveKyc(userId: string) {
    await kycFixture(t.prisma, userId, `UPDATE "individual_kyc_profiles" SET "status" = 'APPROVED', "version" = "version" + 1, "submittedAt" = now(), "approvedAt" = now() WHERE "investorUserId" = $1::uuid`);
  }

  const backfill = (dryRun = false) =>
    runAccountBackfill(t.prisma as unknown as PrismaClient, { changeReference: 'CHG-A3-BACKFILL', operator: 'Synthetic Operator', dryRun, sealer: testSealer });

  const accountOf = (userId: string) => t.prisma.investmentAccount.findUniqueOrThrow({ where: { ownerUserId: userId } });

  async function stepUp(live: Live, s: SeededStaff, operation: string, targetType: string, targetId: string, targetVersion: number, body: unknown) {
    const st = await c.send('POST', `${API}/governance/step-up`, {
      ...live,
      body: { operation, targetType, targetId, targetVersion, payloadHash: sha256Hex(JSON.stringify(body)) },
    });
    expect([st.status, st.body.error?.code]).toEqual([200, undefined]);
    t.clock.nextTotpStep();
    const v = await c.send('POST', `${A}/step-up/verify`, { ...live, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } }).expect(200);
    return v.body.data.stepUpToken as string;
  }

  /** A maker request (handler-owned action): step-up bound to the target version + Idempotency-Key + If-Match. */
  async function makerRequest(
    live: Live,
    s: SeededStaff,
    action: string,
    targetType: string,
    targetId: string,
    version: number,
    path: string,
    body: Record<string, unknown>,
    opts: { idem?: string; ifMatch?: string | null } = {},
  ) {
    const token = await stepUp(live, s, `governance.request.${action}`, targetType, targetId, version, body);
    return c.send('POST', `${API}/${path}`, {
      ...live,
      body,
      stepUp: token,
      idempotencyKey: opts.idem ?? key(),
      ...(opts.ifMatch === null ? {} : { ifMatch: opts.ifMatch ?? `"${version}"` }),
    });
  }

  async function decide(live: Live, s: SeededStaff, id: string, decision: 'approve' | 'reject' = 'approve', body: Record<string, unknown> = { reason: 'Checked against the investor file.' }) {
    const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    const token = await stepUp(live, s, `governance.${decision}`, 'admin_approval_request', id, r.version, body);
    return c.send('POST', `${API}/approvals/${id}/${decision}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${r.version}"` });
  }

  /** Bank-details change → independent approval → independent verification. Returns the VERIFIED record id. */
  async function verifiedBank(tm: Team, accountId: string) {
    const a = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { id: accountId } });
    const req = await makerRequest(tm.l1, tm.ops1, 'BANK_DETAILS_CHANGE', 'investment_account', accountId, a.version, `accounts/${accountId}/bank-details/change-requests`, {
      reason: 'Investor bank details captured at onboarding.',
    });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    const ok = await decide(tm.lc, tm.comp, req.body.data.id);
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    const rec = await t.prisma.bankAccountRecord.findFirstOrThrow({ where: { investmentAccountId: accountId, status: 'PENDING_VERIFICATION' } });
    const body = { decision: 'VERIFIED', method: 'MANUAL_BANK_STATEMENT', reference: 'DOC-STATEMENT-2026-10' };
    const token = await stepUp(tm.l2, tm.ops2, 'accounts.bank-details.verify', 'bank_account_record', rec.id, rec.version, body);
    const v = await c.send('POST', `${API}/bank-details/${rec.id}/verification`, { ...tm.l2, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${rec.version}"` });
    expect([v.status, v.body.error?.code]).toEqual([200, undefined]);
    return rec.id;
  }

  /** Bank VERIFIED + KYC approved + activation approved → ACTIVE. */
  async function activeAccount(tm: Team, userId: string) {
    const a = await accountOf(userId);
    // KYC first: bank details are adopted only from an APPROVED source (and a later KYC revision would make them stale).
    await approveKyc(userId);
    await bank.set(userId, 'Synthetic Bank Plc', '1234');
    await verifiedBank(tm, a.id);
    const v = (await accountOf(userId)).version;
    const act = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_ACTIVATE', 'investment_account', a.id, v, `accounts/${a.id}/activation-requests`, { reason: 'Onboarding complete per checklist.' });
    expect([act.status, act.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, act.body.data.id)).status).toBe(200);
    expect((await accountOf(userId)).status).toBe('ACTIVE');
    return a.id;
  }

  // ── Backfill ────────────────────────────────────────────────────────────

  it('IA-01 backfill: PENDING accounts for eligible owners, portfolios linked to their existing owner, ambiguity quarantined, totals unchanged, idempotent, dry run writes nothing', async () => {
    const i1 = await verifiedInvestor();
    const i2 = await verifiedInvestor();
    const p1 = await portfolioFor({ userId: i1.userId });
    // A portfolio owned by a non-investor is never guessed: quarantined with its financial totals.
    const staffUser = await t.prisma.user.create({ data: { email: 'legacy-staff@synthetic.test', normalizedEmail: 'legacy-staff@synthetic.test', passwordHash: 'x', role: 'STAFF' } });
    const pStaff = await portfolioFor({ userId: staffUser.id }, [700n], []);
    // A joint account without members is quarantined, not given an account.
    const joint = await t.prisma.jointAccount.create({ data: { displayName: 'Empty Joint', createdByUserId: i2.userId } });

    const dry = await backfill(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.verification).toEqual({ ok: true, failures: [] });
    expect(await t.prisma.investmentAccount.count()).toBe(0);
    expect(await t.prisma.investmentAccountBackfillRun.count()).toBe(0);

    const r = await backfill();
    expect(r.verification).toEqual({ ok: true, failures: [] });
    expect(r.accountsCreated).toEqual({ INDIVIDUAL: 2, JOINT: 0, CORPORATE: 0 });
    expect(r.portfoliosLinked).toBe(1);
    expect(r.quarantined).toEqual({ PORTFOLIO_OWNER_NOT_INVESTOR: 1, JOINT_ACCOUNT_WITHOUT_MEMBERS: 1 });
    expect(r.before).toEqual(r.after);
    // Per-currency totals (never one all-currency sum).
    expect(r.after).toEqual({
      portfolios: 2,
      holdingsCount: 3,
      transactionsCount: 1,
      byCurrency: { NGN: { holdingsCount: 3, holdingsValueMinorSum: '2650700', transactionsCount: 1, transactionsAmountMinorSum: '2650000' } },
    });
    expect(r.coverage).toEqual({ portfolios: 2, linked: 1, quarantined: 1, unaccounted: 0 });

    const a1 = await accountOf(i1.userId);
    expect(a1).toMatchObject({ status: 'PENDING_ACTIVATION', version: 1, origin: 'BACKFILL', backfillRunId: r.runId, ownerKind: 'INDIVIDUAL' });
    expect(a1.accountReference).toMatch(/^SFI-[0-9A-HJKMNP-TV-Z]{10}$/);
    expect((await t.prisma.portfolio.findUniqueOrThrow({ where: { id: p1 } })).investmentAccountId).toBe(a1.id);
    const q = await t.prisma.investmentAccountQuarantine.findFirstOrThrow({ where: { portfolioId: pStaff } });
    expect(q).toMatchObject({ status: 'OPEN', reasonCode: 'PORTFOLIO_OWNER_NOT_INVESTOR', holdingsCount: 1, transactionsCount: 0 });
    expect(q.holdingsValueMinorSum.toString()).toBe('700');
    expect(q).toMatchObject({ totalsCurrency: 'NGN', totalsByCurrency: { NGN: { holdingsCount: 1, holdingsValueMinorSum: '700', transactionsCount: 0, transactionsAmountMinorSum: '0' } } });
    expect(await t.prisma.investmentAccountQuarantine.count({ where: { subjectJointAccountId: joint.id } })).toBe(1);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'INVESTMENT_ACCOUNT_BACKFILL_COMPLETED', reasonCode: `BACKFILL:${r.runId}` } })).toBe(1);

    const again = await backfill();
    expect(again.accountsCreated).toEqual({ INDIVIDUAL: 0, JOINT: 0, CORPORATE: 0 });
    expect(again.portfoliosLinked).toBe(0);
    expect(again.quarantined).toEqual({});
    expect(again.skipped).toEqual({ ownersWithAccount: 2, portfoliosAlreadyLinked: 1, subjectsAlreadyQuarantined: 2 });
    expect(await t.prisma.investmentAccount.count()).toBe(2);

    const report = await verifyAccountBackfill(t.prisma as unknown as PrismaClient);
    expect(report.ok).toBe(true);
    expect(report.coverage.unaccounted).toBe(0);
  });

  it('IA-02 custody: the runtime credential alone cannot create, activate or link (zz_authz_evidence_guard), and even the owner cannot delete or reuse a completed run', async () => {
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const a = await accountOf(i1.userId);
    await expect(
      t.prisma.investmentAccount.create({
        data: { id: randomUUID(), accountReference: 'SFI-0000000000', ownerKind: 'INDIVIDUAL', ownerUserId: (await verifiedInvestor()).userId, origin: 'BACKFILL', backfillRunId: a.backfillRunId },
      }),
    ).rejects.toThrow(/AUTHZ_EVIDENCE|AUTHZ_BOUNDARY|42501/);
    await expect(t.prisma.investmentAccount.update({ where: { id: a.id }, data: { status: 'ACTIVE', version: 2 } })).rejects.toThrow();
    await expect(t.prisma.$executeRawUnsafe(`DELETE FROM "investment_accounts" WHERE "id" = $1::uuid`, a.id)).rejects.toThrow();
    // A completed backfill run is no longer "open": its evidence cannot be reused to add accounts.
    const forged = randomUUID();
    const claims = {
      accountReference: 'SFI-ABCDEFGHJK',
      ownerKind: 'INDIVIDUAL',
      ownerUserId: (await verifiedInvestor()).userId,
      ownerJointAccountId: null,
      ownerCorporateAccountId: null,
      status: 'PENDING_ACTIVATION',
      origin: 'BACKFILL',
      backfillRunId: a.backfillRunId,
      creationApprovalId: null,
      version: 1,
    };
    await expect(
      t.prisma.investmentAccount.create({ data: { id: forged, ...claims, authzEvidence: testSealer.seal('investment_accounts', 'I', forged, claims, { backfillRun: a.backfillRunId! }) } }),
    ).rejects.toThrow(/open, sealed backfill run/);
  });

  // ── Reads ───────────────────────────────────────────────────────────────

  it('IA-03 investor list/detail and account detail: masked, no secrets, explicit availability and blockers; RBAC enforced', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor('reader.one@synthetic.test');
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const a = await accountOf(i1.userId);

    const list = await c.send('GET', `${API}/investors?page=1&pageSize=10`, tm.l1);
    expect([list.status, list.body.error?.code]).toEqual([200, undefined]);
    expect(list.body.data.items).toHaveLength(1);
    expect(list.body.data.items[0]).toMatchObject({ investorId: i1.userId, accountId: a.id, accountStatus: 'PENDING_ACTIVATION', accountType: 'INDIVIDUAL', deactivated: false });
    expect(list.body.data.items[0].emailMasked).not.toContain('reader.one@');
    expect(JSON.stringify(list.body)).not.toMatch(SECRET_FIELDS);
    expect((await c.send('GET', `${API}/investors?sort=x`, tm.l1)).status).toBe(400);

    const det = await c.send('GET', `${API}/investors/${i1.userId}`, tm.l1);
    expect(det.status).toBe(200);
    expect(det.body.data).toMatchObject({ version: 0, etag: '"0"', accounts: [{ accountId: a.id, relationship: 'OWNER' }], deactivation: null });
    expect(det.body.data.availableActions.DEACTIVATE).toMatchObject({ state: 'AVAILABLE', requiredPermission: 'investors.deactivate.request' });

    const acc = await c.send('GET', `${API}/accounts/${a.id}`, tm.l1);
    expect(acc.status).toBe(200);
    expect(acc.body.data).toMatchObject({ accountReference: a.accountReference, status: 'PENDING_ACTIVATION', version: 1, etag: '"1"', bankDetails: null });
    expect(acc.body.data.availableActions.ACTIVATE.state).toBe('BLOCKED');
    expect(acc.body.data.availableActions.ACTIVATE.blockers).toEqual(expect.arrayContaining(['KYC_NOT_APPROVED', 'BANK_DETAILS_MISSING']));
    // An account whose portfolio still holds assets cannot be closed.
    expect(acc.body.data.availableActions.CLOSE.blockers).toContain('PORTFOLIO_HAS_HOLDINGS');
    expect(JSON.stringify(acc.body)).not.toMatch(SECRET_FIELDS);

    // MARKETING: no investors.read in the baseline → 403 (deny by default); unknown id → 404.
    expect((await c.send('GET', `${API}/investors`, tm.lm)).status).toBe(403);
    expect((await c.send('GET', `${API}/accounts/${randomUUID()}`, tm.l1)).status).toBe(404);
    // Admin credentials only: an investor bearer token is not an admin session.
    const investorTry = await request(t.server).get(`${API}/investors`).set('Authorization', `Bearer ${i1.token}`);
    expect([401, 403, 404]).toContain(investorTry.status);
  });

  // ── Bank details ────────────────────────────────────────────────────────

  it('IA-04 bank details: source-only change (no client number), checker approval records masked PENDING_VERIFICATION, verifier independence enforced and audited, idempotent verification', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const a = await accountOf(i1.userId);
    await approveKyc(i1.userId);

    // No source yet → explicit blocker.
    const none = await makerRequest(tm.l1, tm.ops1, 'BANK_DETAILS_CHANGE', 'investment_account', a.id, 1, `accounts/${a.id}/bank-details/change-requests`, { reason: 'Investor bank details captured at onboarding.' });
    expect([none.status, none.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(none.body.error.context.blockers).toEqual(['BANK_DETAILS_MISSING']);

    await bank.set(i1.userId, 'Synthetic Bank Plc', '6789');
    // Staff cannot type an account number.
    const typed = await c.send('POST', `${API}/accounts/${a.id}/bank-details/change-requests`, { ...tm.l1, body: { reason: 'Typed by staff', accountNumber: '0123456789' }, idempotencyKey: key() });
    expect(typed.status).toBe(400);

    // Bank adoption requires an explicit If-Match (account version) — acceptance correction P1-4.
    const noIfMatch = await makerRequest(tm.l1, tm.ops1, 'BANK_DETAILS_CHANGE', 'investment_account', a.id, 1, `accounts/${a.id}/bank-details/change-requests`, { reason: 'Investor bank details captured at onboarding.' }, { ifMatch: null });
    expect([noIfMatch.status, noIfMatch.body.error?.code]).toEqual([428, 'PRECONDITION_REQUIRED']);
    const req = await makerRequest(tm.l1, tm.ops1, 'BANK_DETAILS_CHANGE', 'investment_account', a.id, 1, `accounts/${a.id}/bank-details/change-requests`, { reason: 'Investor bank details captured at onboarding.' });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    expect(req.body.data).toMatchObject({ action: 'BANK_DETAILS_CHANGE', status: 'PENDING' });
    expect(await t.prisma.bankAccountRecord.count()).toBe(0);
    const self = await c.send('POST', `${API}/approvals/${req.body.data.id}/approve`, { ...tm.l1, body: { reason: 'x'.repeat(12) }, idempotencyKey: key(), ifMatch: '"1"' });
    expect([self.status, self.body.error.code]).toEqual([403, 'SELF_APPROVAL_FORBIDDEN']);

    const ok = await decide(tm.lc, tm.comp, req.body.data.id);
    expect([ok.status, ok.body.error?.code, ok.body.data?.status]).toEqual([200, undefined, 'APPROVED']);
    const rec = await t.prisma.bankAccountRecord.findFirstOrThrow({ where: { investmentAccountId: a.id } });
    expect(rec).toMatchObject({ status: 'PENDING_VERIFICATION', bankName: 'Synthetic Bank Plc', accountNumberLast4: '6789', version: 1, changeApprovalId: req.body.data.id });

    const view = await c.send('GET', `${API}/accounts/${a.id}/bank-details`, tm.l1);
    expect(view.status).toBe(200);
    expect(view.body.data.current).toMatchObject({ status: 'PENDING_VERIFICATION', accountNumberMasked: '******6789' });
    expect(view.body.data.current.verify.state).toBe('BLOCKED'); // the maker is not independent
    expect(view.body.data.source).toMatchObject({ state: 'OK', matchesCurrent: true });
    expect(view.body.data.availableActions.BANK_DETAILS_CHANGE.blockers).toContain('BANK_DETAILS_UNCHANGED');

    const body = { decision: 'VERIFIED', method: 'MANUAL_BANK_STATEMENT', reference: 'DOC-STATEMENT-2026-10' };
    // The maker is refused as verifier (service + audit; the database refuses too).
    const mt = await stepUp(tm.l1, tm.ops1, 'accounts.bank-details.verify', 'bank_account_record', rec.id, 1, body);
    const mr = await c.send('POST', `${API}/bank-details/${rec.id}/verification`, { ...tm.l1, body, stepUp: mt, idempotencyKey: key(), ifMatch: '"1"' });
    expect([mr.status, mr.body.error?.code]).toEqual([403, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'BANK_DETAILS_VERIFICATION_DENIED', outcome: 'DENIED' } })).toBe(1);
    // COMPLIANCE lacks bank-details.verify → the step-up itself is refused.
    const compStep = await c.send('POST', `${API}/governance/step-up`, {
      ...tm.lc,
      body: { operation: 'accounts.bank-details.verify', targetType: 'bank_account_record', targetId: rec.id, targetVersion: 1, payloadHash: sha256Hex(JSON.stringify(body)) },
    });
    expect(compStep.status).toBe(403);

    const idem = key();
    const token = await stepUp(tm.l2, tm.ops2, 'accounts.bank-details.verify', 'bank_account_record', rec.id, 1, body);
    const v = await c.send('POST', `${API}/bank-details/${rec.id}/verification`, { ...tm.l2, body, stepUp: token, idempotencyKey: idem, ifMatch: '"1"' });
    expect([v.status, v.body.error?.code]).toEqual([200, undefined]);
    expect(v.body.data).toMatchObject({ status: 'VERIFIED', version: 2 });
    const replay = await c.send('POST', `${API}/bank-details/${rec.id}/verification`, { ...tm.l2, body, idempotencyKey: idem, ifMatch: '"1"' });
    expect([replay.status, replay.body.data?.idempotentReplay]).toEqual([200, true]);
    expect(await t.prisma.bankAccountRecord.findUniqueOrThrow({ where: { id: rec.id } })).toMatchObject({
      status: 'VERIFIED',
      verifiedByStaffId: tm.ops2.staffId,
      verificationMethod: 'MANUAL_BANK_STATEMENT',
    });
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'BANK_DETAILS_VERIFIED' } })).toBe(1);
    // Database custody: a status write without a consumed verifier step-up is refused even for the owner.
    await expect(t.prisma.bankAccountRecord.update({ where: { id: rec.id }, data: { status: 'REJECTED', version: 3 } })).rejects.toThrow();
  });

  // ── Activation / lifecycle ──────────────────────────────────────────────

  it('IA-05 activation: blocked with explicit blockers until KYC is approved and bank details are VERIFIED; then maker → checker → ACTIVE (never automatic)', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const a = await accountOf(i1.userId);

    const early = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_ACTIVATE', 'investment_account', a.id, 1, `accounts/${a.id}/activation-requests`, { reason: 'Onboarding complete per checklist.' });
    expect([early.status, early.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(early.body.error.context.blockers).toEqual(expect.arrayContaining(['KYC_NOT_APPROVED', 'BANK_DETAILS_MISSING']));

    await approveKyc(i1.userId);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '1234');
    await verifiedBank(tm, a.id);
    const v = (await accountOf(i1.userId)).version;
    const noMatch = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_ACTIVATE', 'investment_account', a.id, v, `accounts/${a.id}/activation-requests`, { reason: 'Onboarding complete per checklist.' }, { ifMatch: null });
    expect(noMatch.status).toBe(428);

    const req = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_ACTIVATE', 'investment_account', a.id, v, `accounts/${a.id}/activation-requests`, { reason: 'Onboarding complete per checklist.' });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    expect((await accountOf(i1.userId)).status).toBe('PENDING_ACTIVATION');
    const dup = await makerRequest(tm.l2, tm.ops2, 'ACCOUNT_ACTIVATE', 'investment_account', a.id, v, `accounts/${a.id}/activation-requests`, { reason: 'Duplicate request attempt.' });
    expect(dup.status).toBe(409);

    const ok = await decide(tm.lc, tm.comp, req.body.data.id);
    expect([ok.status, ok.body.error?.code, ok.body.data?.status]).toEqual([200, undefined, 'APPROVED']);
    const after = await accountOf(i1.userId);
    expect(after).toMatchObject({ status: 'ACTIVE', version: v + 1, activationApprovalId: req.body.data.id });
    expect(after.activatedAt).not.toBeNull();
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'INVESTMENT_ACCOUNT_ACTIVATED', targetId: a.id } })).toBe(1);

    const hist = await c.send('GET', `${API}/approvals/${req.body.data.id}`, tm.lc);
    expect(hist.status).toBe(200);
    expect(hist.body.data.history.map((h: { action: string }) => h.action)).toEqual(expect.arrayContaining(['STAFF_APPROVAL_REQUESTED', 'INVESTMENT_ACCOUNT_ACTIVATED']));
  });

  it('IA-06 a request that meets a blocker at decision time closes STALE (nothing changes)', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const a = await accountOf(i1.userId);
    await approveKyc(i1.userId);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '1234');
    await verifiedBank(tm, a.id);
    const v = (await accountOf(i1.userId)).version;
    const act = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_ACTIVATE', 'investment_account', a.id, v, `accounts/${a.id}/activation-requests`, { reason: 'Onboarding complete per checklist.' });
    expect(act.status).toBe(202);
    // Meanwhile the investor's bank details change and a new (unverified) record supersedes the verified one.
    await bank.set(i1.userId, 'Other Synthetic Bank', '9999');
    const change = await makerRequest(tm.l2, tm.ops2, 'BANK_DETAILS_CHANGE', 'investment_account', a.id, v, `accounts/${a.id}/bank-details/change-requests`, { reason: 'Investor updated bank details.' });
    expect([change.status, change.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, change.body.data.id)).status).toBe(200);

    await decide(tm.lc, tm.comp, act.body.data.id);
    const row = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: act.body.data.id } });
    expect(row.status).toBe('STALE');
    expect((await accountOf(i1.userId)).status).toBe('PENDING_ACTIVATION');
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'STAFF_APPROVAL_STALE', details: { path: ['approvalRequestId'], equals: act.body.data.id } } })).toBeGreaterThanOrEqual(0);
  });

  it('IA-07 amend display name, suspend → SUSPENDED, close → CLOSED (final; further changes blocked)', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId }, [], [100_000n]); // no holdings: the account may be closed
    await backfill();
    const id = await activeAccount(tm, i1.userId);

    let v = (await accountOf(i1.userId)).version;
    const amend = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_AMEND', 'investment_account', id, v, `accounts/${id}/change-requests`, {
      change: 'UPDATE',
      displayName: 'Synthetic Growth Account',
      reason: 'Investor asked for a display name.',
    });
    expect([amend.status, amend.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, amend.body.data.id)).status).toBe(200);
    expect((await accountOf(i1.userId)).displayName).toBe('Synthetic Growth Account');

    v = (await accountOf(i1.userId)).version;
    const sus = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_SUSPEND', 'investment_account', id, v, `accounts/${id}/change-requests`, {
      change: 'SUSPEND',
      reasonCode: 'COMPLIANCE_REVIEW',
      reason: 'Compliance review opened, case CR-77.',
    });
    expect([sus.status, sus.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, sus.body.data.id)).status).toBe(200);
    expect((await accountOf(i1.userId)).status).toBe('SUSPENDED');

    v = (await accountOf(i1.userId)).version;
    const close = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_CLOSE', 'investment_account', id, v, `accounts/${id}/change-requests`, {
      change: 'CLOSE',
      reasonCode: 'INVESTOR_REQUEST',
      reason: 'Investor requested closure in writing.',
    });
    expect([close.status, close.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, close.body.data.id)).status).toBe(200);
    const closed = await accountOf(i1.userId);
    expect(closed.status).toBe('CLOSED');

    const again = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_SUSPEND', 'investment_account', id, closed.version, `accounts/${id}/change-requests`, {
      change: 'SUSPEND',
      reasonCode: 'OTHER',
      reason: 'Attempt on a closed account.',
    });
    expect([again.status, again.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(again.body.error.context.blockers).toContain('ACCOUNT_CLOSED');
  });

  // ── Deactivation ────────────────────────────────────────────────────────

  it('IA-08 investor deactivation: approval revokes sessions; login, refresh and outstanding access tokens all fail', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    expect((await request(t.server).get('/api/v1/me').set('Authorization', `Bearer ${i1.token}`)).status).toBe(200);

    const body = { reasonCode: 'INVESTOR_REQUEST', reason: 'Investor asked to close the profile (ticket T-91).' };
    const req = await makerRequest(tm.l1, tm.ops1, 'INVESTOR_DEACTIVATE', 'investor_user', i1.userId, 0, `investors/${i1.userId}/deactivation-requests`, body);
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    // OPERATIONS cannot approve (investors.deactivate.approve is COMPLIANCE-only).
    const opsApprove = await c.send('POST', `${API}/governance/step-up`, {
      ...tm.l2,
      body: { operation: 'governance.approve', targetType: 'admin_approval_request', targetId: req.body.data.id, targetVersion: 1, payloadHash: sha256Hex('{}') },
    });
    expect(opsApprove.status).toBe(403);
    const ok = await decide(tm.lc, tm.comp, req.body.data.id);
    expect([ok.status, ok.body.error?.code, ok.body.data?.status]).toEqual([200, undefined, 'APPROVED']);

    expect(await t.prisma.investorDeactivation.findUniqueOrThrow({ where: { userId: i1.userId } })).toMatchObject({ approvalId: req.body.data.id, reasonCode: 'INVESTOR_REQUEST' });
    expect(await t.prisma.authSession.count({ where: { userId: i1.userId, revokedAt: null } })).toBe(0);
    expect((await request(t.server).get('/api/v1/me').set('Authorization', `Bearer ${i1.token}`)).status).toBe(401);
    expect((await request(t.server).post('/api/v1/auth/login').send({ email: i1.email, password: PASSWORD })).status).toBe(401);
    const refreshed = await request(t.server)
      .post('/api/v1/auth/refresh')
      .set('Origin', ORIGIN)
      .set('Cookie', `${REFRESH_COOKIE}=${i1.refresh}; ${CSRF_COOKIE}=${i1.csrf}`)
      .set('X-CSRF-Token', i1.csrf);
    expect(refreshed.status).toBe(401);

    const det = await c.send('GET', `${API}/investors/${i1.userId}`, tm.l1);
    expect(det.body.data).toMatchObject({ deactivated: true, version: 1 });
    expect(det.body.data.availableActions.DEACTIVATE.blockers).toContain('INVESTOR_ALREADY_DEACTIVATED');
    await expect(t.prisma.$executeRawUnsafe(`DELETE FROM "investor_deactivations" WHERE "userId" = $1::uuid`, i1.userId)).rejects.toThrow();
  });

  it('IA-09 deactivation is blocked while the investor owns an ACTIVE account', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    await activeAccount(tm, i1.userId);
    const req = await makerRequest(tm.l1, tm.ops1, 'INVESTOR_DEACTIVATE', 'investor_user', i1.userId, 0, `investors/${i1.userId}/deactivation-requests`, {
      reasonCode: 'OTHER',
      reason: 'Attempt while the account is active.',
    });
    expect([req.status, req.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(req.body.error.context.blockers).toContain('INVESTOR_HAS_ACTIVE_ACCOUNT');
  });

  // ── Quarantine ──────────────────────────────────────────────────────────

  it('IA-10 quarantine: listed with totals; resolution is maker-checker; CREATE_ACCOUNT creates a PENDING account; NO_ACCOUNT closes the record; findings immutable', async () => {
    const tm = await team();
    const i2 = await verifiedInvestor();
    const joint = await t.prisma.jointAccount.create({ data: { displayName: 'Empty Joint', createdByUserId: i2.userId } });
    const staffUser = await t.prisma.user.create({ data: { email: 'legacy@synthetic.test', normalizedEmail: 'legacy@synthetic.test', passwordHash: 'x', role: 'STAFF' } });
    await portfolioFor({ userId: staffUser.id }, [900n], []);
    await backfill();

    const list = await c.send('GET', `${API}/account-quarantine?status=OPEN`, tm.l1);
    expect([list.status, list.body.error?.code]).toEqual([200, undefined]);
    expect(list.body.data.items).toHaveLength(2);
    const qj = await t.prisma.investmentAccountQuarantine.findFirstOrThrow({ where: { subjectJointAccountId: joint.id } });
    const qp = await t.prisma.investmentAccountQuarantine.findFirstOrThrow({ where: { reasonCode: 'PORTFOLIO_OWNER_NOT_INVESTOR' } });

    const create = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_QUARANTINE_RESOLVE', 'account_quarantine', qj.id, 1, `account-quarantine/${qj.id}/resolution-requests`, {
      resolution: 'CREATE_ACCOUNT',
      reason: 'Joint owners confirmed by phone, case Q-12.',
    });
    expect([create.status, create.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, create.body.data.id)).status).toBe(200);
    const created = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { ownerJointAccountId: joint.id } });
    expect(created).toMatchObject({ status: 'PENDING_ACTIVATION', origin: 'QUARANTINE_RESOLUTION', creationApprovalId: create.body.data.id, ownerKind: 'JOINT' });
    expect(await t.prisma.investmentAccountQuarantine.findUniqueOrThrow({ where: { id: qj.id } })).toMatchObject({ status: 'RESOLVED', resolution: 'CREATED_ACCOUNT', resolvedAccountId: created.id });

    const none = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_QUARANTINE_RESOLVE', 'account_quarantine', qp.id, 1, `account-quarantine/${qp.id}/resolution-requests`, {
      resolution: 'NO_ACCOUNT',
      reason: 'Legacy staff test portfolio, no investor.',
    });
    expect([none.status, none.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, none.body.data.id)).status).toBe(200);
    expect(await t.prisma.investmentAccountQuarantine.findUniqueOrThrow({ where: { id: qp.id } })).toMatchObject({ status: 'RESOLVED', resolution: 'NO_ACCOUNT' });
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "investment_account_quarantine" SET "reasonCode" = 'EDITED' WHERE "id" = $1::uuid`, qp.id)).rejects.toThrow();
    // A re-run of the backfill does not reopen a NO_ACCOUNT decision.
    const again = await backfill();
    expect(again.quarantined).toEqual({});
    expect(again.coverage.unaccounted).toBe(0);
  });

  // ── Portfolios (read-only) ──────────────────────────────────────────────

  it('IA-11 portfolios: read-only list/detail with minor-unit strings, book value as recorded, account link', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    const pid = await portfolioFor({ userId: i1.userId }, [150_000n, 2_500_000n], [2_650_000n]);
    await backfill();
    const a = await accountOf(i1.userId);

    const list = await c.send('GET', `${API}/portfolios`, tm.l1);
    expect([list.status, list.body.error?.code]).toEqual([200, undefined]);
    expect(list.body.data.items).toHaveLength(1);
    const det = await c.send('GET', `${API}/portfolios/${pid}`, tm.l1);
    expect(det.status).toBe(200);
    const s = JSON.stringify(det.body.data);
    expect(s).toContain('2650000');
    expect(s).toContain('BOOK_VALUE_AS_RECORDED');
    expect(s).toContain(a.id);
    expect(s).not.toMatch(SECRET_FIELDS);
    const write = await c.send('POST', `${API}/portfolios/${pid}`, { ...tm.l1, body: {} });
    expect([404, 405]).toContain(write.status);
  });

  // ── Governance integration ──────────────────────────────────────────────

  it('IA-12 capabilities report the A3 actions; the approval queue lists A3 requests; idempotent maker replay', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const caps = await c.send('GET', `${API}/governance/capabilities`, tm.l1);
    expect(caps.status).toBe(200);
    expect(caps.body.data.actions.ACCOUNT_ACTIVATE).toMatchObject({ request: true, decide: false, makerPermission: 'accounts.activate.request', feature: 'ENABLED' });
    expect(caps.body.data.permissions).toEqual(expect.arrayContaining(['accounts.read', 'bank-details.verify']));

    const body = { reasonCode: 'INVESTOR_REQUEST', reason: 'Investor asked to close the profile (ticket T-92).' };
    const idem = key();
    const r1 = await makerRequest(tm.l1, tm.ops1, 'INVESTOR_DEACTIVATE', 'investor_user', i1.userId, 0, `investors/${i1.userId}/deactivation-requests`, body, { idem });
    expect(r1.status).toBe(202);
    const r2 = await c.send('POST', `${API}/investors/${i1.userId}/deactivation-requests`, { ...tm.l1, body, idempotencyKey: idem, ifMatch: '"0"' });
    expect([r2.status, r2.body.data?.id]).toEqual([202, r1.body.data.id]);
    const queue = await c.send('GET', `${API}/approvals?status=PENDING`, tm.lc);
    expect(queue.status).toBe(200);
    expect(queue.body.data.items.map((x: { action: string }) => x.action)).toContain('INVESTOR_DEACTIVATE');
  });

  // ── Acceptance correction P0-1: the verified-bank prerequisite of an ACTIVE account ─────────────────────────────

  /** Step-up first, send later: lets a test fire several decisions at the same instant. */
  async function prepareDecision(live: Live, s: SeededStaff, id: string, decision: 'approve' | 'reject' = 'approve') {
    const body = { reason: 'Checked against the investor file.' };
    const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    const token = await stepUp(live, s, `governance.${decision}`, 'admin_approval_request', id, r.version, body);
    return () => c.send('POST', `${API}/approvals/${id}/${decision}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${r.version}"` });
  }
  const requestBankChange = async (tm: Team, accountId: string, who: 'ops1' | 'ops2' = 'ops1') => {
    const a = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { id: accountId } });
    return makerRequest(who === 'ops1' ? tm.l1 : tm.l2, who === 'ops1' ? tm.ops1 : tm.ops2, 'BANK_DETAILS_CHANGE', 'investment_account', accountId, a.version, `accounts/${accountId}/bank-details/change-requests`, {
      reason: 'Investor updated bank details (case BK-1).',
    });
  };
  const requestActivation = async (tm: Team, accountId: string) => {
    const a = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { id: accountId } });
    return makerRequest(tm.l1, tm.ops1, 'ACCOUNT_ACTIVATE', 'investment_account', accountId, a.version, `accounts/${accountId}/activation-requests`, { reason: 'Onboarding complete per checklist.' });
  };
  async function suspend(tm: Team, accountId: string) {
    const a = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { id: accountId } });
    const sus = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_SUSPEND', 'investment_account', accountId, a.version, `accounts/${accountId}/change-requests`, {
      change: 'SUSPEND',
      reasonCode: 'COMPLIANCE_REVIEW',
      reason: 'Bank details change requested by the investor, case BK-1.',
    });
    expect([sus.status, sus.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, sus.body.data.id)).status).toBe(200);
    expect((await t.prisma.investmentAccount.findUniqueOrThrow({ where: { id: accountId } })).status).toBe('SUSPENDED');
  }
  async function verifyRecord(live: Live, s: SeededStaff, recId: string, decision: 'VERIFIED' | 'REJECTED' = 'VERIFIED') {
    const rec = await t.prisma.bankAccountRecord.findUniqueOrThrow({ where: { id: recId } });
    const body = { decision, method: 'MANUAL_BANK_STATEMENT', reference: 'DOC-STATEMENT-2026-11', note: `Checked the ${decision === 'VERIFIED' ? 'matching' : 'mismatching'} statement.` };
    const token = await stepUp(live, s, 'accounts.bank-details.verify', 'bank_account_record', recId, rec.version, body);
    return c.send('POST', `${API}/bank-details/${recId}/verification`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${rec.version}"` });
  }
  const pendingRecord = (accountId: string) => t.prisma.bankAccountRecord.findFirstOrThrow({ where: { investmentAccountId: accountId, status: 'PENDING_VERIFICATION' } });
  const statuses = async (accountId: string) =>
    (await t.prisma.bankAccountRecord.findMany({ where: { investmentAccountId: accountId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { status: true } })).map((r) => r.status);
  /** A decision that met a changed precondition: 409, request closed STALE with the reason (nothing executed). */
  function expectStale(res: { status: number; body: { error?: { code?: string; context?: { status?: string; staleReason?: string } } } }, reasons: string[]) {
    expect([res.status, res.body.error?.code, res.body.error?.context?.status]).toEqual([409, 'RESOURCE_VERSION_STALE', 'STALE']);
    expect(reasons).toContain(res.body.error?.context?.staleReason);
  }
  /** Invariant: an ACTIVE account always has exactly one VERIFIED record (the current one). */
  async function expectActiveInvariant(accountId: string) {
    const a = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { id: accountId } });
    if (a.status === 'ACTIVE') {
      expect(await t.prisma.bankAccountRecord.count({ where: { investmentAccountId: accountId, status: 'VERIFIED' } })).toBe(1);
      expect(await t.prisma.bankAccountRecord.count({ where: { investmentAccountId: accountId, status: 'PENDING_VERIFICATION' } })).toBe(0);
    }
  }
  const totals = async () => {
    const h = await t.prisma.holding.aggregate({ _count: true, _sum: { valueMinor: true } });
    const x = await t.prisma.transaction.aggregate({ _count: true, _sum: { amountMinor: true } });
    return { h: h._count, hv: String(h._sum.valueMinor), x: x._count, xv: String(x._sum.amountMinor) };
  };

  it('IA-15 P0-1: verified activation; BANK_DETAILS_CHANGE is blocked while ACTIVE (request, availability, database) — the VERIFIED record is never superseded', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const before = await totals();
    const id = await activeAccount(tm, i1.userId);
    const verifiedId = (await t.prisma.bankAccountRecord.findFirstOrThrow({ where: { investmentAccountId: id, status: 'VERIFIED' } })).id;

    // The investor revises their bank details in their KYC profile (new source revision).
    await bank.set(i1.userId, 'Other Synthetic Bank', '9999');
    const det = await c.send('GET', `${API}/accounts/${id}`, tm.l1);
    expect(det.body.data.availableActions.BANK_DETAILS_CHANGE).toMatchObject({ state: 'BLOCKED' });
    expect(det.body.data.availableActions.BANK_DETAILS_CHANGE.blockers).toContain('ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE');
    const view = await c.send('GET', `${API}/accounts/${id}/bank-details`, tm.l1);
    expect(view.body.data.availableActions.BANK_DETAILS_CHANGE.blockers).toContain('ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE');
    expect(view.body.data.source).toMatchObject({ state: 'OK', matchesCurrent: false });

    const req = await requestBankChange(tm, id);
    expect([req.status, req.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(req.body.error.context.blockers).toContain('ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE');
    expect(await t.prisma.adminApprovalRequest.count({ where: { action: 'BANK_DETAILS_CHANGE', status: 'PENDING' } })).toBe(0);

    // No SQL bypass: even the owner credential cannot add, supersede or re-decide a record of an ACTIVE account.
    const adoption = await t.prisma.adminApprovalRequest.findFirstOrThrow({ where: { action: 'BANK_DETAILS_CHANGE', status: 'APPROVED' } });
    await expect(
      t.prisma.$executeRawUnsafe(
        `INSERT INTO "bank_account_records" ("id","investmentAccountId","version","status","source","sourceRecordId","sourceVersion","bankName","accountNumberLast4","changeApprovalId","createdAt","updatedAt")
         SELECT gen_random_uuid(), "investmentAccountId", 1, 'PENDING_VERIFICATION', "source", "sourceRecordId", "sourceVersion", 'Other Synthetic Bank', '9999', $1::uuid, now(), now()
           FROM "bank_account_records" WHERE "id" = $2::uuid`,
        adoption.id,
        verifiedId,
      ),
    ).rejects.toThrow(/ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE/);
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "bank_account_records" SET "status" = 'SUPERSEDED', "version" = "version" + 1 WHERE "id" = $1::uuid`, verifiedId)).rejects.toThrow(
      /ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE/,
    );
    const after = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { id } });
    expect(after.status).toBe('ACTIVE');
    expect(await statuses(id)).toEqual(['VERIFIED']);
    await expectActiveInvariant(id);
    expect(await totals()).toEqual(before);
    expect((await verifyAccountBackfill(t.prisma as unknown as PrismaClient)).ok).toBe(true);
  });

  it('IA-16 P0-1: an activation made stale by an approved bank change; decisions fired at the same instant serialize (never ACTIVE without a matching VERIFIED record)', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    const i2 = await verifiedInvestor();
    await portfolioFor({ userId: i2.userId });
    await backfill();
    for (const u of [i1.userId, i2.userId]) {
      await approveKyc(u);
      await bank.set(u, 'Synthetic Bank Plc', '1234');
      await verifiedBank(tm, (await accountOf(u)).id);
    }

    // (a) Sequential: activation requested (valid); the investor revises their bank details; the change is requested
    //     (allowed: PENDING_ACTIVATION) and approved first → the activation approval closes STALE, nothing activates.
    const a1 = (await accountOf(i1.userId)).id;
    const act1 = await requestActivation(tm, a1);
    expect([act1.status, act1.body.error?.code]).toEqual([202, undefined]);
    await bank.set(i1.userId, 'Other Synthetic Bank', '9999');
    const ch1 = await requestBankChange(tm, a1, 'ops2');
    expect([ch1.status, ch1.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, ch1.body.data.id)).status).toBe(200);
    expectStale(await decide(tm.lc, tm.comp, act1.body.data.id), ['BANK_SOURCE_CHANGED', 'BANK_DETAILS_NOT_VERIFIED', 'TARGET_VERSION_CHANGED']);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: act1.body.data.id } })).status).toBe('STALE');
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: ch1.body.data.id } })).status).toBe('APPROVED');
    expect((await accountOf(i1.userId)).status).toBe('PENDING_ACTIVATION');
    expect(await statuses(a1)).toEqual(['SUPERSEDED', 'PENDING_VERIFICATION']);

    // (b) Same situation, both decisions fired at the same instant (run lock + account row lock serialize them).
    const a2 = (await accountOf(i2.userId)).id;
    const act2 = await requestActivation(tm, a2);
    expect(act2.status).toBe(202);
    await bank.set(i2.userId, 'Synthetic Bank Plc', '5678');
    const ch2 = await requestBankChange(tm, a2, 'ops2');
    expect([ch2.status, ch2.body.error?.code]).toEqual([202, undefined]);
    const sendAct = await prepareDecision(tm.lc, tm.comp, act2.body.data.id);
    const sendCh = await prepareDecision(tm.lc, tm.comp, ch2.body.data.id);
    const [r1, r2] = await Promise.all([sendAct(), sendCh()]);
    expectStale(r1, ['BANK_SOURCE_CHANGED', 'BANK_DETAILS_NOT_VERIFIED', 'TARGET_VERSION_CHANGED']);
    expect(r2.status).toBe(200);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: act2.body.data.id } })).status).toBe('STALE');
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: ch2.body.data.id } })).status).toBe('APPROVED');
    expect((await accountOf(i2.userId)).status).toBe('PENDING_ACTIVATION');
    expect(await statuses(a2)).toEqual(['SUPERSEDED', 'PENDING_VERIFICATION']);
    await expectActiveInvariant(a1);
    await expectActiveInvariant(a2);
  });

  it('IA-17 P0-1: SUSPENDED account — reactivation and replacement decided concurrently, plus a concurrent owner-credential SQL activation: no interleaving activates it', async () => {
    const tm = await team();
    for (let round = 0; round < 3; round += 1) {
      t.redis.store.clear(); // step-up budget is 10 per session per hour; each round uses a fresh budget (test store only)
      const inv = await verifiedInvestor();
      await portfolioFor({ userId: inv.userId });
      await backfill();
      const a = await activeAccount(tm, inv.userId);
      await suspend(tm, a);
      const react = await requestActivation(tm, a); // valid now (VERIFIED record matches the source)
      expect([react.status, react.body.error?.code]).toEqual([202, undefined]);
      await bank.set(inv.userId, 'Synthetic Bank Plc', `${4000 + round}`);
      const ch = await requestBankChange(tm, a, 'ops2');
      expect([ch.status, ch.body.error?.code]).toEqual([202, undefined]);
      const sendReact = await prepareDecision(tm.lc, tm.comp, react.body.data.id);
      const sendCh = await prepareDecision(tm.lc, tm.comp, ch.body.data.id);
      const [x, y, sql] = await Promise.allSettled([
        sendReact(),
        sendCh(),
        t.prisma.$executeRawUnsafe(`UPDATE "investment_accounts" SET "status" = 'ACTIVE', "version" = "version" + 1 WHERE "id" = $1::uuid`, a),
      ]);
      if (x.status !== 'fulfilled') throw x.reason;
      expectStale(x.value, ['BANK_SOURCE_CHANGED', 'BANK_DETAILS_NOT_VERIFIED', 'TARGET_VERSION_CHANGED']);
      expect(y.status === 'fulfilled' && y.value.status).toBe(200);
      expect(sql.status).toBe('rejected');
      expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: react.body.data.id } })).status).toBe('STALE');
      expect((await accountOf(inv.userId)).status).toBe('SUSPENDED');
      expect(await statuses(a)).toEqual(['SUPERSEDED', 'PENDING_VERIFICATION']);
      await expectActiveInvariant(a);
    }
  });

  it('IA-18 P0-1: suspend → change → verify → reactivate; a rejected change or rejected verification keeps the account non-ACTIVE; nothing is automatic', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const before = await totals();
    const id = await activeAccount(tm, i1.userId);
    await suspend(tm, id);
    await bank.set(i1.userId, 'Other Synthetic Bank', '9999');

    // 1. The checker rejects the change → nothing adopted; the old record stays VERIFIED but no longer matches the
    //    source, so reactivation is blocked (BANK_SOURCE_CHANGED). Never re-activated automatically.
    const ch1 = await requestBankChange(tm, id);
    expect([ch1.status, ch1.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, ch1.body.data.id, 'reject')).status).toBe(200);
    expect(await statuses(id)).toEqual(['VERIFIED']);
    expect((await accountOf(i1.userId)).status).toBe('SUSPENDED');
    const re1 = await requestActivation(tm, id);
    expect([re1.status, re1.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(re1.body.error.context.blockers).toContain('BANK_SOURCE_CHANGED');

    // 2. Adopted, then the verifier REJECTS → still SUSPENDED; reactivation blocked (no current bank details).
    const ch2 = await requestBankChange(tm, id);
    expect(ch2.status).toBe(202);
    expect((await decide(tm.lc, tm.comp, ch2.body.data.id)).status).toBe(200);
    expect(await statuses(id)).toEqual(['SUPERSEDED', 'PENDING_VERIFICATION']);
    const rj = await verifyRecord(tm.l2, tm.ops2, (await pendingRecord(id)).id, 'REJECTED');
    expect([rj.status, rj.body.error?.code]).toEqual([200, undefined]);
    expect((await accountOf(i1.userId)).status).toBe('SUSPENDED');
    const re2 = await requestActivation(tm, id);
    expect([re2.status, re2.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(re2.body.error.context.blockers).toContain('BANK_DETAILS_MISSING'); // a REJECTED record is not a current record

    // 3. Fresh adoption → VERIFIED (note bound into the evidence) → reactivation approved → ACTIVE.
    const ch3 = await requestBankChange(tm, id);
    expect([ch3.status, ch3.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, ch3.body.data.id)).status).toBe(200);
    const rec3 = await pendingRecord(id);
    expect(rec3).toMatchObject({ bankName: 'Other Synthetic Bank', accountNumberLast4: '9999' });
    const ok = await verifyRecord(tm.l2, tm.ops2, rec3.id);
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    expect((await t.prisma.bankAccountRecord.findUniqueOrThrow({ where: { id: rec3.id } })).verificationNote).toBe('Checked the matching statement.');
    // The decided note is immutable (even for the owner credential).
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "bank_account_records" SET "verificationNote" = 'edited' WHERE "id" = $1::uuid`, rec3.id)).rejects.toThrow(/not allowed/);
    await expect(
      t.prisma.$executeRawUnsafe(`UPDATE "bank_account_records" SET "status" = 'SUPERSEDED', "version" = "version" + 1, "verificationNote" = 'edited' WHERE "id" = $1::uuid`, rec3.id),
    ).rejects.toThrow(/immutable/);
    expect((await accountOf(i1.userId)).status).toBe('SUSPENDED'); // verification never re-activates
    const re3 = await requestActivation(tm, id);
    expect([re3.status, re3.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, re3.body.data.id)).status).toBe(200);
    expect((await accountOf(i1.userId)).status).toBe('ACTIVE');
    expect(await statuses(id)).toEqual(['SUPERSEDED', 'REJECTED', 'VERIFIED']);
    await expectActiveInvariant(id);
    expect(await totals()).toEqual(before);
  });

  it('IA-19 P0-1: a source revision between request→approval, approval→verification and verification→activation fails closed (fresh adoption + verification needed)', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const id = (await accountOf(i1.userId)).id;
    await approveKyc(i1.userId);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '1111');

    // request → approval
    const r1 = await requestBankChange(tm, id);
    expect(r1.status).toBe(202);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '2222');
    expectStale(await decide(tm.lc, tm.comp, r1.body.data.id), ['BANK_SOURCE_CHANGED']);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: r1.body.data.id } })).status).toBe('STALE');
    expect(await t.prisma.bankAccountRecord.count({ where: { investmentAccountId: id } })).toBe(0);

    // approval → verification
    const r2 = await requestBankChange(tm, id);
    expect(r2.status).toBe(202);
    expect((await decide(tm.lc, tm.comp, r2.body.data.id)).status).toBe(200);
    const rec2 = await pendingRecord(id);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '3333');
    const v2 = await verifyRecord(tm.l2, tm.ops2, rec2.id);
    expect([v2.status, v2.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(v2.body.error.context.blockers).toEqual(['BANK_SOURCE_CHANGED']);
    const view = await c.send('GET', `${API}/accounts/${id}/bank-details`, tm.l2);
    expect(view.body.data.current.verify).toMatchObject({ state: 'BLOCKED', blockers: ['BANK_SOURCE_CHANGED'], allowedDecisions: ['REJECTED'] });
    // The database refuses →VERIFIED on a stale revision too (no SQL bypass, even with a forged-looking update).
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "bank_account_records" SET "status" = 'VERIFIED', "version" = "version" + 1 WHERE "id" = $1::uuid`, rec2.id)).rejects.toThrow(/BANK_SOURCE_CHANGED/);
    expect((await t.prisma.bankAccountRecord.findUniqueOrThrow({ where: { id: rec2.id } })).status).toBe('PENDING_VERIFICATION');
    // Fresh adoption supersedes it; verification of the fresh record succeeds.
    const r3 = await requestBankChange(tm, id);
    expect([r3.status, r3.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, r3.body.data.id)).status).toBe(200);
    const rec3 = await pendingRecord(id);
    expect((await verifyRecord(tm.l2, tm.ops2, rec3.id)).status).toBe(200);

    // verification → activation (request and approval)
    const act = await requestActivation(tm, id);
    expect(act.status).toBe(202);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '4444');
    expectStale(await decide(tm.lc, tm.comp, act.body.data.id), ['BANK_SOURCE_CHANGED']);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: act.body.data.id } })).status).toBe('STALE');
    expect((await accountOf(i1.userId)).status).toBe('PENDING_ACTIVATION');
    const act2 = await requestActivation(tm, id);
    expect([act2.status, act2.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(act2.body.error.context.blockers).toContain('BANK_SOURCE_CHANGED');
    const det = await c.send('GET', `${API}/accounts/${id}`, tm.l1);
    expect(det.body.data.availableActions.ACTIVATE.blockers).toContain('BANK_SOURCE_CHANGED');
    expect(det.body.data.availableActions.BANK_DETAILS_CHANGE.state).toBe('AVAILABLE');
    // No SQL bypass: the integrity trigger refuses →ACTIVE because the VERIFIED record no longer matches the source.
    await expect(
      t.prisma.$executeRawUnsafe(`UPDATE "investment_accounts" SET "status" = 'ACTIVE', "version" = "version" + 1, "activatedAt" = now() WHERE "id" = $1::uuid`, id),
    ).rejects.toThrow(/BANK_SOURCE_CHANGED/);
    // A KYC status regression (no longer APPROVED) also fails closed.
    await kycFixture(t.prisma, i1.userId, `UPDATE "individual_kyc_profiles" SET "status" = 'UNDER_REVIEW', "version" = "version" + 1 WHERE "investorUserId" = $1::uuid`);
    const blocked = await requestBankChange(tm, id);
    expect([blocked.status, blocked.body.error?.code]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED']);
    expect(blocked.body.error.context.blockers).toContain('BANK_SOURCE_NOT_APPROVED');
  });

  it('IA-20 P0-1: bank adoption needs three distinct people — a two-person attempt (checker = verifier) is refused, a third person succeeds', async () => {
    const tm = await team();
    // A COMPLIANCE variant that may also verify bank details (synthetic role definition, test database only): the
    // checker then has the verify permission, so only the independence rule can stop them.
    const baseline = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'COMPLIANCE', status: 'UNAPPROVED_BASELINE' }, orderBy: { version: 'asc' } });
    await approveRoleDefinitionForTest(t.prisma, 'COMPLIANCE', { now: t.clock.now(), permissions: [...baseline.permissions, 'bank-details.verify'] });
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const id = (await accountOf(i1.userId)).id;
    await approveKyc(i1.userId);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '1234');
    const req = await requestBankChange(tm, id);
    expect(req.status).toBe(202);
    expect((await decide(tm.lc, tm.comp, req.body.data.id)).status).toBe(200);
    const rec = await pendingRecord(id);
    // Two people only: maker (ops1) and checker (comp) — neither may verify.
    const byChecker = await verifyRecord(tm.lc, tm.comp, rec.id);
    expect([byChecker.status, byChecker.body.error?.code]).toEqual([403, 'SELF_APPROVAL_FORBIDDEN']);
    const byMaker = await verifyRecord(tm.l1, tm.ops1, rec.id);
    expect([byMaker.status, byMaker.body.error?.code]).toEqual([403, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'BANK_DETAILS_VERIFICATION_DENIED', outcome: 'DENIED' } })).toBe(2);
    expect((await t.prisma.bankAccountRecord.findUniqueOrThrow({ where: { id: rec.id } })).status).toBe('PENDING_VERIFICATION');
    // Third person.
    const ok = await verifyRecord(tm.l2, tm.ops2, rec.id);
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    expect(await t.prisma.bankAccountRecord.findUniqueOrThrow({ where: { id: rec.id } })).toMatchObject({ status: 'VERIFIED', verifiedByStaffId: tm.ops2.staffId });
  });

  it('IA-21 P1-4: account detail redacts the bank summary for a role with accounts.read but without bank-details.read', async () => {
    const tm = await team();
    const baseline = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'AUDITOR', status: 'UNAPPROVED_BASELINE' }, orderBy: { version: 'asc' } });
    expect(baseline.permissions).toEqual(expect.arrayContaining(['accounts.read', 'bank-details.read']));
    await approveRoleDefinitionForTest(t.prisma, 'AUDITOR', { now: t.clock.now(), permissions: baseline.permissions.filter((p) => p !== 'bank-details.read') });
    const aud = await seedActiveStaff(t, email('aud'), ['AUDITOR']);
    const la = await loginStaff(t, c, aud);
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const id = await activeAccount(tm, i1.userId);

    const full = await c.send('GET', `${API}/accounts/${id}`, tm.l1);
    expect(full.body.data.bankDetails).toMatchObject({ status: 'VERIFIED', accountNumberMasked: '******1234', redacted: false });
    const red = await c.send('GET', `${API}/accounts/${id}`, la);
    expect(red.status).toBe(200);
    expect(red.body.data.bankDetails).toMatchObject({ status: 'VERIFIED', bankName: null, accountNumberMasked: null, redacted: true });
    expect(JSON.stringify(red.body)).not.toMatch(/1234|Synthetic Bank Plc/);
    expect((await c.send('GET', `${API}/accounts/${id}/bank-details`, la)).status).toBe(403);
  });

  // ── Acceptance correction P0-2: ongoing provisioning (reconciliation runs) ───────────────────────────────────────

  const reconcile = (sealer: Pick<typeof testSealer, 'seal'> = testSealer, dryRun = false) =>
    runAccountBackfill(t.prisma as unknown as PrismaClient, { changeReference: 'REC-A3-DAILY', operator: 'Synthetic Provisioning Job', dryRun, sealer, mode: 'RECONCILIATION' });

  /** An investor who registered but never chose an account type (UNCLASSIFIED — not eligible for an account). */
  async function unclassifiedInvestor() {
    const id = randomUUID();
    await t.prisma.user.create({ data: { id, email: `${id}@synthetic.test`, normalizedEmail: `${id}@synthetic.test`, passwordHash: 'x', role: 'INVESTOR' } });
    return id;
  }
  /** The A1 recovery path for a legacy account type (audited), used to classify an investor later. */
  async function classifyLater(userId: string) {
    await t.prisma.$executeRawUnsafe(
      `INSERT INTO "account_type_recovery_audits" ("id","userId","assignedType","supportCaseId","verificationMethod","evidenceReference","requestedBy","approvedBy")
       VALUES (gen_random_uuid(), $1::uuid, 'INDIVIDUAL', 'SUP-SYNTH-1', 'SYNTHETIC', 'EVID-SYNTH-1', 'synthetic-support-1', 'synthetic-support-2')`,
      userId,
    );
    await t.prisma.$executeRawUnsafe(`UPDATE "users" SET "primaryAccountType" = 'INDIVIDUAL' WHERE "id" = $1::uuid`, userId);
  }
  async function corporateWithApplication(initiatingUserId: string) {
    // Same synthetic shape as the corporate onboarding e2e fixtures (canonical details row + CREATED history).
    const corp = await t.prisma.corporateAccount.create({ data: {} });
    await t.prisma.$transaction(async (tx) => {
      const app = await tx.onboardingApplication.create({ data: { kind: 'CORPORATE', ownerCorporateAccountId: corp.id, initiatingUserId, status: 'DRAFT' } });
      await tx.corporateOnboardingDetails.create({
        data: {
          applicationId: app.id, institutionName: 'Synthetic Holdings Ltd', dateOfIncorporation: new Date('2020-01-02T00:00:00.000Z'),
          rcNumber: 'RC-SYNTHETIC-1', businessPhoneNumber: '+2348000000000', businessEmail: `biz-${app.id}@example.invalid`, version: 1,
          taxIdentificationNumberCiphertext: 'c3ludGhldGlj', taxIdentificationNumberIv: 'aXY=', taxIdentificationNumberAuthTag: 'dGFn',
          taxIdentificationNumberEncryptedDataKey: 'ZGs=', taxIdentificationNumberKeyProvider: 'TEST_AES_GCM', taxIdentificationNumberKeyId: 'synthetic-key',
          taxIdentificationNumberKeyVersion: 'v1', taxIdentificationNumberContextVersion: 1,
        },
      });
      await tx.onboardingApplicationHistory.create({ data: { applicationId: app.id, event: 'CREATED', fromStatus: null, toStatus: 'DRAFT', actorUserId: initiatingUserId } });
    });
    return corp.id;
  }

  it('IA-22 P0-2: reconciliation provisions owners who became eligible after the backfill (individual, joint, corporate), links late portfolios, quarantines unclassified owners, never activates, idempotent', async () => {
    // Refused before an initial backfill.
    await expect(reconcile()).rejects.toMatchObject({ code: 'RECONCILIATION_REQUIRES_BACKFILL' });
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const before = await totals();

    // After the backfill: a new individual registration, a joint account, a corporate application, an unclassified
    // investor with a portfolio.
    const i2 = await verifiedInvestor();
    const joint = await t.prisma.jointAccount.create({ data: { displayName: 'Synthetic Joint', createdByUserId: i2.userId } });
    await t.prisma.jointAccountMember.create({ data: { jointAccountId: joint.id, userId: i2.userId } });
    const corp = await corporateWithApplication(i1.userId);
    const u = await unclassifiedInvestor();
    const pu = await portfolioFor({ userId: u }, [500n], []);
    const pending = await verifyAccountBackfill(t.prisma as unknown as PrismaClient);
    expect(pending.ok).toBe(false);
    expect(pending.backlog).toEqual({ individualOwners: 1, jointAccounts: 1, corporateAccounts: 1, portfolios: 1 });

    const dry = await reconcile(testSealer, true);
    expect(dry).toMatchObject({ mode: 'RECONCILIATION', dryRun: true, accountsCreated: { INDIVIDUAL: 1, JOINT: 1, CORPORATE: 1 } });
    expect(await t.prisma.investmentAccount.count()).toBe(1);

    const r = await reconcile();
    expect(r).toMatchObject({ mode: 'RECONCILIATION', accountsCreated: { INDIVIDUAL: 1, JOINT: 1, CORPORATE: 1 }, quarantined: { PORTFOLIO_OWNER_UNCLASSIFIED: 1 } });
    expect(r.verification).toEqual({ ok: true, failures: [] });
    expect(r.before).toEqual(r.after);
    expect(await t.prisma.investmentAccount.count({ where: { ownerUserId: u } })).toBe(0); // unclassified: never an account
    expect(await t.prisma.investmentAccountQuarantine.findFirstOrThrow({ where: { portfolioId: pu } })).toMatchObject({ reasonCode: 'PORTFOLIO_OWNER_UNCLASSIFIED', totalsCurrency: 'NGN' });
    for (const a of await t.prisma.investmentAccount.findMany()) {
      expect(a).toMatchObject({ status: 'PENDING_ACTIVATION', version: 1 }); // never activated by provisioning
      expect(a.accountReference).toMatch(new RegExp(`^SF${a.ownerKind[0]}-[0-9A-HJKMNP-TV-Z]{10}$`)); // SFI / SFJ / SFC
    }
    expect(await t.prisma.investmentAccount.findUniqueOrThrow({ where: { ownerJointAccountId: joint.id } })).toMatchObject({ ownerKind: 'JOINT' });
    expect(await t.prisma.investmentAccount.findUniqueOrThrow({ where: { ownerCorporateAccountId: corp } })).toMatchObject({ ownerKind: 'CORPORATE' });
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'INVESTMENT_ACCOUNT_RECONCILIATION_COMPLETED', reasonCode: `BACKFILL:${r.runId}` } })).toBe(1);

    // A late portfolio (created after the investor's account) is linked by the next run; references are stable.
    const a2 = await accountOf(i2.userId);
    const late = await portfolioFor({ userId: i2.userId }, [1_000n], []);
    const r2 = await reconcile();
    expect(r2).toMatchObject({ accountsCreated: { INDIVIDUAL: 0, JOINT: 0, CORPORATE: 0 }, portfoliosLinked: 1, quarantined: {} });
    expect((await t.prisma.portfolio.findUniqueOrThrow({ where: { id: late } })).investmentAccountId).toBe(a2.id);
    expect((await accountOf(i2.userId)).accountReference).toBe(a2.accountReference);

    // Idempotent; backlog 0; totals unchanged; one account per owner.
    const r3 = await reconcile();
    expect(r3).toMatchObject({ accountsCreated: { INDIVIDUAL: 0, JOINT: 0, CORPORATE: 0 }, portfoliosLinked: 0, quarantined: {} });
    const rep = await verifyAccountBackfill(t.prisma as unknown as PrismaClient);
    expect(rep.ok).toBe(true);
    expect(rep.backlog).toEqual({ individualOwners: 0, jointAccounts: 0, corporateAccounts: 0, portfolios: 0 });
    expect(rep.runs.map((x: { mode: string }) => x.mode)).toEqual(expect.arrayContaining(['BACKFILL', 'RECONCILIATION']));
    const after = await totals();
    expect({ h: after.h, x: after.x }).toEqual({ h: before.h + 2, x: before.x }); // only the two fixture holdings were added
  });

  it('IA-23 P0-2: concurrent runs and a failed run (retry) — one PENDING account per owner, nothing partial; quarantine CREATE_ACCOUNT serializes with a run', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    const lonely = await t.prisma.jointAccount.create({ data: { displayName: 'Empty Joint', createdByUserId: i1.userId } });
    await backfill();
    const owners = [await verifiedInvestor(), await verifiedInvestor(), await verifiedInvestor()];

    // Retry: a run that fails half-way (sealer outage after the first account) commits nothing.
    let n = 0;
    const flaky = { seal: (...args: Parameters<typeof testSealer.seal>) => (args[0] === 'investment_accounts' && ++n > 1 ? (() => { throw new Error('synthetic KMS outage'); })() : testSealer.seal(...args)) };
    await expect(reconcile(flaky)).rejects.toThrow(/synthetic KMS outage/);
    expect(await t.prisma.investmentAccount.count({ where: { ownerUserId: { in: owners.map((o) => o.userId) } } })).toBe(0);
    expect(await t.prisma.investmentAccountBackfillRun.count()).toBe(1);

    // Two runs at the same time (e.g. a manual retry while the scheduled job runs): serialized by the advisory lock.
    const [x, y] = await Promise.allSettled([reconcile(), reconcile()]);
    expect([x.status, y.status]).toEqual(['fulfilled', 'fulfilled']);
    const created = [x, y].map((s) => (s.status === 'fulfilled' ? s.value.accountsCreated.INDIVIDUAL : -1)).sort();
    expect(created).toEqual([0, 3]);
    for (const o of owners) expect(await t.prisma.investmentAccount.count({ where: { ownerUserId: o.userId } })).toBe(1);

    // Quarantine CREATE_ACCOUNT decided while a run executes: the same advisory lock serializes them; one account.
    const qj = await t.prisma.investmentAccountQuarantine.findFirstOrThrow({ where: { subjectJointAccountId: lonely.id } });
    await t.prisma.jointAccountMember.create({ data: { jointAccountId: lonely.id, userId: owners[0].userId } });
    const qv = await c.send('GET', `${API}/account-quarantine?status=OPEN`, tm.l1);
    const row = qv.body.data.items.find((i: { quarantineId: string }) => i.quarantineId === qj.id);
    expect(row).toMatchObject({ totalsCurrency: 'NONE', totalsByCurrency: {}, pendingApprovalRequestId: null });
    expect(row.availableActions.RESOLVE).toMatchObject({ state: 'AVAILABLE' });
    const req = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_QUARANTINE_RESOLVE', 'account_quarantine', qj.id, 1, `account-quarantine/${qj.id}/resolution-requests`, {
      resolution: 'CREATE_ACCOUNT',
      reason: 'Joint owners confirmed by phone, case Q-13.',
    });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    const qv2 = await c.send('GET', `${API}/account-quarantine?status=OPEN`, tm.l1);
    expect(qv2.body.data.items.find((i: { quarantineId: string }) => i.quarantineId === qj.id)).toMatchObject({ pendingApprovalRequestId: req.body.data.id });
    const send = await prepareDecision(tm.lc, tm.comp, req.body.data.id);
    const [d, run] = await Promise.allSettled([send(), reconcile()]);
    expect(d.status === 'fulfilled' && d.value.status).toBe(200);
    expect(run.status).toBe('fulfilled');
    expect(await t.prisma.investmentAccount.count({ where: { ownerJointAccountId: lonely.id } })).toBe(1);
    expect((await verifyAccountBackfill(t.prisma as unknown as PrismaClient)).ok).toBe(true);
  });

  it('IA-24 P0-2: an unclassified investor classified later gets an account from the next run; the quarantined portfolio is linked by LINK_EXISTING_ACCOUNT (runtime credential)', async () => {
    const tm = await team();
    const u = await unclassifiedInvestor();
    const p = await portfolioFor({ userId: u }, [800n], [800n]);
    await backfill();
    const q = await t.prisma.investmentAccountQuarantine.findFirstOrThrow({ where: { portfolioId: p } });
    expect(q).toMatchObject({ reasonCode: 'PORTFOLIO_OWNER_UNCLASSIFIED', status: 'OPEN' });
    await classifyLater(u);
    const r = await reconcile();
    expect(r.accountsCreated.INDIVIDUAL).toBe(1);
    expect(r.portfoliosLinked).toBe(0); // the quarantined portfolio is never re-guessed by a run
    const a = await accountOf(u);
    const req = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_QUARANTINE_RESOLVE', 'account_quarantine', q.id, 1, `account-quarantine/${q.id}/resolution-requests`, {
      resolution: 'LINK_EXISTING_ACCOUNT',
      accountId: a.id,
      reason: 'Investor classified via support case SUP-SYNTH-1.',
    });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    const ok = await decide(tm.lc, tm.comp, req.body.data.id);
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    expect((await t.prisma.portfolio.findUniqueOrThrow({ where: { id: p } })).investmentAccountId).toBe(a.id);
    expect(await t.prisma.investmentAccountQuarantine.findUniqueOrThrow({ where: { id: q.id } })).toMatchObject({ status: 'RESOLVED', resolution: 'LINKED_EXISTING', resolvedAccountId: a.id });
    expect((await verifyAccountBackfill(t.prisma as unknown as PrismaClient)).ok).toBe(true);
  });

  // ── Acceptance correction P1-5: frozen quarantine findings and the verification note are bound into the evidence ─

  it('IA-25 P1-5: the evidence guard refuses a quarantine finding whose totals/details differ from the sealed claim, and a bank verification whose note differs', async () => {
    const tm = await team();
    const staffUser = await t.prisma.user.create({ data: { email: 'legacy-ev@synthetic.test', normalizedEmail: 'legacy-ev@synthetic.test', passwordHash: 'x', role: 'STAFF' } });
    const p = await portfolioFor({ userId: staffUser.id }, [700n], []);
    const ROLLBACK = new Error('rollback-probe');
    const fin = { NGN: { holdingsCount: 1, holdingsValueMinorSum: '700', transactionsCount: 0, transactionsAmountMinorSum: '0' } };
    /** One probe = one transaction (an open sealed run + one quarantine insert), always rolled back. */
    async function probe(tamper: { sum?: string; details?: Record<string, unknown>; byCurrency?: Record<string, unknown> }) {
      try {
        await t.prisma.$transaction(async (tx) => {
          const runId = randomUUID();
          const startedAt = new Date(Math.floor(t.clock.now().getTime()));
          const run = { changeReference: 'CHG-EVIDENCE-PROBE', operator: 'Synthetic Operator' };
          await tx.investmentAccountBackfillRun.create({
            data: { id: runId, ...run, startedAt, authzEvidence: testSealer.seal('investment_account_backfill_runs', 'I', runId, { ...run, startedAt: startedAt.getTime() }) },
          });
          const id = randomUUID();
          const cols = { subjectKind: 'PORTFOLIO', portfolioId: p, subjectUserId: null, subjectJointAccountId: null, subjectCorporateAccountId: null, reasonCode: 'PORTFOLIO_OWNER_NOT_INVESTOR', runId, status: 'OPEN' };
          const details = { ownerUserId: staffUser.id };
          await tx.investmentAccountQuarantine.create({
            data: {
              id, ...cols, details, holdingsCount: 1, holdingsValueMinorSum: '700', transactionsCount: 0, transactionsAmountMinorSum: '0', totalsCurrency: 'NGN', totalsByCurrency: fin,
              authzEvidence: testSealer.seal('investment_account_quarantine', 'I', id, {
                ...cols,
                details: (tamper.details ?? details) as never,
                holdingsCount: 1,
                transactionsCount: 0,
                holdingsValueMinorSum: sha256Hex(tamper.sum ?? '700'),
                transactionsAmountMinorSum: sha256Hex('0'),
                totalsCurrency: 'NGN',
                totalsByCurrency: (tamper.byCurrency ?? fin) as never,
              }, { backfillRun: runId }),
            },
          });
          throw ROLLBACK;
        });
      } catch (e) {
        return e === ROLLBACK ? 'ACCEPTED' : String((e as Error).message);
      }
      return 'COMMITTED?!';
    }
    expect(await probe({})).toBe('ACCEPTED'); // positive control: the honest claim passes every guard
    expect(await probe({ sum: '701' })).toMatch(/AUTHZ_EVIDENCE_INVALID: investment_account_quarantine column holdingsValueMinorSum differs/);
    expect(await probe({ details: { ownerUserId: randomUUID() } })).toMatch(/column details differs/);
    expect(await probe({ byCurrency: { NGN: { ...fin.NGN, holdingsValueMinorSum: '1' } } })).toMatch(/column totalsByCurrency differs/);
    expect(await t.prisma.investmentAccountQuarantine.count()).toBe(0);

    // Bank verification: the note is part of the sealed decision.
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    await backfill();
    const a = await accountOf(i1.userId);
    await approveKyc(i1.userId);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '1234');
    const req = await requestBankChange(tm, a.id);
    expect(req.status).toBe(202);
    expect((await decide(tm.lc, tm.comp, req.body.data.id)).status).toBe(200);
    const rec = await pendingRecord(a.id);
    const at = new Date(Math.floor(t.clock.now().getTime()));
    const verifyProbe = (claimNote: string) =>
      t.prisma
        .$executeRawUnsafe(
          `UPDATE "bank_account_records" SET "status" = 'VERIFIED', "version" = 2, "verifiedAt" = $2::timestamptz, "verifiedByStaffId" = $3::uuid,
                  "verificationMethod" = 'MANUAL_BANK_STATEMENT', "verificationReference" = 'DOC-1', "verificationNote" = 'The note in the row', "authzEvidence" = $4
            WHERE "id" = $1::uuid`,
          rec.id,
          at.toISOString(),
          tm.ops2.staffId,
          testSealer.seal('bank_account_records', 'U', rec.id, {
            status: 'VERIFIED', version: 2, verifiedAt: at.getTime(), verifiedByStaffId: tm.ops2.staffId, verificationMethod: 'MANUAL_BANK_STATEMENT',
            verificationReference: 'DOC-1', verificationNote: claimNote, supersededAt: null, supersededByApprovalId: null,
          }, { verifierGrant: randomUUID() }),
        )
        .then(() => 'ACCEPTED', (e: Error) => e.message);
    expect(await verifyProbe('A different note')).toMatch(/AUTHZ_EVIDENCE_INVALID: bank_account_records column verificationNote differs/);
    // With the honest note the evidence check passes and the next boundary (the verifier's consumed step-up) refuses.
    expect(await verifyProbe('The note in the row')).toMatch(/consumed step-up grant/);
    expect((await t.prisma.bankAccountRecord.findUniqueOrThrow({ where: { id: rec.id } })).status).toBe('PENDING_VERIFICATION');
  });

  // ── Acceptance correction P1-4: investor list filters ≡ row values ≡ counts; joint accounts are read-only ─────────

  it('IA-26 P1-4: list filters (identity type, jointMember, accountStatus, kyc) match the row values and the counts — multi-application corporate, joint member, unclassified; JOINT accounts readable with a clear blocker', async () => {
    const tm = await team();
    const i1 = await verifiedInvestor(); // INDIVIDUAL, gets an account
    await portfolioFor({ userId: i1.userId });
    const i2 = await verifiedInvestor(); // INDIVIDUAL + joint member
    const joint = await t.prisma.jointAccount.create({ data: { displayName: 'Synthetic Joint', createdByUserId: i2.userId } });
    await t.prisma.jointAccountMember.create({ data: { jointAccountId: joint.id, userId: i2.userId } });
    const u = await unclassifiedInvestor(); // no type: not eligible, no account
    const cId = randomUUID();
    await t.prisma.user.create({ data: { id: cId, email: `${cId}@synthetic.test`, normalizedEmail: `${cId}@synthetic.test`, passwordHash: 'x', role: 'INVESTOR', primaryAccountType: 'CORPORATE' } });
    const corpOld = await corporateWithApplication(cId);
    const corpNew = await corporateWithApplication(cId); // two applications for one person → still ONE row
    await backfill();

    const list = async (qs: string) => {
      const r = await c.send('GET', `${API}/investors?pageSize=100${qs}`, tm.l1);
      expect([r.status, r.body.error?.code]).toEqual([200, undefined]);
      expect(r.body.data.total).toBe(r.body.data.items.length); // counts = rows
      return r.body.data.items as Array<Record<string, unknown>>;
    };
    const all = await list('');
    expect(all.map((x) => x.investorId).sort()).toEqual([i1.userId, i2.userId, u, cId].sort());
    const byId = Object.fromEntries(all.map((x) => [x.investorId as string, x]));
    expect(byId[i1.userId]).toMatchObject({ accountType: 'INDIVIDUAL', accountStatus: 'PENDING_ACTIVATION', jointMember: false, kycSource: 'INDIVIDUAL_KYC', corporateAccountId: null });
    expect(byId[i2.userId]).toMatchObject({ accountType: 'INDIVIDUAL', jointMember: true, jointMemberships: 1 });
    expect(byId[u]).toMatchObject({ accountType: 'UNCLASSIFIED', accountStatus: 'NOT_ELIGIBLE', accountId: null });
    // The selected corporate application is the most recent one (none approved): its corporate account is shown.
    expect(byId[cId]).toMatchObject({ accountType: 'CORPORATE', kycSource: 'CORPORATE_APPLICATION', corporateAccountId: corpNew, kycStatus: 'DRAFT' });
    expect(corpOld).not.toBe(corpNew);

    for (const [qs, expected] of [
      ['&accountType=INDIVIDUAL', [i1.userId, i2.userId]], // UNCLASSIFIED is not INDIVIDUAL
      ['&accountType=UNCLASSIFIED', [u]],
      ['&accountType=CORPORATE', [cId]],
      ['&jointMember=true', [i2.userId]],
      ['&jointMember=false', [i1.userId, u, cId]],
      ['&accountStatus=NOT_ELIGIBLE', [u]],
      ['&accountType=INDIVIDUAL&jointMember=false', [i1.userId]],
    ] as Array<[string, string[]]>) {
      const items = await list(qs);
      expect([qs, items.map((x) => x.investorId).sort()]).toEqual([qs, [...expected].sort()]);
      for (const it of items) expect(byId[it.investorId as string]).toMatchObject({ accountType: it.accountType, accountStatus: it.accountStatus, jointMember: it.jointMember });
    }
    // Every accountStatus / kycStatus value shown is a filter that returns that row.
    for (const it of all) {
      expect((await list(`&accountStatus=${it.accountStatus}`)).map((x) => x.investorId)).toContain(it.investorId);
      expect((await list(`&kycStatus=${it.kycStatus}`)).map((x) => x.investorId)).toContain(it.investorId);
    }
    const jointQ = await c.send('GET', `${API}/investors?accountType=JOINT`, tm.l1);
    expect([jointQ.status, jointQ.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);

    // JOINT accounts: read-only views work; activation and bank adoption are explicitly blocked.
    const ja = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { ownerJointAccountId: joint.id } });
    const det = await c.send('GET', `${API}/accounts/${ja.id}`, tm.l1);
    expect([det.status, det.body.data.owner.kind]).toEqual([200, 'JOINT']);
    expect(det.body.data.availableActions.ACTIVATE.blockers).toContain('JOINT_BANK_SOURCE_NOT_SUPPORTED');
    expect(det.body.data.availableActions.BANK_DETAILS_CHANGE.blockers).toContain('JOINT_BANK_SOURCE_NOT_SUPPORTED');
    const bv = await c.send('GET', `${API}/accounts/${ja.id}/bank-details`, tm.l1);
    expect(bv.status).toBe(200);
    expect(bv.body.data.source).toEqual({ state: 'UNAVAILABLE', reason: 'JOINT_BANK_SOURCE_NOT_SUPPORTED' });
    const req = await requestBankChange(tm, ja.id);
    expect([req.status, req.body.error?.context?.blockers]).toEqual([422, ['JOINT_BANK_SOURCE_NOT_SUPPORTED']]);
  });

  // ── Acceptance correction P0-3: the REAL KmsBankSourceReader on real encrypted KYC envelopes ─────────────────────

  it('IA-27 P0-3: real KmsBankSourceReader — missing, incomplete, not-approved, denied-KMS and OK sources drive the blockers; adoption → verification → activation on a real envelope; only bank name + last 4 ever leave the source', async () => {
    const NUBAN = '0123456789';
    bank.real = new KmsBankSourceReader(t.app.get(PrismaService), t.app.get(ModuleRef));
    const realShape = (bankDetails: IndividualKycPayload['bankDetails']): IndividualKycPayload => ({
      personal: { nationality: 'NG', stateOfResidence: 'Lagos', residentialAddress: '1 Synthetic Close', occupation: 'Engineer', pepStatus: 'NO' },
      investmentProfile: { primaryInvestmentObjective: 'GROWTH', riskTolerance: 'MODERATE', financialCurrency: 'NGN' },
      sourceOfFunds: { sourceOfFunds: ['SALARY'] },
      bankDetails,
    });
    const full = { bankName: 'Synthetic Bank Plc', accountNumber: NUBAN, accountName: 'Ada Synthetic', accountType: 'SAVINGS', bvnLinkedToAccount: true };
    /** The investor saves their KYC bank section: encrypted exactly like IndividualKycService (encrypt(JSON.stringify(payload), profile.id, userId)). */
    async function savePayload(userId: string, payload: IndividualKycPayload) {
      if (!(await t.prisma.individualKycProfile.findUnique({ where: { investorUserId: userId } }))) await t.prisma.individualKycProfile.create({ data: { investorUserId: userId } });
      const p = await t.prisma.individualKycProfile.findUniqueOrThrow({ where: { investorUserId: userId } });
      const e = await kycEncryption.encrypt(JSON.stringify(payload), p.id, userId);
      await kycFixture(
        t.prisma,
        userId,
        `UPDATE "individual_kyc_profiles" SET "encryptedPayload" = $2, "payloadIv" = $3, "payloadAuthTag" = $4, "encryptedDataKey" = $5,
           "encryptionKeyProvider" = $6::"IndividualKycEncryptionProvider", "encryptionKeyId" = $7, "encryptionKeyVersion" = $8, "encryptionContextVersion" = $9, "version" = "version" + 1
         WHERE "investorUserId" = $1::uuid`,
        e.encryptedPayload, e.payloadIv, e.payloadAuthTag, e.encryptedDataKey, e.encryptionKeyProvider, e.encryptionKeyId, e.encryptionKeyVersion, e.encryptionContextVersion,
      );
    }
    const tm = await team();
    const i1 = await verifiedInvestor();
    const i2 = await verifiedInvestor();
    await backfill();
    const a1 = await accountOf(i1.userId);
    const a2 = await accountOf(i2.userId);
    const view = async (id: string) => {
      const r = await c.send('GET', `${API}/accounts/${id}/bank-details`, tm.l1);
      expect(r.status).toBe(200);
      return r.body.data;
    };
    const blockedWith = async (id: string, blocker: string) => {
      expect((await view(id)).availableActions.BANK_DETAILS_CHANGE).toMatchObject({ state: 'BLOCKED', blockers: [blocker] });
      const r = await requestBankChange(tm, id);
      expect([r.status, r.body.error?.code, r.body.error?.context?.blockers]).toEqual([422, 'ACCOUNT_ACTION_BLOCKED', [blocker]]);
    };

    // No KYC profile → MISSING.
    expect((await view(a1.id)).source).toEqual({ state: 'MISSING' });
    await blockedWith(a1.id, 'BANK_DETAILS_MISSING');
    // KYC with a complete bank section but not APPROVED → NOT_APPROVED (nothing decrypted is adopted).
    await savePayload(i2.userId, realShape(full));
    expect((await view(a2.id)).source).toEqual({ state: 'NOT_APPROVED' });
    await blockedWith(a2.id, 'BANK_SOURCE_NOT_APPROVED');
    // APPROVED, bank section incomplete (no account type) → INCOMPLETE.
    await savePayload(i1.userId, realShape({ ...full, accountType: null }));
    await approveKyc(i1.userId);
    expect((await view(a1.id)).source).toEqual({ state: 'INCOMPLETE' });
    await blockedWith(a1.id, 'BANK_SOURCE_INCOMPLETE');
    // APPROVED + complete, but the KMS credential is denied → UNAVAILABLE, fail closed.
    await savePayload(i1.userId, realShape(full));
    kycEncryption.denied = true;
    expect((await view(a1.id)).source).toEqual({ state: 'UNAVAILABLE', reason: 'KYC_DECRYPT_FAILED' });
    await blockedWith(a1.id, 'BANK_SOURCE_UNAVAILABLE');
    kycEncryption.denied = false;

    // OK: masked source bound to the profile row + version; adoption → independent verification → activation.
    const profile = await t.prisma.individualKycProfile.findUniqueOrThrow({ where: { investorUserId: i1.userId } });
    expect((await view(a1.id)).source).toEqual({ state: 'OK', source: 'INDIVIDUAL_KYC', sourceVersion: profile.version, bankName: 'Synthetic Bank Plc', accountNumberMasked: '******6789', matchesCurrent: false });
    const req = await requestBankChange(tm, a1.id);
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, req.body.data.id)).status).toBe(200);
    const rec = await pendingRecord(a1.id);
    expect(rec).toMatchObject({ source: 'INDIVIDUAL_KYC', sourceRecordId: profile.id, sourceVersion: profile.version, bankName: 'Synthetic Bank Plc', accountNumberLast4: '6789' });
    expect((await verifyRecord(tm.l2, tm.ops2, rec.id)).status).toBe(200);
    const act = await requestActivation(tm, a1.id);
    expect([act.status, act.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, act.body.data.id)).status).toBe(200);
    expect((await accountOf(i1.userId)).status).toBe('ACTIVE');
    expect((await view(a1.id)).source).toMatchObject({ state: 'OK', matchesCurrent: true });

    // A denied KMS later never changes stored state; the view stays readable (masked record) with the source UNAVAILABLE.
    kycEncryption.denied = true;
    const later = await view(a1.id);
    expect(later.current).toMatchObject({ status: 'VERIFIED', accountNumberMasked: '******6789' });
    expect(later.source).toEqual({ state: 'UNAVAILABLE', reason: 'KYC_DECRYPT_FAILED' });
    expect((await c.send('GET', `${API}/accounts/${a1.id}`, tm.l1)).body.data.status).toBe('ACTIVE');
    kycEncryption.denied = false;

    // The full number (or its first six digits) appears in no response, record, approval payload or audit row.
    const dump = JSON.stringify([
      await view(a1.id),
      (await c.send('GET', `${API}/accounts/${a1.id}`, tm.l1)).body,
      await t.prisma.bankAccountRecord.findMany(),
      await t.prisma.adminApprovalRequest.findMany({ select: { payload: true, reason: true } }),
      await t.prisma.adminAuditEvent.findMany({ select: { details: true, reasonCode: true } }),
    ]);
    expect(dump).not.toContain(NUBAN);
    expect(dump).not.toContain(NUBAN.slice(0, 6));
  });

  // ── Acceptance correction P1-4: runtime responses ≡ OpenAPI document (strict: every returned field documented) ──

  it('IA-28 P1-4: every exercised A3 response (200/202/400/403/409/422/428) validates strictly against ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.json — blocked details, bank verify, nested pagination, quarantine actions, approval summaries, redacted bank summary', async () => {
    const doc = loadOpenApiJson('ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.json');
    const v = new SchemaValidator(doc);
    const seen: Array<{ op: string; status: number; errors: string[]; body?: unknown }> = [];
    const check = <R extends { status: number; body: any }>(method: string, docPath: string, res: R, expected: number): R => {
      expect([`${method} ${docPath}`, res.status]).toEqual([`${method} ${docPath}`, expected]);
      const schema = v.responseSchema(method, docPath, res.status);
      const body = res.body as Record<string, unknown>;
      // Success schemas describe the `data` envelope; error schemas the `{error}` envelope.
      seen.push({ op: `${method} ${docPath}`, status: res.status, errors: v.validate(schema, body), ...(process.env.A3_OPENAPI_DUMP ? { body } : {}) });
      return res;
    };
    const tm = await team();
    const i1 = await verifiedInvestor();
    const p1 = await portfolioFor({ userId: i1.userId });
    await t.prisma.holding.create({ data: { portfolioId: p1, instrumentLabel: 'Synthetic USD Note', valueMinor: 12_345n, currency: 'USD', asOf: new Date('2026-10-01T00:00:00Z') } });
    const i2 = await verifiedInvestor();
    const joint = await t.prisma.jointAccount.create({ data: { displayName: 'Empty Joint', createdByUserId: i2.userId } });
    const staffUser = await t.prisma.user.create({ data: { email: 'legacy28@synthetic.test', normalizedEmail: 'legacy28@synthetic.test', passwordHash: 'x', role: 'STAFF' } });
    await portfolioFor({ userId: staffUser.id }, [900n], [100n]);
    await backfill();
    const a1 = await accountOf(i1.userId);

    // Reads (200).
    check('GET', '/investors', await c.send('GET', `${API}/investors?pageSize=10`, tm.l1), 200);
    check('GET', '/investors/{investorId}', await c.send('GET', `${API}/investors/${i1.userId}`, tm.l1), 200);
    check('GET', '/accounts/{accountId}', await c.send('GET', `${API}/accounts/${a1.id}`, tm.l1), 200);
    check('GET', '/accounts/{accountId}/bank-details', await c.send('GET', `${API}/accounts/${a1.id}/bank-details`, tm.l1), 200);
    check('GET', '/account-quarantine', await c.send('GET', `${API}/account-quarantine?status=OPEN`, tm.l1), 200);
    check('GET', '/portfolios', await c.send('GET', `${API}/portfolios`, tm.l1), 200);
    const pd = check('GET', '/portfolios/{portfolioId}', await c.send('GET', `${API}/portfolios/${p1}?pageSize=1`, tm.l1), 200);
    expect(pd.body.data).toMatchObject({ multiCurrency: true, holdingsValueByCurrency: [
      { currency: 'NGN', holdingsCount: 2, valueMinor: '2650000' },
      { currency: 'USD', holdingsCount: 1, valueMinor: '12345' },
    ] });
    expect(pd.body.data).toMatchObject({ holdingsValueMinor: '2650000', currency: 'NGN' }); // NGN only — never NGN + USD
    expect(pd.body.data.transactions).toMatchObject({ page: 1, pageSize: 1, total: 1 });

    // 400 / 403 / 428 / 422.
    check('GET', '/investors', await c.send('GET', `${API}/investors?accountType=JOINT`, tm.l1), 400);
    check('GET', '/investors', await c.send('GET', `${API}/investors?unknownFilter=1`, tm.l1), 400);
    check('GET', '/investors', await c.send('GET', `${API}/investors`, tm.lm), 403);
    const noIfMatch = await makerRequest(tm.l1, tm.ops1, 'BANK_DETAILS_CHANGE', 'investment_account', a1.id, a1.version, `accounts/${a1.id}/bank-details/change-requests`, { reason: 'Investor bank details captured at onboarding.' }, { ifMatch: null });
    check('POST', '/accounts/{accountId}/bank-details/change-requests', noIfMatch, 428);
    const blockedReq = await requestBankChange(tm, a1.id);
    check('POST', '/accounts/{accountId}/bank-details/change-requests', blockedReq, 422);
    expect(blockedReq.body.error.context.blockers.every((b: unknown) => typeof b === 'string')).toBe(true);

    // Maker requests (202 = the A2 approval view) and the A3 approval summary in the Approval Center.
    await approveKyc(i1.userId);
    await bank.set(i1.userId, 'Synthetic Bank Plc', '1234');
    const req = check('POST', '/accounts/{accountId}/bank-details/change-requests', await requestBankChange(tm, a1.id), 202);
    const appr = await c.send('GET', `${API}/approvals/${req.body.data.id}`, tm.lc);
    expect(appr.status).toBe(200);
    seen.push({ op: 'A2 GET /approvals/{id} details (A3 action)', status: 200, errors: v.validate({ $ref: '#/components/schemas/A3ApprovalDetails' }, appr.body.data.details) });
    expect((await decide(tm.lc, tm.comp, req.body.data.id)).status).toBe(200);
    const rec = await pendingRecord(a1.id);

    // Bank verification: 409 (stale If-Match), 403 (not independent), 200.
    const vbody = { decision: 'VERIFIED', method: 'MANUAL_BANK_STATEMENT', reference: 'DOC-STATEMENT-2026-12', note: 'Matches the statement.' };
    const tok409 = await stepUp(tm.l2, tm.ops2, 'accounts.bank-details.verify', 'bank_account_record', rec.id, rec.version, vbody);
    check('POST', '/bank-details/{bankDetailsId}/verification', await c.send('POST', `${API}/bank-details/${rec.id}/verification`, { ...tm.l2, body: vbody, stepUp: tok409, idempotencyKey: key(), ifMatch: `"${rec.version + 5}"` }), 409);
    t.redis.store.clear();
    check('POST', '/bank-details/{bankDetailsId}/verification', await verifyRecord(tm.l1, tm.ops1, rec.id), 403);
    check('POST', '/bank-details/{bankDetailsId}/verification', await verifyRecord(tm.l2, tm.ops2, rec.id), 200);
    check('GET', '/accounts/{accountId}/bank-details', await c.send('GET', `${API}/accounts/${a1.id}/bank-details`, tm.l1), 200);
    t.redis.store.clear();

    // 409 stale maker request; 202 activation, account change, deactivation, quarantine resolution.
    const cur = await accountOf(i1.userId);
    check('POST', '/accounts/{accountId}/activation-requests', await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_ACTIVATE', 'investment_account', a1.id, cur.version, `accounts/${a1.id}/activation-requests`, { reason: 'Onboarding complete per checklist.' }, { ifMatch: `"${cur.version + 3}"` }), 409);
    check('POST', '/accounts/{accountId}/activation-requests', await requestActivation(tm, a1.id), 202);
    t.redis.store.clear();
    const j = await t.prisma.investmentAccount.findFirst({ where: { ownerKind: 'INDIVIDUAL', ownerUserId: i2.userId } });
    expect(j).not.toBeNull();
    check('POST', '/accounts/{accountId}/change-requests', await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_AMEND', 'investment_account', j!.id, j!.version, `accounts/${j!.id}/change-requests`, { change: 'UPDATE', displayName: 'Synthetic Savings', reason: 'Investor asked for a clearer account name.' }), 202);
    check('POST', '/investors/{investorId}/deactivation-requests', await makerRequest(tm.l1, tm.ops1, 'INVESTOR_DEACTIVATE', 'investor_user', i2.userId, 0, `investors/${i2.userId}/deactivation-requests`, { reasonCode: 'DUPLICATE_PROFILE', reason: 'Duplicate profile confirmed, case D-28.' }), 202);
    const qj = await t.prisma.investmentAccountQuarantine.findFirstOrThrow({ where: { subjectJointAccountId: joint.id } });
    check('POST', '/account-quarantine/{quarantineId}/resolution-requests', await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_QUARANTINE_RESOLVE', 'account_quarantine', qj.id, qj.version, `account-quarantine/${qj.id}/resolution-requests`, { resolution: 'NO_ACCOUNT', reason: 'Joint account abandoned, case Q-28.' }), 202);
    const ql = check('GET', '/account-quarantine', await c.send('GET', `${API}/account-quarantine?status=OPEN`, tm.l1), 200);
    const pendingQ = ql.body.data.items.find((x: { quarantineId: string }) => x.quarantineId === qj.id);
    expect(pendingQ.availableActions.RESOLVE).toMatchObject({ state: 'PENDING_APPROVAL' });
    expect(pendingQ.pendingApprovalRequestId).toEqual(expect.any(String));
    expect((await decide(tm.lc, tm.comp, pendingQ.pendingApprovalRequestId)).status).toBe(200);
    const resolved = check('GET', '/account-quarantine', await c.send('GET', `${API}/account-quarantine?status=RESOLVED`, tm.l1), 200);
    expect(resolved.body.data.items).toEqual([expect.objectContaining({ quarantineId: qj.id, status: 'RESOLVED', resolution: 'NO_ACCOUNT' })]);
    expect(resolved.body.data.items[0].availableActions.RESOLVE.blockers).toContain('QUARANTINE_NOT_OPEN');
    check('GET', '/investors/{investorId}', await c.send('GET', `${API}/investors/${i1.userId}`, tm.l1), 200);
    check('GET', '/accounts/{accountId}', await c.send('GET', `${API}/accounts/${a1.id}`, tm.l1), 200);

    // Redacted bank summary: accounts.read without bank-details.read (custom approved role definition).
    const baseline = await t.prisma.staffRoleDefinition.findFirstOrThrow({ where: { roleKey: 'AUDITOR', status: 'UNAPPROVED_BASELINE' }, orderBy: { version: 'asc' } });
    await approveRoleDefinitionForTest(t.prisma, 'AUDITOR', { now: t.clock.now(), permissions: baseline.permissions.filter((p) => p !== 'bank-details.read') });
    const aud = await seedActiveStaff(t, email('aud'), ['AUDITOR']);
    const la = await loginStaff(t, c, aud);
    const red = check('GET', '/accounts/{accountId}', await c.send('GET', `${API}/accounts/${a1.id}`, la), 200);
    expect(red.body.data.bankDetails).toMatchObject({ redacted: true, bankName: null, accountNumberMasked: null });

    // Optional evidence dump of every exercised response (A3_OPENAPI_DUMP=<file>); never enabled by default.
    if (process.env.A3_OPENAPI_DUMP) writeFileSync(process.env.A3_OPENAPI_DUMP, JSON.stringify(seen, null, 1));
    const failures = seen.filter((s) => s.errors.length);
    expect(failures).toEqual([]);
    const statuses = new Set(seen.map((s) => s.status));
    for (const s of [200, 202, 400, 403, 409, 422, 428]) expect(statuses.has(s)).toBe(true);
  });

  it('IA-29 rehearsal finding: a corporate account without any application is quarantined (CORPORATE_ACCOUNT subject) — the run no longer fails on the subjectKind column width', async () => {
    const i1 = await verifiedInvestor();
    await portfolioFor({ userId: i1.userId });
    const corp = await t.prisma.corporateAccount.create({ data: {} });
    const before = await totals();
    const r = await backfill();
    expect(r).toMatchObject({ dryRun: false });
    const q = await t.prisma.investmentAccountQuarantine.findFirstOrThrow({ where: { subjectCorporateAccountId: corp.id } });
    expect(q).toMatchObject({ subjectKind: 'CORPORATE_ACCOUNT', reasonCode: 'CORPORATE_ACCOUNT_WITHOUT_APPLICATION', status: 'OPEN', totalsCurrency: 'NONE' });
    expect(await t.prisma.investmentAccount.count({ where: { ownerCorporateAccountId: corp.id } })).toBe(0);
    expect((await accountOf(i1.userId)).status).toBe('PENDING_ACTIVATION');
    expect(await totals()).toEqual(before);
    expect((await verifyAccountBackfill(t.prisma as unknown as PrismaClient)).backlog).toEqual({ individualOwners: 0, jointAccounts: 0, corporateAccounts: 0, portfolios: 0 });
  });

  it('IA-14 ADMIN_A3_BACKFILL_ROLLBACK.sql removes an untouched run (portfolios unlinked, holdings kept, audited) and refuses — changing nothing — once governance touched it', async () => {
    const probe = spawnSync('psql', ['--version'], { encoding: 'utf8' });
    if (probe.error) throw new Error('IA-14 needs psql on PATH (see ADMIN_A3_WINDOWS_LOCAL_VERIFICATION.md, prerequisites).');
    const owner = new URL(process.env.DATABASE_URL!);
    owner.search = '';
    const rollback = (vars: Record<string, string>) =>
      spawnSync('psql', [owner.toString(), '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]), '-f', join(__dirname, '..', 'docs', 'admin', 'sql', 'ADMIN_A3_BACKFILL_ROLLBACK.sql')], { encoding: 'utf8' });
    const ok = { operator: 'Synthetic Operator', approval_ref: 'CHG-A3-RB-1' };

    const tm = await team();
    const i1 = await verifiedInvestor();
    const p1 = await portfolioFor({ userId: i1.userId });
    const staffUser = await t.prisma.user.create({ data: { email: 'rb-staff@synthetic.test', normalizedEmail: 'rb-staff@synthetic.test', passwordHash: 'x', role: 'STAFF' } });
    await portfolioFor({ userId: staffUser.id }, [700n], []);
    const run1 = await backfill();
    expect(run1.verification.ok).toBe(true);
    expect(await t.prisma.investmentAccountQuarantine.count({ where: { runId: run1.runId } })).toBe(1);

    // Refusals change nothing: missing flags, unknown run.
    expect(rollback({ run_id: run1.runId }).status).not.toBe(0);
    const unknown = rollback({ ...ok, run_id: randomUUID() });
    expect([unknown.status, /does not exist/.test(unknown.stderr)]).toEqual([3, true]);

    const done = rollback({ ...ok, run_id: run1.runId });
    expect([done.status, done.stderr]).toEqual([0, '']);
    expect(done.stdout).toMatch(/A3_BACKFILL_ROLLED_BACK: run .* accounts=1 quarantine=1 portfoliosUnlinked=1/);
    expect(await t.prisma.investmentAccount.count()).toBe(0);
    expect(await t.prisma.investmentAccountQuarantine.count()).toBe(0);
    expect(await t.prisma.investmentAccountBackfillRun.count()).toBe(0);
    const unlinked = await t.prisma.portfolio.findUniqueOrThrow({ where: { id: p1 }, include: { _count: { select: { holdings: true, transactions: true } } } });
    expect([unlinked.investmentAccountId, unlinked._count.holdings, unlinked._count.transactions]).toEqual([null, 2, 1]);
    const audit = await t.prisma.adminAuditEvent.findFirstOrThrow({ where: { action: 'INVESTMENT_ACCOUNT_BACKFILL_ROLLED_BACK' } });
    expect(audit).toMatchObject({ actorKind: 'CLI', outcome: 'SUCCESS', targetId: run1.runId, reasonCode: `BACKFILL:${run1.runId}` });
    expect(audit.details).toMatchObject({ operator: 'Synthetic Operator', approvalReference: 'CHG-A3-RB-1', accountsDeleted: 1 });
    // Back to the pre-backfill state: verify reports the gaps a fresh backfill closes (no integrity failures).
    const after = await verifyAccountBackfill(t.prisma as unknown as PrismaClient);
    expect(after.ok).toBe(false);
    expect(after.failures).toEqual(['2 portfolio(s) neither linked nor quarantined', '1 eligible individual investor(s) without an account or quarantine record']);

    // A fresh backfill works again; once a governance request targets one of its accounts, rollback refuses.
    const run2 = await backfill();
    expect(run2.accountsCreated.INDIVIDUAL).toBe(1);
    expect((await verifyAccountBackfill(t.prisma as unknown as PrismaClient)).ok).toBe(true);
    const a = await accountOf(i1.userId);
    const amend = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_AMEND', 'investment_account', a.id, a.version, `accounts/${a.id}/change-requests`, {
      change: 'UPDATE',
      displayName: 'Synthetic Savings',
      reason: 'Investor asked for a friendlier name (ticket T-14).',
    });
    expect(amend.status).toBe(202);
    const refused = rollback({ ...ok, run_id: run2.runId });
    expect(refused.status).toBe(3);
    expect(refused.stderr).toMatch(/approval request\(s\) target accounts or quarantine records of the run/);
    expect(await t.prisma.investmentAccount.count({ where: { backfillRunId: run2.runId } })).toBe(1);
    expect((await t.prisma.portfolio.findUniqueOrThrow({ where: { id: p1 } })).investmentAccountId).toBe(a.id);
  });
});

describe('Admin A3 — feature flag off', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  beforeAll(async () => {
    t = await createAdminTestApp(makeAdminEnv(), { ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1' });
    c = new SignedAdminClient(t);
  });
  beforeEach(async () => {
    await cleanAdminTables(t.prisma);
    t.redis.store.clear();
  });
  afterAll(async () => {
    await cleanAdminTables(t.prisma);
    await t.app.close();
  });

  it('IA-13 every A3 route answers 503 (after authentication), and capabilities say UNAVAILABLE', async () => {
    await approveRoleDefinitionForTest(t.prisma, 'OPERATIONS', { now: t.clock.now() });
    const ops = await seedActiveStaff(t, 'flag.ops@synthetic.test', ['OPERATIONS']);
    const l = await loginStaff(t, c, ops);
    const v = new SchemaValidator(loadOpenApiJson('ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.json'));
    for (const [path, docPath] of [['investors', '/investors'], [`accounts/${randomUUID()}`, '/accounts/{accountId}'], ['portfolios', '/portfolios'], ['account-quarantine', '/account-quarantine']]) {
      const r = await c.send('GET', `${API}/${path}`, l);
      expect([path, r.status, r.body.error?.code]).toEqual([path, 503, 'FEATURE_UNAVAILABLE']);
      expect(v.validate(v.responseSchema('GET', docPath, 503), r.body)).toEqual([]); // P1-4: 503 envelope as documented
    }
    const caps = await c.send('GET', `${API}/governance/capabilities`, l);
    expect(caps.body.data.actions.ACCOUNT_ACTIVATE).toMatchObject({ request: false, feature: 'UNAVAILABLE' });
    const anon = await c.send('GET', `${API}/investors`, {});
    expect([401, 404]).toContain(anon.status);
  });
});
