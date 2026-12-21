import { execFile, spawnSync } from 'node:child_process';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { A8A9_DOCUMENT_ENTITLEMENT, A8A9_DOCUMENT_URL_SIGNER, DocumentEntitlementPort, DocumentUrlSigner } from '../src/modules/admin/a8a9/a8a9-documents.source';
import { assertExportWorkerRole, renderCsv, runExportPass, runExportWorker } from '../src/modules/admin/a8a9/export-worker';
import { assertDestructiveTestDatabaseAllowed } from './utils/e2e-db-guard';
import { cleanDatabase } from './utils/test-app';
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
  totpNow,
} from './utils/admin-test-kit';
import { a8a9Results, documentedA8A9Ops, instrumentA8A9 } from './utils/a8a9-contract';

/**
 * Phase A8/A9 — documents, support, exports, dashboard and settings [REAL-PG]. Synthetic staff, investors, KYC documents
 * and tickets only. Document storage and the KYC staff entitlement are in-memory fakes (production binds DenyAll /
 * not-configured ports: nothing is listed and storage answers 503). The export worker connects as the dedicated
 * starfetch_export_worker role. Every A8/A9 response is validated strictly against the frozen contract (AD-20).
 */
const API = '/api/v1/admin';
const A = `${API}/auth`;
const ON = 'approved-v1';
const A8A9_ENV = {
  ADMIN_STAFF_GOVERNANCE_ENABLED: ON,
  ADMIN_INVESTOR_ACCOUNTS_ENABLED: ON,
  ADMIN_DOCUMENTS_ENABLED: ON,
  ADMIN_DOCUMENT_DOWNLOADS_ENABLED: ON,
  ADMIN_SUPPORT_ENABLED: ON,
  ADMIN_SUPPORT_MANUAL_INTAKE_ENABLED: ON, // requested, but ignored: D-35 keeps manual intake blocked
  ADMIN_REPORTS_ENABLED: ON,
  ADMIN_AUDIT_LOGS_ENABLED: ON,
  ADMIN_EXPORT_WORKER_ENABLED: ON,
  ADMIN_DASHBOARD_ENABLED: ON,
  ADMIN_SETTINGS_ENABLED: ON,
};
const EXPORT_WORKER_URL = process.env.ADMIN_TEST_EXPORT_WORKER_DATABASE_URL;
const SECRET_FIELDS = /passwordHash|tokenHash|authzEvidence|idempotencyKey|requestHash|objectKey|storageKey|sf_[a-z]+_sandbox_pw/;
const REASON = 'Synthetic review of the request bindings.';

type Live = { session: string; csrf: string };

class FakeEntitlement implements DocumentEntitlementPort {
  readonly integrated = true;
  readonly denied = new Set<string>();
  async allows(staffId: string): Promise<boolean> {
    return !this.denied.has(staffId);
  }
}
class FakeSigner implements DocumentUrlSigner {
  readonly configured = true;
  readonly signed: Array<{ disposition: string; ttlSeconds: number }> = [];
  async sign(i: { objectKey: string; disposition: 'inline' | 'attachment'; ttlSeconds: number }): Promise<string> {
    this.signed.push({ disposition: i.disposition, ttlSeconds: i.ttlSeconds });
    return `https://documents.sandbox.invalid/o/${randomBytes(8).toString('hex')}?ttl=${i.ttlSeconds}&d=${i.disposition}`;
  }
}

