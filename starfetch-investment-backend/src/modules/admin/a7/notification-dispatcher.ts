import { Prisma, PrismaClient } from '@prisma/client';
import { countAudience, audiencePage } from './a7-audience';
import { A7MailTransport } from './a7-mail-transport';
import { backoffSeconds, parseAudience, renderEmailHtml, renderText, SmtpOutcome, storedSettings } from './a7-rules';
import { A7_LIMITS, DEFAULT_SETTINGS, NotificationSettingsV1 } from './a7.constants';

/**
 * Phase A7 — the bounded notification dispatcher (run by the `notifications-dispatch` worker command, connected as the
 * dedicated `starfetch_notification_worker` database role; never by the API process).
 *
 * One run, within a time budget:
 *   1. lease recovery — a SENDING delivery whose lease expired (the worker died or hung after the attempt row was written,
 *      possibly after handing the mail to the relay) becomes UNCERTAIN. It is NEVER retried automatically.
 *   2. start — due SCHEDULED manual notifications become DISPATCHING. The effective recipient cap at that moment is
 *      frozen on the request (`fanoutRecipientLimit`). An audience already over the cap is HELD (persisted hold reason,
 *      reported, never advanced again; staff can cancel and raise a new request).
 *   3. fan-out — each DISPATCHING, unheld request is resolved in durable keyset pages (cursor = last user id, committed
 *      with the page). Before a page is written, `recipientCount + new recipients` is checked against the LOWER of the
 *      frozen limit and the current settings cap: a page that would cross it is not written at all and the request is
 *      HELD (AUDIENCE_EXCEEDS_CAP / RECIPIENT_CAP_REDUCED) — the audience is never silently widened or truncated, and
 *      what was already created stays tracked (count, cursor, messages). The database refuses a count above the limit
 *      (CHECK) and any cursor / count regression or any progress on a held request (worker guard).
 *   4. claim + send, just in time — deliveries are claimed in slices of `concurrency` (FOR UPDATE SKIP LOCKED, attempt row
 *      written in the same transaction, COMMIT before any I/O), only while the run budget still covers one full send
 *      plus the finishing write. Immediately before each SMTP hand-over a fenced statement renews the lease and proves
 *      the delivery is still ours, still SENDING, unexpired and its request not cancelled; otherwise nothing is sent.
 *      The hand-over itself is bounded by a hard wall-clock limit (`sendTimeoutMs`, below the lease) — a timeout is
 *      UNCERTAIN. No database transaction is held open across SMTP.
 *   5. finish — the relay's reply is recorded with a lease-fenced update (status = 'SENDING' AND leaseToken = mine):
 *      ACCEPTED (explicit relay acceptance of the intended recipient; never DELIVERED), RETRYING with back-off, FAILED,
 *      UNCERTAIN (outcome unknown — never retried automatically), SUPPRESSED (ineligible at send time).
 * This is at-most-once per attempt with an auditable trail, NOT exactly-once external delivery: an UNCERTAIN attempt may
 * or may not have reached the relay.
 *
 * The admin code never sets a transaction isolation level (K-12): the row locks and the database guards carry the
 * concurrency guarantees. Timestamps come from the database clock.
 */

export interface DispatchOptions {
  batchSize: number;
  leaseSeconds: number;
  fanoutPageSize: number;
  timeBudgetMs: number;
  concurrency: number;
  maxBatches: number;
  /** E-mail channel effective for this run (NOTIFICATION_EMAIL_ENABLED=approved-v1 and SMTP configured). */
  emailEnabled: boolean;
  /** Effective marketing gate (always false while D-37 is unresolved). */
  marketingDelivery: boolean;
  messageIdDomain: string;
  workerRunId: string;
  /** Hard wall-clock ceiling of one SMTP hand-over (ms); must leave margin below the lease. */
  sendTimeoutMs: number;
  /** Set when the process was asked to stop (SIGTERM / SIGINT): nothing new is claimed or started. */
  signal?: AbortSignal;
  /** Time kept for the fenced finishing write after a send (ms; default FINISH_MARGIN_MS). */
  finishMarginMs?: number;
}

/** Time kept for the fenced finishing write after a send (ms). */
export const FINISH_MARGIN_MS = 5_000;

