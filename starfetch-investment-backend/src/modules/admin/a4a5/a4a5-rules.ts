/**
 * Phase A4/A5 — facts and explicit blockers shared by the services (availability, request creation, direct writes) and
 * the approval handler (precheck at request time AND again under lock at approval time), plus the full verifier
 * evidence claim of every guarded row (ADMIN_A4A5_AUTHZ_GUARDS.sql compares EVERY listed column with the written row).
 */
import { Prisma } from '@prisma/client';
import { ClaimValue, ts } from '../authz/authz-evidence';
import { AccountFacts, loadAccountFacts, sourceMatches } from '../investor-accounts/account-rules';
import { claimInt, isoDate, Tx } from './a4a5-common';
import { APPROVED_EARLY_REDEMPTION_PENALTY_BPS, Blocker, BLOCKERS, MANAGEMENT_TERM_DEFAULTS, SUPPORTED_CURRENCIES, SUPPORTED_INTEREST_PAYMENT_FREQUENCIES, WHT_POLICIES } from './a4a5.constants';

type Db = Tx;
export type ProductRow = Prisma.ProductGetPayload<object>;
export type TermRow = Prisma.ProductTermVersionGetPayload<object>;
export type InvestmentRow = Prisma.InvestmentGetPayload<object>;
export type MaturityRow = Prisma.InvestmentMaturityGetPayload<object>;
export type TransactionRow = Prisma.FinancialTransactionGetPayload<object>;
export type SettlementRow = Prisma.FinancialSettlementGetPayload<object>;
export type ReservationRow = Prisma.LedgerReservationGetPayload<object>;
export type ReconRow = Prisma.ReconciliationItemGetPayload<object>;
export type RedemptionRow = Prisma.InvestmentRedemptionGetPayload<object>;
export type RolloverRow = Prisma.InvestmentRolloverGetPayload<object>;

type Claims = Record<string, ClaimValue>;

// ── Evidence claims (exactly the guard's column lists) ──────────────────────

export function productClaims(p: Pick<ProductRow, 'productReference' | 'name' | 'solutionCode' | 'status' | 'publishedTermVersionId' | 'createdByStaffId' | 'lastChangeApprovalId' | 'publishedAt' | 'deactivatedAt' | 'version'>): Claims {
  return {
    productReference: p.productReference,
    name: p.name,
    solutionCode: p.solutionCode,
    status: p.status,
    publishedTermVersionId: p.publishedTermVersionId,
    createdByStaffId: p.createdByStaffId,
    lastChangeApprovalId: p.lastChangeApprovalId,
    publishedAt: ts(p.publishedAt),
    deactivatedAt: ts(p.deactivatedAt),
    version: p.version,
  };
}

export type TermValues = Pick<
  TermRow,
  | 'productId'
  | 'version'
  | 'status'
  | 'currency'
  | 'minAmountMinor'
  | 'maxAmountMinor'
  | 'tenorDays'
  | 'annualRateBps'
  | 'calculationPolicyCode'
  | 'eligibility'
  | 'effectiveFrom'
  | 'termsReference'
  | 'approvedAt'
  | 'approvedByStaffId'
  | 'approvalRequestId'
  | 'createdByStaffId'
  | 'interestPaymentFrequency'
  | 'earlyRedemptionAllowed'
  | 'earlyRedemptionPenaltyBps'
  | 'partialRedemptionAllowed'
  | 'minRedemptionMinor'
  | 'minRemainingPrincipalMinor'
  | 'rolloverOptions'
  | 'withholdingTaxPolicyCode'
