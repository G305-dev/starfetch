import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { A4A5_THREE_PERSON_ACTIONS } from '../src/modules/admin/a4a5/a4a5.constants';
import { utcDate } from '../src/modules/admin/a4a5/a4a5-common';
import { termInterest } from '../src/modules/admin/a4a5/a4a5.handler';
import { addDays } from '../src/modules/admin/a4a5/a4a5-interest';
import { AuthzEvidenceService } from '../src/modules/admin/authz/authz-evidence.service';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { runAccountBackfill } from '../src/modules/admin/investor-accounts/account-backfill';
import { A3_BANK_SOURCE, BankSourceOwner, BankSourcePort, BankSourceResult } from '../src/modules/admin/investor-accounts/bank-source.reader';
import { assertDestructiveTestDatabaseAllowed } from './utils/e2e-db-guard';
import { loadOpenApiJson, SchemaValidator } from './utils/openapi-validate';
import { cleanDatabase } from './utils/test-app';
import {
  AdminTestApp,
  approveRoleDefinitionForTest,
  cleanAdminTables,
  createAdminTestApp,
  loginStaff,
  makeAdminEnv,
  SeededStaff,
  sideClient,
  seedActiveStaff,
  SignedAdminClient,
  testSealer,
  totpNow,
} from './utils/admin-test-kit';
import { a6a7Results, documentedA6A7Ops, instrumentA6A7 } from './utils/a6a7-contract';

/**
 * Phase A4/A5 — products, investments, deposits / withdrawals, the posted ledger, statements, reconciliation and
 * adjustments [REAL-PG]. Every money effect is a maker-checker approval executed under the database custody guards.
 * Synthetic investors, a synthetic bank-details source, synthetic policies (ADMIN_A4A5_POLICY_MODE=synthetic-test-only)
 * and a synthetic reference-digest key only.
 */
const API = '/api/v1/admin';
const A = `${API}/auth`;
const PASSWORD = 'a perfectly valid passphrase';
const SECRET_FIELDS = /passwordHash|tokenHash|authzEvidence|accountNumber"|idempotencyKey|requestDigest|makerSessionId|checkerSessionId|referenceDigest|settlementReferenceDigest|checkValue/;
const REF_KEY = Buffer.from('starfetch-synthetic-ledger-reference-key-01', 'utf8');
const A4A5_ENV = {
  ADMIN_STAFF_GOVERNANCE_ENABLED: 'approved-v1',
  ADMIN_INVESTOR_ACCOUNTS_ENABLED: 'approved-v1',
  ADMIN_PRODUCTS_INVESTMENTS_ENABLED: 'approved-v1',
  ADMIN_FINANCIAL_LEDGER_ENABLED: 'approved-v1',
  ADMIN_A4A5_POLICY_MODE: 'synthetic-test-only',
  ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID: 'ref-test-1',
  ADMIN_LEDGER_REFERENCE_DIGEST_KEY: REF_KEY.toString('base64url'),
};

type Live = { session: string; csrf: string };

/** Integration seed mode: SF_INTEGRATION_SEED=1 runs FL-SEED with the integration secrets (see the integration guide). */
const SEED = process.env.SF_INTEGRATION_SEED === '1';
/** Seed mode: the app uses the integration environment's BFF / MFA keys so that the real server accepts the seeded staff. */
function seedAdminEnv() {
  const e = makeAdminEnv();
  if (!SEED) return e;
  const bff = Buffer.from(process.env.SF_INTEGRATION_BFF_KEY_B64URL ?? '', 'base64url');
  const mfa = Buffer.from(process.env.SF_INTEGRATION_MFA_KEY_B64URL ?? '', 'base64url');
  if (bff.length !== 32 || mfa.length !== 32) throw new Error('SF_INTEGRATION_BFF_KEY_B64URL / SF_INTEGRATION_MFA_KEY_B64URL must be 32-byte base64url keys');
  return { ...e, hmacKey: bff, mfaKey: mfa, env: { ...e.env, ADMIN_BFF_HMAC_KEYS_JSON: JSON.stringify({ [e.hmacKeyId]: bff.toString('base64url') }), ADMIN_MFA_ENCRYPTION_KEYS_JSON: JSON.stringify({ current: 'mfa-test-1', keys: { 'mfa-test-1': mfa.toString('base64url') } }) } };
}

/**
 * Strict response validation (every exercised A4/A5 operation and status): each response of an A4/A5 route sent through
 * an instrumented client is validated against ADMIN_A4_A5_OPENAPI.json (every returned field documented). FL-12 asserts
 * the collected results and the coverage.
 */
const OPENAPI = new SchemaValidator(loadOpenApiJson('ADMIN_A4_A5_OPENAPI.json'));
const PARAM_OF: Record<string, string> = { products: 'productId', investments: 'investmentId', maturities: 'maturityId', transactions: 'transactionId', ledger: 'journalId', statements: 'statementId', reconciliation: 'itemId', 'interest-periods': 'periodId', 'money-flow-verifications': 'approvalRequestId', 'remittance-batches': 'batchId', 'balance-contract': 'accountId' };
const A4A5_ROUTE = /^\/(products|investments|maturities|transactions|interest-periods|money-flow-verifications|governance\/capabilities|finance\/(summary|ledger|statements|reconciliation|adjustment-requests|release-policy|wht|opening-state|balance-contract))(\/|$)/;
const validated: Array<{ op: string; status: number; errors: string[] }> = [];
function docPathOf(path: string): string | null {
  const rel = path.replace(/\?.*$/, '').slice(API.length);
  if (!A4A5_ROUTE.test(rel)) return null;
  const seg = rel.split('/');
  return seg.map((x, i) => (/^[0-9a-f-]{36}$/i.test(x) ? `{${PARAM_OF[seg[i - 1]] ?? 'id'}}` : x)).join('/');
}
function instrument(client: SignedAdminClient): SignedAdminClient {
  const send = client.send.bind(client);
  client.send = (method, path, o) => {
    const r = send(method, path, o);
    const doc = docPathOf(path);
    if (!doc) return r;
    const then = r.then.bind(r);
    r.then = ((ok: (v: request.Response) => unknown, ko?: (e: unknown) => unknown) =>
      then((res: request.Response) => {
        let errors: string[];
        try {
          errors = OPENAPI.validate(OPENAPI.responseSchema(method, doc, res.status), res.body);
        } catch (e) {
          errors = [`undocumented: ${String((e as Error).message)}`];
        }
        validated.push({ op: `${method} ${doc}`, status: res.status, errors });
        return res;
      }).then(ok, ko)) as typeof r.then;
    return r;
  };
  return client;
}

/** Synthetic bank-details source backed by the real KYC row identity (as in the A3 suite). */
class DbBackedBankSource implements BankSourcePort {
  readonly details = new Map<string, { bankName: string; last4: string }>();
  constructor(private readonly db: () => AdminTestApp['prisma']) {}
  async set(userId: string, bankName: string, last4: string) {
    this.details.set(userId, { bankName, last4 });
    await kycFixture(this.db(), userId, `UPDATE "individual_kyc_profiles" SET "version" = "version" + 1 WHERE "investorUserId" = $1::uuid`);
  }
  async read(owner: BankSourceOwner): Promise<BankSourceResult> {
    if (owner.kind !== 'INDIVIDUAL' || !owner.userId) return { state: 'UNAVAILABLE', reason: 'JOINT_BANK_SOURCE_NOT_SUPPORTED' };
    const row = await this.db().individualKycProfile.findUnique({ where: { investorUserId: owner.userId }, select: { id: true, version: true, status: true } });
    if (!row) return { state: 'MISSING' };
    if (row.status !== 'APPROVED') return { state: 'NOT_APPROVED' };
    const d = this.details.get(owner.userId);
    if (!d) return { state: 'MISSING' };
    return { state: 'OK', snapshot: { source: 'INDIVIDUAL_KYC', sourceRecordId: row.id, sourceVersion: row.version, bankName: d.bankName, last4: d.last4 } };
  }
}

/** Synthetic KYC fixture write (no KYC approval workflow exists for tests): one identity-checked transaction. */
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

