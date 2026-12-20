import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { ADMIN_COOKIES } from '../src/modules/admin/admin.constants';
import { sha256Hex } from '../src/modules/admin/crypto/tokens';
import { A7MailTransport, A7OutgoingMail } from '../src/modules/admin/a7/a7-mail-transport';
import { SmtpOutcome, templateContentHash } from '../src/modules/admin/a7/a7-rules';
import { NotificationDispatcher } from '../src/modules/admin/a7/notification-dispatcher';
import { NotificationOutboxService } from '../src/modules/admin/a7/notification-outbox.service';
import { runNotificationWorker } from '../src/modules/admin/a7/notification-worker';
import { runAccountBackfill } from '../src/modules/admin/investor-accounts/account-backfill';
import { A3_BANK_SOURCE, BankSourceOwner, BankSourcePort, BankSourceResult } from '../src/modules/admin/investor-accounts/bank-source.reader';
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
  testSealer,
  totpNow,
} from './utils/admin-test-kit';
import { a6a7Results, documentedA6A7Ops, instrumentA6A7, trackInvestor } from './utils/a6a7-contract';

/**
 * Phase A7 — notifications, campaigns, the outbox and the bounded worker [REAL-PG]. Synthetic staff, investors and
 * templates only. E-mail goes to an in-memory fake SMTP sink (the configured relay host is `.invalid`, so no real network
 * delivery is possible); the worker connects as the dedicated starfetch_notification_worker role.
 */
const API = '/api/v1/admin';
const A = `${API}/auth`;
const PASSWORD = 'a perfectly valid passphrase';
const ON = 'approved-v1';
const ORIGIN = 'http://localhost:3000';
const SECRET_FIELDS = /passwordHash|tokenHash|authzEvidence|idempotencyKey|requestDigest|leaseToken|smtp\.sandbox\.invalid|SMTP_PASS/;
const A7_ENV = {
  ADMIN_STAFF_GOVERNANCE_ENABLED: ON,
  ADMIN_INVESTOR_ACCOUNTS_ENABLED: ON,
  ADMIN_NOTIFICATIONS_ENABLED: ON,
  ADMIN_CAMPAIGNS_ENABLED: ON,
  NOTIFICATION_EVENTS_ENABLED: ON,
  NOTIFICATION_EMAIL_ENABLED: ON,
  INVESTOR_INBOX_ENABLED: ON,
  MARKETING_DELIVERY_ENABLED: ON, // requested, but ignored: D-37 keeps marketing delivery blocked
  SMTP_HOST: 'smtp.sandbox.invalid',
};
const WORKER_URL = process.env.ADMIN_TEST_WORKER_DATABASE_URL;
/** Integration seed mode (SF_INTEGRATION_SEED=1, run with -t NT-SEED): nothing is cleaned, identifiers carry a run tag. */
const SEED = process.env.SF_INTEGRATION_SEED === '1';
const RUN = SEED ? `s${randomBytes(3).toString('hex')}` : '';
const T_STAFF_REQ = 'a7000000-0000-4000-8000-000000000001';
const V_STAFF_REQ = 'a7000000-0000-4000-8001-000000000001';
const T_BANK = 'a7000000-0000-4000-8000-000000000014';
const V_BANK = 'a7000000-0000-4000-8001-000000000014';

type Live = { session: string; csrf: string };

/** Fake SMTP sink: records every hand-over; per-recipient planned outcomes (default ACCEPTED). */
class FakeSmtp implements A7MailTransport {
  sent: A7OutgoingMail[] = [];
  plan = new Map<string, SmtpOutcome>();
  async send(m: A7OutgoingMail): Promise<SmtpOutcome> {
    this.sent.push(m);
    return this.plan.get(m.to) ?? { kind: 'ACCEPTED' };
  }
  close(): void {}
}