>;
export function termClaims(t: TermValues): Claims {
  return {
    productId: t.productId,
    version: t.version,
    status: t.status,
    currency: t.currency,
    minAmountMinor: claimInt(t.minAmountMinor),
    maxAmountMinor: claimInt(t.maxAmountMinor),
    tenorDays: t.tenorDays,
    annualRateBps: t.annualRateBps,
    calculationPolicyCode: t.calculationPolicyCode,
    eligibility: [...t.eligibility],
    effectiveFrom: isoDate(t.effectiveFrom),
    termsReference: t.termsReference,
    approvedAt: ts(t.approvedAt),
    approvedByStaffId: t.approvedByStaffId,
    approvalRequestId: t.approvalRequestId,
    createdByStaffId: t.createdByStaffId,
    interestPaymentFrequency: t.interestPaymentFrequency,
    earlyRedemptionAllowed: t.earlyRedemptionAllowed,
    earlyRedemptionPenaltyBps: t.earlyRedemptionPenaltyBps,
    partialRedemptionAllowed: t.partialRedemptionAllowed,
    minRedemptionMinor: claimInt(t.minRedemptionMinor),
    minRemainingPrincipalMinor: claimInt(t.minRemainingPrincipalMinor),
    rolloverOptions: [...t.rolloverOptions],
    withholdingTaxPolicyCode: t.withholdingTaxPolicyCode,
  };
}

export type InvestmentValues = Omit<InvestmentRow, 'id' | 'createdAt' | 'updatedAt' | 'authzEvidence'>;
export function investmentClaims(i: InvestmentValues): Claims {
  return {
    investmentReference: i.investmentReference,
    investmentAccountId: i.investmentAccountId,
    productId: i.productId,
    productTermVersionId: i.productTermVersionId,
    requestedAmountMinor: claimInt(i.requestedAmountMinor),
    currency: i.currency,
    status: i.status,
    amountInvestedMinor: claimInt(i.amountInvestedMinor),
    startDate: isoDate(i.startDate),
    maturityDate: isoDate(i.maturityDate),
    bookedAt: ts(i.bookedAt),
    maturedAt: ts(i.maturedAt),
    approvalRequestId: i.approvalRequestId,
    fundingApprovalId: i.fundingApprovalId,
    bookingApprovalId: i.bookingApprovalId,
    maturityApprovalId: i.maturityApprovalId,
    releaseApprovalId: i.releaseApprovalId,
    releasedAt: ts(i.releasedAt),
    createdByStaffId: i.createdByStaffId,
    version: i.version,
    redeemedPrincipalMinor: claimInt(i.redeemedPrincipalMinor),
    closedApprovalId: i.closedApprovalId,
    closedAt: ts(i.closedAt),
    rolledOverFromInvestmentId: i.rolledOverFromInvestmentId,
  };
}

export type MaturityValues = Omit<MaturityRow, 'id' | 'createdAt' | 'updatedAt' | 'authzEvidence'>;
export function maturityClaims(m: MaturityValues): Claims {
  return {
    investmentId: m.investmentId,
    investmentAccountId: m.investmentAccountId,
    currency: m.currency,
    dueDate: isoDate(m.dueDate),
    principalMinor: claimInt(m.principalMinor),
    expectedReturnMinor: claimInt(m.expectedReturnMinor),
    calculationPolicyCode: m.calculationPolicyCode,
    status: m.status,
    actualReturnMinor: claimInt(m.actualReturnMinor),
    settlementJournalId: m.settlementJournalId,
    settledAt: ts(m.settledAt),
    settlementApprovalId: m.settlementApprovalId,
    scheduleApprovalId: m.scheduleApprovalId,
    version: m.version,
    taxableReturnMinor: claimInt(m.taxableReturnMinor),
    taxWithheldMinor: claimInt(m.taxWithheldMinor),
    whtPolicyCode: m.whtPolicyCode,
    whtRateBps: m.whtRateBps,
    periodicInterestPaidMinor: claimInt(m.periodicInterestPaidMinor),
    periodicTaxPaidMinor: claimInt(m.periodicTaxPaidMinor),
  };
}