describe('Admin A4/A5 products, investments and the financial ledger (FL-01 …)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  const bank = new DbBackedBankSource(() => t.prisma);
  let n = 0;
  const email = (p = 'fl') => `${p}${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;
  const THREE_PERSON = new Set<string>(A4A5_THREE_PERSON_ACTIONS);
  const FL26_ACTIONS: readonly string[] = A4A5_THREE_PERSON_ACTIONS.filter((a) => !a.startsWith('WHT_REMITTANCE_'));
  /** FINANCE members + live sessions available as independent verifiers (kept current by team / later / reboot). */
  let pool: { f: SeededStaff[]; fl: Live[] } = { f: [], fl: [] };

  beforeAll(async () => {
    t = await createAdminTestApp(seedAdminEnv(), A4A5_ENV, [{ provide: A3_BANK_SOURCE, useValue: bank }]);
    c = instrument(instrumentA6A7(new SignedAdminClient(t)));
  });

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
    await cleanAdminTables(t.prisma); // A4/A5 and A3 rows reference approvals, staff and users (RESTRICT): emptied first
    await cleanKyc();
    await cleanDatabase(t.prisma);
  }

  beforeEach(async () => {
    await cleanAll();
    t.redis.store.clear();
    bank.details.clear();
  });
  afterAll(async () => {
    if (!SEED) await cleanAll(); // the integration seed keeps its synthetic data
    await t.app.close();
  });

  // ── Fixtures ───────────────────────────────────────────────────────────

  /**
   * A3 team (two OPERATIONS, one COMPLIANCE), four FINANCE members holding every A4/A5 permission (the engine and the
   * handler enforce maker ≠ checker and the independent-actor rules, not the role split) and a MARKETING member (none).
   */
  async function team() {
    const a4a5 = (await t.prisma.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM "staff_permissions" WHERE "key" ~ '^(products|investments|maturities|transactions|finance|money-flows)[.]'`).map((r) => r.key);
    for (const r of ['OPERATIONS', 'COMPLIANCE', 'MARKETING']) await approveRoleDefinitionForTest(t.prisma, r, { now: t.clock.now() });
    await approveRoleDefinitionForTest(t.prisma, 'FINANCE', { now: t.clock.now(), permissions: [...new Set(['investors.read', 'approvals.read', ...a4a5])] });
    const ops1 = await seedActiveStaff(t, email('ops'), ['OPERATIONS']);
    const ops2 = await seedActiveStaff(t, email('ops'), ['OPERATIONS']);
    const comp = await seedActiveStaff(t, email('comp'), ['COMPLIANCE']);
    const mkt = await seedActiveStaff(t, email('mkt'), ['MARKETING']);
    const f: SeededStaff[] = [];
    for (let i = 0; i < 4; i += 1) f.push(await seedActiveStaff(t, email('fin'), ['FINANCE']));
    const fl: Live[] = [];
    for (const s of f) fl.push(await loginStaff(t, c, s));
    pool = { f, fl };
    return { ops1, ops2, comp, mkt, f, fl, l1: await loginStaff(t, c, ops1), l2: await loginStaff(t, c, ops2), lc: await loginStaff(t, c, comp), lm: await loginStaff(t, c, mkt) };
  }
  type Team = Awaited<ReturnType<typeof team>>;

  async function verifiedInvestor(mail = email('inv')) {
    const reg = await request(t.server).post('/api/v1/auth/register').send({ firstName: 'Synthetic', lastName: 'Investor', email: mail, password: PASSWORD }).expect(201);
    await request(t.server).post('/api/v1/auth/email/verify').send({ verificationId: reg.body.data.verificationId, code: t.mailer.latestFor(mail)!.code }).expect(200);
    const login = await request(t.server).post('/api/v1/auth/login').send({ email: mail, password: PASSWORD }).expect(200);
    const userId = login.body.data.user.id as string;
    await t.prisma.user.update({ where: { id: userId }, data: { primaryAccountType: 'INDIVIDUAL' } });
    return { userId, email: mail, token: login.body.data.accessToken as string };
  }

  async function approveKyc(userId: string) {
    await kycFixture(t.prisma, userId, `UPDATE "individual_kyc_profiles" SET "status" = 'APPROVED', "version" = "version" + 1, "submittedAt" = now(), "approvedAt" = now() WHERE "investorUserId" = $1::uuid`);
  }

  const backfill = () => runAccountBackfill(t.prisma as unknown as PrismaClient, { changeReference: 'CHG-A45-BACKFILL', operator: 'Synthetic Operator', dryRun: false, sealer: testSealer });
  const accountOf = (userId: string) => t.prisma.investmentAccount.findUniqueOrThrow({ where: { ownerUserId: userId } });

  async function stepUp(live: Live, s: SeededStaff, operation: string, targetType: string, targetId: string, targetVersion: number, body: unknown) {
    // This suite exercises financial flows, not the A1 limiter (covered by the A1 suites): every step-up starts with fresh
    // rate-limit windows (the fake Redis store only holds limiter counters), so the three-person flows never hit 10 / hour.
    t.redis.store.clear();
    const st = await c.send('POST', `${API}/governance/step-up`, { ...live, body: { operation, targetType, targetId, targetVersion, payloadHash: sha256Hex(JSON.stringify(body)) } });
    expect([st.status, st.body.error?.code]).toEqual([200, undefined]);
    t.clock.nextTotpStep();
    const v = await c.send('POST', `${A}/step-up/verify`, { ...live, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } }).expect(200);
    return v.body.data.stepUpToken as string;
  }

  async function makerRequest(live: Live, s: SeededStaff, action: string, targetType: string, targetId: string, version: number, path: string, body: Record<string, unknown>, opts: { idem?: string; ifMatch?: string | null } = {}) {
    const token = await stepUp(live, s, `governance.request.${action}`, targetType, targetId, version, body);
    return c.send('POST', `${API}/${path}`, { ...live, body, stepUp: token, idempotencyKey: opts.idem ?? key(), ...(opts.ifMatch === null ? {} : { ifMatch: opts.ifMatch ?? `"${version}"` }) });
  }

  /**
   * 0.5.0 (DEC-2 #6 design direction, POL-27): POST /money-flow-verifications by `s` for request `id` (step-up bound to the
   * request id + version + body; `hash` overrides the echoed requestPayloadHash).
   */
  async function verifyRequest(live: Live, s: SeededStaff, id: string, o: { hash?: string; idem?: string } = {}) {
    const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    const body = { approvalRequestId: id, requestPayloadHash: o.hash ?? r.payloadHash, reason: 'Figures, evidence and quote independently re-checked.' };
    const token = await stepUp(live, s, 'finance.money-flow.verify', 'admin_approval_request', id, r.version, body);
    return c.send('POST', `${API}/money-flow-verifications`, { ...live, body, stepUp: token, idempotencyKey: o.idem ?? key() });
  }

  /**
   * Approve / reject. For a three-person money-flow action an APPROVE is preceded (unless `verify: false`) by the
   * independent verification of a third FINANCE member — neither the maker nor this approver.
   */
  async function decide(live: Live, s: SeededStaff, id: string, decision: 'approve' | 'reject' = 'approve', body: Record<string, unknown> = { reason: 'Checked against the source documents.' }, o: { verify?: boolean } = {}) {
    let r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    if (decision === 'approve' && o.verify !== false && THREE_PERSON.has(r.action) && r.status === 'PENDING' && !(await t.prisma.moneyFlowVerification.findUnique({ where: { approvalRequestId: id } }))) {
      const i = pool.f.map((_, k) => pool.f.length - 1 - k).find((k) => pool.f[k].staffId !== r.makerStaffId && pool.f[k].staffId !== s.staffId)!;
      const v = await verifyRequest(pool.fl[i], pool.f[i], id);
      // (Two approvers racing (FL-16) both try to verify first: exactly one verification is recorded.)
      if (!(v.status === 409 && v.body.error?.code === 'VERIFICATION_ALREADY_RECORDED')) expect([v.status, v.body.error?.code, v.body.error?.context]).toEqual([201, undefined, undefined]);
      r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    }
    const token = await stepUp(live, s, `governance.${decision}`, 'admin_approval_request', id, r.version, body);
    return c.send('POST', `${API}/approvals/${id}/${decision}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${r.version}"` });
  }

  /** Bank VERIFIED + KYC approved + activation approved → ACTIVE A3 account (the A3 flows, unchanged). */
  async function activeAccount(tm: Team, userId: string) {
    const a = await accountOf(userId);
    await approveKyc(userId);
    await bank.set(userId, 'Synthetic Bank Plc', '1234');
    const req = await makerRequest(tm.l1, tm.ops1, 'BANK_DETAILS_CHANGE', 'investment_account', a.id, a.version, `accounts/${a.id}/bank-details/change-requests`, { reason: 'Investor bank details captured at onboarding.' });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, req.body.data.id)).status).toBe(200);
    const rec = await t.prisma.bankAccountRecord.findFirstOrThrow({ where: { investmentAccountId: a.id, status: 'PENDING_VERIFICATION' } });
    const vb = { decision: 'VERIFIED', method: 'MANUAL_BANK_STATEMENT', reference: 'DOC-STATEMENT-2026-10' };
    const token = await stepUp(tm.l2, tm.ops2, 'accounts.bank-details.verify', 'bank_account_record', rec.id, rec.version, vb);
    const v = await c.send('POST', `${API}/bank-details/${rec.id}/verification`, { ...tm.l2, body: vb, stepUp: token, idempotencyKey: key(), ifMatch: `"${rec.version}"` });
    expect([v.status, v.body.error?.code]).toEqual([200, undefined]);
    const ver = (await accountOf(userId)).version;
    const act = await makerRequest(tm.l1, tm.ops1, 'ACCOUNT_ACTIVATE', 'investment_account', a.id, ver, `accounts/${a.id}/activation-requests`, { reason: 'Onboarding complete per checklist.' });
    expect([act.status, act.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, act.body.data.id)).status).toBe(200);
    expect((await accountOf(userId)).status).toBe('ACTIVE');
    return a.id;
  }

  /** One investor with an ACTIVE account and a linked (empty) legacy portfolio. */
  async function investorWithAccount(tm: Team) {
    const inv = await verifiedInvestor();
    await t.prisma.portfolio.create({ data: { userId: inv.userId } });
    await backfill();
    const accountId = await activeAccount(tm, inv.userId);
    return { ...inv, accountId };
  }

  const TERMS = {
    currency: 'NGN',
    minAmountMinor: '10000000',
    maxAmountMinor: '500000000',
    tenorDays: 90,
    annualRateBps: 1200,
    calculationPolicyCode: 'SYNTHETIC_SIMPLE_ACT365_FLOOR',
    eligibility: ['INDIVIDUAL'],
    termsReference: 'TS-SYN-2026-001',
  };

  /** Maker request through the A4/A5 change-requests route, then the checker's approval. */
  async function approved(tm: Team, maker: number, checker: number, action: string, targetType: string, targetId: string, version: number, path: string, body: Record<string, unknown>) {
    const r = await makerRequest(tm.fl[maker], tm.f[maker], action, targetType, targetId, version, path, { action, ...body });
    expect([r.status, r.body.error?.code, r.body.error?.context]).toEqual([202, undefined, undefined]);
    const d = await decide(tm.fl[checker], tm.f[checker], r.body.data.id);
    expect([d.status, d.body.error?.code, d.body.error?.context]).toEqual([200, undefined, undefined]);
    return r.body.data.id as string;
  }

  async function publishedProduct(tm: Team, terms: Record<string, unknown> = TERMS) {
    const cr = await c.send('POST', `${API}/products`, { ...tm.fl[0], body: { name: 'Synthetic Fixed Note 90', solutionCode: 'FIXED_NOTE', terms }, idempotencyKey: key() });
    expect([cr.status, cr.body.error?.code, cr.body.error?.context]).toEqual([201, undefined, undefined]);
    const id = cr.body.data.productId as string;
    const tv = cr.body.data.terms.draft.productTermVersionId as string;
    const p = await t.prisma.product.findUniqueOrThrow({ where: { id } });
    await approved(tm, 0, 1, 'PRODUCT_APPROVE', 'product', id, p.version, `products/${id}/change-requests`, { reason: 'Terms checked against the term sheet.', productTermVersionId: tv });
    const p2 = await t.prisma.product.findUniqueOrThrow({ where: { id } });
    await approved(tm, 0, 1, 'PRODUCT_PUBLISH', 'product', id, p2.version, `products/${id}/change-requests`, { reason: 'Approved for distribution.', productTermVersionId: tv });
    expect((await t.prisma.product.findUniqueOrThrow({ where: { id } })).status).toBe('PUBLISHED');
    return { productId: id, termId: tv };
  }

  const txVersion = async (id: string) => (await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id } })).version;
  const invVersion = async (id: string) => (await t.prisma.investment.findUniqueOrThrow({ where: { id } })).version;

  /** DEPOSIT: prepared by f0, approved by f1, settlement requested by f0 and verified by f2 → POSTED. */
  async function postedDeposit(tm: Team, accountId: string, amountMinor: string, reference: string) {
    const cr = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId, type: 'DEPOSIT', amountMinor, currency: 'NGN' }, idempotencyKey: key() });
    expect([cr.status, cr.body.error?.code, cr.body.error?.context]).toEqual([201, undefined, undefined]);
    const id = cr.body.data.transactionId as string;
    await approved(tm, 0, 1, 'TRANSACTION_APPROVE', 'financial_transaction', id, await txVersion(id), `transactions/${id}/change-requests`, { reason: 'Deposit instruction checked.' });
    const evidence = { method: 'MANUAL_BANK_STATEMENT', settlementReference: reference, valueDate: '2026-11-26', amountMinor, currency: 'NGN', evidenceReference: 'EVD-SYN-0001', counterpartyMatchesVerifiedBankRecord: true };
    await approved(tm, 0, 2, 'TRANSACTION_SETTLE', 'financial_transaction', id, await txVersion(id), `transactions/${id}/change-requests`, { reason: 'Funds seen on the bank statement.', outcome: 'SETTLED', evidence });
    expect((await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id } })).status).toBe('POSTED');
    return id;
  }

  async function ledgerBalanced() {
    const rows = await t.prisma.$queryRaw<Array<{ unbalanced: bigint }>>`
      SELECT count(*)::bigint AS unbalanced FROM (
        SELECT "journalId" FROM "ledger_entries" GROUP BY "journalId"
        HAVING sum(CASE WHEN "direction" = 'DEBIT' THEN "amountMinor" ELSE 0 END) <> sum(CASE WHEN "direction" = 'CREDIT' THEN "amountMinor" ELSE 0 END)) x`;
    return Number(rows[0].unbalanced) === 0;
  }

  // ── Products ────────────────────────────────────────────────────────────

  /** Re-boots the app (same admin keys, staff MFA secrets and DB) with other A4/A5 env overrides; the clock continues. */
  async function reboot(tm: { f: SeededStaff[] }, env: Record<string, string | undefined>): Promise<Live[]> {
    const at = t.clock.now().getTime();
    const adminEnv = t.adminEnv;
    await t.app.close();
    t = await createAdminTestApp(adminEnv, { ...A4A5_ENV, ...env }, [{ provide: A3_BANK_SOURCE, useValue: bank }]);
    t.clock.set(at + 60_000);
    c = instrument(instrumentA6A7(new SignedAdminClient(t)));
    const fl: Live[] = [];
    for (const s of tm.f) fl.push(await loginStaff(t, c, s));
    pool = { f: tm.f, fl };
    return fl;
  }

  it('FL-01 products: draft (201, idempotent replay), PATCH draft, maker-checker approve + publish, immutable approved terms, RBAC deny-by-default', async () => {
    const tm = await team();
    const idem = key();
    const body = { name: 'Synthetic Fixed Note', solutionCode: 'FIXED_NOTE', terms: TERMS };
    const cr = await c.send('POST', `${API}/products`, { ...tm.fl[0], body, idempotencyKey: idem });
    expect([cr.status, cr.body.error?.code, cr.body.error?.context]).toEqual([201, undefined, undefined]);
    const id = cr.body.data.productId as string;
    expect(cr.body.data).toMatchObject({ status: 'DRAFT', version: expect.any(Number), terms: { draft: { version: 1, status: 'DRAFT', calculationPolicyStatus: 'SYNTHETIC_TEST_ONLY' } } });
    const replay = await c.send('POST', `${API}/products`, { ...tm.fl[0], body, idempotencyKey: idem });
    expect([replay.status, replay.body.data?.productId]).toEqual([201, id]);
    expect(await t.prisma.product.count()).toBe(1);
    // A closed body: unknown fields are refused.
    expect((await c.send('POST', `${API}/products`, { ...tm.fl[0], body: { ...body, rate: 5 }, idempotencyKey: key() })).status).toBe(400);

    const p = await t.prisma.product.findUniqueOrThrow({ where: { id } });
    const patch = await c.send('PATCH', `${API}/products/${id}/draft`, { ...tm.fl[0], body: { name: 'Synthetic Fixed Note 90' }, idempotencyKey: key(), ifMatch: `"${p.version}"` });
    expect([patch.status, patch.body.error?.code, patch.body.error?.context]).toEqual([200, undefined, undefined]);
    expect(patch.body.data.name).toBe('Synthetic Fixed Note 90');

    const p2 = await t.prisma.product.findUniqueOrThrow({ where: { id } });
    const tv = cr.body.data.terms.draft.productTermVersionId as string;
    const req = await makerRequest(tm.fl[0], tm.f[0], 'PRODUCT_APPROVE', 'product', id, p2.version, `products/${id}/change-requests`, { action: 'PRODUCT_APPROVE', reason: 'Terms checked against the term sheet.', productTermVersionId: tv });
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    // The maker cannot approve their own request: not even a step-up for the decision is issued.
    const r0 = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: req.body.data.id } });
    const reason = { reason: 'Checked against the source documents.' };
    const self = await c.send('POST', `${API}/governance/step-up`, { ...tm.fl[0], body: { operation: 'governance.approve', targetType: 'admin_approval_request', targetId: r0.id, targetVersion: r0.version, payloadHash: sha256Hex(JSON.stringify(reason)) } });
    expect(self.status).toBe(403);
    expect((await decide(tm.fl[1], tm.f[1], req.body.data.id)).status).toBe(200);
    const term = await t.prisma.productTermVersion.findUniqueOrThrow({ where: { id: tv } });
    expect(term.status).toBe('APPROVED');
    // Approved terms are immutable, even for the owner credential.
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "product_term_versions" SET "annualRateBps" = 9999 WHERE "id" = $1::uuid`, tv)).rejects.toThrow();

    const det = await c.send('GET', `${API}/products/${id}`, tm.fl[2]);
    expect(det.status).toBe(200);
    expect(det.body.data.status).toBe('APPROVED');
    expect(det.body.data.availableActions.PRODUCT_PUBLISH.state).toBe('AVAILABLE');
    expect(JSON.stringify(det.body)).not.toMatch(SECRET_FIELDS);
    const list = await c.send('GET', `${API}/products?page=1&pageSize=10`, tm.fl[2]);
    expect([list.status, list.body.data.items.length]).toEqual([200, 1]);
    expect((await c.send('GET', `${API}/products?sort=x`, tm.fl[2])).status).toBe(400);

    // MARKETING reads products (baseline) but holds no products.draft, investments.read or transactions.read → 403.
    expect((await c.send('GET', `${API}/products`, tm.lm)).status).toBe(200);
    expect((await c.send('GET', `${API}/investments`, tm.lm)).status).toBe(403);
    expect((await c.send('GET', `${API}/transactions`, tm.lm)).status).toBe(403);
    expect((await c.send('POST', `${API}/products`, { ...tm.lm, body, idempotencyKey: key() })).status).toBe(403);
  });

  // ── The money path ──────────────────────────────────────────────────────

  it('FL-02 deposit → funding → booking: balanced journals, reservation consumed, maturity scheduled, investor projection (D-15), independence enforced', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm);
    const depId = await postedDeposit(tm, inv.accountId, '50000000', 'NIP-SYN-000000000001');
    expect(await ledgerBalanced()).toBe(true);

    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: inv.accountId, productId, productTermVersionId: termId, requestedAmountMinor: '20000000', currency: 'NGN' }, idempotencyKey: key() });
    expect([cr.status, cr.body.error?.code, cr.body.error?.context]).toEqual([201, undefined, undefined]);
    const invId = cr.body.data.investmentId as string;
    await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Suitability and terms checked.' });
    await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Available cash verified.' });
    expect((await t.prisma.ledgerReservation.findFirstOrThrow({ where: { sourceId: invId } })).status).toBe('ACTIVE');

    // The funding verifier cannot also book (INDEPENDENT_ACTOR_REQUIRED).
    const bookReq = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_BOOK', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { action: 'INVESTMENT_BOOK', reason: 'Book the funded investment.' });
    expect([bookReq.status, bookReq.body.error?.code]).toEqual([202, undefined]);
    const notIndependent = await decide(tm.fl[2], tm.f[2], bookReq.body.data.id);
    expect([notIndependent.status, notIndependent.body.error?.code]).toEqual([403, 'INDEPENDENT_ACTOR_REQUIRED']);
    const ok = await decide(tm.fl[3], tm.f[3], bookReq.body.data.id);
    expect([ok.status, ok.body.error?.code, ok.body.error?.context]).toEqual([200, undefined, undefined]);

    const i = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    expect(i.status).toBe('BOOKED');
    expect((await t.prisma.ledgerReservation.findFirstOrThrow({ where: { sourceId: invId } })).status).toBe('CONSUMED');
    expect(await t.prisma.investmentMaturity.count({ where: { investmentId: invId, status: 'SCHEDULED' } })).toBe(1);
    expect(await ledgerBalanced()).toBe(true);

    const det = await c.send('GET', `${API}/investments/${invId}`, tm.fl[1]);
    expect(det.status).toBe(200);
    expect(det.body.data).toMatchObject({ status: 'BOOKED', booking: { journalId: expect.any(String) }, maturity: { status: 'SCHEDULED' } });
    expect(JSON.stringify(det.body)).not.toMatch(SECRET_FIELDS);
    const sum = await c.send('GET', `${API}/finance/summary`, tm.fl[1]);
    expect([sum.status, sum.body.error?.code]).toEqual([200, undefined]);
    expect(JSON.stringify(sum.body)).not.toMatch(SECRET_FIELDS);

    // D-15: the investor sees the booked investment and the posted deposit at read time; legacy contracts unchanged.
    const pf = await request(t.server).get('/api/v1/me/portfolio').set('Authorization', `Bearer ${inv.token}`);
    expect(pf.status).toBe(200);
    expect(pf.body.data).toMatchObject({ currency: 'NGN', totalValueMinor: 20000000, holdingCount: 1, totalReturnMinor: null });
    expect(pf.body.data.holdings[0]).toMatchObject({ id: invId, instrumentLabel: 'Synthetic Fixed Note 90', quantity: null, valueMinor: 20000000, isDemo: false });
    const txs = await request(t.server).get('/api/v1/me/transactions?page=1&pageSize=5').set('Authorization', `Bearer ${inv.token}`);
    expect(txs.status).toBe(200);
    expect(txs.body.meta.total).toBe(1);
    expect(txs.body.data[0]).toMatchObject({ id: depId, type: 'DEPOSIT', status: 'POSTED', amountMinor: 50000000, currency: 'NGN' });
  });

  // ── Withdrawals, failed settlement, reversal, duplicate references ──────

  it('FL-03 withdrawal reserves on approval and FAILED releases it (no journal); reversal posts one mirror journal once; a reused settlement reference is refused', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const depId = await postedDeposit(tm, inv.accountId, '30000000', 'NIP-SYN-000000000003');

    const w = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId: inv.accountId, type: 'WITHDRAWAL', amountMinor: '10000000', currency: 'NGN' }, idempotencyKey: key() });
    expect([w.status, w.body.error?.code, w.body.error?.context]).toEqual([201, undefined, undefined]);
    const wId = w.body.data.transactionId as string;
    await approved(tm, 0, 1, 'TRANSACTION_APPROVE', 'financial_transaction', wId, await txVersion(wId), `transactions/${wId}/change-requests`, { reason: 'Payout instruction checked.' });
    const wRow = await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id: wId } });
    expect(wRow.status).toBe('AWAITING_SETTLEMENT');
    expect(wRow.payoutBankRecordId).not.toBeNull();
    expect((await t.prisma.ledgerReservation.findFirstOrThrow({ where: { sourceId: wId } })).status).toBe('ACTIVE');
    const journalsBefore = await t.prisma.ledgerJournal.count();
    await approved(tm, 0, 2, 'TRANSACTION_SETTLE', 'financial_transaction', wId, await txVersion(wId), `transactions/${wId}/change-requests`, {
      reason: 'The bank returned the payout.',
      outcome: 'FAILED',
      failureCode: 'NOT_RECEIVED',
      evidenceReference: 'EVD-SYN-FAIL-01',
    });
    expect((await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id: wId } })).status).toBe('FAILED');
    expect((await t.prisma.ledgerReservation.findFirstOrThrow({ where: { sourceId: wId } })).status).toBe('RELEASED');
    expect(await t.prisma.ledgerJournal.count()).toBe(journalsBefore);

    // A second deposit cannot be settled with a reference already recorded (keyed digest, D-20).
    const d2 = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId: inv.accountId, type: 'DEPOSIT', amountMinor: '30000000', currency: 'NGN' }, idempotencyKey: key() });
    const d2Id = d2.body.data.transactionId as string;
    await approved(tm, 0, 1, 'TRANSACTION_APPROVE', 'financial_transaction', d2Id, await txVersion(d2Id), `transactions/${d2Id}/change-requests`, { reason: 'Deposit instruction checked.' });
    const evidence = { method: 'MANUAL_BANK_STATEMENT', settlementReference: 'NIP-SYN-000000000003', valueDate: '2026-11-26', amountMinor: '30000000', currency: 'NGN', evidenceReference: 'EVD-SYN-0002', counterpartyMatchesVerifiedBankRecord: true };
    const dup = await makerRequest(tm.fl[0], tm.f[0], 'TRANSACTION_SETTLE', 'financial_transaction', d2Id, await txVersion(d2Id), `transactions/${d2Id}/change-requests`, { action: 'TRANSACTION_SETTLE', reason: 'Funds seen on the bank statement.', outcome: 'SETTLED', evidence });
    expect([dup.status, dup.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    expect(dup.body.error.context.blockers).toContain('DUPLICATE_SETTLEMENT_REFERENCE');
    expect(JSON.stringify(dup.body)).not.toContain('NIP-SYN-000000000003');

    // Reversal of the posted deposit: one mirror journal, then never again.
    await approved(tm, 0, 1, 'TRANSACTION_REVERSE', 'financial_transaction', depId, await txVersion(depId), `transactions/${depId}/change-requests`, { reason: 'Posted against the wrong investor.', reasonCode: 'SETTLEMENT_ERROR' });
    const dep = await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id: depId } });
    expect(dep.status).toBe('REVERSED');
    expect(await t.prisma.ledgerJournal.count({ where: { reversalOfJournalId: dep.journalId } })).toBe(1);
    expect(await ledgerBalanced()).toBe(true);
    const again = await makerRequest(tm.fl[0], tm.f[0], 'TRANSACTION_REVERSE', 'financial_transaction', depId, dep.version, `transactions/${depId}/change-requests`, { action: 'TRANSACTION_REVERSE', reason: 'Posted against the wrong investor.', reasonCode: 'SETTLEMENT_ERROR' });
    expect([again.status, again.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);

    const det = await c.send('GET', `${API}/transactions/${depId}`, tm.fl[3]);
    expect(det.status).toBe(200);
    expect(det.body.data).toMatchObject({ status: 'REVERSED', reversal: { journalId: expect.any(String) } });
    expect(JSON.stringify(det.body)).not.toMatch(SECRET_FIELDS);
    expect(JSON.stringify(det.body)).not.toContain('NIP-SYN-000000000003');
    // The investor sees the deposit as REVERSED; the FAILED withdrawal and the never-settled draft are not shown.
    const txs = await request(t.server).get('/api/v1/me/transactions').set('Authorization', `Bearer ${inv.token}`);
    expect(txs.body.meta.total).toBe(1);
    expect(txs.body.data[0]).toMatchObject({ id: depId, status: 'REVERSED' });
  });

  // ── Statements and reconciliation ───────────────────────────────────────

  it('FL-04 statement import: one item per line, candidate found by keyed reference, duplicate line → EXCEPTION, idempotent replay and re-import refused; match approved by an actor independent of the importer', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const depId = await postedDeposit(tm, inv.accountId, '40000000', 'NIP-SYN-000000000004');
    const body = {
      sourceLabel: 'Synthetic Bank NGN (operating)',
      currency: 'NGN',
      periodFrom: '2026-11-25',
      periodTo: '2026-11-27',
      lines: [
        { lineNo: 1, valueDate: '2026-11-26', direction: 'CREDIT', amountMinor: '40000000', reference: 'NIP-SYN-000000000004' },
        { lineNo: 2, valueDate: '2026-11-26', direction: 'CREDIT', amountMinor: '40000000', reference: 'NIP-SYN-000000000004' },
        { lineNo: 3, valueDate: '2026-11-27', direction: 'DEBIT', amountMinor: '1500', reference: 'CHG-SYN-0001' },
      ],
    };
    const idem = key();
    const imp = await c.send('POST', `${API}/finance/statements`, { ...tm.fl[3], body, idempotencyKey: idem });
    expect([imp.status, imp.body.error?.code, imp.body.error?.context]).toEqual([201, undefined, undefined]);
    const stId = imp.body.data.statementId as string;
    const replay = await c.send('POST', `${API}/finance/statements`, { ...tm.fl[3], body, idempotencyKey: idem });
    expect([replay.status, replay.body.data?.statementId]).toEqual([201, stId]);
    const reimport = await c.send('POST', `${API}/finance/statements`, { ...tm.fl[3], body, idempotencyKey: key() });
    expect([reimport.status, reimport.body.error?.code]).toEqual([409, 'STATEMENT_ALREADY_IMPORTED']);
    expect(JSON.stringify(imp.body)).not.toMatch(SECRET_FIELDS);
    expect(JSON.stringify(imp.body)).not.toContain('NIP-SYN-000000000004');

    const lines = await t.prisma.bankStatementLine.findMany({ where: { statementId: stId }, orderBy: { lineNo: 'asc' } });
    expect(lines).toHaveLength(3);
    const items = await Promise.all(lines.map((l) => t.prisma.reconciliationItem.findUniqueOrThrow({ where: { statementLineId: l.id } })));
    expect(items.map((i) => i.status)).toEqual(['CANDIDATE', 'EXCEPTION', 'UNMATCHED']);
    expect(items[0].candidateTransactionId).toBe(depId);
    expect(items[1].mismatchReasonCode).toBe('DUPLICATE_STATEMENT_LINE');
    expect(lines[1].duplicateOfLineId).toBe(lines[0].id);

    // The importer cannot approve the match (INDEPENDENT_ACTOR_REQUIRED); another member can.
    const it0 = items[0];
    const mreq = await makerRequest(tm.fl[0], tm.f[0], 'RECONCILIATION_MATCH', 'reconciliation_item', it0.id, it0.version, `finance/reconciliation/${it0.id}/change-requests`, { action: 'RECONCILIATION_MATCH', reason: 'Line matches the posted deposit.', transactionId: depId });
    expect([mreq.status, mreq.body.error?.code, mreq.body.error?.context]).toEqual([202, undefined, undefined]);
    const byImporter = await decide(tm.fl[3], tm.f[3], mreq.body.data.id);
    expect([byImporter.status, byImporter.body.error?.code]).toEqual([403, 'INDEPENDENT_ACTOR_REQUIRED']);
    expect((await decide(tm.fl[1], tm.f[1], mreq.body.data.id)).status).toBe(200);
    expect((await t.prisma.reconciliationItem.findUniqueOrThrow({ where: { id: it0.id } })).status).toBe('MATCHED');

    const it1 = items[1];
    await approved(tm, 0, 1, 'RECONCILIATION_RESOLVE', 'reconciliation_item', it1.id, it1.version, `finance/reconciliation/${it1.id}/change-requests`, { reason: 'Duplicate line reported by the bank.', resolutionCode: 'DUPLICATE_LINE' });
    expect((await t.prisma.reconciliationItem.findUniqueOrThrow({ where: { id: it1.id } })).status).toBe('RESOLVED');

    const list = await c.send('GET', `${API}/finance/reconciliation?statementId=${stId}`, tm.fl[2]);
    expect([list.status, list.body.data.items.length]).toEqual([200, 3]);
    expect(JSON.stringify(list.body)).not.toMatch(SECRET_FIELDS);
    const st = await c.send('GET', `${API}/finance/statements/${stId}`, tm.fl[2]);
    expect(st.status).toBe(200);
    const one = await c.send('GET', `${API}/finance/reconciliation/${it0.id}`, tm.fl[2]);
    expect([one.status, one.body.data.status]).toEqual([200, 'MATCHED']);
    const sts = await c.send('GET', `${API}/finance/statements?pageSize=5`, tm.fl[2]);
    expect([sts.status, sts.body.data.items.some((x: { statementId: string }) => x.statementId === stId)]).toEqual([200, true]);
    expect(JSON.stringify([one.body, sts.body])).not.toMatch(SECRET_FIELDS);
    // Statement lines cannot be altered after import, even by the owner credential.
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "bank_statement_lines" SET "amountMinor" = 1 WHERE "statementId" = $1::uuid`, stId)).rejects.toThrow();
  });

  // ── Adjustments ─────────────────────────────────────────────────────────

  it('FL-05 adjustment: balanced 1010/2990 journal through maker-checker, currency version bumps (stale If-Match refused), investor accounts and unbalanced lines refused', async () => {
    const tm = await team();
    const lines = [
      { ledgerAccountCode: '2990', direction: 'DEBIT', amountMinor: '1500' },
      { ledgerAccountCode: '1010', direction: 'CREDIT', amountMinor: '1500' },
    ];
    const body = { currency: 'NGN', reason: 'Bank charge on the operating account.', reasonCode: 'BANK_CHARGE', evidenceReference: 'EVD-SYN-ADJ-01', lines };
    const bad = await makerRequest(tm.fl[0], tm.f[0], 'LEDGER_ADJUSTMENT', 'ledger_currency', 'NGN', 0, 'finance/adjustment-requests', { ...body, lines: [lines[0], { ...lines[1], amountMinor: '1400' }] });
    expect([bad.status, bad.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    expect(bad.body.error.context.blockers).toContain('LEDGER_UNBALANCED');
    const investor = await c.send('POST', `${API}/finance/adjustment-requests`, { ...tm.fl[0], body: { ...body, lines: [{ ...lines[0], ledgerAccountCode: '2010' }, lines[1]] }, idempotencyKey: key(), ifMatch: '"0"' });
    expect(investor.status).toBe(400);

    const r = await makerRequest(tm.fl[0], tm.f[0], 'LEDGER_ADJUSTMENT', 'ledger_currency', 'NGN', 0, 'finance/adjustment-requests', body);
    expect([r.status, r.body.error?.code, r.body.error?.context]).toEqual([202, undefined, undefined]);
    const d = await decide(tm.fl[1], tm.f[1], r.body.data.id);
    expect([d.status, d.body.error?.code, d.body.error?.context]).toEqual([200, undefined, undefined]);
    expect((await t.prisma.ledgerCurrency.findUniqueOrThrow({ where: { code: 'NGN' } })).adjustmentVersion).toBe(1);
    const j = await t.prisma.ledgerJournal.findFirstOrThrow({ where: { approvalRequestId: r.body.data.id } });
    expect(await t.prisma.ledgerEntry.count({ where: { journalId: j.id } })).toBe(2);
    expect(await ledgerBalanced()).toBe(true);
    // The currency version moved to 1: a step-up (and a request) bound to version 0 is stale.
    const stale = await c.send('POST', `${API}/governance/step-up`, { ...tm.fl[0], body: { operation: 'governance.request.LEDGER_ADJUSTMENT', targetType: 'ledger_currency', targetId: 'NGN', targetVersion: 0, payloadHash: sha256Hex(JSON.stringify(body)) } });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
    const staleReq = await c.send('POST', `${API}/finance/adjustment-requests`, { ...tm.fl[0], body, idempotencyKey: key(), ifMatch: '"0"' });
    expect(staleReq.status).toBeGreaterThanOrEqual(400);
    const led = await c.send('GET', `${API}/finance/ledger/${j.id}`, tm.fl[2]);
    expect([led.status, led.body.error?.code]).toEqual([200, undefined]);
    // Posted journals and entries are append-only.
    await expect(t.prisma.$executeRawUnsafe(`DELETE FROM "ledger_entries" WHERE "journalId" = $1::uuid`, j.id)).rejects.toThrow();
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "ledger_entries" SET "amountMinor" = 1 WHERE "journalId" = $1::uuid`, j.id)).rejects.toThrow();
  });

  // ── Maturity ────────────────────────────────────────────────────────────

  it('FL-06 maturity: not due → blocked; once due, settlement posts principal + synthetic return to investor cash and the investment MATURES', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm, { ...TERMS, tenorDays: 1 });
    await postedDeposit(tm, inv.accountId, '36500000', 'NIP-SYN-000000000006');
    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: inv.accountId, productId, productTermVersionId: termId, requestedAmountMinor: '36500000', currency: 'NGN' }, idempotencyKey: key() });
    const invId = cr.body.data.investmentId as string;
    await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Suitability and terms checked.' });
    await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Available cash verified.' });
    await approved(tm, 0, 3, 'INVESTMENT_BOOK', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Book the funded investment.' });
    const m = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    const early = await makerRequest(tm.fl[0], tm.f[0], 'MATURITY_SETTLEMENT', 'investment_maturity', m.id, m.version, `maturities/${m.id}/change-requests`, { action: 'MATURITY_SETTLEMENT', reason: 'Maturity reached.' });
    expect([early.status, early.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    expect(early.body.error.context.blockers).toContain('MATURITY_NOT_DUE');

    t.clock.advance(86_400 + 60);
    const fl: Live[] = [];
    for (const s of tm.f) fl.push(await loginStaff(t, c, s));
    pool = { f: tm.f, fl };
    const tm2 = { ...tm, fl };
    await approved(tm2, 0, 1, 'MATURITY_SETTLEMENT', 'investment_maturity', m.id, m.version, `maturities/${m.id}/change-requests`, { reason: 'Maturity reached.' });
    expect((await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('SETTLED');
    expect((await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } })).status).toBe('MATURED');
    const ml = await c.send('GET', `${API}/maturities?status=SETTLED`, fl[2]);
    expect([ml.status, ml.body.data.items.some((x: { maturityId: string }) => x.maturityId === m.id)]).toEqual([200, true]);
    const md = await c.send('GET', `${API}/maturities/${m.id}`, fl[2]);
    expect([md.status, md.body.data.status]).toEqual([200, 'SETTLED']);
    const jl = await c.send('GET', `${API}/finance/ledger?pageSize=10`, fl[2]);
    expect([jl.status, jl.body.data.items.some((x: { sourceType: string }) => x.sourceType === 'MATURITY_SETTLEMENT')]).toEqual([200, true]);
    // SYNTHETIC_SIMPLE_ACT365_FLOOR: floor(36_500_000 × 1200 × 1 / (10000 × 365)) = 12_000 gross; WHT_10PCT_V1 (synthetic
    // only, POL-16 pending) withholds floor(12_000 × 10%) = 1_200 to 2310; net 10_800 to investor cash.
    const pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect([pos.cashMinor.toString(), pos.principalMinor.toString(), pos.reservedMinor.toString()]).toEqual(['36510800', '0', '0']);
    expect(md.body.data).toMatchObject({ expectedReturnMinor: '12000', actualReturnMinor: '12000', whtPolicyCode: 'WHT_10PCT_V1', whtRateBps: 1000, taxableReturnMinor: '12000', taxWithheldMinor: '1200', netReturnMinor: '10800' });
    const mj = await t.prisma.ledgerJournal.findFirstOrThrow({ where: { sourceType: 'MATURITY_SETTLEMENT', sourceId: m.id } });
    const me = await t.prisma.ledgerEntry.findMany({ where: { journalId: mj.id }, orderBy: { lineNo: 'asc' } });
    expect(me.map((e) => [e.direction, e.ledgerAccountCode, e.amountMinor.toString()])).toEqual([['DEBIT', '2020', '36500000'], ['DEBIT', '5010', '12000'], ['CREDIT', '2310', '1200'], ['CREDIT', '2010', '36510800']]);
    expect(await ledgerBalanced()).toBe(true);
    // A matured investment is no longer projected as a holding (D-15: BOOKED only).
    const pf = await request(t.server).get('/api/v1/me/portfolio').set('Authorization', `Bearer ${inv.token}`);
    expect(pf.body.data.holdingCount).toBe(0);
  });

  // ── Races, rejections, ineligible accounts, forged rows ─────────────────

  it('FL-08 parallel double-spend: two approvals racing for the same cash → exactly one reservation; a rejected request changes nothing; a PENDING account cannot transact', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    await postedDeposit(tm, inv.accountId, '10000000', 'NIP-SYN-000000000008');
    const reqs: string[] = [];
    for (let k = 0; k < 2; k += 1) {
      const w = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId: inv.accountId, type: 'WITHDRAWAL', amountMinor: '8000000', currency: 'NGN' }, idempotencyKey: key() });
      expect(w.status).toBe(201);
      const id = w.body.data.transactionId as string;
      const r = await makerRequest(tm.fl[0], tm.f[0], 'TRANSACTION_APPROVE', 'financial_transaction', id, await txVersion(id), `transactions/${id}/change-requests`, { action: 'TRANSACTION_APPROVE', reason: 'Payout instruction checked.' });
      expect(r.status).toBe(202);
      reqs.push(r.body.data.id as string);
    }
    // Both checkers hold a valid step-up; the two decisions are then sent at the same time.
    const body = { reason: 'Checked against the source documents.' };
    const sends: Array<() => request.Test> = [];
    for (const [k, id] of reqs.entries()) {
      const who = k === 0 ? 1 : 2;
      const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
      const token = await stepUp(tm.fl[who], tm.f[who], 'governance.approve', 'admin_approval_request', id, r.version, body);
      sends.push(() => c.send('POST', `${API}/approvals/${id}/approve`, { ...tm.fl[who], body, stepUp: token, idempotencyKey: key(), ifMatch: `"${r.version}"` }));
    }
    const results = await Promise.all(sends.map((f) => new Promise<request.Response>((res, rej) => f().then(res, rej))));
    const loser = results.find((r) => r.status !== 200)!;
    expect([results.filter((r) => r.status === 200).length, loser.status, loser.body.error]).toEqual([1, 409, expect.objectContaining({ code: 'RESOURCE_VERSION_STALE', context: { status: 'STALE', staleReason: 'INSUFFICIENT_AVAILABLE_BALANCE' } })]);
    // The loser's request is closed STALE by the engine (decision-time blockers), never executed.
    expect((await t.prisma.adminApprovalRequest.findMany({ where: { id: { in: reqs } } })).map((r) => r.status).sort()).toEqual(['APPROVED', 'STALE']);
    expect(await t.prisma.ledgerReservation.count({ where: { investmentAccountId: inv.accountId, status: 'ACTIVE' } })).toBe(1);
    const pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId } });
    expect([pos.cashMinor.toString(), pos.reservedMinor.toString()]).toEqual(['10000000', '8000000']);

    // A rejected request: zero financial change.
    const snapshot = async () => ({
      journals: await t.prisma.ledgerJournal.count(),
      entries: await t.prisma.ledgerEntry.count(),
      reservations: await t.prisma.ledgerReservation.count(),
      pos: (await t.prisma.ledgerPosition.findMany({ orderBy: { investmentAccountId: 'asc' } })).map((p) => [p.cashMinor, p.reservedMinor, p.principalMinor].join('/')),
    });
    const d = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId: inv.accountId, type: 'DEPOSIT', amountMinor: '5000000', currency: 'NGN' }, idempotencyKey: key() });
    const dId = d.body.data.transactionId as string;
    const before = await snapshot();
    const rr = await makerRequest(tm.fl[0], tm.f[0], 'TRANSACTION_APPROVE', 'financial_transaction', dId, await txVersion(dId), `transactions/${dId}/change-requests`, { action: 'TRANSACTION_APPROVE', reason: 'Deposit instruction checked.' });
    const rej = await decide(tm.fl[1], tm.f[1], rr.body.data.id, 'reject', { reason: 'Instruction not confirmed by the investor.' });
    expect([rej.status, rej.body.error?.code]).toEqual([200, undefined]);
    expect(await snapshot()).toEqual(before);
    expect((await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id: dId } })).status).toBe('DRAFT');

    // A3 account still PENDING_ACTIVATION: no money instruction.
    const other = await verifiedInvestor();
    await t.prisma.portfolio.create({ data: { userId: other.userId } });
    await backfill();
    const pending = await accountOf(other.userId);
    expect(pending.status).toBe('PENDING_ACTIVATION');
    const blocked = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId: pending.id, type: 'DEPOSIT', amountMinor: '5000000', currency: 'NGN' }, idempotencyKey: key() });
    expect([blocked.status, blocked.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    expect(blocked.body.error.context.blockers).toContain('ACCOUNT_NOT_ACTIVE');
  });

  it('FL-09 the runtime credential alone cannot forge or alter financial state (evidence guards, append-only ledger, immutable settlement)', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const depId = await postedDeposit(tm, inv.accountId, '12000000', 'NIP-SYN-000000000009');
    const dep = await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id: depId } });
    const refused = (sql: string, ...params: unknown[]) => expect(t.prisma.$executeRawUnsafe(sql, ...params)).rejects.toThrow();
    // Forged journal / entries / positions (no verifier evidence or no privilege).
    await refused(`INSERT INTO "ledger_journals" ("id", "journalReference", "kind", "currency", "sourceType", "sourceId", "postedAt") VALUES (gen_random_uuid(), 'SFL-0000000000', 'ADJUSTMENT', 'NGN', 'ADJUSTMENT', gen_random_uuid(), now())`);
    await refused(`INSERT INTO "ledger_entries" ("id", "journalId", "lineNo", "ledgerAccountCode", "direction", "amountMinor", "currency") VALUES (gen_random_uuid(), $1::uuid, 99, '2010', 'CREDIT', 1, 'NGN')`, dep.journalId);
    await refused(`UPDATE "ledger_positions" SET "cashMinor" = "cashMinor" + 1000000 WHERE "investmentAccountId" = $1::uuid`, inv.accountId);
    // Posted rows cannot change: amount, status, settlement evidence.
    await refused(`UPDATE "financial_transactions" SET "amountMinor" = 1 WHERE "id" = $1::uuid`, depId);
    await refused(`UPDATE "financial_transactions" SET "status" = 'DRAFT' WHERE "id" = $1::uuid`, depId);
    await refused(`UPDATE "financial_settlements" SET "amountMinor" = 1 WHERE "transactionId" = $1::uuid`, depId);
    await refused(`DELETE FROM "financial_transactions" WHERE "id" = $1::uuid`, depId);
    // A forged new deposit row straight to POSTED.
    await refused(`INSERT INTO "financial_transactions" ("id", "transactionReference", "investmentAccountId", "type", "status", "amountMinor", "currency", "createdByStaffId", "updatedAt") VALUES (gen_random_uuid(), 'SFT-0000000000', $1::uuid, 'DEPOSIT', 'POSTED', 1, 'NGN', $2::uuid, now())`, inv.accountId, tm.f[0].staffId);
    // Balances unchanged and the ledger still balanced.
    const pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId } });
    expect(pos.cashMinor.toString()).toBe('12000000');
    expect(await ledgerBalanced()).toBe(true);
  });

  it('FL-10 reference-key rotation (CC-17): a previous key still finds references recorded under it; dropping a registered key fails closed (REFERENCE_KEY_ROTATED)', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    await postedDeposit(tm, inv.accountId, '7000000', 'NIP-SYN-000000000010');
    const d2 = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId: inv.accountId, type: 'DEPOSIT', amountMinor: '7000000', currency: 'NGN' }, idempotencyKey: key() });
    const d2Id = d2.body.data.transactionId as string;
    await approved(tm, 0, 1, 'TRANSACTION_APPROVE', 'financial_transaction', d2Id, await txVersion(d2Id), `transactions/${d2Id}/change-requests`, { reason: 'Deposit instruction checked.' });
    const evidence = { method: 'MANUAL_BANK_STATEMENT', settlementReference: 'NIP-SYN-000000000010', valueDate: '2026-11-26', amountMinor: '7000000', currency: 'NGN', evidenceReference: 'EVD-SYN-0010', counterpartyMatchesVerifiedBankRecord: true };

    const ref2 = Buffer.from('starfetch-synthetic-ledger-reference-key-02', 'utf8').toString('base64url');
    const v = await txVersion(d2Id);
    const withVersion = (live: Live, s: SeededStaff) =>
      makerRequest(live, s, 'TRANSACTION_SETTLE', 'financial_transaction', d2Id, v, `transactions/${d2Id}/change-requests`, { action: 'TRANSACTION_SETTLE', reason: 'Funds seen on the bank statement.', outcome: 'SETTLED', evidence });

    // Rotated: ref-test-2 current, ref-test-1 kept as previous → the reused reference is still detected.
    let fl = await reboot(tm, { ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID: 'ref-test-2', ADMIN_LEDGER_REFERENCE_DIGEST_KEY: ref2, ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS: `ref-test-1:${REF_KEY.toString('base64url')}` });
    const dup = await withVersion(fl[0], tm.f[0]);
    expect([dup.status, dup.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    expect(dup.body.error.context.blockers).toContain('DUPLICATE_SETTLEMENT_REFERENCE');
    // The new key is registered on its first committed use only (the refused request rolled back).
    expect((await t.prisma.ledgerReferenceKey.findMany({ orderBy: { keyId: 'asc' } })).map((r) => r.keyId)).toEqual(['ref-test-1']);

    // ref-test-1 dropped from the keyring: references recorded under it can no longer be checked → fail closed.
    fl = await reboot(tm, { ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID: 'ref-test-2', ADMIN_LEDGER_REFERENCE_DIGEST_KEY: ref2 });
    const rotated = await withVersion(fl[0], tm.f[0]);
    expect([rotated.status, rotated.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    expect(rotated.body.error.context.blockers).toContain('REFERENCE_KEY_ROTATED');
    expect((await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id: d2Id } })).status).toBe('AWAITING_SETTLEMENT');
    await reboot(tm, {}); // back to the standard keyring for the following tests
  });

  it('FL-11 independent detection: tampering below the guards (owner, triggers disabled) is reported by the auditor-only reconcile()', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const depId = await postedDeposit(tm, inv.accountId, '9000000', 'NIP-SYN-000000000011');
    const AUDITOR_URL = process.env.ADMIN_TEST_AUDITOR_DATABASE_URL?.trim() || 'postgresql://starfetch_admin_auditor:sf_aud_sandbox_pw@127.0.0.1:5432/starfetch_test?schema=public';
    const aud = new PrismaClient({ datasources: { db: { url: AUDITOR_URL } } });
    const owner = sideClient();
    const findings = async () => (await aud.$queryRawUnsafe<Array<{ tableName: string; finding: string }>>('SELECT * FROM "admin_authz"."reconcile"()')).filter((f) => /ledger|financial|reservation|statement|reconciliation|product|investment_m|investments/.test(f.tableName));
    try {
      expect(await findings()).toEqual([]);
      const dep = await t.prisma.financialTransaction.findUniqueOrThrow({ where: { id: depId } });
      // SYNTHETIC tamper (isolated test DB): a compromised owner rewrites a posted entry and the cached position.
      assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
      await owner.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE "ledger_entries" DISABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(`ALTER TABLE "ledger_positions" DISABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(`UPDATE "ledger_entries" SET "amountMinor" = "amountMinor" + 1000000 WHERE "journalId" = $1::uuid AND "ledgerAccountCode" = '2010'`, dep.journalId);
        await tx.$executeRawUnsafe(`UPDATE "ledger_positions" SET "cashMinor" = "cashMinor" + 1000000 WHERE "investmentAccountId" = $1::uuid`, inv.accountId);
        await tx.$executeRawUnsafe(`ALTER TABLE "ledger_entries" ENABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(`ALTER TABLE "ledger_positions" ENABLE TRIGGER USER`);
      });
      const f = (await findings()).map((x) => x.finding);
      expect(f).toEqual(expect.arrayContaining(['JOURNAL_UNBALANCED']));
      expect(f.some((x) => x === 'JOURNAL_ENTRIES_DIGEST_MISMATCH' || x === 'POSITION_MISMATCH')).toBe(true);
      // The auditor sees findings but cannot read or write the financial tables directly.
      await expect(aud.$queryRawUnsafe(`SELECT count(*) FROM "ledger_entries"`)).rejects.toThrow(/permission denied/);
    } finally {
      await aud.$disconnect();
      await owner.$disconnect();
    }
  });

  it('FL-13 funding release: a FUNDED instruction that will not be booked is released by maker-checker; the reservation is RELEASED, available cash restored, nothing posted; terminal', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm);
    await postedDeposit(tm, inv.accountId, '30000000', 'NIP-SYN-000000000013');
    const journalsBefore = await t.prisma.ledgerJournal.count();
    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: inv.accountId, productId, productTermVersionId: termId, requestedAmountMinor: '25000000', currency: 'NGN' }, idempotencyKey: key() });
    const invId = cr.body.data.investmentId as string;
    await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Suitability and terms checked.' });
    await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Available cash verified.' });
    let pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect([pos.cashMinor.toString(), pos.reservedMinor.toString()]).toEqual(['30000000', '25000000']);
    // While funded, a withdrawal of more than the available cash is blocked.
    const w = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId: inv.accountId, type: 'WITHDRAWAL', amountMinor: '10000000', currency: 'NGN' }, idempotencyKey: key() });
    expect([w.status, w.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    expect(w.body.error.context.blockers).toContain('INSUFFICIENT_AVAILABLE_BALANCE');

    // reasonCode is required and closed.
    const noReason = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_FUNDING_RELEASE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { action: 'INVESTMENT_FUNDING_RELEASE', reason: 'Investor withdrew the instruction.' });
    expect(noReason.status).toBe(400);
    const badReason = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_FUNDING_RELEASE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { action: 'INVESTMENT_FUNDING_RELEASE', reason: 'Investor withdrew the instruction.', reasonCode: 'BECAUSE' });
    expect(badReason.status).toBe(400);
    await approved(tm, 0, 1, 'INVESTMENT_FUNDING_RELEASE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Investor withdrew the instruction.', reasonCode: 'INSTRUCTION_WITHDRAWN' });

    expect((await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } })).status).toBe('FUNDING_RELEASED');
    expect((await t.prisma.ledgerReservation.findFirstOrThrow({ where: { sourceId: invId } })).status).toBe('RELEASED');
    pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect([pos.cashMinor.toString(), pos.principalMinor.toString(), pos.reservedMinor.toString()]).toEqual(['30000000', '0', '0']);
    expect(await t.prisma.ledgerJournal.count()).toBe(journalsBefore); // posts nothing
    expect(await ledgerBalanced()).toBe(true);
    // Terminal: booking or a second release is blocked.
    const det = await c.send('GET', `${API}/investments/${invId}`, tm.fl[1]);
    expect(det.body.data.status).toBe('FUNDING_RELEASED');
    // A step that no longer applies to the state is UNAVAILABLE (no button); a request anyway is 422 ACTION_BLOCKED.
    expect(det.body.data.availableActions.INVESTMENT_BOOK).toMatchObject({ state: 'UNAVAILABLE', blockers: [] });
    expect(det.body.data.availableActions.INVESTMENT_FUNDING_RELEASE).toMatchObject({ state: 'UNAVAILABLE', blockers: [] });
    const book = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_BOOK', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { action: 'INVESTMENT_BOOK', reason: 'Book the funded investment.' });
    expect([book.status, book.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    // The investor projection never showed the released instruction as a holding.
    const pf = await request(t.server).get('/api/v1/me/portfolio').set('Authorization', `Bearer ${inv.token}`);
    expect(pf.body.data.holdingCount).toBe(0);
  });

  it('FL-14 A4 on, ledger off: products and investment reads work, but every money action on a real investment answers 503 FINANCIAL_LEDGER and its availableActions say UNAVAILABLE (FEATURE_DEPENDENCY_UNAVAILABLE)', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm);
    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: inv.accountId, productId, productTermVersionId: termId, requestedAmountMinor: '10000000', currency: 'NGN' }, idempotencyKey: key() });
    expect([cr.status, cr.body.error?.code]).toEqual([201, undefined]);
    const invId = cr.body.data.investmentId as string;
    try {
      const fl = await reboot(tm, { ADMIN_FINANCIAL_LEDGER_ENABLED: undefined });
      const det = await c.send('GET', `${API}/investments/${invId}`, fl[1]);
      expect(det.status).toBe(200);
      for (const a of ['INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK']) {
        expect([a, det.body.data.availableActions[a].state, det.body.data.availableActions[a].blockers]).toEqual([a, 'UNAVAILABLE', ['FEATURE_DEPENDENCY_UNAVAILABLE']]);
      }
      expect(det.body.data.availableActions.INVESTMENT_APPROVE.state).not.toBe('UNAVAILABLE');
      for (const action of ['INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_BOOK', 'INVESTMENT_FUNDING_RELEASE']) {
        const body = { action, reason: 'Money action while the ledger is off.', ...(action === 'INVESTMENT_FUNDING_RELEASE' ? { reasonCode: 'OTHER' } : {}) };
        const v = await invVersion(invId);
        // Even the step-up for the operation is refused (the earliest gate), and so is the request itself.
        const st = await c.send('POST', `${API}/governance/step-up`, { ...fl[0], body: { operation: `governance.request.${action}`, targetType: 'investment', targetId: invId, targetVersion: v, payloadHash: sha256Hex(JSON.stringify(body)) } });
        expect([action, st.status, st.body.error?.code, st.body.error?.context?.feature]).toEqual([action, 503, 'FEATURE_UNAVAILABLE', 'FINANCIAL_LEDGER']);
        const r = await c.send('POST', `${API}/investments/${invId}/change-requests`, { ...fl[0], body, idempotencyKey: key(), ifMatch: `"${v}"` });
        expect([action, r.status, r.body.error?.code, r.body.error?.context?.feature]).toEqual([action, 503, 'FEATURE_UNAVAILABLE', 'FINANCIAL_LEDGER']);
      }
      expect(await t.prisma.adminApprovalRequest.count({ where: { targetId: invId, status: 'PENDING' } })).toBe(0);
    } finally {
      await reboot(tm, {});
    }
  });

  it('FL-15 docs/admin/sql/ADMIN_A4A5_NEGATIVE.sql (as the runtime role) refuses every forged / altered financial row on a populated ledger — 0 skipped', async () => {
    const appUrl = process.env.ADMIN_TEST_APP_DATABASE_URL?.trim();
    const probe = spawnSync('psql', ['--version'], { encoding: 'utf8' });
    if (!appUrl || probe.status !== 0) {
      console.warn('FL-15 environment-skip: needs ADMIN_TEST_APP_DATABASE_URL (restricted mode) and psql on PATH');
      return;
    }
    // Populate every table the UPDATE checks need: APPROVED terms, a posted deposit (position), a funded investment
    // (ACTIVE reservation) and an imported statement (reconciliation items).
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm);
    await postedDeposit(tm, inv.accountId, '30000000', 'NIP-SYN-000000000015');
    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: inv.accountId, productId, productTermVersionId: termId, requestedAmountMinor: '10000000', currency: 'NGN' }, idempotencyKey: key() });
    const invId = cr.body.data.investmentId as string;
    await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Suitability and terms checked.' });
    await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Available cash verified.' });
    // 0.4.0 tables: a second investor with a partial redemption (investment_redemptions) and a rollover (investment_rollovers).
    // (later(…, 0) re-logs the team in with fresh step-up windows: 10 step-ups / hour / staff member.)
    const inv2 = await investorWithAccount(tm);
    const tmB = await later(tm, 0);
    await postedDeposit(tmB, inv2.accountId, '40000000', 'NIP-SYN-000000000115');
    const short = await publishedProduct(tmB, { ...TERMS, tenorDays: 1, rolloverOptions: ['PRINCIPAL_ONLY'], termsReference: 'TS-SYN-2026-015R' });
    const tmC = await later(tmB, 0);
    const toRedeem = await bookedInvestment(tmC, inv2.accountId, productId, termId, '20000000');
    const tmD = await later(tmC, 0);
    const toRoll = await bookedInvestment(tmD, inv2.accountId, short.productId, short.termId, '20000000');
    const tm2 = await later(tmD, 2);
    await redeem(tm2, 1, 2, toRedeem, '5000000');
    const rq = await c.send('GET', `${API}/investments/${toRoll}/rollover-quote?option=PRINCIPAL_ONLY&targetTermVersionId=${termId}`, tm2.fl[0]);
    expect([rq.status, rq.body.data.blockers]).toEqual([200, []]);
    const targetHash = rq.body.data.quote.target.contentHash as string;
    await approved(tm2, 0, 3, 'INVESTMENT_ROLLOVER', 'investment', toRoll, await invVersion(toRoll), `investments/${toRoll}/change-requests`, {
      reason: 'Investor consented to roll over.',
      option: 'PRINCIPAL_ONLY',
      targetTermVersionId: termId,
      quoteHash: rq.body.data.quote.quoteHash,
      consent: { method: 'RECORDED_CALL', reference: 'CALL-SYN-0015', termsContentHash: targetHash, consentedAt: t.clock.now().toISOString() },
    });
    expect([await t.prisma.investmentRedemption.count(), await t.prisma.investmentRollover.count()]).toEqual([1, 1]);
    // 0.5.0 table: a QUARTERLY booked investment (scheduled investment_interest_periods rows) for G26.
    const tm3 = await later(tm2, 0);
    await postedDeposit(tm3, inv2.accountId, '10000000', 'NIP-SYN-000000000215');
    const quarterly = await publishedProduct(tm3, { ...TERMS, tenorDays: 365, calculationPolicyCode: 'SIMPLE_ACT365_HALFUP_V2', interestPaymentFrequency: 'QUARTERLY', termsReference: 'TS-SYN-2026-015Q' });
    const tm4 = await later(tm3, 0);
    await bookedInvestment(tm4, inv2.accountId, quarterly.productId, quarterly.termId, '10000000');
    expect(await t.prisma.investmentInterestPeriod.count()).toBe(3);
    const st = await c.send('POST', `${API}/finance/statements`, { ...tm4.fl[0], idempotencyKey: key(), body: { sourceLabel: 'Synthetic Bank NGN (operating)', currency: 'NGN', periodFrom: '2026-11-25', periodTo: '2026-11-27', lines: [{ lineNo: 1, valueDate: '2026-11-26', direction: 'CREDIT', amountMinor: '777', reference: 'UNK-SYN-0015' }] } });
    expect(st.status).toBe(201);
    const before = await ledgerBalanced();
    const u = new URL(appUrl);
    u.searchParams.delete('schema');
    const r = spawnSync('psql', [u.toString(), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', 'as=app', '-f', join(__dirname, '..', 'docs', 'admin', 'sql', 'ADMIN_A4A5_NEGATIVE.sql')], { encoding: 'utf8' });
    const out = `${r.stdout}\n${r.stderr}`;
    expect([r.status, out.match(/A4A5_NEGATIVE_(OK|FAILED)[^\n]*/)?.[0]]).toEqual([0, expect.stringMatching(/^A4A5_NEGATIVE_OK: \d+ refusals verified, 0 skipped/)]);
    expect(out).not.toMatch(/FAIL /);
    expect([before, await ledgerBalanced()]).toEqual([true, true]);
    const pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId } });
    expect([pos.cashMinor.toString(), pos.reservedMinor.toString()]).toEqual(['30000000', '10000000']);
  });
  // ── 0.4.0: early redemption, rollover, WHT, capabilities (POL-04/05/21..24; WHT POL-16 synthetic only) ──────────

  async function bookedInvestment(tm: Team, accountId: string, productId: string, termId: string, amount: string) {
    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId, productId, productTermVersionId: termId, requestedAmountMinor: amount, currency: 'NGN' }, idempotencyKey: key() });
    expect([cr.status, cr.body.error?.code, cr.body.error?.context]).toEqual([201, undefined, undefined]);
    const invId = cr.body.data.investmentId as string;
    await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Suitability and terms checked.' });
    await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Available cash verified.' });
    await approved(tm, 0, 3, 'INVESTMENT_BOOK', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Book the funded investment.' });
    return invId;
  }

  /** Advances the fake clock by whole days (+60 s) and logs the FINANCE team in again (sessions and step-up windows reset). */
  async function later(tm: Team, days: number): Promise<Team> {
    t.clock.advance(days * 86_400 + 60);
    t.redis.store.clear();
    const fl: Live[] = [];
    for (const s of tm.f) fl.push(await loginStaff(t, c, s));
    pool = { f: tm.f, fl };
    return { ...tm, fl };
  }

  /** Per-account debit / credit totals of the journal of (sourceType, sourceId), as decimal strings. */
  async function journalOf(sourceType: string, sourceId: string) {
    const j = await t.prisma.ledgerJournal.findUniqueOrThrow({ where: { sourceType_sourceId: { sourceType, sourceId } } });
    const lines = await t.prisma.ledgerEntry.findMany({ where: { journalId: j.id }, orderBy: { lineNo: 'asc' } });
    const by: Record<string, string> = {};
    for (const l of lines) by[`${l.direction === 'DEBIT' ? 'DR' : 'CR'} ${l.ledgerAccountCode}`] = (BigInt(by[`${l.direction === 'DEBIT' ? 'DR' : 'CR'} ${l.ledgerAccountCode}`] ?? '0') + l.amountMinor).toString();
    const dr = lines.filter((l) => l.direction === 'DEBIT').reduce((a, l) => a + l.amountMinor, 0n);
    const cr = lines.filter((l) => l.direction === 'CREDIT').reduce((a, l) => a + l.amountMinor, 0n);
    return { journal: j, by, balanced: dr === cr && dr > 0n };
  }

  /** Simple interest as the server computes it (ACT/365 floor) — an independent re-derivation for the assertions. */
  const si = (p: bigint, bps: bigint, days: bigint) => (p * bps * days) / 3_650_000n;

  async function redemptionQuote(live: Live, invId: string, principal: string) {
    const q = await c.send('GET', `${API}/investments/${invId}/redemption-quote?principalMinor=${principal}`, live);
    expect([q.status, q.body.error?.code]).toEqual([200, undefined]);
    return q.body.data as { quote: Record<string, string | number | null>; blockers: string[]; canRequest: boolean; policyMode: string };
  }

  async function redeem(tm: Team, maker: number, checker: number, invId: string, principal: string) {
    const q = await redemptionQuote(tm.fl[maker], invId, principal);
    expect([q.blockers, q.canRequest]).toEqual([[], true]);
    await approved(tm, maker, checker, 'INVESTMENT_REDEMPTION', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Investor instruction to redeem early.', principalMinor: principal, quoteHash: q.quote.quoteHash });
    return q.quote;
  }

  it('FL-16 partial → repeated partial → full early redemption: server quote, 30% penalty on attributable interest only, 10% WHT (synthetic), balanced journals, remaining principal keeps its terms; invalid / over / duplicate / stale / conflicting refused', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm, { ...TERMS, tenorDays: 365, annualRateBps: 1200 });
    await postedDeposit(tm, inv.accountId, '40000000', 'NIP-SYN-000000000016');
    const invId = await bookedInvestment(tm, inv.accountId, productId, termId, '40000000');
    const booked = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    tm = await later(tm, 100);

    // Invalid and over amounts are reported by the quote (no write) and refused by the request.
    expect((await c.send('GET', `${API}/investments/${invId}/redemption-quote?principalMinor=0`, tm.fl[0])).status).toBe(400);
    const over = await redemptionQuote(tm.fl[0], invId, '40000001');
    expect([over.blockers, over.canRequest, over.quote]).toEqual([expect.arrayContaining(['REDEMPTION_EXCEEDS_OUTSTANDING']), false, null]);
    expect((await c.send('GET', `${API}/investments/${invId}/redemption-quote?principalMinor=-5`, tm.fl[0])).status).toBe(400);
    const v0 = await invVersion(invId);
    const overReq = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_REDEMPTION', 'investment', invId, v0, `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '40000001', quoteHash: 'a'.repeat(64) });
    expect([overReq.status, overReq.body.error?.code, overReq.body.error?.context?.blockers]).toEqual([422, 'ACTION_BLOCKED', expect.arrayContaining(['REDEMPTION_EXCEEDS_OUTSTANDING'])]);
    // A forged quote hash for a valid amount is refused (QUOTE_CHANGED) — the client never supplies figures.
    const forged = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_REDEMPTION', 'investment', invId, v0, `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '10000000', quoteHash: 'b'.repeat(64) });
    expect([forged.status, forged.body.error?.context?.blockers]).toEqual([422, ['QUOTE_CHANGED']]);

    // 1st partial: 10M of 40M.
    const q1 = await redemptionQuote(tm.fl[0], invId, '10000000');
    const d1 = BigInt(q1.quote.daysElapsed as number);
    expect(d1).toBe(BigInt(Math.round((Date.parse(String(q1.quote.valueDate)) - booked.startDate!.getTime()) / 86_400_000)));
    const i1 = si(10_000_000n, 1200n, d1);
    const p1 = (i1 * 3000n) / 10_000n;
    const tax1 = (i1 * 1000n) / 10_000n;
    expect(q1.quote).toMatchObject({
      redemptionType: 'PARTIAL',
      principalMinor: '10000000',
      outstandingBeforeMinor: '40000000',
      outstandingAfterMinor: '30000000',
      accruedInterestMinor: i1.toString(),
      penaltyBps: 3000,
      penaltyMinor: p1.toString(),
      whtPolicyCode: 'WHT_10PCT_V1',
      whtPolicyStatus: 'PENDING_CONFIRMATION',
      whtRateBps: 1000,
      taxableInterestMinor: i1.toString(),
      taxWithheldMinor: tax1.toString(),
      netInterestMinor: (i1 - p1 - tax1).toString(),
      netPayableMinor: (10_000_000n + i1 - p1 - tax1).toString(),
      remainingExpectedReturnMinor: si(30_000_000n, 1200n, 365n).toString(),
      quoteHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(q1.policyMode).toBe('SYNTHETIC_TEST_ONLY');
    // Stale If-Match is refused before anything else.
    const stale = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_REDEMPTION', 'investment', invId, v0, `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '10000000', quoteHash: q1.quote.quoteHash }, { ifMatch: `"${v0 - 1}"` });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
    // The request; then a duplicate (409), and a conflicting maturity settlement (CONFLICTING_REQUEST_PENDING).
    const r1 = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_REDEMPTION', 'investment', invId, v0, `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '10000000', quoteHash: q1.quote.quoteHash });
    expect([r1.status, r1.body.error?.code]).toEqual([202, undefined]);
    expect(r1.body.data.details).toMatchObject({ redemptionType: 'PARTIAL', toStatus: 'BOOKED', penaltyMinor: p1.toString(), taxWithheldMinor: tax1.toString(), quoteHash: q1.quote.quoteHash });
    const dup = await makerRequest(tm.fl[1], tm.f[1], 'INVESTMENT_REDEMPTION', 'investment', invId, v0, `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '10000000', quoteHash: q1.quote.quoteHash });
    expect([dup.status, dup.body.error?.code]).toEqual([409, 'APPROVAL_ALREADY_PENDING']);
    const m0 = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    const conflict = await makerRequest(tm.fl[1], tm.f[1], 'MATURITY_SETTLEMENT', 'investment_maturity', m0.id, m0.version, `maturities/${m0.id}/change-requests`, { action: 'MATURITY_SETTLEMENT', reason: 'Maturity reached.' });
    expect([conflict.status, conflict.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['CONFLICTING_REQUEST_PENDING'])]);
    // Concurrency: two checkers approve at once → exactly one decision wins; the redemption is applied once.
    const results = await Promise.all([decide(tm.fl[1], tm.f[1], r1.body.data.id), decide(tm.fl[2], tm.f[2], r1.body.data.id)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await t.prisma.investmentRedemption.count({ where: { investmentId: invId } })).toBe(1);

    // After the partial: still BOOKED (not terminal), version +1, the remaining 30M keeps the term version and maturity date.
    let i = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    expect([i.status, i.redeemedPrincipalMinor.toString(), i.productTermVersionId, i.maturityDate?.toISOString(), i.closedAt]).toEqual(['BOOKED', '10000000', termId, booked.maturityDate?.toISOString(), null]);
    let m = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    expect([m.status, m.principalMinor.toString(), m.expectedReturnMinor?.toString(), m.dueDate.toISOString()]).toEqual(['SCHEDULED', '30000000', si(30_000_000n, 1200n, 365n).toString(), m0.dueDate.toISOString()]);
    const red1 = await t.prisma.investmentRedemption.findFirstOrThrow({ where: { investmentId: invId } });
    const j1 = await journalOf('INVESTMENT_REDEMPTION', red1.id);
    expect(j1.balanced).toBe(true);
    expect(j1.by).toEqual({ 'DR 2020': '10000000', 'DR 5010': i1.toString(), 'CR 4010': p1.toString(), 'CR 2310': tax1.toString(), 'CR 2010': (10_000_000n + i1 - p1 - tax1).toString() });
    let pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect([pos.cashMinor.toString(), pos.principalMinor.toString()]).toEqual([(10_000_000n + i1 - p1 - tax1).toString(), '30000000']);
    const det = await c.send('GET', `${API}/investments/${invId}`, tm.fl[3]);
    expect(det.body.data).toMatchObject({ status: 'BOOKED', redeemedPrincipalMinor: '10000000', outstandingPrincipalMinor: '30000000', redemptions: [{ type: 'PARTIAL', principalMinor: '10000000' }] });
    expect(JSON.stringify(det.body)).not.toMatch(SECRET_FIELDS);

    // 2nd partial 50 days later: interest accrues only on the newly redeemed principal (no double counting).
    tm = await later(tm, 50);
    const q2 = await redeem(tm, 1, 2, invId, '10000000');
    const d2 = BigInt(q2.daysElapsed as number);
    const i2 = si(10_000_000n, 1200n, d2);
    expect([q2.outstandingBeforeMinor, q2.outstandingAfterMinor, q2.accruedInterestMinor, q2.penaltyMinor]).toEqual(['30000000', '20000000', i2.toString(), ((i2 * 3000n) / 10_000n).toString()]);
    i = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    expect([i.status, i.redeemedPrincipalMinor.toString()]).toEqual(['BOOKED', '20000000']);

    // Full redemption of the remaining 20M → REDEEMED (terminal), maturity REDEEMED, nothing left in principal.
    const q3 = await redeem(tm, 2, 3, invId, '20000000');
    expect(q3.redemptionType).toBe('FULL');
    const i3 = si(20_000_000n, 1200n, d2);
    const p3 = (i3 * 3000n) / 10_000n;
    expect(BigInt(q3.penaltyMinor as string) <= BigInt(q3.accruedInterestMinor as string)).toBe(true); // never on principal
    expect(q3.netPayableMinor).toBe((20_000_000n + i3 - p3 - (i3 * 1000n) / 10_000n).toString());
    i = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    m = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    expect([i.status, i.redeemedPrincipalMinor.toString(), i.closedAt !== null, m.status]).toEqual(['REDEEMED', '40000000', true, 'REDEEMED']);
    pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect(pos.principalMinor.toString()).toBe('0');
    expect(await t.prisma.investmentRedemption.count({ where: { investmentId: invId } })).toBe(3);
    expect(await ledgerBalanced()).toBe(true);
    // Terminal: nothing further can be redeemed.
    expect((await redemptionQuote(tm.fl[0], invId, '1')).blockers).toEqual(expect.arrayContaining(['INVESTMENT_NOT_BOOKED']));
    // Audit trail: one event per redemption.
    const hist = await c.send('GET', `${API}/investments/${invId}`, tm.fl[0]);
    const events = (hist.body.data.history as Array<{ event: string }>).map((e) => e.event);
    expect(events.filter((e) => e === 'INVESTMENT_PARTIALLY_REDEEMED')).toHaveLength(2);
    expect(events).toContain('INVESTMENT_REDEEMED');
  });

  it('FL-17 a quote that changes between request and approval (next value date) closes the request STALE QUOTE_CHANGED; nothing posts', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm, { ...TERMS, tenorDays: 365 });
    await postedDeposit(tm, inv.accountId, '20000000', 'NIP-SYN-000000000017');
    const invId = await bookedInvestment(tm, inv.accountId, productId, termId, '20000000');
    tm = await later(tm, 30);
    const q = await redemptionQuote(tm.fl[0], invId, '20000000');
    const r = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_REDEMPTION', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '20000000', quoteHash: q.quote.quoteHash });
    expect(r.status).toBe(202);
    tm = await later(tm, 1);
    const d = await decide(tm.fl[1], tm.f[1], r.body.data.id);
    expect([d.status, d.body.error?.code, d.body.error?.context]).toEqual([409, 'RESOURCE_VERSION_STALE', { status: 'STALE', staleReason: 'QUOTE_CHANGED' }]);
    expect((await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } })).status).toBe('BOOKED');
    expect(await t.prisma.investmentRedemption.count()).toBe(0);
  });

  it('FL-18 rollover at maturity: verifiable consent bound to the target terms, PRINCIPAL_PLUS_NET_INTEREST, linked new investment + schedule, balanced journal; duplicates, conflicts, bad consent and disallowed options refused', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const src = await publishedProduct(tm, { ...TERMS, tenorDays: 1, rolloverOptions: ['PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST'] });
    const cr2 = await c.send('POST', `${API}/products`, { ...tm.fl[0], body: { name: 'Synthetic Fixed Note 182', solutionCode: 'FIXED_NOTE', terms: { ...TERMS, tenorDays: 182, annualRateBps: 1250, termsReference: 'TS-SYN-2026-182' } }, idempotencyKey: key() });
    expect(cr2.status).toBe(201);
    const targetProduct = cr2.body.data.productId as string;
    const targetTerm = cr2.body.data.terms.draft.productTermVersionId as string;
    for (const action of ['PRODUCT_APPROVE', 'PRODUCT_PUBLISH']) {
      const p = await t.prisma.product.findUniqueOrThrow({ where: { id: targetProduct } });
      await approved(tm, 0, 1, action, 'product', targetProduct, p.version, `products/${targetProduct}/change-requests`, { reason: 'Rollover target terms approved.', productTermVersionId: targetTerm });
    }
    const targetHash = (await t.prisma.productTermVersion.findUniqueOrThrow({ where: { id: targetTerm } })).contentHash;
    await postedDeposit(tm, inv.accountId, '25000000', 'NIP-SYN-000000000018');
    const invId = await bookedInvestment(tm, inv.accountId, src.productId, src.termId, '25000000');
    const booked = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    const m0 = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });

    // Before maturity: not due. No automatic rollover ever happens: the maturity stays SCHEDULED until a request is approved.
    const early = await c.send('GET', `${API}/investments/${invId}/rollover-quote?option=PRINCIPAL_PLUS_NET_INTEREST&targetTermVersionId=${targetTerm}`, tm.fl[0]);
    expect([early.status, early.body.data.blockers]).toEqual([200, expect.arrayContaining(['MATURITY_NOT_DUE'])]);
    tm = await later(tm, 2);
    expect((await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { id: m0.id } })).status).toBe('SCHEDULED');

    const qr = await c.send('GET', `${API}/investments/${invId}/rollover-quote?option=PRINCIPAL_PLUS_NET_INTEREST&targetTermVersionId=${targetTerm}`, tm.fl[0]);
    expect([qr.status, qr.body.data.blockers, qr.body.data.canRequest, qr.body.data.consentRequired]).toEqual([200, [], true, true]);
    const gross = BigInt(m0.expectedReturnMinor!);
    const tax = (gross * 1000n) / 10_000n;
    const newPrincipal = 25_000_000n + gross - tax;
    expect(qr.body.data.quote).toMatchObject({ option: 'PRINCIPAL_PLUS_NET_INTEREST', sourcePrincipalMinor: '25000000', grossInterestMinor: gross.toString(), taxWithheldMinor: tax.toString(), newPrincipalMinor: newPrincipal.toString(), cashCreditMinor: '0', target: { productTermVersionId: targetTerm, contentHash: targetHash, tenorDays: 182 } });
    const quoteHash = qr.body.data.quote.quoteHash as string;
    const consent = { method: 'SIGNED_INSTRUCTION', reference: 'CONSENT-SYN-0001', termsContentHash: targetHash, consentedAt: t.clock.now().toISOString() };
    const body = (o: Record<string, unknown> = {}) => ({ action: 'INVESTMENT_ROLLOVER', reason: 'Investor consented to roll over.', option: 'PRINCIPAL_PLUS_NET_INTEREST', targetTermVersionId: targetTerm, quoteHash, consent, ...o });
    const v = await invVersion(invId);
    const ask = (b: Record<string, unknown>, who = 0) => makerRequest(tm.fl[who], tm.f[who], 'INVESTMENT_ROLLOVER', 'investment', invId, v, `investments/${invId}/change-requests`, b);

    // Consent is mandatory and verifiable.
    const noConsent = { ...body() } as Record<string, unknown>;
    delete noConsent.consent;
    expect((await ask(noConsent)).status).toBe(400);
    expect((await ask(body({ consent: { ...consent, method: 'WHATSAPP' } }))).status).toBe(400);
    const mismatch = await ask(body({ consent: { ...consent, termsContentHash: 'c'.repeat(64) } }));
    expect([mismatch.status, mismatch.body.error?.context?.blockers]).toEqual([422, ['ROLLOVER_TERMS_MISMATCH']]);
    const future = await ask(body({ consent: { ...consent, consentedAt: new Date(t.clock.now().getTime() + 3_600_000).toISOString() } }));
    expect([future.status, future.body.error?.context?.blockers]).toEqual([422, ['ROLLOVER_CONSENT_INVALID']]);
    const beforeBooking = await ask(body({ consent: { ...consent, consentedAt: new Date(booked.bookedAt!.getTime() - 60_000).toISOString() } }));
    expect([beforeBooking.status, beforeBooking.body.error?.context?.blockers]).toEqual([422, ['ROLLOVER_CONSENT_INVALID']]);
    const unknownKey = await ask(body({ autoRollover: true }));
    expect(unknownKey.status).toBe(400);

    const r = await ask(body());
    expect([r.status, r.body.error?.code]).toEqual([202, undefined]);
    expect(r.body.data.details).toMatchObject({ option: 'PRINCIPAL_PLUS_NET_INTEREST', newPrincipalMinor: newPrincipal.toString(), cashCreditMinor: '0', toStatus: 'ROLLED_OVER', consent: { method: 'SIGNED_INSTRUCTION', reference: 'CONSENT-SYN-0001' } });
    expect((await ask(body(), 1)).status).toBe(409); // duplicate
    const red = await makerRequest(tm.fl[1], tm.f[1], 'INVESTMENT_REDEMPTION', 'investment', invId, v, `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '25000000', quoteHash: 'd'.repeat(64) });
    expect([red.status, red.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['CONFLICTING_REQUEST_PENDING'])]);
    const mat = await makerRequest(tm.fl[1], tm.f[1], 'MATURITY_SETTLEMENT', 'investment_maturity', m0.id, m0.version, `maturities/${m0.id}/change-requests`, { action: 'MATURITY_SETTLEMENT', reason: 'Maturity reached.' });
    expect([mat.status, mat.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['CONFLICTING_REQUEST_PENDING'])]);
    const ok = await decide(tm.fl[1], tm.f[1], r.body.data.id);
    expect([ok.status, ok.body.error?.code, ok.body.error?.context]).toEqual([200, undefined, undefined]);

    const source = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    const ro = await t.prisma.investmentRollover.findUniqueOrThrow({ where: { sourceInvestmentId: invId } });
    const next = await t.prisma.investment.findUniqueOrThrow({ where: { id: ro.newInvestmentId } });
    expect([source.status, (await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { id: m0.id } })).status]).toEqual(['ROLLED_OVER', 'ROLLED_OVER']);
    expect([next.status, next.rolledOverFromInvestmentId, next.productTermVersionId, next.amountInvestedMinor?.toString()]).toEqual(['BOOKED', invId, targetTerm, newPrincipal.toString()]);
    expect(next.investmentReference).not.toBe(source.investmentReference);
    expect([ro.consentCapturedByStaffId, ro.consentVerifiedByStaffId, ro.consentTermsHash]).toEqual([tm.f[0].staffId, tm.f[1].staffId, targetHash]);
    const nm = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: next.id } });
    expect([nm.status, nm.principalMinor.toString(), nm.expectedReturnMinor?.toString()]).toEqual(['SCHEDULED', newPrincipal.toString(), ((newPrincipal * 1250n * 182n) / 3_650_000n).toString()]);
    const j = await journalOf('INVESTMENT_ROLLOVER', ro.id);
    expect(j.balanced).toBe(true);
    expect(j.by['CR 2310']).toBe(tax.toString());
    expect(j.by['DR 5010']).toBe(gross.toString());
    const pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect([pos.cashMinor.toString(), pos.principalMinor.toString()]).toEqual(['0', newPrincipal.toString()]);
    expect(await ledgerBalanced()).toBe(true);
    // Once rolled over, the source cannot be rolled over again.
    expect((await c.send('GET', `${API}/investments/${invId}/rollover-quote`, tm.fl[0])).body.data.blockers).toEqual(expect.arrayContaining(['INVESTMENT_NOT_BOOKED']));
    // A product without rollover options never offers one; a disallowed option is refused.
    const det = await c.send('GET', `${API}/investments/${next.id}`, tm.fl[2]);
    expect(det.body.data).toMatchObject({ status: 'BOOKED', rolledOverFromInvestmentId: invId, rollover: { role: 'SUCCESSOR', sourceInvestmentId: invId } });
  });

  it('FL-19 production policy mode: WHT unconfirmed (POL-16) and calc policy pending → quotes carry no figures hash, redemption / rollover / taxed maturity are blocked; ledger off → 503', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm, { ...TERMS, tenorDays: 365, rolloverOptions: ['PRINCIPAL_ONLY'] });
    await postedDeposit(tm, inv.accountId, '20000000', 'NIP-SYN-000000000019');
    const invId = await bookedInvestment(tm, inv.accountId, productId, termId, '20000000');
    tm = await later(tm, 10);
    const fl = await reboot(tm, { ADMIN_A4A5_POLICY_MODE: undefined });
    const tmp = { ...tm, fl };
    const q = await redemptionQuote(fl[0], invId, '5000000');
    expect([q.policyMode, q.canRequest, q.quote.quoteHash, q.quote.taxWithheldMinor]).toEqual(['PRODUCTION', false, null, null]);
    expect(q.blockers).toEqual(expect.arrayContaining(['TAX_POLICY_NOT_CONFIRMED']));
    const r = await makerRequest(fl[0], tm.f[0], 'INVESTMENT_REDEMPTION', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '5000000', quoteHash: 'e'.repeat(64) });
    expect([r.status, r.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['TAX_POLICY_NOT_CONFIRMED'])]);
    const ro = await c.send('GET', `${API}/investments/${invId}/rollover-quote`, fl[0]);
    expect([ro.body.data.canRequest, ro.body.data.blockers]).toEqual([false, expect.arrayContaining(['TAX_POLICY_NOT_CONFIRMED'])]);
    const det = await c.send('GET', `${API}/investments/${invId}`, fl[0]);
    expect(det.body.data.availableActions.INVESTMENT_REDEMPTION).toMatchObject({ state: 'BLOCKED', blockers: expect.arrayContaining(['TAX_POLICY_NOT_CONFIRMED']) });
    void tmp;
    // Ledger off: the quotes are money paths too.
    const off = await reboot(tm, { ADMIN_FINANCIAL_LEDGER_ENABLED: undefined });
    const q503 = await c.send('GET', `${API}/investments/${invId}/redemption-quote?principalMinor=1`, off[0]);
    expect([q503.status, q503.body.error?.code, q503.body.error?.context]).toEqual([503, 'FEATURE_UNAVAILABLE', { feature: 'FINANCIAL_LEDGER' }]);
    await reboot(tm, {});
  });

  it('FL-20 GET /governance/capabilities: viewer identity, feature states with dependencies, collection-level direct actions (AVAILABLE / DENIED / UNAVAILABLE) — real runtime response, validated against the contract', async () => {
    const tm = await team();
    const fin = await c.send('GET', `${API}/governance/capabilities`, tm.fl[0]);
    expect(fin.status).toBe(200);
    const d = fin.body.data;
    expect(d.viewer).toEqual({ staffId: tm.f[0].staffId, email: tm.f[0].email, displayName: expect.any(String), status: 'ACTIVE', roles: ['FINANCE'] });
    expect(d.features).toEqual({
      GOVERNANCE: { state: 'ENABLED', dependsOn: [] },
      INVESTOR_ACCOUNTS: { state: 'ENABLED', dependsOn: ['GOVERNANCE'] },
      PRODUCTS_INVESTMENTS: { state: 'ENABLED', dependsOn: ['GOVERNANCE', 'INVESTOR_ACCOUNTS'] },
      FINANCIAL_LEDGER: { state: 'ENABLED', dependsOn: ['GOVERNANCE', 'INVESTOR_ACCOUNTS'] },
      INVESTMENT_LIFECYCLE: { state: 'ENABLED', dependsOn: ['PRODUCTS_INVESTMENTS', 'FINANCIAL_LEDGER'] },
    });
    for (const [k, perm] of [['PRODUCT_DRAFT_CREATE', 'products.draft'], ['INVESTMENT_PREPARE', 'investments.prepare'], ['TRANSACTION_PREPARE', 'transactions.prepare'], ['STATEMENT_IMPORT', 'finance.statement-import']]) {
      expect(d.directActions[k]).toMatchObject({ state: 'AVAILABLE', available: true, requiredPermission: perm, hasPermission: true, blockers: [], requiresStepUp: false, requiresIdempotencyKey: true });
    }
    expect(d.directActions.INVESTMENT_PREPARE).toMatchObject({ completionDependsOn: 'INVESTMENT_LIFECYCLE', completionAvailable: true });
    expect(d.actions.INVESTMENT_REDEMPTION).toMatchObject({ request: true, decide: true });
    // A role without the permissions: DENIED with the permission it would need (deny by default).
    const mkt = await c.send('GET', `${API}/governance/capabilities`, tm.lm);
    expect(Object.values(mkt.body.data.directActions as Record<string, { state: string; hasPermission: boolean }>).map((x) => [x.state, x.hasPermission])).toEqual(Array(4).fill(['DENIED', false]));
    expect(mkt.body.data.viewer.roles).toEqual(['MARKETING']);
    // Unauthenticated → 401.
    expect((await c.send('GET', `${API}/governance/capabilities`)).status).toBe(401);
    // Ledger off: ledger direct actions UNAVAILABLE with the dependency blocker; preparing an investment stays possible but cannot complete.
    const fl = await reboot(tm, { ADMIN_FINANCIAL_LEDGER_ENABLED: undefined });
    const off = (await c.send('GET', `${API}/governance/capabilities`, fl[0])).body.data;
    expect([off.features.FINANCIAL_LEDGER.state, off.features.INVESTMENT_LIFECYCLE.state, off.features.PRODUCTS_INVESTMENTS.state]).toEqual(['UNAVAILABLE', 'UNAVAILABLE', 'ENABLED']);
    expect(off.directActions.TRANSACTION_PREPARE).toMatchObject({ state: 'UNAVAILABLE', available: false, featureState: 'UNAVAILABLE', blockers: ['FEATURE_DEPENDENCY_UNAVAILABLE'] });
    expect(off.directActions.STATEMENT_IMPORT.state).toBe('UNAVAILABLE');
    expect(off.directActions.INVESTMENT_PREPARE).toMatchObject({ state: 'AVAILABLE', completionAvailable: false });
    // Feature off really refuses the action the capability reports UNAVAILABLE.
    expect((await c.send('POST', `${API}/transactions`, { ...fl[0], body: {}, idempotencyKey: key() })).status).toBe(503);
    await reboot(tm, {});
  });

  // ── Integration-environment seed (docs/admin/ADMIN_A4_A5_INTEGRATION_ENVIRONMENT.md) ──────────────────────────
  /**
   * SF_INTEGRATION_SEED=1 only (skipped in every normal run). Leaves a SYNTHETIC data set in the loopback integration
   * database for frontend work: FINANCE maker/checker staff, A3 team, two ACTIVE investor accounts with VERIFIED bank
   * records, two published products (one rollover-enabled), deposits, investments in every state, a partial redemption,
   * a due maturity, a pending withdrawal, a pending redemption request and an imported statement with matched / open /
   * duplicate items. Staff credentials (synthetic passwords + TOTP seeds) go to SF_INTEGRATION_OUT, outside the repository.
   */
  // ── 0.5.0: three distinct people, periodic interest, custom partial-principal rollover (DEC-2 #1, #2, #6) ──────────

  /** HALF_UP integer division (nearest minor unit; an exact half rounds up) — independent re-derivation. */
  const hu = (n: bigint, d: bigint) => (2n * n + d) / (2n * d);
  const dayNo = (d: Date) => BigInt(Math.round(d.getTime() / 86_400_000));
  /** Whole days from the fake clock to `d` (so that the UTC business date reaches `d`). */
  const until = (d: Date) => Math.max(0, Math.ceil((d.getTime() - t.clock.now().getTime()) / 86_400_000));

  it('FL-21 three distinct people (DEC-2 #6 design, POL-27): a money-flow approval needs an independent verification bound to the request version + payload hash; maker and approver cannot verify; stale hash, duplicates, missing permission and non money-flow requests refused', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm, { ...TERMS, tenorDays: 365 });
    await postedDeposit(tm, inv.accountId, '20000000', 'NIP-SYN-000000000021');
    const invId = await bookedInvestment(tm, inv.accountId, productId, termId, '20000000');
    tm = await later(tm, 30);
    const q = await redemptionQuote(tm.fl[0], invId, '5000000');
    const r = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_REDEMPTION', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '5000000', quoteHash: q.quote.quoteHash });
    expect([r.status, r.body.error?.code]).toEqual([202, undefined]);
    const id = r.body.data.id as string;
    const req = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });

    // Status view: required, not yet verified; the maker may not verify, a third person may.
    const sMaker = await c.send('GET', `${API}/money-flow-verifications/${id}`, tm.fl[0]);
    expect([sMaker.status, sMaker.body.data]).toEqual([200, expect.objectContaining({ required: true, requestStatus: 'PENDING', requestVersion: req.version, requestPayloadHash: req.payloadHash, verification: null, canVerify: false, blockers: ['VERIFIER_NOT_INDEPENDENT'] })]);
    const sThird = await c.send('GET', `${API}/money-flow-verifications/${id}`, tm.fl[2]);
    expect(sThird.body.data).toMatchObject({ canVerify: true, blockers: [], requiredPermission: 'money-flows.verify', stepUp: { operation: 'finance.money-flow.verify', targetType: 'admin_approval_request', targetId: id, targetVersion: req.version } });

    // Approving before any verification: A2's 403 INDEPENDENT_ACTOR_REQUIRED with the specific reason; still PENDING.
    const early = await decide(tm.fl[1], tm.f[1], id, 'approve', undefined, { verify: false });
    expect([early.status, early.body.error?.code, early.body.error?.context?.blockers]).toEqual([403, 'INDEPENDENT_ACTOR_REQUIRED', ['INDEPENDENT_VERIFICATION_REQUIRED']]);
    expect((await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    // The maker cannot verify; a hash that is not the request's is stale; no permission → 403 FORBIDDEN.
    const self = await verifyRequest(tm.fl[0], tm.f[0], id);
    expect([self.status, self.body.error?.code, self.body.error?.context?.blockers]).toEqual([403, 'VERIFIER_NOT_INDEPENDENT', ['VERIFIER_NOT_INDEPENDENT']]);
    const stale = await verifyRequest(tm.fl[2], tm.f[2], id, { hash: 'f'.repeat(64) });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
    const lm = await loginStaff(t, c, tm.mkt);
    const deny = await c.send('POST', `${API}/money-flow-verifications`, { ...lm, body: { approvalRequestId: id, requestPayloadHash: req.payloadHash, reason: 'Not my job at all.' }, idempotencyKey: key() });
    expect([deny.status, deny.body.error?.code]).toEqual([403, 'FORBIDDEN']);
    expect(await t.prisma.moneyFlowVerification.count()).toBe(0);

    // A third person verifies (201; idempotent replay returns the same record); a second verification is refused.
    const idem = key();
    const ok = await verifyRequest(tm.fl[2], tm.f[2], id, { idem });
    expect([ok.status, ok.body.error?.code]).toEqual([201, undefined]);
    expect(ok.body.data).toMatchObject({ approvalRequestId: id, action: 'INVESTMENT_REDEMPTION', targetType: 'investment', targetId: invId, targetVersion: req.version, requestPayloadHash: req.payloadHash, outcome: 'VERIFIED', verifiedByStaffId: tm.f[2].staffId, makerStaffId: tm.f[0].staffId });
    const replay = await verifyRequest(tm.fl[2], tm.f[2], id, { idem });
    expect([replay.status, replay.body.data?.verificationId]).toEqual([201, ok.body.data.verificationId]);
    const dup = await verifyRequest(tm.fl[3], tm.f[3], id);
    expect([dup.status, dup.body.error?.code]).toEqual([409, 'VERIFICATION_ALREADY_RECORDED']);
    expect(await t.prisma.moneyFlowVerification.count()).toBe(1);

    // The verifier cannot also approve; the maker cannot approve (A2 self-approval rule, unchanged).
    const asVerifier = await decide(tm.fl[2], tm.f[2], id, 'approve', undefined, { verify: false });
    expect([asVerifier.status, asVerifier.body.error?.code, asVerifier.body.error?.context?.blockers]).toEqual([403, 'INDEPENDENT_ACTOR_REQUIRED', ['VERIFIER_NOT_INDEPENDENT']]);
    // (A2 refuses the maker before any step-up is issued, exactly as in the A3 suite.)
    const asMaker = await c.send('POST', `${API}/approvals/${id}/approve`, { ...tm.fl[0], body: { reason: 'x'.repeat(12) }, idempotencyKey: key(), ifMatch: `"${(await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } })).version}"` });
    expect([asMaker.status, asMaker.body.error?.code]).toEqual([403, 'SELF_APPROVAL_FORBIDDEN']);
    expect(await t.prisma.investmentRedemption.count()).toBe(0);

    // A third distinct person approves: the redemption posts once.
    const fin = await decide(tm.fl[1], tm.f[1], id, 'approve', undefined, { verify: false });
    expect([fin.status, fin.body.error?.code]).toEqual([200, undefined]);
    expect(await t.prisma.investmentRedemption.count()).toBe(1);
    const after = await c.send('GET', `${API}/money-flow-verifications/${id}`, tm.fl[3]);
    expect(after.body.data).toMatchObject({ requestStatus: 'APPROVED', canVerify: false, stepUp: null, verification: { verificationId: ok.body.data.verificationId, verifiedByStaffId: tm.f[2].staffId } });
    expect(await ledgerBalanced()).toBe(true);

    // Two-person actions have no verification step; unknown requests are 404.
    const twoPerson = await t.prisma.adminApprovalRequest.findFirstOrThrow({ where: { action: 'TRANSACTION_APPROVE' } });
    const na = await c.send('GET', `${API}/money-flow-verifications/${twoPerson.id}`, tm.fl[2]);
    expect(na.body.data).toMatchObject({ required: false, canVerify: false, blockers: ['VERIFICATION_NOT_APPLICABLE'], stepUp: null });
    const naPost = await verifyRequest(tm.fl[2], tm.f[2], twoPerson.id);
    expect([naPost.status, naPost.body.error?.code, naPost.body.error?.context?.blockers]).toEqual([422, 'ACTION_BLOCKED', ['VERIFICATION_NOT_APPLICABLE']]);
    expect((await c.send('GET', `${API}/money-flow-verifications/00000000-0000-4000-8000-000000000000`, tm.fl[2])).status).toBe(404);
  });

  it('FL-22 quarterly periodic interest (DEC-2 #1, POL-19): schedule at booking, ACT/365 nearest kobo by cumulative difference, due-only in-order three-person settlement to investor cash (never automatic, never twice), redemption after paid interest blocked, maturity posts only the remainder', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const Q = { ...TERMS, tenorDays: 365, annualRateBps: 1200, calculationPolicyCode: 'SIMPLE_ACT365_HALFUP_V2', interestPaymentFrequency: 'QUARTERLY', termsReference: 'TS-SYN-2026-Q22' };
    const { productId, termId } = await publishedProduct(tm, Q);
    await postedDeposit(tm, inv.accountId, '100000000', 'NIP-SYN-000000000022');
    const invId = await bookedInvestment(tm, inv.accountId, productId, termId, '100000000');
    const booked = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    const P = 100_000_000n;
    const C = (end: Date) => hu(P * 1200n * (dayNo(end) - dayNo(booked.startDate!)), 3_650_000n);
    const T = (g: bigint) => hu(g * 1000n, 10_000n);
    const life = C(booked.maturityDate!);
    expect((await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } })).expectedReturnMinor?.toString()).toBe(life.toString());

    // Schedule: three interim periods (rows) + the final period; contiguous; Σ = life-time interest exactly.
    const periods = await t.prisma.investmentInterestPeriod.findMany({ where: { investmentId: invId }, orderBy: { sequence: 'asc' } });
    expect(periods.map((p) => [p.sequence, p.status, p.version, p.calculationPolicyCode])).toEqual([1, 2, 3].map((k) => [k, 'SCHEDULED', 1, 'SIMPLE_ACT365_HALFUP_V2']));
    expect(periods[0].periodStart.getTime()).toBe(booked.startDate!.getTime());
    for (const k of [1, 2]) expect(periods[k].periodStart.getTime()).toBe(periods[k - 1].periodEnd.getTime());
    const s0 = await c.send('GET', `${API}/investments/${invId}/interest-schedule`, tm.fl[2]);
    expect([s0.status, s0.body.data]).toEqual([200, expect.objectContaining({ frequency: 'QUARTERLY', dayCountConvention: 'ACT_365', roundingMode: 'HALF_UP', outstandingPrincipalMinor: '100000000', lifetimeInterestMinor: life.toString(), paidGrossMinor: '0' })]);
    const e0 = s0.body.data.entries as Array<Record<string, any>>;
    expect(e0.map((e) => e.state)).toEqual(['SCHEDULED', 'SCHEDULED', 'SCHEDULED', 'FINAL']);
    expect(e0.reduce((a, e) => a + BigInt(e.grossInterestMinor), 0n)).toBe(life);
    expect(e0[0]).toMatchObject({ grossInterestMinor: C(periods[0].periodEnd).toString(), estimated: true, availableActions: { INTEREST_PAYMENT_SETTLEMENT: { state: 'BLOCKED', blockers: expect.arrayContaining(['INTEREST_PERIOD_NOT_DUE']) } } });
    const ask = (k: number, who: number, version = 1) =>
      makerRequest(tm.fl[who], tm.f[who], 'INTEREST_PAYMENT_SETTLEMENT', 'investment_interest_period', periods[k].id, version, `interest-periods/${periods[k].id}/change-requests`, { action: 'INTEREST_PAYMENT_SETTLEMENT', reason: `Quarter ${k + 1} interest is due (synthetic).` });
    const notDue = await ask(0, 0);
    expect([notDue.status, notDue.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['INTEREST_PERIOD_NOT_DUE'])]);

    // Period 1 due: nothing happens by itself; a three-person settlement credits the net interest to investor cash.
    tm = await later(tm, until(periods[0].periodEnd));
    expect((await t.prisma.investmentInterestPeriod.findUniqueOrThrow({ where: { id: periods[0].id } })).status).toBe('SCHEDULED');
    const g1 = C(periods[0].periodEnd);
    const t1 = T(g1);
    const r1 = await ask(0, 0);
    expect([r1.status, r1.body.error?.code]).toEqual([202, undefined]);
    expect(r1.body.data.details).toMatchObject({ periodId: periods[0].id, sequence: 1, principalMinor: '100000000', grossInterestMinor: g1.toString(), taxWithheldMinor: t1.toString(), netInterestMinor: (g1 - t1).toString(), requiresIndependentVerification: true });
    const unverified = await decide(tm.fl[1], tm.f[1], r1.body.data.id, 'approve', undefined, { verify: false });
    expect([unverified.status, unverified.body.error?.context?.blockers]).toEqual([403, ['INDEPENDENT_VERIFICATION_REQUIRED']]);
    const d1 = await decide(tm.fl[1], tm.f[1], r1.body.data.id);
    expect([d1.status, d1.body.error?.code, d1.body.error?.context]).toEqual([200, undefined, undefined]);
    const p1 = await t.prisma.investmentInterestPeriod.findUniqueOrThrow({ where: { id: periods[0].id } });
    expect([p1.status, p1.version, p1.grossInterestMinor?.toString(), p1.taxWithheldMinor?.toString(), p1.settlementApprovalId]).toEqual(['SETTLED', 2, g1.toString(), t1.toString(), r1.body.data.id]);
    const j1 = await journalOf('INTEREST_PAYMENT', periods[0].id);
    expect([j1.balanced, j1.by['DR 5010'], j1.by['CR 2310'], j1.by['CR 2010'], j1.journal.postingTemplate]).toEqual([true, g1.toString(), t1.toString(), (g1 - t1).toString(), 'INTEREST_PAYMENT_SETTLED']);
    let pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect([pos.cashMinor.toString(), pos.principalMinor.toString()]).toEqual([(g1 - t1).toString(), '100000000']);
    // Never twice; redemption after paid periodic interest stays blocked (no silent claw-back).
    const twice = await ask(0, 2, 2);
    expect([twice.status, twice.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['INTEREST_PERIOD_NOT_SCHEDULED'])]);
    const rq = await redemptionQuote(tm.fl[0], invId, '10000000');
    expect([rq.canRequest, rq.blockers]).toEqual([false, expect.arrayContaining(['PAID_INTEREST_PENALTY_POLICY_PENDING'])]);

    // At maturity: the maturity waits for the due periods; they settle strictly in order.
    tm = await later(tm, until(booked.maturityDate!));
    const m0 = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    const early = await makerRequest(tm.fl[0], tm.f[0], 'MATURITY_SETTLEMENT', 'investment_maturity', m0.id, m0.version, `maturities/${m0.id}/change-requests`, { action: 'MATURITY_SETTLEMENT', reason: 'Maturity reached.' });
    expect([early.status, early.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['INTEREST_PERIOD_UNPAID'])]);
    const outOfOrder = await ask(2, 0);
    expect([outOfOrder.status, outOfOrder.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['PREVIOUS_INTEREST_PERIOD_UNPAID'])]);
    await approved(tm, 1, 2, 'INTEREST_PAYMENT_SETTLEMENT', 'investment_interest_period', periods[1].id, 1, `interest-periods/${periods[1].id}/change-requests`, { reason: 'Quarter 2 interest is due (synthetic).' });
    await approved(tm, 2, 3, 'INTEREST_PAYMENT_SETTLEMENT', 'investment_interest_period', periods[2].id, 1, `interest-periods/${periods[2].id}/change-requests`, { reason: 'Quarter 3 interest is due (synthetic).' });
    const g2 = C(periods[1].periodEnd) - g1;
    const g3 = C(periods[2].periodEnd) - C(periods[1].periodEnd);
    const after3 = await t.prisma.investmentInterestPeriod.findMany({ where: { investmentId: invId }, orderBy: { sequence: 'asc' } });
    expect(after3.map((p) => [p.status, p.grossInterestMinor?.toString(), p.taxWithheldMinor?.toString()])).toEqual([
      ['SETTLED', g1.toString(), t1.toString()],
      ['SETTLED', g2.toString(), (T(C(periods[1].periodEnd)) - t1).toString()],
      ['SETTLED', g3.toString(), (T(C(periods[2].periodEnd)) - T(C(periods[1].periodEnd))).toString()],
    ]);

    // Maturity posts principal + ONLY the remainder: Σ periodic + remainder = life-time interest (and tax) exactly.
    const paidG = C(periods[2].periodEnd);
    const paidT = T(paidG);
    const m1 = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    await approved(tm, 0, 1, 'MATURITY_SETTLEMENT', 'investment_maturity', m1.id, m1.version, `maturities/${m1.id}/change-requests`, { reason: 'Maturity reached.' });
    const ms = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { id: m1.id } });
    expect([ms.status, ms.actualReturnMinor?.toString(), ms.periodicInterestPaidMinor.toString(), ms.periodicTaxPaidMinor.toString(), ms.taxWithheldMinor?.toString()]).toEqual(['SETTLED', life.toString(), paidG.toString(), paidT.toString(), T(life).toString()]);
    const jm = await journalOf('MATURITY_SETTLEMENT', m1.id);
    expect([jm.balanced, jm.by['DR 2020'], jm.by['DR 5010'], jm.by['CR 2310']]).toEqual([true, '100000000', (life - paidG).toString(), (T(life) - paidT).toString()]);
    pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect([pos.cashMinor.toString(), pos.principalMinor.toString()]).toEqual([(P + life - T(life)).toString(), '0']);
    const s1 = await c.send('GET', `${API}/investments/${invId}/interest-schedule`, tm.fl[2]);
    expect(s1.body.data).toMatchObject({ status: 'MATURED', paidGrossMinor: paidG.toString(), paidTaxMinor: paidT.toString() });
    expect((s1.body.data.entries as Array<Record<string, unknown>>).map((e) => e.state)).toEqual(['SETTLED', 'SETTLED', 'SETTLED', 'FINAL']);
    expect(await t.prisma.moneyFlowVerification.count()).toBe(4); // 3 periods + maturity, each by a third person
    expect(await ledgerBalanced()).toBe(true);
  });

  it('FL-23 custom partial-principal rollover (DEC-2 #2): amount bound to quote, terms and consent; remainder + net interest to investor cash; out-of-bounds, missing consent, stale, changed quote, conflicting and concurrent approvals refused; posts once', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const src = await publishedProduct(tm, { ...TERMS, tenorDays: 1, rolloverOptions: ['PRINCIPAL_ONLY', 'CUSTOM_PARTIAL_PRINCIPAL'], termsReference: 'TS-SYN-2026-023S' });
    const tgt = await publishedProduct(tm, { ...TERMS, tenorDays: 182, annualRateBps: 1250, calculationPolicyCode: 'SIMPLE_ACT365_HALFUP_V2', termsReference: 'TS-SYN-2026-023T' });
    const targetHash = (await t.prisma.productTermVersion.findUniqueOrThrow({ where: { id: tgt.termId } })).contentHash;
    await postedDeposit(tm, inv.accountId, '50000000', 'NIP-SYN-000000000023');
    const invId = await bookedInvestment(tm, inv.accountId, src.productId, src.termId, '50000000');
    const m0 = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    tm = await later(tm, 2);
    const quote = (amount: string | null, option = 'CUSTOM_PARTIAL_PRINCIPAL') =>
      c.send('GET', `${API}/investments/${invId}/rollover-quote?option=${option}&targetTermVersionId=${tgt.termId}${amount === null ? '' : `&rolloverPrincipalMinor=${amount}`}`, tm.fl[0]);

    // Bounds: 0 / negative / not a CUSTOM option → 400; above the source principal → ROLLOVER_AMOUNT_INVALID; below the target minimum → AMOUNT_BELOW_MINIMUM.
    expect((await quote('0')).status).toBe(400);
    expect((await quote('-5')).status).toBe(400);
    expect((await quote('30000000', 'PRINCIPAL_ONLY')).status).toBe(400);
    const over = await quote('50000001');
    expect([over.status, over.body.data.canRequest, over.body.data.blockers]).toEqual([200, false, expect.arrayContaining(['ROLLOVER_AMOUNT_INVALID'])]);
    const below = await quote('5000000');
    expect([below.body.data.canRequest, below.body.data.blockers]).toEqual([false, expect.arrayContaining(['AMOUNT_BELOW_MINIMUM'])]);
    const missing = await quote(null);
    expect(missing.body.data.blockers).toEqual(expect.arrayContaining(['ROLLOVER_AMOUNT_INVALID']));

    const gross = BigInt(m0.expectedReturnMinor!);
    const tax = (gross * 1000n) / 10_000n; // source term: synthetic ACT/365 FLOOR
    const qr = await quote('30000000');
    expect([qr.status, qr.body.data.blockers, qr.body.data.canRequest]).toEqual([200, [], true]);
    expect(qr.body.data.quote).toMatchObject({ option: 'CUSTOM_PARTIAL_PRINCIPAL', rolloverPrincipalMinor: '30000000', newPrincipalMinor: '30000000', cashCreditMinor: (20_000_000n + gross - tax).toString(), grossInterestMinor: gross.toString(), taxWithheldMinor: tax.toString(), periodicInterestPaidMinor: '0' });
    const quoteHash = qr.body.data.quote.quoteHash as string;
    const q25 = await quote('25000000');
    expect(q25.body.data.quote.quoteHash).not.toBe(quoteHash); // the amount is part of the quote
    const consent = { method: 'SIGNED_INSTRUCTION', reference: 'CONSENT-SYN-0023', termsContentHash: targetHash, consentedAt: t.clock.now().toISOString() };
    const body = (o: Record<string, unknown> = {}) => ({ action: 'INVESTMENT_ROLLOVER', reason: 'Investor instructed a partial rollover.', option: 'CUSTOM_PARTIAL_PRINCIPAL', targetTermVersionId: tgt.termId, rolloverPrincipalMinor: '30000000', quoteHash, consent, ...o });
    const v = await invVersion(invId);
    const ask = (b: Record<string, unknown>, who = 0, ifMatch?: string) => makerRequest(tm.fl[who], tm.f[who], 'INVESTMENT_ROLLOVER', 'investment', invId, v, `investments/${invId}/change-requests`, b, ifMatch ? { ifMatch } : {});

    const noConsent = body() as Record<string, unknown>;
    delete noConsent.consent;
    expect((await ask(noConsent)).status).toBe(400);
    const noAmount = body() as Record<string, unknown>;
    delete noAmount.rolloverPrincipalMinor;
    expect((await ask(noAmount)).status).toBe(400);
    expect((await ask(body({ option: 'PRINCIPAL_ONLY' }))).status).toBe(400); // an amount with a standard option
    const overReq = await ask(body({ rolloverPrincipalMinor: '50000001' }));
    expect([overReq.status, overReq.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['ROLLOVER_AMOUNT_INVALID'])]);
    const changed = await ask(body({ rolloverPrincipalMinor: '25000000' })); // the 30M quote hash with another amount
    expect([changed.status, changed.body.error?.context?.blockers]).toEqual([422, ['QUOTE_CHANGED']]);
    const stale = await ask(body(), 0, `"${v - 1}"`);
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);

    const r = await ask(body());
    expect([r.status, r.body.error?.code]).toEqual([202, undefined]);
    expect(r.body.data.details).toMatchObject({ option: 'CUSTOM_PARTIAL_PRINCIPAL', rolloverPrincipalMinor: '30000000', newPrincipalMinor: '30000000', cashCreditMinor: (20_000_000n + gross - tax).toString(), consent: { reference: 'CONSENT-SYN-0023' } });
    expect((await ask(body(), 1)).status).toBe(409); // duplicate pending request
    const red = await makerRequest(tm.fl[1], tm.f[1], 'INVESTMENT_REDEMPTION', 'investment', invId, v, `investments/${invId}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '50000000', quoteHash: 'd'.repeat(64) });
    expect([red.status, red.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['CONFLICTING_REQUEST_PENDING'])]);

    // Verified by a third person, then two different approvers race: exactly one approval executes.
    const vr = await verifyRequest(tm.fl[2], tm.f[2], r.body.data.id);
    expect(vr.status).toBe(201);
    const [a, b] = await Promise.all([decide(tm.fl[1], tm.f[1], r.body.data.id, 'approve', undefined, { verify: false }), decide(tm.fl[3], tm.f[3], r.body.data.id, 'approve', undefined, { verify: false })]);
    expect([a.status, b.status].filter((x) => x === 200)).toHaveLength(1);
    expect([a.status, b.status].filter((x) => x !== 200).every((x) => x === 409)).toBe(true);

    const ro = await t.prisma.investmentRollover.findUniqueOrThrow({ where: { sourceInvestmentId: invId } });
    const next = await t.prisma.investment.findUniqueOrThrow({ where: { id: ro.newInvestmentId } });
    expect([ro.option, ro.rolloverPrincipalMinor?.toString(), ro.newPrincipalMinor.toString(), ro.cashCreditMinor.toString(), ro.calculationPolicyCode, ro.periodicInterestPaidMinor.toString()]).toEqual(['CUSTOM_PARTIAL_PRINCIPAL', '30000000', '30000000', (20_000_000n + gross - tax).toString(), 'SYNTHETIC_SIMPLE_ACT365_FLOOR', '0']);
    expect([next.status, next.amountInvestedMinor?.toString(), next.productTermVersionId]).toEqual(['BOOKED', '30000000', tgt.termId]);
    const nm = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: next.id } });
    expect(nm.expectedReturnMinor?.toString()).toBe(hu(30_000_000n * 1250n * 182n, 3_650_000n).toString()); // target policy: ACT/365 nearest kobo
    const j = await journalOf('INVESTMENT_ROLLOVER', ro.id);
    expect([j.balanced, j.by['DR 5010'], j.by['CR 2310']]).toEqual([true, gross.toString(), tax.toString()]);
    expect(await t.prisma.ledgerJournal.count({ where: { sourceType: 'INVESTMENT_ROLLOVER' } })).toBe(1);
    const pos = await t.prisma.ledgerPosition.findFirstOrThrow({ where: { investmentAccountId: inv.accountId, currency: 'NGN' } });
    expect([pos.cashMinor.toString(), pos.principalMinor.toString()]).toEqual([(20_000_000n + gross - tax).toString(), '30000000']);
    // Double post: the source is no longer BOOKED.
    const again = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_ROLLOVER', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, body());
    expect([again.status, again.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['INVESTMENT_NOT_BOOKED'])]);
    expect(await ledgerBalanced()).toBe(true);
  });

  it('FL-24 term-policy versioning (POL-23, POL-22, DEC-2 #1): a new term version cannot select the SUPERSEDED floor policy (create, draft edit, terms change); the three DEC-2 policies are selectable; SEMI_ANNUAL saves as a draft but cannot be approved (no schedule is invented)', async () => {
    const tm = await team();
    const draft = (ref: string, over: Record<string, unknown>) =>
      c.send('POST', `${API}/products`, { ...tm.fl[0], body: { name: `Synthetic ${ref}`, solutionCode: 'FIXED_NOTE', terms: { ...TERMS, termsReference: ref, ...over } }, idempotencyKey: key() });
    // SUPERSEDED on create: refused before anything is stored.
    const sup = await draft('TS-SYN-2026-024S', { calculationPolicyCode: 'SIMPLE_ACT365_FLOOR_V1' });
    expect([sup.status, sup.body.error?.code, sup.body.error?.context?.blockers]).toEqual([422, 'ACTION_BLOCKED', ['CALCULATION_POLICY_SUPERSEDED']]);
    expect(await t.prisma.productTermVersion.count({ where: { termsReference: 'TS-SYN-2026-024S' } })).toBe(0);
    // The three DEC-2 policies (ACT/365 default, ACT/360, ACT/366-leap; nearest kobo) are selectable for new versions.
    for (const [i, code, dc] of [[1, 'SIMPLE_ACT365_HALFUP_V2', 'ACT_365'], [2, 'SIMPLE_ACT360_HALFUP_V1', 'ACT_360'], [3, 'SIMPLE_ACT366LEAP_HALFUP_V1', 'ACT_366_LEAP']] as const) {
      const ok = await draft(`TS-SYN-2026-024${i}`, { calculationPolicyCode: code });
      expect([ok.status, ok.body.error?.code]).toEqual([201, undefined]);
      expect(ok.body.data.terms.draft).toMatchObject({ calculationPolicyCode: code, calculationPolicyStatus: 'PRINCIPLE_APPROVED', dayCountConvention: dc, roundingMode: 'HALF_UP' });
    }
    // SUPERSEDED on a draft edit: refused; the draft keeps its policy.
    const d1 = await t.prisma.productTermVersion.findFirstOrThrow({ where: { termsReference: 'TS-SYN-2026-0241' } });
    const p1 = await t.prisma.product.findUniqueOrThrow({ where: { id: d1.productId } });
    const edit = await c.send('PATCH', `${API}/products/${p1.id}/draft`, { ...tm.fl[0], body: { terms: { ...TERMS, termsReference: 'TS-SYN-2026-0241', calculationPolicyCode: 'SIMPLE_ACT365_FLOOR_V1' } }, idempotencyKey: key(), ifMatch: `"${p1.version}"` });
    expect([edit.status, edit.body.error?.context?.blockers]).toEqual([422, ['CALCULATION_POLICY_SUPERSEDED']]);
    expect((await t.prisma.productTermVersion.findUniqueOrThrow({ where: { id: d1.id } })).calculationPolicyCode).toBe('SIMPLE_ACT365_HALFUP_V2');
    // SEMI_ANNUAL: the draft is stored, but approval is blocked (INTEREST_FREQUENCY_NOT_SUPPORTED); nothing is scheduled.
    const semi = await draft('TS-SYN-2026-024H', { calculationPolicyCode: 'SIMPLE_ACT365_HALFUP_V2', interestPaymentFrequency: 'SEMI_ANNUAL' });
    expect([semi.status, semi.body.error?.code]).toEqual([201, undefined]);
    const ps = await t.prisma.product.findUniqueOrThrow({ where: { id: semi.body.data.productId } });
    const ap = await makerRequest(tm.fl[0], tm.f[0], 'PRODUCT_APPROVE', 'product', ps.id, ps.version, `products/${ps.id}/change-requests`, { action: 'PRODUCT_APPROVE', reason: 'Terms checked against the term sheet.', productTermVersionId: semi.body.data.terms.draft.productTermVersionId });
    expect([ap.status, ap.body.error?.code, ap.body.error?.context?.blockers]).toEqual([422, 'ACTION_BLOCKED', expect.arrayContaining(['INTEREST_FREQUENCY_NOT_SUPPORTED'])]);
    // SUPERSEDED in a PRODUCT_TERMS_CHANGE proposal on a published product: refused before a request exists.
    const pub = await publishedProduct(tm);
    const pv = await t.prisma.product.findUniqueOrThrow({ where: { id: pub.productId } });
    const before = await t.prisma.adminApprovalRequest.count({ where: { action: 'PRODUCT_TERMS_CHANGE' } });
    const tc = await makerRequest(tm.fl[0], tm.f[0], 'PRODUCT_TERMS_CHANGE', 'product', pv.id, pv.version, `products/${pv.id}/change-requests`, { action: 'PRODUCT_TERMS_CHANGE', reason: 'New term version for the next issue.', terms: { ...TERMS, termsReference: 'TS-SYN-2026-024T', calculationPolicyCode: 'SIMPLE_ACT365_FLOOR_V1' } });
    expect([tc.status, tc.body.error?.context?.blockers]).toEqual([422, ['CALCULATION_POLICY_SUPERSEDED']]);
    expect(await t.prisma.adminApprovalRequest.count({ where: { action: 'PRODUCT_TERMS_CHANGE' } })).toBe(before);
  });

  // ── 0.5.1 acceptance closeout ─────────────────────────────────────────────────────────────────────────────────

  const DAY_MS = 86_400_000;
  const dayIso = (d: Date) => d.toISOString().slice(0, 10);
  const shiftDays = (d: unknown, days: number) => new Date((d as Date).getTime() + days * DAY_MS);
  /** Days from `from` to the first 15 March of a leap year after it (≥ 100): the term spans a 1 January AND a 29 February. */
  const leapTenor = (from: Date) => {
    for (let y = from.getUTCFullYear() + 1; ; y += 1) {
      if (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) {
        const d = Math.round((Date.UTC(y, 2, 15) - from.getTime()) / DAY_MS);
        if (d >= 100) return d;
      }
    }
  };

  type Tamper = {
    model: 'investment' | 'investmentMaturity' | 'investmentRollover';
    op: 'create' | 'update';
    when?: (d: Record<string, unknown>) => boolean;
    /** Alters the row data in place and returns the same change as evidence claims. */
    change: (d: Record<string, unknown>) => Record<string, unknown>;
  };

  /**
   * Runs `fn` with the APPLICATION's own Prisma transactions wrapped: each armed write (model.op) is altered just before it
   * reaches the database and re-sealed with the application's evidence key, keeping the claim's extra bindings. The
   * evidence is otherwise valid and the journal still matches, so only the database's own checks stand between the altered
   * figure and a commit. Returns what the database said inside the application's transaction.
   */
  async function tampered<T>(tampers: Tamper[], fn: () => Promise<T>): Promise<{ result: T; dbErrors: string[]; applied: number }> {
    const appDb = t.app.get(PrismaService);
    const ev = t.app.get(AuthzEvidenceService);
    const original = appDb.$transaction.bind(appDb) as (...a: unknown[]) => Promise<unknown>;
    const dbErrors: string[] = [];
    let applied = 0;
    const reseal = (evidence: string, patch: Record<string, unknown>) => {
      const claim = JSON.parse(Buffer.from(evidence.split('.')[2], 'base64url').toString('utf8'));
      return ev.seal(claim.t, claim.op, claim.id, { ...claim.c, ...patch }, claim.x);
    };
    const bindFn = (target: object, v: unknown) => (typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v);
    const wrapModel = (delegate: object, list: Tamper[]) =>
      new Proxy(delegate, {
        get(target, op) {
          const f = (target as Record<string | symbol, unknown>)[op];
          const armed = list.filter((x) => x.op === op);
          if (!armed.length || typeof f !== 'function') return bindFn(target, f);
          return async (args: { data: Record<string, unknown> }) => {
            for (const x of armed) {
              if (x.when && !x.when(args.data)) continue;
              const patch = x.change(args.data);
              args.data.authzEvidence = reseal(String(args.data.authzEvidence), patch);
              applied += 1;
            }
            return (f as (a: unknown) => Promise<unknown>).call(target, args);
          };
        },
      });
    const wrapTx = (tx: object) =>
      new Proxy(tx, {
        get(target, prop) {
          const v = (target as Record<string | symbol, unknown>)[prop];
          const list = tampers.filter((x) => x.model === prop);
          return list.length ? wrapModel(v as object, list) : bindFn(target, v);
        },
      });
    const spy = jest.spyOn(appDb, '$transaction').mockImplementation(((arg: unknown, opts?: unknown) => {
      if (typeof arg !== 'function') return original(arg, opts);
      return original(async (tx: object) => {
        try {
          return await (arg as (x: unknown) => Promise<unknown>)(wrapTx(tx));
        } catch (e) {
          dbErrors.push(String((e as Error).message));
          throw e;
        }
      }, opts);
    }) as never);
    try {
      return { result: await fn(), dbErrors, applied };
    } finally {
      spy.mockRestore();
    }
  }

  /** The recorded schedule of an investment next to the one derived from its term version and its scheduling approval. */
  async function scheduleOf(invId: string) {
    const i = await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } });
    const m = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    const tv = await t.prisma.productTermVersion.findUniqueOrThrow({ where: { id: i.productTermVersionId } });
    const ar = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: m.scheduleApprovalId as string } });
    const start = utcDate(ar.executedAt!);
    const due = addDays(start, tv.tenorDays!);
    const ref = termInterest(tv.calculationPolicyCode, BigInt(m.principalMinor), tv.annualRateBps!, tv.tenorDays!, start, due);
    const [{ v }] = await t.prisma.$queryRawUnsafe<Array<{ v: string }>>(
      `SELECT "a4a5_interest_minor"($1::text, $2::bigint, $3::int, $4::date, $5::date)::text AS v`,
      tv.calculationPolicyCode, m.principalMinor.toString(), tv.annualRateBps, dayIso(start), dayIso(due),
    );
    return {
      actual: { policy: m.calculationPolicyCode, start: dayIso(i.startDate!), due: dayIso(m.dueDate), maturityDate: dayIso(i.maturityDate!), bookedAt: i.bookedAt!.getTime(), expected: m.expectedReturnMinor?.toString() ?? null },
      wanted: { policy: tv.calculationPolicyCode, start: dayIso(start), due: dayIso(due), maturityDate: dayIso(due), bookedAt: ar.executedAt!.getTime(), expected: ref.toString() },
      sql: v,
      tenorDays: tv.tenorDays!,
    };
  }

  it('FL-25 maturity schedule binding (0.5.1 finding 2a, migration 28): booking and rollover record exactly the term policy, start / due dates and expected return — NULL, ±1 kobo, another policy or shifted dates with otherwise valid evidence are refused by the new check with nothing posted; every policy, leap day and year boundary', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const today = utcDate(t.clock.now());
    const TL = leapTenor(today);
    // Booking cases: SIMPLE_ACT365_HALFUP_V2 over a 1 January and a 29 February.
    const hv2 = await publishedProduct(tm, { ...TERMS, tenorDays: TL, annualRateBps: 1250, calculationPolicyCode: 'SIMPLE_ACT365_HALFUP_V2', termsReference: 'TS-SYN-2026-B25' });
    // Legitimate bookings of the other policies (ACT/360 with a quarterly interest schedule; ACT/366-leap; the synthetic floor).
    const a360 = await publishedProduct(tm, { ...TERMS, tenorDays: TL, annualRateBps: 1300, calculationPolicyCode: 'SIMPLE_ACT360_HALFUP_V1', interestPaymentFrequency: 'QUARTERLY', termsReference: 'TS-SYN-2026-Q25' });
    const a366 = await publishedProduct(tm, { ...TERMS, tenorDays: TL, annualRateBps: 1175, calculationPolicyCode: 'SIMPLE_ACT366LEAP_HALFUP_V1', termsReference: 'TS-SYN-2026-L25' });
    const syn = await publishedProduct(tm, { ...TERMS, tenorDays: 1, rolloverOptions: ['PRINCIPAL_ONLY'], termsReference: 'TS-SYN-2026-S25' });
    await postedDeposit(tm, inv.accountId, '300000000', 'NIP-SYN-000000000025');

    const MATURITY_CHECK = /SCHEDULE_TERMS_MISMATCH: maturity of .* must record the term policy, due date and expected return/;
    const BOOKED_CHECK = /SCHEDULE_TERMS_MISMATCH: investment .* is BOOKED on the booking approval date/;
    const ROLLOVER_START = /SCHEDULE_TERMS_MISMATCH: rolled-over investment .* starts on the rollover value date/;

    const onMaturity = (change: Tamper['change']): Tamper => ({ model: 'investmentMaturity', op: 'create', change });
    const onBooking = (change: Tamper['change']): Tamper => ({ model: 'investment', op: 'update', when: (d) => d.status === 'BOOKED', change });
    const onNewInvestment = (change: Tamper['change']): Tamper => ({ model: 'investment', op: 'create', when: (d) => d.rolledOverFromInvestmentId != null, change });
    const onRollover = (change: Tamper['change']): Tamper => ({ model: 'investmentRollover', op: 'create', change });
    const kobo = (k: bigint) => onMaturity((d) => {
      d.expectedReturnMinor = BigInt(d.expectedReturnMinor as bigint) + k;
      return { expectedReturnMinor: Number(d.expectedReturnMinor) };
    });
    const noReturn = onMaturity((d) => {
      d.expectedReturnMinor = null;
      return { expectedReturnMinor: null };
    });
    const policy = (code: string, recompute: { bps: number; tenor: number } | null) => onMaturity((d) => {
      d.calculationPolicyCode = code;
      if (recompute) d.expectedReturnMinor = termInterest(code, BigInt(d.principalMinor as bigint), recompute.bps, recompute.tenor, shiftDays(d.dueDate, -recompute.tenor), d.dueDate as Date);
      return { calculationPolicyCode: code, expectedReturnMinor: Number(d.expectedReturnMinor) };
    });
    /** The maturity moved by `days`, its expected return recomputed for the moved period under `code` (self-consistent). */
    const moveMaturity = (days: number, code: string, bps: number, tenor: number) => onMaturity((d) => {
      d.dueDate = shiftDays(d.dueDate, days);
      d.expectedReturnMinor = termInterest(code, BigInt(d.principalMinor as bigint), bps, tenor, shiftDays(d.dueDate, -tenor), d.dueDate as Date);
      return { dueDate: dayIso(d.dueDate as Date), expectedReturnMinor: Number(d.expectedReturnMinor) };
    });
    const moveDates = (on: (c: Tamper['change']) => Tamper, start: number, maturity: number) => on((d) => {
      const out: Record<string, unknown> = {};
      if (start) { d.startDate = shiftDays(d.startDate, start); out.startDate = dayIso(d.startDate as Date); }
      if (maturity) { d.maturityDate = shiftDays(d.maturityDate, maturity); out.maturityDate = dayIso(d.maturityDate as Date); }
      return out;
    });
    const moveBookedAt = (on: (c: Tamper['change']) => Tamper, ms: number) => on((d) => {
      d.bookedAt = new Date((d.bookedAt as Date).getTime() + ms);
      return { bookedAt: (d.bookedAt as Date).getTime() };
    });

    // ── Booking: one FUNDED investment and PENDING INVESTMENT_BOOK request per case ──
    const BOOK: Array<{ name: string; tampers: Tamper[]; refusedBy: RegExp }> = [
      { name: 'expected return NULL', tampers: [noReturn], refusedBy: MATURITY_CHECK },
      { name: 'expected return +1 kobo', tampers: [kobo(1n)], refusedBy: MATURITY_CHECK },
      { name: 'expected return -1 kobo', tampers: [kobo(-1n)], refusedBy: MATURITY_CHECK },
      { name: 'another policy, same figure', tampers: [policy('SIMPLE_ACT360_HALFUP_V1', null)], refusedBy: MATURITY_CHECK },
      { name: 'another policy, its own figure', tampers: [policy('SIMPLE_ACT360_HALFUP_V1', { bps: 1250, tenor: TL })], refusedBy: MATURITY_CHECK },
      { name: 'due date +1 day (maturity and investment agree)', tampers: [onMaturity((d) => { d.dueDate = shiftDays(d.dueDate, 1); return { dueDate: dayIso(d.dueDate as Date) }; }), moveDates(onBooking, 0, 1)], refusedBy: MATURITY_CHECK },
      { name: 'schedule shifted one day earlier (self-consistent)', tampers: [moveMaturity(-1, 'SIMPLE_ACT365_HALFUP_V2', 1250, TL), moveDates(onBooking, -1, -1)], refusedBy: MATURITY_CHECK },
      { name: 'investment start date -1 day', tampers: [moveDates(onBooking, -1, 0)], refusedBy: BOOKED_CHECK },
      { name: 'bookedAt not the approval instant', tampers: [moveBookedAt(onBooking, -DAY_MS)], refusedBy: BOOKED_CHECK },
    ];
    const bookRows: Array<{ invId: string; requestId: string }> = [];
    for (let k = 0; k < BOOK.length; k += 1) {
      const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: inv.accountId, productId: hv2.productId, productTermVersionId: hv2.termId, requestedAmountMinor: String(10_000_003 + k * 2), currency: 'NGN' }, idempotencyKey: key() });
      expect([cr.status, cr.body.error?.code]).toEqual([201, undefined]);
      const invId = cr.body.data.investmentId as string;
      await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Suitability and terms checked.' });
      await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Available cash verified.' });
      const r = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_BOOK', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { action: 'INVESTMENT_BOOK', reason: 'Book the funded investment.' });
      expect([r.status, r.body.error?.code]).toEqual([202, undefined]);
      bookRows.push({ invId, requestId: r.body.data.id as string });
    }
    tm = await later(tm, 0); // fresh sessions after the long set-up (idle timeout)
    const bookOutcomes: Array<Record<string, unknown>> = [];
    for (let k = 0; k < BOOK.length; k += 1) {
      const { invId, requestId } = bookRows[k];
      const res = await tampered(BOOK[k].tampers, () => decide(tm.fl[3], tm.f[3], requestId));
      const req = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: requestId } });
      bookOutcomes.push({
        case: BOOK[k].name,
        status: res.result.status,
        altered: res.applied > 0, // (a later alteration never runs once an earlier write is refused)
        refusedByScheduleBinding: res.dbErrors.some((m) => BOOK[k].refusedBy.test(m)),
        request: [req.status, req.version],
        investment: (await t.prisma.investment.findUniqueOrThrow({ where: { id: invId } })).status,
        journals: await t.prisma.ledgerJournal.count({ where: { approvalRequestId: requestId } }),
        maturities: await t.prisma.investmentMaturity.count({ where: { investmentId: invId } }),
        reservation: (await t.prisma.ledgerReservation.findFirstOrThrow({ where: { sourceType: 'INVESTMENT', sourceId: invId } })).status,
      });
    }
    expect(bookOutcomes).toEqual(BOOK.map((b) => ({ case: b.name, status: 500, altered: true, refusedByScheduleBinding: true, request: ['PENDING', 1], investment: 'FUNDED', journals: 0, maturities: 0, reservation: 'ACTIVE' })));
    tm = await later(tm, 0);
    // The same requests, unaltered: each books, with exactly the derived schedule (leap day + year boundary, HALF_UP).
    for (const { invId, requestId } of bookRows) {
      const ok = await decide(tm.fl[3], tm.f[3], requestId);
      expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
      const s = await scheduleOf(invId);
      expect(s.actual).toEqual(s.wanted);
      expect([s.sql, s.tenorDays]).toEqual([s.wanted.expected, TL]);
    }

    // ── Legitimate bookings under the other policies (ACT/360 + quarterly schedule, ACT/366-leap, synthetic floor) ──
    for (const [p, amount] of [[a360, '20000001'], [a366, '33333333'], [syn, '12345679']] as const) {
      const id = await bookedInvestment(tm, inv.accountId, p.productId, p.termId, amount);
      const s = await scheduleOf(id);
      expect(s.actual).toEqual(s.wanted);
      expect(s.sql).toBe(s.wanted.expected);
    }
    const a360Inv = await t.prisma.investment.findFirstOrThrow({ where: { productTermVersionId: a360.termId } });
    expect(await t.prisma.investmentInterestPeriod.count({ where: { investmentId: a360Inv.id } })).toBeGreaterThan(0);

    // ── Rollover: sources (synthetic floor, 1 day) into an ACT/366-leap target over a 1 January and a 29 February ──
    const ROLL_CASES = 7;
    const sources: string[] = [];
    for (let k = 0; k <= ROLL_CASES; k += 1) sources.push(await bookedInvestment(tm, inv.accountId, syn.productId, syn.termId, String(10_000_000 + k)));
    tm = await later(tm, 2);
    const rollDay = utcDate(t.clock.now());
    const TLR = leapTenor(rollDay);
    const tgt = await publishedProduct(tm, { ...TERMS, tenorDays: TLR, annualRateBps: 1175, calculationPolicyCode: 'SIMPLE_ACT366LEAP_HALFUP_V1', termsReference: 'TS-SYN-2026-R25' });
    const tgtHash = (await t.prisma.productTermVersion.findUniqueOrThrow({ where: { id: tgt.termId } })).contentHash;
    const ROLL: Array<{ name: string; tampers: Tamper[]; refusedBy: RegExp }> = [
      { name: 'expected return +1 kobo', tampers: [kobo(1n)], refusedBy: MATURITY_CHECK },
      { name: 'expected return -1 kobo', tampers: [kobo(-1n)], refusedBy: MATURITY_CHECK },
      { name: 'expected return NULL', tampers: [noReturn], refusedBy: MATURITY_CHECK },
      { name: 'another policy, same figure', tampers: [policy('SIMPLE_ACT365_HALFUP_V2', null)], refusedBy: MATURITY_CHECK },
      { name: 'new investment one day later (self-consistent schedule)', tampers: [moveDates(onNewInvestment, 1, 1), moveMaturity(1, 'SIMPLE_ACT366LEAP_HALFUP_V1', 1175, TLR)], refusedBy: ROLLOVER_START },
      { name: 'new investment and rollover value date one day later', tampers: [moveDates(onNewInvestment, 1, 1), moveMaturity(1, 'SIMPLE_ACT366LEAP_HALFUP_V1', 1175, TLR), onRollover((d) => { d.valueDate = shiftDays(d.valueDate, 1); return { valueDate: dayIso(d.valueDate as Date) }; })], refusedBy: ROLLOVER_START },
      { name: 'new investment bookedAt not the approval instant', tampers: [moveBookedAt(onNewInvestment, 1000)], refusedBy: ROLLOVER_START },
    ];
    expect(ROLL).toHaveLength(ROLL_CASES);
    const rollRequests: string[] = [];
    for (const src of sources) {
      const qr = await c.send('GET', `${API}/investments/${src}/rollover-quote?option=PRINCIPAL_ONLY&targetTermVersionId=${tgt.termId}`, tm.fl[0]);
      expect([qr.status, qr.body.data.blockers]).toEqual([200, []]);
      const consent = { method: 'SIGNED_INSTRUCTION', reference: 'CONSENT-SYN-0025', termsContentHash: tgtHash, consentedAt: t.clock.now().toISOString() };
      const r = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_ROLLOVER', 'investment', src, await invVersion(src), `investments/${src}/change-requests`, { action: 'INVESTMENT_ROLLOVER', reason: 'Investor consented to roll over.', option: 'PRINCIPAL_ONLY', targetTermVersionId: tgt.termId, quoteHash: qr.body.data.quote.quoteHash, consent });
      expect([r.status, r.body.error?.code]).toEqual([202, undefined]);
      rollRequests.push(r.body.data.id as string);
    }
    tm = await later(tm, 0);
    const rollOutcomes: Array<Record<string, unknown>> = [];
    for (let k = 0; k < ROLL.length; k += 1) {
      const res = await tampered(ROLL[k].tampers, () => decide(tm.fl[1], tm.f[1], rollRequests[k]));
      const req = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: rollRequests[k] } });
      rollOutcomes.push({
        case: ROLL[k].name,
        status: res.result.status,
        altered: res.applied > 0,
        refusedByScheduleBinding: res.dbErrors.some((m) => ROLL[k].refusedBy.test(m)),
        request: [req.status, req.version],
        source: (await t.prisma.investment.findUniqueOrThrow({ where: { id: sources[k] } })).status,
        journals: await t.prisma.ledgerJournal.count({ where: { approvalRequestId: rollRequests[k] } }),
        rollovers: await t.prisma.investmentRollover.count({ where: { sourceInvestmentId: sources[k] } }),
        successors: await t.prisma.investment.count({ where: { rolledOverFromInvestmentId: sources[k] } }),
      });
    }
    expect(rollOutcomes).toEqual(ROLL.map((b) => ({ case: b.name, status: 500, altered: true, refusedByScheduleBinding: true, request: ['PENDING', 1], source: 'BOOKED', journals: 0, rollovers: 0, successors: 0 })));
    tm = await later(tm, 0);
    // Unaltered (the refused requests and one fresh one): each rolls over onto exactly the derived schedule.
    for (let k = 0; k < rollRequests.length; k += 1) {
      const ok = await decide(tm.fl[1], tm.f[1], rollRequests[k]);
      expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
      const ro = await t.prisma.investmentRollover.findUniqueOrThrow({ where: { sourceInvestmentId: sources[k] } });
      expect(dayIso(ro.valueDate)).toBe(dayIso(rollDay));
      const s = await scheduleOf(ro.newInvestmentId);
      expect(s.actual).toEqual(s.wanted);
      expect([s.actual.start, s.sql, s.tenorDays]).toEqual([dayIso(rollDay), s.wanted.expected, TLR]);
    }
    expect(await ledgerBalanced()).toBe(true);

    // ── Legacy rows: NULL and the 0.4.0 floor codes derive in SQL exactly what the application recorded (FLOOR, ACT/365 on
    // tenorDays), so a legacy booking passes the binding; every policy over leap days and year boundaries (SQL ≡ TS). ──
    const codes: Array<string | null> = [null, 'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'SIMPLE_ACT365_FLOOR_V1', 'SIMPLE_ACT365_HALFUP_V2', 'SIMPLE_ACT360_HALFUP_V1', 'SIMPLE_ACT366LEAP_HALFUP_V1'];
    const rows: Array<[string | null, string, number, string, number]> = [];
    for (const code of codes)
      for (const start of ['2027-12-30', '2028-02-28', '2028-12-31', '2029-12-31', '2099-12-31'])
        for (const tenor of [1, 2, 59, 366, 1461])
          for (const [p, bps] of [['10000003', 1250], ['99999999', 1]] as const) rows.push([code, p, bps, start, tenor]);
    const sql = (await t.prisma.$queryRawUnsafe<Array<{ v: string }>>(
      `SELECT "a4a5_interest_minor"(x.code, x.p::bigint, x.bps::int, x.s::date, x.s::date + x.n::int)::text AS v
         FROM jsonb_to_recordset($1::jsonb) AS x(i int, code text, p text, bps int, s text, n int) ORDER BY x.i`,
      JSON.stringify(rows.map(([code, p, bps, s, n], i) => ({ i, code, p, bps, s, n }))),
    )).map((r) => r.v);
    const ts = rows.map(([code, p, bps, s, n]) => {
      const from = new Date(`${s}T00:00:00.000Z`);
      return termInterest(code, BigInt(p), bps, n, from, addDays(from, n)).toString();
    });
    expect(sql).toEqual(ts);
    expect(sql.length).toBe(codes.length * 50);
  });

  it('FL-26 three-person money actions (0.5.1 finding 2b): for all six actions, missing / self / stale verification, verifier as approver, maker approval, an authority-key or single-authorizer decision and a non-staff maker are refused at the service AND the database boundary with nothing posted; two racing approvers → exactly one execution', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const short = await publishedProduct(tm, { ...TERMS, tenorDays: 1, rolloverOptions: ['PRINCIPAL_ONLY'], termsReference: 'TS-SYN-2026-S26' });
    const monthly = await publishedProduct(tm, { ...TERMS, tenorDays: 100, calculationPolicyCode: 'SIMPLE_ACT365_HALFUP_V2', interestPaymentFrequency: 'MONTHLY', termsReference: 'TS-SYN-2026-M26' });
    const long = await publishedProduct(tm, { ...TERMS, tenorDays: 365, termsReference: 'TS-SYN-2026-L26' });
    const longHash = (await t.prisma.productTermVersion.findUniqueOrThrow({ where: { id: long.termId } })).contentHash;
    await postedDeposit(tm, inv.accountId, '100000000', 'NIP-SYN-000000000261');
    const dep2 = await postedDeposit(tm, inv.accountId, '20000000', 'NIP-SYN-000000000262');
    tm = await later(tm, 0); // fresh sessions (idle timeout) before f3 approves the bookings
    const toSettle = await bookedInvestment(tm, inv.accountId, short.productId, short.termId, '10000000');
    const toRoll = await bookedInvestment(tm, inv.accountId, short.productId, short.termId, '10000000');
    const periodic = await bookedInvestment(tm, inv.accountId, monthly.productId, monthly.termId, '10000000');
    const toRedeem = await bookedInvestment(tm, inv.accountId, long.productId, long.termId, '20000000');
    tm = await later(tm, 32);

    // One PENDING request per three-person action, all made by f0.
    const ask = async (action: string, targetType: string, targetId: string, version: number, path: string, body: Record<string, unknown>) => {
      // (the adjustment route takes no action key, as in FL-05)
      const r = await makerRequest(tm.fl[0], tm.f[0], action, targetType, targetId, version, path, action === 'LEDGER_ADJUSTMENT' ? body : { action, ...body });
      expect([action, r.status, r.body.error?.code, r.body.error?.context]).toEqual([action, 202, undefined, undefined]);
      return r.body.data.id as string;
    };
    const mSettle = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: toSettle } });
    const period = await t.prisma.investmentInterestPeriod.findFirstOrThrow({ where: { investmentId: periodic, sequence: 1 } });
    const rq = await redemptionQuote(tm.fl[0], toRedeem, '5000000');
    const ro = await c.send('GET', `${API}/investments/${toRoll}/rollover-quote?option=PRINCIPAL_ONLY&targetTermVersionId=${long.termId}`, tm.fl[0]);
    expect([ro.status, ro.body.data.blockers]).toEqual([200, []]);
    const ngn = await t.prisma.ledgerCurrency.findUniqueOrThrow({ where: { code: 'NGN' } });
    const requests: Record<string, string> = {
      INVESTMENT_REDEMPTION: await ask('INVESTMENT_REDEMPTION', 'investment', toRedeem, await invVersion(toRedeem), `investments/${toRedeem}/change-requests`, { reason: 'Investor instruction to redeem early.', principalMinor: '5000000', quoteHash: rq.quote.quoteHash }),
      INVESTMENT_ROLLOVER: await ask('INVESTMENT_ROLLOVER', 'investment', toRoll, await invVersion(toRoll), `investments/${toRoll}/change-requests`, { reason: 'Investor consented to roll over.', option: 'PRINCIPAL_ONLY', targetTermVersionId: long.termId, quoteHash: ro.body.data.quote.quoteHash, consent: { method: 'SIGNED_INSTRUCTION', reference: 'CONSENT-SYN-0026', termsContentHash: longHash, consentedAt: t.clock.now().toISOString() } }),
      MATURITY_SETTLEMENT: await ask('MATURITY_SETTLEMENT', 'investment_maturity', mSettle.id, mSettle.version, `maturities/${mSettle.id}/change-requests`, { reason: 'Maturity reached.' }),
      INTEREST_PAYMENT_SETTLEMENT: await ask('INTEREST_PAYMENT_SETTLEMENT', 'investment_interest_period', period.id, period.version, `interest-periods/${period.id}/change-requests`, { reason: 'Month 1 interest is due (synthetic).' }),
      TRANSACTION_REVERSE: await ask('TRANSACTION_REVERSE', 'financial_transaction', dep2, await txVersion(dep2), `transactions/${dep2}/change-requests`, { reason: 'Posted against the wrong investor.', reasonCode: 'SETTLEMENT_ERROR' }),
      LEDGER_ADJUSTMENT: await ask('LEDGER_ADJUSTMENT', 'ledger_currency', 'NGN', ngn.adjustmentVersion, 'finance/adjustment-requests', { currency: 'NGN', reason: 'Bank charge on the operating account.', reasonCode: 'BANK_CHARGE', evidenceReference: 'EVD-SYN-ADJ-26', lines: [{ ledgerAccountCode: '2990', direction: 'DEBIT', amountMinor: '1500' }, { ledgerAccountCode: '1010', direction: 'CREDIT', amountMinor: '1500' }] }),
    };
    // FL-26 covers the six 0.5.1 money actions. The two WHT three-person actions (migration 30) are covered by FL-29 at the
    // service boundary and, for the shared three-person trigger, at the database boundary.
    expect(A4A5_THREE_PERSON_ACTIONS.filter((a) => !FL26_ACTIONS.includes(a)).sort()).toEqual(['WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CORRECTION']);
    expect(Object.keys(requests).sort()).toEqual([...FL26_ACTIONS].sort());
    tm = await later(tm, 0); // fresh sessions after the long set-up (idle timeout)

    const sessionOf = async (s: SeededStaff) => (await t.prisma.staffSession.findFirstOrThrow({ where: { staffAccountId: s.staffId, revokedAt: null }, orderBy: { createdAt: 'desc' } })).id;
    const refused = async (p: Promise<unknown>) => {
      try {
        await p;
        return 'COMMITTED';
      } catch (e) {
        return String((e as Error).message);
      }
    };
    /** Which layer refused a direct database write (or COMMITTED). */
    const LAYERS: Array<[string, RegExp]> = [
      ['THREE_PERSON_TRIGGER', /INDEPENDENT_VERIFICATION_REQUIRED/], ['A2_GUARD_ONE_STEP', /recorded in one step/],
      ['CHECK_EMERGENCY', /admin_approval_requests_emergency/], ['CHECK_MAKER_KIND', /admin_approval_requests_maker_kind/],
      ['CHECK_DECISION', /admin_approval_requests_decision/], ['EVIDENCE_GUARD', /AUTHZ_/], ['COMMITTED', /^COMMITTED$/],
    ];
    const layer = async (p: Promise<string>) => {
      const m = await p;
      return LAYERS.find(([, re]) => re.test(m))?.[0] ?? `OTHER: ${m.slice(-300)}`;
    };
    /** Direct decision writes by the owner FIXTURE client (sealed like the verifier would); every other guard stays on. */
    const dbDecide = (id: string, data: Record<string, unknown>) =>
      refused(t.fx.adminApprovalRequest.update({ where: { id }, data: { status: 'APPROVED', version: 2, decisionReason: 'Direct database decision (synthetic).', decidedAt: t.clock.now(), executedAt: t.clock.now(), ...data } }));
    const effects = async () => ({
      redemptions: await t.prisma.investmentRedemption.count(),
      rollovers: await t.prisma.investmentRollover.count(),
      settled: await t.prisma.investmentMaturity.count({ where: { status: { not: 'SCHEDULED' } } }),
      periodsSettled: await t.prisma.investmentInterestPeriod.count({ where: { status: 'SETTLED' } }),
      reversed: await t.prisma.financialTransaction.count({ where: { status: 'REVERSED' } }),
      adjustmentVersion: (await t.prisma.ledgerCurrency.findUniqueOrThrow({ where: { code: 'NGN' } })).adjustmentVersion,
      journals: await t.prisma.ledgerJournal.count(),
      approvedMoney: await t.prisma.adminApprovalRequest.count({ where: { action: { in: [...FL26_ACTIONS] }, status: { not: 'PENDING' } } }),
    });
    const before = await effects();
    const AUTHORITY = { checkerKind: 'RECOVERY_AUTHORITY', authorityKeyId: 'synthetic-authority-key-01', authoritySignatureHash: 'a'.repeat(64) };
    const results: Array<Record<string, unknown>> = [];
    for (const action of FL26_ACTIONS) {
      const id = requests[action];
      const req = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
      const row: Record<string, unknown> = { action };
      // Service boundary, before any verification.
      const early = await decide(tm.fl[1], tm.f[1], id, 'approve', undefined, { verify: false });
      row.approveUnverified = [early.status, early.body.error?.code, early.body.error?.context?.blockers];
      const self = await verifyRequest(tm.fl[0], tm.f[0], id);
      row.makerVerifies = [self.status, self.body.error?.code];
      const stale = await verifyRequest(tm.fl[2], tm.f[2], id, { hash: 'f'.repeat(64) });
      row.staleHashVerification = [stale.status, stale.body.error?.code];
      // Database boundary, before any verification.
      row.dbStaffUnverified = await layer(dbDecide(id, { checkerKind: 'STAFF', checkerStaffId: tm.f[1].staffId, checkerSessionId: await sessionOf(tm.f[1]) }));
      row.dbAuthorityKey = await layer(dbDecide(id, AUTHORITY));
      row.dbSingleAuthorizer = await layer(dbDecide(id, { checkerKind: 'SINGLE_AUTHORIZER' }));
      // A non-staff (authority-key) maker cannot exist for a money action: emergency is STAFF_RECOVERY_COMPLETE only, and a
      // RECOVERY_AUTHORITY maker requires emergency.
      const forged = (emergency: boolean) => refused(t.fx.adminApprovalRequest.create({ data: {
        id: randomUUID(), action, targetType: req.targetType, targetId: req.targetId, targetVersion: req.targetVersion, payload: {}, payloadHash: 'b'.repeat(64),
        reason: 'Authority-key maker (synthetic).', makerKind: 'RECOVERY_AUTHORITY', makerStaffId: null, makerSessionId: null, makerAuthorityKeyId: 'synthetic-authority-key-01',
        makerSignatureHash: 'c'.repeat(64), makerPermission: req.makerPermission, checkerPermission: req.checkerPermission, idempotencyKey: key(), emergency,
        authorityNotBefore: emergency ? t.clock.now() : null, expiresAt: new Date(t.clock.now().getTime() + DAY_MS), createdAt: t.clock.now(),
      } }));
      row.nonStaffMakerEmergency = await layer(forged(true));
      row.nonStaffMaker = await layer(forged(false));
      // A third person verifies; the verifier and the maker still cannot approve.
      const v = await verifyRequest(tm.fl[3], tm.f[3], id);
      row.thirdPersonVerifies = v.status;
      const asVerifier = await decide(tm.fl[3], tm.f[3], id, 'approve', undefined, { verify: false });
      row.verifierApproves = [asVerifier.status, asVerifier.body.error?.code, asVerifier.body.error?.context?.blockers];
      const cur = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
      const asMaker = await c.send('POST', `${API}/approvals/${id}/approve`, { ...tm.fl[0], body: { reason: 'x'.repeat(12) }, idempotencyKey: key(), ifMatch: `"${cur.version}"` });
      row.makerApproves = [asMaker.status, asMaker.body.error?.code];
      row.dbVerifierApproves = await layer(dbDecide(id, { checkerKind: 'STAFF', checkerStaffId: tm.f[3].staffId, checkerSessionId: await sessionOf(tm.f[3]) }));
      row.dbAuthorityKeyVerified = await layer(dbDecide(id, AUTHORITY));
      const after = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
      row.untouched = [after.status, after.version, after.checkerStaffId, after.decidedAt, after.payloadHash === req.payloadHash];
      row.journals = await t.prisma.ledgerJournal.count({ where: { approvalRequestId: id } });
      results.push(row);
    }
    expect(results).toEqual(FL26_ACTIONS.map((action) => ({
      action,
      approveUnverified: [403, 'INDEPENDENT_ACTOR_REQUIRED', ['INDEPENDENT_VERIFICATION_REQUIRED']],
      makerVerifies: [403, 'VERIFIER_NOT_INDEPENDENT'],
      staleHashVerification: [409, 'RESOURCE_VERSION_STALE'],
      dbStaffUnverified: 'THREE_PERSON_TRIGGER',
      dbAuthorityKey: 'THREE_PERSON_TRIGGER',
      dbSingleAuthorizer: 'A2_GUARD_ONE_STEP',
      nonStaffMakerEmergency: 'CHECK_EMERGENCY',
      nonStaffMaker: 'CHECK_MAKER_KIND',
      thirdPersonVerifies: 201,
      verifierApproves: [403, 'INDEPENDENT_ACTOR_REQUIRED', ['VERIFIER_NOT_INDEPENDENT']],
      makerApproves: [403, 'SELF_APPROVAL_FORBIDDEN'],
      dbVerifierApproves: 'THREE_PERSON_TRIGGER',
      dbAuthorityKeyVerified: 'THREE_PERSON_TRIGGER',
      untouched: ['PENDING', 1, null, null, true],
      journals: 0,
    })));
    expect(await effects()).toEqual(before);
    expect(await t.prisma.moneyFlowVerification.count()).toBe(6);

    tm = await later(tm, 0);
    // Two independent approvers race on each request: exactly one decision executes, once; a closed request cannot be verified.
    for (const action of FL26_ACTIONS) {
      const id = requests[action];
      const [a, b] = await Promise.all([decide(tm.fl[1], tm.f[1], id, 'approve', undefined, { verify: false }), decide(tm.fl[2], tm.f[2], id, 'approve', undefined, { verify: false })]);
      expect([action, [a.status, b.status].sort()]).toEqual([action, [200, 409]]);
      const done = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
      expect([action, done.status, done.version]).toEqual([action, 'APPROVED', 2]);
      expect([action, await t.prisma.ledgerJournal.count({ where: { approvalRequestId: id } })]).toEqual([action, 1]);
      const late = await verifyRequest(tm.fl[2], tm.f[2], id);
      expect([action, late.status === 201]).toEqual([action, false]);
    }
    expect(await t.prisma.moneyFlowVerification.count()).toBe(6);
    const end = await effects();
    expect(end).toMatchObject({ redemptions: before.redemptions + 1, rollovers: before.rollovers + 1, settled: before.settled + 2, periodsSettled: before.periodsSettled + 1, reversed: before.reversed + 1, adjustmentVersion: before.adjustmentVersion + 1, approvedMoney: before.approvedMoney + 6 });
    expect(await ledgerBalanced()).toBe(true);
  });

  (SEED ? it : it.skip)('FL-SEED integration environment: synthetic data set (SF_INTEGRATION_SEED=1 only; no cleanup)', async () => {
    const out = resolve(process.env.SF_INTEGRATION_OUT ?? '');
    if (!process.env.SF_INTEGRATION_OUT || out.startsWith(resolve(__dirname, '..', '..'))) throw new Error('SF_INTEGRATION_OUT must be a directory OUTSIDE the repository');
    const realNow = Date.now();
    // Book in the past (120 days ago) so that quotes, accrued interest and a due maturity exist at real time. The clock
    // moves back BEFORE the staff exist: TOTP replay protection refuses a step earlier than the factor's last use.
    t.clock.set(realNow - 120 * 86_400_000);
    let tm = await team();
    const a = await investorWithAccount(tm);
    const b = await investorWithAccount(tm);
    tm = await later(tm, 0);
    const p90 = await publishedProduct(tm, { ...TERMS, tenorDays: 90, rolloverOptions: ['PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST'], termsReference: 'TS-SYN-INT-090' });
    const p365 = await publishedProduct(tm, { ...TERMS, tenorDays: 365, termsReference: 'TS-SYN-INT-365' });
    tm = await later(tm, 0);
    await postedDeposit(tm, a.accountId, '150000000', 'NIP-SYN-INT-0000000001');
    await postedDeposit(tm, b.accountId, '80000000', 'NIP-SYN-INT-0000000002');
    tm = await later(tm, 0);
    const due = await bookedInvestment(tm, a.accountId, p90.productId, p90.termId, '40000000'); // matures at day 90 → due now
    tm = await later(tm, 0);
    const long = await bookedInvestment(tm, a.accountId, p365.productId, p365.termId, '50000000'); // early-redemption candidate
    tm = await later(tm, 0);
    const longB = await bookedInvestment(tm, b.accountId, p365.productId, p365.termId, '30000000');
    // 0.5.0: a QUARTERLY investment (ACT/365 nearest kobo), booked 120 days ago, so quarter 1 is due at real time.
    tm = await later(tm, 0);
    const pQ = await publishedProduct(tm, { ...TERMS, tenorDays: 365, calculationPolicyCode: 'SIMPLE_ACT365_HALFUP_V2', interestPaymentFrequency: 'QUARTERLY', termsReference: 'TS-SYN-INT-365Q' });
    tm = await later(tm, 0);
    const quarterly = await bookedInvestment(tm, a.accountId, pQ.productId, pQ.termId, '20000000');
    // Back to real time: a partial redemption, a pending full redemption request, a FUNDED and a DRAFT investment.
    t.clock.set(realNow);
    tm = await later(tm, 0);
    await redeem(tm, 1, 2, long, '10000000');
    tm = await later(tm, 0);
    const q = await redemptionQuote(tm.fl[0], longB, '30000000');
    const pend = await makerRequest(tm.fl[0], tm.f[0], 'INVESTMENT_REDEMPTION', 'investment', longB, await invVersion(longB), `investments/${longB}/change-requests`, { action: 'INVESTMENT_REDEMPTION', reason: 'Investor instruction to redeem early.', principalMinor: '30000000', quoteHash: q.quote.quoteHash });
    expect(pend.status).toBe(202);
    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: b.accountId, productId: p90.productId, productTermVersionId: p90.termId, requestedAmountMinor: '20000000', currency: 'NGN' }, idempotencyKey: key() });
    const funded = cr.body.data.investmentId as string;
    await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', funded, await invVersion(funded), `investments/${funded}/change-requests`, { reason: 'Suitability and terms checked.' });
    await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', funded, await invVersion(funded), `investments/${funded}/change-requests`, { reason: 'Available cash verified.' });
    tm = await later(tm, 0);
    await c.send('POST', `${API}/investments`, { ...tm.fl[1], body: { accountId: a.accountId, productId: p90.productId, productTermVersionId: p90.termId, requestedAmountMinor: '15000000', currency: 'NGN' }, idempotencyKey: key() });
    // A pending withdrawal (approved instruction awaiting settlement evidence) and a draft deposit.
    const wd = await c.send('POST', `${API}/transactions`, { ...tm.fl[0], body: { accountId: a.accountId, type: 'WITHDRAWAL', amountMinor: '5000000', currency: 'NGN' }, idempotencyKey: key() });
    await approved(tm, 0, 3, 'TRANSACTION_APPROVE', 'financial_transaction', wd.body.data.transactionId, await txVersion(wd.body.data.transactionId), `transactions/${wd.body.data.transactionId}/change-requests`, { reason: 'Withdrawal instruction checked.' });
    await c.send('POST', `${API}/transactions`, { ...tm.fl[1], body: { accountId: b.accountId, type: 'DEPOSIT', amountMinor: '7500000', currency: 'NGN' }, idempotencyKey: key() });
    // Statement: one line matching the posted deposit reference, one unknown, one duplicate.
    const today = new Date(realNow).toISOString().slice(0, 10);
    const st = await c.send('POST', `${API}/finance/statements`, { ...tm.fl[2], idempotencyKey: key(), body: { sourceLabel: 'Synthetic Bank NGN (operating)', currency: 'NGN', periodFrom: new Date(realNow - 200 * 86_400_000).toISOString().slice(0, 10), periodTo: today, lines: [
      { lineNo: 1, valueDate: today, direction: 'CREDIT', amountMinor: '150000000', reference: 'NIP-SYN-INT-0000000001' },
      { lineNo: 2, valueDate: today, direction: 'CREDIT', amountMinor: '777', reference: 'UNK-SYN-INT-0001' },
      { lineNo: 3, valueDate: today, direction: 'CREDIT', amountMinor: '777', reference: 'UNK-SYN-INT-0001' },
    ] } });
    expect(st.status).toBe(201);
    // 0.5.0: quarter 1 settled through request → independent verification (third person) → approval; quarters 2–3 stay
    // SCHEDULED. The pending full redemption above is a three-person request still waiting for its verification.
    tm = await later(tm, 0);
    const q1 = await t.prisma.investmentInterestPeriod.findFirstOrThrow({ where: { investmentId: quarterly, sequence: 1 } });
    await approved(tm, 0, 1, 'INTEREST_PAYMENT_SETTLEMENT', 'investment_interest_period', q1.id, q1.version, `interest-periods/${q1.id}/change-requests`, { reason: 'Quarter 1 interest is due (synthetic).' });
    expect((await t.prisma.investmentInterestPeriod.findUniqueOrThrow({ where: { id: q1.id } })).status).toBe('SETTLED');
    expect(await t.prisma.moneyFlowVerification.count()).toBeGreaterThanOrEqual(1);
    expect(await ledgerBalanced()).toBe(true);
    const b32 = (buf: Buffer) => {
      const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
      let bits = 0, v = 0, s = '';
      for (const x of buf) { v = (v << 8) | x; bits += 8; while (bits >= 5) { s += A[(v >>> (bits - 5)) & 31]; bits -= 5; } }
      return bits > 0 ? s + A[(v << (5 - bits)) & 31] : s;
    };
    const staff = [...tm.f.map((s, i) => ({ role: `FINANCE (maker/checker ${i + 1})`, s })), { role: 'OPERATIONS', s: tm.ops1 }, { role: 'OPERATIONS', s: tm.ops2 }, { role: 'COMPLIANCE', s: tm.comp }, { role: 'MARKETING (no A4/A5 permissions)', s: tm.mkt }];
    mkdirSync(out, { recursive: true, mode: 0o700 });
    writeFileSync(join(out, 'integration-staff.json'), JSON.stringify({
      warning: 'SYNTHETIC integration accounts for a loopback database only. Never reuse anywhere else.',
      staff: staff.map(({ role, s }) => ({ role, email: s.email, password: s.password, totpSecretBase32: b32(s.totpSecret) })),
      investors: [{ email: a.email, accountId: a.accountId }, { email: b.email, accountId: b.accountId }],
      sample: { dueMaturityInvestmentId: due, partiallyRedeemedInvestmentId: long, pendingRedemptionInvestmentId: longB, pendingRedemptionApprovalRequestId: pend.body.data.id, fundedInvestmentId: funded, rolloverProductTermVersionId: p90.termId, quarterlyInvestmentId: quarterly, settledInterestPeriodId: q1.id },
    }, null, 2), { mode: 0o600 });
    console.log(`INTEGRATION_SEED_OK investments=${await t.prisma.investment.count()} journals=${await t.prisma.ledgerJournal.count()} interestPeriods=${await t.prisma.investmentInterestPeriod.count()} verifications=${await t.prisma.moneyFlowVerification.count()} staff=${staff.length} out=${out}`);
  });

  // ── Phase A6: targeted finance reads (trial balance, balance projection, obligations) ────────────────────────────

  it('A6-01 trial balance per explicit currency from posted journals only: balanced, exact minor units, reconciles with the finance summary and the positions; as-of before activity is empty; range opening balances derive from journals', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm);
    await postedDeposit(tm, inv.accountId, '50000000', 'NIP-SYN-0000000A6001');
    await bookedInvestment(tm, inv.accountId, productId, termId, '20000000');
    const dbToday = (await t.prisma.$queryRaw<Array<{ d: string }>>`SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d`)[0].d;
    // An explicit currency is required (no FX, no "all currencies" total); unknown ones are refused.
    expect((await c.send('GET', `${API}/finance/trial-balance`, tm.fl[1])).status).toBe(400);
    expect((await c.send('GET', `${API}/finance/trial-balance?currency=USD`, tm.fl[1])).status).toBe(400);
    const tb = await c.send('GET', `${API}/finance/trial-balance?currency=NGN`, tm.fl[1]);
    expect([tb.status, tb.headers['cache-control']]).toEqual([200, expect.stringMatching(/no-store/)]);
    const d = tb.body.data;
    expect(d).toMatchObject({ currency: 'NGN', mode: 'AS_OF', asOf: dbToday, basis: 'POSTED_JOURNALS_ONLY', fxApplied: false, externalOpeningBalances: 'NOT_RECORDED', journalCount: 2, includesAllPostedJournals: true });
    const acct = (code: string) => d.accounts.find((a: { ledgerAccountCode: string }) => a.ledgerAccountCode === code);
    expect([acct('1010').debitMinor, acct('1010').creditMinor, acct('1010').closingBalanceMinor, acct('1010').openingBalanceMinor]).toEqual(['50000000', '0', '50000000', null]);
    expect([acct('2010').debitMinor, acct('2010').creditMinor, acct('2010').closingBalanceMinor]).toEqual(['20000000', '50000000', '30000000']);
    expect([acct('2020').creditMinor, acct('2020').closingBalanceMinor]).toEqual(['20000000', '20000000']);
    expect(d.totals).toEqual({ debitMinor: '70000000', creditMinor: '70000000', closingDebitBalanceMinor: '50000000', closingCreditBalanceMinor: '50000000', balanced: true });
    expect(d.controlChecks.map((x: { status: string }) => x.status)).toEqual(['MATCH', 'MATCH']);
    // Reconciles with GET /finance/summary (same posted journals, same positions).
    const sum = (await c.send('GET', `${API}/finance/summary`, tm.fl[1])).body.data.totalsByCurrency.find((x: { currency: string }) => x.currency === 'NGN');
    expect([sum.postedDebitMinor, sum.postedCreditMinor, sum.investorCashMinor, sum.investorPrincipalMinor, sum.journalCount]).toEqual([d.totals.debitMinor, d.totals.creditMinor, acct('2010').closingBalanceMinor, acct('2020').closingBalanceMinor, d.journalCount]);
    // As of the day before: nothing posted yet, no fabricated opening balance, control checks not applicable.
    const y = new Date(Date.parse(`${dbToday}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
    const before = (await c.send('GET', `${API}/finance/trial-balance?currency=NGN&asOf=${y}`, tm.fl[1])).body.data;
    expect([before.journalCount, before.totals.debitMinor, before.totals.balanced, before.includesAllPostedJournals]).toEqual([0, '0', true, false]);
    expect(before.controlChecks.map((x: { status: string }) => x.status)).toEqual(['NOT_APPLICABLE', 'NOT_APPLICABLE']);
    // Range: opening balances are derived from journals posted before dateFrom (here none → "0").
    const rg = (await c.send('GET', `${API}/finance/trial-balance?currency=NGN&dateFrom=${y}&dateTo=${dbToday}`, tm.fl[1])).body.data;
    expect([rg.mode, rg.openingBalanceBasis, rg.journalCountInPeriod, acct('2010').closingBalanceMinor]).toEqual(['RANGE', 'DERIVED_FROM_POSTED_JOURNALS_BEFORE_DATE_FROM', 2, '30000000']);
    expect(rg.accounts.find((a: { ledgerAccountCode: string }) => a.ledgerAccountCode === '2010').openingBalanceMinor).toBe('0');
    // Bounded, unambiguous parameters.
    const tomorrow = new Date(Date.parse(`${dbToday}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
    for (const qs of [`asOf=${tomorrow}`, `asOf=${dbToday}&dateFrom=${y}&dateTo=${dbToday}`, `dateFrom=${y}`, `dateFrom=${dbToday}&dateTo=${y}`, `dateFrom=2020-01-01&dateTo=${dbToday}`, 'asOf=not-a-date']) {
      expect([qs, (await c.send('GET', `${API}/finance/trial-balance?currency=NGN&${qs}`, tm.fl[1])).status]).toEqual([qs, 400]);
    }
    // A role without finance.read is denied.
    expect((await c.send('GET', `${API}/finance/trial-balance?currency=NGN`, tm.lm)).status).toBe(403);
  });

  it('A6-02 account balance projection: postedCash = available + reserved (no overlap), principal disjoint, proven against journals / reservations / positions; NO_ACTIVITY zeros; an inconsistent projection states null, never a guess', async () => {
    const tm = await team();
    const inv = await investorWithAccount(tm);
    const other = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm);
    const url = (id: string) => `${API}/finance/account-balances/${id}`;
    const none = (await c.send('GET', url(other.accountId), tm.fl[1])).body.data.balances;
    expect(none).toEqual([expect.objectContaining({ currency: 'NGN', status: 'NO_ACTIVITY', postedCashMinor: '0', reservedMinor: '0', availableMinor: '0', postedPrincipalMinor: '0', mismatches: [] })]);
    await postedDeposit(tm, inv.accountId, '50000000', 'NIP-SYN-0000000A6002');
    await bookedInvestment(tm, inv.accountId, productId, termId, '20000000');
    // A second investment approved + funding verified → ACTIVE reservation (cash still in 2010).
    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: inv.accountId, productId, productTermVersionId: termId, requestedAmountMinor: '10000000', currency: 'NGN' }, idempotencyKey: key() });
    const invId = cr.body.data.investmentId as string;
    await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Suitability and terms checked.' });
    await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Available cash verified.' });
    const r = await c.send('GET', url(inv.accountId), tm.fl[1]);
    expect([r.status, r.headers['cache-control']]).toEqual([200, expect.stringMatching(/no-store/)]);
    const b = r.body.data.balances[0];
    expect(b).toMatchObject({ currency: 'NGN', status: 'CONSISTENT', mismatches: [], postedCashMinor: '30000000', reservedMinor: '10000000', availableMinor: '20000000', postedPrincipalMinor: '20000000' });
    expect(BigInt(b.availableMinor) + BigInt(b.reservedMinor)).toBe(BigInt(b.postedCashMinor));
    expect(b.evidence).toMatchObject({ journalCashMinor: '30000000', journalPrincipalMinor: '20000000', positionRecorded: true, positionCashMinor: '30000000', positionReservedMinor: '10000000', activeReservationCount: 1, activeInvestmentFundingReservedMinor: '10000000', activeWithdrawalReservedMinor: '0' });
    expect(r.body.data.definitions.fundingReleaseOrdering).toMatch(/reservation CONSUMED, INVESTMENT_BOOKED journal, investment BOOKED/);
    expect(JSON.stringify(r.body)).not.toMatch(SECRET_FIELDS);
    expect((await c.send('GET', `${url(inv.accountId)}?currency=USD`, tm.fl[1])).status).toBe(400);
    expect((await c.send('GET', url(randomUUID()), tm.fl[1])).status).toBe(404);
    expect((await c.send('GET', url(inv.accountId), tm.lm)).status).toBe(403);
    // Tampering below the guards (owner, trigger disabled): the projection refuses to state figures.
    assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
    const gate = sideClient();
    try {
      await gate.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE "ledger_positions" DISABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(`UPDATE "ledger_positions" SET "cashMinor" = "cashMinor" + 1 WHERE "investmentAccountId" = $1::uuid`, inv.accountId);
        await tx.$executeRawUnsafe(`ALTER TABLE "ledger_positions" ENABLE TRIGGER USER`);
      });
    } finally {
      await gate.$disconnect();
    }
    const bad = (await c.send('GET', url(inv.accountId), tm.fl[1])).body.data.balances[0];
    expect(bad).toMatchObject({ status: 'INCONSISTENT', mismatches: ['POSITION_CASH_NE_JOURNALS'], postedCashMinor: null, availableMinor: null, reservedMinor: null, postedPrincipalMinor: null });
    expect(bad.evidence.journalCashMinor).toBe('30000000');
  });

  it('A6-03 obligations: derived due state UPCOMING → DUE → OVERDUE on the UTC business date, pending settlement requests linked, SETTLED with the recorded net amount; filters bounded; RBAC', async () => {
    let tm = await team();
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm, { ...TERMS, tenorDays: 1 });
    await postedDeposit(tm, inv.accountId, '36500000', 'NIP-SYN-0000000A6003');
    const invId = await bookedInvestment(tm, inv.accountId, productId, termId, '36500000');
    const m = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { investmentId: invId } });
    const list = async (qs = '') => (await c.send('GET', `${API}/obligations${qs}`, tm.fl[2])).body.data;
    const one = async () => (await list(`?kind=MATURITY&accountId=${inv.accountId}`)).items[0];
    let o = await one();
    expect(o).toMatchObject({ kind: 'MATURITY', obligationId: m.id, investmentId: invId, dueState: 'UPCOMING', daysOverdue: null, amountStatus: 'EXPECTED', amountBasis: 'GROSS_EXPECTED_PRINCIPAL_PLUS_RETURN', pendingRequests: [] });
    expect(o.amountMinor).toBe((m.principalMinor + m.expectedReturnMinor!).toString());
    tm = await later(tm, 1);
    expect((await one()).dueState).toBe('DUE');
    tm = await later(tm, 1);
    o = await one();
    expect([o.dueState, o.daysOverdue]).toEqual(['OVERDUE', 1]);
    const ov = await list('?dueState=OVERDUE');
    expect([ov.total, ov.countsByDueState.OVERDUE, ov.countsByDueState.UPCOMING, ov.gracePolicy]).toEqual([1, 1, 0, null]);
    // A pending settlement request is linked (read-only; the read never settles anything).
    const m1 = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { id: m.id } });
    const rq = await makerRequest(tm.fl[0], tm.f[0], 'MATURITY_SETTLEMENT', 'investment_maturity', m.id, m1.version, `maturities/${m.id}/change-requests`, { action: 'MATURITY_SETTLEMENT', reason: 'Maturity reached.' });
    expect([rq.status, rq.body.error?.code]).toEqual([202, undefined]);
    expect((await one()).pendingRequests).toEqual([{ approvalRequestId: rq.body.data.id, action: 'MATURITY_SETTLEMENT' }]);
    expect((await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { id: m.id } })).status).toBe('SCHEDULED');
    const dd = await decide(tm.fl[1], tm.f[1], rq.body.data.id);
    expect([dd.status, dd.body.error?.code]).toEqual([200, undefined]);
    const s = await t.prisma.investmentMaturity.findUniqueOrThrow({ where: { id: m.id } });
    o = await one();
    expect(o).toMatchObject({ dueState: 'SETTLED', storedStatus: 'SETTLED', amountStatus: 'RECORDED', amountBasis: 'NET_SETTLED_PRINCIPAL_PLUS_RETURN', settlementJournalId: s.settlementJournalId, pendingRequests: [] });
    expect(o.amountMinor).toBe((s.principalMinor + s.actualReturnMinor! - (s.taxWithheldMinor ?? 0n)).toString());
    for (const qs of ['?dueState=LATE', '?kind=COUPON', '?dueFrom=2026-12-02&dueTo=2026-12-01', '?accountId=nope', '?pageSize=500']) expect([qs, (await c.send('GET', `${API}/obligations${qs}`, tm.fl[2])).status]).toEqual([qs, 400]);
    expect((await c.send('GET', `${API}/obligations`, await loginStaff(t, c, tm.mkt))).status).toBe(403);
  });

  // ── Operational closeout (migration 30): WHT remittance, release policy, opening state, balance contract ─────────

  /**
   * SYNTHETIC time fixture (isolated starfetch_test only): moves the posting date of one journal to a fixed past date so a
   * closed remittance period can contain it (journals are stamped with the database clock). postedAt is not an evidence
   * claim; nothing else changes.
   */
  async function backdateJournal(journalId: string, at: string) {
    assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
    const owner = sideClient();
    try {
      await owner.$transaction(async (tx) => {
        const who = await tx.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
        if (who[0].db !== 'starfetch_test') throw new Error('refusing fixture outside starfetch_test');
        await tx.$executeRawUnsafe(`ALTER TABLE "ledger_journals" DISABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(`UPDATE "ledger_journals" SET "postedAt" = $2::timestamptz WHERE "id" = $1::uuid`, journalId, at);
        await tx.$executeRawUnsafe(`ALTER TABLE "ledger_journals" ENABLE TRIGGER USER`);
      });
    } finally {
      await owner.$disconnect();
    }
  }

  const WHT_PERIOD = { currency: 'NGN', periodStart: '2026-11-16', periodEnd: '2026-11-22' };
  const WHT_QS = `currency=NGN&periodStart=${WHT_PERIOD.periodStart}&periodEnd=${WHT_PERIOD.periodEnd}`;

  /** One early redemption (synthetic 10% WHT) whose journal is moved into WHT_PERIOD; returns the 2310 credit amount. */
  async function whtCredit(tm0: Team) {
    let tm = tm0;
    const inv = await investorWithAccount(tm);
    const { productId, termId } = await publishedProduct(tm, { ...TERMS, tenorDays: 365, annualRateBps: 1200 });
    await postedDeposit(tm, inv.accountId, '40000000', `NIP-SYN-${randomBytes(6).toString('hex').toUpperCase()}`);
    const invId = await bookedInvestment(tm, inv.accountId, productId, termId, '40000000');
    tm = await later(tm, 100);
    const q = await redeem(tm, 0, 1, invId, '10000000');
    const r = await t.prisma.investmentRedemption.findFirstOrThrow({ where: { investmentId: invId }, orderBy: { createdAt: 'desc' } });
    const { journal, by } = await journalOf('INVESTMENT_REDEMPTION', r.id);
    expect(by['CR 2310']).toBe(String(q.taxWithheldMinor));
    await backdateJournal(journal.id, '2026-11-20T12:00:00Z');
    return { tm, inv, invId, tax: BigInt(String(q.taxWithheldMinor)), journalId: journal.id };
  }

  async function whtSchedule(live: Live, policy = 'WHT_10PCT_V1') {
    const s = await c.send('GET', `${API}/finance/wht/schedule?${WHT_QS}&whtPolicyCode=${policy}`, live);
    expect([s.status, s.body.error?.code]).toEqual([200, undefined]);
    return s.body.data;
  }

  let lastPrepareBody: Record<string, unknown> = {};
  async function prepareBatch(tm: Team, maker = 0, o: { hash?: string; amount?: string; idem?: string; replay?: boolean } = {}) {
    if (o.replay) return c.send('POST', `${API}/finance/wht/remittance-batches`, { ...tm.fl[maker], body: lastPrepareBody, idempotencyKey: o.idem ?? key() });
    const s = await whtSchedule(tm.fl[maker]);
    const body = lastPrepareBody = { ...WHT_PERIOD, whtPolicyCode: 'WHT_10PCT_V1', authorityCode: 'SYNTH-TAX-AUTH', clearingAccountCode: '1010', expectedAmountMinor: o.amount ?? s.proposal.amountMinor, expectedScheduleHash: o.hash ?? s.proposal.scheduleHash ?? '0'.repeat(64) };
    return c.send('POST', `${API}/finance/wht/remittance-batches`, { ...tm.fl[maker], body, idempotencyKey: o.idem ?? key() });
  }

  const batchVersion = async (id: string) => (await t.prisma.whtRemittanceBatch.findUniqueOrThrow({ where: { id } })).version;
  const whtPath = (id: string) => `finance/wht/remittance-batches/${id}/change-requests`;
  async function whtRequest(tm: Team, maker: number, action: string, id: string, body: Record<string, unknown>) {
    return makerRequest(tm.fl[maker], tm.f[maker], action, 'wht_remittance_batch', id, await batchVersion(id), whtPath(id), { action, ...body });
  }
  async function whtApproved(tm: Team, maker: number, checker: number, action: string, id: string, body: Record<string, unknown>) {
    const r = await whtRequest(tm, maker, action, id, body);
    expect([action, r.status, r.body.error?.code, r.body.error?.context]).toEqual([action, 202, undefined, undefined]);
    const d = await decide(tm.fl[checker], tm.f[checker], r.body.data.id);
    expect([action, d.status, d.body.error?.code, d.body.error?.context]).toEqual([action, 200, undefined, undefined]);
    return r.body.data.id as string;
  }
  async function reconcileFindings() {
    const AUDITOR_URL = process.env.ADMIN_TEST_AUDITOR_DATABASE_URL?.trim() || 'postgresql://starfetch_admin_auditor:sf_aud_sandbox_pw@127.0.0.1:5432/starfetch_test?schema=public';
    const aud = new PrismaClient({ datasources: { db: { url: AUDITOR_URL } } });
    try {
      return (await aud.$queryRawUnsafe<Array<{ tableName: string; finding: string }>>('SELECT * FROM "admin_authz"."reconcile"()')).map((f) => `${f.tableName}:${f.finding}`);
    } finally {
      await aud.$disconnect();
    }
  }

  it('FL-29 WHT remittance (synthetic policy): traced schedule + liability roll-forward, DRAFT batch pinning the schedule hash (≡ SQL), three-person authorisation posts nothing, POSTED only against the verified bank debit (DR 2310 / CR 1010), independent actors, reference reuse refused, compensating correction, cancel and FAILED release the allocations; reconcile clean', async () => {
    const w = await whtCredit(await team());
    let tm = w.tm;
    const mk = await loginStaff(t, c, tm.mkt);

    // Release policy: synthetic mode, POL-26 usable for tests only; nothing is read from the request.
    const rp = await c.send('GET', `${API}/finance/release-policy`, tm.fl[2]);
    expect([rp.status, rp.body.data.mode]).toEqual([200, 'SYNTHETIC_TEST_ONLY']);
    expect(rp.body.data.entries.find((e: { policyId: string }) => e.policyId === 'POL-26')).toMatchObject({ activation: 'SYNTHETIC_TEST_ONLY' });
    expect((await c.send('GET', `${API}/finance/release-policy`, mk)).status).toBe(403);

    // Schedule: one traced, redacted line; liability identity holds; the proposal hash is the server's.
    const s = await whtSchedule(tm.fl[0]);
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toMatchObject({ sourceJournalId: w.journalId, sourceType: 'INVESTMENT_REDEMPTION', classification: 'INTEREST_ON_EARLY_REDEMPTION', amountMinor: w.tax.toString(), whtPolicyCode: 'WHT_10PCT_V1', whtRateBps: 1000, creditPostedOn: '2026-11-20', state: 'ELIGIBLE', accountId: w.inv.accountId });
    expect(s.liability).toMatchObject({ openingMinor: '0', creditsMinor: w.tax.toString(), remittancesMinor: '0', closingMinor: w.tax.toString(), identityHolds: true, negative: false });
    expect([s.complete, s.blockers, s.proposal.allocationCount, s.proposal.amountMinor]).toEqual([true, [], 1, w.tax.toString()]);
    expect(JSON.stringify(s)).not.toMatch(SECRET_FIELDS);
    expect((await c.send('GET', `${API}/finance/wht/schedule?currency=NGN&periodStart=2026-11-22&periodEnd=2026-11-16`, tm.fl[0])).status).toBe(400);
    expect((await c.send('GET', `${API}/finance/wht/schedule?${WHT_QS}`, mk)).status).toBe(403);

    // Preparation: a stale hash or amount is refused; an Idempotency-Key is required; replay returns the same batch.
    const stale = await prepareBatch(tm, 0, { hash: 'f'.repeat(64) });
    expect([stale.status, stale.body.error?.context?.blockers]).toEqual([422, ['WHT_SCHEDULE_STALE']]);
    const staleAmt = await prepareBatch(tm, 0, { amount: (w.tax + 1n).toString() });
    expect([staleAmt.status, staleAmt.body.error?.context?.blockers]).toEqual([422, ['WHT_SCHEDULE_STALE']]);
    const idem = key();
    const p1 = await prepareBatch(tm, 0, { idem });
    expect([p1.status, p1.body.error?.code, p1.body.error?.context]).toEqual([201, undefined, undefined]);
    const b1 = p1.body.data.id as string;
    expect(p1.body.data).toMatchObject({ status: 'DRAFT', version: 1, amountMinor: w.tax.toString(), allocationCount: 1, scheduleHash: s.proposal.scheduleHash, policyBasis: 'SYNTHETIC_TEST_ONLY', clearingAccountCode: '1010', journalId: null });
    expect((await prepareBatch(tm, 0, { idem, replay: true })).body.data.id).toBe(b1);
    const reused = await c.send('POST', `${API}/finance/wht/remittance-batches`, { ...tm.fl[0], body: { ...lastPrepareBody, authorityCode: 'OTHER-AUTH' }, idempotencyKey: idem });
    expect([reused.status, reused.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const [sqlHash] = await t.prisma.$queryRaw<Array<{ h: string }>>`SELECT "wht_schedule_hash"(${b1}::uuid) AS h`;
    expect(sqlHash.h).toBe(s.proposal.scheduleHash);
    // No double allocation: the credit is ALLOCATED, a second batch has nothing to pin.
    expect((await whtSchedule(tm.fl[0])).lines[0]).toMatchObject({ state: 'ALLOCATED', batchId: b1 });
    const dup = await prepareBatch(tm, 1, { amount: w.tax.toString(), hash: s.proposal.scheduleHash });
    expect([dup.status, dup.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['WHT_SCHEDULE_EMPTY'])]);
    expect((await c.send('POST', `${API}/finance/wht/remittance-batches`, { ...mk, body: { ...WHT_PERIOD }, idempotencyKey: key() })).status).toBe(403);

    // Authorisation: three people; posts nothing.
    const journals0 = await t.prisma.ledgerJournal.count();
    const noIfMatch = await makerRequest(tm.fl[1], tm.f[1], 'WHT_REMITTANCE_AUTHORIZE', 'wht_remittance_batch', b1, 1, whtPath(b1), { action: 'WHT_REMITTANCE_AUTHORIZE', reason: 'Schedule checked against the source journals.' }, { ifMatch: '"7"' });
    expect(noIfMatch.status).toBe(409);
    const selfVerify = await whtRequest(tm, 1, 'WHT_REMITTANCE_AUTHORIZE', b1, { reason: 'Schedule checked against the source journals.' });
    expect([selfVerify.status, selfVerify.body.error?.code]).toEqual([202, undefined]);
    expect((await verifyRequest(tm.fl[1], tm.f[1], selfVerify.body.data.id)).status).toBe(403);
    const noVerification = await decide(tm.fl[2], tm.f[2], selfVerify.body.data.id, 'approve', undefined, { verify: false });
    expect([noVerification.status, noVerification.body.error?.context?.blockers ?? noVerification.body.error?.code]).toEqual([403, ['INDEPENDENT_VERIFICATION_REQUIRED']]);
    // Database boundary: the shared three-person trigger (migration 30 §7) refuses a direct, unverified staff decision.
    const sess2 = (await t.prisma.staffSession.findFirstOrThrow({ where: { staffAccountId: tm.f[2].staffId, revokedAt: null }, orderBy: { createdAt: 'desc' } })).id;
    const dbUnverified = await t.fx.adminApprovalRequest
      .update({ where: { id: selfVerify.body.data.id }, data: { status: 'APPROVED', version: 2, decisionReason: 'Direct database decision (synthetic).', decidedAt: t.clock.now(), executedAt: t.clock.now(), checkerKind: 'STAFF', checkerStaffId: tm.f[2].staffId, checkerSessionId: sess2 } })
      .then(() => 'COMMITTED', (e: Error) => e.message);
    expect(dbUnverified).toMatch(/INDEPENDENT_VERIFICATION_REQUIRED/);
    const auth1 = await decide(tm.fl[2], tm.f[2], selfVerify.body.data.id);
    expect([auth1.status, auth1.body.error?.code]).toEqual([200, undefined]);
    expect(await t.prisma.ledgerJournal.count()).toBe(journals0);
    const afterAuth = await c.send('GET', `${API}/finance/wht/remittance-batches/${b1}`, tm.fl[0]);
    expect([afterAuth.status, afterAuth.body.data.status, afterAuth.body.data.version, afterAuth.body.data.journalId]).toEqual([200, 'AUTHORIZED', 2, null]);

    // The bank debit of exactly this remittance is imported first; a mismatched reference is refused at request time.
    const ref = `RMT-SYN-${randomBytes(5).toString('hex').toUpperCase()}`;
    const imp = await c.send('POST', `${API}/finance/statements`, { ...tm.fl[3], idempotencyKey: key(), body: {
      sourceLabel: 'Synthetic Bank NGN (operating)', currency: 'NGN', periodFrom: '2026-11-24', periodTo: '2026-11-26',
      lines: [{ lineNo: 1, valueDate: '2026-11-25', direction: 'DEBIT', amountMinor: w.tax.toString(), reference: ref }, { lineNo: 2, valueDate: '2026-11-25', direction: 'DEBIT', amountMinor: (w.tax + 5n).toString(), reference: `${ref}X` }],
    } });
    expect([imp.status, imp.body.error?.code]).toEqual([201, undefined]);
    const [line1, line2] = await t.prisma.bankStatementLine.findMany({ where: { statementId: imp.body.data.statementId }, orderBy: { lineNo: 'asc' } });
    const posted = (statementLineId: string, bankReference: string, valueDate = '2026-11-25') => ({ reason: 'Debit seen on the bank statement.', outcome: 'POSTED', evidence: { statementLineId, bankReference, valueDate, evidenceReference: 'EVD-SYN-RMT-0001' } });
    for (const [bad, why] of [[posted(line1.id, `${ref}Z`), 'reference'], [posted(line2.id, `${ref}X`), 'amount'], [posted(line1.id, ref, '2026-11-24'), 'value date']] as const) {
      const r = await whtRequest(tm, 0, 'WHT_REMITTANCE_SETTLE', b1, bad);
      expect([why, r.status, r.body.error?.context?.blockers]).toEqual([why, 422, expect.arrayContaining(['WHT_BANK_DEBIT_MISMATCH'])]);
    }
    // The authorisation's people cannot verify the bank debit (approver f2 refused; f3, the verifier of the authorisation, may).
    const st = await whtRequest(tm, 0, 'WHT_REMITTANCE_SETTLE', b1, posted(line1.id, ref));
    expect([st.status, st.body.error?.code]).toEqual([202, undefined]);
    expect(JSON.stringify(st.body)).not.toContain(ref);
    // 202 receipt = A2 approval view: the checker sees the pinned batch summary and the masked reference, never a digest.
    const rcpt = st.body.data.details as Record<string, unknown>;
    expect([rcpt.batchReference, rcpt.scheduleHash, rcpt.allocationCount, rcpt.toStatus, typeof rcpt.referenceMasked]).toEqual([expect.stringMatching(/^SFW-/), expect.stringMatching(/^[0-9a-f]{64}$/), expect.any(Number), 'POSTED', 'string']);
    expect(Object.keys(rcpt).filter((k) => /digest/i.test(k))).toEqual([]);
    const notIndependent = await decide(tm.fl[2], tm.f[2], st.body.data.id);
    expect([notIndependent.status, notIndependent.body.error?.context?.blockers ?? notIndependent.body.error?.code]).toEqual([403, ['INDEPENDENT_ACTOR_REQUIRED']]);
    const ok = await decide(tm.fl[3], tm.f[3], st.body.data.id);
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    const b1Posted = await t.prisma.whtRemittanceBatch.findUniqueOrThrow({ where: { id: b1 } });
    expect([b1Posted.status, b1Posted.version, b1Posted.statementLineId]).toEqual(['POSTED', 3, line1.id]);
    const pj = await journalOf('WHT_REMITTANCE', b1);
    expect([pj.by, pj.balanced, pj.journal.id]).toEqual([{ 'DR 2310': w.tax.toString(), 'CR 1010': w.tax.toString() }, true, b1Posted.journalId]);
    expect((await whtSchedule(tm.fl[0])).lines[0]).toMatchObject({ state: 'REMITTED', batchId: b1 });
    expect((await c.send('GET', `${API}/finance/wht/schedule?currency=NGN&periodStart=2026-11-01&periodEnd=2026-11-30`, tm.fl[0])).body.data.liability).toMatchObject({ remittancesMinor: '0' });
    expect(await reconcileFindings()).toEqual([]);

    // Compensating correction after posting: three people, independent of the settlement; mirror journal; original immutable.
    tm = await later(tm, 1);
    const corrReq = await whtRequest(tm, 0, 'WHT_REMITTANCE_CORRECTION', b1, { reason: 'Bank returned the remittance.', reasonCode: 'PAYMENT_RETURNED_BY_BANK' });
    expect([corrReq.status, corrReq.body.error?.code]).toEqual([202, undefined]);
    const corrSelf = await decide(tm.fl[3], tm.f[3], corrReq.body.data.id);
    expect([corrSelf.status, corrSelf.body.error?.context?.blockers ?? corrSelf.body.error?.code]).toEqual([403, ['INDEPENDENT_ACTOR_REQUIRED']]);
    const corr = await decide(tm.fl[1], tm.f[1], corrReq.body.data.id);
    expect([corr.status, corr.body.error?.code, corr.body.error?.context]).toEqual([200, undefined, undefined]);
    const b1c = await t.prisma.whtRemittanceBatch.findUniqueOrThrow({ where: { id: b1 } });
    expect(b1c.status).toBe('CORRECTED');
    const cj = await journalOf('WHT_CORRECTION', b1);
    expect([cj.by, cj.balanced, cj.journal.reversalOfJournalId, cj.journal.id]).toEqual([{ 'DR 1010': w.tax.toString(), 'CR 2310': w.tax.toString() }, true, null, b1c.correctionJournalId]);
    expect(await journalOf('WHT_REMITTANCE', b1)).toEqual(pj);
    const allocs = await t.prisma.whtRemittanceAllocation.findMany({ where: { batchId: b1 } });
    expect(allocs.map((a) => [a.active, a.releaseReason])).toEqual([[false, 'CORRECTED']]);
    expect((await whtSchedule(tm.fl[0])).lines[0]).toMatchObject({ state: 'ELIGIBLE', batchId: null });

    // Cancel (no policy dependency) releases the allocations; posts nothing.
    const p2 = await prepareBatch(tm, 0);
    expect(p2.status).toBe(201);
    const b2 = p2.body.data.id as string;
    expect(p2.body.data.scheduleHash).toBe(s.proposal.scheduleHash);
    const j2 = await t.prisma.ledgerJournal.count();
    await whtApproved(tm, 0, 1, 'WHT_REMITTANCE_CANCEL', b2, { reason: 'Duplicate of the corrected batch review.', reasonCode: 'SCHEDULE_ERROR' });
    expect((await t.prisma.whtRemittanceBatch.findUniqueOrThrow({ where: { id: b2 } })).status).toBe('CANCELLED');
    expect(await t.prisma.ledgerJournal.count()).toBe(j2);
    const term = await whtRequest(tm, 0, 'WHT_REMITTANCE_CANCEL', b2, { reason: 'Cancel the batch a second time.', reasonCode: 'OTHER' });
    expect([term.status, term.body.error?.context?.blockers]).toEqual([422, ['WHT_BATCH_TRANSITION']]);

    // FAILED (no journal) releases the allocations as well.
    const p3 = await prepareBatch(tm, 0);
    const b3 = p3.body.data.id as string;
    await whtApproved(tm, 1, 2, 'WHT_REMITTANCE_AUTHORIZE', b3, { reason: 'Schedule checked against the source journals.' });
    await whtApproved(tm, 0, 3, 'WHT_REMITTANCE_SETTLE', b3, { reason: 'Bank rejected the payment.', outcome: 'FAILED', failureCode: 'PAYMENT_REJECTED', evidenceReference: 'EVD-SYN-RMT-0002' });
    const b3f = await t.prisma.whtRemittanceBatch.findUniqueOrThrow({ where: { id: b3 } });
    expect([b3f.status, b3f.journalId, b3f.failureCode]).toEqual(['FAILED', null, 'PAYMENT_REJECTED']);
    expect((await whtSchedule(tm.fl[0])).lines[0]).toMatchObject({ state: 'ELIGIBLE' });

    // A posted remittance's bank line cannot be used again by another batch.
    const p4 = await prepareBatch(tm, 0);
    const b4 = p4.body.data.id as string;
    await whtApproved(tm, 1, 2, 'WHT_REMITTANCE_AUTHORIZE', b4, { reason: 'Schedule checked against the source journals.' });
    const reuse = await whtRequest(tm, 0, 'WHT_REMITTANCE_SETTLE', b4, posted(line1.id, ref));
    expect([reuse.status, reuse.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['BANK_REFERENCE_ALREADY_USED'])]);

    // Reads: list (filters), detail with allocations, journals, history and available actions; nothing secret.
    const list = await c.send('GET', `${API}/finance/wht/remittance-batches?currency=NGN&pageSize=10`, tm.fl[2]);
    expect([list.status, list.body.data.total]).toEqual([200, 4]);
    expect((await c.send('GET', `${API}/finance/wht/remittance-batches?status=CORRECTED`, tm.fl[2])).body.data.items.map((x: { id: string }) => x.id)).toEqual([b1]);
    expect((await c.send('GET', `${API}/finance/wht/remittance-batches?status=NOPE`, tm.fl[2])).status).toBe(400);
    const det = await c.send('GET', `${API}/finance/wht/remittance-batches/${b1}`, tm.fl[2]);
    expect(det.status).toBe(200);
    expect(det.body.data.history.map((h: { event: string }) => h.event)).toEqual(expect.arrayContaining(['WHT_REMITTANCE_BATCH_PREPARED', 'WHT_REMITTANCE_AUTHORIZED', 'WHT_REMITTANCE_POSTED', 'WHT_REMITTANCE_CORRECTED']));
    expect(det.body.data.journals).toHaveLength(2);
    expect(JSON.stringify(det.body)).not.toMatch(SECRET_FIELDS);
    expect(JSON.stringify(list.body)).not.toContain(ref);
    expect((await c.send('GET', `${API}/finance/wht/remittance-batches/${randomUUID()}`, tm.fl[2])).status).toBe(404);
    expect((await c.send('GET', `${API}/finance/wht/remittance-batches`, await loginStaff(t, c, tm.mkt))).status).toBe(403);
    expect(await ledgerBalanced()).toBe(true);
    expect(await reconcileFindings()).toEqual([]);

    // Negative SQL (docs/admin/sql/ADMIN_A4A5_WHT_NEGATIVE.sql) for the runtime, CLI, auditor, provisioner and worker roles on
    // the batches above (AUTHORIZED b4 with an active allocation, CORRECTED, CANCELLED, FAILED, released allocations): 0 skipped.
    const roles: Array<[string, string | undefined, number]> = [
      ['app', process.env.ADMIN_TEST_APP_DATABASE_URL, 29], ['cli', process.env.ADMIN_TEST_CLI_DATABASE_URL, 5],
      ['aud', process.env.ADMIN_TEST_AUDITOR_DATABASE_URL, 5], ['prov', process.env.ADMIN_TEST_PROVISIONER_DATABASE_URL, 4],
      ['wrk', process.env.ADMIN_TEST_WORKER_DATABASE_URL, 6],
    ];
    if (roles.some(([, u]) => !u?.trim()) || spawnSync('psql', ['--version'], { encoding: 'utf8' }).status !== 0) {
      console.warn('FL-29 WHT negative SQL environment-skip: needs restricted mode (app / CLI / auditor / provisioner / worker URLs) and psql on PATH');
    } else {
      const got: Record<string, string> = {};
      for (const [as, url] of roles) {
        const conn = new URL(url!);
        conn.searchParams.delete('schema');
        const r = spawnSync('psql', [conn.toString(), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', `as=${as}`, '-f', join(__dirname, '..', 'docs', 'admin', 'sql', 'ADMIN_A4A5_WHT_NEGATIVE.sql')], { encoding: 'utf8' });
        const out = `${r.stdout}${r.stderr}`;
        got[as] = `${r.status} ${out.match(/A4A5_WHT_NEGATIVE_(OK|FAILED)[^\n]*/)?.[0] ?? out.slice(-400)}`;
      }
      expect(got).toEqual(Object.fromEntries(roles.map(([as, , n]) => [as, expect.stringMatching(new RegExp(`^0 A4A5_WHT_NEGATIVE_OK: ${n} refusals verified, 0 skipped`))])));
    }
  });

  it('FL-30 POL-13 opening state (read-only): no recorded decision → NOT_RECORDED with every figure null (unknown, never zero) and the checklist; balance contract: posted / available / reserved with completeness and amount state (LEDGER_ONLY until POL-13 is released), reservations with their consume / release actions', async () => {
    const tm = await team();
    const os = await c.send('GET', `${API}/finance/opening-state?currency=NGN`, tm.fl[0]);
    expect([os.status, os.body.data.readiness]).toEqual([200, 'NOT_RECORDED']);
    expect(JSON.stringify(os.body.data)).not.toMatch(/"(recordedMinor|differenceMinor)":"0"/);
    expect(os.body.data.checklist.map((x: { id: string }) => x.id)).toEqual(['OS-1', 'OS-2', 'OS-3', 'OS-4', 'OS-5', 'OS-6']);
    expect((await c.send('GET', `${API}/finance/opening-state?currency=XYZ`, tm.fl[0])).status).toBe(400);
    expect((await c.send('GET', `${API}/finance/opening-state`, tm.lm)).status).toBe(403);

    const inv = await investorWithAccount(tm);
    const empty = await c.send('GET', `${API}/finance/balance-contract/${inv.accountId}`, tm.fl[0]);
    expect([empty.status, empty.body.data.contractVersion, empty.body.data.openingState, empty.body.data.reservations]).toEqual([200, 'balance-contract/1', 'NOT_RELEASED', []]);
    await postedDeposit(tm, inv.accountId, '40000000', 'NIP-SYN-000000000030');
    const { productId, termId } = await publishedProduct(tm);
    const cr = await c.send('POST', `${API}/investments`, { ...tm.fl[0], body: { accountId: inv.accountId, productId, productTermVersionId: termId, requestedAmountMinor: '10000000', currency: 'NGN' }, idempotencyKey: key() });
    const invId = cr.body.data.investmentId as string;
    await approved(tm, 0, 1, 'INVESTMENT_APPROVE', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Suitability and terms checked.' });
    await approved(tm, 0, 2, 'INVESTMENT_FUNDING_VERIFY', 'investment', invId, await invVersion(invId), `investments/${invId}/change-requests`, { reason: 'Available cash verified.' });
    const bc = await c.send('GET', `${API}/finance/balance-contract/${inv.accountId}?currency=NGN`, tm.fl[0]);
    expect(bc.status).toBe(200);
    const ngn = bc.body.data.balances.find((x: { currency: string }) => x.currency === 'NGN');
    expect(ngn).toMatchObject({
      projectionStatus: 'CONSISTENT', completeness: 'INCOMPLETE', completenessReasons: ['OPENING_STATE_NOT_RELEASED'], minorUnitScale: 2,
      posted: { minor: '40000000', state: 'LEDGER_ONLY' }, available: { minor: '30000000', state: 'LEDGER_ONLY' }, reserved: { minor: '10000000', state: 'LEDGER_ONLY' },
    });
    // The A6 projection the contract wraps is unchanged and agrees.
    const a6 = await c.send('GET', `${API}/finance/account-balances/${inv.accountId}?currency=NGN`, tm.fl[0]);
    expect(a6.body.data.balances[0]).toMatchObject({ postedCashMinor: '40000000', availableMinor: '30000000', reservedMinor: '10000000' });
    expect(bc.body.data.reservations).toEqual([expect.objectContaining({ sourceType: 'INVESTMENT', sourceId: invId, amountMinor: '10000000', consumedBy: 'INVESTMENT_BOOK', releasedBy: 'INVESTMENT_FUNDING_RELEASE', releaseBlockers: [] })]);
    expect((await c.send('GET', `${API}/finance/balance-contract/${randomUUID()}`, tm.fl[0])).status).toBe(404);
    expect((await c.send('GET', `${API}/finance/balance-contract/${inv.accountId}`, tm.lm)).status).toBe(403);
  });

  it('FL-31 production policy mode: release policy PRODUCTION; WHT preparation blocked without a pinned, intact release decision (a recorded but unpinned owner decision changes nothing); opening state stays NOT_RECORDED; no figure is assumed', async () => {
    let tm = await team();
    const w = await whtCredit(tm);
    tm = w.tm;
    const fl = await reboot(tm, { ADMIN_A4A5_POLICY_MODE: undefined });
    tm = { ...tm, fl };
    const rp = await c.send('GET', `${API}/finance/release-policy`, tm.fl[0]);
    expect([rp.status, rp.body.data.mode]).toEqual([200, 'PRODUCTION']);
    expect(rp.body.data.entries.find((e: { policyId: string }) => e.policyId === 'POL-26')).toMatchObject({ activation: 'BLOCKED' });
    expect(rp.body.data.actions.find((a: { action: string }) => a.action === 'WHT_REMITTANCE_CANCEL').blockers).toEqual([]);
    const blocked = await prepareBatch(tm, 0);
    expect([blocked.status, blocked.body.error?.code]).toEqual([422, 'ACTION_BLOCKED']);
    expect(blocked.body.error.context.blockers).toEqual(expect.arrayContaining(['RELEASE_POLICY_NOT_ACTIVE']));
    // The owner records a POL-26 decision (synthetic values, isolated test DB); the code does not pin it → still blocked.
    assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
    const owner = sideClient();
    try {
      await owner.$executeRawUnsafe(`INSERT INTO "a4a5_release_decisions" ("id", "decisionKey", "effectiveVersion", "approvedValue", "approvedValueSha256", "approverName", "approverRole", "decidedOn", "scope", "evidenceReference", "evidenceSha256", "contentHash")
        VALUES (gen_random_uuid(), 'POL-26', 1, '{"authorityCodes":["SYNTH-TAX-AUTH"],"clearingAccountCode":"1010","whtPolicyCodes":["WHT_10PCT_V1"]}'::jsonb, repeat('0', 64), 'Synthetic Owner', 'Synthetic role', DATE '2026-11-01', 'SYNTHETIC TEST ONLY', 'TEST-ONLY', repeat('b', 64), repeat('0', 64))`);
      const again = await prepareBatch(tm, 0);
      expect([again.status, again.body.error?.context?.blockers]).toEqual([422, expect.arrayContaining(['RELEASE_POLICY_NOT_ACTIVE'])]);
      const rp2 = await c.send('GET', `${API}/finance/release-policy`, tm.fl[0]);
      expect(rp2.body.data.entries.find((e: { policyId: string }) => e.policyId === 'POL-26')).toMatchObject({ activation: 'BLOCKED' });
      // The record itself is immutable.
      await expect(owner.$executeRawUnsafe(`UPDATE "a4a5_release_decisions" SET "scope" = 'changed'`)).rejects.toThrow();
    } finally {
      await owner.$disconnect();
    }
    const os = await c.send('GET', `${API}/finance/opening-state`, tm.fl[0]);
    expect([os.status, os.body.data.readiness]).toEqual([200, 'NOT_RECORDED']);
    expect(await t.prisma.whtRemittanceBatch.count()).toBe(0);
    tm = { ...tm, fl: await reboot(tm, {}) };
  });

});

/**
 * Feature gates (D-16): fixed order service auth → session → CSRF → flag (503 FEATURE_UNAVAILABLE {feature}) →
 * permission. The two flags are independent; the ledger also stays off without a valid reference-digest key; both need
 * the A2 + A3 flags. Each case boots its own app with its own environment.
 */
describe('Admin A4/A5 feature gates (FL-07)', () => {
  const boot = (env: Record<string, string | undefined>) => createAdminTestApp(makeAdminEnv(), { ...A4A5_ENV, ...env });

  async function financeLogin(t: AdminTestApp, c: SignedAdminClient) {
    const a4a5 = (await t.prisma.$queryRaw<Array<{ key: string }>>`SELECT "key" FROM "staff_permissions" WHERE "key" ~ '^(products|investments|maturities|transactions|finance)[.]'`).map((r) => r.key);
    await approveRoleDefinitionForTest(t.prisma, 'FINANCE', { now: t.clock.now(), permissions: [...a4a5, 'approvals.read'] });
    const s = await seedActiveStaff(t, `gate${randomBytes(4).toString('hex')}@synthetic.test`, ['FINANCE']);
    return loginStaff(t, c, s);
  }

  async function check(env: Record<string, string | undefined>, expected: { products: number; transactions: number; productsFeature?: string; ledgerFeature?: string }) {
    const t = await boot(env);
    try {
      await cleanAdminTables(t.prisma);
      const c = instrument(instrumentA6A7(new SignedAdminClient(t)));
      // Unauthenticated: the session check runs before the flag (401, never 503).
      expect((await c.send('GET', `${API}/products`)).status).toBe(401);
      expect((await c.send('GET', `${API}/transactions`)).status).toBe(401);
      const live = await financeLogin(t, c);
      const p = await c.send('GET', `${API}/products`, live);
      const tx = await c.send('GET', `${API}/transactions`, live);
      expect([p.status, tx.status]).toEqual([expected.products, expected.transactions]);
      if (expected.productsFeature) expect(p.body.error).toMatchObject({ code: 'FEATURE_UNAVAILABLE', context: { feature: expected.productsFeature } });
      if (expected.ledgerFeature) expect(tx.body.error).toMatchObject({ code: 'FEATURE_UNAVAILABLE', context: { feature: expected.ledgerFeature } });
      // CSRF precedes the flag: a mutation without the CSRF token is refused before the feature answer.
      const noCsrf = await c.send('POST', `${API}/transactions`, { session: live.session, body: {}, idempotencyKey: `idem_${randomBytes(12).toString('hex')}` });
      expect(noCsrf.status).toBe(403);
      const caps = await c.send('GET', `${API}/governance/capabilities`, live);
      expect(caps.status).toBe(200);
      return caps.body.data;
    } finally {
      await cleanAdminTables(t.prisma);
      await t.app.close();
    }
  }

  it('FL-27 inspection keeps all A4/A5 writes and policy quotes off, even with both full flags present', async () => {
    const t = await boot({ ADMIN_A4A5_READ_ONLY_ENABLED: 'approved-v1', ADMIN_LEDGER_REFERENCE_DIGEST_KEY: undefined });
    try {
      await cleanAdminTables(t.prisma);
      const c = new SignedAdminClient(t);
      const live = await financeLogin(t, c);
      // A cleanup resets every approved definition. Use the existing reviewed baseline
      // via the same synthetic approval helper as the other RBAC tests.
      await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now: t.clock.now() });
      await approveRoleDefinitionForTest(t.prisma, 'MARKETING', { now: t.clock.now() });
      const sa = await seedActiveStaff(t, 'inspection-admin@synthetic.test', ['SUPER_ADMIN']);
      const admin = await loginStaff(t, c, sa);
      const mkt = await seedActiveStaff(t, 'inspection-marketing@synthetic.test', ['MARKETING']);
      const marketing = await loginStaff(t, c, mkt);
      const reads = ['products', 'investments', 'maturities', 'transactions'];
      for (const path of reads) {
        expect((await c.send('GET', `${API}/${path}`)).status).toBe(401);
        expect([path, (await c.send('GET', `${API}/${path}`, admin)).status]).toEqual([path, 200]);
        expect((await c.send('GET', `${API}/${path}`, live)).status).toBe(200);
        expect([path, (await c.send('GET', `${API}/${path}`, marketing)).status]).toEqual([path, path === 'products' ? 200 : 403]);
      }
      for (const path of ['finance/summary', 'finance/ledger', 'finance/statements', 'finance/reconciliation']) {
        expect((await c.send('GET', `${API}/${path}`, live)).status).toBe(200);
      }
      const caps = await c.send('GET', `${API}/governance/capabilities`, live);
      expect(caps.status).toBe(200);
      expect(OPENAPI.validate(OPENAPI.responseSchema('GET', '/governance/capabilities', 200), caps.body)).toEqual([]);
      expect(caps.body.data.features.PRODUCTS_INVESTMENTS.state).toBe('ENABLED');
      expect(caps.body.data.features.FINANCIAL_LEDGER.state).toBe('ENABLED');
      expect(caps.body.data.features.INVESTMENT_LIFECYCLE.state).toBe('UNAVAILABLE');
      for (const a of Object.values(caps.body.data.directActions)) expect(a).toMatchObject({ state: 'UNAVAILABLE', available: false });
      const id = randomUUID();
      const before = await Promise.all([t.prisma.investment.count(), t.prisma.ledgerJournal.count(), t.prisma.adminApprovalRequest.count()]);
      const writes = ['products', `products/${id}/change-requests`, 'investments', `investments/${id}/change-requests`, `maturities/${id}/change-requests`,
        `interest-periods/${id}/change-requests`, 'transactions', `transactions/${id}/change-requests`, 'finance/statements',
        `finance/reconciliation/${id}/change-requests`, 'finance/adjustment-requests', 'money-flow-verifications',
        // Operational closeout routes are NOT part of the 15-route inspection allowlist.
        'finance/wht/remittance-batches', `finance/wht/remittance-batches/${id}/change-requests`];
      for (const path of writes) {
        const r = await c.send('POST', `${API}/${path}`, { ...live, body: {}, idempotencyKey: `idem_${randomBytes(12).toString('hex')}` });
        expect([path, r.status, r.body.error?.code]).toEqual([path, 503, 'FEATURE_UNAVAILABLE']);
      }
      const patch = await c.send('PATCH', `${API}/products/${id}/draft`, { ...live, body: {}, idempotencyKey: `idem_${randomBytes(12).toString('hex')}` });
      expect(patch.status).toBe(503);
      for (const path of ['finance/release-policy', 'finance/wht/schedule?currency=NGN&periodStart=2026-11-01&periodEnd=2026-11-30', 'finance/wht/remittance-batches',
        `finance/wht/remittance-batches/${id}`, 'finance/opening-state', `finance/balance-contract/${id}`]) {
        const r = await c.send('GET', `${API}/${path}`, live);
        expect([path, r.status, r.body.error?.code]).toEqual([path, 503, 'FEATURE_UNAVAILABLE']);
      }
      for (const quote of ['redemption-quote', 'rollover-quote', 'interest-schedule']) {
        expect((await c.send('GET', `${API}/investments/${id}/${quote}`, live)).status).toBe(503);
      }
      const st = await c.send('POST', `${API}/governance/step-up`, { ...live, body: {
        operation: 'governance.request.LEDGER_ADJUSTMENT', targetType: 'ledger_currency', targetId: 'NGN', targetVersion: 0,
        payloadHash: sha256Hex(JSON.stringify({})),
      } });
      expect(st.status).toBe(503);
      expect(await Promise.all([t.prisma.investment.count(), t.prisma.ledgerJournal.count(), t.prisma.adminApprovalRequest.count()])).toEqual(before);
    } finally {
      await cleanAdminTables(t.prisma);
      await t.app.close();
    }
  });

  it('FL-28 (A6/A7 x A4/A5 read-only compatibility) the A6 finance reads are NEVER part of inspection: 503 under approved-v1 and under a malformed value, 200 only with the full flags', async () => {
    const a6 = (id: string) => [['finance/trial-balance?currency=NGN', 'FINANCIAL_LEDGER'], [`finance/account-balances/${id}`, 'FINANCIAL_LEDGER'], ['obligations', 'PRODUCTS_INVESTMENTS']] as const;
    for (const [env, inspection] of [[{ ADMIN_A4A5_READ_ONLY_ENABLED: 'approved-v1' }, true], [{ ADMIN_A4A5_READ_ONLY_ENABLED: 'true' }, false], [{}, null]] as const) {
      const t = await boot({ ...env });
      try {
        await cleanAdminTables(t.prisma);
        const c = new SignedAdminClient(t);
        const live = await financeLogin(t, c);
        // The A4/A5 inspection surface is on only for exactly approved-v1 (proves the mode under test is active).
        expect([JSON.stringify(env), (await c.send('GET', `${API}/finance/summary`, live)).status]).toEqual([JSON.stringify(env), inspection === false ? 503 : 200]);
        for (const [path, feature] of a6(randomUUID())) {
          expect((await c.send('GET', `${API}/${path}`)).status).toBe(401);
          const r = await c.send('GET', `${API}/${path}`, live);
          if (inspection === null) {
            expect([path, r.status === 503]).toEqual([path, false]);
          } else {
            expect([JSON.stringify(env), path, r.status, r.body.error?.code, r.body.error?.context?.feature]).toEqual([JSON.stringify(env), path, 503, 'FEATURE_UNAVAILABLE', feature]);
          }
        }
      } finally {
        await cleanAdminTables(t.prisma);
        await t.app.close();
      }
    }
  });

  it('FL-07 both off by default; each flag independent; ledger off without a valid key; both require the A2 + A3 flags; capabilities report ENABLED|UNAVAILABLE', async () => {
    await check({ ADMIN_PRODUCTS_INVESTMENTS_ENABLED: undefined, ADMIN_FINANCIAL_LEDGER_ENABLED: undefined }, { products: 503, transactions: 503, productsFeature: 'PRODUCTS_INVESTMENTS', ledgerFeature: 'FINANCIAL_LEDGER' });
    const capsA4 = await check({ ADMIN_FINANCIAL_LEDGER_ENABLED: undefined }, { products: 200, transactions: 503, ledgerFeature: 'FINANCIAL_LEDGER' });
    expect(JSON.stringify(capsA4)).toContain('UNAVAILABLE');
    await check({ ADMIN_PRODUCTS_INVESTMENTS_ENABLED: undefined }, { products: 503, transactions: 200, productsFeature: 'PRODUCTS_INVESTMENTS' });
    // Ledger flag on, key missing / reusing another admin secret → the ledger stays OFF (fail closed).
    await check({ ADMIN_LEDGER_REFERENCE_DIGEST_KEY: undefined }, { products: 200, transactions: 503, ledgerFeature: 'FINANCIAL_LEDGER' });
    await check({ ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS: 'ref-test-1:' + REF_KEY.toString('base64url') }, { products: 200, transactions: 503, ledgerFeature: 'FINANCIAL_LEDGER' });
    // A flag value other than exactly approved-v1 is off.
    await check({ ADMIN_PRODUCTS_INVESTMENTS_ENABLED: 'true' }, { products: 503, transactions: 200, productsFeature: 'PRODUCTS_INVESTMENTS' });
    // Explicit malformed inspection settings fail closed even when both full flags are on.
    await check({ ADMIN_A4A5_READ_ONLY_ENABLED: 'true' }, { products: 503, transactions: 503, productsFeature: 'PRODUCTS_INVESTMENTS', ledgerFeature: 'FINANCIAL_LEDGER' });
    // Without the A3 flag, neither A4/A5 feature is on.
    await check({ ADMIN_INVESTOR_ACCOUNTS_ENABLED: undefined }, { products: 503, transactions: 503, productsFeature: 'PRODUCTS_INVESTMENTS', ledgerFeature: 'FINANCIAL_LEDGER' });
  });

});