class DbBackedBankSource implements BankSourcePort {
  readonly details = new Map<string, { bankName: string; last4: string }>();
  constructor(private readonly db: () => AdminTestApp['prisma']) {}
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

async function kycFixture(db: AdminTestApp['prisma'], userId: string, sql: string) {
  assertDestructiveTestDatabaseAllowed(process.env.DATABASE_URL);
  if (!(await db.individualKycProfile.findUnique({ where: { investorUserId: userId } }))) await db.individualKycProfile.create({ data: { investorUserId: userId } });
  await db.$transaction(async (tx) => {
    const who = await tx.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
    if (who[0].db !== 'starfetch_test') throw new Error('refusing fixture outside starfetch_test');
    await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profiles" DISABLE TRIGGER "individual_kyc_profiles_update_guard"`);
    await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profiles" DISABLE TRIGGER "individual_kyc_profile_version_audit_guard"`);
    await tx.$executeRawUnsafe(sql, userId);
    await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profiles" ENABLE TRIGGER "individual_kyc_profiles_update_guard"`);
    await tx.$executeRawUnsafe(`ALTER TABLE "individual_kyc_profiles" ENABLE TRIGGER "individual_kyc_profile_version_audit_guard"`);
  });
}

describe('Admin A7 notifications, campaigns and the notification worker (NT-01 …)', () => {
  let t: AdminTestApp;
  let c: SignedAdminClient;
  let worker: PrismaClient;
  const sink = new FakeSmtp();
  const bank = new DbBackedBankSource(() => t.prisma);
  let n = 0;
  const email = (p = 'nt') => `${p}${RUN}${(n += 1)}@synthetic.test`;
  const key = () => `idem_${randomBytes(12).toString('hex')}`;

  beforeAll(async () => {
    if (!WORKER_URL) throw new Error('ADMIN_TEST_WORKER_DATABASE_URL (the dedicated notification worker role) is required for the A7 suite.');
    t = await createAdminTestApp(makeAdminEnv(), A7_ENV, [{ provide: A3_BANK_SOURCE, useValue: bank }]);
    c = instrumentA6A7(new SignedAdminClient(t));
    worker = new PrismaClient({ datasources: { db: { url: WORKER_URL } } });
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
    if (!SEED) await cleanAll(); // the integration seed keeps the existing (populated) data
    t.redis.store.clear();
    sink.sent = [];
    sink.plan.clear();
    bank.details.clear();
  });
  afterAll(async () => {
    if (!SEED) await cleanAll();
    await worker.$disconnect();
    await t.app.close();
  });

  async function reboot(env: Record<string, string | undefined>, staff: SeededStaff[]): Promise<Live[]> {
    const at = t.clock.now().getTime();
    const adminEnv = t.adminEnv;
    await t.app.close();
    t = await createAdminTestApp(adminEnv, env, [{ provide: A3_BANK_SOURCE, useValue: bank }]);
    t.clock.set(at + 60_000);
    c = instrumentA6A7(new SignedAdminClient(t));
    const out: Live[] = [];
    for (const s of staff) out.push(await loginStaff(t, c, s));
    return out;
  }

  // ── Fixtures ───────────────────────────────────────────────────────────

  const A7_PERMS = [
    'approvals.read',
    'notifications.read',
    'notifications.compose',
    'notifications.approve',
    'notifications.schedule',
    'notifications.templates.manage',
    'notifications.retry.request',
    'notifications.settings.manage',
    'settings.change.approve',
    'campaigns.read',
    'campaigns.draft',
    'campaigns.approve',
    'campaigns.publish',
  ];

  /** Three notification staff holding every A7 key (the engine enforces maker ≠ checker), an INVESTMENT_MANAGER (no A7 keys), A3 ops / compliance. */
  async function team() {
    await approveRoleDefinitionForTest(t.prisma, 'MARKETING', { now: t.clock.now(), permissions: A7_PERMS });
    for (const r of ['INVESTMENT_MANAGER', 'OPERATIONS', 'COMPLIANCE']) await approveRoleDefinitionForTest(t.prisma, r, { now: t.clock.now() });
    const m: SeededStaff[] = [];
    for (let i = 0; i < 3; i += 1) m.push(await seedActiveStaff(t, email('mkt'), ['MARKETING']));
    const aud = await seedActiveStaff(t, email('im'), ['INVESTMENT_MANAGER']); // holds no notification / campaign keys
    const ops = await seedActiveStaff(t, email('ops'), ['OPERATIONS']);
    const comp = await seedActiveStaff(t, email('comp'), ['COMPLIANCE']);
    const ml: Live[] = [];
    for (const s of m) ml.push(await loginStaff(t, c, s));
    return { m, ml, aud, ops, comp, la: await loginStaff(t, c, aud), lo: await loginStaff(t, c, ops), lc: await loginStaff(t, c, comp) };
  }
  type Team = Awaited<ReturnType<typeof team>>;

  async function investor(mail = email('inv')) {
    const reg = await request(t.server).post('/api/v1/auth/register').send({ firstName: 'Synthetic', lastName: 'Investor', email: mail, password: PASSWORD }).expect(201);
    await request(t.server).post('/api/v1/auth/email/verify').send({ verificationId: reg.body.data.verificationId, code: t.mailer.latestFor(mail)!.code }).expect(200);
    const login = await request(t.server).post('/api/v1/auth/login').send({ email: mail, password: PASSWORD }).expect(200);
    const cookies = (login.headers['set-cookie'] as unknown as string[]) ?? [];
    const val = (name: string) => {
      const e = cookies.find((x) => x.startsWith(`${name}=`))!;
      const pair = e.split(';')[0];
      return decodeURIComponent(pair.slice(pair.indexOf('=') + 1));
    };
    const userId = login.body.data.user.id as string;
    await t.prisma.user.update({ where: { id: userId }, data: { primaryAccountType: 'INDIVIDUAL' } });
    await t.prisma.portfolio.create({ data: { userId } });
    return { userId, email: mail, token: login.body.data.accessToken as string, refresh: val('sf_refresh'), csrf: val('sf_csrf') };
  }
  type Investor = Awaited<ReturnType<typeof investor>>;
  const backfill = () => runAccountBackfill(t.prisma as unknown as PrismaClient, { changeReference: 'CHG-A7-BACKFILL', operator: 'Synthetic Operator', dryRun: false, sealer: testSealer });

  const inboxGet = (inv: Investor, path = '') => trackInvestor(request(t.server).get(`/api/v1/me/notifications${path}`).set('Authorization', `Bearer ${inv.token}`), 'GET', `/api/v1/me/notifications${path}`, { bearer: true });
  const inboxRead = (inv: Investor, id: string) =>
    trackInvestor(
      request(t.server).post(`/api/v1/me/notifications/${id}/read`).set('Authorization', `Bearer ${inv.token}`).set('Cookie', `sf_refresh=${inv.refresh}; sf_csrf=${inv.csrf}`).set('x-csrf-token', inv.csrf).set('Origin', ORIGIN).send({}),
      'POST',
      `/api/v1/me/notifications/${id}/read`,
      { bearer: true, csrf: true, body: {} },
    );

  async function stepUp(live: Live, s: SeededStaff, operation: string, targetType: string, targetId: string, targetVersion: number, body: unknown) {
    t.redis.store.clear();
    const st = await c.send('POST', `${API}/governance/step-up`, { ...live, body: { operation, targetType, targetId, targetVersion, payloadHash: sha256Hex(JSON.stringify(body)) } });
    expect([st.status, st.body.error?.code]).toEqual([200, undefined]);
    t.clock.nextTotpStep();
    const v = await c.send('POST', `${A}/step-up/verify`, { ...live, body: { challengeId: st.body.data.challengeId, code: totpNow(s.totpSecret, t.clock) } }).expect(200);
    return v.body.data.stepUpToken as string;
  }

  async function makerRequest(live: Live, s: SeededStaff, action: string, targetType: string, targetId: string, version: number, path: string, body: Record<string, unknown>) {
    const token = await stepUp(live, s, `governance.request.${action}`, targetType, targetId, version, body);
    return c.send('POST', `${API}/${path}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${version}"` });
  }

  async function decide(live: Live, s: SeededStaff, id: string, decision: 'approve' | 'reject' = 'approve') {
    const r = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id } });
    const body = { reason: 'Checked against the request and its bindings.' };
    const token = await stepUp(live, s, `governance.${decision}`, 'admin_approval_request', id, r.version, body);
    return c.send('POST', `${API}/approvals/${id}/${decision}`, { ...live, body, stepUp: token, idempotencyKey: key(), ifMatch: `"${r.version}"` });
  }

  /** Maker (index a) requests, checker (index b) approves. Returns the approval id. */
  async function approved(tm: Team, a: number, b: number, action: string, targetType: string, targetId: string, version: number, path: string, body: Record<string, unknown> = { reason: 'Ready for an independent decision.' }) {
    const r = await makerRequest(tm.ml[a], tm.m[a], action, targetType, targetId, version, path, body);
    expect([r.status, r.body.error?.code, r.body.error?.context]).toEqual([202, undefined, undefined]);
    const d = await decide(tm.ml[b], tm.m[b], r.body.data.id);
    expect([d.status, d.body.error?.code, d.body.error?.context]).toEqual([200, undefined, undefined]);
    return r.body.data.id as string;
  }

  async function approveTemplateVersion(tm: Team, templateId: string, versionId: string, a = 0, b = 1) {
    const tpl = await t.prisma.notificationTemplate.findUniqueOrThrow({ where: { id: templateId } });
    return approved(tm, a, b, 'NOTIFICATION_TEMPLATE_APPROVE', 'notification_template_version', versionId, tpl.version, `notifications/template-versions/${versionId}/approval-requests`);
  }

  async function settingsWithHost(tm: Team, extra: Record<string, unknown> = {}) {
    const settings = { schemaVersion: 1, allowedLinkHosts: ['app.starfetch.example'], eventEmailEnabled: false, emailRetry: { maxAttempts: 3, baseDelaySeconds: 60 }, recipientCap: 100, maturityReminderLeadDays: null, ...extra };
    const cur = await t.prisma.notificationSettingsVersion.findFirst({ orderBy: { versionNo: 'desc' } });
    return approved(tm, 0, 1, 'NOTIFICATION_SETTINGS_CHANGE', 'notification_settings', 'global', cur?.versionNo ?? 0, 'notifications/settings/change-requests', { settings, reason: 'Approved link host for templates.' });
  }

  /** A new APPROVED investor template (category TRANSACTIONAL or MARKETING) with headline / reference variables. */
  async function approvedTemplate(tm: Team, category: 'TRANSACTIONAL' | 'MARKETING' = 'TRANSACTIONAL', withCta = false) {
    const content = {
      channels: ['IN_APP', 'EMAIL'],
      subject: 'Starfetch update {{reference}}',
      bodyText: 'Hello. {{headline}}\n\nReference {{reference}}.',
      inAppTitle: 'Starfetch update',
      inAppBody: '{{headline}} ({{reference}})',
      variables: ['headline', 'reference'],
      ...(withCta ? { ctaUrl: 'https://app.starfetch.example/dashboard' } : {}),
    };
    const cr = await c.send('POST', `${API}/notifications/templates`, { ...tm.ml[0], body: { templateKey: `${category.toLowerCase()}.t${RUN}${(n += 1)}`, name: 'Synthetic update', category, content }, idempotencyKey: key() });
    expect([cr.status, cr.body.error?.code, cr.body.error?.context]).toEqual([201, undefined, undefined]);
    const templateId = cr.body.data.id as string;
    const versionId = cr.body.data.versions.find((v: { status: string }) => v.status === 'DRAFT').id as string;
    await approveTemplateVersion(tm, templateId, versionId);
    return { templateId, versionId, content };
  }

  const VARS = { headline: 'Planned maintenance on <Saturday> & "Sunday"', reference: 'SYN-REF-1' };

  /** A DRAFT manual notification for the given investors. */
  async function draft(tm: Team, versionId: string, userIds: string[], o: { channels?: string[]; scheduledFor?: string | null; idem?: string } = {}) {
    const body = { name: 'Service notice', templateVersionId: versionId, purpose: 'Planned maintenance notice to affected investors.', variables: VARS, audience: { kind: 'INVESTORS', userIds }, channels: o.channels ?? ['IN_APP', 'EMAIL'], scheduledFor: o.scheduledFor ?? null };
    return c.send('POST', `${API}/notifications/requests`, { ...tm.ml[0], body, idempotencyKey: o.idem ?? key() });
  }

  async function sendApproved(tm: Team, versionId: string, userIds: string[], o: { scheduledFor?: string | null } = {}) {
    const d = await draft(tm, versionId, userIds, o);
    expect([d.status, d.body.error?.code, d.body.error?.context]).toEqual([201, undefined, undefined]);
    const id = d.body.data.id as string;
    const approvalId = await approved(tm, 0, 1, 'NOTIFICATION_SEND', 'notification_request', id, d.body.data.version, `notifications/requests/${id}/approval-requests`);
    return { id, approvalId };
  }

  const runWorker = (over: Record<string, string | undefined> = {}, transport: A7MailTransport | null = sink) =>
    runNotificationWorker(
      { NOTIFICATION_DISPATCH_ENABLED: ON, NOTIFICATION_EMAIL_ENABLED: ON, SMTP_HOST: 'smtp.sandbox.invalid', SMTP_FROM: 'Starfetch <no-reply@starfetch.example>', NOTIFICATION_WORKER_DATABASE_URL: WORKER_URL, ...over },
      { transport, timeBudgetSeconds: 60 },
    );
  const deliveriesOf = async (requestId: string, channel?: string) =>
    t.prisma.notificationDelivery.findMany({ where: { ...(channel ? { channel } : {}), messageId: { in: (await t.prisma.notificationMessage.findMany({ where: { requestId }, select: { id: true } })).map((m) => m.id) } }, orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }] });

  // ── Tests ──────────────────────────────────────────────────────────────

  it('NT-01 everything is off by default: admin routes FEATURE_UNAVAILABLE, investor inbox is an unknown route, the worker refuses, events are not captured', async () => {
    const tm = await team();
    const staff = [...tm.m, tm.aud, tm.ops, tm.comp];
    const [l0] = await reboot({ ADMIN_STAFF_GOVERNANCE_ENABLED: ON, ADMIN_INVESTOR_ACCOUNTS_ENABLED: ON }, staff);
    try {
      const ch = await c.send('GET', `${API}/notifications/channels`, l0);
      expect([ch.status, ch.body.error?.code, ch.body.error?.context?.feature]).toEqual([503, 'FEATURE_UNAVAILABLE', 'NOTIFICATIONS']);
      expect((await c.send('GET', `${API}/campaigns`, l0)).status).toBe(503);
      const inv = await investor();
      const ib = await inboxGet(inv);
      expect(ib.status).toBe(404);
      // Indistinguishable from a route that does not exist (same status, code and message shape).
      const unknown = await request(t.server).get('/api/v1/me/no-such-route').set('Authorization', `Bearer ${inv.token}`);
      expect([ib.body.error.code, ib.body.error.message]).toEqual([unknown.body.error.code, 'Cannot GET /api/v1/me/notifications']);
      expect(Object.keys(ib.body.error).sort()).toEqual(Object.keys(unknown.body.error).sort());
      // Without a token too: the inbox's existence is not observable while it is off.
      expect((await request(t.server).get('/api/v1/me/notifications')).status).toBe(404);
      await expect(runNotificationWorker({ NOTIFICATION_WORKER_DATABASE_URL: WORKER_URL }, { transport: sink })).rejects.toMatchObject({ code: 'DISPATCH_DISABLED' });
      await expect(runNotificationWorker({ NOTIFICATION_DISPATCH_ENABLED: ON }, { transport: sink })).rejects.toMatchObject({ code: 'WORKER_DATABASE_URL_REQUIRED' });
      // The worker never runs as another role (here: the owner / fixture credential).
      await expect(runNotificationWorker({ NOTIFICATION_DISPATCH_ENABLED: ON, NOTIFICATION_WORKER_DATABASE_URL: process.env.DATABASE_URL }, { transport: sink })).rejects.toMatchObject({ code: 'WORKER_ROLE_REQUIRED' });
      expect(sink.sent).toEqual([]);
    } finally {
      await reboot(A7_ENV, staff);
    }
    expect(await t.prisma.notificationEvent.count()).toBe(0);
  });

  it('NT-02 channels: honest status (e-mail ACCEPTED at best, SMS / push unsupported, marketing blocked by D-37), no secrets; realm and RBAC denials', async () => {
    const tm = await team();
    const ch = await c.send('GET', `${API}/notifications/channels`, tm.ml[0]);
    expect(ch.status).toBe(200);
    expect(ch.headers['cache-control']).toMatch(/no-store/);
    const by = Object.fromEntries(ch.body.data.channels.map((x: { channel: string }) => [x.channel, x]));
    expect(by.IN_APP).toMatchObject({ status: 'AVAILABLE', strongestState: 'READ' });
    expect(by.EMAIL).toMatchObject({ status: 'AVAILABLE', strongestState: 'ACCEPTED', providerConfirmation: false });
    expect([by.SMS.status, by.PUSH.status]).toEqual(['UNSUPPORTED', 'UNSUPPORTED']);
    expect(ch.body.data.features).toMatchObject({ marketingDelivery: 'BLOCKED', marketingBlocker: 'D-37_CONSENT_STANDARD_UNRESOLVED' });
    expect(JSON.stringify(ch.body)).not.toMatch(SECRET_FIELDS);
    // INVESTMENT_MANAGER holds no notifications.read → 403; the staff inbox is self-service (200, empty).
    expect((await c.send('GET', `${API}/notifications/channels`, tm.la)).status).toBe(403);
    expect((await c.send('GET', `${API}/notifications/inbox`, tm.la)).body.data).toMatchObject({ items: [], total: 0 });
    // An investor bearer token is not an admin credential: the admin gateway answers 404 (unsigned request).
    const inv = await investor();
    expect((await request(t.server).get(`${API}/notifications/channels`).set('Authorization', `Bearer ${inv.token}`)).status).toBe(404);
    // A staff session is not an investor credential.
    expect((await request(t.server).get('/api/v1/me/notifications')).status).toBe(401);
    // Unknown query parameters are refused.
    expect((await c.send('GET', `${API}/notifications/templates?sort=x`, tm.ml[0])).status).toBe(400);
  });

  it('NT-03 templates: strict content, immutable versions with a database-derived content hash, independent approval, one open draft', async () => {
    const tm = await team();
    await settingsWithHost(tm);
    const bad = await c.send('POST', `${API}/notifications/templates`, { ...tm.ml[0], body: { templateKey: 'bad.one', name: 'Bad', category: 'TRANSACTIONAL', content: { channels: ['IN_APP'], inAppTitle: 'Hi', inAppBody: '{{#if x}}y{{/if}}', variables: [] } }, idempotencyKey: key() });
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    const unsafe = await c.send('POST', `${API}/notifications/templates`, { ...tm.ml[0], body: { templateKey: 'bad.two', name: 'Bad', category: 'TRANSACTIONAL', content: { channels: ['IN_APP'], inAppTitle: 'Hello', inAppBody: 'Hello', variables: [], ctaUrl: 'https://evil.example/' } }, idempotencyKey: key() });
    expect([unsafe.status, unsafe.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect((await c.send('POST', `${API}/notifications/templates`, { ...tm.ml[0], body: { templateKey: 'sec.one', name: 'Sec', category: 'SECURITY', content: {} }, idempotencyKey: key() })).status).toBe(400);

    const { templateId, versionId, content } = await approvedTemplate(tm, 'TRANSACTIONAL', true);
    const v = await t.prisma.notificationTemplateVersion.findUniqueOrThrow({ where: { id: versionId } });
    expect(v.status).toBe('APPROVED');
    // The stored hash is the database's own derivation and equals the documented canonical form (TS parity).
    const tsHash = templateContentHash(templateId, 'TRANSACTIONAL', 1, { channels: ['IN_APP', 'EMAIL'], subject: content.subject, bodyText: content.bodyText, inAppTitle: content.inAppTitle, inAppBody: content.inAppBody, ctaUrl: content.ctaUrl ?? null, variables: ['headline', 'reference'] });
    expect(v.contentHash).toBe(tsHash);
    const det = await c.send('GET', `${API}/notifications/templates/${templateId}`, tm.ml[2]);
    expect(det.body.data).toMatchObject({ status: 'ACTIVE', activeVersion: { id: versionId, contentHash: tsHash } });
    expect(JSON.stringify(det.body)).not.toMatch(SECRET_FIELDS);
    // Approved content is immutable, even for the owner credential.
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "notification_template_versions" SET "inAppBody" = 'changed' WHERE "id" = $1::uuid`, versionId)).rejects.toThrow();
    // A new draft version; only one open draft at a time.
    const nv = await c.send('POST', `${API}/notifications/templates/${templateId}/versions`, { ...tm.ml[2], body: { content: { ...content, inAppTitle: 'Starfetch notice' } }, idempotencyKey: key() });
    expect([nv.status, nv.body.error?.code]).toEqual([201, undefined]);
    const again = await c.send('POST', `${API}/notifications/templates/${templateId}/versions`, { ...tm.ml[2], body: { content }, idempotencyKey: key() });
    expect([again.status, again.body.error?.context?.blockers]).toEqual([422, ['TEMPLATE_VERSION_NOT_DRAFT']]);
    // Its author cannot approve it (maker ≠ checker): no decision step-up is issued to the maker.
    const v2 = nv.body.data.versions.find((x: { status: string }) => x.status === 'DRAFT').id as string;
    const tpl = await t.prisma.notificationTemplate.findUniqueOrThrow({ where: { id: templateId } });
    const rq = await makerRequest(tm.ml[2], tm.m[2], 'NOTIFICATION_TEMPLATE_APPROVE', 'notification_template_version', v2, tpl.version, `notifications/template-versions/${v2}/approval-requests`, { reason: 'Wording update for clarity.' });
    expect(rq.status).toBe(202);
    const r0 = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: rq.body.data.id } });
    const self = await c.send('POST', `${API}/governance/step-up`, { ...tm.ml[2], body: { operation: 'governance.approve', targetType: 'admin_approval_request', targetId: r0.id, targetVersion: r0.version, payloadHash: sha256Hex(JSON.stringify({ reason: 'x' })) } });
    expect(self.status).toBe(403);
    expect((await decide(tm.ml[0], tm.m[0], r0.id)).status).toBe(200);
    // The previously approved version is superseded; exactly one APPROVED version.
    expect((await t.prisma.notificationTemplateVersion.findUniqueOrThrow({ where: { id: versionId } })).status).toBe('SUPERSEDED');
    expect(await t.prisma.notificationTemplateVersion.count({ where: { templateId, status: 'APPROVED' } })).toBe(1);
  });

  it('NT-04 manual notification: draft (idempotent), preview count, If-Match, maker-checker approval, one durable message per recipient, ACCEPTED e-mail, owner-scoped inbox', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    const [i1, i2, i3] = [await investor(), await investor(), await investor()];
    const idem = key();
    const d = await draft(tm, versionId, [i1.userId, i2.userId], { idem });
    expect([d.status, d.body.error?.code, d.body.error?.context]).toEqual([201, undefined, undefined]);
    const id = d.body.data.id as string;
    expect(d.body.data).toMatchObject({ kind: 'MANUAL', status: 'DRAFT', reference: expect.stringMatching(/^SFN-[0-9A-HJKMNP-TV-Z]{10}$/) });
    expect((await draft(tm, versionId, [i1.userId, i2.userId], { idem })).body.data.id).toBe(id);
    expect(await t.prisma.notificationRequest.count()).toBe(1);
    const pv = await c.send('GET', `${API}/notifications/requests/${id}/audience-preview`, tm.ml[1]);
    expect(pv.body.data).toMatchObject({ eligibleCount: 2, exceedsCap: false, asOf: expect.any(String) });
    expect(JSON.stringify(pv.body)).not.toMatch(/@synthetic\.test/); // a count, never a recipient list
    // Edit: a stale If-Match is refused; a missing one is 428.
    const ver = d.body.data.version as number;
    const body = { templateVersionId: versionId, purpose: 'Planned maintenance notice to affected investors.', variables: VARS, audience: { kind: 'INVESTORS', userIds: [i1.userId, i2.userId, i3.userId] }, channels: ['IN_APP', 'EMAIL'], scheduledFor: null };
    expect((await c.send('PATCH', `${API}/notifications/requests/${id}`, { ...tm.ml[0], body, idempotencyKey: key(), ifMatch: `"${ver + 5}"` })).status).toBe(409);
    expect((await c.send('PATCH', `${API}/notifications/requests/${id}`, { ...tm.ml[0], body, idempotencyKey: key() })).status).toBe(428);
    const ed = await c.send('PATCH', `${API}/notifications/requests/${id}`, { ...tm.ml[0], body: { ...body, audience: { kind: 'INVESTORS', userIds: [i1.userId, i2.userId] } }, idempotencyKey: key(), ifMatch: `"${ver}"` });
    expect([ed.status, ed.body.data?.currentVersion?.versionNo]).toEqual([200, 2]);
    // Submit and approve (independent checker).
    const apr = await approved(tm, 0, 1, 'NOTIFICATION_SEND', 'notification_request', id, ed.body.data.version, `notifications/requests/${id}/approval-requests`);
    const r = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } });
    expect([r.status, r.approvalRequestId, r.approvedVersionId]).toEqual(['SCHEDULED', apr, r.currentVersionId]);
    // A frozen request cannot be edited any more.
    expect((await c.send('PATCH', `${API}/notifications/requests/${id}`, { ...tm.ml[0], body, idempotencyKey: key(), ifMatch: `"${r.version}"` })).status).toBe(422);

    const s1 = await runWorker();
    expect(s1).toMatchObject({ requestsStarted: 1, messagesCreated: 2, requestsCompleted: 1, claimed: 2, accepted: 2, failed: 0, uncertain: 0 });
    expect(sink.sent.map((m) => m.to).sort()).toEqual([i1.email, i2.email].sort());
    for (const m of sink.sent) {
      expect(m.messageId).toMatch(/^<[0-9a-f-]{36}\.1@starfetch\.example>$/);
      expect(m.html).toContain('&lt;Saturday&gt; &amp; &quot;Sunday&quot;');
      expect(m.html).not.toContain('<Saturday>');
    }
    const ds = await deliveriesOf(id);
    expect(ds.filter((x) => x.channel === 'IN_APP').map((x) => x.status)).toEqual(['DELIVERED', 'DELIVERED']);
    expect(ds.filter((x) => x.channel === 'EMAIL').map((x) => x.status)).toEqual(['ACCEPTED', 'ACCEPTED']);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } })).status).toBe('COMPLETED');
    // A second run sends nothing again (dedupe per recipient; claims only due rows).
    const s2 = await runWorker();
    expect([s2.messagesCreated, s2.claimed, sink.sent.length]).toEqual([0, 0, 2]);
    expect(await t.prisma.notificationMessage.count({ where: { requestId: id } })).toBe(2);

    // Investor inbox: owner-scoped, no-store, read is idempotent, someone else's message is a 404.
    const ib = await inboxGet(i1);
    expect([ib.status, ib.headers['cache-control'], ib.body.data.total]).toEqual([200, 'no-store', 1]);
    expect(ib.body.data.items[0]).toMatchObject({ title: 'Starfetch update', read: false, body: `${VARS.headline} (${VARS.reference})` });
    expect((await inboxGet(i1, '/unread-count')).body.data.unread).toBe(1);
    expect((await inboxGet(i3)).body.data.total).toBe(0);
    const mid = ib.body.data.items[0].id as string;
    expect((await inboxRead(i2, mid)).status).toBe(404);
    const rd = await inboxRead(i1, mid);
    expect([rd.status, rd.body.data.read]).toEqual([200, true]);
    expect((await inboxRead(i1, mid)).body.data.read).toBe(true);
    expect((await inboxGet(i1, '/unread-count')).body.data.unread).toBe(0);
    const det = await c.send('GET', `${API}/notifications/requests/${id}`, tm.ml[2]);
    expect(det.body.data.deliveryCounts).toMatchObject({ READ: 1, DELIVERED: 1, ACCEPTED: 2 });
    expect(JSON.stringify(det.body)).not.toMatch(SECRET_FIELDS);
    // A7 never duplicates auth / KYC mail: the auth mailer holds exactly one verification code per investor.
    for (const inv of [i1, i2, i3]) expect(t.mailer.outbox.filter((m) => m.to === inv.email)).toHaveLength(1);
  });

  it('NT-05 outcomes: permanent → FAILED, ambiguous → UNCERTAIN (never retried), transient → RETRYING with back-off; approved retry = new generation, same message', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    const [p, u, tr] = [await investor(), await investor(), await investor()];
    sink.plan.set(p.email, { kind: 'PERMANENT_FAILURE', code: 'SMTP_550' });
    sink.plan.set(u.email, { kind: 'UNCERTAIN', code: 'SMTP_RESULT_UNKNOWN' });
    sink.plan.set(tr.email, { kind: 'TRANSIENT_FAILURE', code: 'SMTP_451' });
    const { id } = await sendApproved(tm, versionId, [p.userId, u.userId, tr.userId]);
    const s = await runWorker();
    expect(s).toMatchObject({ claimed: 3, failed: 1, uncertain: 1, retrying: 1, accepted: 0 });
    const email = await deliveriesOf(id, 'EMAIL');
    const byUser = async (uid: string) => {
      const m = await t.prisma.notificationMessage.findFirstOrThrow({ where: { requestId: id, recipientUserId: uid } });
      return email.find((x) => x.messageId === m.id)!;
    };
    const [dp, du, dt] = [await byUser(p.userId), await byUser(u.userId), await byUser(tr.userId)];
    expect([dp.status, dp.lastErrorCode, du.status, dt.status]).toEqual(['FAILED', 'SMTP_550', 'UNCERTAIN', 'RETRYING']);
    expect(dt.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    // The back-off is honoured: an immediate run claims nothing.
    expect((await runWorker()).claimed).toBe(0);
    // UNCERTAIN: no retry offered, and a retry request is refused.
    const gu = await c.send('GET', `${API}/notifications/deliveries/${du.id}`, tm.ml[0]);
    expect(gu.body.data.availableActions.requestRetry.state).toBe('UNAVAILABLE');
    const ru = await makerRequest(tm.ml[0], tm.m[0], 'NOTIFICATION_RETRY', 'notification_delivery', du.id, du.generation, `notifications/deliveries/${du.id}/retry-requests`, { reason: 'Try the delivery once more.' });
    expect([ru.status, ru.body.error?.context?.blockers]).toEqual([422, ['DELIVERY_NOT_RETRYABLE']]);
    // FAILED: an approved retry creates generation 2 of the same message; the next run sends the same content again.
    sink.plan.delete(p.email);
    await approved(tm, 0, 1, 'NOTIFICATION_RETRY', 'notification_delivery', dp.id, dp.generation, `notifications/deliveries/${dp.id}/retry-requests`, { reason: 'Mailbox fixed by the investor.' });
    const g2 = await t.prisma.notificationDelivery.findFirstOrThrow({ where: { retryOfDeliveryId: dp.id } });
    expect([g2.generation, g2.messageId, g2.status]).toEqual([2, dp.messageId, 'QUEUED']);
    const before = sink.sent.filter((m) => m.to === p.email);
    const s3 = await runWorker();
    expect(s3).toMatchObject({ claimed: 1, accepted: 1 });
    const after = sink.sent.filter((m) => m.to === p.email);
    expect(after).toHaveLength(2);
    expect([after[1].subject, after[1].text]).toEqual([before[0].subject, before[0].text]);
    expect(after[1].messageId).toMatch(/\.2@starfetch\.example>$/);
    expect((await t.prisma.notificationDelivery.findUniqueOrThrow({ where: { id: g2.id } })).status).toBe('ACCEPTED');
  });

  it('NT-06 bounded claims: concurrent workers claim disjoint rows (SKIP LOCKED); an expired lease becomes UNCERTAIN and the late finisher cannot overwrite it; large audience in resumable pages', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    const invs: Investor[] = [];
    for (let i = 0; i < 7; i += 1) invs.push(await investor());
    const { id } = await sendApproved(tm, versionId, invs.map((x) => x.userId));
    const opts = { batchSize: 3, leaseSeconds: 120, fanoutPageSize: 3, timeBudgetMs: 30_000, concurrency: 2, maxBatches: 1, emailEnabled: true, marketingDelivery: false, messageIdDomain: 'starfetch.example', workerRunId: 'nt06-a', sendTimeoutMs: 200, finishMarginMs: 100 };
    // Fan-out only (no transport): three resumable pages of 3 / 3 / 1 recipients.
    const fan = new NotificationDispatcher(worker, null, { ...opts, maxBatches: 10 });
    const fs = await fan.run();
    expect([fs.fanoutPages, fs.messagesCreated, fs.requestsCompleted]).toEqual([3, 7, 1]);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } })).recipientCount).toBe(7);
    // Two concurrent workers claim disjoint sets.
    const w1 = new NotificationDispatcher(worker, sink, { ...opts, workerRunId: 'nt06-w1' });
    const w2 = new NotificationDispatcher(worker, sink, { ...opts, workerRunId: 'nt06-w2' });
    const [c1, c2] = await Promise.all([w1.claim(), w2.claim()]);
    const ids = [...c1, ...c2].map((x) => x.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBe(6);
    // A short lease that expires: recovered as UNCERTAIN, never resent automatically.
    const w3 = new NotificationDispatcher(worker, sink, { ...opts, leaseSeconds: 1, workerRunId: 'nt06-w3' });
    const [c3] = await w3.claim();
    expect(c3).toBeDefined();
    await new Promise((r) => setTimeout(r, 1500));
    expect(await w1.recoverExpiredLeases()).toBe(1);
    expect(await w3.finish(c3, { status: 'ACCEPTED' })).toBe(false);
    const d3 = await t.prisma.notificationDelivery.findUniqueOrThrow({ where: { id: c3.id } });
    expect([d3.status, d3.lastErrorCode]).toEqual(['UNCERTAIN', 'LEASE_EXPIRED']);
    const att = await t.prisma.notificationDeliveryAttempt.findFirstOrThrow({ where: { deliveryId: c3.id } });
    expect([att.outcome, att.errorCode, att.workerRunId]).toEqual(['UNCERTAIN', 'LEASE_EXPIRED', 'nt06-w3']);
    // The six live claims finish normally under their leases.
    for (const x of [...c1, ...c2]) expect(await w1.finish(x, { status: 'ACCEPTED' })).toBe(true);
    expect((await runWorker()).claimed).toBe(0);
  });

  it('NT-07 schedule and cancellation: not dispatched before it is due; cancel needs step-up + If-Match; cancelled requests are never dispatched', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    const i1 = await investor();
    // Due in the future by the database clock (UTC; WAT = UTC+01:00 is display only).
    const due = new Date(Math.max(Date.now(), t.clock.now().getTime()) + 2 * 86_400_000);
    due.setUTCSeconds(0, 0);
    const { id } = await sendApproved(tm, versionId, [i1.userId], { scheduledFor: due.toISOString() });
    const r = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } });
    expect([r.status, r.scheduledFor?.toISOString()]).toEqual(['SCHEDULED', due.toISOString()]);
    expect((await runWorker()).requestsStarted).toBe(0);
    const body = { reason: 'Maintenance was postponed.' };
    // No step-up → refused; stale If-Match → 409.
    const ns = await c.send('POST', `${API}/notifications/requests/${id}/cancel`, { ...tm.ml[2], body, idempotencyKey: key(), ifMatch: `"${r.version}"` });
    expect(ns.status).toBeGreaterThanOrEqual(400);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } })).status).toBe('SCHEDULED');
    const tok0 = await stepUp(tm.ml[2], tm.m[2], 'notifications.request.cancel', 'notification_request', id, r.version, body);
    expect((await c.send('POST', `${API}/notifications/requests/${id}/cancel`, { ...tm.ml[2], body, stepUp: tok0, idempotencyKey: key(), ifMatch: `"${r.version + 1}"` })).status).toBe(409);
    const tok = await stepUp(tm.ml[2], tm.m[2], 'notifications.request.cancel', 'notification_request', id, r.version, body);
    const cx = await c.send('POST', `${API}/notifications/requests/${id}/cancel`, { ...tm.ml[2], body, stepUp: tok, idempotencyKey: key(), ifMatch: `"${r.version}"` });
    expect([cx.status, cx.body.error?.code, cx.body.data?.status]).toEqual([200, undefined, 'CANCELLED']);
    expect((await runWorker()).requestsStarted).toBe(0);
    expect(await t.prisma.notificationMessage.count({ where: { requestId: id } })).toBe(0);
    // The owner credential cannot revive it either.
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "notification_requests" SET "status" = 'SCHEDULED' WHERE "id" = $1::uuid`, id)).rejects.toThrow();
  });

  it('NT-08 direct SQL is refused: no fabricated approvals, messages, deliveries or evidence; the worker role cannot touch money, staff, custody or content', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    const i1 = await investor();
    const d = await draft(tm, versionId, [i1.userId]);
    const id = d.body.data.id as string;
    // Owner / fixture credential (no evidence): content, approval and outbox rows are refused by the guards.
    await expect(t.prisma.$executeRawUnsafe(`UPDATE "notification_requests" SET "status" = 'SCHEDULED' WHERE "id" = $1::uuid`, id)).rejects.toThrow();
    await expect(
      t.prisma.$executeRawUnsafe(
        `INSERT INTO "notification_messages" ("id","requestId","requestVersionId","recipientKind","recipientUserId","category","templateVersionId","contentHash","dedupeKey")
         SELECT gen_random_uuid(), r."id", r."currentVersionId", 'INVESTOR', $2::uuid, 'TRANSACTIONAL', v."templateVersionId", v."contentHash", 'req:' || r."id" || ':' || $2
           FROM "notification_requests" r JOIN "notification_request_versions" v ON v."id" = r."currentVersionId" WHERE r."id" = $1::uuid`,
        id,
        i1.userId,
      ),
    ).rejects.toThrow();
    await expect(t.prisma.$executeRawUnsafe(`INSERT INTO "notification_events" ("id","eventType","audience","dedupeKey","data") VALUES (gen_random_uuid(),'DEPOSIT_POSTED','INVESTOR','fake:1','{}'::jsonb)`)).rejects.toThrow();
    // The worker role: no content / approval / ledger / staff secrets / custody.
    const deny = async (sql: string) => expect(worker.$executeRawUnsafe(sql)).rejects.toThrow();
    await deny(`UPDATE "notification_template_versions" SET "inAppBody" = 'x'`);
    await deny(`UPDATE "notification_request_versions" SET "purpose" = 'x'`);
    await deny(`INSERT INTO "ledger_journals" ("id") VALUES (gen_random_uuid())`);
    await deny(`UPDATE "admin_approval_requests" SET "status" = 'APPROVED'`);
    await deny(`UPDATE "notification_requests" SET "status" = 'DISPATCHING' WHERE "status" = 'DRAFT'`);
    await expect(worker.$queryRawUnsafe(`SELECT "passwordHash" FROM "staff_accounts" LIMIT 1`)).rejects.toThrow();
    await expect(worker.$queryRawUnsafe(`SELECT * FROM "admin_audit_events" LIMIT 1`)).rejects.toThrow();
    await expect(worker.$queryRawUnsafe(`SELECT 1 FROM "admin_authz"."authz_evidence_keys" LIMIT 1`)).rejects.toThrow();
    // A request message for a non-dispatching request is refused even for the worker role.
    await expect(
      worker.$executeRawUnsafe(
        `INSERT INTO "notification_messages" ("id","requestId","requestVersionId","recipientKind","recipientUserId","category","templateVersionId","contentHash","dedupeKey")
         SELECT gen_random_uuid(), r."id", r."currentVersionId", 'INVESTOR', $2::uuid, 'TRANSACTIONAL', v."templateVersionId", v."contentHash", 'req:' || r."id" || ':' || $2
           FROM "notification_requests" r JOIN "notification_request_versions" v ON v."id" = r."currentVersionId" WHERE r."id" = $1::uuid`,
        id,
        i1.userId,
      ),
    ).rejects.toThrow();
    // Deliveries: the worker can never mark e-mail DELIVERED / READ.
    const { id: sent } = await sendApproved(tm, versionId, [i1.userId]);
    await runWorker();
    const [ed] = await deliveriesOf(sent, 'EMAIL');
    expect(ed.status).toBe('ACCEPTED');
    await expect(worker.$executeRawUnsafe(`UPDATE "notification_deliveries" SET "status" = 'DELIVERED', "deliveredAt" = now() WHERE "id" = $1::uuid`, ed.id)).rejects.toThrow();
    expect(await t.prisma.notificationMessage.count({ where: { requestId: id } })).toBe(0);
  });

  it('NT-09 campaigns: MARKETING template, immutable binding, CAMPAIGN_APPROVE; publication and delivery stay BLOCKED while D-37 is unresolved', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm, 'MARKETING');
    const { versionId: txVersion } = await approvedTemplate(tm, 'TRANSACTIONAL');
    const i1 = await investor();
    const body = { name: 'Synthetic awareness', objective: 'EDUCATION', templateVersionId: versionId, purpose: 'Educational campaign for synthetic investors.', variables: VARS, audience: { kind: 'INVESTORS', userIds: [i1.userId] }, channels: ['IN_APP', 'EMAIL'], scheduledFor: null };
    // A transactional template cannot back a campaign (and vice versa).
    const mis = await c.send('POST', `${API}/campaigns`, { ...tm.ml[0], body: { ...body, templateVersionId: txVersion }, idempotencyKey: key() });
    expect([mis.status, mis.body.error?.context?.blockers]).toEqual([422, ['TEMPLATE_CATEGORY_MISMATCH']]);
    expect((await draft(tm, versionId, [i1.userId])).body.error?.context?.blockers).toEqual(['TEMPLATE_CATEGORY_MISMATCH']);
    const cr = await c.send('POST', `${API}/campaigns`, { ...tm.ml[0], body, idempotencyKey: key() });
    expect([cr.status, cr.body.error?.code, cr.body.data?.reference]).toEqual([201, undefined, expect.stringMatching(/^SFC-/)]);
    const id = cr.body.data.id as string;
    await approved(tm, 0, 1, 'CAMPAIGN_APPROVE', 'notification_request', id, cr.body.data.version, `campaigns/${id}/approval-requests`);
    const g = await c.send('GET', `${API}/campaigns/${id}`, tm.ml[2]);
    expect([g.body.data.status, g.body.data.availableActions.publish.state, g.body.data.availableActions.publish.blockers]).toEqual(['APPROVED', 'BLOCKED', ['MARKETING_DELIVERY_BLOCKED']]);
    const pb = await c.send('POST', `${API}/campaigns/${id}/publish`, { ...tm.ml[2], body: {}, idempotencyKey: key(), ifMatch: `"${g.body.data.version}"` });
    expect([pb.status, pb.body.error?.context?.blockers]).toEqual([422, ['MARKETING_DELIVERY_BLOCKED']]);
    const s = await runWorker();
    expect([s.requestsStarted, s.messagesCreated]).toEqual([0, 0]);
    expect(await t.prisma.notificationMessage.count({ where: { category: 'MARKETING' } })).toBe(0);
    // Consent capture is not open while D-37 is unresolved (only a withdrawal could be recorded).
    await expect(t.prisma.$executeRawUnsafe(`INSERT INTO "marketing_consent_events" ("id","userId","status","source") VALUES (gen_random_uuid(), $1::uuid, 'GRANTED', 'ADMIN')`, i1.userId)).rejects.toThrow();
  });

  it('NT-10 events from committed domain evidence only: staff approval notices to eligible checkers; investor bank-details notice; exactly one record; no backlog from before capture', async () => {
    const tm = await team();
    // Approval requested BEFORE the staff template is approved: recorded as undeliverable, no messages, no backfill later.
    await approveTemplateVersion(tm, T_STAFF_REQ, V_STAFF_REQ);
    const { versionId } = await approvedTemplate(tm);
    const i1 = await investor();
    const d = await draft(tm, versionId, [i1.userId]);
    const id = d.body.data.id as string;
    const rq = await makerRequest(tm.ml[0], tm.m[0], 'NOTIFICATION_SEND', 'notification_request', id, d.body.data.version, `notifications/requests/${id}/approval-requests`, { reason: 'Ready for an independent decision.' });
    expect([rq.status, rq.body.error?.code, rq.body.error?.message]).toEqual([202, undefined, undefined]);
    const evs = await t.prisma.notificationEvent.findMany({ where: { dedupeKey: `APPROVAL_REQUESTED:${rq.body.data.id}` } });
    expect(evs).toHaveLength(1);
    // Eligible checkers (m1, m2) get an in-app notice; the maker does not.
    const inbox = async (l: Live) => (await c.send('GET', `${API}/notifications/inbox`, l)).body.data;
    // Two approval requests were raised after the staff template became APPROVED (the transactional template's approval
    // and this send request): each eligible checker has exactly two notices, the maker none.
    expect((await inbox(tm.ml[0])).total).toBe(0);
    const in1 = await inbox(tm.ml[1]);
    expect([in1.total, in1.items[0].title, in1.items[1].title]).toEqual([2, 'Approval requested', 'Approval requested']);
    expect((await inbox(tm.ml[2])).total).toBe(2);
    expect((await c.send('GET', `${API}/notifications/inbox/unread-count`, tm.ml[1])).body.data.unread).toBe(2);
    // No backlog: the approval request raised while the staff template was still a draft was recorded, never delivered.
    const first = await t.prisma.notificationEvent.findFirstOrThrow({ where: { eventType: 'APPROVAL_REQUESTED' }, orderBy: { createdAt: 'asc' } });
    expect(await t.prisma.notificationMessage.count({ where: { eventId: first.id } })).toBe(0);
    expect(await t.prisma.notificationEvent.count({ where: { eventType: 'APPROVAL_REQUESTED' } })).toBe(3);
    // Staff cannot read each other's notices.
    const mine = in1.items[0].id as string;
    expect((await c.send('POST', `${API}/notifications/inbox/${mine}/read`, { ...tm.ml[2], body: {} })).status).toBe(404);
    expect((await c.send('POST', `${API}/notifications/inbox/${mine}/read`, { ...tm.ml[1], body: {} })).body.data.read).toBe(true);
    // Staff notices are in-app only: no e-mail delivery exists for staff.
    expect(await t.prisma.notificationDelivery.count({ where: { channel: 'EMAIL', messageId: { in: (await t.prisma.notificationMessage.findMany({ where: { recipientKind: 'STAFF' }, select: { id: true } })).map((m) => m.id) } } })).toBe(0);

    // Investor event: bank details change approved (A3) → BANK_DETAILS_CHANGED in the investor inbox, once.
    await backfill();
    const acct = await t.prisma.investmentAccount.findUniqueOrThrow({ where: { ownerUserId: i1.userId } });
    // Before the template is approved the event is undeliverable (recorded, no message); approve it first here.
    await approveTemplateVersion(tm, T_BANK, V_BANK);
    await kycFixture(t.prisma, i1.userId, `UPDATE "individual_kyc_profiles" SET "status" = 'APPROVED', "version" = "version" + 1, "submittedAt" = now(), "approvedAt" = now() WHERE "investorUserId" = $1::uuid`);
    bank.details.set(i1.userId, { bankName: 'Synthetic Bank Plc', last4: '1234' });
    const br = await makerRequest(tm.lo, tm.ops, 'BANK_DETAILS_CHANGE', 'investment_account', acct.id, acct.version, `accounts/${acct.id}/bank-details/change-requests`, { reason: 'Investor bank details captured at onboarding.' });
    expect([br.status, br.body.error?.code]).toEqual([202, undefined]);
    expect((await decide(tm.lc, tm.comp, br.body.data.id)).status).toBe(200);
    const be = await t.prisma.notificationEvent.findMany({ where: { eventType: 'BANK_DETAILS_CHANGED' } });
    expect(be).toHaveLength(1);
    const ib = await inboxGet(i1);
    expect(ib.body.data.items.map((x: { title: string }) => x.title)).toEqual(['Bank details changed']);
    // Events default to in-app only (settings.eventEmailEnabled = false): no e-mail delivery was queued.
    const bm = await t.prisma.notificationMessage.findMany({ where: { eventId: be[0].id } });
    expect(await t.prisma.notificationDelivery.count({ where: { messageId: { in: bm.map((m) => m.id) }, channel: 'EMAIL' } })).toBe(0);
    // Exactly one event per committed domain change (dedupe key), never a second record.
    expect(await t.prisma.notificationEvent.count({ where: { dedupeKey: { startsWith: 'BANK_DETAILS_CHANGED:' } } })).toBe(1);
  });
  it('NT-11 docs/admin/sql/ADMIN_A7_NEGATIVE.sql refuses every forged / altered outbox row for the worker, runtime, CLI, auditor and provisioner roles on populated tables — 0 skipped', async () => {
    const roles: Array<[string, string | undefined]> = [
      ['wrk', WORKER_URL], ['app', process.env.ADMIN_TEST_APP_DATABASE_URL], ['cli', process.env.ADMIN_TEST_CLI_DATABASE_URL],
      ['aud', process.env.ADMIN_TEST_AUDITOR_DATABASE_URL], ['prov', process.env.ADMIN_TEST_PROVISIONER_DATABASE_URL],
    ];
    const probe = spawnSync('psql', ['--version'], { encoding: 'utf8' });
    if (roles.some(([, u]) => !u?.trim()) || probe.status !== 0) {
      console.warn('NT-11 environment-skip: needs restricted mode (app / CLI / auditor / provisioner / worker URLs) and psql on PATH');
      return;
    }
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    // 1. A COMPLETED request with every e-mail outcome (ACCEPTED, FAILED, UNCERTAIN, RETRYING) plus in-app rows.
    const [ok, p, u, tr] = [await investor(), await investor(), await investor(), await investor()];
    sink.plan.set(p.email, { kind: 'PERMANENT_FAILURE', code: 'SMTP_550' });
    sink.plan.set(u.email, { kind: 'UNCERTAIN', code: 'SMTP_RESULT_UNKNOWN' });
    sink.plan.set(tr.email, { kind: 'TRANSIENT_FAILURE', code: 'SMTP_451' });
    const a = await sendApproved(tm, versionId, [ok.userId, p.userId, u.userId, tr.userId]);
    expect(await runWorker()).toMatchObject({ requestsCompleted: 1, accepted: 1, failed: 1, uncertain: 1, retrying: 1 });
    // 2. A CANCELLED request (scheduled, then cancelled with step-up + If-Match).
    const due = new Date(Math.max(Date.now(), t.clock.now().getTime()) + 2 * 86_400_000);
    due.setUTCSeconds(0, 0);
    const b = await sendApproved(tm, versionId, [ok.userId], { scheduledFor: due.toISOString() });
    const rb = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: b.id } });
    const body = { reason: 'Maintenance was postponed.' };
    const tok = await stepUp(tm.ml[2], tm.m[2], 'notifications.request.cancel', 'notification_request', b.id, rb.version, body);
    const cx = await c.send('POST', `${API}/notifications/requests/${b.id}/cancel`, { ...tm.ml[2], body, stepUp: tok, idempotencyKey: key(), ifMatch: `"${rb.version}"` });
    expect([cx.status, cx.body.data?.status]).toEqual([200, 'CANCELLED']);
    // 3. A HELD request: approved under the default cap, then the cap is lowered (approved settings change) before dispatch.
    const h = await sendApproved(tm, versionId, [p.userId, u.userId]);
    await settingsWithHost(tm, { recipientCap: 1 });
    const hs = await runWorker();
    expect(hs.requestsHeld).toEqual([{ requestId: h.id, reason: 'AUDIENCE_EXCEEDS_CAP' }]);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: h.id } })).fanoutHoldReason).toBe('AUDIENCE_EXCEEDS_CAP');
    expect(await t.prisma.notificationMessage.count({ where: { requestId: h.id } })).toBe(0);
    const before = await t.prisma.notificationDelivery.findMany({ orderBy: { id: 'asc' } });
    const results: Record<string, string> = {};
    for (const [as, url] of roles) {
      const conn = new URL(url!);
      conn.searchParams.delete('schema');
      const r = spawnSync('psql', [conn.toString(), '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', `as=${as}`, '-f', join(__dirname, '..', 'docs', 'admin', 'sql', 'ADMIN_A7_NEGATIVE.sql')], { encoding: 'utf8' });
      const out = `${r.stdout}\n${r.stderr}`;
      results[as] = `${r.status} ${out.match(/A7_NEGATIVE_(OK|FAILED)[^\n]*/)?.[0] ?? out.slice(-400)}`;
      expect(out).not.toMatch(/FAIL /);
    }
    expect(results).toEqual({
      wrk: expect.stringMatching(/^0 A7_NEGATIVE_OK: 64 refusals \/ catalog checks verified, 0 skipped/),
      app: expect.stringMatching(/^0 A7_NEGATIVE_OK: 12 refusals \/ catalog checks verified, 0 skipped/),
      cli: expect.stringMatching(/^0 A7_NEGATIVE_OK: 4 refusals \/ catalog checks verified, 0 skipped/),
      aud: expect.stringMatching(/^0 A7_NEGATIVE_OK: 3 refusals \/ catalog checks verified, 0 skipped/),
      prov: expect.stringMatching(/^0 A7_NEGATIVE_OK: 3 refusals \/ catalog checks verified, 0 skipped/),
    });
    // Everything ran in rolled-back subtransactions: the outbox is byte-for-byte unchanged.
    expect(await t.prisma.notificationDelivery.findMany({ orderBy: { id: 'asc' } })).toEqual(before);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: a.id } })).status).toBe('COMPLETED');
    // Monitor aggregates (auditor credential, counts / ages only): the populated state is detected exactly.
    const aud = new PrismaClient({ datasourceUrl: process.env.ADMIN_TEST_AUDITOR_DATABASE_URL });
    try {
      const [row] = await aud.$queryRawUnsafe<Array<Record<string, unknown>>>('SELECT * FROM "admin_authz"."a7_monitor_stats"()');
      // Evaluated by the monitor's own ESM library in a child process (as the monitor CLI loads it).
      const lib = new URL(`file://${join(__dirname, '..', 'scripts', 'admin-authz-monitor-lib.mjs')}`).href;
      const plain = JSON.stringify(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? null : Number(v)])));
      const er = spawnSync(process.execPath, ['--input-type=module', '-e', `import { evaluateA7 } from ${JSON.stringify(lib)}; process.stdout.write(JSON.stringify(evaluateA7(JSON.parse(process.argv[1]))));`, plain], { encoding: 'utf8' });
      expect([er.status, er.stderr]).toEqual([0, '']);
      const ev = JSON.parse(er.stdout) as { stats: Record<string, number | null>; findings: Array<{ finding: string }> };
      expect(ev.stats).toMatchObject({ failed24h: 1, uncertain24h: 1, requestsHeld: 1, sendingLeaseExpired: 0, openAttemptsOrphaned: 0, acceptedWithoutAttempt: 0,
        messagesWithoutDelivery: 0, completedCountMismatch: 0, marketingEmailHandedOver: 0 });
      expect(ev.findings.map((x) => x.finding)).toEqual(['A7_UNCERTAIN_24H', 'A7_REQUESTS_HELD']);
      expect(JSON.stringify(ev)).not.toMatch(/@|[0-9a-f]{8}-[0-9a-f]{4}-/i);
      // The auditor still cannot read the outbox tables themselves.
      await expect(aud.$queryRawUnsafe('SELECT count(*) FROM "notification_deliveries"')).rejects.toThrow(/permission denied/);
    } finally {
      await aud.$disconnect();
    }
  });
  it('NT-12 the previously untested operations over real HTTP: GET templates / requests / deliveries / settings / campaigns, PATCH campaign, campaign audience preview, campaign cancel — success, denials, no-store', async () => {
    const tm = await team();
    const noStore = (r: request.Response, what: string) => expect([what, r.headers['cache-control']]).toEqual([what, expect.stringMatching(/no-store/)]);
    const { versionId: mktVersion } = await approvedTemplate(tm, 'MARKETING');
    const { versionId: txVersion, templateId: txTemplate } = await approvedTemplate(tm);
    const [i1, i2] = [await investor(), await investor()];
    const sent = await sendApproved(tm, txVersion, [i1.userId]);
    expect(await runWorker()).toMatchObject({ requestsCompleted: 1, accepted: 1 });
    const cbody = { name: 'Synthetic awareness', objective: 'EDUCATION', templateVersionId: mktVersion, purpose: 'Educational campaign for synthetic investors.', variables: VARS, audience: { kind: 'INVESTORS', userIds: [i1.userId] }, channels: ['IN_APP', 'EMAIL'], scheduledFor: null };
    const cr = await c.send('POST', `${API}/campaigns`, { ...tm.ml[0], body: cbody, idempotencyKey: key() });
    expect(cr.status).toBe(201);
    const cid = cr.body.data.id as string;
    // 1. The five list / read operations: unauthenticated 401, no A7 keys 403 (generic), holder 200 — always no-store.
    for (const path of ['notifications/templates', 'notifications/requests', 'notifications/deliveries', 'notifications/settings', 'campaigns']) {
      const un = await c.send('GET', `${API}/${path}`);
      expect([path, un.status]).toEqual([path, 401]);
      const den = await c.send('GET', `${API}/${path}`, tm.la);
      expect([path, den.status, den.body.data]).toEqual([path, 403, undefined]);
      noStore(den, `${path} 403`);
      const ok = await c.send('GET', `${API}/${path}`, tm.ml[1]);
      expect([path, ok.status, ok.body.error]).toEqual([path, 200, undefined]);
      noStore(ok, `${path} 200`);
    }
    // Templates: filtered, bounded, strict query.
    const tl = await c.send('GET', `${API}/notifications/templates?category=TRANSACTIONAL&pageSize=50`, tm.ml[1]);
    expect(tl.body.data.items.map((x: { id: string }) => x.id)).toContain(txTemplate);
    expect(tl.body.data.items.every((x: { category: string }) => x.category === 'TRANSACTIONAL')).toBe(true);
    for (const qs of ['?category=BOGUS', '?pageSize=500', '?page=0']) expect([qs, (await c.send('GET', `${API}/notifications/templates${qs}`, tm.ml[1])).status]).toEqual([qs, 400]);
    // Requests vs campaigns are separate lists (kind).
    const rl = (await c.send('GET', `${API}/notifications/requests`, tm.ml[1])).body.data;
    const cl = (await c.send('GET', `${API}/campaigns`, tm.ml[1])).body.data;
    expect([rl.items.map((x: { id: string }) => x.id), cl.items.map((x: { id: string }) => x.id)]).toEqual([[sent.id], [cid]]);
    expect((await c.send('GET', `${API}/notifications/requests?status=COMPLETED`, tm.ml[1])).body.data.total).toBe(1);
    expect((await c.send('GET', `${API}/notifications/requests?status=NOPE`, tm.ml[1])).status).toBe(400);
    // Deliveries: by request, both channels, no recipient address or content in the list.
    const dl = await c.send('GET', `${API}/notifications/deliveries?requestId=${sent.id}`, tm.ml[1]);
    expect(dl.body.data.items.map((x: { channel: string; status: string }) => `${x.channel}:${x.status}`).sort()).toEqual(['EMAIL:ACCEPTED', 'IN_APP:DELIVERED']);
    expect(JSON.stringify(dl.body)).not.toContain(i1.email);
    expect((await c.send('GET', `${API}/notifications/deliveries?requestId=not-a-uuid`, tm.ml[1])).status).toBe(400);
    // Settings: the effective document, no secrets.
    const st = (await c.send('GET', `${API}/notifications/settings`, tm.ml[1])).body.data;
    expect(st.settings).toMatchObject({ schemaVersion: 1, recipientCap: expect.any(Number) });
    expect(JSON.stringify(st)).not.toMatch(/SMTP_|password|secret/i);
    // 2. Campaign audience preview: a count, no identities; RBAC; unknown id 404.
    const pv = await c.send('GET', `${API}/campaigns/${cid}/audience-preview`, tm.ml[1]);
    expect([pv.status, pv.body.data?.eligibleCount, pv.body.data?.exceedsCap]).toEqual([200, 1, false]);
    expect(JSON.stringify(pv.body)).not.toContain(i1.email);
    noStore(pv, 'audience-preview 200');
    expect((await c.send('GET', `${API}/campaigns/${cid}/audience-preview`, tm.la)).status).toBe(403);
    expect((await c.send('GET', `${API}/campaigns/${randomUUID()}/audience-preview`, tm.ml[1])).status).toBe(404);
    // A notification-request id is not a campaign (kind-scoped 404).
    expect((await c.send('GET', `${API}/campaigns/${sent.id}/audience-preview`, tm.ml[1])).status).toBe(404);
    // 3. PATCH campaign: If-Match required and checked, new immutable version, idempotent replay; RBAC.
    const v0 = cr.body.data.version as number;
    const patchBody = { ...cbody, name: 'Synthetic awareness (revised)', audience: { kind: 'INVESTORS', userIds: [i1.userId, i2.userId] } };
    delete (patchBody as Record<string, unknown>).objective;
    expect((await c.send('PATCH', `${API}/campaigns/${cid}`, { ...tm.ml[0], body: patchBody, idempotencyKey: key() })).status).toBeGreaterThanOrEqual(400);
    expect((await c.send('PATCH', `${API}/campaigns/${cid}`, { ...tm.ml[0], body: patchBody, idempotencyKey: key(), ifMatch: `"${v0 + 5}"` })).status).toBe(409);
    expect((await c.send('PATCH', `${API}/campaigns/${cid}`, { ...tm.la, body: patchBody, idempotencyKey: key(), ifMatch: `"${v0}"` })).status).toBe(403);
    const pk = key();
    const pt = await c.send('PATCH', `${API}/campaigns/${cid}`, { ...tm.ml[0], body: patchBody, idempotencyKey: pk, ifMatch: `"${v0}"` });
    expect([pt.status, pt.body.error?.code, pt.body.data?.version, pt.body.data?.name]).toEqual([200, undefined, v0 + 1, 'Synthetic awareness (revised)']);
    noStore(pt, 'PATCH 200');
    const replay = await c.send('PATCH', `${API}/campaigns/${cid}`, { ...tm.ml[0], body: patchBody, idempotencyKey: pk, ifMatch: `"${v0}"` });
    expect([replay.status, replay.body.data?.version]).toEqual([200, v0 + 1]);
    expect(await t.prisma.notificationRequestVersion.count({ where: { requestId: cid } })).toBe(2);
    // The preview follows the current version (two investors now).
    expect((await c.send('GET', `${API}/campaigns/${cid}/audience-preview`, tm.ml[1])).body.data.eligibleCount).toBe(2);
    // PATCH on a notification request through the campaign route: kind-scoped 404.
    expect((await c.send('PATCH', `${API}/campaigns/${sent.id}`, { ...tm.ml[0], body: patchBody, idempotencyKey: key(), ifMatch: '"1"' })).status).toBe(404);
    // 4. Campaign cancel: step-up + If-Match; RBAC; a second cancel is refused; nothing is ever dispatched.
    const cur = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: cid } });
    const reason = { reason: 'Campaign withdrawn by marketing.' };
    expect((await c.send('POST', `${API}/campaigns/${cid}/cancel`, { ...tm.ml[2], body: reason, idempotencyKey: key(), ifMatch: `"${cur.version}"` })).status).toBeGreaterThanOrEqual(400);
    expect((await c.send('POST', `${API}/campaigns/${cid}/cancel`, { ...tm.la, body: reason, idempotencyKey: key(), ifMatch: `"${cur.version}"` })).status).toBe(403);
    const tok = await stepUp(tm.ml[2], tm.m[2], 'campaigns.request.cancel', 'notification_request', cid, cur.version, reason);
    const cx = await c.send('POST', `${API}/campaigns/${cid}/cancel`, { ...tm.ml[2], body: reason, stepUp: tok, idempotencyKey: key(), ifMatch: `"${cur.version}"` });
    expect([cx.status, cx.body.error?.code, cx.body.data?.status]).toEqual([200, undefined, 'CANCELLED']);
    noStore(cx, 'cancel 200');
    const again = await c.send('POST', `${API}/campaigns/${cid}/cancel`, { ...tm.ml[2], body: reason, idempotencyKey: key(), ifMatch: `"${cur.version + 1}"` });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect((await c.send('PATCH', `${API}/campaigns/${cid}`, { ...tm.ml[0], body: patchBody, idempotencyKey: key(), ifMatch: `"${cur.version + 1}"` })).body.error?.context?.blockers).toEqual(['REQUEST_NOT_DRAFT']);
    expect((await runWorker()).requestsStarted).toBe(0);
    expect(await t.prisma.notificationMessage.count({ where: { requestId: cid } })).toBe(0);
  });

  it('NT-13 investor inbox security: realm, role (RolesGuard), owner scope, unauthenticated, CSRF cookie, session eligibility, no-store on success and denial, mark-read rate limit', async () => {
    process.env.RATE_LIMIT_ENABLED = 'true'; // this app instance only (restored below)
    try {
      await reboot(A7_ENV, []);
      const tm = await team();
      const { versionId } = await approvedTemplate(tm);
      const [a, b] = [await investor(), await investor()];
      await sendApproved(tm, versionId, [a.userId]);
      await runWorker();
      const noStore = (r: request.Response, what: string) => expect([what, r.headers['cache-control']]).toEqual([what, expect.stringMatching(/no-store/)]);
      const ok = await inboxGet(a);
      expect([ok.status, ok.body.data.total]).toEqual([200, 1]);
      noStore(ok, 'inbox 200');
      const mid = ok.body.data.items[0].messageId ?? ok.body.data.items[0].id;
      // Unauthenticated, wrong realm (a staff session cookie), and an investor token on the admin realm.
      const un = await trackInvestor(request(t.server).get('/api/v1/me/notifications'), 'GET', '/api/v1/me/notifications');
      expect(un.status).toBe(401);
      noStore(un, 'inbox 401');
      const staffCookie = await trackInvestor(request(t.server).get('/api/v1/me/notifications').set('Cookie', `${ADMIN_COOKIES.session}=${tm.ml[0].session}`), 'GET', '/api/v1/me/notifications');
      expect(staffCookie.status).toBe(401);
      noStore(staffCookie, 'inbox staff cookie 401');
      // Admin realm: an unsigned request is hidden (404, A2 service auth); even a correctly BFF-signed request is refused
      // when it carries an Authorization header (rejected-header list → 404); signed without a staff session → 401.
      // An investor credential is never a staff credential.
      expect((await request(t.server).get(`${API}/notifications/templates`).set('Authorization', `Bearer ${a.token}`)).status).toBe(404);
      expect((await c.send('GET', `${API}/notifications/templates`, { extraHeaders: { Authorization: `Bearer ${a.token}` } })).status).toBe(404);
      expect((await c.send('GET', `${API}/notifications/templates`)).status).toBe(401);
      // Owner scope: B never sees or marks A's message (404, no existence oracle).
      expect((await inboxGet(b)).body.data.total).toBe(0);
      const cross = await inboxRead(b, mid);
      expect([cross.status, cross.body.data]).toEqual([404, undefined]);
      noStore(cross, 'cross-owner 404');
      // CSRF: a cookie mutation without the double-submit header is refused.
      const noCsrf = await trackInvestor(
        request(t.server).post(`/api/v1/me/notifications/${mid}/read`).set('Authorization', `Bearer ${a.token}`).set('Cookie', `sf_refresh=${a.refresh}; sf_csrf=${a.csrf}`).set('Origin', ORIGIN).send({}),
        'POST',
        `/api/v1/me/notifications/${mid}/read`,
        { bearer: true, body: {} },
      );
      expect(noCsrf.status).toBe(403);
      noStore(noCsrf, 'csrf 403');
      const am = await t.prisma.notificationMessage.findFirstOrThrow({ where: { recipientUserId: a.userId } });
      expect((await t.prisma.notificationDelivery.findFirstOrThrow({ where: { channel: 'IN_APP', messageId: am.id } })).status).toBe('DELIVERED');
      // Rate limit: 120 mark-read calls per minute per user, then 429 (no-store); another investor is unaffected.
      let last: request.Response | null = null;
      for (let i = 0; i < 121; i += 1) last = await inboxRead(a, mid);
      expect([last!.status, last!.body.error?.code]).toEqual([429, 'RATE_LIMITED']);
      noStore(last!, 'rate-limited 429');
      expect((await inboxRead(b, mid)).status).toBe(404);
      // Session eligibility: a revoked session is refused at once.
      await t.prisma.authSession.updateMany({ where: { userId: b.userId }, data: { revokedAt: new Date() } });
      const revoked = await inboxGet(b);
      expect(revoked.status).toBe(401);
      noStore(revoked, 'revoked 401');
      // Role: a role change invalidates the outstanding token at once (AccessTokenGuard: claim ≠ DB role → 401), and the
      // investor login never mints a token for a non-INVESTOR user (401) — so RolesGuard (@Roles(INVESTOR), generic 403)
      // is defence in depth; its decision is unit-tested in investor-inbox.controller.spec.ts.
      await t.prisma.user.update({ where: { id: a.userId }, data: { role: 'STAFF' } });
      const stale = await inboxGet(a);
      expect(stale.status).toBe(401);
      noStore(stale, 'role-changed 401');
      const relog = await request(t.server).post('/api/v1/auth/login').send({ email: a.email, password: PASSWORD });
      expect([relog.status, relog.body.data?.accessToken]).toEqual([401, undefined]);
    } finally {
      process.env.RATE_LIMIT_ENABLED = 'false';
      await reboot(A7_ENV, []);
    }
  });

  // ── Closeout P2: fan-out bounds, just-in-time claims, outage / restart, schedule, concurrency, rollback ──────────

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const DOPTS = { batchSize: 3, leaseSeconds: 120, fanoutPageSize: 2, timeBudgetMs: 30_000, concurrency: 1, maxBatches: 10, emailEnabled: false, marketingDelivery: false, messageIdDomain: 'starfetch.example', workerRunId: 'nt', sendTimeoutMs: 200, finishMarginMs: 100 };
  const dispatcher = (o: Partial<typeof DOPTS> & { signal?: AbortSignal } = {}, transport: A7MailTransport | null = null) => new NotificationDispatcher(worker, transport, { ...DOPTS, ...o });
  let refNo = 0;
  const provision = () => runAccountBackfill(t.prisma as unknown as PrismaClient, { changeReference: `CHG-A7-P2-${(refNo += 1)}`, operator: 'Synthetic Operator', dryRun: false, sealer: testSealer });
  const insertMessageAsWorker = (requestId: string, userId: string) =>
    worker.$executeRawUnsafe(
      `INSERT INTO "notification_messages" ("id","requestId","requestVersionId","recipientKind","recipientUserId","category","templateVersionId","contentHash","dedupeKey")
       SELECT gen_random_uuid(), r."id", r."approvedVersionId", 'INVESTOR', $2::uuid, 'TRANSACTIONAL', v."templateVersionId", v."contentHash", 'req:' || r."id" || ':' || $2
         FROM "notification_requests" r JOIN "notification_request_versions" v ON v."id" = r."approvedVersionId" WHERE r."id" = $1::uuid`,
      requestId,
      userId,
    );
  async function draftFor(tm: Team, versionId: string, audience: Record<string, unknown>, channels = ['IN_APP']) {
    const body = { name: 'Service notice', templateVersionId: versionId, purpose: 'Planned maintenance notice to affected investors.', variables: VARS, audience, channels, scheduledFor: null };
    const d = await c.send('POST', `${API}/notifications/requests`, { ...tm.ml[0], body, idempotencyKey: key() });
    expect([d.status, d.body.error?.code, d.body.error?.context]).toEqual([201, undefined, undefined]);
    return d.body.data as { id: string; version: number };
  }
  async function cancelRequest(tm: Team, id: string) {
    const r = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } });
    const body = { reason: 'The audience no longer matches the approved notice.' };
    const tok = await stepUp(tm.ml[2], tm.m[2], 'notifications.request.cancel', 'notification_request', id, r.version, body);
    return c.send('POST', `${API}/notifications/requests/${id}/cancel`, { ...tm.ml[2], body, stepUp: tok, idempotencyKey: key(), ifMatch: `"${r.version}"` });
  }

  it('NT-14 fan-out bound: audience growth after start is HELD (no partial page, never widened, progress tracked and visible); concurrent starts / fan-out workers create each message once; DB guards refuse widening', async () => {
    const tm = await team();
    await settingsWithHost(tm, { recipientCap: 5 });
    const { versionId } = await approvedTemplate(tm);
    const invs: Investor[] = [];
    for (let i = 0; i < 4; i += 1) invs.push(await investor());
    await provision();
    // A dynamic audience (every PENDING_ACTIVATION account owner): 4 eligible ≤ cap 5 at approval.
    const rq = await draftFor(tm, versionId, { kind: 'ACCOUNT_STATUS', statuses: ['PENDING_ACTIVATION'] });
    await approved(tm, 0, 1, 'NOTIFICATION_SEND', 'notification_request', rq.id, rq.version, `notifications/requests/${rq.id}/approval-requests`);
    // Start only (no page yet): the cap in force is frozen on the request.
    const s0 = await dispatcher({ maxBatches: 0, workerRunId: 'nt14-start' }).run();
    expect([s0.requestsStarted, s0.fanoutPages]).toEqual([1, 0]);
    let r = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: rq.id } });
    expect([r.status, r.fanoutRecipientLimit, r.recipientCount]).toEqual(['DISPATCHING', 5, 0]);
    // The audience grows to 7 while the request is dispatching.
    for (let i = 0; i < 3; i += 1) invs.push(await investor());
    await provision();
    const p1 = await dispatcher({ maxBatches: 1, workerRunId: 'nt14-p1' }).run();
    const p2 = await dispatcher({ maxBatches: 1, workerRunId: 'nt14-p2' }).run();
    expect([p1.messagesCreated, p2.messagesCreated]).toEqual([2, 2]);
    // The third page would reach 6 > 5: nothing of it is written, the request is HELD with its progress intact.
    const p3 = await dispatcher({ maxBatches: 1, workerRunId: 'nt14-p3' }).run();
    expect([p3.messagesCreated, p3.requestsHeld]).toEqual([0, [{ requestId: rq.id, reason: 'AUDIENCE_EXCEEDS_CAP' }]]);
    r = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: rq.id } });
    const msgs = await t.prisma.notificationMessage.findMany({ where: { requestId: rq.id }, orderBy: { recipientUserId: 'asc' } });
    expect([r.status, r.recipientCount, r.fanoutHoldReason, msgs.length, r.fanoutCursor]).toEqual(['DISPATCHING', 4, 'AUDIENCE_EXCEEDS_CAP', 4, msgs[3].recipientUserId]);
    expect(new Set(msgs.map((m) => m.recipientUserId)).size).toBe(4);
    // Held is final: later runs neither widen nor truncate nor advance it.
    const p4 = await dispatcher({ maxBatches: 5, workerRunId: 'nt14-p4' }).run();
    expect([p4.fanoutPages, p4.messagesCreated, p4.requestsStarted]).toEqual([0, 0, 0]);
    expect(await t.prisma.notificationMessage.count({ where: { requestId: rq.id } })).toBe(4);
    // Staff see the frozen limit, the progress and the hold (auditable; cancellation is the only way forward).
    const g = await c.send('GET', `${API}/notifications/requests/${rq.id}`, tm.ml[2]);
    expect(g.body.data.dispatch).toMatchObject({ recipientCount: 4, recipientLimit: 5, completedAt: null, hold: { reason: 'AUDIENCE_EXCEEDS_CAP', heldAt: expect.any(String) } });
    expect(g.headers['cache-control']).toMatch(/no-store/);
    // Database guards (worker role): no count above the limit, no progress on / release of a held request.
    await expect(worker.$executeRawUnsafe(`UPDATE "notification_requests" SET "recipientCount" = 6 WHERE "id" = $1::uuid`, rq.id)).rejects.toThrow();
    await expect(worker.$executeRawUnsafe(`UPDATE "notification_requests" SET "recipientCount" = 5 WHERE "id" = $1::uuid`, rq.id)).rejects.toThrow();
    await expect(worker.$executeRawUnsafe(`UPDATE "notification_requests" SET "fanoutHoldReason" = NULL, "fanoutHeldAt" = NULL WHERE "id" = $1::uuid`, rq.id)).rejects.toThrow();
    await expect(insertMessageAsWorker(rq.id, msgs[0].recipientUserId === invs[6].userId ? invs[5].userId : invs[6].userId)).rejects.toThrow();
    // A second, fixed audience of 4: two workers start it concurrently (exactly one start) ...
    const rq2 = await draftFor(tm, versionId, { kind: 'INVESTORS', userIds: invs.slice(0, 4).map((x) => x.userId) });
    await approved(tm, 0, 1, 'NOTIFICATION_SEND', 'notification_request', rq2.id, rq2.version, `notifications/requests/${rq2.id}/approval-requests`);
    const starts = await Promise.all([dispatcher({ maxBatches: 0, workerRunId: 'nt14-s1' }).run(), dispatcher({ maxBatches: 0, workerRunId: 'nt14-s2' }).run()]);
    expect(starts[0].requestsStarted + starts[1].requestsStarted).toBe(1);
    // ... a recipient outside the approved audience is refused by the database even for the worker role ...
    await expect(insertMessageAsWorker(rq2.id, invs[6].userId)).rejects.toThrow();
    // ... and two concurrent fan-out workers create each message exactly once (row lock + dedupe key + cursor).
    const fans = await Promise.all([dispatcher({ workerRunId: 'nt14-f1' }).run(), dispatcher({ workerRunId: 'nt14-f2' }).run()]);
    expect(fans[0].messagesCreated + fans[1].messagesCreated).toBe(4);
    const r2 = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: rq2.id } });
    const m2 = await t.prisma.notificationMessage.findMany({ where: { requestId: rq2.id } });
    expect([r2.status, r2.recipientCount, m2.length, new Set(m2.map((m) => m.recipientUserId)).size, r2.fanoutHoldReason]).toEqual(['COMPLETED', 4, 4, 4, null]);
    expect(await t.prisma.notificationDelivery.count({ where: { messageId: { in: m2.map((m) => m.id) }, channel: 'IN_APP' } })).toBe(4);
  });

  it('NT-15 recipient cap reduced during fan-out: the next page is refused and the request HELD (RECIPIENT_CAP_REDUCED); already-created messages stay tracked and are delivered; cancellation keeps the hold for audit', async () => {
    const tm = await team();
    await settingsWithHost(tm);
    const { versionId } = await approvedTemplate(tm);
    const invs: Investor[] = [];
    for (let i = 0; i < 4; i += 1) invs.push(await investor());
    const { id } = await sendApproved(tm, versionId, invs.map((x) => x.userId));
    const p1 = await dispatcher({ maxBatches: 1, emailEnabled: true, workerRunId: 'nt15-p1' }).run();
    expect([p1.requestsStarted, p1.messagesCreated]).toEqual([1, 2]);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } })).fanoutRecipientLimit).toBe(100);
    // An approved settings change lowers the cap to 3 while the request is dispatching.
    await settingsWithHost(tm, { recipientCap: 3 });
    const p2 = await dispatcher({ maxBatches: 3, emailEnabled: true, workerRunId: 'nt15-p2' }).run();
    expect([p2.messagesCreated, p2.requestsHeld]).toEqual([0, [{ requestId: id, reason: 'RECIPIENT_CAP_REDUCED' }]]);
    const r = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } });
    expect([r.status, r.recipientCount, r.fanoutRecipientLimit, r.fanoutHoldReason]).toEqual(['DISPATCHING', 2, 100, 'RECIPIENT_CAP_REDUCED']);
    // The two messages created before the change are not lost: their e-mail is handed over once each.
    const s = await runWorker();
    expect([s.claimed, s.accepted, s.messagesCreated]).toEqual([2, 2, 0]);
    const created = await t.prisma.notificationMessage.findMany({ where: { requestId: id } });
    const to = new Set(invs.filter((i) => created.some((m) => m.recipientUserId === i.userId)).map((i) => i.email));
    expect(sink.sent.map((m) => m.to).sort()).toEqual([...to].sort());
    // Staff cancel the held request; the hold and the progress stay on record.
    const cx = await cancelRequest(tm, id);
    expect([cx.status, cx.body.error?.code, cx.body.data?.status]).toEqual([200, undefined, 'CANCELLED']);
    const g = await c.send('GET', `${API}/notifications/requests/${id}`, tm.ml[2]);
    expect(g.body.data.dispatch).toMatchObject({ recipientCount: 2, recipientLimit: 100, hold: { reason: 'RECIPIENT_CAP_REDUCED' } });
    expect((await runWorker()).messagesCreated).toBe(0);
    expect(await t.prisma.notificationMessage.count({ where: { requestId: id } })).toBe(2);
  });

  it('NT-16 just-in-time claims and stale work: a slow slice never leaves claimed backlog; an expired / recovered / cancelled claim is never sent; the late finisher cannot overwrite', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    const invs: Investor[] = [];
    for (let i = 0; i < 3; i += 1) invs.push(await investor());
    // Slow relay (400 ms per hand-over), one delivery per slice: each is claimed only when the previous one is recorded.
    class SlowSmtp extends FakeSmtp {
      async send(m: A7OutgoingMail): Promise<SmtpOutcome> {
        await sleep(400);
        return super.send(m);
      }
    }
    const slow = new SlowSmtp();
    await sendApproved(tm, versionId, invs.map((x) => x.userId));
    const s = await dispatcher({ fanoutPageSize: 10, leaseSeconds: 2, sendTimeoutMs: 1000, finishMarginMs: 200, emailEnabled: true, workerRunId: 'nt16-jit' }, slow).run();
    expect(s).toMatchObject({ claimed: 3, accepted: 3, leaseLost: 0, uncertain: 0 });
    const atts = await t.prisma.notificationDeliveryAttempt.findMany({ where: { workerRunId: 'nt16-jit' }, orderBy: { startedAt: 'asc' } });
    expect(atts.map((a) => a.outcome)).toEqual(['ACCEPTED', 'ACCEPTED', 'ACCEPTED']);
    for (let i = 1; i < atts.length; i += 1) expect(atts[i].startedAt.getTime()).toBeGreaterThanOrEqual(atts[i - 1].finishedAt!.getTime());
    // Stale claims: fan out a second request (3 recipients, still DISPATCHING after its first page of 2).
    const { id } = await sendApproved(tm, versionId, invs.map((x) => x.userId));
    await dispatcher({ maxBatches: 1, emailEnabled: true, workerRunId: 'nt16-fan' }).run();
    const before = sink.sent.length + slow.sent.length;
    const wA = dispatcher({ leaseSeconds: 1, sendTimeoutMs: 400, finishMarginMs: 200, emailEnabled: true, workerRunId: 'nt16-a' }, sink);
    const [c1] = await wA.claim(1);
    expect(await wA.fenceBeforeSend(c1)).toBe('OK');
    await sleep(1300);
    // Expired but not yet recovered: the fence refuses, nothing is sent.
    expect(await wA.fenceBeforeSend(c1)).toBe('LEASE_EXPIRED');
    // Another worker recovers it as UNCERTAIN (never resent); the original holder has lost it for good.
    const wB = dispatcher({ emailEnabled: true, workerRunId: 'nt16-b' }, sink);
    expect(await wB.recoverExpiredLeases()).toBe(1);
    expect(await wA.fenceBeforeSend(c1)).toBe('LEASE_LOST');
    expect(await wA.finish(c1, { status: 'ACCEPTED' })).toBe(false);
    const d1 = await t.prisma.notificationDelivery.findUniqueOrThrow({ where: { id: c1.id } });
    expect([d1.status, d1.lastErrorCode]).toEqual(['UNCERTAIN', 'LEASE_EXPIRED']);
    // Cancellation after a claim: the fence sees it before any hand-over; the dispatcher suppresses the rest.
    const [c2] = await wB.claim(1);
    expect(c2).toBeDefined();
    const cx = await cancelRequest(tm, id);
    expect([cx.status, cx.body.data?.status]).toEqual([200, 'CANCELLED']);
    expect(await wB.fenceBeforeSend(c2)).toBe('REQUEST_CANCELLED');
    expect(await wB.finish(c2, { status: 'SUPPRESSED', reason: 'REQUEST_CANCELLED' })).toBe(true);
    const rest = await dispatcher({ emailEnabled: true, workerRunId: 'nt16-c' }, sink).run();
    expect([rest.accepted, rest.messagesCreated]).toEqual([0, 0]);
    expect(sink.sent.length + slow.sent.length).toBe(before);
    const ds = await deliveriesOf(id, 'EMAIL');
    expect(ds.map((d) => d.status).sort()).toEqual(['SUPPRESSED', 'UNCERTAIN']);
  });

  it('NT-17 fake SMTP outage and recovery: channel down keeps mail QUEUED; refused connections back off (RETRYING) and recover with the same Message-ID; hung or reset hand-overs are UNCERTAIN and never retried', async () => {
    const tm = await team();
    await settingsWithHost(tm, { emailRetry: { maxAttempts: 3, baseDelaySeconds: 30 } });
    const { versionId } = await approvedTemplate(tm);
    const [a, b, h, x] = [await investor(), await investor(), await investor(), await investor()];
    class ScriptedSmtp implements A7MailTransport {
      sent: A7OutgoingMail[] = [];
      mode = new Map<string, 'REFUSE' | 'HANG' | 'RESET'>();
      async send(m: A7OutgoingMail): Promise<SmtpOutcome> {
        this.sent.push(m);
        const k = this.mode.get(m.to);
        if (k === 'REFUSE') return { kind: 'TRANSIENT_FAILURE', code: 'SMTP_CONNECTION_REFUSED' };
        if (k === 'HANG') return new Promise<SmtpOutcome>(() => undefined);
        if (k === 'RESET') throw new Error('socket reset after DATA');
        return { kind: 'ACCEPTED' };
      }
      close(): void {}
    }
    const relay = new ScriptedSmtp();
    const { id } = await sendApproved(tm, versionId, [a.userId, b.userId, h.userId, x.userId]);
    // 1. The SMTP channel is down for this run (no transport): fan-out completes, e-mail waits QUEUED, nothing attempted.
    const down = await dispatcher({ fanoutPageSize: 10, emailEnabled: true, workerRunId: 'nt17-down' }, null).run();
    expect([down.messagesCreated, down.claimed, down.emailWaiting]).toEqual([4, 0, 4]);
    expect(await t.prisma.notificationDeliveryAttempt.count()).toBe(0);
    // 2. Relay outage: connections refused (provably not handed over) for a and b; h hangs; x resets mid-transfer.
    for (const i of [a, b]) relay.mode.set(i.email, 'REFUSE');
    relay.mode.set(h.email, 'HANG');
    relay.mode.set(x.email, 'RESET');
    const out = await dispatcher({ concurrency: 4, batchSize: 4, sendTimeoutMs: 300, emailEnabled: true, workerRunId: 'nt17-outage' }, relay).run();
    expect(out).toMatchObject({ claimed: 4, retrying: 2, uncertain: 2, accepted: 0 });
    const email = await deliveriesOf(id, 'EMAIL');
    const byTo = async (i: Investor) => {
      const m = await t.prisma.notificationMessage.findFirstOrThrow({ where: { requestId: id, recipientUserId: i.userId } });
      return t.prisma.notificationDelivery.findFirstOrThrow({ where: { messageId: m.id, channel: 'EMAIL' } });
    };
    expect([(await byTo(h)).lastErrorCode, (await byTo(x)).lastErrorCode]).toEqual(['SMTP_TIMEOUT', 'WORKER_ERROR']);
    expect(email.filter((d) => d.status === 'RETRYING').every((d) => d.nextAttemptAt !== null)).toBe(true);
    // Back-off is honoured: an immediate run claims nothing.
    expect((await dispatcher({ emailEnabled: true, workerRunId: 'nt17-early' }, relay).run()).claimed).toBe(0);
    // 3. Recovery: once the back-off has elapsed (database clock) the relay accepts; UNCERTAIN mail is never resent.
    relay.mode.clear();
    const retryIds = [(await byTo(a)).id, (await byTo(b)).id];
    for (let i = 0; i < 90; i += 1) {
      const [w] = await t.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*)::bigint AS n FROM "notification_deliveries" WHERE "id" = ANY($1::uuid[]) AND "nextAttemptAt" > now()`, retryIds);
      if (Number(w.n) === 0) break;
      await sleep(500);
    }
    const rec = await dispatcher({ emailEnabled: true, workerRunId: 'nt17-recovered' }, relay).run();
    expect(rec).toMatchObject({ claimed: 2, accepted: 2, uncertain: 0 });
    for (const i of [a, b]) {
      const d = await byTo(i);
      const tries = relay.sent.filter((m) => m.to === i.email);
      const atts = await t.prisma.notificationDeliveryAttempt.findMany({ where: { deliveryId: d.id }, orderBy: { attemptNo: 'asc' } });
      expect([d.status, tries.length, tries[0].messageId === tries[1].messageId, atts.map((y) => y.outcome)]).toEqual(['ACCEPTED', 2, true, ['TRANSIENT_FAILURE', 'ACCEPTED']]);
    }
    for (const i of [h, x]) {
      expect((await byTo(i)).status).toBe('UNCERTAIN');
      expect(relay.sent.filter((m) => m.to === i.email)).toHaveLength(1);
    }
    expect((await dispatcher({ emailEnabled: true, workerRunId: 'nt17-after' }, relay).run()).claimed).toBe(0);
  }, 120_000);

  it('NT-18 worker stop and restart: a stop signal claims / starts nothing new and leaves no open lease; a crashed claim is recovered as UNCERTAIN on restart; every other recipient is handed over exactly once', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    const invs: Investor[] = [];
    for (let i = 0; i < 5; i += 1) invs.push(await investor());
    const { id } = await sendApproved(tm, versionId, invs.map((x) => x.userId));
    // Stopped before it begins: nothing started.
    const pre = new AbortController();
    pre.abort();
    const s0 = await dispatcher({ emailEnabled: true, signal: pre.signal, workerRunId: 'nt18-pre' }, sink).run();
    expect([s0.stoppedBy, s0.requestsStarted, s0.claimed]).toEqual(['STOP_REQUESTED', 0, 0]);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } })).status).toBe('SCHEDULED');
    // Fan out, then a run that is asked to stop during its first hand-over: the in-flight send is recorded, nothing else claimed.
    await dispatcher({ fanoutPageSize: 10, emailEnabled: true, workerRunId: 'nt18-fan' }, null).run();
    const ctl = new AbortController();
    class StoppingSmtp extends FakeSmtp {
      async send(m: A7OutgoingMail): Promise<SmtpOutcome> {
        ctl.abort();
        return super.send(m);
      }
    }
    const stopping = new StoppingSmtp();
    const s1 = await dispatcher({ batchSize: 5, emailEnabled: true, signal: ctl.signal, workerRunId: 'nt18-stop' }, stopping).run();
    expect(s1).toMatchObject({ stoppedBy: 'STOP_REQUESTED', claimed: 1, accepted: 1 });
    expect(await t.prisma.notificationDelivery.count({ where: { status: 'SENDING' } })).toBe(0);
    expect(await t.prisma.notificationDeliveryAttempt.count({ where: { finishedAt: null } })).toBe(0);
    // A worker that crashes after claiming (lease 1 s, never finishes) ...
    const crashed = dispatcher({ leaseSeconds: 1, sendTimeoutMs: 400, finishMarginMs: 200, emailEnabled: true, workerRunId: 'nt18-crashed' }, sink);
    const [lost] = await crashed.claim(1);
    await sleep(1300);
    // ... restart: the expired claim becomes UNCERTAIN (not resent); the remaining three are handed over once each.
    const s2 = await dispatcher({ batchSize: 5, emailEnabled: true, workerRunId: 'nt18-restart' }, sink).run();
    expect(s2).toMatchObject({ leasesExpiredToUncertain: 1, claimed: 3, accepted: 3 });
    const dl = await t.prisma.notificationDelivery.findUniqueOrThrow({ where: { id: lost.id } });
    expect([dl.status, dl.lastErrorCode]).toEqual(['UNCERTAIN', 'LEASE_EXPIRED']);
    const all = [...stopping.sent, ...sink.sent].map((m) => m.to);
    expect(all).toHaveLength(4);
    expect(new Set(all).size).toBe(4);
    const lostMsg = await t.prisma.notificationMessage.findUniqueOrThrow({ where: { id: dl.messageId } });
    expect(all).not.toContain(invs.find((i) => i.userId === lostMsg.recipientUserId)!.email);
    expect((await dispatcher({ emailEnabled: true, workerRunId: 'nt18-again' }, sink).run()).claimed).toBe(0);
  });

  it('NT-19 scheduling in UTC (WAT display): offsets refused; reschedule = rejected draft edited to a new version; stale If-Match refused; the approved version binds the time; due by the database clock across the WAT midnight', async () => {
    const [i1, i2] = [await investor(), await investor()];
    // The slot is 23:30Z (= 00:30 WAT on the NEXT calendar day) at least one hour in the past by the database clock;
    // the application clock is pinned 20 minutes before it so that the approval-time rules accept the slot.
    const real = Date.now();
    const slot = new Date(real - 3600_000);
    slot.setUTCHours(23, 30, 0, 0);
    if (slot.getTime() > real - 3600_000) slot.setUTCDate(slot.getUTCDate() - 1);
    t.clock.set(slot.getTime() - 20 * 60_000);
    try {
      const tm = await team();
      const { versionId } = await approvedTemplate(tm);
      const later = new Date(slot.getTime() + 2 * 86_400_000).toISOString();
      const wat = new Date(slot.getTime() + 3600_000);
      expect([wat.getUTCHours(), wat.getUTCDate() !== slot.getUTCDate()]).toEqual([0, true]);
      // A local-offset timestamp is refused: storage and the wire are UTC (Z) only.
      const off = await draft(tm, versionId, [i1.userId], { scheduledFor: `${wat.toISOString().slice(0, 16)}:00+01:00` });
      expect([off.status, off.body.error?.code]).toEqual([400, 'VALIDATION_FAILED']);
      const d = await draft(tm, versionId, [i1.userId], { scheduledFor: later });
      expect([d.status, d.body.data?.scheduledFor, d.body.data?.currentVersion?.scheduledFor]).toEqual([201, null, later]);
      const id = d.body.data.id as string;
      // PATCH replaces the whole version content (a new immutable version), so the full body is sent.
      const full = (at: string) => ({ templateVersionId: versionId, purpose: 'Planned maintenance notice to affected investors.', variables: VARS, audience: { kind: 'INVESTORS', userIds: [i1.userId] }, channels: ['IN_APP', 'EMAIL'], scheduledFor: at });
      // First approval request rejected by the checker → the draft stays editable.
      const ar = await makerRequest(tm.ml[0], tm.m[0], 'NOTIFICATION_SEND', 'notification_request', id, d.body.data.version, `notifications/requests/${id}/approval-requests`, { reason: 'Ready for an independent decision.' });
      expect(ar.status).toBe(202);
      // While the approval is pending the draft cannot be edited.
      const busy = await c.send('PATCH', `${API}/notifications/requests/${id}`, { ...tm.ml[0], body: full(slot.toISOString()), idempotencyKey: key(), ifMatch: `"${d.body.data.version}"` });
      expect([busy.status, busy.body.error?.code]).toEqual([409, 'APPROVAL_ALREADY_PENDING']);
      expect((await decide(tm.ml[1], tm.m[1], ar.body.data.id, 'reject')).status).toBe(200);
      // Reschedule: a new immutable version; a stale If-Match is refused.
      const re = await c.send('PATCH', `${API}/notifications/requests/${id}`, { ...tm.ml[0], body: full(slot.toISOString()), idempotencyKey: key(), ifMatch: `"${d.body.data.version}"` });
      expect([re.status, re.body.error?.code, re.body.data?.version, re.body.data?.currentVersion?.versionNo, re.body.data?.currentVersion?.scheduledFor]).toEqual([200, undefined, d.body.data.version + 1, 2, slot.toISOString()]);
      const stale = await c.send('PATCH', `${API}/notifications/requests/${id}`, { ...tm.ml[0], body: full(later), idempotencyKey: key(), ifMatch: `"${d.body.data.version}"` });
      expect([stale.status, stale.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
      // An approval for the superseded version is refused already when the step-up is issued (stale target version).
      t.redis.store.clear();
      const staleAsk = await c.send('POST', `${API}/governance/step-up`, { ...tm.ml[0], body: { operation: 'governance.request.NOTIFICATION_SEND', targetType: 'notification_request', targetId: id, targetVersion: d.body.data.version, payloadHash: sha256Hex(JSON.stringify({ reason: 'Ready for an independent decision.' })) } });
      expect([staleAsk.status, staleAsk.body.error?.code]).toEqual([409, 'RESOURCE_VERSION_STALE']);
      await approved(tm, 0, 2, 'NOTIFICATION_SEND', 'notification_request', id, re.body.data.version, `notifications/requests/${id}/approval-requests`);
      const vs = await t.prisma.notificationRequestVersion.findMany({ where: { requestId: id }, orderBy: { versionNo: 'asc' } });
      const r = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } });
      expect([vs.length, r.status, r.approvedVersionId, r.scheduledFor?.toISOString()]).toEqual([2, 'SCHEDULED', vs[1].id, slot.toISOString()]);
      // A second request for the later slot (still in the future by the database clock).
      const { id: future } = await sendApproved(tm, versionId, [i2.userId], { scheduledFor: later });
      // The worker evaluates due-ness with the database clock (UTC): the 23:30Z slot is due, the later one is not.
      const s = await runWorker();
      expect([s.requestsStarted, s.messagesCreated]).toEqual([1, 1]);
      expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: future } })).status).toBe('SCHEDULED');
      const g = await c.send('GET', `${API}/notifications/requests/${id}`, tm.ml[2]);
      expect([g.body.data.status, g.body.data.scheduledFor]).toEqual(['COMPLETED', slot.toISOString()]);
    } finally {
      t.clock.set(Date.now());
    }
  });

  it('NT-20 concurrent publication and rollback: two checkers approving at once execute exactly once; concurrent campaign publications are both refused (D-37); a failure after the outbox write rolls back every event, message and delivery', async () => {
    const tm = await team();
    const { versionId } = await approvedTemplate(tm);
    const i1 = await investor();
    // Concurrent approval decisions on one send request.
    const d = await draft(tm, versionId, [i1.userId]);
    const id = d.body.data.id as string;
    const ar = await makerRequest(tm.ml[0], tm.m[0], 'NOTIFICATION_SEND', 'notification_request', id, d.body.data.version, `notifications/requests/${id}/approval-requests`, { reason: 'Ready for an independent decision.' });
    expect(ar.status).toBe(202);
    const aid = ar.body.data.id as string;
    const apr = await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: aid } });
    const body = { reason: 'Checked against the request and its bindings.' };
    const tok1 = await stepUp(tm.ml[1], tm.m[1], 'governance.approve', 'admin_approval_request', aid, apr.version, body);
    const tok2 = await stepUp(tm.ml[2], tm.m[2], 'governance.approve', 'admin_approval_request', aid, apr.version, body);
    const both = await Promise.all([
      c.send('POST', `${API}/approvals/${aid}/approve`, { ...tm.ml[1], body, stepUp: tok1, idempotencyKey: key(), ifMatch: `"${apr.version}"` }),
      c.send('POST', `${API}/approvals/${aid}/approve`, { ...tm.ml[2], body, stepUp: tok2, idempotencyKey: key(), ifMatch: `"${apr.version}"` }),
    ]);
    expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id } })).status).toBe('SCHEDULED');
    expect(await t.prisma.notificationEvent.count({ where: { dedupeKey: `APPROVAL_DECIDED:${aid}` } })).toBe(1);
    expect((await runWorker()).messagesCreated).toBe(1);
    expect(await t.prisma.notificationMessage.count({ where: { requestId: id } })).toBe(1);
    // Concurrent campaign publications: both refused while D-37 is unresolved (flag requested on); nothing produced.
    const { versionId: mv } = await approvedTemplate(tm, 'MARKETING');
    const cb = { name: 'Synthetic awareness', objective: 'EDUCATION', templateVersionId: mv, purpose: 'Educational campaign for synthetic investors.', variables: VARS, audience: { kind: 'INVESTORS', userIds: [i1.userId] }, channels: ['IN_APP'], scheduledFor: null };
    const cr = await c.send('POST', `${API}/campaigns`, { ...tm.ml[0], body: cb, idempotencyKey: key() });
    const cid = cr.body.data.id as string;
    await approved(tm, 0, 1, 'CAMPAIGN_APPROVE', 'notification_request', cid, cr.body.data.version, `campaigns/${cid}/approval-requests`);
    const cv = (await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: cid } })).version;
    const pubs = await Promise.all([1, 2].map((k) => c.send('POST', `${API}/campaigns/${cid}/publish`, { ...tm.ml[k], body: {}, idempotencyKey: key(), ifMatch: `"${cv}"` })));
    expect(pubs.map((p) => [p.status, p.body.error?.context?.blockers])).toEqual([
      [422, ['MARKETING_DELIVERY_BLOCKED']],
      [422, ['MARKETING_DELIVERY_BLOCKED']],
    ]);
    expect((await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: cid } })).status).toBe('APPROVED');
    expect(await t.prisma.notificationMessage.count({ where: { requestId: cid } })).toBe(0);
    // Rollback: the staff "decided" notice template is approved so a decision writes outbox rows; a failure injected
    // AFTER those writes (inside the same decision transaction) must leave no event, message, delivery or state change.
    await approveTemplateVersion(tm, 'a7000000-0000-4000-8000-000000000002', 'a7000000-0000-4000-8001-000000000002');
    const d2 = await draft(tm, versionId, [i1.userId]);
    const id2 = d2.body.data.id as string;
    const ar2 = await makerRequest(tm.ml[0], tm.m[0], 'NOTIFICATION_SEND', 'notification_request', id2, d2.body.data.version, `notifications/requests/${id2}/approval-requests`, { reason: 'Ready for an independent decision.' });
    const aid2 = ar2.body.data.id as string;
    const outbox = t.app.get(NotificationOutboxService, { strict: false });
    const original = outbox.approvalDecided.bind(outbox);
    let wrote = 0;
    const spy = jest.spyOn(outbox, 'approvalDecided').mockImplementationOnce(async (tx, req, decision, now) => {
      await original(tx, req, decision, now);
      wrote = await tx.notificationMessage.count({ where: { dedupeKey: { startsWith: `evt:APPROVAL_DECIDED:${aid2}:` } } });
      throw new Error('injected failure after the outbox write');
    });
    try {
      const failed = await decide(tm.ml[1], tm.m[1], aid2);
      expect(failed.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(wrote).toBe(1);
    expect(await t.prisma.notificationEvent.count({ where: { dedupeKey: `APPROVAL_DECIDED:${aid2}` } })).toBe(0);
    expect(await t.prisma.notificationMessage.count({ where: { OR: [{ requestId: id2 }, { dedupeKey: { startsWith: `evt:APPROVAL_DECIDED:${aid2}` } }] } })).toBe(0);
    expect([(await t.prisma.adminApprovalRequest.findUniqueOrThrow({ where: { id: aid2 } })).status, (await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: id2 } })).status]).toEqual(['PENDING', 'DRAFT']);
    // The same decision then succeeds once, with exactly one event and one notice for the maker.
    expect((await decide(tm.ml[1], tm.m[1], aid2)).status).toBe(200);
    expect(await t.prisma.notificationEvent.count({ where: { dedupeKey: `APPROVAL_DECIDED:${aid2}` } })).toBe(1);
    expect(await t.prisma.notificationMessage.count({ where: { dedupeKey: `evt:APPROVAL_DECIDED:${aid2}:${tm.m[0].staffId}` } })).toBe(1);
  });
  /**
   * SF_INTEGRATION_SEED=1 only (skipped in every normal run). Adds a SYNTHETIC A7 data set to an EXISTING populated
   * loopback database WITHOUT cleaning anything (used by the A6/A7 upgrade rehearsal after migration 29, and for local
   * integration): approved settings, approved transactional + marketing templates, a completed manual notification with
   * IN_APP DELIVERED / READ and EMAIL ACCEPTED (fake SMTP), an approved campaign whose publication stays BLOCKED (D-37),
   * and staff approval notices. Every row goes through the real API, maker-checker, step-up and the worker role.
   */
  (SEED ? it : it.skip)('NT-SEED integration: synthetic A7 data set on top of existing data (SF_INTEGRATION_SEED=1 only; no cleanup)', async () => {
    const before = { users: await t.prisma.user.count(), approvals: await t.prisma.adminApprovalRequest.count() };
    const tm = await team();
    await settingsWithHost(tm);
    const tx = await approvedTemplate(tm, 'TRANSACTIONAL', true);
    const mk = await approvedTemplate(tm, 'MARKETING');
    const [i1, i2] = [await investor(), await investor()];
    await backfill();
    const { id } = await sendApproved(tm, tx.versionId, [i1.userId, i2.userId]);
    const s1 = await runWorker();
    expect(s1).toMatchObject({ requestsStarted: 1, messagesCreated: 2, requestsCompleted: 1, failed: 0, uncertain: 0 });
    const ib = await inboxGet(i1);
    expect([ib.status, ib.body.data.total]).toEqual([200, 1]);
    expect((await inboxRead(i1, ib.body.data.items[0].id as string)).status).toBe(200);
    const body = { name: 'Synthetic awareness (seed)', objective: 'EDUCATION', templateVersionId: mk.versionId, purpose: 'Educational campaign for synthetic investors.', variables: VARS, audience: { kind: 'INVESTORS', userIds: [i1.userId, i2.userId] }, channels: ['IN_APP'], scheduledFor: null };
    const cr = await c.send('POST', `${API}/campaigns`, { ...tm.ml[0], body, idempotencyKey: key() });
    expect(cr.status).toBe(201);
    const cid = cr.body.data.id as string;
    await approved(tm, 0, 1, 'CAMPAIGN_APPROVE', 'notification_request', cid, cr.body.data.version, `campaigns/${cid}/approval-requests`);
    const camp = await c.send('GET', `${API}/campaigns/${cid}`, tm.ml[2]);
    expect(camp.body.data.availableActions.publish.state).not.toBe('AVAILABLE');
    await runWorker(); // staff approval notices (events) and a second pass: the campaign is never dispatched
    expect(await t.prisma.notificationMessage.count({ where: { requestId: cid } })).toBe(0);
    const ds = await deliveriesOf(id);
    expect(ds.map((x) => `${x.channel}:${x.status}`).sort()).toEqual(['EMAIL:ACCEPTED', 'EMAIL:ACCEPTED', 'IN_APP:DELIVERED', 'IN_APP:READ']);
    expect(await t.prisma.user.count()).toBeGreaterThan(before.users); // added on top: nothing was cleaned
    // Worker-negative preconditions (ADMIN_A7_NEGATIVE.sql G02 / G10 / G11 must not SKIP on the integration data set): the same
    // states NT-11 builds — a RETRYING e-mail delivery, a CANCELLED request and a HELD request — through the real API and worker.
    const i3 = await investor();
    sink.plan.set(i3.email, { kind: 'TRANSIENT_FAILURE', code: 'SMTP_451' });
    const rr = await sendApproved(tm, tx.versionId, [i3.userId]);
    expect(await runWorker()).toMatchObject({ requestsCompleted: 1, retrying: 1 });
    const due = new Date(Math.max(Date.now(), t.clock.now().getTime()) + 2 * 86_400_000);
    due.setUTCSeconds(0, 0);
    const sc = await sendApproved(tm, tx.versionId, [i1.userId], { scheduledFor: due.toISOString() });
    const rs = await t.prisma.notificationRequest.findUniqueOrThrow({ where: { id: sc.id } });
    const cbody = { reason: 'Maintenance was postponed.' };
    const ctok = await stepUp(tm.ml[2], tm.m[2], 'notifications.request.cancel', 'notification_request', sc.id, rs.version, cbody);
    const cx = await c.send('POST', `${API}/notifications/requests/${sc.id}/cancel`, { ...tm.ml[2], body: cbody, stepUp: ctok, idempotencyKey: key(), ifMatch: `"${rs.version}"` });
    expect([cx.status, cx.body.data?.status]).toEqual([200, 'CANCELLED']);
    const hd = await sendApproved(tm, tx.versionId, [i1.userId, i2.userId]);
    await settingsWithHost(tm, { recipientCap: 1 });
    expect((await runWorker()).requestsHeld).toEqual([{ requestId: hd.id, reason: 'AUDIENCE_EXCEEDS_CAP' }]);
    await settingsWithHost(tm); // approved settings back to the default cap; the held request stays held (frozen limit)
    expect((await deliveriesOf(rr.id)).filter((x) => x.channel === 'EMAIL').map((x) => x.status)).toEqual(['RETRYING']);
    const counts = {
      templates: await t.prisma.notificationTemplate.count(), templateVersions: await t.prisma.notificationTemplateVersion.count(),
      requests: await t.prisma.notificationRequest.count(), messages: await t.prisma.notificationMessage.count(),
      deliveries: await t.prisma.notificationDelivery.count(), attempts: await t.prisma.notificationDeliveryAttempt.count(),
      events: await t.prisma.notificationEvent.count(), settingsVersions: await t.prisma.notificationSettingsVersion.count(),
      approvals: (await t.prisma.adminApprovalRequest.count()) - before.approvals,
    };
    console.log(`A7_SEED_OK ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')} run=${RUN}`);
  });
});