export type RedemptionValues = Omit<RedemptionRow, 'id' | 'createdAt' | 'authzEvidence'>;
export function redemptionClaims(r: RedemptionValues): Claims {
  return {
    redemptionReference: r.redemptionReference,
    investmentId: r.investmentId,
    investmentAccountId: r.investmentAccountId,
    maturityId: r.maturityId,
    currency: r.currency,
    type: r.type,
    valueDate: isoDate(r.valueDate),
    daysElapsed: r.daysElapsed,
    annualRateBps: r.annualRateBps,
    calculationPolicyCode: r.calculationPolicyCode,
    principalMinor: claimInt(r.principalMinor),
    outstandingBeforeMinor: claimInt(r.outstandingBeforeMinor),
    outstandingAfterMinor: claimInt(r.outstandingAfterMinor),
    accruedInterestMinor: claimInt(r.accruedInterestMinor),
    penaltyBps: r.penaltyBps,
    penaltyMinor: claimInt(r.penaltyMinor),
    whtPolicyCode: r.whtPolicyCode,
    whtRateBps: r.whtRateBps,
    taxableInterestMinor: claimInt(r.taxableInterestMinor),
    taxWithheldMinor: claimInt(r.taxWithheldMinor),
    netPayableMinor: claimInt(r.netPayableMinor),
    quoteHash: r.quoteHash,
    investmentVersion: r.investmentVersion,
    maturityVersion: r.maturityVersion,
    approvalRequestId: r.approvalRequestId,
    requestedByStaffId: r.requestedByStaffId,
    approvedByStaffId: r.approvedByStaffId,
  };
}

export type RolloverValues = Omit<RolloverRow, 'id' | 'createdAt' | 'authzEvidence'>;
export function rolloverClaims(r: RolloverValues): Claims {
  return {
    sourceInvestmentId: r.sourceInvestmentId,
    sourceInvestmentVersion: r.sourceInvestmentVersion,
    sourceMaturityId: r.sourceMaturityId,
    newInvestmentId: r.newInvestmentId,
    targetTermVersionId: r.targetTermVersionId,
    investmentAccountId: r.investmentAccountId,
    currency: r.currency,
    option: r.option,
    valueDate: isoDate(r.valueDate),
    sourcePrincipalMinor: claimInt(r.sourcePrincipalMinor),
    grossInterestMinor: claimInt(r.grossInterestMinor),
    whtPolicyCode: r.whtPolicyCode,
    whtRateBps: r.whtRateBps,
    taxableInterestMinor: claimInt(r.taxableInterestMinor),
    taxWithheldMinor: claimInt(r.taxWithheldMinor),
    newPrincipalMinor: claimInt(r.newPrincipalMinor),
    cashCreditMinor: claimInt(r.cashCreditMinor),
    consentMethod: r.consentMethod,
    consentReference: r.consentReference,
    consentedAt: ts(r.consentedAt),
    consentTermsHash: r.consentTermsHash,
    consentCapturedByStaffId: r.consentCapturedByStaffId,
    consentVerifiedByStaffId: r.consentVerifiedByStaffId,
    quoteHash: r.quoteHash,
    approvalRequestId: r.approvalRequestId,
    calculationPolicyCode: r.calculationPolicyCode,
    rolloverPrincipalMinor: claimInt(r.rolloverPrincipalMinor),
    periodicInterestPaidMinor: claimInt(r.periodicInterestPaidMinor),
    periodicTaxPaidMinor: claimInt(r.periodicTaxPaidMinor),
  };
}

export type InterestPeriodRow = Prisma.InvestmentInterestPeriodGetPayload<object>;
export type InterestPeriodValues = Omit<InterestPeriodRow, 'id' | 'createdAt' | 'updatedAt' | 'authzEvidence'>;
export function interestPeriodClaims(p: InterestPeriodValues): Claims {
  return {
    investmentId: p.investmentId,
    investmentAccountId: p.investmentAccountId,
    currency: p.currency,
    sequence: p.sequence,
    periodStart: isoDate(p.periodStart),
    periodEnd: isoDate(p.periodEnd),
    calculationPolicyCode: p.calculationPolicyCode,
    status: p.status,
    principalMinor: claimInt(p.principalMinor),
    cumulativeGrossMinor: claimInt(p.cumulativeGrossMinor),
    priorGrossMinor: claimInt(p.priorGrossMinor),
    grossInterestMinor: claimInt(p.grossInterestMinor),
    whtPolicyCode: p.whtPolicyCode,
    whtRateBps: p.whtRateBps,
    cumulativeTaxMinor: claimInt(p.cumulativeTaxMinor),
    priorTaxMinor: claimInt(p.priorTaxMinor),
    taxWithheldMinor: claimInt(p.taxWithheldMinor),
    settlementJournalId: p.settlementJournalId,
    settlementApprovalId: p.settlementApprovalId,
    settledAt: ts(p.settledAt),
    scheduleApprovalId: p.scheduleApprovalId,
    version: p.version,
  };
}