export interface DispatchSummary {
  workerRunId: string;
  leasesExpiredToUncertain: number;
  requestsStarted: number;
  requestsHeld: Array<{ requestId: string; reason: string }>;
  fanoutPages: number;
  messagesCreated: number;
  requestsCompleted: number;
  claimed: number;
  accepted: number;
  retrying: number;
  failed: number;
  uncertain: number;
  suppressed: number;
  leaseLost: number;
  notSent: number;
  emailWaiting: number;
  stoppedBy: 'NO_WORK' | 'TIME_BUDGET' | 'MAX_BATCHES' | 'STOP_REQUESTED';
}

type Claimed = { id: string; messageId: string; generation: number; attemptCount: number; leaseToken: string; emailMessageId: string };
type Outcome =
  | { status: 'ACCEPTED' }
  | { status: 'RETRYING'; code: string; delaySeconds: number }
  | { status: 'FAILED'; code: string }
  | { status: 'UNCERTAIN'; code: string }
  | { status: 'SUPPRESSED'; reason: string };

export const DEFAULT_DISPATCH_OPTIONS = {
  batchSize: A7_LIMITS.claimBatchMax,
  leaseSeconds: A7_LIMITS.leaseSeconds,
  fanoutPageSize: A7_LIMITS.fanoutPageSize,
  timeBudgetMs: A7_LIMITS.defaultWorkerBudgetMs,
  concurrency: 4,
  maxBatches: 20,
  sendTimeoutMs: 20_000,
} as const;

export class NotificationDispatcher {
  constructor(
    private readonly db: PrismaClient,
    private readonly transport: A7MailTransport | null,
    private readonly o: DispatchOptions,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.margin = o.finishMarginMs ?? FINISH_MARGIN_MS;
    if (!(o.sendTimeoutMs >= 100) || !(this.margin >= 50) || o.leaseSeconds * 1000 < o.sendTimeoutMs + 2 * this.margin) {
      throw new Error('The lease must cover one bounded SMTP hand-over plus the finishing write (leaseSeconds * 1000 >= sendTimeoutMs + 2 * finishMarginMs).');
    }
  }

  private readonly margin: number;

  private async settings(): Promise<NotificationSettingsV1> {
    const s = await this.db.notificationSettingsVersion.findFirst({ orderBy: { versionNo: 'desc' }, select: { settings: true } });
    return s ? storedSettings(s.settings) : DEFAULT_SETTINGS;
  }