describe('Admin A8/A9 documents, support, exports, dashboard and settings (AD-01 …)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let worker: PrismaClient;
  const entitlement = new FakeEntitlement();
  const signer = new FakeSigner();
  let n = 0;
  const email = (p = 'ad') => `${p}${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;
  const providers = () => [
    { provide: A8A9_DOCUMENT_ENTITLEMENT, useValue: entitlement },
    { provide: A8A9_DOCUMENT_URL_SIGNER, useValue: signer },
  ];

  beforeAll(async () => {
    if (!EXPORT_WORKER_URL) throw new Error('ADMIN_TEST_EXPORT_WORKER_DATABASE_URL (the dedicated export worker role) is required for the A8/A9 suite.');
    t = await createAdminTestApp(makeAdminEnv(), A8A9_ENV, providers());
    c = instrumentA8A9(new SignedAdminClient(t));
    worker = new PrismaClient({ datasources: { db: { url: EXPORT_WORKER_URL } } });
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
    await cleanAdminTables(t.prisma);
    await cleanKyc();
    await cleanDatabase(t.prisma);
  }
  beforeEach(async () => {
    await cleanAll();
    t.redis.store.clear();
    entitlement.denied.clear();
    signer.signed.length = 0;
    // The custody guards compare issuedAt / redeemedAt with the database clock: run the app clock just behind real time.
    t.clock.set(Date.now() - 8 * 60_000);
  });
  afterAll(async () => {
    await cleanAll();
    await worker.$disconnect();
    await t.app.close();
  });

  /** Moves the app clock forward (never back: TOTP steps stay monotonic) to just behind real time. */
  async function nearReal(lagMs = 25_000) {
    const target = Date.now() - lagMs;
    const cur = t.clock.now().getTime();
    if (cur > target) await new Promise((r) => setTimeout(r, Math.min(cur - target, 35_000)));
    t.clock.set(Math.max(t.clock.now().getTime(), Date.now() - lagMs));
  }

  // ── Fixtures ───────────────────────────────────────────────────────────

  const OPS_PERMS = [
    'approvals.read',
    'staff.read',
    'accounts.read',
    'notifications.read',
    'security.monitor.read',
    'documents.read',
    'documents.view',
    'documents.access-history.read',
    'documents.download.request',
    'documents.download.approve',
    'support.read',
    'support.respond',
    'support.assign',
    'support.escalate',
    'support.internal-notes.read',
    'support.internal-notes.write', // proposed key: grantable only through an approved role definition change (simulated here)
    'reports.read',
    'reports.export.request',
    'reports.export.approve',
    'audit.read',
    'audit.export.request',
    'audit.export.approve',
    'admin.dashboard.read',
    'settings.read',
    'settings.integration.read',
    'settings.general.manage',
    'settings.security.manage',
    'settings.change.approve', // held by a non-Super-Admin here only to prove the Super Admin checker rule (AD-14)
  ];
  /** A narrow role: can read and request report exports but holds no source permission (staff.read) and no notes key. */
  const NARROW_PERMS = ['documents.read', 'support.read', 'support.respond', 'reports.read', 'reports.export.request', 'admin.dashboard.read', 'settings.read'];

  async function team() {
    const now = t.clock.now();
    await approveRoleDefinitionForTest(t.prisma, 'OPERATIONS', { now, permissions: OPS_PERMS });
    await approveRoleDefinitionForTest(t.prisma, 'INVESTMENT_MANAGER', { now, permissions: NARROW_PERMS });
    await approveRoleDefinitionForTest(t.prisma, 'SUPER_ADMIN', { now });
    const m: SeededStaff[] = [];
    for (let i = 0; i < 3; i += 1) m.push(await seedActiveStaff(t, email('ops'), ['OPERATIONS']));
    const nar = await seedActiveStaff(t, email('im'), ['INVESTMENT_MANAGER']);
    const sa = await seedActiveStaff(t, email('sa'), ['SUPER_ADMIN']);
    const ml: Live[] = [];
    for (const s of m) ml.push(await loginStaff(t, c, s));
    return { m, ml, nar, ln: await loginStaff(t, c, nar), sa, ls: await loginStaff(t, c, sa) };
  }
  type Team = Awaited<ReturnType<typeof team>>;

  async function investorUser(): Promise<string> {
    const id = randomUUID();
    const mail = email('inv');
    await t.prisma.user.create({ data: { id, email: mail, normalizedEmail: mail, passwordHash: 'synthetic-not-a-hash' } });
    await t.prisma.investorProfile.create({ data: { userId: id, firstName: 'Synthetic', lastName: 'Investor' } });
    return id;
  }

  /** A CLEAN, uploaded individual KYC document (fixture written with the source guards disabled in one transaction). */
  async function kycDocument(userId: string, scan: 'CLEAN' | 'PENDING' = 'CLEAN'): Promise<string> {
    assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
    const profile = (await t.prisma.individualKycProfile.findUnique({ where: { investorUserId: userId } })) ?? (await t.prisma.individualKycProfile.create({ data: { investorUserId: userId } }));
    const id = randomUUID();
    await t.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_documents" DISABLE TRIGGER "individual_kyc_documents_insert_guard"`);
      await tx.$executeRawUnsafe(
        `INSERT INTO "individual_kyc_documents" ("id", "kycProfileId", "investorUserId", "documentType", "storageKey", "originalFilename", "contentType", "sizeBytes", "status", "scanStatus", "uploadExpiresAt", "uploadedAt", "updatedAt")
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'PASSPORT', $4, 'passport.pdf', 'application/pdf', 2048, 'UPLOADED', $5::"IndividualKycDocumentScanStatus", now(), now(), now())`,
        id,
        profile.id,
        userId,
        `kyc/synthetic/${id}.pdf`,
        scan,
      );
      await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_documents" ENABLE TRIGGER "individual_kyc_documents_insert_guard"`);
    });
    return `ind_${id}`;
  }

  /** An OPEN ticket (no intake channel exists — D-35 — so tickets are synthetic fixtures; the table has no insert guard). */
  async function ticket(userId: string, subject = 'Statement question'): Promise<string> {
    const id = randomUUID();
    await t.prisma.supportTicket.create({ data: { id, reference: `SUP-${randomBytes(4).toString('hex').toUpperCase()}`, investorUserId: userId, subject, intakeChannel: 'MANUAL', status: 'OPEN', version: 1 } });
    return id;
  }

  async function stepUp(live: Live, s: SeededStaff, operation: string, targetType: string, targetId: string, targetVersion: number, body: unknown) {
    t.redis.store.clear();
    const st = await c.send('POST', `${API}/governance/step-up`, { ...live, body: { operation, targetType, targetId, targetVersion, payloadHash: sha256Hex(JSON.stringify(body)) } });
    expect([st.status, st.body.error?.code, st.body.error?.message]).toEqual([200, undefined, undefined]);
    t.clock.nextTotpStep();
    const v = await c.send('POST', `${A}/step-up/verify`, { ...live, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } }).expect(200);
    return v.body.data.stepUpToken as string;
  }

  async function maker(live: Live, s: SeededStaff, action: string, targetType: string, targetId: string, version: number, path: string, body: Record<string, unknown>) {
    const token = await stepUp(live, s, `governance.request.${action}`, targetType, targetId, version, body);
    return c.send('POST', `${API}/${path}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${version}"` });
  }

  async function decide(live: Live, s: SeededStaff, id: string, decision: 'approve' | 'reject' = 'approve', sync = false) {
    const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    const body = { reason: 'Checked against the request and its bindings.' };
    if (sync) await nearReal();
    const token = await stepUp(live, s, `governance.${decision}`, 'admin_approval_request', id, r.version, body);
    return c.send('POST', `${API}/approvals/${id}/${decision}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${r.version}"` });
  }

  /** Maker (index a) requests, checker approves. Returns the approval id. */
  async function approved(tm: Team, a: number, checker: { live: Live; s: SeededStaff }, action: string, targetType: string, targetId: string, version: number, path: string, body: Record<string, unknown>, sync = false) {
    const r = await maker(tm.ml[a], tm.m[a], action, targetType, targetId, version, path, body);
    expect([r.status, r.body.error?.code, r.body.error?.context]).toEqual([202, undefined, undefined]);
    const d = await decide(checker.live, checker.s, r.body.data.id, 'approve', sync);
    expect([d.status, d.body.error?.code, d.body.error?.context]).toEqual([200, undefined, undefined]);
    return r.body.data.id as string;
  }

  async function approvedDownload(tm: Team, documentId: string, a = 0, b = 1) {
    const requestId = randomUUID();
    await approved(tm, a, { live: tm.ml[b], s: tm.m[b] }, 'DOCUMENT_DOWNLOAD', 'document_download_request', requestId, 0, `documents/${documentId}/download-requests`, { requestId, reason: REASON }, true);
    return t.prisma.documentAccessGrant.findUniqueOrThrow({ where: { downloadRequestId: requestId } });
  }

  async function approvedExport(tm: Team, kind: 'REPORT' | 'AUDIT', body: Record<string, unknown>, a = 0, b = 1) {
    const exportId = randomUUID();
    const action = kind === 'AUDIT' ? 'AUDIT_EXPORT' : 'REPORT_EXPORT';
    const path = kind === 'AUDIT' ? 'audit-logs/exports' : 'reports/exports';
    await approved(tm, a, { live: tm.ml[b], s: tm.m[b] }, action, 'report_export_job', exportId, 0, path, { exportId, ...body, reason: REASON });
    return exportId;
  }

  async function runWorker(maxJobs = 5) {
    await assertExportWorkerRole(worker, 'starfetch_export_worker');
    return runExportPass(worker, { maxJobs, now: () => new Date(), workerRunId: `ew-test-${randomBytes(4).toString('hex')}` });
  }

  // Dates follow the APP clock (the server validates ranges against it), not the wall clock: robust around midnight UTC.
  const day = (offset: number) => new Date(t.clock.now().getTime() + offset * 86_400_000).toISOString().slice(0, 10);
  const today = () => day(0);
  const daysAgo = (d: number) => day(-d);
  const tomorrow = () => day(1);
  const retrieve = (live: Live, kind: 'reports' | 'audit-logs', id: string) => c.send('POST', `${API}/${kind}/exports/${id}/retrievals`, { ...live, body: {} }).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (x: Buffer) => chunks.push(x));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  const json = (b: unknown) => JSON.parse((b as Buffer).toString('utf8')) as { error?: { code?: string; context?: { blockers?: string[] } } };

  // ── AD-01 feature gates ───────────────────────────────────────────────

  it('AD-01 every A8/A9 feature is OFF by default (503 FEATURE_OFF before authorization); manual intake stays 503 D35_INTAKE_NOT_APPROVED even when requested', async () => {
    const adminEnv = t.adminEnv;
    await t.app.close();
    t = await createAdminTestApp(adminEnv, { ADMIN_STAFF_GOVERNANCE_ENABLED: ON }, providers());
    c = instrumentA8A9(new SignedAdminClient(t));
    t.clock.set(Date.now() - 8 * 60_000);
    try {
      const tm = await team();
      const probes: Array<[string, string]> = [
        ['GET', 'documents'],
        ['GET', 'support/tickets'],
        ['GET', 'reports/catalogue'],
        ['GET', 'audit-logs'],
        ['GET', 'dashboard/summary'],
        ['GET', 'settings'],
        ['POST', 'support/manual-intake'],
      ];
      for (const [m, p] of probes) {
        const r = await c.send(m as 'GET' | 'POST', `${API}/${p}`, { ...tm.ml[0], ...(m === 'POST' ? { body: {}, idempotencyKey: key() } : {}) });
        expect([p, r.status, r.body.error?.code]).toEqual([p, 503, expect.any(String)]);
        expect(String(r.headers['cache-control'])).toMatch(/no-store/);
      }
      const intake = await c.send('POST', `${API}/support/manual-intake`, { ...tm.ml[0], body: {}, idempotencyKey: key() });
      expect(intake.body.error?.context?.blockers).toEqual(['D35_INTAKE_NOT_APPROVED']);
    } finally {
      await t.app.close();
      t = await createAdminTestApp(adminEnv, A8A9_ENV, providers());
      c = instrumentA8A9(new SignedAdminClient(t));
    }
  });

  it('AD-02 manual intake with every flag ON: 503 D35_INTAKE_NOT_APPROVED for every caller (the D-35 code constant wins)', async () => {
    const tm = await team();
    for (const live of [tm.ml[0], tm.ln]) {
      const r = await c.send('POST', `${API}/support/manual-intake`, { ...live, body: { subject: 'x' }, idempotencyKey: key() });
      expect([r.status, r.body.error?.context?.blockers]).toEqual([503, ['D35_INTAKE_NOT_APPROVED']]);
    }
    expect(await t.prisma.supportTicket.count()).toBe(0);
  });

  // ── Documents ─────────────────────────────────────────────────────────

  it('AD-03 documents: list / detail / view (inline URL ≤ 60 s, VIEW grant + audit) / access history; entitlement denial = 404; no storage keys leak', async () => {
    const tm = await team();
    const userId = await investorUser();
    const docId = await kycDocument(userId);
    const list = await c.send('GET', `${API}/documents?pageSize=10`, tm.ml[0]);
    expect([list.status, list.body.data.items.map((d: { id: string }) => d.id), list.body.data.hasMore]).toEqual([200, [docId], false]);
    const one = await c.send('GET', `${API}/documents/${docId}`, tm.ml[0]);
    expect([one.status, one.body.data.id, one.body.data.availability]).toEqual([200, docId, 'AVAILABLE']);
    expect(JSON.stringify(one.body)).not.toMatch(SECRET_FIELDS);
    await nearReal(5_000);
    const view = await c.send('POST', `${API}/documents/${docId}/view`, { ...tm.ml[0], body: {} });
    expect([view.status, view.body.error?.code]).toEqual([200, undefined]);
    expect(view.body.data).toMatchObject({ disposition: 'inline', watermark: 'NOT_APPLIED' });
    expect(view.body.data.expiresInSeconds).toBeLessThanOrEqual(60);
    expect(signer.signed.at(-1)).toEqual({ disposition: 'inline', ttlSeconds: view.body.data.expiresInSeconds });
    const g = await t.prisma.documentAccessGrant.findUniqueOrThrow({ where: { id: view.body.data.grantId } });
    expect([g.kind, g.staffId, g.expiresAt.getTime() - g.issuedAt.getTime() <= 60_000]).toEqual(['VIEW', tm.m[0].staffId, true]);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'DOCUMENT_VIEW_GRANTED', targetId: docId } })).toBe(1);
    const hist = await c.send('GET', `${API}/documents/${docId}/access-history`, tm.ml[0]);
    expect([hist.status, hist.body.data.items.length]).toEqual([200, 1]);
    // Narrow role: documents.read only — view is 403; entitlement denied — the document does not exist for that staff member.
    expect((await c.send('POST', `${API}/documents/${docId}/view`, { ...tm.ln, body: {} })).status).toBe(403);
    entitlement.denied.add(tm.m[1].staffId);
    expect((await c.send('GET', `${API}/documents/${docId}`, tm.ml[1])).status).toBe(404);
    expect((await c.send('GET', `${API}/documents?pageSize=10`, tm.ml[1])).body.data.items).toEqual([]);
    expect((await c.send('GET', `${API}/documents/ind_not-a-document`, tm.ml[0])).status).toBe(400);
  });

  it('AD-04 downloads: maker-checker approval → one DOWNLOAD grant (window ≤ 15 min); redeemed once by the grantee (attachment URL ≤ 60 s); others / repeats / expiry refused', async () => {
    const tm = await team();
    const userId = await investorUser();
    const docId = await kycDocument(userId);
    // The maker cannot approve their own request (A2 engine); a different checker does.
    const g = await approvedDownload(tm, docId, 0, 1);
    expect([g.kind, g.staffId, g.redeemedAt]).toEqual(['DOWNLOAD', tm.m[0].staffId, null]);
    expect(g.expiresAt.getTime() - g.issuedAt.getTime()).toBeLessThanOrEqual(15 * 60_000);
    // Not the grantee: refused, nothing redeemed.
    const other = await c.send('POST', `${API}/documents/${docId}/download-grants/${g.id}/redeem`, { ...tm.ml[2], body: {} });
    expect(other.status).toBeGreaterThanOrEqual(403);
    expect((await t.prisma.documentAccessGrant.findUniqueOrThrow({ where: { id: g.id } })).redeemedAt).toBeNull();
    await nearReal(5_000);
    const ok = await c.send('POST', `${API}/documents/${docId}/download-grants/${g.id}/redeem`, { ...tm.ml[0], body: {} });
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    expect(ok.body.data).toMatchObject({ grantId: g.id, disposition: 'attachment' });
    expect(ok.body.data.expiresInSeconds).toBeLessThanOrEqual(60);
    const again = await c.send('POST', `${API}/documents/${docId}/download-grants/${g.id}/redeem`, { ...tm.ml[0], body: {} });
    expect([again.status, again.body.error?.context?.blockers]).toEqual([409, ['GRANT_ALREADY_REDEEMED']]);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: { in: ['DOCUMENT_DOWNLOAD_APPROVED', 'DOCUMENT_DOWNLOAD_URL_ISSUED'] } } })).toBe(2);
    // A second grant left unredeemed past its window: GRANT_EXPIRED.
    const g2 = await approvedDownload(tm, docId, 0, 2);
    t.clock.set(g2.expiresAt.getTime() + 1_000);
    const late = await c.send('POST', `${API}/documents/${docId}/download-grants/${g2.id}/redeem`, { ...tm.ml[0], body: {} });
    expect([late.status, late.body.error?.context?.blockers]).toEqual([409, ['GRANT_EXPIRED']]);
  });

  it('AD-05 download requests are blocked while the document is not AVAILABLE (scan pending): explicit 422 blocker, no approval row', async () => {
    const tm = await team();
    const docId = await kycDocument(await investorUser(), 'PENDING');
    const requestId = randomUUID();
    const r = await maker(tm.ml[0], tm.m[0], 'DOCUMENT_DOWNLOAD', 'document_download_request', requestId, 0, `documents/${docId}/download-requests`, { requestId, reason: REASON });
    expect([r.status, r.body.error?.context?.blockers]).toEqual([422, ['DOCUMENT_NOT_AVAILABLE']]);
    expect(await t.prisma.adminApprovalRequest.count({ where: { action: 'DOCUMENT_DOWNLOAD' } })).toBe(0);
  });

  // ── Support ───────────────────────────────────────────────────────────

  it('AD-06 support: list / detail; respond (Idempotency-Key replay, reuse 422, If-Match 428 / 409); assign; escalate (never down); closed tickets are final', async () => {
    const tm = await team();
    const userId = await investorUser();
    const id = await ticket(userId);
    const list = await c.send('GET', `${API}/support/tickets?pageSize=10`, tm.ml[0]);
    expect([list.status, list.body.data.items.map((x: { id: string }) => x.id)]).toEqual([200, [id]]);
    const det = await c.send('GET', `${API}/support/tickets/${id}`, tm.ml[0]);
    expect([det.status, det.body.data.version]).toEqual([200, 1]);
    const body = { body: 'Thanks — your statement is attached in the portal.', status: 'AWAITING_INVESTOR' };
    expect((await c.send('POST', `${API}/support/tickets/${id}/responses`, { ...tm.ml[0], body, idempotencyKey: key() })).status).toBe(428);
    const k = key();
    const r1 = await c.send('POST', `${API}/support/tickets/${id}/responses`, { ...tm.ml[0], body, idempotencyKey: k, ifMatch: '"1"' });
    expect([r1.status, r1.body.error?.code]).toEqual([201, undefined]);
    const replay = await c.send('POST', `${API}/support/tickets/${id}/responses`, { ...tm.ml[0], body, idempotencyKey: k, ifMatch: '"1"' });
    expect([replay.status, replay.body.data]).toEqual([201, r1.body.data]);
    const reuse = await c.send('POST', `${API}/support/tickets/${id}/responses`, { ...tm.ml[0], body: { body: 'different' }, idempotencyKey: k, ifMatch: '"2"' });
    expect([reuse.status, reuse.body.error?.code]).toEqual([422, 'IDEMPOTENCY_KEY_REUSED']);
    const stale = await c.send('POST', `${API}/support/tickets/${id}/responses`, { ...tm.ml[0], body: { body: 'stale' }, idempotencyKey: key(), ifMatch: '"1"' });
    expect(stale.status).toBe(409);
    expect(await t.prisma.supportMessage.count({ where: { ticketId: id } })).toBe(1);
    const asg = await c.send('POST', `${API}/support/tickets/${id}/assign`, { ...tm.ml[0], body: { assigneeStaffId: tm.m[1].staffId, reason: REASON }, idempotencyKey: key(), ifMatch: '"2"' });
    expect([asg.status, asg.body.data.assigneeStaffId ?? asg.body.data.assignee?.staffId]).toEqual([200, tm.m[1].staffId]);
    const e1 = await c.send('POST', `${API}/support/tickets/${id}/escalate`, { ...tm.ml[1], body: { level: 'COMPLIANCE', reason: REASON }, idempotencyKey: key(), ifMatch: '"3"' });
    expect([e1.status, e1.body.data.escalationLevel, e1.body.data.status]).toEqual([200, 'COMPLIANCE', 'ESCALATED']);
    const down = await c.send('POST', `${API}/support/tickets/${id}/escalate`, { ...tm.ml[1], body: { level: 'TIER_2', reason: REASON }, idempotencyKey: key(), ifMatch: '"4"' });
    expect(down.status).toBe(400);
    const t1 = await t.prisma.supportTicket.findUniqueOrThrow({ where: { id } });
    expect([t1.version, t1.status, t1.escalationLevel, t1.assigneeStaffId]).toEqual([4, 'ESCALATED', 'COMPLIANCE', tm.m[1].staffId]);
    expect((await t.prisma.supportTicketEvent.findMany({ where: { ticketId: id }, orderBy: { ticketVersion: 'asc' } })).map((e) => e.action)).toEqual(['RESPONDED', 'ASSIGNED', 'ESCALATED']);
    // A CLOSED ticket (closing is not an A8 action: synthetic fixture) refuses every write.
    const closed = await ticket(userId, 'Closed one');
    await t.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "support_tickets" DISABLE TRIGGER "zz_authz_evidence_guard"`);
      await tx.$executeRawUnsafe(`UPDATE "support_tickets" SET "status" = 'CLOSED', "version" = 2 WHERE "id" = $1::uuid`, closed);
      await tx.$executeRawUnsafe(`ALTER TABLE "support_tickets" ENABLE TRIGGER "zz_authz_evidence_guard"`);
    });
    const cr = await c.send('POST', `${API}/support/tickets/${closed}/responses`, { ...tm.ml[0], body: { body: 'late reply' }, idempotencyKey: key(), ifMatch: '"2"' });
    expect([cr.status, cr.body.error?.context?.blockers]).toEqual([422, ['TICKET_CLOSED']]);
    expect(JSON.stringify([det.body, r1.body, asg.body])).not.toMatch(SECRET_FIELDS);
  });

  it('AD-07 internal notes: support.internal-notes.write (catalogued, in no role baseline) is required to write; notes never change the ticket; read lists with total', async () => {
    const tm = await team();
    const id = await ticket(await investorUser());
    const k = key();
    const w = await c.send('POST', `${API}/support/tickets/${id}/internal-notes`, { ...tm.ml[0], body: { body: 'Called the investor; awaiting ID copy.' }, idempotencyKey: k });
    expect([w.status, w.body.error?.code]).toEqual([201, undefined]);
    const replay = await c.send('POST', `${API}/support/tickets/${id}/internal-notes`, { ...tm.ml[0], body: { body: 'Called the investor; awaiting ID copy.' }, idempotencyKey: k });
    expect([replay.status, replay.body.data]).toEqual([201, w.body.data]);
    expect((await c.send('POST', `${API}/support/tickets/${id}/internal-notes`, { ...tm.ln, body: { body: 'not allowed' }, idempotencyKey: key() })).status).toBe(403);
    const r = await c.send('GET', `${API}/support/tickets/${id}/internal-notes`, tm.ml[1]);
    expect([r.status, r.body.data.total, r.body.data.items.length]).toEqual([200, 1, 1]);
    expect((await t.prisma.supportTicket.findUniqueOrThrow({ where: { id } })).version).toBe(1);
    const baselines = await t.prisma.staffRoleDefinition.findMany({ where: { status: 'UNAPPROVED_BASELINE' } });
    for (const b of baselines) expect([b.roleKey, b.permissions.includes('support.internal-notes.write')]).toEqual([b.roleKey, false]);
  });

  // ── Exports ───────────────────────────────────────────────────────────

  it('AD-08 report export: catalogue; approved job → worker READY → CSV (text/csv, digest + remaining headers) to the requester only, ≤ 3 times; audited', async () => {
    const tm = await team();
    const cat = await c.send('GET', `${API}/reports/catalogue`, tm.ml[0]);
    expect([cat.status, cat.body.data.items.length]).toEqual([200, 4]);
    const id = await approvedExport(tm, 'REPORT', { reportKey: 'STAFF_DIRECTORY', parameters: { from: daysAgo(7), to: tomorrow() } });
    const q = await c.send('GET', `${API}/reports/exports/${id}`, tm.ml[0]);
    expect([q.status, q.body.data.status]).toEqual([200, 'QUEUED']);
    expect(await runWorker()).toMatchObject({ claimed: 1, ready: 1, failed: 0 });
    const job = await t.prisma.reportExportJob.findUniqueOrThrow({ where: { id } });
    expect([job.status, job.rowCount, job.attempts]).toEqual(['READY', 5, 1]);
    // Not the requester (holds every key): the export does not exist for them.
    expect((await retrieve(tm.ml[1], 'reports', id)).status).toBe(404);
    for (let i = 2; i >= 0; i -= 1) {
      const r = await retrieve(tm.ml[0], 'reports', id);
      expect([r.status, String(r.headers['content-type'])]).toEqual([200, 'text/csv; charset=utf-8']);
      const bytes = r.body as Buffer;
      expect(r.headers['x-sf-content-sha256']).toBe(createHash('sha256').update(bytes).digest('hex'));
      expect(r.headers['x-sf-content-sha256']).toBe(job.contentSha256);
      expect(r.headers['x-sf-retrievals-remaining']).toBe(String(i));
      expect(String(r.headers['cache-control'])).toMatch(/no-store/);
      const lines = bytes.toString('utf8').split('\r\n').filter(Boolean);
      expect(lines[0]).toBe('staffId,status,roles,mfaActive,createdAt,lastLoginAt');
      expect(lines).toHaveLength(6);
    }
    const fourth = await retrieve(tm.ml[0], 'reports', id);
    expect([fourth.status, json(fourth.body).error?.context?.blockers]).toEqual([422, ['RETRIEVALS_EXHAUSTED']]);
    expect(await t.prisma.reportExportRetrieval.count({ where: { jobId: id } })).toBe(3);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'EXPORT_RETRIEVED', targetId: id } })).toBe(3);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'EXPORT_JOB_COMPLETED', targetId: id, actorKind: 'SYSTEM' } })).toBe(1);
  });

  it('AD-09 report export needs the source permission (422 SOURCE_PERMISSION_REQUIRED) and a bounded range (≤ 31 days, to exclusive, not future)', async () => {
    const tm = await team();
    const exportId = randomUUID();
    const body = { exportId, reportKey: 'STAFF_DIRECTORY', parameters: {}, reason: REASON };
    const r = await maker(tm.ln, tm.nar, 'REPORT_EXPORT', 'report_export_job', exportId, 0, 'reports/exports', body);
    expect([r.status, r.body.error?.context?.blockers]).toEqual([422, ['SOURCE_PERMISSION_REQUIRED']]);
    const big = randomUUID();
    const r2 = await maker(tm.ml[0], tm.m[0], 'REPORT_EXPORT', 'report_export_job', big, 0, 'reports/exports', { exportId: big, reportKey: 'APPROVAL_REQUESTS', parameters: { from: daysAgo(40), to: today() }, reason: REASON });
    expect([r2.status, r2.body.error?.context?.blockers]).toEqual([422, ['RANGE_TOO_LARGE']]);
    expect(await t.prisma.adminApprovalRequest.count({ where: { action: 'REPORT_EXPORT' } })).toBe(0);
  });

  it('AD-10 audit log: list (total) and chain verification; audit export → worker → CSV of the allow-listed columns; range > the setting = 422', async () => {
    const tm = await team();
    const list = await c.send('GET', `${API}/audit-logs?pageSize=5`, tm.ml[0]);
    expect([list.status, typeof list.body.data.total, list.body.data.items.length <= 5]).toEqual([200, 'number', true]);
    const v = await c.send('GET', `${API}/audit-logs/verify`, tm.ml[0]);
    expect([v.status, v.body.data.status, v.body.data.firstBrokenSequence]).toEqual([200, 'INTACT', null]);
    const id = await approvedExport(tm, 'AUDIT', { parameters: { from: daysAgo(1), to: tomorrow() } });
    expect(await runWorker()).toMatchObject({ ready: 1 });
    const st = await c.send('GET', `${API}/audit-logs/exports/${id}`, tm.ml[0]);
    expect([st.status, st.body.data.status, st.body.data.retrievalsRemaining]).toEqual([200, 'READY', 3]);
    const r = await retrieve(tm.ml[0], 'audit-logs', id);
    expect(r.status).toBe(200);
    const lines = (r.body as Buffer).toString('utf8').split('\r\n').filter(Boolean);
    expect(lines[0]).toBe('sequence,occurredAt,actorKind,actorStaffId,action,targetType,targetId,outcome,reasonCode');
    expect(lines.length).toBeGreaterThan(1);
    expect((r.body as Buffer).toString('utf8')).not.toMatch(/authzEvidence|passwordHash|details/);
    const big = randomUUID();
    const r2 = await maker(tm.ml[0], tm.m[0], 'AUDIT_EXPORT', 'report_export_job', big, 0, 'audit-logs/exports', { exportId: big, parameters: { from: daysAgo(40), to: today() }, reason: REASON });
    expect([r2.status, r2.body.error?.context?.blockers]).toEqual([422, ['RANGE_TOO_LARGE']]);
  });

  it('AD-11 export worker: refuses without the flag / its own URL / its own role; a pass with nothing queued is a no-op', async () => {
    await expect(runExportWorker({ EXPORT_WORKER_DATABASE_URL: EXPORT_WORKER_URL })).rejects.toMatchObject({ code: 'EXPORT_WORKER_DISABLED' });
    await expect(runExportWorker({ ADMIN_EXPORT_WORKER_ENABLED: ON })).rejects.toMatchObject({ code: 'WORKER_DATABASE_URL_REQUIRED' });
    await expect(runExportWorker({ ADMIN_EXPORT_WORKER_ENABLED: ON, EXPORT_WORKER_DATABASE_URL: process.env.DATABASE_URL })).rejects.toMatchObject({ code: 'WORKER_ROLE_REQUIRED' });
    if (process.env.ADMIN_TEST_WORKER_DATABASE_URL) {
      await expect(runExportWorker({ ADMIN_EXPORT_WORKER_ENABLED: ON, EXPORT_WORKER_DATABASE_URL: process.env.ADMIN_TEST_WORKER_DATABASE_URL })).rejects.toMatchObject({ code: 'WORKER_ROLE_REQUIRED' });
    }
    expect(await runExportWorker({ ADMIN_EXPORT_WORKER_ENABLED: ON, EXPORT_WORKER_DATABASE_URL: EXPORT_WORKER_URL })).toMatchObject({ claimed: 0, ready: 0, failed: 0 });
  });

  it('AD-12 CSV rendering: formula escaping, RFC 4180 quoting, row / byte limits', () => {
    const r = renderCsv(['a', 'b'], [{ a: '=1+2', b: 'x,"y"' }, { a: '+cmd', b: '@sum' }, { a: '-2', b: null }], 10);
    expect(r.content.toString('utf8')).toBe(`a,b\r\n'=1+2,"x,""y"""\r\n'+cmd,'@sum\r\n'-2,\r\n`);
    expect(() => renderCsv(['a'], [{ a: 1 }, { a: 2 }], 1)).toThrow('ROW_LIMIT_EXCEEDED');
    expect(() => renderCsv(['a'], [{ a: 'x'.repeat(5_300_000) }], 10)).toThrow('SIZE_LIMIT_EXCEEDED');
  });

  // ── Dashboard and settings ────────────────────────────────────────────

  it('AD-13 dashboard: 8 tiles; unpermitted tiles UNAVAILABLE/PERMISSION_REQUIRED (never 0); financialPositions UNAVAILABLE/NOT_RELEASED', async () => {
    const tm = await team();
    const d = await c.send('GET', `${API}/dashboard/summary`, tm.ml[0]);
    expect(d.status).toBe(200);
    const tiles = d.body.data.tiles as Array<{ key: string; status: string; reason?: string | null; value?: number | null }>;
    expect(tiles.map((x) => x.key)).toEqual(['pendingApprovals', 'activeStaff', 'securityEvents24h', 'investmentAccountsActive', 'openSupportTickets', 'downloadRequestsPending', 'exportJobsQueued', 'financialPositions']);
    expect(tiles.find((x) => x.key === 'financialPositions')).toMatchObject({ status: 'UNAVAILABLE', reason: 'NOT_RELEASED' });
    expect(tiles.find((x) => x.key === 'activeStaff')).toMatchObject({ status: 'AVAILABLE', value: '5' });
    const nd = await c.send('GET', `${API}/dashboard/summary`, tm.ln);
    const nt = nd.body.data.tiles as Array<{ key: string; status: string; reason?: string; value?: number | null }>;
    expect(nt.find((x) => x.key === 'activeStaff')).toMatchObject({ status: 'UNAVAILABLE', reason: 'PERMISSION_REQUIRED' });
    expect(nt.find((x) => x.key === 'activeStaff')?.value ?? null).toBeNull();
  });

  it('AD-14 settings: defaults at version 0; integration status (states only); security change by maker → a different ACTIVE Super Admin approves → v1; applies at the next sign-in', async () => {
    const tm = await team();
    const s0 = await c.send('GET', `${API}/settings`, tm.ml[0]);
    expect([s0.status, s0.body.data.security.versionNo, s0.body.data.security.settings]).toEqual([200, 0, { schemaVersion: 1, idleTimeoutMinutes: 15, absoluteTimeoutHours: 8 }]);
    const integ = await c.send('GET', `${API}/settings/integration-status`, tm.ml[0]);
    expect([integ.status, integ.body.data.items.documentStorage, integ.body.data.items.supportIntake]).toEqual([200, 'CONFIGURED', 'NOT_INTEGRATED']);
    expect(JSON.stringify(integ.body)).not.toMatch(/sandbox|postgres|password|host/i);
    expect((await c.send('GET', `${API}/settings/integration-status`, tm.ln)).status).toBe(403);
    // Below the floor / unchanged: explicit blockers, no approval row.
    const weak = await maker(tm.ml[0], tm.m[0], 'SETTINGS_SECURITY_CHANGE', 'admin_settings', 'security', 0, 'settings/change-requests', { section: 'security', settings: { schemaVersion: 1, idleTimeoutMinutes: 30, absoluteTimeoutHours: 8 }, reason: REASON });
    expect([weak.status, weak.body.error?.context?.blockers]).toEqual([422, ['SETTING_BELOW_FLOOR']]);
    const same = await maker(tm.ml[0], tm.m[0], 'SETTINGS_SECURITY_CHANGE', 'admin_settings', 'security', 0, 'settings/change-requests', { section: 'security', settings: { schemaVersion: 1, idleTimeoutMinutes: 15, absoluteTimeoutHours: 8 }, reason: REASON });
    expect([same.status, same.body.error?.context?.blockers]).toEqual([422, ['SETTINGS_UNCHANGED']]);
    // A valid tightening: a non-Super-Admin checker is refused, a different ACTIVE Super Admin approves.
    const body = { section: 'security', settings: { schemaVersion: 1, idleTimeoutMinutes: 10, absoluteTimeoutHours: 4 }, reason: REASON };
    const req = await maker(tm.ml[0], tm.m[0], 'SETTINGS_SECURITY_CHANGE', 'admin_settings', 'security', 0, 'settings/change-requests', body);
    expect([req.status, req.body.error?.code]).toEqual([202, undefined]);
    const notSa = await decide(tm.ml[1], tm.m[1], req.body.data.id);
    expect(notSa.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(notSa.body.error)).toContain('SUPER_ADMIN_CHECKER_REQUIRED');
    const ok = await decide(tm.ls, tm.sa, req.body.data.id);
    expect([ok.status, ok.body.error?.code]).toEqual([200, undefined]);
    const s1 = await c.send('GET', `${API}/settings`, tm.ml[0]);
    expect([s1.body.data.security.versionNo, s1.body.data.security.settings.idleTimeoutMinutes]).toEqual([1, 10]);
    // Stale If-Match on the next request.
    t.redis.store.clear();
    const stale = await c.send('POST', `${API}/governance/step-up`, { ...tm.ml[0], body: { operation: 'governance.request.SETTINGS_SECURITY_CHANGE', targetType: 'admin_settings', targetId: 'security', targetVersion: 0, payloadHash: sha256Hex('{}') } });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
    // Next sign-in: the session limits are min(code floor, approved setting).
    const fresh = await seedActiveStaff(t, email('late'), ['OPERATIONS']);
    const before = t.clock.now().getTime();
    await loginStaff(t, c, fresh);
    const sess = await t.prisma.staffSession.findFirstOrThrow({ where: { staffAccountId: fresh.staffId }, orderBy: { createdAt: 'desc' } });
    const idle = (sess as unknown as { idleExpiresAt: Date }).idleExpiresAt.getTime() - before;
    const abs = (sess as unknown as { absoluteExpiresAt: Date }).absoluteExpiresAt.getTime() - before;
    expect(idle).toBeLessThanOrEqual(10 * 60_000 + 31_000);
    expect(idle).toBeGreaterThan(9 * 60_000);
    expect(abs).toBeLessThanOrEqual(4 * 3_600_000 + 31_000);
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'SETTINGS_CHANGED', targetId: 'security' } })).toBe(1);
  });

  // ── Negative SQL on populated tables ──────────────────────────────────

  it('AD-15 docs/admin/sql/ADMIN_A8A9_NEGATIVE.sql refuses every forged / altered row for the export worker, runtime, CLI, auditor and provisioner roles on populated tables — 0 skipped', async () => {
    const roles: Array<[string, string | undefined]> = [
      ['xwk', EXPORT_WORKER_URL],
      ['app', process.env.ADMIN_TEST_APP_DATABASE_URL],
      ['cli', process.env.ADMIN_TEST_CLI_DATABASE_URL],
      ['aud', process.env.ADMIN_TEST_AUDITOR_DATABASE_URL],
      ['prov', process.env.ADMIN_TEST_PROVISIONER_DATABASE_URL],
    ];
    const probe = spawnSync('psql', ['--version'], { encoding: 'utf8' });
    if (roles.some(([, u]) => !u?.trim()) || probe.status !== 0) {
      console.warn('AD-15 environment-skip: needs restricted mode (app / CLI / auditor / provisioner / export worker URLs) and psql on PATH');
      return;
    }
    const tm = await team();
    // Settings first (the Super Admin session is otherwise idle for the whole fixture): one approved general version.
    const gb = { section: 'general', settings: { schemaVersion: 1, downloadWindowMinutes: 5, exportRetentionHours: 24, auditExportMaxRangeDays: 31 }, reason: REASON };
    const gr = await maker(tm.ml[0], tm.m[0], 'SETTINGS_GENERAL_CHANGE', 'admin_settings', 'general', 0, 'settings/change-requests', gb);
    expect(gr.status).toBe(202);
    expect((await decide(tm.ls, tm.sa, gr.body.data.id)).status).toBe(200);
    const userId = await investorUser();
    const docId = await kycDocument(userId);
    // Documents: a VIEW grant, a redeemed DOWNLOAD grant, an unredeemed unexpired DOWNLOAD grant.
    await nearReal(5_000);
    expect((await c.send('POST', `${API}/documents/${docId}/view`, { ...tm.ml[0], body: {} })).status).toBe(200);
    const g1 = await approvedDownload(tm, docId, 0, 1);
    await nearReal(5_000);
    expect((await c.send('POST', `${API}/documents/${docId}/download-grants/${g1.id}/redeem`, { ...tm.ml[0], body: {} })).status).toBe(200);
    await approvedDownload(tm, docId, 0, 1);
    // Support: an open, assigned, escalated ticket with a reply, a note and events; a CLOSED ticket.
    const tid = await ticket(userId);
    expect((await c.send('POST', `${API}/support/tickets/${tid}/responses`, { ...tm.ml[0], body: { body: 'Reply.' }, idempotencyKey: key(), ifMatch: '"1"' })).status).toBe(201);
    expect((await c.send('POST', `${API}/support/tickets/${tid}/escalate`, { ...tm.ml[0], body: { level: 'TIER_2', reason: REASON }, idempotencyKey: key(), ifMatch: '"2"' })).status).toBe(200);
    expect((await c.send('POST', `${API}/support/tickets/${tid}/internal-notes`, { ...tm.ml[0], body: { body: 'Note.' }, idempotencyKey: key() })).status).toBe(201);
    const closed = await ticket(userId, 'Closed');
    await t.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "support_tickets" DISABLE TRIGGER "zz_authz_evidence_guard"`);
      await tx.$executeRawUnsafe(`UPDATE "support_tickets" SET "status" = 'CLOSED', "version" = 2 WHERE "id" = $1::uuid`, closed);
      await tx.$executeRawUnsafe(`ALTER TABLE "support_tickets" ENABLE TRIGGER "zz_authz_evidence_guard"`);
    });
    // Exports: READY (1 retrieval), READY exhausted (3), QUEUED, EXPIRED (fixture).
    const e1 = await approvedExport(tm, 'REPORT', { reportKey: 'STAFF_DIRECTORY', parameters: {} });
    const e2 = await approvedExport(tm, 'AUDIT', { parameters: { from: daysAgo(1), to: tomorrow() } });
    const e3 = await approvedExport(tm, 'REPORT', { reportKey: 'APPROVAL_REQUESTS', parameters: {} });
    expect(await runWorker(3)).toMatchObject({ ready: 3 });
    expect((await retrieve(tm.ml[0], 'reports', e1)).status).toBe(200);
    for (let i = 0; i < 3; i += 1) expect((await retrieve(tm.ml[0], 'audit-logs', e2)).status).toBe(200);
    await t.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`ALTER TABLE "report_export_jobs" DISABLE TRIGGER USER`);
      await tx.$executeRawUnsafe(`UPDATE "report_export_jobs" SET "status" = 'EXPIRED', "version" = "version" + 1 WHERE "id" = $1::uuid`, e3);
      await tx.$executeRawUnsafe(`ALTER TABLE "report_export_jobs" ENABLE TRIGGER USER`);
    });
    await approvedExport(tm, 'REPORT', { reportKey: 'STAFF_DIRECTORY', parameters: {} }); // stays QUEUED
    const before = await t.prisma.reportExportJob.findMany({ orderBy: { id: 'asc' } });
    const results: Record<string, string> = {};
    for (const [as, url] of roles) {
      const conn = new URL(url!);
      conn.searchParams.delete('schema');
      const r = spawnSync('psql', [conn.toString(), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', `as=${as}`, '-f', join(__dirname, '..', 'docs', 'admin', 'sql', 'ADMIN_A8A9_NEGATIVE.sql')], { encoding: 'utf8' });
      const out = `${r.stdout}\n${r.stderr}`;
      results[as] = `${r.status} ${out.match(/A8A9_NEGATIVE_(OK|FAILED)[^\n]*/)?.[0] ?? out.slice(-600)}`;
      expect(out.split('\n').filter((l) => /NOTICE: {2}(FAIL|SKIP) /.test(l))).toEqual([]);
    }
    expect(results).toEqual({
      xwk: expect.stringMatching(/^0 A8A9_NEGATIVE_OK: 54 refusals \/ catalog checks verified, 0 skipped/),
      app: expect.stringMatching(/^0 A8A9_NEGATIVE_OK: 38 refusals \/ catalog checks verified, 0 skipped/),
      cli: expect.stringMatching(/^0 A8A9_NEGATIVE_OK: 5 refusals \/ catalog checks verified, 0 skipped/),
      aud: expect.stringMatching(/^0 A8A9_NEGATIVE_OK: 3 refusals \/ catalog checks verified, 0 skipped/),
      prov: expect.stringMatching(/^0 A8A9_NEGATIVE_OK: 3 refusals \/ catalog checks verified, 0 skipped/),
    });
    // Everything ran in rolled-back subtransactions.
    expect(await t.prisma.reportExportJob.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
  }, 300_000);

  it('AD-16 export worker lifecycle under the database rules: expired lease reclaimed (attempt 2 → READY); attempts exhausted → FAILED; READY past expiry → EXPIRED + file purged once; stale QUEUED → EXPIRED', async () => {
    const tm = await team();
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) ids.push(await approvedExport(tm, 'REPORT', { reportKey: 'STAFF_DIRECTORY', parameters: {} }));
    const [reclaim, exhausted, ready, stale] = ids;
    /** Owner-side fixture: rewrites a job with the custody triggers off (simulates a crashed run / elapsed time). */
    const fixture = (sql: string, id: string) =>
      t.prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE "report_export_jobs" DISABLE TRIGGER USER`);
        await tx.$executeRawUnsafe(sql, id);
        await tx.$executeRawUnsafe(`ALTER TABLE "report_export_jobs" ENABLE TRIGGER USER`);
      });
    const crashed = (attempts: number) => `UPDATE "report_export_jobs" SET "status" = 'RUNNING', "attempts" = ${attempts}, "leaseOwner" = 'ew-crashed', "leaseUntil" = now() - interval '1 minute', "startedAt" = now() - interval '6 minutes', "version" = "version" + 1 WHERE "id" = $1::uuid`;
    await fixture(crashed(1), reclaim);
    await fixture(crashed(3), exhausted);
    await fixture(`UPDATE "report_export_jobs" SET "createdAt" = now() - interval '25 hours' WHERE "id" = $1::uuid`, stale);
    const p1 = await runWorker(5);
    expect(p1).toMatchObject({ expired: 1, claimed: 2, ready: 2, failed: 1 });
    const get = (id: string) => t.prisma.reportExportJob.findUniqueOrThrow({ where: { id } });
    expect([(await get(reclaim)).status, (await get(reclaim)).attempts]).toEqual(['READY', 2]);
    expect([(await get(exhausted)).status, (await get(exhausted)).failureCode, (await get(exhausted)).attempts]).toEqual(['FAILED', 'ATTEMPTS_EXHAUSTED', 3]);
    expect((await get(ready)).status).toBe('READY');
    expect((await get(stale)).status).toBe('EXPIRED');
    expect(await t.prisma.adminAuditEvent.count({ where: { action: 'EXPORT_JOB_FAILED', targetId: exhausted, actorKind: 'SYSTEM', outcome: 'FAILED' } })).toBe(1);
    // The worker itself cannot shorten a READY job's life (DB rule), so time passes in the fixture: expiresAt moves back.
    await fixture(`UPDATE "report_export_jobs" SET "completedAt" = now() - interval '25 hours', "expiresAt" = now() - interval '1 hour' WHERE "id" = $1::uuid`, ready);
    const p2 = await runWorker(5);
    expect(p2).toMatchObject({ expired: 1, purged: 1, claimed: 0 });
    expect((await get(ready)).status).toBe('EXPIRED');
    const art = await t.prisma.reportExportArtifact.findUniqueOrThrow({ where: { jobId: ready } });
    expect([art.content, art.purgedAt !== null]).toEqual([null, true]);
    expect(await runWorker(5)).toMatchObject({ expired: 0, purged: 0, claimed: 0 });
    const r = await retrieve(tm.ml[0], 'reports', ready);
    expect([r.status, json(r.body).error?.context?.blockers]).toEqual([422, ['EXPORT_EXPIRED']]);
    expect((await retrieve(tm.ml[0], 'reports', reclaim)).status).toBe(200);
  }, 120_000);

  it('AD-17 BFF joint harness (scripts/a8a9/a8a9-bff-joint-harness.mjs) passes through an in-process signing BFF stand-in: 8 read probes + CSV pass-through digest; flags-off mode sees 503 everywhere', async () => {
    const tm = await team();
    const id = await approvedExport(tm, 'REPORT', { reportKey: 'STAFF_DIRECTORY', parameters: {} });
    expect(await runWorker()).toMatchObject({ ready: 1 });
    const signer = new SignedAdminClient(t);
    // Stand-in for the Next BFF: takes the browser's session cookie + CSRF header, signs the request to Nest, streams back.
    const bff = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (x: Buffer) => chunks.push(x));
      req.on('end', () => {
        const cookie = String(req.headers.cookie ?? '');
        const session = decodeURIComponent(cookie.match(new RegExp(`${ADMIN_COOKIES.session}=([^;]+)`))?.[1] ?? '');
        const csrf = req.headers['x-csrf-token'] ? String(req.headers['x-csrf-token']) : undefined;
        const raw = Buffer.concat(chunks).toString('utf8');
        signer
          .send(req.method as 'GET' | 'POST', String(req.url), { session, csrf, ...(raw ? { body: JSON.parse(raw) } : {}) })
          .buffer(true)
          .parse((r, cb) => {
            const b: Buffer[] = [];
            r.on('data', (x: Buffer) => b.push(x));
            r.on('end', () => cb(null, Buffer.concat(b)));
          })
          .then((up) => {
            for (const h of ['content-type', 'cache-control', 'content-disposition', 'x-sf-content-sha256', 'x-sf-retrievals-remaining']) if (up.headers[h] !== undefined) res.setHeader(h, String(up.headers[h]));
            res.statusCode = up.status;
            res.end(up.body as Buffer);
          })
          .catch(() => {
            res.statusCode = 502;
            res.end();
          });
      });
    });
    await new Promise<void>((r) => bff.listen(0, '127.0.0.1', () => r()));
    const port = (bff.address() as AddressInfo).port;
    const harness = (env: Record<string, string>) =>
      new Promise<{ code: number; out: string }>((resolve) => {
        execFile(process.execPath, [join(__dirname, '..', 'scripts', 'a8a9', 'a8a9-bff-joint-harness.mjs')], { env: { PATH: process.env.PATH ?? '', A8A9_BFF_BASE_URL: `http://127.0.0.1:${port}`, A8A9_BFF_COOKIE: `${ADMIN_COOKIES.session}=${encodeURIComponent(tm.ml[0].session)}`, ...env }, timeout: 60_000 }, (err, stdout, stderr) =>
          resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }),
        );
      });
    try {
      const on = await harness({ A8A9_MODE: 'on', A8A9_BFF_CSRF: tm.ml[0].csrf, A8A9_REPORT_EXPORT_ID: id });
      expect([on.code, on.out]).toEqual([0, expect.stringContaining('A8A9_BFF_JOINT_OK: 9 checks (mode on)')]);
      expect(on.out).toContain('digest verified, remaining 2');
      expect(on.out).not.toContain(tm.ml[0].session);
      // Negative control: in "off" mode the harness must flag the (enabled) routes.
      const off = await harness({ A8A9_MODE: 'off' });
      expect([off.code, off.out]).toEqual([1, expect.stringContaining('expected 503 with flags off, got 200')]);
    } finally {
      await new Promise<void>((r) => bff.close(() => r()));
    }
  }, 120_000);

  it('AD-18 authoritative individual approval review: five typed projections, no list leak, entitled document only, Super Admin eligibility', async () => {
    const tm = await team();
    const checker = tm.ml[1];
    const getReview = async (id: string, live: Live) => {
      const r = await c.send('GET', `${API}/approvals/${id}`, live);
      expect(r.status).toBe(200);
      expect(String(r.headers['cache-control'])).toMatch(/no-store/);
      expect(JSON.stringify(r.body)).not.toMatch(SECRET_FIELDS);
      return r.body.data;
    };
    const docId = await kycDocument(await investorUser());
    const requestId = randomUUID();
    const dr = await maker(tm.ml[0], tm.m[0], 'DOCUMENT_DOWNLOAD', 'document_download_request', requestId, 0, `documents/${docId}/download-requests`, { requestId, reason: REASON });
    expect(dr.status).toBe(202);
    expect(dr.body.data.details).toEqual({ action: 'DOCUMENT_DOWNLOAD' });
    const d = await getReview(dr.body.data.id, checker);
    expect(d.details).toMatchObject({ action: 'DOCUMENT_DOWNLOAD', review: { requestId, document: { id: docId, availability: 'AVAILABLE' }, metadataBasis: 'CURRENT_ENTITLED_METADATA' } });
    expect(d.viewer.canApprove).toBe(true);
    expect(signer.signed).toHaveLength(0);
    entitlement.denied.add(tm.m[1].staffId);
    const denied = await getReview(dr.body.data.id, checker);
    expect(denied.details).toEqual({ action: 'DOCUMENT_DOWNLOAD' });
    expect(denied.viewer.canApprove).toBe(false);
    const forbidden = await decide(checker, tm.m[1], dr.body.data.id);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.context.blockers).toContain('APPROVAL_REVIEW_UNAVAILABLE');
    expect(await t.prisma.documentAccessGrant.count()).toBe(0);
    entitlement.denied.delete(tm.m[1].staffId);
    expect((await getReview(dr.body.data.id, checker)).viewer.canApprove).toBe(true);

    const reportId = randomUUID();
    const reportParams = { from: daysAgo(5), to: today() };
    const rr = await maker(tm.ml[0], tm.m[0], 'REPORT_EXPORT', 'report_export_job', reportId, 0, 'reports/exports', { exportId: reportId, reportKey: 'APPROVAL_REQUESTS', parameters: reportParams, reason: REASON });
    expect(rr.status).toBe(202);
    expect((await getReview(rr.body.data.id, checker)).details).toEqual({ action: 'REPORT_EXPORT', review: { exportId: reportId, reportKey: 'APPROVAL_REQUESTS', parameters: reportParams } });
    const auditId = randomUUID();
    const auditParams = { from: daysAgo(5), to: today(), action: 'STAFF_LOGIN_SUCCEEDED', actorStaffId: tm.m[0].staffId };
    const ar = await maker(tm.ml[0], tm.m[0], 'AUDIT_EXPORT', 'report_export_job', auditId, 0, 'audit-logs/exports', { exportId: auditId, parameters: auditParams, reason: REASON });
    expect(ar.status).toBe(202);
    expect((await getReview(ar.body.data.id, checker)).details).toEqual({ action: 'AUDIT_EXPORT', review: { exportId: auditId, parameters: auditParams } });
    expect(await t.prisma.reportExportJob.count()).toBe(0);

    const gs0 = (await c.send('GET', `${API}/settings`, tm.ml[0])).body.data;
    const proposedGeneral = { ...gs0.general.settings, downloadWindowMinutes: 5 };
    const proposedSecurity = { ...gs0.security.settings, idleTimeoutMinutes: 10, absoluteTimeoutHours: 4 };
    const gr = await maker(tm.ml[0], tm.m[0], 'SETTINGS_GENERAL_CHANGE', 'admin_settings', 'general', 0, 'settings/change-requests', { section: 'general', settings: proposedGeneral, reason: REASON });
    const sr = await maker(tm.ml[0], tm.m[0], 'SETTINGS_SECURITY_CHANGE', 'admin_settings', 'security', 0, 'settings/change-requests', { section: 'security', settings: proposedSecurity, reason: REASON });
    expect([gr.status, sr.status]).toEqual([202, 202]);
    for (const [r, section, proposed, action] of [[gr, 'general', proposedGeneral, 'SETTINGS_GENERAL_CHANGE'], [sr, 'security', proposedSecurity, 'SETTINGS_SECURITY_CHANGE']] as const) {
      const valid = await getReview(r.body.data.id, tm.ls);
      expect(valid.details).toEqual({ action, review: { section, baseVersionNo: 0, baseSettings: gs0[section].settings, currentVersionNo: 0, currentSettings: gs0[section].settings, proposedSettings: proposed, versionMatches: true,
        checkerEligibility: { hasActiveSuperAdminAssignment: true, hasRequiredApprovalPermission: true } } });
      expect(valid.viewer.canApprove).toBe(true);
      const nonSa = await getReview(r.body.data.id, checker);
      expect(nonSa.details.review.checkerEligibility).toEqual({ hasActiveSuperAdminAssignment: false, hasRequiredApprovalPermission: true });
      expect(nonSa.viewer.canApprove).toBe(false);
      expect((await getReview(r.body.data.id, tm.ml[0])).viewer.canApprove).toBe(false);
    }
    expect((await decide(checker, tm.m[1], sr.body.data.id)).status).toBe(403);
    expect(await t.prisma.adminSettingVersion.count()).toBe(0);

    // A user with only approvals.read may see the existing generic row, never the review payload.
    await approveRoleDefinitionForTest(t.prisma, 'AUDITOR', { now: t.clock.now(), permissions: ['approvals.read'] });
    const readOnly = await seedActiveStaff(t, email('review-reader'), ['AUDITOR']);
    const lr = await loginStaff(t, c, readOnly);
    for (const r of [dr, rr, ar, gr, sr]) {
      const view = await getReview(r.body.data.id, lr);
      expect(view.details).toEqual({ action: r.body.data.action });
      expect(view.viewer.canApprove).toBe(false);
    }
    const list = await c.send('GET', `${API}/approvals?status=PENDING&pageSize=25`, checker);
    expect(list.status).toBe(200);
    for (const row of list.body.data.items) expect(row.details).toEqual({ action: row.action });
    expect((await c.send('GET', `${API}/approvals/${rr.body.data.id}`, tm.ln)).status).toBe(403);

    // After a real settings approval, the historical baseline remains tied to the maker's original version.
    expect((await decide(tm.ls, tm.sa, gr.body.data.id)).status).toBe(200);
    const history = await getReview(gr.body.data.id, tm.ls);
    expect(history.details.review).toMatchObject({ baseVersionNo: 0, baseSettings: gs0.general.settings, currentVersionNo: 1, currentSettings: proposedGeneral, proposedSettings: proposedGeneral, versionMatches: false });
    expect(history.viewer.canApprove).toBe(false);
  }, 120_000);

  // ── Runtime ≡ contract ────────────────────────────────────────────────

  it('AD-20 every A8/A9 response seen by this suite matches the frozen contract (strict), carries no-store, and every documented operation was exercised', () => {
    const res = a8a9Results();
    const bad = res.filter((r) => r.errors.length > 0).map((r) => `${r.op} ${r.status}: ${r.errors.slice(0, 3).join('; ')}`);
    expect(bad).toEqual([]);
    expect(res.filter((r) => !r.noStore && !r.unknownRoute).map((r) => `${r.op} ${r.status}`)).toEqual([]);
    const seen = new Set(res.filter((r) => r.status < 300).map((r) => r.op));
    const missing = documentedA8A9Ops().filter((op) => !seen.has(op) && op !== 'POST /admin/support/manual-intake');
    expect(missing).toEqual([]);
  });
});