export type VerificationRow = Prisma.MoneyFlowVerificationGetPayload<object>;
export type VerificationValues = Omit<VerificationRow, 'id' | 'createdAt' | 'authzEvidence'>;
export function verificationClaims(v: VerificationValues): Claims {
  return {
    approvalRequestId: v.approvalRequestId,
    action: v.action,
    requestVersion: v.requestVersion,
    requestPayloadHash: v.requestPayloadHash,
    makerStaffId: v.makerStaffId,
    verifierStaffId: v.verifierStaffId,
    verifierSessionId: v.verifierSessionId,
    reason: v.reason,
    verifiedAt: ts(v.verifiedAt),
  };
}

export type TransactionValues = Omit<TransactionRow, 'id' | 'createdAt' | 'updatedAt' | 'authzEvidence'>;
export function transactionClaims(t: TransactionValues): Claims {
  return {
    transactionReference: t.transactionReference,
    investmentAccountId: t.investmentAccountId,
    type: t.type,
    status: t.status,
    amountMinor: claimInt(t.amountMinor),
    currency: t.currency,
    note: t.note,
    approvalRequestId: t.approvalRequestId,
    payoutBankRecordId: t.payoutBankRecordId,
    payoutBankRecordVersion: t.payoutBankRecordVersion,
    settlementApprovalId: t.settlementApprovalId,
    occurredAt: ts(t.occurredAt),
    journalId: t.journalId,
    reversalApprovalId: t.reversalApprovalId,
    reversalJournalId: t.reversalJournalId,
    reversedAt: ts(t.reversedAt),
    createdByStaffId: t.createdByStaffId,
    version: t.version,
  };
}

export type SettlementValues = Omit<SettlementRow, 'id' | 'createdAt' | 'authzEvidence'>;
export function settlementClaims(s: SettlementValues): Claims {
  return {
    transactionId: s.transactionId,
    outcome: s.outcome,
    method: s.method,
    referenceDigest: s.referenceDigest,
    referenceMasked: s.referenceMasked,
    valueDate: isoDate(s.valueDate),
    amountMinor: claimInt(s.amountMinor),
    currency: s.currency,
    evidenceReference: s.evidenceReference,
    failureCode: s.failureCode,
    statementLineId: s.statementLineId,
    referenceKeyId: s.referenceKeyId,
    bankRecordId: s.bankRecordId,
    bankRecordVersion: s.bankRecordVersion,
    counterpartyAttested: s.counterpartyAttested,
    verifiedByStaffId: s.verifiedByStaffId,
    approvalRequestId: s.approvalRequestId,
  };
}

export interface JournalValues {
  journalReference: string;
  currency: string;
  sourceType: string;
  sourceId: string;
  postingTemplate: string;
  approvalRequestId: string;
  reversalOfJournalId: string | null;
  /** Canonical SHA-256 of the entries (a4a5_entries_digest): sealed, re-derived by the database at commit (CC-14 rev.). */
  entriesDigest: string;
}
export function journalClaims(j: JournalValues): Claims {
  return { ...j };
}

export type ReservationValues = Omit<ReservationRow, 'id' | 'createdAt' | 'updatedAt' | 'authzEvidence'>;
export function reservationClaims(r: ReservationValues): Claims {
  return {
    investmentAccountId: r.investmentAccountId,
    currency: r.currency,
    amountMinor: claimInt(r.amountMinor),
    status: r.status,
    sourceType: r.sourceType,
    sourceId: r.sourceId,
    approvalRequestId: r.approvalRequestId,
    closedAt: ts(r.closedAt),
    closeApprovalId: r.closeApprovalId,
  };
}