describe('Admin A7 runtime responses ≡ OpenAPI (NT-21)', () => {
  it('NT-21 every exercised A7 and investor-inbox response validates strictly against ADMIN_A6_A7_OPENAPI.json (envelope, error shape, every field documented); no-store on success and denial; all 32 A7 operations exercised with a documented 2xx (publish: its documented 422)', () => {
    const got = a6a7Results();
    if (got.length === 0) return; // run in isolation (-t): nothing exercised
    const bad = got.filter((v) => v.errors.length > 0);
    expect(bad.map((b) => `${b.op} ${b.status}: ${b.errors.slice(0, 4).join(' | ')}`)).toEqual([]);
    expect(got.filter((v) => !v.noStore && !v.unknownRoute).map((v) => `${v.op} ${v.status}`)).toEqual([]);
    const a7Ops = documentedA6A7Ops((p) => p.startsWith('/admin/notifications') || p.startsWith('/admin/campaigns') || p.startsWith('/me/notifications'));
    expect(a7Ops).toHaveLength(32);
    const ok = new Set(got.filter((v) => v.status >= 200 && v.status < 300).map((v) => v.op));
    const publish = 'POST /admin/campaigns/{campaignId}/publish';
    expect(a7Ops.filter((o) => o !== publish && !ok.has(o))).toEqual([]);
    expect(got.some((v) => v.op === publish && v.status === 422)).toBe(true);
    const cov: Record<string, number[]> = {};
    for (const v of got) cov[v.op] = [...new Set([...(cov[v.op] ?? []), v.status])].sort();
    console.log(`A7_OPENAPI_COVERAGE ${JSON.stringify(cov)}`);
  });
});
