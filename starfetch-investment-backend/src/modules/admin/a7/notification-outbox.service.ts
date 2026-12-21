import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { PermissionResolver } from '../rbac/permission.resolver';
import { eventClaims, Tx } from './a7-common';
import { storedSettings } from './a7-rules';
import { A7_LIMITS, ACTION_EVENTS, EVENT_TYPES, EventType } from './a7.constants';

type ApprovalRow = Prisma.AdminApprovalRequestGetPayload<object>;

/** Exact minor-unit formatting (ISO 4217 exponent; the supported ledger currencies all use 2). */
export function formatAmount(minorUnits: bigint, currency: string): string {
  const exp = ['JPY', 'KRW'].includes(currency) ? 0 : 2;
  const neg = minorUnits < 0n;
  const abs = neg ? -minorUnits : minorUnits;
  const base = 10n ** BigInt(exp);
  const major = (abs / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = exp ? `.${(abs % base).toString().padStart(exp, '0')}` : '';
  return `${currency} ${neg ? '-' : ''}${major}${frac}`;
}

/** Human label of an approval action (no target data, no PII). */
export function actionLabel(action: string): string {
  const s = action.toLowerCase().replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

interface Recipients {
  kind: 'INVESTOR' | 'STAFF';
  ids: string[];
}

/**
 * Phase A7 — the transactional notification outbox producer.
 *
 * Every method runs INSIDE the transaction that commits the domain fact (approval created / decided and executed,
 * statement imported) and is a no-op (zero queries) unless NOTIFICATION_EVENTS_ENABLED=approved-v1. Events are therefore
 * never produced retroactively: enabling the flag creates no backlog. An event is recorded once per source (UNIQUE
 * dedupe key) with a frozen recipient list resolved in the same transaction; each recipient gets one message (UNIQUE
 * `evt:<event>:<recipient>`) rendered later from the APPROVED template version + variables (never stored HTML), an
 * in-app delivery that is DELIVERED at once, and — investors only, when the e-mail channel and settings allow — one
 * QUEUED e-mail delivery for the dispatcher. Without an approved active template the event is still recorded (evidence),
 * with no messages. Authentication and KYC mail are NOT produced here (they keep their existing mailers: no duplicates).
 */
@Injectable()
export class NotificationOutboxService {
  constructor(
    private readonly config: AdminConfigService,
    private readonly evidence: AuthzEvidenceService,
    private readonly resolver: PermissionResolver,
  ) {}

  get enabled(): boolean {
    return this.config.notificationEventsEnabled;
  }

  /** A2: an approval request was created → eligible independent checkers (staff inbox). */
  async approvalRequested(tx: Tx, req: ApprovalRow, now: Date): Promise<void> {
    if (!this.enabled) return;
    const ids = await this.eligibleCheckers(tx, req.checkerPermission, [req.makerStaffId].filter((x): x is string => !!x));
    await this.record(tx, {
      eventType: 'APPROVAL_REQUESTED',
      sourceType: 'admin_approval_request',
      sourceId: req.id,
      approvalRequestId: req.id,
      dedupeKey: `APPROVAL_REQUESTED:${req.id}`,
      data: { actionLabel: actionLabel(req.action), approvalRequestId: req.id },
      recipients: { kind: 'STAFF', ids },
      now,
    });
  }

  /** A2: an approval request was approved (and executed) or rejected → the maker; plus the investor event of the fact. */
  async approvalDecided(tx: Tx, req: ApprovalRow, decision: 'APPROVED' | 'REJECTED', now: Date): Promise<void> {
    if (!this.enabled) return;
    if (req.makerStaffId) {
      await this.record(tx, {
        eventType: 'APPROVAL_DECIDED',
        sourceType: 'admin_approval_request',
        sourceId: req.id,
        approvalRequestId: req.id,
        dedupeKey: `APPROVAL_DECIDED:${req.id}`,
        data: { actionLabel: actionLabel(req.action), decision: decision === 'APPROVED' ? 'approved' : 'rejected', approvalRequestId: req.id },
        recipients: { kind: 'STAFF', ids: [req.makerStaffId] },
        now,
      });
    }
    if (decision === 'APPROVED') await this.domainEvent(tx, req, now);
  }

  /** A5: a statement import with lines needing review → finance.reconcile holders (staff only; never investors). */
  async statementImported(tx: Tx, s: { id: string; statementReference: string; exceptionCount: number; importedByStaffId: string }, now: Date): Promise<void> {
    if (!this.enabled || s.exceptionCount <= 0) return;
    const ids = await this.eligibleCheckers(tx, 'finance.reconcile', []);
    await this.record(tx, {
      eventType: 'RECONCILIATION_EXCEPTIONS',
      sourceType: 'bank_statement',
      sourceId: s.id,
      approvalRequestId: null,
      dedupeKey: `RECONCILIATION_EXCEPTIONS:${s.id}`,
      data: { statementReference: s.statementReference, exceptionCount: String(s.exceptionCount) },
      recipients: { kind: 'STAFF', ids },
      now,
    });
  }

  /**
   * Phase A8: a staff support response committed in this transaction → the ticket's investor (deduplicated per message).
   * Returns what happened: NOT_PRODUCED (events off), TEMPLATE_NOT_APPROVED (no approved SUPPORT_REPLY template — the
   * event row records `undeliverable`), or QUEUED (in-app delivered; e-mail queued when enabled).
   */
  async supportReplied(tx: Tx, msg: { id: string }, ticket: { reference: string; investorUserId: string }, now: Date): Promise<'QUEUED' | 'NOT_PRODUCED' | 'TEMPLATE_NOT_APPROVED'> {
    if (!this.enabled) return 'NOT_PRODUCED';
    await this.record(tx, {
      eventType: 'SUPPORT_REPLY',
      sourceType: 'support_message',
      sourceId: msg.id,
      approvalRequestId: null,
      dedupeKey: `SUPPORT_REPLY:${msg.id}`,
      data: { reference: ticket.reference },
      recipients: { kind: 'INVESTOR', ids: [ticket.investorUserId] },
      now,
    });
    const ev = await tx.notificationEvent.findUnique({ where: { dedupeKey: `SUPPORT_REPLY:${msg.id}` }, select: { recipientCount: true } });
    return ev && ev.recipientCount > 0 ? 'QUEUED' : 'TEMPLATE_NOT_APPROVED';
  }

  // ── Domain events (A3 / A4 / A5 facts committed by the approval being executed) ─────────────────────────────

  private async domainEvent(tx: Tx, req: ApprovalRow, now: Date): Promise<void> {
    let type: EventType | undefined = ACTION_EVENTS[req.action];
    let accountId: string | null = null;
    let reference: string | null = null;
    let amount: { code: string; direction: 'CREDIT' | 'DEBIT' } | null = null;
    switch (req.action) {
      case 'ACCOUNT_ACTIVATE':
      case 'ACCOUNT_SUSPEND':
      case 'ACCOUNT_CLOSE':
      case 'BANK_DETAILS_CHANGE':
        accountId = req.targetId;
        break;
      case 'INVESTMENT_BOOK':
      case 'INVESTMENT_REDEMPTION':
      case 'INVESTMENT_ROLLOVER': {
        const i = await tx.investment.findUnique({ where: { id: req.targetId }, select: { investmentAccountId: true, investmentReference: true } });
        if (!i) return;
        accountId = i.investmentAccountId;
        reference = i.investmentReference;
        amount = req.action === 'INVESTMENT_BOOK' ? { code: '2020', direction: 'CREDIT' } : req.action === 'INVESTMENT_REDEMPTION' ? { code: '2010', direction: 'CREDIT' } : null;
        break;
      }
      case 'MATURITY_SETTLEMENT': {
        const m = await tx.investmentMaturity.findUnique({ where: { id: req.targetId }, select: { investmentId: true, investmentAccountId: true, status: true } });
        if (!m) return;
        const i = await tx.investment.findUnique({ where: { id: m.investmentId }, select: { investmentReference: true } });
        accountId = m.investmentAccountId;
        reference = i?.investmentReference ?? null;
        amount = { code: '2010', direction: 'CREDIT' };
        break;
      }
      case 'INTEREST_PAYMENT_SETTLEMENT': {
        const p = await tx.investmentInterestPeriod.findUnique({ where: { id: req.targetId }, select: { investmentId: true, investmentAccountId: true } });
        if (!p) return;
        const i = await tx.investment.findUnique({ where: { id: p.investmentId }, select: { investmentReference: true } });
        accountId = p.investmentAccountId;
        reference = i?.investmentReference ?? null;
        amount = { code: '2010', direction: 'CREDIT' };
        break;
      }
      case 'TRANSACTION_SETTLE': {
        const t = await tx.financialTransaction.findUnique({ where: { id: req.targetId }, select: { investmentAccountId: true, transactionReference: true, type: true, status: true } });
        if (!t) return;
        type = t.type === 'DEPOSIT' ? 'DEPOSIT_POSTED' : t.type === 'WITHDRAWAL' ? 'WITHDRAWAL_PAID' : undefined;
        accountId = t.investmentAccountId;
        reference = t.transactionReference;
        amount = t.type === 'DEPOSIT' ? { code: '2010', direction: 'CREDIT' } : { code: '2010', direction: 'DEBIT' };
        break;
      }
      default:
        return;
    }
    if (!type || !accountId) return;
    const acct = await tx.investmentAccount.findUnique({ where: { id: accountId }, select: { accountReference: true, currency: true } });
    if (!acct) return;
    const data: Record<string, string> = { accountReference: acct.accountReference };
    if (reference) data.reference = reference;
    if (amount) {
      // The amount is read back from the journal this approval POSTED for this account (no journal → no money fact → no event).
      const rows = await tx.$queryRaw<Array<{ total: bigint | null; currency: string | null; n: bigint }>>`
        SELECT sum(e."amountMinor")::bigint AS total, min(e."currency") AS currency, count(*)::bigint AS n
          FROM "ledger_entries" e JOIN "ledger_journals" j ON j."id" = e."journalId"
         WHERE j."approvalRequestId" = ${req.id}::uuid AND j."reversalOfJournalId" IS NULL
           AND e."investmentAccountId" = ${accountId}::uuid AND e."ledgerAccountCode" = ${amount.code} AND e."direction" = ${amount.direction}`;
      const r = rows[0];
      if (!r || Number(r.n) === 0 || r.total === null || r.total <= 0n) return;
      data.amount = formatAmount(r.total, r.currency ?? acct.currency);
    }
    const ids = await this.accountRecipients(tx, accountId);
    await this.record(tx, {
      eventType: type,
      sourceType: 'admin_approval_request',
      sourceId: req.id,
      approvalRequestId: req.id,
      dedupeKey: `${type}:${req.id}`,
      data,
      recipients: { kind: 'INVESTOR', ids },
      now,
    });
  }

  // ── Recipients ──────────────────────────────────────────────────────────

  /** ACTIVE staff, not under recovery review, with an active MFA factor and the permission; excluding `exclude`. Bounded. */
  private async eligibleCheckers(tx: Tx, permission: string, exclude: string[]): Promise<string[]> {
    const candidates = await tx.staffAccount.findMany({
      where: { id: { notIn: exclude }, status: 'ACTIVE', recoveryReviewRequiredAt: null, mfaFactors: { some: { status: 'ACTIVE' } } },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: 500,
    });
    const out: string[] = [];
    for (const c of candidates) {
      if (out.length >= A7_LIMITS.eventRecipientsMax) break;
      if ((await this.resolver.resolve(c.id, tx as never)).permissions.includes(permission)) out.push(c.id);
    }
    return out;
  }

  /** The individual owner or the joint members of an account (role INVESTOR, not deactivated). Corporate: none. */
  private async accountRecipients(tx: Tx, accountId: string): Promise<string[]> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT DISTINCT u."id"::text AS id FROM "investment_accounts" a
        LEFT JOIN "joint_account_members" m ON a."ownerKind" = 'JOINT' AND m."jointAccountId" = a."ownerJointAccountId"
        JOIN "users" u ON u."id" = CASE WHEN a."ownerKind" = 'INDIVIDUAL' THEN a."ownerUserId" ELSE m."userId" END
       WHERE a."id" = ${accountId}::uuid AND u."role" = 'INVESTOR'
         AND NOT EXISTS (SELECT 1 FROM "investor_deactivations" d WHERE d."userId" = u."id")
       ORDER BY 1 LIMIT ${A7_LIMITS.eventRecipientsMax}`;
    return rows.map((r) => r.id);
  }

  // ── Recording ───────────────────────────────────────────────────────────

  private async record(
    tx: Tx,
    e: { eventType: EventType; sourceType: string; sourceId: string; approvalRequestId: string | null; dedupeKey: string; data: Record<string, string>; recipients: Recipients; now: Date },
  ): Promise<void> {
    const audience = EVENT_TYPES[e.eventType].audience;
    if (audience !== e.recipients.kind) throw new Error(`event ${e.eventType} audience mismatch`);
    // Idempotent per source: a second production of the same fact is ignored (the UNIQUE key would refuse it anyway).
    const dup = await tx.notificationEvent.findUnique({ where: { dedupeKey: e.dedupeKey }, select: { id: true } });
    if (dup) return;
    const tpl = await tx.notificationTemplate.findFirst({ where: { eventType: e.eventType, status: 'ACTIVE', activeVersionId: { not: null } }, select: { activeVersionId: true, category: true } });
    const tv = tpl?.activeVersionId
      ? await tx.notificationTemplateVersion.findFirst({ where: { id: tpl.activeVersionId, status: 'APPROVED' }, select: { id: true, contentHash: true, channels: true } })
      : null;
    const recipients = tv ? e.recipients.ids : [];
    const id = randomUUID();
    const occurredAt = new Date(Math.floor(e.now.getTime()));
    const values = {
      eventType: e.eventType,
      sourceType: e.sourceType,
      sourceId: e.sourceId,
      audience,
      approvalRequestId: e.approvalRequestId,
      dedupeKey: e.dedupeKey,
      data: { ...e.data, ...(tv ? {} : { undeliverable: 'TEMPLATE_NOT_APPROVED' }) },
      recipientCount: recipients.length,
      occurredAt,
    };
    const extra: Record<string, string> = e.approvalRequestId ? { approval: e.approvalRequestId } : { source: `${e.sourceType}:${e.sourceId}` };
    await tx.notificationEvent.create({ data: { id, ...values, authzEvidence: this.evidence.seal('notification_events', 'I', id, eventClaims(values), extra) } });
    if (!tv || !tpl || recipients.length === 0) return;
    let email = false;
    if (audience === 'INVESTOR' && tv.channels.includes('EMAIL') && this.config.a7.email) {
      const s = await tx.notificationSettingsVersion.findFirst({ orderBy: { versionNo: 'desc' }, select: { settings: true } });
      email = storedSettings(s?.settings ?? null).eventEmailEnabled && s !== null;
    }
    const variables = Object.fromEntries(Object.entries(e.data).filter(([k]) => k !== 'approvalRequestId'));
    for (const rid of recipients) {
      const mid = randomUUID();
      await tx.notificationMessage.create({
        data: {
          id: mid,
          eventId: id,
          recipientKind: audience,
          recipientUserId: audience === 'INVESTOR' ? rid : null,
          recipientStaffId: audience === 'STAFF' ? rid : null,
          category: tpl.category,
          templateVersionId: tv.id,
          contentHash: tv.contentHash,
          variables,
          dedupeKey: `evt:${e.dedupeKey}:${rid}`,
        },
      });
      await tx.notificationDelivery.create({ data: { id: randomUUID(), messageId: mid, channel: 'IN_APP', status: 'DELIVERED', deliveredAt: occurredAt } });
      if (email) await tx.notificationDelivery.create({ data: { id: randomUUID(), messageId: mid, channel: 'EMAIL', status: 'QUEUED', nextAttemptAt: occurredAt } });
    }
  }
}