export type ReconValues = Omit<ReconRow, 'id' | 'createdAt' | 'updatedAt' | 'authzEvidence'>;
export function reconClaims(r: ReconValues): Claims {
  return {
    statementLineId: r.statementLineId,
    status: r.status,
    candidateTransactionId: r.candidateTransactionId,
    matchedTransactionId: r.matchedTransactionId,
    mismatchReasonCode: r.mismatchReasonCode,
    resolutionCode: r.resolutionCode,
    resolutionApprovalId: r.resolutionApprovalId,
    resolvedAt: ts(r.resolvedAt),
    version: r.version,
  };
}

// ── Account eligibility (A3 rules, never relaxed) ───────────────────────────

export interface AccountEligibility {
  facts: AccountFacts | null;
  currency: string | null;
  blockers: Blocker[];
}

/**
 * The A3 account rules an investment / transaction needs: ACTIVE account, owner not deactivated, no open quarantine,
 * KYC approved, a VERIFIED bank record whose source is still the owner's current source, not JOINT (POL-14), a linked
 * portfolio (investor projection), account currency, and (investments) the product's eligible account types.
 */
export async function accountEligibility(db: Db, accountId: string, o: { currency?: string; eligibility?: readonly string[]; lockSource?: boolean } = {}): Promise<AccountEligibility> {
  const facts = await loadAccountFacts(db, accountId, { lockSource: o.lockSource });
  if (!facts) return { facts: null, currency: null, blockers: [BLOCKERS.ACCOUNT_NOT_ACTIVE] };
  const row = await db.investmentAccount.findUnique({ where: { id: accountId }, select: { currency: true } });
  const out: Blocker[] = [];
  if (facts.account.ownerKind === 'JOINT') out.push(BLOCKERS.JOINT_ACCOUNT_NOT_SUPPORTED);
  if (facts.account.status !== 'ACTIVE') out.push(BLOCKERS.ACCOUNT_NOT_ACTIVE);
  if (facts.deactivatedOwnerIds.length > 0) out.push(BLOCKERS.OWNER_DEACTIVATED);
  if (facts.openQuarantine) out.push(BLOCKERS.OWNERSHIP_QUARANTINED);
  if (facts.kycStatus !== 'APPROVED') out.push(BLOCKERS.KYC_NOT_APPROVED);
  if (!facts.currentBank || facts.currentBank.status !== 'VERIFIED') out.push(BLOCKERS.BANK_DETAILS_NOT_VERIFIED);
  else if (!sourceMatches(facts.currentBank, facts.bankSource)) out.push(BLOCKERS.BANK_SOURCE_CHANGED);
  if (!facts.portfolio) out.push(BLOCKERS.PORTFOLIO_NOT_LINKED);
  if (o.eligibility && !o.eligibility.includes(facts.account.ownerKind)) out.push(BLOCKERS.ACCOUNT_TYPE_NOT_ELIGIBLE);
  if (o.currency && (row?.currency !== o.currency || !(SUPPORTED_CURRENCIES as readonly string[]).includes(o.currency))) out.push(BLOCKERS.CURRENCY_NOT_SUPPORTED);
  return { facts, currency: row?.currency ?? null, blockers: [...new Set(out)] };
}

/** The account's current VERIFIED bank record (id + version), or null. */
export function verifiedBank(f: AccountFacts | null): { id: string; version: number; bankName: string; last4: string } | null {
  const b = f?.currentBank;
  if (!b || b.status !== 'VERIFIED' || !f || !sourceMatches(b, f.bankSource)) return null;
  return { id: b.id, version: b.version, bankName: b.bankName, last4: b.last4 };
}

// ── Positions (posted balances; maintained only by the ledger triggers) ─────

export interface Position {
  cash: bigint;
  principal: bigint;
  reserved: bigint;
  available: bigint;
  exists: boolean;
}