  async run(): Promise<DispatchSummary> {
    const started = this.now();
    const sum: DispatchSummary = {
      workerRunId: this.o.workerRunId,
      leasesExpiredToUncertain: 0,
      requestsStarted: 0,
      requestsHeld: [],
      fanoutPages: 0,
      messagesCreated: 0,
      requestsCompleted: 0,
      claimed: 0,
      accepted: 0,
      retrying: 0,
      failed: 0,
      uncertain: 0,
      suppressed: 0,
      leaseLost: 0,
      notSent: 0,
      emailWaiting: 0,
      stoppedBy: 'NO_WORK',
    };
    const remaining = () => this.o.timeBudgetMs - (this.now() - started);
    const stopRequested = () => this.o.signal?.aborted === true;
    // A send may start only while the run can still wait for it to finish and record the outcome.
    const canStartSend = () => remaining() >= this.o.sendTimeoutMs + this.margin;
    const settings = await this.settings();
    sum.leasesExpiredToUncertain = await this.recoverExpiredLeases();
    if (!stopRequested()) await this.startDueRequests(settings, sum);
    outer: for (let batch = 0; ; batch++) {
      if (stopRequested()) {
        sum.stoppedBy = 'STOP_REQUESTED';
        break;
      }
      if (batch >= this.o.maxBatches) {
        sum.stoppedBy = 'MAX_BATCHES';
        break;
      }
      if (remaining() < this.margin) {
        sum.stoppedBy = 'TIME_BUDGET';
        break;
      }
      const pages = await this.fanoutOnePage(sum);
      let claimedThisBatch = 0;
      if (this.o.emailEnabled && this.transport) {
        // Just-in-time claims: one concurrency slice at a time, each with a fresh lease, never a claimed backlog.
        while (claimedThisBatch < this.o.batchSize) {
          if (stopRequested()) {
            sum.stoppedBy = 'STOP_REQUESTED';
            break outer;
          }
          if (!canStartSend()) {
            sum.stoppedBy = 'TIME_BUDGET';
            break outer;
          }
          const slice = await this.claim(Math.min(this.o.concurrency, this.o.batchSize - claimedThisBatch));
          if (slice.length === 0) break;
          claimedThisBatch += slice.length;
          sum.claimed += slice.length;
          await Promise.all(slice.map((c) => this.process(c, settings, sum, remaining)));
        }
      }
      if (pages === 0 && claimedThisBatch === 0) break;
    }
    if (!this.o.emailEnabled || !this.transport) {
      const rows = await this.db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*)::bigint AS n FROM "notification_deliveries" WHERE "channel" = 'EMAIL' AND "status" IN ('QUEUED', 'RETRYING')`;
      sum.emailWaiting = Number(rows[0]?.n ?? 0n);
    }
    return sum;
  }

  /** SENDING past its lease → UNCERTAIN (+ its open attempt). Bounded; SKIP LOCKED so a live finisher is never blocked. */
  async recoverExpiredLeases(): Promise<number> {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ id: string; lt: string }>>`
        WITH x AS (
          SELECT "id", "leaseToken" FROM "notification_deliveries"
           WHERE "status" = 'SENDING' AND "leaseExpiresAt" < now()
           ORDER BY "leaseExpiresAt", "id" LIMIT ${this.o.batchSize} FOR UPDATE SKIP LOCKED)
        UPDATE "notification_deliveries" d
           SET "status" = 'UNCERTAIN', "leaseToken" = NULL, "leaseExpiresAt" = NULL, "nextAttemptAt" = NULL,
               "lastErrorCode" = 'LEASE_EXPIRED', "updatedAt" = now()
          FROM x WHERE d."id" = x."id"
        RETURNING d."id"::text AS id, x."leaseToken"::text AS lt`;
      for (const r of rows) {
        await tx.$executeRaw`
          UPDATE "notification_delivery_attempts" SET "finishedAt" = now(), "outcome" = 'UNCERTAIN', "errorCode" = 'LEASE_EXPIRED'
           WHERE "deliveryId" = ${r.id}::uuid AND "leaseToken" = ${r.lt}::uuid AND "outcome" IS NULL`;
      }
      return rows.length;
    });
  }

  /**
   * Due SCHEDULED manual notifications → DISPATCHING with the effective cap frozen as `fanoutRecipientLimit`. An audience
   * over the cap is HELD (persisted; never re-evaluated or widened by later runs).
   */
  private async startDueRequests(settings: NotificationSettingsV1, sum: DispatchSummary): Promise<void> {
    const kinds = this.o.marketingDelivery ? ['MANUAL', 'CAMPAIGN'] : ['MANUAL'];
    await this.db.$transaction(async (tx) => {
      const due = await tx.$queryRaw<Array<{ id: string; approvedVersionId: string | null }>>`
        SELECT "id"::text AS id, "approvedVersionId"::text AS "approvedVersionId" FROM "notification_requests"
         WHERE "status" = 'SCHEDULED' AND "fanoutHoldReason" IS NULL AND "kind" IN (${Prisma.join(kinds)})
           AND ("scheduledFor" IS NULL OR "scheduledFor" <= now())
         ORDER BY "scheduledFor" NULLS FIRST, "id" LIMIT 10 FOR UPDATE SKIP LOCKED`;
      for (const r of due) {
        const rv = r.approvedVersionId ? await tx.notificationRequestVersion.findUnique({ where: { id: r.approvedVersionId }, select: { audience: true } }) : null;
        const n = rv ? await countAudience(tx, parseAudience(rv.audience)) : 0;
        const reason = !rv ? 'REQUEST_VERSION_MISSING' : n > settings.recipientCap ? 'AUDIENCE_EXCEEDS_CAP' : null;
        if (reason) {
          await tx.$executeRaw`
            UPDATE "notification_requests" SET "fanoutHoldReason" = ${reason}, "fanoutHeldAt" = now(), "updatedAt" = now()
             WHERE "id" = ${r.id}::uuid AND "status" = 'SCHEDULED' AND "fanoutHoldReason" IS NULL`;
          sum.requestsHeld.push({ requestId: r.id, reason });
          continue;
        }
        await tx.$executeRaw`
          UPDATE "notification_requests"
             SET "status" = 'DISPATCHING', "fanoutStartedAt" = now(), "recipientCount" = 0, "fanoutRecipientLimit" = ${settings.recipientCap}::int, "updatedAt" = now()
           WHERE "id" = ${r.id}::uuid AND "status" = 'SCHEDULED' AND "fanoutHoldReason" IS NULL`;
        sum.requestsStarted += 1;
      }
    });
  }

  /** One durable fan-out page of one DISPATCHING request. Returns 1 if a page was processed, 0 if none was available. */
  private async fanoutOnePage(sum: DispatchSummary): Promise<number> {
    const kinds = this.o.marketingDelivery ? ['MANUAL', 'CAMPAIGN'] : ['MANUAL'];
    return this.db.$transaction(async (tx) => {
      const [rq] = await tx.$queryRaw<Array<{ id: string; kind: string; approvedVersionId: string; fanoutCursor: string | null; recipientCount: number | null; fanoutRecipientLimit: number | null }>>`
        SELECT "id"::text AS id, "kind", "approvedVersionId"::text AS "approvedVersionId", "fanoutCursor"::text AS "fanoutCursor", "recipientCount", "fanoutRecipientLimit"
          FROM "notification_requests" WHERE "status" = 'DISPATCHING' AND "fanoutHoldReason" IS NULL AND "kind" IN (${Prisma.join(kinds)})
         ORDER BY "fanoutStartedAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED`;
      if (!rq) return 0;
      // The cap in force NOW (a settings change during dispatch can only lower the bound, never raise it).
      const [cur] = await tx.$queryRaw<Array<{ settings: unknown }>>`
        SELECT "settings" FROM "notification_settings_versions" ORDER BY "versionNo" DESC LIMIT 1`;
      const currentCap = (cur ? storedSettings(cur.settings) : DEFAULT_SETTINGS).recipientCap;
      const frozen = rq.fanoutRecipientLimit ?? currentCap;
      const limit = Math.min(frozen, currentCap);
      const already = rq.recipientCount ?? 0;
      const rv = await tx.notificationRequestVersion.findUniqueOrThrow({ where: { id: rq.approvedVersionId } });
      const page = await audiencePage(tx, parseAudience(rv.audience), rq.fanoutCursor, this.o.fanoutPageSize);
      let ids = page;
      if (rq.kind === 'CAMPAIGN' && ids.length) {
        const granted = await tx.$queryRaw<Array<{ userId: string }>>`
          SELECT x."userId"::text AS "userId" FROM (
            SELECT DISTINCT ON (c."userId") c."userId", c."status" FROM "marketing_consent_events" c
             WHERE c."userId" IN (${Prisma.join(ids.map((i) => Prisma.sql`${i}::uuid`))}) ORDER BY c."userId", c."createdAt" DESC, c."id" DESC) x
           WHERE x."status" = 'GRANTED'`;
        const ok = new Set(granted.map((g) => g.userId));
        ids = ids.filter((i) => ok.has(i));
      }
      // Recipients of this page that would be NEW (a redone page after a crash finds its own earlier rows by dedupe key).
      let fresh = ids;
      if (ids.length) {
        const existing = await tx.$queryRaw<Array<{ uid: string }>>`
          SELECT "recipientUserId"::text AS uid FROM "notification_messages"
           WHERE "dedupeKey" IN (${Prisma.join(ids.map((uid) => `req:${rq.id}:${uid}`))})`;
        const seen = new Set(existing.map((e) => e.uid));
        fresh = ids.filter((i) => !seen.has(i));
      }
      if (already + fresh.length > limit) {
        // Do not write a partial page: hold the request with everything created so far intact and tracked.
        const reason = currentCap < frozen ? 'RECIPIENT_CAP_REDUCED' : 'AUDIENCE_EXCEEDS_CAP';
        await tx.$executeRaw`
          UPDATE "notification_requests" SET "fanoutHoldReason" = ${reason}, "fanoutHeldAt" = now(), "updatedAt" = now()
           WHERE "id" = ${rq.id}::uuid AND "status" = 'DISPATCHING' AND "fanoutHoldReason" IS NULL`;
        sum.requestsHeld.push({ requestId: rq.id, reason });
        return 1;
      }
      let created = 0;
      if (ids.length) {
        const tv = await tx.notificationTemplateVersion.findUniqueOrThrow({ where: { id: rv.templateVersionId }, select: { templateId: true } });
        const t = await tx.notificationTemplate.findUniqueOrThrow({ where: { id: tv.templateId }, select: { category: true } });
        const vars = JSON.stringify(rv.variables ?? {});
        const values = ids.map(
          (uid) =>
            Prisma.sql`(gen_random_uuid(), ${rq.id}::uuid, ${rv.id}::uuid, 'INVESTOR', ${uid}::uuid, ${t.category}, ${rv.templateVersionId}::uuid, ${rv.contentHash}, ${vars}::jsonb, ${`req:${rq.id}:${uid}`})`,
        );
        const inserted = await tx.$queryRaw<Array<{ id: string; uid: string }>>`
          INSERT INTO "notification_messages" ("id", "requestId", "requestVersionId", "recipientKind", "recipientUserId", "category", "templateVersionId", "contentHash", "variables", "dedupeKey")
          VALUES ${Prisma.join(values)}
          ON CONFLICT ("dedupeKey") DO NOTHING
          RETURNING "id"::text AS id, "recipientUserId"::text AS uid`;
        created = inserted.length;
        if (inserted.length) {
          const wantInApp = rv.channels.includes('IN_APP');
          const wantEmail = rv.channels.includes('EMAIL');
          const emails = wantEmail
            ? new Map(
                (
                  await tx.$queryRaw<Array<{ id: string; ok: boolean }>>`
                    SELECT "id"::text AS id, ("email" IS NOT NULL AND "emailVerifiedAt" IS NOT NULL) AS ok FROM "users"
                     WHERE "id" IN (${Prisma.join(inserted.map((m) => Prisma.sql`${m.uid}::uuid`))})`
                ).map((u) => [u.id, u.ok]),
              )
            : new Map<string, boolean>();
          const rows: Prisma.Sql[] = [];
          for (const m of inserted) {
            if (wantInApp) rows.push(Prisma.sql`(gen_random_uuid(), ${m.id}::uuid, 'IN_APP', 'DELIVERED', NULL, NULL, now())`);
            if (wantEmail) {
              const reason = !this.o.emailEnabled ? 'EMAIL_CHANNEL_UNAVAILABLE' : emails.get(m.uid) ? null : 'EMAIL_NOT_VERIFIED';
              rows.push(
                reason
                  ? Prisma.sql`(gen_random_uuid(), ${m.id}::uuid, 'EMAIL', 'SUPPRESSED', NULL, ${reason}, NULL)`
                  : Prisma.sql`(gen_random_uuid(), ${m.id}::uuid, 'EMAIL', 'QUEUED', now(), NULL, NULL)`,
              );
            }
          }
          if (rows.length) {
            await tx.$executeRaw`
              INSERT INTO "notification_deliveries" ("id", "messageId", "channel", "status", "nextAttemptAt", "suppressionReason", "deliveredAt")
              VALUES ${Prisma.join(rows)}`;
          }
        }
      }
      const done = page.length < this.o.fanoutPageSize;
      const cursor = page.length ? page[page.length - 1] : rq.fanoutCursor;
      await tx.$executeRaw`
        UPDATE "notification_requests"
           SET "fanoutCursor" = ${cursor}::uuid, "recipientCount" = COALESCE("recipientCount", 0) + ${created}::int,
               "status" = ${done ? 'COMPLETED' : 'DISPATCHING'}, "fanoutCompletedAt" = ${done ? Prisma.sql`now()` : Prisma.sql`NULL`}, "updatedAt" = now()
         WHERE "id" = ${rq.id}::uuid AND "status" = 'DISPATCHING'`;
      sum.fanoutPages += 1;
      sum.messagesCreated += created;
      if (done) sum.requestsCompleted += 1;
      return 1;
    });
  }

  /** Claims due e-mail deliveries and writes their attempt rows; commits before any I/O. */
  async claim(limit: number = this.o.batchSize): Promise<Claimed[]> {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Claimed[]>`
        WITH c AS (
          SELECT "id" FROM "notification_deliveries"
           WHERE "status" IN ('QUEUED', 'RETRYING') AND "channel" = 'EMAIL' AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= now())
           ORDER BY "nextAttemptAt" NULLS FIRST, "id" LIMIT ${Math.max(1, Math.min(limit, this.o.batchSize))} FOR UPDATE SKIP LOCKED)
        UPDATE "notification_deliveries" d
           SET "status" = 'SENDING', "attemptCount" = d."attemptCount" + 1, "leaseToken" = gen_random_uuid(),
               "leaseExpiresAt" = now() + make_interval(secs => ${this.o.leaseSeconds}::int), "nextAttemptAt" = NULL,
               "emailMessageId" = COALESCE(d."emailMessageId", '<' || d."id"::text || '.' || d."generation"::text || '@' || ${this.o.messageIdDomain} || '>'),
               "updatedAt" = now()
          FROM c WHERE d."id" = c."id"
        RETURNING d."id"::text AS id, d."messageId"::text AS "messageId", d."generation", d."attemptCount", d."leaseToken"::text AS "leaseToken", d."emailMessageId"`;
      for (const r of rows) {
        await tx.$executeRaw`
          INSERT INTO "notification_delivery_attempts" ("id", "deliveryId", "attemptNo", "leaseToken", "workerRunId", "startedAt")
          VALUES (gen_random_uuid(), ${r.id}::uuid, ${r.attemptCount}::int, ${r.leaseToken}::uuid, ${this.o.workerRunId}, now())`;
      }
      return rows;
    });
  }

  /** Re-checks eligibility, renders, fences, sends and records the fenced outcome of one claimed delivery. */
  private async process(c: Claimed, settings: NotificationSettingsV1, sum: DispatchSummary, remaining: () => number): Promise<void> {
    let outcome: Outcome | 'LEASE_LOST';
    try {
      outcome = await this.attempt(c, settings, remaining);
    } catch {
      // A local failure before or around the hand-over (rendering, a read) — the mail may or may not have left: uncertain.
      outcome = { status: 'UNCERTAIN', code: 'WORKER_ERROR' };
    }
    if (outcome === 'LEASE_LOST') {
      sum.leaseLost += 1;
      return;
    }
    const ok = await this.finish(c, outcome);
    if (!ok) {
      sum.leaseLost += 1;
      return;
    }
    if ('code' in outcome && outcome.code.startsWith('NOT_SENT_')) sum.notSent += 1;
    if (outcome.status === 'ACCEPTED') sum.accepted += 1;
    else if (outcome.status === 'RETRYING') sum.retrying += 1;
    else if (outcome.status === 'FAILED') sum.failed += 1;
    else if (outcome.status === 'UNCERTAIN') sum.uncertain += 1;
    else sum.suppressed += 1;
  }

  /** "Not sent" — provably nothing was handed over, so this attempt may be retried within the attempt budget. */
  private notSent(c: Claimed, settings: NotificationSettingsV1, code: string): Outcome {
    return c.attemptCount >= settings.emailRetry.maxAttempts ? { status: 'FAILED', code: 'ATTEMPTS_EXHAUSTED' } : { status: 'RETRYING', code, delaySeconds: 30 };
  }

  /**
   * The pre-send fence: renews the lease ONLY if the delivery is still ours (same token), still SENDING, its lease has
   * not expired and its request has not been cancelled. Returns why not otherwise. Runs as its own short statement —
   * no transaction is left open across the SMTP hand-over.
   */
  async fenceBeforeSend(c: Claimed): Promise<'OK' | 'LEASE_LOST' | 'LEASE_EXPIRED' | 'REQUEST_CANCELLED'> {
    const n = await this.db.$executeRaw`
      UPDATE "notification_deliveries" d SET "leaseExpiresAt" = now() + make_interval(secs => ${this.o.leaseSeconds}::int), "updatedAt" = now()
       WHERE d."id" = ${c.id}::uuid AND d."status" = 'SENDING' AND d."leaseToken" = ${c.leaseToken}::uuid AND d."leaseExpiresAt" > now()
         AND NOT EXISTS (SELECT 1 FROM "notification_messages" m JOIN "notification_requests" r ON r."id" = m."requestId"
                          WHERE m."id" = d."messageId" AND r."status" = 'CANCELLED')`;
    if (n === 1) return 'OK';
    const [row] = await this.db.$queryRaw<Array<{ mine: boolean; expired: boolean; cancelled: boolean }>>`
      SELECT (d."status" = 'SENDING' AND d."leaseToken" = ${c.leaseToken}::uuid) AS mine, (d."leaseExpiresAt" IS NULL OR d."leaseExpiresAt" <= now()) AS expired,
             EXISTS (SELECT 1 FROM "notification_messages" m JOIN "notification_requests" r ON r."id" = m."requestId" WHERE m."id" = d."messageId" AND r."status" = 'CANCELLED') AS cancelled
        FROM "notification_deliveries" d WHERE d."id" = ${c.id}::uuid`;
    if (!row?.mine) return 'LEASE_LOST';
    if (row.cancelled) return 'REQUEST_CANCELLED';
    return 'LEASE_EXPIRED';
  }

  /** One bounded hand-over: the transport's own timeouts plus a hard wall-clock ceiling (timeout = UNCERTAIN). */
  private async boundedSend(mail: Parameters<A7MailTransport['send']>[0]): Promise<SmtpOutcome> {
    let timer: NodeJS.Timeout | undefined;
    const ceiling = new Promise<SmtpOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: 'UNCERTAIN', code: 'SMTP_TIMEOUT' }), this.o.sendTimeoutMs);
    });
    try {
      return await Promise.race([this.transport!.send(mail), ceiling]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async attempt(c: Claimed, settings: NotificationSettingsV1, remaining: () => number): Promise<Outcome | 'LEASE_LOST'> {
    const m = await this.db.notificationMessage.findUniqueOrThrow({ where: { id: c.messageId } });
    if (m.recipientKind !== 'INVESTOR' || !m.recipientUserId) return { status: 'SUPPRESSED', reason: 'STAFF_EMAIL_UNSUPPORTED' };
    if (m.requestId) {
      const r = await this.db.notificationRequest.findUniqueOrThrow({ where: { id: m.requestId }, select: { status: true } });
      if (r.status === 'CANCELLED') return { status: 'SUPPRESSED', reason: 'REQUEST_CANCELLED' };
    }
    if (m.category === 'MARKETING') {
      if (!this.o.marketingDelivery) return { status: 'SUPPRESSED', reason: 'MARKETING_DELIVERY_BLOCKED' };
      const [last] = await this.db.$queryRaw<Array<{ status: string }>>`
        SELECT "status" FROM "marketing_consent_events" WHERE "userId" = ${m.recipientUserId}::uuid ORDER BY "createdAt" DESC, "id" DESC LIMIT 1`;
      if (last?.status !== 'GRANTED') return { status: 'SUPPRESSED', reason: 'MARKETING_CONSENT_MISSING' };
    }
    const [u] = await this.db.$queryRaw<Array<{ email: string | null; verified: boolean; role: string; deactivated: boolean }>>`
      SELECT u."email", (u."emailVerifiedAt" IS NOT NULL) AS verified, u."role"::text AS role,
             EXISTS (SELECT 1 FROM "investor_deactivations" d WHERE d."userId" = u."id") AS deactivated
        FROM "users" u WHERE u."id" = ${m.recipientUserId}::uuid`;
    if (!u || u.role !== 'INVESTOR' || u.deactivated) return { status: 'SUPPRESSED', reason: 'RECIPIENT_INELIGIBLE' };
    if (!u.email || !u.verified) return { status: 'SUPPRESSED', reason: 'EMAIL_NOT_VERIFIED' };
    const tv = await this.db.notificationTemplateVersion.findUniqueOrThrow({ where: { id: m.templateVersionId } });
    if (!tv.channels.includes('EMAIL') || !tv.subject || !tv.bodyText || tv.contentHash !== m.contentHash) return { status: 'SUPPRESSED', reason: 'TEMPLATE_CHANNEL_UNAVAILABLE' };
    const vars = (m.variables ?? {}) as Record<string, unknown>;
    let cta: string | null = tv.ctaUrl;
    if (cta) {
      try {
        if (!settings.allowedLinkHosts.includes(new URL(cta).hostname.toLowerCase())) cta = null;
      } catch {
        cta = null;
      }
    }
    const text = renderText(tv.bodyText, vars) + (cta ? `\n\n${cta}` : '');
    const mail = { to: u.email, subject: renderText(tv.subject, vars), text, html: renderEmailHtml(tv.bodyText, vars, cta), messageId: c.emailMessageId };
    // Nothing is handed over unless the run can still wait for the reply and record it.
    if (remaining() < this.o.sendTimeoutMs + this.margin) return this.notSent(c, settings, 'NOT_SENT_TIME_BUDGET');
    const fence = await this.fenceBeforeSend(c);
    if (fence === 'LEASE_LOST') return 'LEASE_LOST';
    if (fence === 'REQUEST_CANCELLED') return { status: 'SUPPRESSED', reason: 'REQUEST_CANCELLED' };
    if (fence === 'LEASE_EXPIRED') return this.notSent(c, settings, 'NOT_SENT_LEASE_EXPIRED');
    const res = await this.boundedSend(mail);
    switch (res.kind) {
      case 'ACCEPTED':
        return { status: 'ACCEPTED' };
      case 'TRANSIENT_FAILURE':
        return c.attemptCount >= settings.emailRetry.maxAttempts
          ? { status: 'FAILED', code: 'ATTEMPTS_EXHAUSTED' }
          : { status: 'RETRYING', code: res.code, delaySeconds: backoffSeconds(c.attemptCount, settings.emailRetry.baseDelaySeconds) };
      case 'PERMANENT_FAILURE':
        return { status: 'FAILED', code: res.code };
      default:
        return { status: 'UNCERTAIN', code: res.code };
    }
  }

  /** Lease-fenced outcome. false = the lease was lost (expired and recovered as UNCERTAIN) — nothing is overwritten. */
  async finish(c: Claimed, o: Outcome): Promise<boolean> {
    const attemptOutcome = o.status === 'ACCEPTED' ? 'ACCEPTED' : o.status === 'RETRYING' ? 'TRANSIENT_FAILURE' : o.status === 'FAILED' ? (o.code === 'ATTEMPTS_EXHAUSTED' ? 'TRANSIENT_FAILURE' : 'PERMANENT_FAILURE') : o.status;
    const code = 'code' in o ? o.code : null;
    return this.db.$transaction(async (tx) => {
      const set =
        o.status === 'ACCEPTED'
          ? Prisma.sql`"status" = 'ACCEPTED', "acceptedAt" = now(), "lastErrorCode" = NULL`
          : o.status === 'RETRYING'
            ? Prisma.sql`"status" = 'RETRYING', "nextAttemptAt" = now() + make_interval(secs => ${o.delaySeconds}::int), "lastErrorCode" = ${o.code}`
            : o.status === 'FAILED'
              ? Prisma.sql`"status" = 'FAILED', "failedAt" = now(), "lastErrorCode" = ${o.code}`
              : o.status === 'UNCERTAIN'
                ? Prisma.sql`"status" = 'UNCERTAIN', "lastErrorCode" = ${o.code}`
                : Prisma.sql`"status" = 'SUPPRESSED', "suppressionReason" = ${o.reason}`;
      const n = await tx.$executeRaw`
        UPDATE "notification_deliveries" SET ${set}, "leaseToken" = NULL, "leaseExpiresAt" = NULL, "updatedAt" = now()
         WHERE "id" = ${c.id}::uuid AND "status" = 'SENDING' AND "leaseToken" = ${c.leaseToken}::uuid`;
      if (n === 0) return false;
      await tx.$executeRaw`
        UPDATE "notification_delivery_attempts" SET "finishedAt" = now(), "outcome" = ${attemptOutcome}, "errorCode" = ${code}
         WHERE "deliveryId" = ${c.id}::uuid AND "attemptNo" = ${c.attemptCount}::int AND "leaseToken" = ${c.leaseToken}::uuid AND "outcome" IS NULL`;
      return true;
    });
  }
}
