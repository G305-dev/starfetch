import { Injectable, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { AdminConfigService } from '../config/admin-config.service';
import { governanceUnavailable } from '../core/admin-errors';
import { ReferenceDigestKey, referenceKeyCheckValue } from './a4a5-config';
import { ApprovalService, ApprovalTargetHandler } from '../governance/approval.service';
import { isSuperAdminSingleActorRequest, SUPER_ADMIN_AUTHORIZATION_MODE } from '../governance/super-admin-authority';
import {
  addDays,
  blocked,
  isoDate,
  calculationPolicyBlockers,
  newReference,
  newTermCalculationBlockers,
  policyBlockers,
  sha256,
  syntheticReturn,
  taxBlockers,
  Tx,
  UUID_RE,
  utcDate,
  whtPolicyStatus,
} from './a4a5-common';
import { InterestError, interestMinor, maturityFigures, PeriodFigures, periodFigures, periodSchedule, redemptionFigures, RedemptionFigures, resolveWht, rolloverFigures, RolloverFigures, policyDims, roundingOf, WhtResolution } from './a4a5-interest';
import {
  accountEligibility,
  interestPeriodClaims,
  InterestPeriodValues,
  investmentClaims,
  InvestmentRow,
  journalClaims,
  JournalValues,
  maturityClaims,
  positionOf,
  productClaims,
  reconClaims,
  redemptionClaims,
  RedemptionValues,
  reservationClaims,
  rolloverClaims,
  RolloverValues,
  sameTerms,
  settlementClaims,
  termBlockers,
  termClaims,
  termPolicyBlockers,
  termsFromPayload,
  transactionClaims,
  verifiedBank,
} from './a4a5-rules';
import {
  A4A5_THREE_PERSON_ACTIONS,
  MONEY_FLOW_VERIFY_PERMISSION,
  MONEY_FLOW_VERIFY_STEP_UP,
  A4A5_APPROVAL_ACTION_NAMES,
  A4A5_APPROVAL_ACTIONS,
  A4A5ApprovalAction,
  ADJUSTMENT_ALLOWED_ACCOUNTS,
  Blocker,
  BLOCKERS,
  FUNDING_RELEASE_REASONS,
  isA4A5Action,
  RECONCILIATION_RESOLUTIONS,
  REVERSAL_REASONS,
  ROLLOVER_OPTIONS,
  SETTLEMENT_FAILURE_ACCOUNT_NOT_TRANSACTABLE,
  SETTLEMENT_FAILURE_CODES,
  SUPPORTED_CURRENCIES,
  WHT_CANCEL_REASONS,
  WHT_CORRECTION_REASONS,
  WHT_FAILURE_CODES,
} from './a4a5.constants';
import { EMPTY_RELEASE_STATE, loadReleaseState, ReleaseState } from './a4a5-release-policy';
import { whtBatchClaims, WhtBatchValues, whtBatchValuesOf, whtReleaseValue } from './wht';

type RequestRow = Prisma.AdminApprovalRequestGetPayload<object>;
type Actor = { staffId: string; sessionId: string; requestId?: string };
type Payload = Record<string, unknown>;
type Feature = 'A4' | 'A4_A5' | 'A5';

export interface EntryLine {
  account: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: bigint;
  investmentAccountId: string | null;
  investmentId: string | null;
}

/**
 * Canonical entries digest — byte-identical to the database's a4a5_entries_digest() / a4a5_adjustment_lines_digest():
 * SHA-256 over "lineNo|code|direction|amount|investmentAccountId|investmentId" lines (lineNo = 1..n), joined by "\n".
 */
export function entriesDigest(lines: EntryLine[]): string {
  const canon = lines.map((l, i) => [i + 1, l.account, l.direction, l.amount.toString(), l.investmentAccountId ?? '', l.investmentId ?? ''].join('|')).join('\n');
  return createHash('sha256').update(canon, 'utf8').digest('hex');
}

/**
 * The reference-digest key registry (CC-17). Every key id ever used is registered in ledger_reference_keys with its key
 * check value; each must still be in the configured keyring with the same secret. The current key is registered on first
 * use. Returns the blockers (REFERENCE_KEY_ROTATED when a registered key is missing or changed, or no key is configured).
 */
export async function referenceKeyBlockers(db: Tx, keyring: readonly ReferenceDigestKey[]): Promise<Blocker[]> {
  if (keyring.length === 0) return [BLOCKERS.REFERENCE_KEY_ROTATED];
  const current = keyring[0];
  await db.$executeRaw`INSERT INTO "ledger_reference_keys" ("keyId", "checkValue") VALUES (${current.keyId}, ${referenceKeyCheckValue(current)}) ON CONFLICT ("keyId") DO NOTHING`;
  const registered = await db.$queryRaw<Array<{ keyId: string; checkValue: string }>>`SELECT "keyId", "checkValue" FROM "ledger_reference_keys"`;
  for (const r of registered) {
    const k = keyring.find((x) => x.keyId === r.keyId);
    if (!k || referenceKeyCheckValue(k) !== r.checkValue) return [BLOCKERS.REFERENCE_KEY_ROTATED];
  }
  return [];
}

/** The journal lines a settlement / reversal / booking / maturity / adjustment will post (also shown as journalLines). */
export function journalLinesPreview(lines: EntryLine[]) {
  return lines.map((l) => ({ ledgerAccountCode: l.account, direction: l.direction, amountMinor: l.amount.toString() }));
}

export function depositOrWithdrawalLines(type: string, amount: bigint, accountId: string): EntryLine[] {
  return type === 'DEPOSIT'
    ? [
        { account: '1010', direction: 'DEBIT', amount, investmentAccountId: null, investmentId: null },
        { account: '2010', direction: 'CREDIT', amount, investmentAccountId: accountId, investmentId: null },
      ]
    : [
        { account: '2010', direction: 'DEBIT', amount, investmentAccountId: accountId, investmentId: null },
        { account: '1010', direction: 'CREDIT', amount, investmentAccountId: null, investmentId: null },
      ];
}

export function bookingLines(i: Pick<InvestmentRow, 'id' | 'investmentAccountId' | 'requestedAmountMinor'>): EntryLine[] {
  const p = BigInt(i.requestedAmountMinor);
  return [
    { account: '2010', direction: 'DEBIT', amount: p, investmentAccountId: i.investmentAccountId, investmentId: i.id },
    { account: '2020', direction: 'CREDIT', amount: p, investmentAccountId: i.investmentAccountId, investmentId: i.id },
  ];
}

/** MATURITY_SETTLED: DR 2020 principal, DR 5010 interest, CR 2310 tax, CR 2010 principal + interest − tax (zero lines omitted). */
export function maturityLines(investmentId: string, accountId: string, principal: bigint, ret: bigint, tax = 0n): EntryLine[] {
  const out: EntryLine[] = [{ account: '2020', direction: 'DEBIT', amount: principal, investmentAccountId: accountId, investmentId }];
  if (ret > 0n) out.push({ account: '5010', direction: 'DEBIT', amount: ret, investmentAccountId: null, investmentId });
  if (tax > 0n) out.push({ account: '2310', direction: 'CREDIT', amount: tax, investmentAccountId: null, investmentId });
  out.push({ account: '2010', direction: 'CREDIT', amount: principal + ret - tax, investmentAccountId: accountId, investmentId });
  return out;
}

/** REDEMPTION_SETTLED: DR 2020 principal, DR 5010 interest / CR 4010 penalty, CR 2310 tax, CR 2010 net (zero lines omitted). */
export function redemptionLines(investmentId: string, accountId: string, f: Pick<RedemptionFigures, 'principalMinor' | 'grossInterestMinor' | 'penaltyMinor' | 'taxWithheldMinor' | 'netPayableMinor'>): EntryLine[] {
  const out: EntryLine[] = [{ account: '2020', direction: 'DEBIT', amount: f.principalMinor, investmentAccountId: accountId, investmentId }];
  if (f.grossInterestMinor > 0n) out.push({ account: '5010', direction: 'DEBIT', amount: f.grossInterestMinor, investmentAccountId: null, investmentId });
  if (f.penaltyMinor > 0n) out.push({ account: '4010', direction: 'CREDIT', amount: f.penaltyMinor, investmentAccountId: null, investmentId });
  if (f.taxWithheldMinor > 0n) out.push({ account: '2310', direction: 'CREDIT', amount: f.taxWithheldMinor, investmentAccountId: null, investmentId });
  out.push({ account: '2010', direction: 'CREDIT', amount: f.netPayableMinor, investmentAccountId: accountId, investmentId });
  return out;
}

/** ROLLOVER_SETTLED: DR 2020 source principal, DR 5010 interest / CR 2310 tax, CR 2020 new principal (new investment), CR 2010 cash. */
export function rolloverLines(sourceId: string, newId: string, accountId: string, f: Pick<RolloverFigures, 'principalMinor' | 'grossInterestMinor' | 'taxWithheldMinor' | 'newPrincipalMinor' | 'cashCreditMinor'>): EntryLine[] {
  const out: EntryLine[] = [{ account: '2020', direction: 'DEBIT', amount: f.principalMinor, investmentAccountId: accountId, investmentId: sourceId }];
  if (f.grossInterestMinor > 0n) out.push({ account: '5010', direction: 'DEBIT', amount: f.grossInterestMinor, investmentAccountId: null, investmentId: sourceId });
  if (f.taxWithheldMinor > 0n) out.push({ account: '2310', direction: 'CREDIT', amount: f.taxWithheldMinor, investmentAccountId: null, investmentId: sourceId });
  out.push({ account: '2020', direction: 'CREDIT', amount: f.newPrincipalMinor, investmentAccountId: accountId, investmentId: newId });
  if (f.cashCreditMinor > 0n) out.push({ account: '2010', direction: 'CREDIT', amount: f.cashCreditMinor, investmentAccountId: accountId, investmentId: sourceId });
  return out;
}

/** Canonical quote hash: SHA-256 over the sorted key=value lines of the quote (every value a string or null). */
export function quoteHashOf(kind: 'REDEMPTION' | 'ROLLOVER', fields: Record<string, string | number | boolean | null>): string {
  const canon = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k] === null ? '~' : String(fields[k])}`)
    .join('\n');
  return sha256(`a4a5-${kind.toLowerCase()}-quote-v1\n${canon}`);
}

export interface RedemptionQuote {
  investmentId: string;
  investmentReference: string;
  investmentVersion: number;
  maturityId: string;
  maturityVersion: number;
  currency: string;
  redemptionType: 'FULL' | 'PARTIAL';
  valueDate: string;
  startDate: string;
  maturityDate: string;
  daysElapsed: number;
  annualRateBps: number;
  calculationPolicyCode: string;
  /** 0.5.0 display of the policy's dimensions (derived from calculationPolicyCode, so not part of the quote hash). */
  dayCountConvention: string;
  roundingMode: string;
  productTermVersionId: string;
  termContentHash: string;
  principalMinor: string;
  outstandingBeforeMinor: string;
  outstandingAfterMinor: string;
  accruedInterestMinor: string;
  penaltyBps: number;
  penaltyMinor: string;
  whtPolicyCode: string | null;
  whtPolicyStatus: string | null;
  whtRateBps: number | null;
  whtBase: string | null;
  taxableInterestMinor: string | null;
  taxWithheldMinor: string | null;
  netInterestMinor: string | null;
  netPayableMinor: string | null;
  remainingExpectedReturnMinor: string | null;
  quoteHash: string | null;
}

export interface RolloverQuote {
  investmentId: string;
  investmentReference: string;
  investmentVersion: number;
  maturityId: string;
  currency: string;
  dueDate: string;
  valueDate: string;
  rolloverOptions: string[];
  option: string | null;
  sourcePrincipalMinor: string;
  grossInterestMinor: string | null;
  whtPolicyCode: string | null;
  whtPolicyStatus: string | null;
  whtRateBps: number | null;
  taxableInterestMinor: string | null;
  taxWithheldMinor: string | null;
  netInterestMinor: string | null;
  newPrincipalMinor: string | null;
  cashCreditMinor: string | null;
  periodicInterestPaidMinor: string;
  periodicTaxPaidMinor: string;
  remainingInterestMinor: string | null;
  remainingTaxMinor: string | null;
  rolloverPrincipalMinor: string | null;
  target: {
    productTermVersionId: string;
    productId: string;
    termVersion: number;
    contentHash: string;
    annualRateBps: number | null;
    tenorDays: number | null;
    calculationPolicyCode: string | null;
    newStartDate: string;
    newMaturityDate: string | null;
    newExpectedReturnMinor: string | null;
  } | null;
  quoteHash: string | null;
}

interface RedemptionContext {
  blockers: Blocker[];
  quote: RedemptionQuote | null;
  figures: RedemptionFigures | null;
  wht: WhtResolution | null;
}
interface RolloverContext {
  blockers: Blocker[];
  quote: RolloverQuote | null;
  figures: RolloverFigures | null;
  wht: WhtResolution | null;
}

/** Digests of the same reference under the PREVIOUS keys (stored in the request payload at request time; CC-17). */
export function priorDigests(p: Record<string, unknown>): Array<{ keyId: string; digest: string }> {
  const v = p.priorReferenceDigests;
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is { keyId: string; digest: string } => !!x && typeof x === 'object' && typeof (x as Record<string, unknown>).keyId === 'string' && typeof (x as Record<string, unknown>).digest === 'string')
    .map((x) => ({ keyId: x.keyId, digest: x.digest }));
}

const isoDay = (d: Date): string => d.toISOString().slice(0, 10);
/** True for a known calculation policy code (unknown / null codes are reported by calculationPolicyBlockers). */
const knownPolicy = (code: string | null): code is string => {
  if (code === null) return false;
  try {
    roundingOf(code);
    return true;
  } catch {
    return false;
  }
};

/** Interim-period length in months of an interest payment frequency (AT_MATURITY / unsupported → none). */
const FREQUENCY_MONTHS: Record<string, number> = { MONTHLY: 1, QUARTERLY: 3 };

/**
 * Life-time interest of a term on `principal` over [start, maturity) under its calculation policy (DEC-2 #1). Legacy rows
 * without a code keep the 0.4.0 rule (floor, ACT/365 on tenorDays) — identical to SIMPLE_ACT365_FLOOR_V1.
 */
export function termInterest(code: string | null, principal: bigint, rateBps: number, tenorDays: number, start: Date, maturity: Date): bigint {
  return code === null ? syntheticReturn(principal, rateBps, tenorDays) : interestMinor(code, principal, rateBps, start, maturity);
}

/** INTEREST_PAYMENT_SETTLED: DR 5010 period gross interest, CR 2310 period tax, CR 2010 net to investor cash (zero lines omitted). */
export function interestPaymentLines(investmentId: string, accountId: string, gross: bigint, tax: bigint): EntryLine[] {
  const out: EntryLine[] = [{ account: '5010', direction: 'DEBIT', amount: gross, investmentAccountId: null, investmentId }];
  if (tax > 0n) out.push({ account: '2310', direction: 'CREDIT', amount: tax, investmentAccountId: null, investmentId });
  out.push({ account: '2010', direction: 'CREDIT', amount: gross - tax, investmentAccountId: accountId, investmentId });
  return out;
}

export interface InterestPeriodQuote {
  periodId: string;
  investmentId: string;
  sequence: number;
  periodStart: string;
  periodEnd: string;
  calculationPolicyCode: string;
  principalMinor: string;
  cumulativeGrossMinor: string;
  priorGrossMinor: string;
  grossInterestMinor: string;
  whtPolicyCode: string;
  whtRateBps: number;
  taxWithheldMinor: string;
  netInterestMinor: string;
}
/** The amounts an INTEREST_PAYMENT_SETTLEMENT request binds (payload) and the approval re-derives (QUOTE_CHANGED otherwise). */
export const INTEREST_PERIOD_BOUND_FIELDS = ['principalMinor', 'grossInterestMinor', 'taxWithheldMinor', 'netInterestMinor', 'periodEnd'] as const;

const TARGET_TABLE: Record<string, string> = {
  product: 'products',
  investment: 'investments',
  investment_maturity: 'investment_maturities',
  financial_transaction: 'financial_transactions',
  reconciliation_item: 'reconciliation_items',
  investment_interest_period: 'investment_interest_periods',
  // Operational closeout (migration 30)
  wht_remittance_batch: 'wht_remittance_batches',
};

/**
 * Phase A4/A5 approval logic for the 17 actions: target locking, the explicit blockers (the SAME rules feed
 * availableActions, request creation and the approval re-check under lock), checker independence (D-03) and the
 * approved effects. Plugged into the unchanged A2 ApprovalService through three feature-scoped handlers (A4, A4+A5,
 * A5) so each action's gate answers 503 with the right feature. Every effect is written with verifier evidence bound
 * to the APPROVED request being executed; the custody guards and integrity triggers re-check it for every role.
 * Approval never credits money: only TRANSACTION_SETTLE (SETTLED, with verified evidence), INVESTMENT_BOOK,
 * MATURITY_SETTLEMENT, TRANSACTION_REVERSE and LEDGER_ADJUSTMENT post journals.
 */
@Injectable()
export class A4A5Approvals implements OnModuleInit {
  constructor(
    private readonly approvals: ApprovalService,
    private readonly config: AdminConfigService,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
  ) {}

  get synthetic(): boolean {
    return this.config.a4a5.syntheticPolicies;
  }

  featureEnabled(f: Feature): boolean {
    if (f === 'A4') return this.config.productsInvestmentsEnabled;
    if (f === 'A5') return this.config.financialLedgerEnabled;
    return this.config.productsInvestmentsEnabled && this.config.financialLedgerEnabled;
  }

  actionEnabled(action: A4A5ApprovalAction): boolean {
    return this.featureEnabled(A4A5_APPROVAL_ACTIONS[action].feature as Feature);
  }

  assertFeature(f: Feature): void {
    if ((f === 'A4' || f === 'A4_A5') && !this.config.productsInvestmentsEnabled) throw governanceUnavailable('PRODUCTS_INVESTMENTS');
    if ((f === 'A5' || f === 'A4_A5') && !this.config.financialLedgerEnabled) throw governanceUnavailable('FINANCIAL_LEDGER');
  }

  onModuleInit(): void {
    for (const f of ['A4', 'A4_A5', 'A5'] as const) {
      const actions = A4A5_APPROVAL_ACTION_NAMES.filter((a) => A4A5_APPROVAL_ACTIONS[a].feature === f);
      const h: ApprovalTargetHandler = {
        actions,
        auditActions: AUDIT_ACTIONS,
        enabled: () => this.featureEnabled(f),
        spec: (a) => this.spec(a),
        assertEnabled: () => this.assertFeature(f),
        lock: (tx, a, id) => this.lock(tx, a, id),
        precheck: (tx, a, id, p, now) => this.precheck(tx, a, id, p, now),
        execute: (tx, req, actor, now) => this.execute(tx, req, actor, now),
        label: (req) => this.label(req),
        validTargetId: (a, id) => this.validTargetId(a, id),
        checkerBlock: (tx, req, staffId) => this.checkerBlock(tx, req, staffId),
      };
      this.approvals.registerTargetHandler(h);
    }
    // 0.5.0: the independent money-flow verification (POST /money-flow-verifications) is a direct step-up operation bound to
    // the approval request and its version (A5 flag; the verifier needs money-flows.verify).
    this.approvals.registerStepUpOperation(MONEY_FLOW_VERIFY_STEP_UP.operation, {
      permission: MONEY_FLOW_VERIFY_PERMISSION,
      targetType: MONEY_FLOW_VERIFY_STEP_UP.targetType,
      assertEnabled: () => this.assertFeature('A5'),
      version: async (tx, id) => (await tx.adminApprovalRequest.findUnique({ where: { id }, select: { version: true } }))?.version ?? null,
    });
  }

  spec(action: string) {
    if (!isA4A5Action(action)) throw new Error(`Not an A4/A5 action: ${action}`);
    const s = A4A5_APPROVAL_ACTIONS[action];
    return { maker: s.maker, checker: s.checker, targetType: s.targetType };
  }

  label(req: RequestRow): string | null {
    const p = (req.payload ?? {}) as Payload;
    for (const k of ['productReference', 'investmentReference', 'transactionReference', 'statementReference', 'batchReference']) if (typeof p[k] === 'string') return p[k] as string;
    if (req.targetType === 'ledger_currency') return `${req.targetId} adjustment`;
    return null;
  }

  validTargetId(action: string, targetId: string): boolean {
    if (action === 'LEDGER_ADJUSTMENT') return /^[A-Z]{3}$/.test(targetId);
    return UUID_RE.test(targetId);
  }

  // ── Locking / versions ──────────────────────────────────────────────────

  async lock(tx: Tx, action: string, targetId: string): Promise<number | null> {
    const type = this.spec(action).targetType;
    if (type === 'ledger_currency') {
      if (!/^[A-Z]{3}$/.test(targetId)) return null;
      const rows = await tx.$queryRaw<Array<{ v: number }>>`SELECT "adjustmentVersion" AS v FROM "ledger_currencies" WHERE "code" = ${targetId} FOR UPDATE`;
      return rows[0]?.v ?? null;
    }
    if (!UUID_RE.test(targetId)) return null;
    const table = TARGET_TABLE[type];
    const rows = await tx.$queryRawUnsafe<Array<{ version: number }>>(`SELECT "version" FROM "${table}" WHERE "id" = $1::uuid FOR UPDATE`, targetId);
    return rows[0]?.version ?? null;
  }

  // ── Independence (D-03) ─────────────────────────────────────────────────

  async checkerBlock(tx: Tx, req: RequestRow, staffId: string): Promise<string | null> {
    let singleActor = false;
    if (req.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR) {
      const activeRoles = (await tx.staffRoleAssignment.findMany({
        where: { staffAccountId: staffId, status: 'ACTIVE' },
        select: { roleKey: true },
      })).map((a) => a.roleKey);
      singleActor = isSuperAdminSingleActorRequest(req, staffId, activeRoles, this.config.superAdminFullAuthorityEnabled);
      if (!singleActor) return BLOCKERS.INDEPENDENT_ACTOR_REQUIRED;
    }

    // Three-person money flows keep the same request/version/payload verification binding. The single-actor branch only
    // permits the same active Super Admin to occupy verifier and approver, and only for this signed request mode.
    if ((A4A5_THREE_PERSON_ACTIONS as readonly string[]).includes(req.action)) {
      const v = await tx.moneyFlowVerification.findUnique({ where: { approvalRequestId: req.id } });
      if (!v || v.requestVersion !== req.version || v.requestPayloadHash !== req.payloadHash || v.makerStaffId !== req.makerStaffId) return BLOCKERS.INDEPENDENT_VERIFICATION_REQUIRED;
      if (singleActor ? v.verifierStaffId !== staffId : v.verifierStaffId === staffId) return BLOCKERS.VERIFIER_NOT_INDEPENDENT;
    }
    if (singleActor && req.action.startsWith('WHT_REMITTANCE_')) {
      const batch = await tx.whtRemittanceBatch.findUnique({ where: { id: req.targetId }, select: { preparedByStaffId: true } });
      if (batch && batch.preparedByStaffId !== req.makerStaffId) return 'SUPER_ADMIN_SINGLE_ACTOR_INITIATOR_MISMATCH';
    }
    const earlier = async (approvalId: string | null) => {
      if (!approvalId) return false;
      const a = await tx.adminApprovalRequest.findUnique({
        where: { id: approvalId },
        select: { makerStaffId: true, checkerStaffId: true, authorizationMode: true },
      });
      if (!a || (a.makerStaffId !== staffId && a.checkerStaffId !== staffId)) return false;
      return !(singleActor && a.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR &&
        a.makerStaffId === staffId && a.checkerStaffId === staffId);
    };
    if (req.action === 'INVESTMENT_BOOK') {
      const i = await tx.investment.findUnique({ where: { id: req.targetId }, select: { fundingApprovalId: true } });
      return (await earlier(i?.fundingApprovalId ?? null)) ? BLOCKERS.INDEPENDENT_ACTOR_REQUIRED : null;
    }
    if (req.action === 'TRANSACTION_SETTLE') {
      const t = await tx.financialTransaction.findUnique({ where: { id: req.targetId }, select: { approvalRequestId: true } });
      return (await earlier(t?.approvalRequestId ?? null)) ? BLOCKERS.INDEPENDENT_ACTOR_REQUIRED : null;
    }
    // Operational closeout: the bank-debit verifier is independent of the authorisation; the correction approver of the settlement.
    if (req.action === 'WHT_REMITTANCE_SETTLE' || req.action === 'WHT_REMITTANCE_CORRECTION') {
      const b = await tx.whtRemittanceBatch.findUnique({ where: { id: req.targetId }, select: { authorizeApprovalId: true, settleApprovalId: true } });
      const prior = req.action === 'WHT_REMITTANCE_SETTLE' ? b?.authorizeApprovalId : b?.settleApprovalId;
      return (await earlier(prior ?? null)) ? BLOCKERS.INDEPENDENT_ACTOR_REQUIRED : null;
    }
    if (req.action === 'RECONCILIATION_MATCH' || req.action === 'RECONCILIATION_RESOLVE') {
      const rows = await tx.$queryRaw<Array<{ importer: string }>>`
        SELECT s."importedByStaffId"::text AS importer FROM "reconciliation_items" r
          JOIN "bank_statement_lines" l ON l."id" = r."statementLineId" JOIN "bank_statements" s ON s."id" = l."statementId"
         WHERE r."id" = ${req.targetId}::uuid`;
      return rows[0]?.importer === staffId && !singleActor ? BLOCKERS.INDEPENDENT_ACTOR_REQUIRED : null;
    }
    return null;
  }

  // ── Preconditions ───────────────────────────────────────────────────────

  async precheck(tx: Tx, action: string, targetId: string, payload: Payload, now: Date): Promise<void> {
    const b = await this.blockersFor(tx, action as A4A5ApprovalAction, targetId, payload, now, true);
    if (b.length) throw blocked(b);
  }

  /**
   * Every blocker that applies to `action` on `targetId`. `payload` null = availability mode (no request body yet:
   * payload-dependent checks are skipped). `lock` = inside the request/approval transaction (account source rows FOR
   * SHARE, the investor position FOR UPDATE), so what is checked is what commits.
   */
  async blockersFor(db: Tx, action: A4A5ApprovalAction, targetId: string, payload: Payload | null, now: Date, lock = false): Promise<Blocker[]> {
    // Operational closeout: recorded owner release decisions (latest per key, integrity recomputed by the database). Synthetic
    // mode never reads them (it is never production; see a4a5-config.ts).
    const release = this.synthetic ? EMPTY_RELEASE_STATE : await loadReleaseState(db);
    const out: Blocker[] = [...policyBlockers(action, this.synthetic, release)];
    const p = payload ?? {};
    switch (action) {
      case 'PRODUCT_APPROVE':
      case 'PRODUCT_PUBLISH':
      case 'PRODUCT_DEACTIVATE':
      case 'PRODUCT_TERMS_CHANGE':
        out.push(...(await this.productBlockers(db, action, targetId, payload)));
        break;
      case 'INVESTMENT_REDEMPTION': {
        const amount = typeof p.principalMinor === 'string' && /^[0-9]{1,15}$/.test(p.principalMinor) ? BigInt(p.principalMinor) : null;
        const c = await this.redemptionContext(db, targetId, payload ? amount ?? -1n : null, now, lock);
        out.push(...c.blockers);
        if (payload && !c.blockers.length && (!c.quote?.quoteHash || c.quote.quoteHash !== p.quoteHash)) out.push(BLOCKERS.QUOTE_CHANGED);
        break;
      }
      case 'INVESTMENT_ROLLOVER': {
        const c = await this.rolloverContext(db, targetId, payload, now, lock);
        out.push(...c.blockers);
        if (payload && !c.blockers.length && (!c.quote?.quoteHash || c.quote.quoteHash !== p.quoteHash)) out.push(BLOCKERS.QUOTE_CHANGED);
        break;
      }
      case 'INVESTMENT_APPROVE':
      case 'INVESTMENT_FUNDING_VERIFY':
      case 'INVESTMENT_FUNDING_RELEASE':
      case 'INVESTMENT_BOOK':
        out.push(...(await this.investmentBlockers(db, action, targetId, p, lock)));
        break;
      case 'MATURITY_SETTLEMENT':
        out.push(...(await this.maturityBlockers(db, targetId, now)));
        break;
      case 'INTEREST_PAYMENT_SETTLEMENT': {
        const c = await this.interestPeriodContext(db, targetId, now, lock);
        out.push(...c.blockers);
        if (payload && !c.blockers.length && (!c.quote || INTEREST_PERIOD_BOUND_FIELDS.some((k) => p[k] !== c.quote![k]))) out.push(BLOCKERS.QUOTE_CHANGED);
        break;
      }
      case 'TRANSACTION_APPROVE':
      case 'TRANSACTION_SETTLE':
      case 'TRANSACTION_REVERSE':
        out.push(...(await this.transactionBlockers(db, action, targetId, payload, lock)));
        break;
      case 'RECONCILIATION_MATCH':
      case 'RECONCILIATION_RESOLVE':
        out.push(...(await this.reconciliationBlockers(db, action, targetId, payload)));
        break;
      case 'LEDGER_ADJUSTMENT':
        out.push(...this.adjustmentBlockers(targetId, payload));
        break;
      case 'WHT_REMITTANCE_AUTHORIZE':
      case 'WHT_REMITTANCE_SETTLE':
      case 'WHT_REMITTANCE_CANCEL':
      case 'WHT_REMITTANCE_CORRECTION':
        out.push(...(await this.whtBlockers(db, action, targetId, payload, lock, release)));
        break;
    }
    return [...new Set(out)];
  }

  private async productBlockers(db: Tx, action: A4A5ApprovalAction, id: string, payload: Payload | null): Promise<Blocker[]> {
    const product = await db.product.findUnique({ where: { id } });
    if (!product) return [BLOCKERS.PRODUCT_NOT_DRAFT];
    const out: Blocker[] = [];
    if (action === 'PRODUCT_APPROVE') {
      if (product.status !== 'DRAFT') return [BLOCKERS.PRODUCT_NOT_DRAFT];
      const draft = await db.productTermVersion.findFirst({ where: { productId: id, status: 'DRAFT' } });
      if (!draft || (payload && payload.productTermVersionId !== draft.id)) return [BLOCKERS.TERM_VERSION_NOT_DRAFT];
      out.push(...termBlockers(product.solutionCode, draft), ...termPolicyBlockers(draft), ...calculationPolicyBlockers(draft.calculationPolicyCode, this.synthetic), ...newTermCalculationBlockers(draft.calculationPolicyCode));
      return [...new Set(out)];
    }
    if (product.status === 'DEACTIVATED') return [BLOCKERS.PRODUCT_DEACTIVATED];
    if (product.status === 'DRAFT') return [BLOCKERS.PRODUCT_NOT_APPROVED];
    if (action === 'PRODUCT_PUBLISH' && payload) {
      const t = typeof payload.productTermVersionId === 'string' ? await db.productTermVersion.findFirst({ where: { id: payload.productTermVersionId, productId: id } }) : null;
      if (!t || t.status !== 'APPROVED') return [BLOCKERS.TERM_VERSION_NOT_APPROVED];
      if (product.status === 'PUBLISHED' && product.publishedTermVersionId === t.id) out.push(BLOCKERS.NO_CHANGE);
      out.push(...termPolicyBlockers(t), ...calculationPolicyBlockers(t.calculationPolicyCode, this.synthetic));
    }
    if (action === 'PRODUCT_TERMS_CHANGE' && payload) {
      const terms = termsFromPayload(payload.terms);
      if (!terms) return [BLOCKERS.TERMS_INCOMPLETE];
      out.push(...termBlockers(product.solutionCode, terms), ...termPolicyBlockers(terms), ...calculationPolicyBlockers(terms.calculationPolicyCode, this.synthetic), ...newTermCalculationBlockers(terms.calculationPolicyCode));
      const latest = await db.productTermVersion.findFirst({ where: { productId: id, status: 'APPROVED' }, orderBy: { version: 'desc' } });
      if (latest && sameTerms(terms, latest)) out.push(BLOCKERS.NO_CHANGE);
    }
    return out;
  }

  private async investmentBlockers(db: Tx, action: A4A5ApprovalAction, id: string, p: Payload, lock: boolean): Promise<Blocker[]> {
    const i = await db.investment.findUnique({ where: { id } });
    if (!i) return [BLOCKERS.INVESTMENT_NOT_DRAFT];
    if (action === 'INVESTMENT_FUNDING_RELEASE') {
      if (i.status !== 'FUNDED') return [BLOCKERS.INVESTMENT_NOT_FUNDED];
      const r = await db.ledgerReservation.findFirst({ where: { sourceType: 'INVESTMENT', sourceId: id, status: 'ACTIVE' } });
      if (!r) return [BLOCKERS.RESERVATION_NOT_ACTIVE];
      if (p.reasonCode !== undefined && !(FUNDING_RELEASE_REASONS as readonly string[]).includes(String(p.reasonCode))) return [BLOCKERS.NO_CHANGE];
      return [];
    }
    const expected = action === 'INVESTMENT_APPROVE' ? 'DRAFT' : action === 'INVESTMENT_FUNDING_VERIFY' ? 'FUNDING_PENDING' : 'FUNDED';
    if (i.status !== expected) {
      return [action === 'INVESTMENT_APPROVE' ? BLOCKERS.INVESTMENT_NOT_DRAFT : action === 'INVESTMENT_FUNDING_VERIFY' ? BLOCKERS.INVESTMENT_NOT_FUNDING_PENDING : BLOCKERS.INVESTMENT_NOT_FUNDED];
    }
    const out: Blocker[] = [];
    // CC-16: the product row is locked FOR SHARE for the rest of the transaction, so a concurrent PUBLISH (new version) or
    // DEACTIVATE (both lock it FOR UPDATE) either waits for this approval or makes it re-check; the database re-checks too.
    if (lock) await db.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${i.productId}::uuid FOR SHARE`;
    const [product, term] = await Promise.all([db.product.findUnique({ where: { id: i.productId } }), db.productTermVersion.findUnique({ where: { id: i.productTermVersionId } })]);
    if (!product || !term) return [BLOCKERS.PRODUCT_NOT_PUBLISHED];
    // Product policy (decisions D-05): at approve, funding verification AND booking the product must still be PUBLISHED at
    // the instruction's pinned version. A booked investment keeps its version afterwards.
    if (product.status === 'DEACTIVATED') out.push(BLOCKERS.PRODUCT_DEACTIVATED);
    else if (product.status !== 'PUBLISHED') out.push(BLOCKERS.PRODUCT_NOT_PUBLISHED);
    else if (product.publishedTermVersionId !== i.productTermVersionId) out.push(BLOCKERS.PRODUCT_TERMS_CHANGED);
    const amount = BigInt(i.requestedAmountMinor);
    if (amount < BigInt(term.minAmountMinor)) out.push(BLOCKERS.AMOUNT_BELOW_MINIMUM);
    if (term.maxAmountMinor !== null && amount > BigInt(term.maxAmountMinor)) out.push(BLOCKERS.AMOUNT_ABOVE_MAXIMUM);
    const elig = await accountEligibility(db, i.investmentAccountId, { currency: i.currency, eligibility: term.eligibility, lockSource: lock });
    out.push(...elig.blockers);
    // POL-19 / POL-04: a term set the policy cannot service (periodic interest, unapproved penalty, unknown WHT code) is
    // never approved or booked, even if it predates the policy fields.
    out.push(...termPolicyBlockers(term));
    if (action === 'INVESTMENT_FUNDING_VERIFY') {
      const pos = await positionOf(db, i.investmentAccountId, i.currency, lock);
      if (pos.available < amount) out.push(BLOCKERS.INSUFFICIENT_AVAILABLE_BALANCE);
    }
    if (action === 'INVESTMENT_BOOK') {
      const r = await db.ledgerReservation.findFirst({ where: { sourceType: 'INVESTMENT', sourceId: id, status: 'ACTIVE' } });
      if (!r || r.approvalRequestId !== i.fundingApprovalId) out.push(BLOCKERS.FUNDING_NOT_VERIFIED);
      if (term.tenorDays === null) out.push(BLOCKERS.TERMS_INCOMPLETE);
      if (term.calculationPolicyCode === null || term.annualRateBps === null) out.push(BLOCKERS.POLICY_NOT_CONFIGURED);
      out.push(...calculationPolicyBlockers(term.calculationPolicyCode, this.synthetic));
    }
    return out;
  }

  private async maturityBlockers(db: Tx, id: string, now: Date): Promise<Blocker[]> {
    const m = await db.investmentMaturity.findUnique({ where: { id } });
    if (!m || m.status !== 'SCHEDULED') return [BLOCKERS.MATURITY_NOT_SCHEDULED];
    const out: Blocker[] = [];
    const i = await db.investment.findUnique({ where: { id: m.investmentId }, select: { status: true, productTermVersionId: true } });
    if (i?.status !== 'BOOKED') out.push(BLOCKERS.INVESTMENT_NOT_BOOKED);
    if (utcDate(now).getTime() < m.dueDate.getTime()) out.push(BLOCKERS.MATURITY_NOT_DUE);
    if (m.expectedReturnMinor === null) out.push(BLOCKERS.POLICY_NOT_CONFIGURED);
    out.push(...calculationPolicyBlockers(m.calculationPolicyCode, this.synthetic));
    if ((await this.periodicPaid(db, m.investmentId)).unsettled > 0) out.push(BLOCKERS.INTEREST_PERIOD_UNPAID);
    if (i) {
      const term = await db.productTermVersion.findUnique({ where: { id: i.productTermVersionId }, select: { withholdingTaxPolicyCode: true } });
      out.push(...taxBlockers(term?.withholdingTaxPolicyCode ?? null, this.synthetic));
    }
    if (await this.conflicting(db, m.investmentId, m.id, 'MATURITY_SETTLEMENT')) out.push(BLOCKERS.CONFLICTING_REQUEST_PENDING);
    return out;
  }

  /** C-D7: another redemption / rollover / maturity settlement of the same investment is PENDING. */
  private async conflicting(
    db: Tx,
    investmentId: string,
    maturityId: string | null,
    action: 'INVESTMENT_REDEMPTION' | 'INVESTMENT_ROLLOVER' | 'MATURITY_SETTLEMENT' | 'INTEREST_PAYMENT_SETTLEMENT',
  ): Promise<boolean> {
    const or: Prisma.AdminApprovalRequestWhereInput[] = [];
    // 0.5.0: a pending interest-period settlement conflicts with a redemption / rollover / maturity settlement (the
    // principal or the closing figures would change under it) and vice versa; periods settle one request at a time.
    if (action !== 'INTEREST_PAYMENT_SETTLEMENT') {
      const periods = await db.investmentInterestPeriod.findMany({ where: { investmentId, status: 'SCHEDULED' }, select: { id: true } });
      if (periods.length) or.push({ action: 'INTEREST_PAYMENT_SETTLEMENT', targetType: 'investment_interest_period', targetId: { in: periods.map((x) => x.id) } });
    }
    for (const a of ['INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER'] as const) if (a !== action) or.push({ action: a, targetType: 'investment', targetId: investmentId });
    if (action !== 'MATURITY_SETTLEMENT' && maturityId) or.push({ action: 'MATURITY_SETTLEMENT', targetType: 'investment_maturity', targetId: maturityId });
    if (action === 'MATURITY_SETTLEMENT') {
      // nothing else to add: the maturity's own request is unique per (action, target) in the A2 engine
    }
    return (await db.adminApprovalRequest.count({ where: { status: 'PENDING', OR: or } })) > 0;
  }

  /** The withholding-tax resolution of a term version (null when the term has no code). */
  whtOf(code: string | null): WhtResolution | null {
    return resolveWht(code, this.synthetic);
  }

  /**
   * Server-authoritative early-redemption quote (POL-04, POL-21): every amount computed here in BigInt minor units, again
   * under lock at approval, and re-derived by the database CHECKs. `requested` = principal to redeem (null = availability:
   * the full outstanding principal is quoted; payload-only checks skipped). Interest accrues on the REDEEMED principal only,
   * from the start date (inclusive) to the value date (exclusive); the penalty applies only to that interest.
   */
  async redemptionContext(db: Tx, id: string, requested: bigint | null, now: Date, lock = false): Promise<RedemptionContext> {
    const none = (b: Blocker[]): RedemptionContext => ({ blockers: b, quote: null, figures: null, wht: null });
    const i = await db.investment.findUnique({ where: { id } });
    if (!i || i.status !== 'BOOKED' || i.amountInvestedMinor === null || !i.startDate || !i.maturityDate) return none([BLOCKERS.INVESTMENT_NOT_BOOKED]);
    const [term, product, m] = await Promise.all([
      db.productTermVersion.findUniqueOrThrow({ where: { id: i.productTermVersionId } }),
      db.product.findUniqueOrThrow({ where: { id: i.productId }, select: { solutionCode: true } }),
      db.investmentMaturity.findUnique({ where: { investmentId: id } }),
    ]);
    if (lock && m) await db.$queryRaw`SELECT "id" FROM "investment_maturities" WHERE "id" = ${m.id}::uuid FOR UPDATE`;
    if (product.solutionCode !== 'FIXED_NOTE' || !term.earlyRedemptionAllowed || term.earlyRedemptionPenaltyBps === null) return none([BLOCKERS.EARLY_REDEMPTION_NOT_ALLOWED]);
    if (!m || m.status !== 'SCHEDULED') return none([BLOCKERS.MATURITY_NOT_SCHEDULED]);
    const out: Blocker[] = [];
    // POL-25 (PENDING): the penalty treatment of periodic interest already paid is undecided — no early redemption after a
    // paid period (no claw-back, no double payment). The database refuses it too.
    if ((await this.periodicPaid(db, id)).settled > 0) out.push(BLOCKERS.PAID_INTEREST_PENALTY_POLICY_PENDING);
    const valueDate = utcDate(now);
    if (valueDate.getTime() >= i.maturityDate.getTime()) out.push(BLOCKERS.REDEMPTION_AFTER_MATURITY);
    const outstanding = BigInt(i.amountInvestedMinor) - BigInt(i.redeemedPrincipalMinor);
    const principal = requested ?? outstanding;
    if (requested !== null) {
      if (requested < 1n) out.push(BLOCKERS.REDEMPTION_AMOUNT_INVALID);
      else if (requested > outstanding) out.push(BLOCKERS.REDEMPTION_EXCEEDS_OUTSTANDING);
      else if (requested < outstanding) {
        if (!term.partialRedemptionAllowed) out.push(BLOCKERS.PARTIAL_REDEMPTION_NOT_ALLOWED);
        if (term.minRedemptionMinor !== null && requested < BigInt(term.minRedemptionMinor)) out.push(BLOCKERS.REDEMPTION_BELOW_MINIMUM);
        if (term.minRemainingPrincipalMinor !== null && outstanding - requested < BigInt(term.minRemainingPrincipalMinor)) out.push(BLOCKERS.REMAINING_PRINCIPAL_BELOW_MINIMUM);
      }
    }
    if (term.annualRateBps === null || term.calculationPolicyCode === null || term.tenorDays === null) out.push(BLOCKERS.POLICY_NOT_CONFIGURED);
    out.push(...calculationPolicyBlockers(term.calculationPolicyCode, this.synthetic));
    out.push(...termPolicyBlockers(term));
    out.push(...(term.withholdingTaxPolicyCode === null ? [BLOCKERS.TAX_POLICY_NOT_CONFIRMED] : taxBlockers(term.withholdingTaxPolicyCode, this.synthetic)));
    if (await this.conflicting(db, id, m.id, 'INVESTMENT_REDEMPTION')) out.push(BLOCKERS.CONFLICTING_REQUEST_PENDING);
    if (principal < 1n || principal > outstanding || term.annualRateBps === null || term.calculationPolicyCode === null || term.tenorDays === null || !knownPolicy(term.calculationPolicyCode)) return { blockers: [...new Set(out)], quote: null, figures: null, wht: null };
    const wht = this.whtOf(term.withholdingTaxPolicyCode);
    const usable = wht !== null && wht.status !== 'UNCONFIRMED';
    let f: RedemptionFigures;
    try {
      f = redemptionFigures({
        outstandingPrincipalMinor: outstanding,
        redeemPrincipalMinor: principal,
        annualRateBps: term.annualRateBps,
        dayBasis: 365n,
        policy: term.calculationPolicyCode,
        startDate: i.startDate,
        valueDate: valueDate.getTime() < i.startDate.getTime() ? i.startDate : valueDate,
        penaltyBps: term.earlyRedemptionPenaltyBps,
        wht: usable ? wht : null,
      });
    } catch (e) {
      if (e instanceof InterestError) return { blockers: [...new Set([...out, BLOCKERS.DEDUCTIONS_EXCEED_INTEREST])], quote: null, figures: null, wht };
      throw e;
    }
    const remaining = f.outstandingAfterMinor > 0n ? termInterest(term.calculationPolicyCode, f.outstandingAfterMinor, term.annualRateBps, term.tenorDays, i.startDate, i.maturityDate) : null;
    const base = {
      investmentId: i.id,
      investmentReference: i.investmentReference,
      investmentVersion: i.version,
      maturityId: m.id,
      maturityVersion: m.version,
      currency: i.currency,
      redemptionType: f.type,
      valueDate: isoDay(valueDate),
      startDate: isoDay(i.startDate),
      maturityDate: isoDay(i.maturityDate),
      daysElapsed: f.daysElapsed,
      annualRateBps: term.annualRateBps,
      calculationPolicyCode: term.calculationPolicyCode,
      productTermVersionId: term.id,
      termContentHash: term.contentHash,
      principalMinor: f.principalMinor.toString(),
      outstandingBeforeMinor: f.outstandingBeforeMinor.toString(),
      outstandingAfterMinor: f.outstandingAfterMinor.toString(),
      accruedInterestMinor: f.grossInterestMinor.toString(),
      penaltyBps: f.penaltyBps,
      penaltyMinor: f.penaltyMinor.toString(),
      whtPolicyCode: term.withholdingTaxPolicyCode,
      whtPolicyStatus: whtPolicyStatus(term.withholdingTaxPolicyCode),
      whtRateBps: wht?.rateBps ?? null,
      whtBase: usable ? wht.base : null,
      taxableInterestMinor: usable ? f.taxableInterestMinor.toString() : null,
      taxWithheldMinor: usable ? f.taxWithheldMinor.toString() : null,
      netInterestMinor: usable ? f.netInterestMinor.toString() : null,
      netPayableMinor: usable ? f.netPayableMinor.toString() : null,
      remainingExpectedReturnMinor: remaining === null ? null : remaining.toString(),
    };
    const dims = policyDims(term.calculationPolicyCode);
    const quote: RedemptionQuote = { ...base, dayCountConvention: dims.dayCountConvention!, roundingMode: dims.roundingMode!, quoteHash: usable && !out.length ? quoteHashOf('REDEMPTION', base) : null };
    return { blockers: [...new Set(out)], quote, figures: f, wht };
  }

  /**
   * Server-authoritative rollover quote (POL-05): at maturity, the outstanding principal plus the full-tenor interest of the
   * SCHEDULED maturity, less tax; PRINCIPAL_ONLY credits the net interest to investor cash, PRINCIPAL_PLUS_NET_INTEREST
   * reinvests it. `payload` null = availability (no option / target / consent yet).
   */
  async rolloverContext(db: Tx, id: string, payload: Payload | null, now: Date, lock = false): Promise<RolloverContext> {
    const none = (b: Blocker[]): RolloverContext => ({ blockers: b, quote: null, figures: null, wht: null });
    const i = await db.investment.findUnique({ where: { id } });
    if (!i || i.status !== 'BOOKED' || i.amountInvestedMinor === null || !i.bookedAt) return none([BLOCKERS.INVESTMENT_NOT_BOOKED]);
    const [term, product, m] = await Promise.all([
      db.productTermVersion.findUniqueOrThrow({ where: { id: i.productTermVersionId } }),
      db.product.findUniqueOrThrow({ where: { id: i.productId }, select: { solutionCode: true } }),
      db.investmentMaturity.findUnique({ where: { investmentId: id } }),
    ]);
    if (lock && m) await db.$queryRaw`SELECT "id" FROM "investment_maturities" WHERE "id" = ${m.id}::uuid FOR UPDATE`;
    if (product.solutionCode !== 'FIXED_NOTE' || term.rolloverOptions.length === 0) return none([BLOCKERS.ROLLOVER_NOT_ALLOWED]);
    if (!m || m.status !== 'SCHEDULED') return none([BLOCKERS.MATURITY_NOT_SCHEDULED]);
    const out: Blocker[] = [];
    const valueDate = utcDate(now);
    if (valueDate.getTime() < m.dueDate.getTime()) out.push(BLOCKERS.MATURITY_NOT_DUE);
    if (m.expectedReturnMinor === null) out.push(BLOCKERS.POLICY_NOT_CONFIGURED);
    out.push(...calculationPolicyBlockers(m.calculationPolicyCode, this.synthetic));
    out.push(...(term.withholdingTaxPolicyCode === null ? [BLOCKERS.TAX_POLICY_NOT_CONFIRMED] : taxBlockers(term.withholdingTaxPolicyCode, this.synthetic)));
    if (await this.conflicting(db, id, m.id, 'INVESTMENT_ROLLOVER')) out.push(BLOCKERS.CONFLICTING_REQUEST_PENDING);
    // 0.5.0: every interim interest period settles first; the rollover then settles only the remainder (no double payment).
    const pp = await this.periodicPaid(db, id);
    if (pp.unsettled > 0) out.push(BLOCKERS.INTEREST_PERIOD_UNPAID);
    const paid = { grossMinor: pp.grossMinor, taxMinor: pp.taxMinor };
    const p = payload ?? {};
    const option = typeof p.option === 'string' ? p.option : null;
    const principal = BigInt(m.principalMinor);
    // DEC-2 #2: CUSTOM_PARTIAL_PRINCIPAL rolls over a chosen amount (1 ≤ x ≤ principal, integer minor units); the rest is
    // credited to investor cash. The amount is forbidden for the two standard options.
    const rawCustom = p.rolloverPrincipalMinor;
    const custom = option === 'CUSTOM_PARTIAL_PRINCIPAL' && typeof rawCustom === 'string' && /^[0-9]{1,15}$/.test(rawCustom) ? BigInt(rawCustom) : null;
    if (payload) {
      if (!option || !(ROLLOVER_OPTIONS as readonly string[]).includes(option) || !term.rolloverOptions.includes(option)) out.push(BLOCKERS.ROLLOVER_OPTION_NOT_ALLOWED);
      if (option === 'CUSTOM_PARTIAL_PRINCIPAL' ? custom === null || custom < 1n || custom > principal : rawCustom !== undefined && rawCustom !== null) out.push(BLOCKERS.ROLLOVER_AMOUNT_INVALID);
    }
    const wht = this.whtOf(term.withholdingTaxPolicyCode);
    const usable = wht !== null && wht.status !== 'UNCONFIRMED';
    const rounding = knownPolicy(m.calculationPolicyCode) ? roundingOf(m.calculationPolicyCode) : 'FLOOR';
    let f: RolloverFigures | null = null;
    const amountOk = option !== 'CUSTOM_PARTIAL_PRINCIPAL' || (custom !== null && custom >= 1n && custom <= principal);
    if (m.expectedReturnMinor !== null && option && (ROLLOVER_OPTIONS as readonly string[]).includes(option) && usable && amountOk) {
      try {
        f = rolloverFigures(principal, BigInt(m.expectedReturnMinor), wht, option as RolloverFigures['option'], rounding, { customPrincipalMinor: custom, paid });
      } catch (e) {
        if (!(e instanceof InterestError)) throw e;
        out.push(BLOCKERS.DEDUCTIONS_EXCEED_INTEREST);
      }
    }
    let preview: ReturnType<typeof maturityFigures> | null = null;
    if (m.expectedReturnMinor !== null && usable) {
      try {
        preview = maturityFigures(principal, BigInt(m.expectedReturnMinor), wht, rounding, paid);
      } catch (e) {
        if (!(e instanceof InterestError)) throw e;
      }
    }
    // Target term version: the CURRENTLY published, approved FIXED_NOTE version of an available product, same currency.
    let target: RolloverQuote['target'] = null;
    if (payload) {
      const tid = typeof p.targetTermVersionId === 'string' && UUID_RE.test(p.targetTermVersionId) ? p.targetTermVersionId : null;
      const tt = tid ? await db.productTermVersion.findUnique({ where: { id: tid } }) : null;
      if (lock && tt) await db.$queryRaw`SELECT "id" FROM "products" WHERE "id" = ${tt.productId}::uuid FOR SHARE`;
      const tp = tt ? await db.product.findUnique({ where: { id: tt.productId } }) : null;
      if (!tt || !tp || tt.status !== 'APPROVED' || tp.status !== 'PUBLISHED' || tp.publishedTermVersionId !== tt.id || tp.solutionCode !== 'FIXED_NOTE' || tt.currency !== i.currency) {
        out.push(BLOCKERS.ROLLOVER_TARGET_NOT_AVAILABLE);
      } else {
        if (tt.tenorDays === null || tt.annualRateBps === null || tt.calculationPolicyCode === null) out.push(BLOCKERS.TERMS_INCOMPLETE);
        out.push(...calculationPolicyBlockers(tt.calculationPolicyCode, this.synthetic), ...termPolicyBlockers(tt));
        out.push(...(tt.withholdingTaxPolicyCode === null ? [BLOCKERS.TAX_POLICY_NOT_CONFIRMED] : taxBlockers(tt.withholdingTaxPolicyCode, this.synthetic)));
        if (f) {
          if (f.newPrincipalMinor < BigInt(tt.minAmountMinor)) out.push(BLOCKERS.AMOUNT_BELOW_MINIMUM);
          if (tt.maxAmountMinor !== null && f.newPrincipalMinor > BigInt(tt.maxAmountMinor)) out.push(BLOCKERS.AMOUNT_ABOVE_MAXIMUM);
        }
        const elig = await accountEligibility(db, i.investmentAccountId, { currency: i.currency, eligibility: tt.eligibility, lockSource: lock });
        out.push(...elig.blockers);
        const newMaturity = tt.tenorDays === null ? null : addDays(valueDate, tt.tenorDays);
        target = {
          productTermVersionId: tt.id,
          productId: tt.productId,
          termVersion: tt.version,
          contentHash: tt.contentHash,
          annualRateBps: tt.annualRateBps,
          tenorDays: tt.tenorDays,
          calculationPolicyCode: tt.calculationPolicyCode,
          newStartDate: isoDay(valueDate),
          newMaturityDate: newMaturity ? isoDay(newMaturity) : null,
          newExpectedReturnMinor:
            f && newMaturity && tt.annualRateBps !== null && tt.tenorDays !== null && knownPolicy(tt.calculationPolicyCode)
              ? termInterest(tt.calculationPolicyCode, f.newPrincipalMinor, tt.annualRateBps, tt.tenorDays, valueDate, newMaturity).toString()
              : null,
        };
        // Consent (C-D6): recorded before approval, after booking, not in the future, bound to the exact target content.
        const c = (p.consent ?? null) as Record<string, unknown> | null;
        if (!c) out.push(BLOCKERS.ROLLOVER_CONSENT_REQUIRED);
        else {
          const at = typeof c.consentedAt === 'string' ? new Date(c.consentedAt) : null;
          if (!at || Number.isNaN(at.getTime()) || at.getTime() > now.getTime() || at.getTime() < i.bookedAt.getTime()) out.push(BLOCKERS.ROLLOVER_CONSENT_INVALID);
          if (c.termsContentHash !== tt.contentHash) out.push(BLOCKERS.ROLLOVER_TERMS_MISMATCH);
        }
      }
    }
    const fig = f ?? preview;
    const base = {
      investmentId: i.id,
      investmentReference: i.investmentReference,
      investmentVersion: i.version,
      maturityId: m.id,
      currency: i.currency,
      dueDate: isoDay(m.dueDate),
      valueDate: isoDay(valueDate),
      rolloverOptions: [...term.rolloverOptions],
      option,
      sourcePrincipalMinor: principal.toString(),
      grossInterestMinor: m.expectedReturnMinor === null ? null : BigInt(m.expectedReturnMinor).toString(),
      whtPolicyCode: term.withholdingTaxPolicyCode,
      whtPolicyStatus: whtPolicyStatus(term.withholdingTaxPolicyCode),
      whtRateBps: wht?.rateBps ?? null,
      taxableInterestMinor: fig ? fig.taxableInterestMinor.toString() : null,
      taxWithheldMinor: fig ? fig.taxWithheldMinor.toString() : null,
      netInterestMinor: fig ? fig.netInterestMinor.toString() : null,
      newPrincipalMinor: f ? f.newPrincipalMinor.toString() : null,
      cashCreditMinor: f ? f.cashCreditMinor.toString() : null,
      periodicInterestPaidMinor: pp.grossMinor.toString(),
      periodicTaxPaidMinor: pp.taxMinor.toString(),
      remainingInterestMinor: fig ? fig.remainingInterestMinor.toString() : null,
      remainingTaxMinor: fig ? fig.remainingTaxMinor.toString() : null,
      rolloverPrincipalMinor: custom === null ? null : custom.toString(),
      target,
    };
    const blockers = [...new Set(out)];
    const hashable = f && target && !blockers.some((b) => b !== BLOCKERS.ROLLOVER_CONSENT_REQUIRED && b !== BLOCKERS.ROLLOVER_CONSENT_INVALID && b !== BLOCKERS.ROLLOVER_TERMS_MISMATCH);
    const quoteHash = hashable
      ? quoteHashOf('ROLLOVER', {
          investmentId: base.investmentId,
          investmentVersion: base.investmentVersion,
          maturityId: base.maturityId,
          maturityVersion: m.version,
          valueDate: base.valueDate,
          option: base.option,
          sourcePrincipalMinor: base.sourcePrincipalMinor,
          grossInterestMinor: base.grossInterestMinor,
          whtPolicyCode: base.whtPolicyCode,
          whtRateBps: base.whtRateBps,
          taxWithheldMinor: base.taxWithheldMinor,
          newPrincipalMinor: base.newPrincipalMinor,
          cashCreditMinor: base.cashCreditMinor,
          targetTermVersionId: target!.productTermVersionId,
          targetContentHash: target!.contentHash,
          newMaturityDate: target!.newMaturityDate,
          // 0.5.0 fields join the hash only when they apply, so 0.4.0-shaped quotes keep their hash.
          ...(custom !== null ? { rolloverPrincipalMinor: base.rolloverPrincipalMinor } : {}),
          ...(pp.settled > 0 ? { periodicInterestPaidMinor: base.periodicInterestPaidMinor, periodicTaxPaidMinor: base.periodicTaxPaidMinor } : {}),
        })
      : null;
    return { blockers, quote: { ...base, quoteHash }, figures: f, wht };
  }

  // ── 0.5.0 periodic interest (DEC-2 #1, POL-19) ────────────────────────────

  /** Interest / tax already credited by SETTLED periods of an investment, and how many periods are settled / still scheduled. */
  async periodicPaid(db: Tx, investmentId: string): Promise<{ grossMinor: bigint; taxMinor: bigint; settled: number; unsettled: number }> {
    const rows = await db.investmentInterestPeriod.findMany({ where: { investmentId }, select: { status: true, grossInterestMinor: true, taxWithheldMinor: true } });
    let grossMinor = 0n;
    let taxMinor = 0n;
    let settled = 0;
    for (const r of rows) {
      if (r.status !== 'SETTLED') continue;
      settled++;
      grossMinor += BigInt(r.grossInterestMinor ?? 0n);
      taxMinor += BigInt(r.taxWithheldMinor ?? 0n);
    }
    return { grossMinor, taxMinor, settled, unsettled: rows.length - settled };
  }

  /** Schedules the interim periods of a BOOKED investment on its term calendar (MONTHLY / QUARTERLY; none otherwise). */
  private async schedulePeriods(
    tx: Tx,
    inv: { id: string; investmentAccountId: string; currency: string; startDate: Date | null; maturityDate: Date | null },
    term: { interestPaymentFrequency: string; calculationPolicyCode: string | null },
    approvalId: string,
  ): Promise<number> {
    const months = FREQUENCY_MONTHS[term.interestPaymentFrequency];
    if (!months || !term.calculationPolicyCode || !inv.startDate || !inv.maturityDate) return 0;
    const schedule = periodSchedule(inv.startDate, inv.maturityDate, months);
    for (const s of schedule) {
      const id = randomUUID();
      const v: InterestPeriodValues = {
        investmentId: inv.id,
        investmentAccountId: inv.investmentAccountId,
        currency: inv.currency,
        sequence: s.sequence,
        periodStart: s.periodStart,
        periodEnd: s.periodEnd,
        calculationPolicyCode: term.calculationPolicyCode,
        status: 'SCHEDULED',
        principalMinor: null,
        cumulativeGrossMinor: null,
        priorGrossMinor: null,
        grossInterestMinor: null,
        whtPolicyCode: null,
        whtRateBps: null,
        cumulativeTaxMinor: null,
        priorTaxMinor: null,
        taxWithheldMinor: null,
        settlementJournalId: null,
        settlementApprovalId: null,
        settledAt: null,
        scheduleApprovalId: approvalId,
        version: 1,
      };
      await tx.investmentInterestPeriod.create({ data: { id, ...v, authzEvidence: this.evidence.seal('investment_interest_periods', 'I', id, interestPeriodClaims(v), { approval: approvalId }) } });
    }
    return schedule.length;
  }

  /**
   * Server-authoritative figures of one interim interest period (cumulative-difference method on the OUTSTANDING principal:
   * period = interest(start → periodEnd) − interest already credited; WHT on gross, cumulative, no penalty). Computed at
   * request time (bound into the payload), under lock at approval, and re-derived by the database at settlement.
   */
  async interestPeriodContext(db: Tx, id: string, now: Date, lock = false): Promise<{ blockers: Blocker[]; quote: InterestPeriodQuote | null; figures: PeriodFigures | null; wht: WhtResolution | null }> {
    const none = (b: Blocker[]) => ({ blockers: b, quote: null, figures: null, wht: null });
    const per = await db.investmentInterestPeriod.findUnique({ where: { id } });
    if (!per || per.status !== 'SCHEDULED') return none([BLOCKERS.INTEREST_PERIOD_NOT_SCHEDULED]);
    if (lock) await db.$queryRaw`SELECT "id" FROM "investments" WHERE "id" = ${per.investmentId}::uuid FOR UPDATE`;
    const i = await db.investment.findUnique({ where: { id: per.investmentId } });
    if (!i || i.status !== 'BOOKED' || i.amountInvestedMinor === null || !i.startDate) return none([BLOCKERS.INVESTMENT_NOT_BOOKED]);
    const term = await db.productTermVersion.findUniqueOrThrow({ where: { id: i.productTermVersionId } });
    const out: Blocker[] = [];
    if (utcDate(now).getTime() < per.periodEnd.getTime()) out.push(BLOCKERS.INTEREST_PERIOD_NOT_DUE);
    if ((await db.investmentInterestPeriod.count({ where: { investmentId: i.id, sequence: { lt: per.sequence }, status: { not: 'SETTLED' } } })) > 0) out.push(BLOCKERS.PREVIOUS_INTEREST_PERIOD_UNPAID);
    if (term.annualRateBps === null || !knownPolicy(per.calculationPolicyCode)) out.push(BLOCKERS.POLICY_NOT_CONFIGURED);
    out.push(...calculationPolicyBlockers(per.calculationPolicyCode, this.synthetic));
    out.push(...(term.withholdingTaxPolicyCode === null ? [BLOCKERS.TAX_POLICY_NOT_CONFIRMED] : taxBlockers(term.withholdingTaxPolicyCode, this.synthetic)));
    const m = await db.investmentMaturity.findUnique({ where: { investmentId: i.id }, select: { id: true } });
    if (await this.conflicting(db, i.id, m?.id ?? null, 'INTEREST_PAYMENT_SETTLEMENT')) out.push(BLOCKERS.CONFLICTING_REQUEST_PENDING);
    const wht = this.whtOf(term.withholdingTaxPolicyCode);
    if (!wht || wht.status === 'UNCONFIRMED' || term.annualRateBps === null || !knownPolicy(per.calculationPolicyCode)) return { blockers: [...new Set(out)], quote: null, figures: null, wht };
    const prior = await db.investmentInterestPeriod.findMany({ where: { investmentId: i.id, status: 'SETTLED' }, select: { grossInterestMinor: true, taxWithheldMinor: true } });
    const priorG = prior.reduce((a, r) => a + BigInt(r.grossInterestMinor ?? 0n), 0n);
    const priorT = prior.reduce((a, r) => a + BigInt(r.taxWithheldMinor ?? 0n), 0n);
    const principal = BigInt(i.amountInvestedMinor) - BigInt(i.redeemedPrincipalMinor);
    let f: PeriodFigures;
    try {
      f = periodFigures(per.calculationPolicyCode, principal, term.annualRateBps, i.startDate, per.periodStart, per.periodEnd, { grossMinor: priorG, taxMinor: priorT }, wht);
    } catch (e) {
      if (!(e instanceof InterestError)) throw e;
      return { blockers: [...new Set([...out, BLOCKERS.DEDUCTIONS_EXCEED_INTEREST])], quote: null, figures: null, wht };
    }
    if (f.grossInterestMinor < 1n) out.push(BLOCKERS.DEDUCTIONS_EXCEED_INTEREST);
    const quote: InterestPeriodQuote = {
      periodId: per.id,
      investmentId: i.id,
      sequence: per.sequence,
      periodStart: isoDay(per.periodStart),
      periodEnd: isoDay(per.periodEnd),
      calculationPolicyCode: per.calculationPolicyCode,
      principalMinor: principal.toString(),
      cumulativeGrossMinor: f.cumulativeGrossMinor.toString(),
      priorGrossMinor: f.priorGrossMinor.toString(),
      grossInterestMinor: f.grossInterestMinor.toString(),
      whtPolicyCode: wht.code,
      whtRateBps: f.whtRateBps,
      taxWithheldMinor: f.taxWithheldMinor.toString(),
      netInterestMinor: f.netInterestMinor.toString(),
    };
    return { blockers: [...new Set(out)], quote, figures: f, wht };
  }

  /**
   * INTEREST_PAYMENT_SETTLEMENT: credits the period's net interest to investor CASH (2010) — never a bank payment; the
   * investor withdraws separately (WITHDRAWAL, its own approvals). Order (DB-enforced): journal → period SETTLED. Posts once.
   */
  private async interestPeriodEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor, now: Date) {
    const c = await this.interestPeriodContext(tx, req.targetId, now, true);
    if (c.blockers.length) throw blocked(c.blockers);
    if (!c.quote || !c.figures || !c.wht || INTEREST_PERIOD_BOUND_FIELDS.some((k) => p[k] !== c.quote![k])) throw blocked([BLOCKERS.QUOTE_CHANGED]);
    const q = c.quote;
    const f = c.figures;
    const per = await tx.investmentInterestPeriod.findUniqueOrThrow({ where: { id: req.targetId } });
    const j = await this.postJournal(
      tx,
      { currency: per.currency, sourceType: 'INTEREST_PAYMENT', sourceId: per.id, postingTemplate: 'INTEREST_PAYMENT_SETTLED', approvalRequestId: req.id, reversalOfJournalId: null },
      interestPaymentLines(per.investmentId, per.investmentAccountId, f.grossInterestMinor, f.taxWithheldMinor),
      req.id,
    );
    const np = {
      ...per,
      status: 'SETTLED',
      principalMinor: BigInt(q.principalMinor),
      cumulativeGrossMinor: f.cumulativeGrossMinor,
      priorGrossMinor: f.priorGrossMinor,
      grossInterestMinor: f.grossInterestMinor,
      whtPolicyCode: c.wht.code,
      whtRateBps: f.whtRateBps,
      cumulativeTaxMinor: f.cumulativeTaxMinor,
      priorTaxMinor: f.priorTaxMinor,
      taxWithheldMinor: f.taxWithheldMinor,
      settlementJournalId: j.id,
      settlementApprovalId: req.id,
      settledAt: now,
      version: per.version + 1,
    };
    await tx.investmentInterestPeriod.update({
      where: { id: per.id },
      data: {
        status: np.status,
        principalMinor: np.principalMinor,
        cumulativeGrossMinor: np.cumulativeGrossMinor,
        priorGrossMinor: np.priorGrossMinor,
        grossInterestMinor: np.grossInterestMinor,
        whtPolicyCode: np.whtPolicyCode,
        whtRateBps: np.whtRateBps,
        cumulativeTaxMinor: np.cumulativeTaxMinor,
        priorTaxMinor: np.priorTaxMinor,
        taxWithheldMinor: np.taxWithheldMinor,
        settlementJournalId: j.id,
        settlementApprovalId: req.id,
        settledAt: now,
        version: np.version,
        updatedAt: now,
        authzEvidence: this.evidence.seal('investment_interest_periods', 'U', per.id, interestPeriodClaims(np), { approval: req.id }),
      },
    });
    const result = {
      periodId: per.id,
      investmentId: per.investmentId,
      sequence: per.sequence,
      periodStart: q.periodStart,
      periodEnd: q.periodEnd,
      status: 'SETTLED',
      version: np.version,
      journalId: j.id,
      journalReference: j.journalReference,
      principalMinor: q.principalMinor,
      grossInterestMinor: q.grossInterestMinor,
      whtPolicyCode: q.whtPolicyCode,
      whtRateBps: q.whtRateBps,
      taxWithheldMinor: q.taxWithheldMinor,
      netInterestMinor: q.netInterestMinor,
    };
    await this.record(tx, actor, 'INTEREST_PAYMENT_SETTLED', 'investment_interest_period', per.id, req, result);
    return result;
  }

  private async transactionBlockers(db: Tx, action: A4A5ApprovalAction, id: string, payload: Payload | null, lock: boolean): Promise<Blocker[]> {
    const t = await db.financialTransaction.findUnique({ where: { id } });
    if (!t) return [BLOCKERS.TRANSACTION_NOT_DRAFT];
    const amount = BigInt(t.amountMinor);
    if (action === 'TRANSACTION_APPROVE') {
      if (t.status !== 'DRAFT') return [BLOCKERS.TRANSACTION_NOT_DRAFT];
      const elig = await accountEligibility(db, t.investmentAccountId, { currency: t.currency, lockSource: lock });
      const out = [...elig.blockers];
      if (t.type === 'WITHDRAWAL') {
        const pos = await positionOf(db, t.investmentAccountId, t.currency, lock);
        if (pos.available < amount) out.push(BLOCKERS.INSUFFICIENT_AVAILABLE_BALANCE);
      }
      return out;
    }
    if (action === 'TRANSACTION_REVERSE') {
      if (t.status === 'REVERSED') return [BLOCKERS.TRANSACTION_ALREADY_REVERSED];
      if (t.status !== 'POSTED') return [BLOCKERS.TRANSACTION_NOT_POSTED];
      if (payload && !(REVERSAL_REASONS as readonly string[]).includes(String(payload.reasonCode))) return [BLOCKERS.NO_CHANGE];
      if (t.type === 'DEPOSIT') {
        const pos = await positionOf(db, t.investmentAccountId, t.currency, lock);
        if (pos.available < amount) return [BLOCKERS.INSUFFICIENT_AVAILABLE_BALANCE];
      }
      return [];
    }
    // TRANSACTION_SETTLE
    if (t.status !== 'AWAITING_SETTLEMENT') return [BLOCKERS.TRANSACTION_NOT_AWAITING_SETTLEMENT];
    if (!payload) return [];
    if (payload.outcome === 'FAILED') {
      return (SETTLEMENT_FAILURE_CODES as readonly string[]).includes(String(payload.failureCode)) ? [] : [BLOCKERS.SETTLEMENT_EVIDENCE_REQUIRED];
    }
    const out: Blocker[] = [];
    if (payload.outcome !== 'SETTLED' || typeof payload.referenceDigest !== 'string' || typeof payload.evidenceReference !== 'string') return [BLOCKERS.SETTLEMENT_EVIDENCE_REQUIRED];
    if (payload.counterpartyAttested !== true) out.push(BLOCKERS.THIRD_PARTY_FUNDING_NOT_SUPPORTED);
    if (String(payload.amountMinor) !== amount.toString()) out.push(BLOCKERS.SETTLEMENT_AMOUNT_MISMATCH);
    if (payload.currency !== t.currency) out.push(BLOCKERS.SETTLEMENT_CURRENCY_MISMATCH);
    // CC-17: new evidence is always digested under the CURRENT key, and every registered key must still be configured.
    // Exception: evidence bound to an imported statement line is digested under THAT line's key while the key is still
    // configured, so a line imported before a rotation still reconciles (the line check below re-verifies the binding).
    const keyring = this.config.a4a5.referenceKeyring;
    const keyOk =
      keyring.length > 0 &&
      (payload.referenceKeyId === keyring[0].keyId || (typeof payload.statementLineId === 'string' && keyring.some((k) => k.keyId === payload.referenceKeyId)));
    if (!keyOk) out.push(BLOCKERS.REFERENCE_KEY_ROTATED);
    else out.push(...(await referenceKeyBlockers(db, keyring)));
    // CC-15: when the A3 account is no longer transactable the evidence is RECORDED (FAILED / ACCOUNT_NOT_TRANSACTABLE)
    // instead of posted — the source-binding blockers below apply only to a movement that will post.
    const transactable = await this.accountTransactable(db, t.investmentAccountId, t.currency, lock);
    if (transactable) {
      // D-11: bound to the SPECIFIC current VERIFIED A3 bank record (id + version), re-read under lock at approval.
      const elig = await accountEligibility(db, t.investmentAccountId, { lockSource: lock });
      const bank = verifiedBank(elig.facts);
      if (lock && typeof payload.bankRecordId === 'string') {
        await db.$queryRaw`SELECT "id" FROM "bank_account_records" WHERE "id" = ${payload.bankRecordId}::uuid FOR SHARE`;
      }
      if (!bank || bank.id !== payload.bankRecordId || bank.version !== payload.bankRecordVersion) out.push(BLOCKERS.SETTLEMENT_SOURCE_MISMATCH);
      if (t.type === 'WITHDRAWAL' && (t.payoutBankRecordId !== payload.bankRecordId || t.payoutBankRecordVersion !== payload.bankRecordVersion)) out.push(BLOCKERS.PAYOUT_BANK_RECORD_CHANGED);
    }
    // A reference already SETTLED under ANY configured key (the current digest, or the digests under previous keys computed
    // at request time) can never settle again; the database enforces the same-key case (partial unique index + trigger).
    const digests = [{ keyId: String(payload.referenceKeyId), digest: String(payload.referenceDigest) }, ...priorDigests(payload)];
    if (lock) {
      // Serialise settlements of the same reference across keys (the unique index covers one key id only): every request
      // carries the digest under every configured key, so two requests for one reference share at least one lock.
      for (const d of [...digests].sort((a, b) => `${a.keyId}:${a.digest}`.localeCompare(`${b.keyId}:${b.digest}`))) {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`a4a5-ref:${d.keyId}:${d.digest}`}, 0))`;
      }
    }
    const dup = await db.financialSettlement.findFirst({ where: { outcome: 'SETTLED', OR: digests.map((d) => ({ referenceKeyId: d.keyId, referenceDigest: d.digest })) }, select: { id: true } });
    if (dup) out.push(BLOCKERS.DUPLICATE_SETTLEMENT_REFERENCE);
    if (typeof payload.statementLineId === 'string') {
      const l = await db.bankStatementLine.findUnique({ where: { id: payload.statementLineId } });
      const used = l ? await db.financialSettlement.findFirst({ where: { statementLineId: l.id, outcome: 'SETTLED' }, select: { id: true } }) : null;
      if (
        !l ||
        used ||
        l.duplicateOfLineId !== null ||
        BigInt(l.amountMinor) !== amount ||
        l.currency !== t.currency ||
        l.referenceDigest !== payload.referenceDigest ||
        l.referenceKeyId !== payload.referenceKeyId ||
        l.direction !== (t.type === 'DEPOSIT' ? 'CREDIT' : 'DEBIT')
      ) {
        out.push(BLOCKERS.RECONCILIATION_MISMATCH);
      }
    }
    return out;
  }

  private async reconciliationBlockers(db: Tx, action: A4A5ApprovalAction, id: string, payload: Payload | null): Promise<Blocker[]> {
    const r = await db.reconciliationItem.findUnique({ where: { id } });
    if (!r) return [BLOCKERS.RECONCILIATION_NOT_OPEN];
    if (action === 'RECONCILIATION_RESOLVE') {
      if (!['UNMATCHED', 'CANDIDATE', 'EXCEPTION'].includes(r.status)) return [BLOCKERS.RECONCILIATION_NOT_OPEN];
      if (payload && !(RECONCILIATION_RESOLUTIONS as readonly string[]).includes(String(payload.resolutionCode))) return [BLOCKERS.NO_CHANGE];
      return [];
    }
    const matchable = ['UNMATCHED', 'CANDIDATE'].includes(r.status) || (r.status === 'EXCEPTION' && r.mismatchReasonCode === 'SETTLEMENT_NOT_POSTED');
    if (!matchable) return [BLOCKERS.RECONCILIATION_NOT_OPEN];
    if (!payload) return [];
    const txId = typeof payload.transactionId === 'string' ? payload.transactionId : null;
    const t = txId ? await db.financialTransaction.findUnique({ where: { id: txId } }) : null;
    if (!t || t.status !== 'POSTED') return [BLOCKERS.TRANSACTION_NOT_POSTED];
    const [line, settlement, other] = await Promise.all([
      db.bankStatementLine.findUnique({ where: { id: r.statementLineId } }),
      db.financialSettlement.findFirst({ where: { transactionId: t.id, outcome: 'SETTLED' } }),
      db.reconciliationItem.findFirst({ where: { matchedTransactionId: t.id, status: 'MATCHED' }, select: { id: true } }),
    ]);
    if (other) return [BLOCKERS.TRANSACTION_ALREADY_MATCHED];
    if (
      !line ||
      !settlement ||
      BigInt(line.amountMinor) !== BigInt(t.amountMinor) ||
      line.currency !== t.currency ||
      line.referenceDigest !== settlement.referenceDigest ||
      line.referenceKeyId !== settlement.referenceKeyId ||
      line.direction !== (t.type === 'DEPOSIT' ? 'CREDIT' : 'DEBIT')
    ) {
      return [BLOCKERS.RECONCILIATION_MISMATCH];
    }
    return [];
  }

  private adjustmentBlockers(currency: string, payload: Payload | null): Blocker[] {
    if (!(SUPPORTED_CURRENCIES as readonly string[]).includes(currency)) return [BLOCKERS.CURRENCY_NOT_SUPPORTED];
    if (!payload) return [];
    const lines = Array.isArray(payload.journalLines) ? (payload.journalLines as Array<Record<string, unknown>>) : [];
    if (lines.length < 2) return [BLOCKERS.LEDGER_UNBALANCED];
    const out: Blocker[] = [];
    let d = 0n;
    let c = 0n;
    for (const l of lines) {
      if (!(ADJUSTMENT_ALLOWED_ACCOUNTS as readonly string[]).includes(String(l.ledgerAccountCode))) out.push(BLOCKERS.LEDGER_ACCOUNT_NOT_ALLOWED);
      if (!/^[1-9][0-9]{0,14}$/.test(String(l.amountMinor)) || (l.direction !== 'DEBIT' && l.direction !== 'CREDIT')) return [BLOCKERS.LEDGER_UNBALANCED];
      const a = BigInt(String(l.amountMinor));
      if (l.direction === 'DEBIT') d += a;
      else c += a;
    }
    if (d !== c || d === 0n) out.push(BLOCKERS.LEDGER_UNBALANCED);
    return out;
  }

  /** The database's a4a5_account_transactable() (ACTIVE, not JOINT, owner not deactivated, account currency); `lock` = FOR SHARE. */
  async accountTransactable(db: Tx, accountId: string, currency: string, lock: boolean): Promise<boolean> {
    if (lock) await db.$queryRaw`SELECT "id" FROM "investment_accounts" WHERE "id" = ${accountId}::uuid FOR SHARE`;
    const rows = await db.$queryRaw<Array<{ ok: boolean }>>`SELECT "a4a5_account_transactable"(${accountId}::uuid, ${currency}) AS ok`;
    return rows[0]?.ok === true;
  }

  // ── Effects ─────────────────────────────────────────────────────────────

  async execute(tx: Tx, req: RequestRow, actor: Actor, now: Date): Promise<Record<string, unknown>> {
    const p = (req.payload ?? {}) as Payload;
    switch (req.action as A4A5ApprovalAction) {
      case 'PRODUCT_APPROVE':
      case 'PRODUCT_PUBLISH':
      case 'PRODUCT_DEACTIVATE':
      case 'PRODUCT_TERMS_CHANGE':
        return this.productEffect(tx, req, p, actor, now);
      case 'INVESTMENT_APPROVE':
      case 'INVESTMENT_FUNDING_VERIFY':
      case 'INVESTMENT_FUNDING_RELEASE':
      case 'INVESTMENT_BOOK':
        return this.investmentEffect(tx, req, p, actor, now);
      case 'MATURITY_SETTLEMENT':
        return this.maturityEffect(tx, req, actor, now);
      case 'INTEREST_PAYMENT_SETTLEMENT':
        return this.interestPeriodEffect(tx, req, p, actor, now);
      case 'INVESTMENT_REDEMPTION':
        return this.redemptionEffect(tx, req, p, actor, now);
      case 'INVESTMENT_ROLLOVER':
        return this.rolloverEffect(tx, req, p, actor, now);
      case 'TRANSACTION_APPROVE':
      case 'TRANSACTION_SETTLE':
      case 'TRANSACTION_REVERSE':
        return this.transactionEffect(tx, req, p, actor, now);
      case 'RECONCILIATION_MATCH':
      case 'RECONCILIATION_RESOLVE':
        return this.reconciliationEffect(tx, req, p, actor, now);
      case 'LEDGER_ADJUSTMENT':
        return this.adjustmentEffect(tx, req, p, actor);
      case 'WHT_REMITTANCE_AUTHORIZE':
      case 'WHT_REMITTANCE_SETTLE':
      case 'WHT_REMITTANCE_CANCEL':
      case 'WHT_REMITTANCE_CORRECTION':
        return this.whtEffect(tx, req, p, actor, now);
      default:
        throw new Error(`Unsupported A4/A5 action ${req.action}`);
    }
  }

  private async record(tx: Tx, actor: Actor, action: string, targetType: string, targetId: string, req: RequestRow, details: Record<string, unknown>, reasonCode?: string | null) {
    await this.audit.record(tx, {
      actorKind: 'STAFF',
      actorStaffId: actor.staffId,
      sessionId: actor.sessionId,
      action,
      targetType,
      targetId,
      outcome: 'SUCCESS',
      reasonCode: reasonCode ?? null,
      requestId: actor.requestId ?? null,
      details: { approvalRequestId: req.id, ...details },
    });
  }

  /** One balanced journal + its entries, in this transaction (the deferred DB check verifies balance and template at commit). */
  async postJournal(tx: Tx, j: Omit<JournalValues, 'journalReference' | 'entriesDigest'>, lines: EntryLine[], approvalId: string) {
    const id = randomUUID();
    const values: JournalValues = { ...j, journalReference: newReference('SFL'), entriesDigest: entriesDigest(lines) };
    await tx.ledgerJournal.create({
      data: { id, ...values, authzEvidence: this.evidence.seal('ledger_journals', 'I', id, journalClaims(values), { approval: approvalId }) },
    });
    await tx.ledgerEntry.createMany({
      data: lines.map((l, n) => ({
        id: randomUUID(),
        journalId: id,
        lineNo: n + 1,
        ledgerAccountCode: l.account,
        direction: l.direction,
        amountMinor: l.amount,
        currency: j.currency,
        investmentAccountId: l.investmentAccountId,
        investmentId: l.investmentId,
      })),
    });
    return { id, journalReference: values.journalReference };
  }

  private async productEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor, now: Date) {
    const before = await tx.product.findUniqueOrThrow({ where: { id: req.targetId } });
    const next = { ...before, version: before.version + 1, lastChangeApprovalId: req.id };
    let auditAction = 'PRODUCT_APPROVED';
    let termVersionId: string | null = null;
    if (req.action === 'PRODUCT_APPROVE') {
      const draft = await tx.productTermVersion.findFirstOrThrow({ where: { productId: before.id, status: 'DRAFT' } });
      const t = { ...draft, status: 'APPROVED', approvedAt: now, approvedByStaffId: actor.staffId, approvalRequestId: req.id };
      await tx.productTermVersion.update({
        where: { id: draft.id },
        data: { status: t.status, approvedAt: now, approvedByStaffId: actor.staffId, approvalRequestId: req.id, authzEvidence: this.evidence.seal('product_term_versions', 'U', draft.id, termClaims(t), { approval: req.id }) },
      });
      next.status = 'APPROVED';
      termVersionId = draft.id;
    } else if (req.action === 'PRODUCT_PUBLISH') {
      next.status = 'PUBLISHED';
      next.publishedTermVersionId = String(p.productTermVersionId);
      next.publishedAt = now;
      termVersionId = next.publishedTermVersionId;
      auditAction = 'PRODUCT_PUBLISHED';
    } else if (req.action === 'PRODUCT_DEACTIVATE') {
      next.status = 'DEACTIVATED';
      next.deactivatedAt = now;
      auditAction = 'PRODUCT_DEACTIVATED';
    } else {
      const terms = termsFromPayload(p.terms);
      if (!terms) throw blocked([BLOCKERS.TERMS_INCOMPLETE]);
      const max = await tx.productTermVersion.aggregate({ where: { productId: before.id }, _max: { version: true } });
      const id = randomUUID();
      const t = {
        productId: before.id,
        version: (max._max.version ?? 0) + 1,
        status: 'APPROVED',
        ...terms,
        approvedAt: now,
        approvedByStaffId: actor.staffId,
        approvalRequestId: req.id,
        createdByStaffId: req.makerStaffId ?? actor.staffId,
      };
      await tx.productTermVersion.create({ data: { id, ...t, authzEvidence: this.evidence.seal('product_term_versions', 'I', id, termClaims(t), { approval: req.id }) } });
      termVersionId = id;
      auditAction = 'PRODUCT_TERMS_VERSION_ADDED';
    }
    await tx.product.update({
      where: { id: before.id },
      data: {
        status: next.status,
        publishedTermVersionId: next.publishedTermVersionId,
        publishedAt: next.publishedAt,
        deactivatedAt: next.deactivatedAt,
        lastChangeApprovalId: req.id,
        version: next.version,
        authzEvidence: this.evidence.seal('products', 'U', before.id, productClaims(next), { approval: req.id }),
      },
    });
    await this.record(tx, actor, auditAction, 'product', before.id, req, { fromStatus: before.status, toStatus: next.status, version: next.version, termVersionId });
    return { productId: before.id, productReference: before.productReference, fromStatus: before.status, status: next.status, version: next.version, productTermVersionId: termVersionId };
  }

  private async investmentEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor, now: Date) {
    const before = await tx.investment.findUniqueOrThrow({ where: { id: req.targetId } });
    const next = { ...before, version: before.version + 1 };
    const result: Record<string, unknown> = {};
    let auditAction = 'INVESTMENT_APPROVED';
    if (req.action === 'INVESTMENT_APPROVE') {
      next.status = 'FUNDING_PENDING';
      next.approvalRequestId = req.id;
    } else if (req.action === 'INVESTMENT_FUNDING_VERIFY') {
      const id = randomUUID();
      const r = { investmentAccountId: before.investmentAccountId, currency: before.currency, amountMinor: before.requestedAmountMinor, status: 'ACTIVE', sourceType: 'INVESTMENT', sourceId: before.id, approvalRequestId: req.id, closedAt: null, closeApprovalId: null };
      await tx.ledgerReservation.create({ data: { id, ...r, authzEvidence: this.evidence.seal('ledger_reservations', 'I', id, reservationClaims(r), { approval: req.id }) } });
      next.status = 'FUNDED';
      next.fundingApprovalId = req.id;
      result.reservationId = id;
      auditAction = 'INVESTMENT_FUNDED';
    } else if (req.action === 'INVESTMENT_FUNDING_RELEASE') {
      result.reservationId = await this.closeReservation(tx, 'INVESTMENT', before.id, 'RELEASED', req.id, now);
      next.status = 'FUNDING_RELEASED';
      next.releaseApprovalId = req.id;
      next.releasedAt = now;
      auditAction = 'INVESTMENT_FUNDING_RELEASED';
    } else {
      const term = await tx.productTermVersion.findUniqueOrThrow({ where: { id: before.productTermVersionId } });
      const start = utcDate(now);
      const due = addDays(start, term.tenorDays!);
      const principal = BigInt(before.requestedAmountMinor);
      const expected = termInterest(term.calculationPolicyCode, principal, term.annualRateBps!, term.tenorDays!, start, due);
      // Order (DB-enforced): consume the reservation → post the booking journal → schedule the maturity → BOOKED.
      result.reservationId = await this.closeReservation(tx, 'INVESTMENT', before.id, 'CONSUMED', req.id, now);
      const j = await this.postJournal(tx, { currency: before.currency, sourceType: 'INVESTMENT_BOOKING', sourceId: before.id, postingTemplate: 'INVESTMENT_BOOKED', approvalRequestId: req.id, reversalOfJournalId: null }, bookingLines(before), req.id);
      const mid = randomUUID();
      const m = {
        investmentId: before.id,
        investmentAccountId: before.investmentAccountId,
        currency: before.currency,
        dueDate: due,
        principalMinor: principal,
        expectedReturnMinor: expected,
        calculationPolicyCode: term.calculationPolicyCode,
        status: 'SCHEDULED',
        actualReturnMinor: null,
        settlementJournalId: null,
        settledAt: null,
        settlementApprovalId: null,
        scheduleApprovalId: req.id,
        version: 1,
        taxableReturnMinor: null,
        taxWithheldMinor: null,
        whtPolicyCode: null,
        whtRateBps: null,
        periodicInterestPaidMinor: 0n,
        periodicTaxPaidMinor: 0n,
      };
      await tx.investmentMaturity.create({ data: { id: mid, ...m, authzEvidence: this.evidence.seal('investment_maturities', 'I', mid, maturityClaims(m), { approval: req.id }) } });
      Object.assign(next, { status: 'BOOKED', bookingApprovalId: req.id, amountInvestedMinor: principal, startDate: start, maturityDate: due, bookedAt: now });
      Object.assign(result, { journalId: j.id, journalReference: j.journalReference, maturityId: mid, maturityDate: due.toISOString().slice(0, 10), expectedReturnMinor: expected.toString() });
      auditAction = 'INVESTMENT_BOOKED';
    }
    await tx.investment.update({
      where: { id: before.id },
      data: {
        status: next.status,
        approvalRequestId: next.approvalRequestId,
        fundingApprovalId: next.fundingApprovalId,
        releaseApprovalId: next.releaseApprovalId,
        releasedAt: next.releasedAt,
        bookingApprovalId: next.bookingApprovalId,
        amountInvestedMinor: next.amountInvestedMinor,
        startDate: next.startDate,
        maturityDate: next.maturityDate,
        bookedAt: next.bookedAt,
        version: next.version,
        authzEvidence: this.evidence.seal('investments', 'U', before.id, investmentClaims(next), { approval: req.id }),
      },
    });
    if (req.action === 'INVESTMENT_BOOK') {
      // 0.5.0: MONTHLY / QUARTERLY terms — the interim interest periods, scheduled by this booking (after BOOKED: DB-enforced).
      const term = await tx.productTermVersion.findUniqueOrThrow({ where: { id: before.productTermVersionId } });
      result.interestPeriods = await this.schedulePeriods(tx, { ...next, id: before.id }, term, req.id);
    }
    await this.record(tx, actor, auditAction, 'investment', before.id, req, { fromStatus: before.status, toStatus: next.status, version: next.version, ...result }, typeof p.reasonCode === 'string' ? p.reasonCode : null);
    return { investmentId: before.id, investmentReference: before.investmentReference, fromStatus: before.status, status: next.status, version: next.version, ...result };
  }

  private async closeReservation(tx: Tx, sourceType: 'INVESTMENT' | 'WITHDRAWAL', sourceId: string, status: 'CONSUMED' | 'RELEASED', approvalId: string, now: Date): Promise<string> {
    const r = await tx.ledgerReservation.findFirst({ where: { sourceType, sourceId, status: 'ACTIVE' } });
    if (!r) throw blocked([BLOCKERS.RESERVATION_NOT_ACTIVE]);
    const next = { ...r, status, closedAt: now, closeApprovalId: approvalId };
    await tx.ledgerReservation.update({
      where: { id: r.id },
      data: { status, closedAt: now, closeApprovalId: approvalId, authzEvidence: this.evidence.seal('ledger_reservations', 'U', r.id, reservationClaims(next), { approval: approvalId }) },
    });
    return r.id;
  }

  private async maturityEffect(tx: Tx, req: RequestRow, actor: Actor, now: Date) {
    const m = await tx.investmentMaturity.findUniqueOrThrow({ where: { id: req.targetId } });
    const inv = await tx.investment.findUniqueOrThrow({ where: { id: m.investmentId } });
    const term = await tx.productTermVersion.findUniqueOrThrow({ where: { id: inv.productTermVersionId } });
    const principal = BigInt(m.principalMinor);
    const ret = BigInt(m.expectedReturnMinor!);
    // 0.4.0: withholding tax on the interest (POL-16; production requires a CONFIRMED policy — checked by the precheck).
    const wht = this.whtOf(term.withholdingTaxPolicyCode);
    const usable = wht !== null && wht.status !== 'UNCONFIRMED';
    // 0.5.0: policy rounding; periodic interest already credited is deducted, so the journal posts only the remainder.
    const pp = await this.periodicPaid(tx, inv.id);
    if (pp.unsettled > 0) throw blocked([BLOCKERS.INTEREST_PERIOD_UNPAID]);
    const rounding = knownPolicy(m.calculationPolicyCode) ? roundingOf(m.calculationPolicyCode) : 'FLOOR';
    const f = maturityFigures(principal, ret, usable ? wht : null, rounding, { grossMinor: pp.grossMinor, taxMinor: pp.taxMinor });
    const j = await this.postJournal(
      tx,
      { currency: m.currency, sourceType: 'MATURITY_SETTLEMENT', sourceId: m.id, postingTemplate: 'MATURITY_SETTLED', approvalRequestId: req.id, reversalOfJournalId: null },
      maturityLines(inv.id, m.investmentAccountId, principal, f.remainingInterestMinor, f.remainingTaxMinor),
      req.id,
    );
    const tax = usable
      ? { taxableReturnMinor: f.taxableInterestMinor, taxWithheldMinor: f.taxWithheldMinor, whtPolicyCode: wht.code, whtRateBps: wht.rateBps }
      : { taxableReturnMinor: null, taxWithheldMinor: null, whtPolicyCode: null, whtRateBps: null };
    const periodic = { periodicInterestPaidMinor: pp.grossMinor, periodicTaxPaidMinor: pp.taxMinor };
    const nm = { ...m, status: 'SETTLED', actualReturnMinor: ret, settlementJournalId: j.id, settledAt: now, settlementApprovalId: req.id, version: m.version + 1, ...tax, ...periodic };
    await tx.investmentMaturity.update({
      where: { id: m.id },
      data: {
        status: nm.status,
        actualReturnMinor: ret,
        settlementJournalId: j.id,
        settledAt: now,
        settlementApprovalId: req.id,
        version: nm.version,
        ...tax,
        ...periodic,
        authzEvidence: this.evidence.seal('investment_maturities', 'U', m.id, maturityClaims(nm), { approval: req.id }),
      },
    });
    const ni = { ...inv, status: 'MATURED', maturityApprovalId: req.id, maturedAt: now, version: inv.version + 1 };
    await tx.investment.update({
      where: { id: inv.id },
      data: { status: 'MATURED', maturityApprovalId: req.id, maturedAt: now, version: ni.version, authzEvidence: this.evidence.seal('investments', 'U', inv.id, investmentClaims(ni), { approval: req.id, maturity: m.id }) },
    });
    const amounts = {
      principalMinor: principal.toString(),
      actualReturnMinor: ret.toString(),
      taxableReturnMinor: tax.taxableReturnMinor === null ? null : tax.taxableReturnMinor.toString(),
      taxWithheldMinor: tax.taxWithheldMinor === null ? null : tax.taxWithheldMinor.toString(),
      whtPolicyCode: tax.whtPolicyCode,
      whtRateBps: tax.whtRateBps,
      netPayableMinor: f.netPayableMinor.toString(),
      periodicInterestPaidMinor: pp.grossMinor.toString(),
      periodicTaxPaidMinor: pp.taxMinor.toString(),
      creditedNowMinor: f.remainingNetPayableMinor.toString(),
    };
    await this.record(tx, actor, 'MATURITY_SETTLED', 'investment_maturity', m.id, req, { investmentId: inv.id, journalId: j.id, returnMinor: ret.toString(), ...amounts });
    return { maturityId: m.id, investmentId: inv.id, status: 'SETTLED', journalId: j.id, journalReference: j.journalReference, ...amounts, version: nm.version };
  }

  /**
   * INVESTMENT_REDEMPTION (POL-04): the quote is recomputed under lock (precheck) and must equal the approved quoteHash.
   * Order (DB-enforced): redemption record → journal → maturity (PARTIAL: rescheduled on the remaining principal; FULL:
   * REDEEMED) → investment (PARTIAL: BOOKED, outstanding reduced; FULL: REDEEMED). Posts once; no payout.
   */
  private async redemptionEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor, now: Date) {
    const amount = BigInt(String(p.principalMinor));
    const c = await this.redemptionContext(tx, req.targetId, amount, now, true);
    if (c.blockers.length) throw blocked(c.blockers);
    if (!c.quote?.quoteHash || c.quote.quoteHash !== p.quoteHash || !c.figures || !c.wht) throw blocked([BLOCKERS.QUOTE_CHANGED]);
    const q = c.quote;
    const f = c.figures;
    const inv = await tx.investment.findUniqueOrThrow({ where: { id: req.targetId } });
    const m = await tx.investmentMaturity.findUniqueOrThrow({ where: { id: q.maturityId } });
    const rid = randomUUID();
    const r: RedemptionValues = {
      redemptionReference: newReference('SFR'),
      investmentId: inv.id,
      investmentAccountId: inv.investmentAccountId,
      maturityId: m.id,
      currency: inv.currency,
      type: f.type,
      valueDate: new Date(`${q.valueDate}T00:00:00.000Z`),
      daysElapsed: f.daysElapsed,
      annualRateBps: q.annualRateBps,
      calculationPolicyCode: q.calculationPolicyCode,
      principalMinor: f.principalMinor,
      outstandingBeforeMinor: f.outstandingBeforeMinor,
      outstandingAfterMinor: f.outstandingAfterMinor,
      accruedInterestMinor: f.grossInterestMinor,
      penaltyBps: f.penaltyBps,
      penaltyMinor: f.penaltyMinor,
      whtPolicyCode: c.wht.code,
      whtRateBps: f.whtRateBps,
      taxableInterestMinor: f.taxableInterestMinor,
      taxWithheldMinor: f.taxWithheldMinor,
      netPayableMinor: f.netPayableMinor,
      quoteHash: q.quoteHash!,
      investmentVersion: inv.version,
      maturityVersion: m.version,
      approvalRequestId: req.id,
      requestedByStaffId: req.makerStaffId!,
      approvedByStaffId: actor.staffId,
    };
    await tx.investmentRedemption.create({ data: { id: rid, ...r, authzEvidence: this.evidence.seal('investment_redemptions', 'I', rid, redemptionClaims(r), { approval: req.id }) } });
    const j = await this.postJournal(
      tx,
      { currency: inv.currency, sourceType: 'INVESTMENT_REDEMPTION', sourceId: rid, postingTemplate: 'REDEMPTION_SETTLED', approvalRequestId: req.id, reversalOfJournalId: null },
      redemptionLines(inv.id, inv.investmentAccountId, f),
      req.id,
    );
    const full = f.type === 'FULL';
    const nm = full
      ? { ...m, status: 'REDEEMED', settlementJournalId: j.id, settledAt: now, settlementApprovalId: req.id, version: m.version + 1 }
      : { ...m, principalMinor: f.outstandingAfterMinor, expectedReturnMinor: BigInt(q.remainingExpectedReturnMinor!), version: m.version + 1 };
    await tx.investmentMaturity.update({
      where: { id: m.id },
      data: full
        ? { status: 'REDEEMED', settlementJournalId: j.id, settledAt: now, settlementApprovalId: req.id, version: nm.version, authzEvidence: this.evidence.seal('investment_maturities', 'U', m.id, maturityClaims(nm), { approval: req.id }) }
        : { principalMinor: nm.principalMinor, expectedReturnMinor: nm.expectedReturnMinor, version: nm.version, authzEvidence: this.evidence.seal('investment_maturities', 'U', m.id, maturityClaims(nm), { approval: req.id }) },
    });
    const ni = {
      ...inv,
      status: full ? 'REDEEMED' : 'BOOKED',
      redeemedPrincipalMinor: BigInt(inv.redeemedPrincipalMinor) + f.principalMinor,
      closedApprovalId: full ? req.id : null,
      closedAt: full ? now : null,
      version: inv.version + 1,
    };
    await tx.investment.update({
      where: { id: inv.id },
      data: {
        status: ni.status,
        redeemedPrincipalMinor: ni.redeemedPrincipalMinor,
        closedApprovalId: ni.closedApprovalId,
        closedAt: ni.closedAt,
        version: ni.version,
        authzEvidence: this.evidence.seal('investments', 'U', inv.id, investmentClaims(ni), { approval: req.id }),
      },
    });
    const result = {
      redemptionId: rid,
      redemptionReference: r.redemptionReference,
      redemptionType: f.type,
      journalId: j.id,
      journalReference: j.journalReference,
      valueDate: q.valueDate,
      daysElapsed: f.daysElapsed,
      principalMinor: q.principalMinor,
      accruedInterestMinor: q.accruedInterestMinor,
      penaltyBps: f.penaltyBps,
      penaltyMinor: q.penaltyMinor,
      whtPolicyCode: r.whtPolicyCode,
      whtRateBps: r.whtRateBps,
      taxableInterestMinor: q.taxableInterestMinor,
      taxWithheldMinor: q.taxWithheldMinor,
      netPayableMinor: q.netPayableMinor,
      outstandingPrincipalMinor: q.outstandingAfterMinor,
      maturityId: m.id,
      maturityVersion: nm.version,
      remainingExpectedReturnMinor: full ? null : q.remainingExpectedReturnMinor,
      quoteHash: q.quoteHash,
    };
    await this.record(tx, actor, full ? 'INVESTMENT_REDEEMED' : 'INVESTMENT_PARTIALLY_REDEEMED', 'investment', inv.id, req, { fromStatus: inv.status, toStatus: ni.status, version: ni.version, ...result });
    return { investmentId: inv.id, investmentReference: inv.investmentReference, fromStatus: inv.status, status: ni.status, version: ni.version, ...result };
  }

  /**
   * INVESTMENT_ROLLOVER (POL-05): only with recorded consent (captured by the maker, verified by the checker) for the exact
   * target term content. Order (DB-enforced): new BOOKED investment → rollover record → journal → new maturity → source
   * maturity ROLLED_OVER → source investment ROLLED_OVER. Never automatic.
   */
  private async rolloverEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor, now: Date) {
    const c = await this.rolloverContext(tx, req.targetId, p, now, true);
    if (c.blockers.length) throw blocked(c.blockers);
    if (!c.quote?.quoteHash || c.quote.quoteHash !== p.quoteHash || !c.figures || !c.wht || !c.quote.target) throw blocked([BLOCKERS.QUOTE_CHANGED]);
    const q = c.quote;
    const t = q.target!;
    const f = c.figures;
    const consent = p.consent as Record<string, unknown>;
    const src = await tx.investment.findUniqueOrThrow({ where: { id: req.targetId } });
    const m = await tx.investmentMaturity.findUniqueOrThrow({ where: { id: q.maturityId } });
    const tt = await tx.productTermVersion.findUniqueOrThrow({ where: { id: t.productTermVersionId } });
    const start = new Date(`${q.valueDate}T00:00:00.000Z`);
    const due = addDays(start, tt.tenorDays!);
    // 1. the NEW investment, BOOKED at creation (approval = funding = booking = this rollover request).
    const nid = randomUUID();
    const nv = {
      investmentReference: newReference('SFV'),
      investmentAccountId: src.investmentAccountId,
      productId: tt.productId,
      productTermVersionId: tt.id,
      requestedAmountMinor: f.newPrincipalMinor,
      currency: src.currency,
      status: 'BOOKED',
      amountInvestedMinor: f.newPrincipalMinor,
      startDate: start,
      maturityDate: due,
      bookedAt: now,
      maturedAt: null,
      approvalRequestId: req.id,
      fundingApprovalId: req.id,
      bookingApprovalId: req.id,
      maturityApprovalId: null,
      releaseApprovalId: null,
      releasedAt: null,
      createdByStaffId: req.makerStaffId ?? actor.staffId,
      version: 1,
      redeemedPrincipalMinor: 0n,
      closedApprovalId: null,
      closedAt: null,
      rolledOverFromInvestmentId: src.id,
    };
    await tx.investment.create({ data: { id: nid, ...nv, authzEvidence: this.evidence.seal('investments', 'I', nid, investmentClaims(nv), { approval: req.id }) } });
    // 2. the rollover record (consent evidence).
    const rid = randomUUID();
    const r: RolloverValues = {
      sourceInvestmentId: src.id,
      sourceInvestmentVersion: src.version,
      sourceMaturityId: m.id,
      newInvestmentId: nid,
      targetTermVersionId: tt.id,
      investmentAccountId: src.investmentAccountId,
      currency: src.currency,
      option: f.option,
      valueDate: start,
      sourcePrincipalMinor: f.principalMinor,
      grossInterestMinor: f.grossInterestMinor,
      whtPolicyCode: c.wht.code,
      whtRateBps: f.whtRateBps,
      taxableInterestMinor: f.taxableInterestMinor,
      taxWithheldMinor: f.taxWithheldMinor,
      newPrincipalMinor: f.newPrincipalMinor,
      cashCreditMinor: f.cashCreditMinor,
      consentMethod: String(consent.method),
      consentReference: String(consent.reference),
      consentedAt: new Date(String(consent.consentedAt)),
      consentTermsHash: String(consent.termsContentHash),
      consentCapturedByStaffId: req.makerStaffId!,
      consentVerifiedByStaffId: actor.staffId,
      quoteHash: q.quoteHash!,
      approvalRequestId: req.id,
      calculationPolicyCode: m.calculationPolicyCode,
      rolloverPrincipalMinor: f.option === 'CUSTOM_PARTIAL_PRINCIPAL' ? f.newPrincipalMinor : null,
      periodicInterestPaidMinor: f.periodicGrossPaidMinor,
      periodicTaxPaidMinor: f.periodicTaxPaidMinor,
    };
    await tx.investmentRollover.create({ data: { id: rid, ...r, authzEvidence: this.evidence.seal('investment_rollovers', 'I', rid, rolloverClaims(r), { approval: req.id }) } });
    // 3. one balanced journal.
    const j = await this.postJournal(
      tx,
      { currency: src.currency, sourceType: 'INVESTMENT_ROLLOVER', sourceId: rid, postingTemplate: 'ROLLOVER_SETTLED', approvalRequestId: req.id, reversalOfJournalId: null },
      rolloverLines(src.id, nid, src.investmentAccountId, { ...f, grossInterestMinor: f.remainingInterestMinor, taxWithheldMinor: f.remainingTaxMinor }),
      req.id,
    );
    // 4. the new maturity schedule (full tenor of the target term on the new principal).
    const mid = randomUUID();
    const expected = termInterest(tt.calculationPolicyCode, f.newPrincipalMinor, tt.annualRateBps!, tt.tenorDays!, start, due);
    const nm = {
      investmentId: nid,
      investmentAccountId: src.investmentAccountId,
      currency: src.currency,
      dueDate: due,
      principalMinor: f.newPrincipalMinor,
      expectedReturnMinor: expected,
      calculationPolicyCode: tt.calculationPolicyCode,
      status: 'SCHEDULED',
      actualReturnMinor: null,
      settlementJournalId: null,
      settledAt: null,
      settlementApprovalId: null,
      scheduleApprovalId: req.id,
      version: 1,
      taxableReturnMinor: null,
      taxWithheldMinor: null,
      whtPolicyCode: null,
      whtRateBps: null,
      periodicInterestPaidMinor: 0n,
      periodicTaxPaidMinor: 0n,
    };
    await tx.investmentMaturity.create({ data: { id: mid, ...nm, authzEvidence: this.evidence.seal('investment_maturities', 'I', mid, maturityClaims(nm), { approval: req.id }) } });
    // 5. the source maturity closes ROLLED_OVER (interest and tax settled into the rollover journal).
    const sm = {
      ...m,
      status: 'ROLLED_OVER',
      actualReturnMinor: f.grossInterestMinor,
      taxableReturnMinor: f.taxableInterestMinor,
      taxWithheldMinor: f.taxWithheldMinor,
      whtPolicyCode: c.wht.code,
      whtRateBps: f.whtRateBps,
      settlementJournalId: j.id,
      settledAt: now,
      settlementApprovalId: req.id,
      version: m.version + 1,
      periodicInterestPaidMinor: f.periodicGrossPaidMinor,
      periodicTaxPaidMinor: f.periodicTaxPaidMinor,
    };
    await tx.investmentMaturity.update({
      where: { id: m.id },
      data: {
        status: sm.status,
        actualReturnMinor: sm.actualReturnMinor,
        taxableReturnMinor: sm.taxableReturnMinor,
        taxWithheldMinor: sm.taxWithheldMinor,
        whtPolicyCode: sm.whtPolicyCode,
        whtRateBps: sm.whtRateBps,
        settlementJournalId: j.id,
        settledAt: now,
        settlementApprovalId: req.id,
        version: sm.version,
        periodicInterestPaidMinor: sm.periodicInterestPaidMinor,
        periodicTaxPaidMinor: sm.periodicTaxPaidMinor,
        authzEvidence: this.evidence.seal('investment_maturities', 'U', m.id, maturityClaims(sm), { approval: req.id }),
      },
    });
    // 6. the source investment closes ROLLED_OVER.
    const si = { ...src, status: 'ROLLED_OVER', closedApprovalId: req.id, closedAt: now, version: src.version + 1 };
    await tx.investment.update({
      where: { id: src.id },
      data: { status: si.status, closedApprovalId: req.id, closedAt: now, version: si.version, authzEvidence: this.evidence.seal('investments', 'U', src.id, investmentClaims(si), { approval: req.id }) },
    });
    // 7. 0.5.0: the new investment's interim interest periods (MONTHLY / QUARTERLY target terms), scheduled by this rollover.
    const newPeriods = await this.schedulePeriods(tx, { id: nid, investmentAccountId: nv.investmentAccountId, currency: nv.currency, startDate: start, maturityDate: due }, tt, req.id);
    const result = {
      rolloverId: rid,
      option: f.option,
      newInvestmentId: nid,
      newInvestmentReference: nv.investmentReference,
      newMaturityId: mid,
      newMaturityDate: isoDay(due),
      newExpectedReturnMinor: expected.toString(),
      journalId: j.id,
      journalReference: j.journalReference,
      sourcePrincipalMinor: f.principalMinor.toString(),
      grossInterestMinor: f.grossInterestMinor.toString(),
      whtPolicyCode: c.wht.code,
      whtRateBps: f.whtRateBps,
      taxableInterestMinor: f.taxableInterestMinor.toString(),
      taxWithheldMinor: f.taxWithheldMinor.toString(),
      newPrincipalMinor: f.newPrincipalMinor.toString(),
      cashCreditMinor: f.cashCreditMinor.toString(),
      rolloverPrincipalMinor: r.rolloverPrincipalMinor === null ? null : r.rolloverPrincipalMinor.toString(),
      periodicInterestPaidMinor: f.periodicGrossPaidMinor.toString(),
      periodicTaxPaidMinor: f.periodicTaxPaidMinor.toString(),
      remainingInterestMinor: f.remainingInterestMinor.toString(),
      remainingTaxMinor: f.remainingTaxMinor.toString(),
      newInterestPeriods: newPeriods,
      consentMethod: r.consentMethod,
      consentReference: r.consentReference,
      quoteHash: q.quoteHash,
    };
    await this.record(tx, actor, 'INVESTMENT_ROLLED_OVER', 'investment', src.id, req, { fromStatus: src.status, toStatus: si.status, version: si.version, ...result });
    return { investmentId: src.id, investmentReference: src.investmentReference, fromStatus: src.status, status: si.status, version: si.version, ...result };
  }

  private async transactionEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor, now: Date) {
    const before = await tx.financialTransaction.findUniqueOrThrow({ where: { id: req.targetId } });
    const next = { ...before, version: before.version + 1 };
    const amount = BigInt(before.amountMinor);
    const result: Record<string, unknown> = {};
    let auditAction = 'TRANSACTION_APPROVED';
    if (req.action === 'TRANSACTION_APPROVE') {
      if (before.type === 'WITHDRAWAL') {
        const elig = await accountEligibility(tx, before.investmentAccountId, { lockSource: true });
        const bank = verifiedBank(elig.facts);
        if (!bank) throw blocked([BLOCKERS.BANK_DETAILS_NOT_VERIFIED]);
        const id = randomUUID();
        const r = { investmentAccountId: before.investmentAccountId, currency: before.currency, amountMinor: before.amountMinor, status: 'ACTIVE', sourceType: 'WITHDRAWAL', sourceId: before.id, approvalRequestId: req.id, closedAt: null, closeApprovalId: null };
        await tx.ledgerReservation.create({ data: { id, ...r, authzEvidence: this.evidence.seal('ledger_reservations', 'I', id, reservationClaims(r), { approval: req.id }) } });
        next.payoutBankRecordId = bank.id;
        next.payoutBankRecordVersion = bank.version;
        result.reservationId = id;
      }
      next.status = 'AWAITING_SETTLEMENT';
      next.approvalRequestId = req.id;
    } else if (req.action === 'TRANSACTION_SETTLE') {
      const sid = randomUUID();
      // CC-15: re-check A3 eligibility at settlement (account row locked FOR SHARE: a concurrent suspension / closure waits).
      const transactable = p.outcome === 'SETTLED' ? await this.accountTransactable(tx, before.investmentAccountId, before.currency, true) : false;
      const settled = p.outcome === 'SETTLED' && transactable;
      const retained = p.outcome === 'SETTLED' && !transactable;
      let bankBinding: { id: string; version: number } | null = null;
      if (retained) {
        const elig = await accountEligibility(tx, before.investmentAccountId, { lockSource: true });
        const bank = verifiedBank(elig.facts);
        bankBinding = bank && bank.id === p.bankRecordId && bank.version === p.bankRecordVersion ? { id: bank.id, version: bank.version } : null;
      }
      const s = retained
        ? {
            transactionId: before.id,
            outcome: 'FAILED',
            method: String(p.settlementMethod),
            referenceDigest: String(p.referenceDigest),
            referenceMasked: String(p.settlementReferenceMasked),
            valueDate: new Date(`${String(p.valueDate)}T00:00:00.000Z`),
            amountMinor: amount,
            currency: before.currency,
            evidenceReference: String(p.evidenceReference),
            failureCode: SETTLEMENT_FAILURE_ACCOUNT_NOT_TRANSACTABLE,
            statementLineId: typeof p.statementLineId === 'string' ? p.statementLineId : null,
            referenceKeyId: String(p.referenceKeyId),
            bankRecordId: bankBinding?.id ?? null,
            bankRecordVersion: bankBinding?.version ?? null,
            counterpartyAttested: true,
            verifiedByStaffId: actor.staffId,
            approvalRequestId: req.id,
          }
        : settled
        ? {
            transactionId: before.id,
            outcome: 'SETTLED',
            method: String(p.settlementMethod),
            referenceDigest: String(p.referenceDigest),
            referenceMasked: String(p.settlementReferenceMasked),
            valueDate: new Date(`${String(p.valueDate)}T00:00:00.000Z`),
            amountMinor: amount,
            currency: before.currency,
            evidenceReference: String(p.evidenceReference),
            failureCode: null,
            statementLineId: typeof p.statementLineId === 'string' ? p.statementLineId : null,
            referenceKeyId: String(p.referenceKeyId),
            bankRecordId: String(p.bankRecordId),
            bankRecordVersion: Number(p.bankRecordVersion),
            counterpartyAttested: true,
            verifiedByStaffId: actor.staffId,
            approvalRequestId: req.id,
          }
        : {
            transactionId: before.id,
            outcome: 'FAILED',
            method: null,
            referenceDigest: null,
            referenceMasked: null,
            valueDate: null,
            amountMinor: null,
            currency: null,
            evidenceReference: String(p.evidenceReference),
            failureCode: String(p.failureCode),
            statementLineId: null,
            referenceKeyId: null,
            bankRecordId: null,
            bankRecordVersion: null,
            counterpartyAttested: false,
            verifiedByStaffId: actor.staffId,
            approvalRequestId: req.id,
          };
      // Order (DB-enforced): evidence → close the withdrawal reservation → journal (SETTLED only) → POSTED / FAILED.
      await tx.financialSettlement.create({ data: { id: sid, ...s, authzEvidence: this.evidence.seal('financial_settlements', 'I', sid, settlementClaims(s), { approval: req.id }) } });
      if (before.type === 'WITHDRAWAL') result.reservationId = await this.closeReservation(tx, 'WITHDRAWAL', before.id, settled ? 'CONSUMED' : 'RELEASED', req.id, now);
      next.settlementApprovalId = req.id;
      next.occurredAt = now;
      if (settled) {
        const j = await this.postJournal(
          tx,
          { currency: before.currency, sourceType: 'FINANCIAL_TRANSACTION', sourceId: before.id, postingTemplate: before.type === 'DEPOSIT' ? 'DEPOSIT_SETTLED' : 'WITHDRAWAL_SETTLED', approvalRequestId: req.id, reversalOfJournalId: null },
          depositOrWithdrawalLines(before.type, amount, before.investmentAccountId),
          req.id,
        );
        next.status = 'POSTED';
        next.journalId = j.id;
        Object.assign(result, { journalId: j.id, journalReference: j.journalReference });
        auditAction = 'TRANSACTION_POSTED';
      } else {
        next.status = 'FAILED';
        auditAction = 'TRANSACTION_FAILED';
        result.failureCode = s.failureCode;
      }
      result.settlementId = sid;
    } else {
      const original = await tx.ledgerEntry.findMany({ where: { journalId: before.journalId! }, orderBy: { lineNo: 'asc' } });
      const lines: EntryLine[] = original.map((e) => ({
        account: e.ledgerAccountCode,
        direction: e.direction === 'DEBIT' ? 'CREDIT' : 'DEBIT',
        amount: BigInt(e.amountMinor),
        investmentAccountId: e.investmentAccountId,
        investmentId: e.investmentId,
      }));
      const j = await this.postJournal(tx, { currency: before.currency, sourceType: 'REVERSAL', sourceId: before.id, postingTemplate: 'REVERSAL', approvalRequestId: req.id, reversalOfJournalId: before.journalId }, lines, req.id);
      next.status = 'REVERSED';
      next.reversalApprovalId = req.id;
      next.reversalJournalId = j.id;
      next.reversedAt = now;
      Object.assign(result, { reversalJournalId: j.id, journalReference: j.journalReference });
      auditAction = 'TRANSACTION_REVERSED';
    }
    await tx.financialTransaction.update({
      where: { id: before.id },
      data: {
        status: next.status,
        approvalRequestId: next.approvalRequestId,
        payoutBankRecordId: next.payoutBankRecordId,
        payoutBankRecordVersion: next.payoutBankRecordVersion,
        settlementApprovalId: next.settlementApprovalId,
        occurredAt: next.occurredAt,
        journalId: next.journalId,
        reversalApprovalId: next.reversalApprovalId,
        reversalJournalId: next.reversalJournalId,
        reversedAt: next.reversedAt,
        version: next.version,
        authzEvidence: this.evidence.seal('financial_transactions', 'U', before.id, transactionClaims(next), { approval: req.id }),
      },
    });
    await this.record(
      tx,
      actor,
      auditAction,
      'financial_transaction',
      before.id,
      req,
      { fromStatus: before.status, toStatus: next.status, version: next.version, ...result },
      typeof result.failureCode === 'string' ? result.failureCode : typeof p.reasonCode === 'string' ? p.reasonCode : typeof p.failureCode === 'string' ? p.failureCode : null,
    );
    return { transactionId: before.id, transactionReference: before.transactionReference, fromStatus: before.status, status: next.status, version: next.version, ...result };
  }

  private async reconciliationEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor, now: Date) {
    const before = await tx.reconciliationItem.findUniqueOrThrow({ where: { id: req.targetId } });
    const match = req.action === 'RECONCILIATION_MATCH';
    const next = {
      ...before,
      status: match ? 'MATCHED' : 'RESOLVED',
      matchedTransactionId: match ? String(p.transactionId) : before.matchedTransactionId,
      resolutionCode: match ? before.resolutionCode : String(p.resolutionCode),
      resolutionApprovalId: req.id,
      resolvedAt: now,
      version: before.version + 1,
    };
    await tx.reconciliationItem.update({
      where: { id: before.id },
      data: {
        status: next.status,
        matchedTransactionId: next.matchedTransactionId,
        resolutionCode: next.resolutionCode,
        resolutionApprovalId: req.id,
        resolvedAt: now,
        version: next.version,
        authzEvidence: this.evidence.seal('reconciliation_items', 'U', before.id, reconClaims(next), { approval: req.id }),
      },
    });
    await this.record(tx, actor, match ? 'RECONCILIATION_MATCHED' : 'RECONCILIATION_RESOLVED', 'reconciliation_item', before.id, req, { fromStatus: before.status, toStatus: next.status, matchedTransactionId: next.matchedTransactionId });
    return { itemId: before.id, fromStatus: before.status, status: next.status, matchedTransactionId: next.matchedTransactionId, resolution: next.resolutionCode, version: next.version };
  }

  // ── WHT remittance (operational closeout, migration 30) ────────────────────

  /** Pinned-schedule integrity: the database re-derives the hash over the batch's allocations, all still active. */
  private async whtScheduleIntact(db: Tx, batchId: string, scheduleHash: string): Promise<boolean> {
    const [r] = await db.$queryRaw<Array<{ h: string; inactive: number }>>`
      SELECT "wht_schedule_hash"(${batchId}::uuid) AS h,
             (SELECT count(*)::int FROM "wht_remittance_allocations" a WHERE a."batchId" = ${batchId}::uuid AND NOT a."active") AS inactive`;
    return !!r && r.h === scheduleHash && r.inactive === 0;
  }

  /** The policy basis of a batch must still be the one in force: synthetic batches never act in production; a released batch needs the same POL-26 decision. */
  private whtPolicyBasisBlockers(b: { policyBasis: string; releaseDecisionId: string | null; clearingAccountCode: string; authorityCode: string; whtPolicyCode: string }, release: ReleaseState): Blocker[] {
    if (this.synthetic) return [];
    if (b.policyBasis !== 'RELEASE_DECISION') return [BLOCKERS.RELEASE_POLICY_NOT_ACTIVE];
    const d = release.get('POL-26');
    if (!d || d.id !== b.releaseDecisionId) return [BLOCKERS.RELEASE_POLICY_STALE];
    const v = whtReleaseValue(d.approvedValue);
    if (!v) return [BLOCKERS.RELEASE_POLICY_MISMATCH];
    const out: Blocker[] = [];
    if (v.clearingAccountCode !== b.clearingAccountCode) out.push(BLOCKERS.WHT_CLEARING_ACCOUNT_NOT_APPROVED);
    if (!v.authorityCodes.includes(b.authorityCode)) out.push(BLOCKERS.WHT_AUTHORITY_NOT_CONFIGURED);
    if (!v.whtPolicyCodes.includes(b.whtPolicyCode)) out.push(BLOCKERS.WHT_SOURCE_UNCLASSIFIED);
    return out;
  }

  private async whtBlockers(db: Tx, action: A4A5ApprovalAction, id: string, payload: Payload | null, lock: boolean, release: ReleaseState): Promise<Blocker[]> {
    const b = await db.whtRemittanceBatch.findUnique({ where: { id } });
    if (!b) return [BLOCKERS.WHT_BATCH_NOT_DRAFT];
    const pinnedMismatch = !!payload && (payload.batchReference !== b.batchReference || payload.amountMinor !== b.amountMinor.toString() || payload.scheduleHash !== b.scheduleHash || payload.currency !== b.currency);
    if (action === 'WHT_REMITTANCE_CANCEL') {
      if (b.status !== 'DRAFT' && b.status !== 'AUTHORIZED') return [BLOCKERS.WHT_BATCH_TRANSITION];
      if (pinnedMismatch) return [BLOCKERS.WHT_SCHEDULE_MISMATCH];
      if (payload && !(WHT_CANCEL_REASONS as readonly string[]).includes(String(payload.reasonCode))) return [BLOCKERS.NO_CHANGE];
      return [];
    }
    if (action === 'WHT_REMITTANCE_CORRECTION') {
      if (b.status !== 'POSTED') return [BLOCKERS.WHT_BATCH_NOT_POSTED];
      if (pinnedMismatch) return [BLOCKERS.WHT_SCHEDULE_MISMATCH];
      if (payload && !(WHT_CORRECTION_REASONS as readonly string[]).includes(String(payload.reasonCode))) return [BLOCKERS.NO_CHANGE];
      return this.whtPolicyBasisBlockers(b, release).filter((x) => x !== BLOCKERS.WHT_SOURCE_UNCLASSIFIED && x !== BLOCKERS.WHT_AUTHORITY_NOT_CONFIGURED);
    }
    if (action === 'WHT_REMITTANCE_AUTHORIZE') {
      if (b.status !== 'DRAFT') return [BLOCKERS.WHT_BATCH_NOT_DRAFT];
      const out: Blocker[] = [...this.whtPolicyBasisBlockers(b, release)];
      if (pinnedMismatch) out.push(BLOCKERS.WHT_SCHEDULE_MISMATCH);
      if (!(await this.whtScheduleIntact(db, b.id, b.scheduleHash))) out.push(BLOCKERS.WHT_SCHEDULE_STALE);
      return out;
    }
    // WHT_REMITTANCE_SETTLE
    if (b.status !== 'AUTHORIZED') return [BLOCKERS.WHT_BATCH_NOT_AUTHORIZED];
    if (!payload) return [];
    if (pinnedMismatch) return [BLOCKERS.WHT_SCHEDULE_MISMATCH];
    if (payload.outcome === 'FAILED') return (WHT_FAILURE_CODES as readonly string[]).includes(String(payload.failureCode)) ? [] : [BLOCKERS.WHT_BANK_DEBIT_REQUIRED];
    if (payload.outcome !== 'POSTED' || typeof payload.statementLineId !== 'string' || typeof payload.referenceDigest !== 'string' || typeof payload.evidenceReference !== 'string') {
      return [BLOCKERS.WHT_BANK_DEBIT_REQUIRED];
    }
    const out: Blocker[] = [...this.whtPolicyBasisBlockers(b, release)];
    const keyring = this.config.a4a5.referenceKeyring;
    if (keyring.length === 0 || !keyring.some((k) => k.keyId === payload.referenceKeyId)) out.push(BLOCKERS.REFERENCE_KEY_ROTATED);
    else out.push(...(await referenceKeyBlockers(db, keyring)));
    const digests = [{ keyId: String(payload.referenceKeyId), digest: String(payload.referenceDigest) }, ...priorDigests(payload)];
    if (lock) {
      // Same reference locks as TRANSACTION_SETTLE: a remittance and a settlement of one bank reference serialise.
      for (const d of [...digests].sort((x, y) => `${x.keyId}:${x.digest}`.localeCompare(`${y.keyId}:${y.digest}`))) {
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`a4a5-ref:${d.keyId}:${d.digest}`}, 0))`;
      }
      // (The runtime role has SELECT only on statement lines, so no row lock: one statement line = one advisory lock.)
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`a4a5-stmt-line:${String(payload.statementLineId)}`}, 0))`;
    }
    const l = await db.bankStatementLine.findUnique({ where: { id: payload.statementLineId } });
    if (
      !l ||
      l.direction !== 'DEBIT' ||
      l.duplicateOfLineId !== null ||
      BigInt(l.amountMinor) !== b.amountMinor ||
      l.currency !== b.currency ||
      l.referenceDigest !== payload.referenceDigest ||
      l.referenceKeyId !== payload.referenceKeyId ||
      isoDate(l.valueDate) !== payload.valueDate
    ) {
      out.push(BLOCKERS.WHT_BANK_DEBIT_MISMATCH);
    }
    const settled = await db.financialSettlement.findFirst({
      where: { outcome: 'SETTLED', OR: [{ statementLineId: payload.statementLineId }, ...digests.map((d) => ({ referenceKeyId: d.keyId, referenceDigest: d.digest }))] },
      select: { id: true },
    });
    const matched = await db.reconciliationItem.findFirst({ where: { statementLineId: payload.statementLineId, status: 'MATCHED' }, select: { id: true } });
    const remitted = await db.whtRemittanceBatch.findFirst({
      where: { id: { not: b.id }, journalId: { not: null }, OR: [{ statementLineId: payload.statementLineId }, ...digests.map((d) => ({ referenceKeyId: d.keyId, referenceDigest: d.digest }))] },
      select: { id: true },
    });
    if (settled || matched || remitted) out.push(BLOCKERS.BANK_REFERENCE_ALREADY_USED);
    if (!(await this.whtScheduleIntact(db, b.id, b.scheduleHash))) out.push(BLOCKERS.WHT_SCHEDULE_STALE);
    const [liab] = await db.$queryRaw<Array<{ bal: string }>>`
      SELECT COALESCE(sum(CASE e."direction" WHEN 'CREDIT' THEN e."amountMinor" ELSE -e."amountMinor" END), 0)::text AS bal
        FROM "ledger_entries" e WHERE e."ledgerAccountCode" = '2310' AND e."currency" = ${b.currency}`;
    if (BigInt(liab.bal) < b.amountMinor) out.push(BLOCKERS.WHT_LIABILITY_NEGATIVE);
    return out;
  }

  private async whtEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor, now: Date) {
    const before = await tx.whtRemittanceBatch.findUniqueOrThrow({ where: { id: req.targetId } });
    const cur: WhtBatchValues = whtBatchValuesOf(before as unknown as WhtBatchValues & Record<string, unknown>);
    const next: WhtBatchValues = { ...cur, version: before.version + 1 };
    const data: Prisma.WhtRemittanceBatchUpdateInput = { version: next.version };
    let auditAction: string;
    let journal: { id: string; journalReference: string } | null = null;
    let reasonCode: string | null = null;
    if (req.action === 'WHT_REMITTANCE_AUTHORIZE') {
      next.status = 'AUTHORIZED';
      next.authorizeApprovalId = req.id;
      Object.assign(data, { status: 'AUTHORIZED', authorizeApprovalId: req.id, authorizedAt: now });
      auditAction = 'WHT_REMITTANCE_AUTHORIZED';
    } else if (req.action === 'WHT_REMITTANCE_CANCEL') {
      reasonCode = String(p.reasonCode);
      next.status = 'CANCELLED';
      next.cancelApprovalId = req.id;
      next.cancelReasonCode = reasonCode;
      Object.assign(data, { status: 'CANCELLED', cancelApprovalId: req.id, cancelledAt: now, cancelReasonCode: reasonCode });
      auditAction = 'WHT_REMITTANCE_CANCELLED';
    } else if (req.action === 'WHT_REMITTANCE_SETTLE' && p.outcome === 'FAILED') {
      reasonCode = String(p.failureCode);
      next.status = 'FAILED';
      next.settleApprovalId = req.id;
      next.failureCode = reasonCode;
      Object.assign(data, { status: 'FAILED', settleApprovalId: req.id, settledAt: now, failureCode: reasonCode });
      auditAction = 'WHT_REMITTANCE_FAILED';
    } else if (req.action === 'WHT_REMITTANCE_SETTLE') {
      // Posted only now, against the verified bank DEBIT: DR 2310 WHT payable / CR the batch's approved clearing account.
      // Investor cash (2010) is never touched.
      journal = await this.postJournal(
        tx,
        { currency: before.currency, sourceType: 'WHT_REMITTANCE', sourceId: before.id, postingTemplate: 'WHT_REMITTANCE_POSTED', approvalRequestId: req.id, reversalOfJournalId: null },
        [
          { account: '2310', direction: 'DEBIT', amount: before.amountMinor, investmentAccountId: null, investmentId: null },
          { account: before.clearingAccountCode, direction: 'CREDIT', amount: before.amountMinor, investmentAccountId: null, investmentId: null },
        ],
        req.id,
      );
      const valueDate = new Date(`${String(p.valueDate)}T00:00:00.000Z`);
      next.status = 'POSTED';
      next.settleApprovalId = req.id;
      next.statementLineId = String(p.statementLineId);
      next.referenceKeyId = String(p.referenceKeyId);
      next.referenceDigest = String(p.referenceDigest);
      next.valueDate = valueDate;
      next.journalId = journal.id;
      Object.assign(data, {
        status: 'POSTED',
        settleApprovalId: req.id,
        settledAt: now,
        statementLineId: next.statementLineId,
        referenceKeyId: next.referenceKeyId,
        referenceDigest: next.referenceDigest,
        referenceMasked: String(p.referenceMasked),
        valueDate,
        evidenceReference: String(p.evidenceReference),
        journalId: journal.id,
      });
      auditAction = 'WHT_REMITTANCE_POSTED';
    } else {
      // WHT_REMITTANCE_CORRECTION: one compensating mirror journal (DR clearing / CR 2310); the original stays immutable.
      reasonCode = String(p.reasonCode);
      journal = await this.postJournal(
        tx,
        { currency: before.currency, sourceType: 'WHT_CORRECTION', sourceId: before.id, postingTemplate: 'WHT_REMITTANCE_CORRECTED', approvalRequestId: req.id, reversalOfJournalId: null },
        [
          { account: before.clearingAccountCode, direction: 'DEBIT', amount: before.amountMinor, investmentAccountId: null, investmentId: null },
          { account: '2310', direction: 'CREDIT', amount: before.amountMinor, investmentAccountId: null, investmentId: null },
        ],
        req.id,
      );
      next.status = 'CORRECTED';
      next.correctionApprovalId = req.id;
      next.correctionReasonCode = reasonCode;
      next.correctionJournalId = journal.id;
      Object.assign(data, { status: 'CORRECTED', correctionApprovalId: req.id, correctionJournalId: journal.id, correctedAt: now, correctionReasonCode: reasonCode });
      auditAction = 'WHT_REMITTANCE_CORRECTED';
    }
    data.authzEvidence = this.evidence.seal('wht_remittance_batches', 'U', before.id, whtBatchClaims(next), { approval: req.id });
    await tx.whtRemittanceBatch.update({ where: { id: before.id }, data });
    await this.record(tx, actor, auditAction, 'wht_remittance_batch', before.id, req, {
      batchReference: before.batchReference,
      fromStatus: before.status,
      toStatus: next.status,
      amountMinor: before.amountMinor.toString(),
      currency: before.currency,
      journalId: journal?.id ?? null,
    }, reasonCode);
    return { batchId: before.id, batchReference: before.batchReference, status: next.status, version: next.version, journalId: journal?.id ?? null, journalReference: journal?.journalReference ?? null };
  }

  private async adjustmentEffect(tx: Tx, req: RequestRow, p: Payload, actor: Actor) {
    const currency = req.targetId;
    const lines: EntryLine[] = (p.journalLines as Array<Record<string, unknown>>).map((l) => ({
      account: String(l.ledgerAccountCode),
      direction: l.direction === 'DEBIT' ? 'DEBIT' : 'CREDIT',
      amount: BigInt(String(l.amountMinor)),
      investmentAccountId: null,
      investmentId: null,
    }));
    const j = await this.postJournal(tx, { currency, sourceType: 'ADJUSTMENT', sourceId: req.id, postingTemplate: 'ADJUSTMENT', approvalRequestId: req.id, reversalOfJournalId: null }, lines, req.id);
    const cur = await tx.ledgerCurrency.findUniqueOrThrow({ where: { code: currency } });
    const v = cur.adjustmentVersion + 1;
    await tx.ledgerCurrency.update({
      where: { code: currency },
      data: { adjustmentVersion: v, lastAdjustmentApprovalId: req.id, authzEvidence: this.evidence.seal('ledger_currencies', 'U', currency, { adjustmentVersion: v, lastAdjustmentApprovalId: req.id }, { approval: req.id }) },
    });
    await this.record(tx, actor, 'LEDGER_ADJUSTMENT_POSTED', 'ledger_currency', currency, req, { journalId: j.id, adjustmentVersion: v }, typeof p.reasonCode === 'string' ? p.reasonCode : null);
    return { currency, journalId: j.id, journalReference: j.journalReference, adjustmentVersion: v };
  }
}

export const AUDIT_ACTIONS = [
  'PRODUCT_APPROVED',
  'PRODUCT_PUBLISHED',
  'PRODUCT_DEACTIVATED',
  'PRODUCT_TERMS_VERSION_ADDED',
  'INVESTMENT_APPROVED',
  'INVESTMENT_FUNDED',
  'INVESTMENT_FUNDING_RELEASED',
  'INVESTMENT_BOOKED',
  'MATURITY_SETTLED',
  'INVESTMENT_REDEEMED',
  'INVESTMENT_PARTIALLY_REDEEMED',
  'INVESTMENT_ROLLED_OVER',
  'TRANSACTION_APPROVED',
  'TRANSACTION_POSTED',
  'TRANSACTION_FAILED',
  'TRANSACTION_REVERSED',
  'RECONCILIATION_MATCHED',
  'RECONCILIATION_RESOLVED',
  'LEDGER_ADJUSTMENT_POSTED',
  'INTEREST_PAYMENT_SETTLED',
  'MONEY_FLOW_VERIFIED',
  // Operational closeout (migration 30)
  'WHT_REMITTANCE_AUTHORIZED',
  'WHT_REMITTANCE_POSTED',
  'WHT_REMITTANCE_FAILED',
  'WHT_REMITTANCE_CANCELLED',
  'WHT_REMITTANCE_CORRECTED',
] as const;