export async function positionOf(db: Db, accountId: string, currency: string, lock = false): Promise<Position> {
  const rows = lock
    ? await db.$queryRaw<Array<{ cashMinor: bigint; principalMinor: bigint; reservedMinor: bigint }>>`
        SELECT "cashMinor", "principalMinor", "reservedMinor" FROM "ledger_positions"
         WHERE "investmentAccountId" = ${accountId}::uuid AND "currency" = ${currency} FOR UPDATE`
    : await db.$queryRaw<Array<{ cashMinor: bigint; principalMinor: bigint; reservedMinor: bigint }>>`
        SELECT "cashMinor", "principalMinor", "reservedMinor" FROM "ledger_positions"
         WHERE "investmentAccountId" = ${accountId}::uuid AND "currency" = ${currency}`;
  const r = rows[0];
  if (!r) return { cash: 0n, principal: 0n, reserved: 0n, available: 0n, exists: false };
  const cash = BigInt(r.cashMinor);
  const reserved = BigInt(r.reservedMinor);
  return { cash, principal: BigInt(r.principalMinor), reserved, available: cash - reserved, exists: true };
}

// ── Terms ───────────────────────────────────────────────────────────────────

/** The configurable redemption / rollover / payment / tax fields of a term version (0.4.0, POL-04/05/16/22/23). */
export interface TermPolicyFields {
  interestPaymentFrequency: string;
  earlyRedemptionAllowed: boolean;
  earlyRedemptionPenaltyBps: number | null;
  partialRedemptionAllowed: boolean;
  minRedemptionMinor: bigint | null;
  minRemainingPrincipalMinor: bigint | null;
  rolloverOptions: string[];
  withholdingTaxPolicyCode: string | null;
}
export const TERM_POLICY_KEYS = [
  'interestPaymentFrequency',
  'earlyRedemptionAllowed',
  'earlyRedemptionPenaltyBps',
  'partialRedemptionAllowed',
  'minRedemptionMinor',
  'minRemainingPrincipalMinor',
  'rolloverOptions',
  'withholdingTaxPolicyCode',
] as const;

export interface TermsInput extends TermPolicyFields {
  currency: string;
  minAmountMinor: bigint;
  maxAmountMinor: bigint | null;
  tenorDays: number | null;
  annualRateBps: number | null;
  calculationPolicyCode: string | null;
  eligibility: string[];
  effectiveFrom: Date | null;
  termsReference: string | null;
}

/**
 * Fills the policy fields a term draft omitted. FIXED_NOTE: the management defaults (MANAGEMENT_TERM_DEFAULTS: interest at
 * maturity, early + partial redemption with the approved 30% penalty, WHT_10PCT_V1, no rollover option unless chosen).
 * DPM / NDPM: nothing (POL-20 — valuation-based, no redemption / rollover / interest terms).
 */
export function withTermDefaults(solutionCode: string, t: Omit<TermsInput, keyof TermPolicyFields> & Partial<TermPolicyFields>): TermsInput {
  const fixed = solutionCode === 'FIXED_NOTE';
  const early = t.earlyRedemptionAllowed ?? (fixed ? MANAGEMENT_TERM_DEFAULTS.earlyRedemptionAllowed : false);
  return {
    ...t,
    interestPaymentFrequency: t.interestPaymentFrequency ?? MANAGEMENT_TERM_DEFAULTS.interestPaymentFrequency,
    earlyRedemptionAllowed: early,
    earlyRedemptionPenaltyBps: t.earlyRedemptionPenaltyBps !== undefined ? t.earlyRedemptionPenaltyBps : early ? MANAGEMENT_TERM_DEFAULTS.earlyRedemptionPenaltyBps : null,
    partialRedemptionAllowed: t.partialRedemptionAllowed ?? (fixed && early ? MANAGEMENT_TERM_DEFAULTS.partialRedemptionAllowed : false),
    minRedemptionMinor: t.minRedemptionMinor ?? null,
    minRemainingPrincipalMinor: t.minRemainingPrincipalMinor ?? null,
    rolloverOptions: t.rolloverOptions ?? [],
    withholdingTaxPolicyCode: t.withholdingTaxPolicyCode !== undefined ? t.withholdingTaxPolicyCode : fixed ? MANAGEMENT_TERM_DEFAULTS.withholdingTaxPolicyCode : null,
  };
}

/**
 * Product-type completeness of a term set (saving a draft): FIXED_NOTE needs tenor, rate, calculation policy and a
 * withholding-tax policy code; DPM / NDPM carry no redemption / rollover / periodic-interest terms (POL-20).
 */
