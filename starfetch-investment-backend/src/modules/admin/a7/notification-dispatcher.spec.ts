import { PrismaClient } from '@prisma/client';
import { parseA7Config } from './a7-config';
import { A7MailTransport, A7OutgoingMail } from './a7-mail-transport';
import { SmtpOutcome } from './a7-rules';
import { DEFAULT_SETTINGS } from './a7.constants';
import { NotificationDispatcher } from './notification-dispatcher';

/**
 * Closeout P2 — isolated tests of the policy-blocked marketing path (D-37). Marketing can never reach this point in a
 * real configuration (parseA7Config forces marketingDelivery=false and the database refuses GRANTED consent), so the
 * dispatcher's own consent / denial decision at send time is exercised here against an in-memory database double — not
 * through any production bypass. Covers: blocked whatever the consent says while the gate is off; with the gate forced
 * on in isolation, consent is re-read at the moment of sending and a withdrawal (or no consent) suppresses the send.
 */
type Row = Record<string, unknown>;

function fakeDb(state: { consent: Row[]; fenceRows?: number }) {
  const queryRaw = jest.fn(async (strings: TemplateStringsArray) => {
    const sql = strings.join('?');
    if (sql.includes('marketing_consent_events')) return state.consent;
    if (sql.includes('FROM "users"')) return [{ email: 'consent@synthetic.test', verified: true, role: 'INVESTOR', deactivated: false }];
    throw new Error(`unexpected query: ${sql}`);
  });
  return {
    queryRaw,
    db: {
      notificationMessage: {
        findUniqueOrThrow: async () => ({ id: 'm1', recipientKind: 'INVESTOR', recipientUserId: '11111111-1111-4111-8111-111111111111', requestId: 'r1', category: 'MARKETING', templateVersionId: 'tv1', contentHash: 'h1', variables: {} }),
      },
      notificationRequest: { findUniqueOrThrow: async () => ({ status: 'DISPATCHING' }) },
      notificationTemplateVersion: { findUniqueOrThrow: async () => ({ channels: ['IN_APP', 'EMAIL'], subject: 'Learn more', bodyText: 'Educational content.', contentHash: 'h1', ctaUrl: null }) },
      $queryRaw: queryRaw,
      $executeRaw: jest.fn(async () => state.fenceRows ?? 1),
    } as unknown as PrismaClient,
  };
}

class RecordingSmtp implements A7MailTransport {
  sent: A7OutgoingMail[] = [];
  async send(m: A7OutgoingMail): Promise<SmtpOutcome> {
    this.sent.push(m);
    return { kind: 'ACCEPTED' };
  }
  close(): void {}
}

const claimed = { id: 'd1', messageId: 'm1', generation: 1, attemptCount: 1, leaseToken: '22222222-2222-4222-8222-222222222222', emailMessageId: '<d1.1@starfetch.example>' };
const opts = (marketingDelivery: boolean) => ({
  batchSize: 1,
  leaseSeconds: 120,
  fanoutPageSize: 10,
  timeBudgetMs: 60_000,
  concurrency: 1,
  maxBatches: 1,
  emailEnabled: true,
  marketingDelivery,
  messageIdDomain: 'starfetch.example',
  workerRunId: 'unit',
  sendTimeoutMs: 1_000,
});
type Attempt = (c: typeof claimed, s: typeof DEFAULT_SETTINGS, remaining: () => number) => Promise<unknown>;
const attemptOf = (d: NotificationDispatcher) => (d as unknown as { attempt: Attempt }).attempt.bind(d);

describe('NotificationDispatcher — marketing consent at dispatch (isolated, D-37)', () => {
  it('every real configuration keeps the marketing gate off, even with MARKETING_DELIVERY_ENABLED=approved-v1', () => {
    for (const v of ['approved-v1', 'true', '1', undefined]) {
      expect(parseA7Config({ MARKETING_DELIVERY_ENABLED: v, ADMIN_NOTIFICATIONS_ENABLED: 'approved-v1', ADMIN_CAMPAIGNS_ENABLED: 'approved-v1' }).marketingDelivery).toBe(false);
    }
  });

  it('gate off: suppressed as MARKETING_DELIVERY_BLOCKED even with GRANTED consent; consent is not even read; nothing sent', async () => {
    const { db, queryRaw } = fakeDb({ consent: [{ status: 'GRANTED' }] });
    const smtp = new RecordingSmtp();
    const out = await attemptOf(new NotificationDispatcher(db, smtp, opts(false)))(claimed, DEFAULT_SETTINGS, () => 60_000);
    expect(out).toEqual({ status: 'SUPPRESSED', reason: 'MARKETING_DELIVERY_BLOCKED' });
    expect(smtp.sent).toHaveLength(0);
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['withdrawn after the claim', [{ status: 'WITHDRAWN' }]],
    ['never granted', []],
  ])('gate forced on in isolation: consent %s → MARKETING_CONSENT_MISSING, nothing sent', async (_label, consent) => {
    const { db } = fakeDb({ consent });
    const smtp = new RecordingSmtp();
    const out = await attemptOf(new NotificationDispatcher(db, smtp, opts(true)))(claimed, DEFAULT_SETTINGS, () => 60_000);
    expect(out).toEqual({ status: 'SUPPRESSED', reason: 'MARKETING_CONSENT_MISSING' });
    expect(smtp.sent).toHaveLength(0);
  });

  it('gate forced on in isolation: consent is re-read at send time — granted at fan-out, withdrawn before the hand-over → suppressed', async () => {
    const state = { consent: [{ status: 'GRANTED' }] as Row[] };
    const { db, queryRaw } = fakeDb(state);
    const smtp = new RecordingSmtp();
    const attempt = attemptOf(new NotificationDispatcher(db, smtp, opts(true)));
    state.consent = [{ status: 'WITHDRAWN' }];
    expect(await attempt(claimed, DEFAULT_SETTINGS, () => 60_000)).toEqual({ status: 'SUPPRESSED', reason: 'MARKETING_CONSENT_MISSING' });
    expect(queryRaw.mock.calls.some((c) => (c[0] as TemplateStringsArray).join('?').includes('marketing_consent_events'))).toBe(true);
    expect(smtp.sent).toHaveLength(0);
  });

  it('gate forced on in isolation with GRANTED consent: the send still passes the pre-send fence (a lost lease sends nothing)', async () => {
    const lost = fakeDb({ consent: [{ status: 'GRANTED' }], fenceRows: 0 });
    (lost.db as unknown as { $queryRaw: jest.Mock }).$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?');
      if (sql.includes('marketing_consent_events')) return [{ status: 'GRANTED' }];
      if (sql.includes('FROM "users"')) return [{ email: 'consent@synthetic.test', verified: true, role: 'INVESTOR', deactivated: false }];
      return [{ mine: false, expired: true, cancelled: false }];
    });
    const smtp = new RecordingSmtp();
    expect(await attemptOf(new NotificationDispatcher(lost.db, smtp, opts(true)))(claimed, DEFAULT_SETTINGS, () => 60_000)).toBe('LEASE_LOST');
    expect(smtp.sent).toHaveLength(0);
    const ok = fakeDb({ consent: [{ status: 'GRANTED' }] });
    const smtp2 = new RecordingSmtp();
    expect(await attemptOf(new NotificationDispatcher(ok.db, smtp2, opts(true)))(claimed, DEFAULT_SETTINGS, () => 60_000)).toEqual({ status: 'ACCEPTED' });
    expect(smtp2.sent.map((m) => m.to)).toEqual(['consent@synthetic.test']);
  });
});