describe('Admin A4/A5 runtime responses ≡ OpenAPI (FL-12)', () => {
  it('FL-12 every exercised A4/A5 response validates strictly against ADMIN_A4_A5_OPENAPI.json; coverage of all 41 operations (0.7.0-a4a5-ops)', () => {
    if (validated.length === 0) return; // run in isolation (-t): nothing exercised
    const bad = validated.filter((v) => v.errors.length > 0);
    expect(bad.map((b) => `${b.op} ${b.status}: ${b.errors.slice(0, 4).join(' | ')}`)).toEqual([]);
    const ops = new Set(validated.map((v) => v.op));
    const documented = Object.entries(loadOpenApiJson('ADMIN_A4_A5_OPENAPI.json').paths).flatMap(([p, m]) => Object.keys(m).filter((x) => ['get', 'post', 'patch'].includes(x)).map((x) => `${x.toUpperCase()} ${p}`));
    expect(documented.filter((d) => !ops.has(d))).toEqual([]);
    // Coverage report (operation → statuses) for the acceptance evidence.
    const cov: Record<string, number[]> = {};
    for (const v of validated) cov[v.op] = [...new Set([...(cov[v.op] ?? []), v.status])].sort();
    console.log(`A4A5_OPENAPI_COVERAGE ${JSON.stringify(cov)}`);
  });

  it('A6-04 every exercised A6 response validates strictly against ADMIN_A6_A7_OPENAPI.json (success and denial, no-store); all 3 A6 operations exercised with a 2xx', () => {
    const got = a6a7Results();
    if (got.length === 0) return; // run in isolation (-t): nothing exercised
    expect(got.filter((v) => v.errors.length > 0).map((b) => `${b.op} ${b.status}: ${b.errors.slice(0, 4).join(' | ')}`)).toEqual([]);
    expect(got.filter((v) => !v.noStore && !v.unknownRoute).map((v) => `${v.op} ${v.status}`)).toEqual([]);
    const a6Ops = documentedA6A7Ops((p) => p.startsWith('/admin/finance/') || p === '/admin/obligations');
    expect(a6Ops).toHaveLength(3);
    const ok = new Set(got.filter((v) => v.status >= 200 && v.status < 300).map((v) => v.op));
    expect(a6Ops.filter((o) => !ok.has(o))).toEqual([]);
    const cov: Record<string, number[]> = {};
    for (const v of got) cov[v.op] = [...new Set([...(cov[v.op] ?? []), v.status])].sort();
    console.log(`A6_OPENAPI_COVERAGE ${JSON.stringify(cov)}`);
  });
});