export function termBlockers(
  solutionCode: string,
  t: Pick<TermsInput, 'currency' | 'tenorDays' | 'annualRateBps' | 'calculationPolicyCode'> & Partial<Pick<TermsInput, 'earlyRedemptionAllowed' | 'rolloverOptions' | 'interestPaymentFrequency' | 'withholdingTaxPolicyCode'>>,
): Blocker[] {
  const out: Blocker[] = [];
  if (!(SUPPORTED_CURRENCIES as readonly string[]).includes(t.currency)) out.push(BLOCKERS.CURRENCY_NOT_SUPPORTED);
  if (solutionCode === 'FIXED_NOTE' && (t.tenorDays === null || t.annualRateBps === null || t.calculationPolicyCode === null || t.withholdingTaxPolicyCode === null)) {
    out.push(BLOCKERS.TERMS_INCOMPLETE);
  }
  if (solutionCode !== 'FIXED_NOTE' && (t.earlyRedemptionAllowed === true || (t.rolloverOptions?.length ?? 0) > 0 || (t.interestPaymentFrequency ?? 'AT_MATURITY') !== 'AT_MATURITY')) {
    out.push(BLOCKERS.POLICY_NOT_CONFIGURED);
  }
  return out;
}

/**
 * Policy fit of a term set at APPROVAL / publication / booking time (not at draft save): AT_MATURITY, MONTHLY and QUARTERLY
 * are schedulable (POL-22 + DEC-2 #1 / POL-19 principle; production stays gated by the action policies); SEMI_ANNUAL / ANNUAL
 * are never scheduled (no schedule is invented); the early-redemption penalty must be the approved 30% (POL-04); the WHT
 * code must exist.
 */
export function termPolicyBlockers(t: Pick<TermsInput, 'interestPaymentFrequency' | 'earlyRedemptionAllowed' | 'earlyRedemptionPenaltyBps' | 'withholdingTaxPolicyCode'>): Blocker[] {
  const out: Blocker[] = [];
  if (!(SUPPORTED_INTEREST_PAYMENT_FREQUENCIES as readonly string[]).includes(t.interestPaymentFrequency)) out.push(BLOCKERS.INTEREST_FREQUENCY_NOT_SUPPORTED);
  if (t.earlyRedemptionAllowed && t.earlyRedemptionPenaltyBps !== APPROVED_EARLY_REDEMPTION_PENALTY_BPS) out.push(BLOCKERS.POLICY_NOT_CONFIGURED);
  if (t.withholdingTaxPolicyCode !== null && !Object.prototype.hasOwnProperty.call(WHT_POLICIES, t.withholdingTaxPolicyCode)) out.push(BLOCKERS.POLICY_NOT_CONFIGURED);
  return out;
}

/** Same canonical content as a4a5_term_content_hash() minus the hash: used to detect NO_CHANGE. */
const bigEq = (a: bigint | null, b: bigint | number | null): boolean => (a === null ? b === null : b !== null && a === BigInt(b));

export function sameTerms(a: TermsInput, b: Pick<TermRow, 'currency' | 'minAmountMinor' | 'maxAmountMinor' | 'tenorDays' | 'annualRateBps' | 'calculationPolicyCode' | 'eligibility' | 'effectiveFrom' | 'termsReference' | (typeof TERM_POLICY_KEYS)[number]>): boolean {
  return (
    a.currency === b.currency &&
    a.minAmountMinor === BigInt(b.minAmountMinor) &&
    (a.maxAmountMinor === null ? b.maxAmountMinor === null : b.maxAmountMinor !== null && a.maxAmountMinor === BigInt(b.maxAmountMinor)) &&
    a.tenorDays === b.tenorDays &&
    a.annualRateBps === b.annualRateBps &&
    a.calculationPolicyCode === b.calculationPolicyCode &&
    [...a.eligibility].sort().join(',') === [...b.eligibility].sort().join(',') &&
    isoDate(a.effectiveFrom) === isoDate(b.effectiveFrom) &&
    a.termsReference === b.termsReference &&
    a.interestPaymentFrequency === b.interestPaymentFrequency &&
    a.earlyRedemptionAllowed === b.earlyRedemptionAllowed &&
    a.earlyRedemptionPenaltyBps === b.earlyRedemptionPenaltyBps &&
    a.partialRedemptionAllowed === b.partialRedemptionAllowed &&
    bigEq(a.minRedemptionMinor, b.minRedemptionMinor) &&
    bigEq(a.minRemainingPrincipalMinor, b.minRemainingPrincipalMinor) &&
    [...a.rolloverOptions].sort().join(',') === [...b.rolloverOptions].sort().join(',') &&
    a.withholdingTaxPolicyCode === b.withholdingTaxPolicyCode
  );
}

/** Stored-payload form of a term set (JSON: minor units as strings, date as YYYY-MM-DD). */
export function termsPayload(t: TermsInput): Record<string, unknown> {
  return {
    currency: t.currency,
    minAmountMinor: t.minAmountMinor.toString(),
    maxAmountMinor: t.maxAmountMinor === null ? null : t.maxAmountMinor.toString(),
    tenorDays: t.tenorDays,
    annualRateBps: t.annualRateBps,
    calculationPolicyCode: t.calculationPolicyCode,
    eligibility: [...t.eligibility],
    effectiveFrom: isoDate(t.effectiveFrom),
    termsReference: t.termsReference,
    interestPaymentFrequency: t.interestPaymentFrequency,
    earlyRedemptionAllowed: t.earlyRedemptionAllowed,
    earlyRedemptionPenaltyBps: t.earlyRedemptionPenaltyBps,
    partialRedemptionAllowed: t.partialRedemptionAllowed,
    minRedemptionMinor: t.minRedemptionMinor === null ? null : t.minRedemptionMinor.toString(),
    minRemainingPrincipalMinor: t.minRemainingPrincipalMinor === null ? null : t.minRemainingPrincipalMinor.toString(),
    rolloverOptions: [...t.rolloverOptions],
    withholdingTaxPolicyCode: t.withholdingTaxPolicyCode,
  };
}

export function termsFromPayload(p: unknown): TermsInput | null {
  if (!p || typeof p !== 'object') return null;
  const t = p as Record<string, unknown>;
  const optBig = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(String(v)));
  try {
    return {
      interestPaymentFrequency: typeof t.interestPaymentFrequency === 'string' ? t.interestPaymentFrequency : 'AT_MATURITY',
      earlyRedemptionAllowed: t.earlyRedemptionAllowed === true,
      earlyRedemptionPenaltyBps: typeof t.earlyRedemptionPenaltyBps === 'number' ? t.earlyRedemptionPenaltyBps : null,
      partialRedemptionAllowed: t.partialRedemptionAllowed === true,
      minRedemptionMinor: optBig(t.minRedemptionMinor),
      minRemainingPrincipalMinor: optBig(t.minRemainingPrincipalMinor),
      rolloverOptions: Array.isArray(t.rolloverOptions) ? t.rolloverOptions.map(String) : [],
      withholdingTaxPolicyCode: typeof t.withholdingTaxPolicyCode === 'string' ? t.withholdingTaxPolicyCode : null,
      currency: String(t.currency),
      minAmountMinor: BigInt(String(t.minAmountMinor)),
      maxAmountMinor: t.maxAmountMinor === null || t.maxAmountMinor === undefined ? null : BigInt(String(t.maxAmountMinor)),
      tenorDays: typeof t.tenorDays === 'number' ? t.tenorDays : null,
      annualRateBps: typeof t.annualRateBps === 'number' ? t.annualRateBps : null,
      calculationPolicyCode: typeof t.calculationPolicyCode === 'string' ? t.calculationPolicyCode : null,
      eligibility: Array.isArray(t.eligibility) ? t.eligibility.map(String) : [],
      effectiveFrom: typeof t.effectiveFrom === 'string' ? new Date(`${t.effectiveFrom}T00:00:00.000Z`) : null,
      termsReference: typeof t.termsReference === 'string' ? t.termsReference : null,
    };
  } catch {
    return null;
  }
}
