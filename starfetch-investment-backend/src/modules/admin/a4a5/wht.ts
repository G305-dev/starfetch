/**
 * Operational closeout — WHT payable (ledger account 2310) schedule, liability reconciliation and remittance-batch claims.
 *
 * Every WHT credit on 2310 is traced to its source: the posting journal (MATURITY_SETTLEMENT / INVESTMENT_REDEMPTION /
 * INVESTMENT_ROLLOVER / INTEREST_PAYMENT), the source row that recorded the tax (policy code, rate, taxable base), the
 * investment and its investor account, the currency, a classification and the UTC posting date. Anything that cannot be traced
 * exactly is UNCLASSIFIED or SOURCE_MISMATCH and blocks preparation (unknown is never treated as zero or as remittable).
 *
 * The schedule hash is computed byte-for-byte like the database function public.wht_schedule_hash (migration 30): one line
 * per allocation in lineNo order, the fields joined by '|', the lines joined by '\n', SHA-256 hex. The batch row pins it and
 * the database re-derives it before posting.
 *
 * No TIN, no bank details and no investor names appear here: an allocation identifies the investor account by id / reference.
 */
import { createHash } from 'node:crypto';
import { ClaimValue } from '../authz/authz-evidence';
import { claimInt, isoDate, Tx } from './a4a5-common';
import { WHT_CLASSIFICATIONS, WHT_SOURCE_TYPES } from './a4a5.constants';

type Claims = Record<string, ClaimValue>;
export type WhtSourceType = (typeof WHT_SOURCE_TYPES)[number];

/** One allocation line exactly as stored in wht_remittance_allocations (the hashed fields). */
export interface WhtAllocationLine {
  lineNo: number;
  sourceJournalId: string;
  sourceLineNo: number;
  sourceType: WhtSourceType;
  investmentId: string;
  investmentAccountId: string;
  currency: string;
  amountMinor: bigint;
  whtPolicyCode: string;
  whtRateBps: number;
  taxableBaseMinor: bigint;
  classification: string;
  creditPostedOn: string; // YYYY-MM-DD (UTC posting date of the source journal)
}

export function whtScheduleLineText(l: WhtAllocationLine): string {
  return [
    l.lineNo,
    l.sourceJournalId.toLowerCase(),
    l.sourceLineNo,
    l.sourceType,
    l.investmentId.toLowerCase(),
    l.investmentAccountId.toLowerCase(),
    l.currency,
    l.amountMinor.toString(),
    l.whtPolicyCode,
    l.whtRateBps,
    l.taxableBaseMinor.toString(),
    l.classification,
    l.creditPostedOn,
  ].join('|');
}

/** Identical to public.wht_schedule_hash(batchId) over the same lines. */
export function whtScheduleHash(lines: readonly WhtAllocationLine[]): string {
  const sorted = [...lines].sort((a, b) => a.lineNo - b.lineNo);
  return createHash('sha256').update(sorted.map(whtScheduleLineText).join('\n'), 'utf8').digest('hex');
}

/** Why a 2310 credit is (not) remittable in a new batch. Only ELIGIBLE lines may be allocated. */
export const WHT_LINE_STATES = ['ELIGIBLE', 'ALLOCATED', 'REMITTED', 'UNCLASSIFIED', 'SOURCE_MISMATCH'] as const;
export type WhtLineState = (typeof WHT_LINE_STATES)[number];

export interface WhtScheduleEntry extends WhtAllocationLine {
  state: WhtLineState;
  journalReference: string;
  accountReference: string | null;
  investmentReference: string | null;
  sourceId: string;
  sourceTaxMinor: string | null;
  batchId: string | null;
  batchReference: string | null;
  batchStatus: string | null;
}

type Row = {
  journalId: string; journalReference: string; sourceType: string; sourceId: string; postedOn: string; lineNo: number; amountMinor: string;
  currency: string; investmentId: string | null; investmentAccountId: string | null; accountReference: string | null; investmentReference: string | null;
  policyCode: string | null; rateBps: number | null; taxableBase: string | null; sourceTax: string | null; reversed: boolean;
  batchId: string | null; batchReference: string | null; batchStatus: string | null;
};

/**
 * Every 2310 CREDIT posted in [periodStart, periodEnd] (UTC posting date) for one currency, with its source facts and its
 * active allocation (if any). Read-only; one statement = one snapshot.
 */
export async function loadWhtCredits(db: Tx, currency: string, periodStart: string, periodEnd: string): Promise<WhtScheduleEntry[]> {
  const rows = await db.$queryRaw<Row[]>`
    SELECT j."id"::text AS "journalId", j."journalReference", j."sourceType", j."sourceId"::text AS "sourceId",
           to_char((j."postedAt" AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS "postedOn", e."lineNo", e."amountMinor"::text AS "amountMinor",
           e."currency"::text AS "currency", e."investmentId"::text AS "investmentId", i."investmentAccountId"::text AS "investmentAccountId",
           acc."accountReference", i."investmentReference",
           COALESCE(ip."whtPolicyCode", m."whtPolicyCode", rd."whtPolicyCode", ro."whtPolicyCode") AS "policyCode",
           COALESCE(ip."whtRateBps", m."whtRateBps", rd."whtRateBps", ro."whtRateBps") AS "rateBps",
           (CASE j."sourceType"
              WHEN 'INTEREST_PAYMENT' THEN ip."grossInterestMinor"
              WHEN 'MATURITY_SETTLEMENT' THEN m."taxableReturnMinor" - COALESCE(m."periodicInterestPaidMinor", 0)
              WHEN 'INVESTMENT_REDEMPTION' THEN rd."taxableInterestMinor"
              WHEN 'INVESTMENT_ROLLOVER' THEN ro."taxableInterestMinor" - COALESCE(ro."periodicInterestPaidMinor", 0) END)::text AS "taxableBase",
           (CASE j."sourceType"
              WHEN 'INTEREST_PAYMENT' THEN ip."taxWithheldMinor"
              WHEN 'MATURITY_SETTLEMENT' THEN m."taxWithheldMinor" - COALESCE(m."periodicTaxPaidMinor", 0)
              WHEN 'INVESTMENT_REDEMPTION' THEN rd."taxWithheldMinor"
              WHEN 'INVESTMENT_ROLLOVER' THEN ro."taxWithheldMinor" - COALESCE(ro."periodicTaxPaidMinor", 0) END)::text AS "sourceTax",
           EXISTS (SELECT 1 FROM "ledger_journals" r WHERE r."reversalOfJournalId" = j."id") AS "reversed",
           b."id"::text AS "batchId", b."batchReference", b."status" AS "batchStatus"
      FROM "ledger_entries" e
      JOIN "ledger_journals" j ON j."id" = e."journalId"
      LEFT JOIN "investments" i ON i."id" = e."investmentId"
      LEFT JOIN "investment_accounts" acc ON acc."id" = i."investmentAccountId"
      LEFT JOIN "investment_interest_periods" ip ON j."sourceType" = 'INTEREST_PAYMENT' AND ip."id" = j."sourceId"
      LEFT JOIN "investment_maturities" m ON j."sourceType" = 'MATURITY_SETTLEMENT' AND m."id" = j."sourceId"
      LEFT JOIN "investment_redemptions" rd ON j."sourceType" = 'INVESTMENT_REDEMPTION' AND rd."id" = j."sourceId"
      LEFT JOIN "investment_rollovers" ro ON j."sourceType" = 'INVESTMENT_ROLLOVER' AND ro."id" = j."sourceId"
      LEFT JOIN "wht_remittance_allocations" a ON a."sourceJournalId" = e."journalId" AND a."sourceLineNo" = e."lineNo" AND a."active"
      LEFT JOIN "wht_remittance_batches" b ON b."id" = a."batchId"
     WHERE e."ledgerAccountCode" = '2310' AND e."direction" = 'CREDIT' AND e."currency" = ${currency}
       AND j."sourceType" NOT IN ('WHT_CORRECTION')
       AND (j."postedAt" AT TIME ZONE 'UTC')::date BETWEEN ${periodStart}::date AND ${periodEnd}::date
     ORDER BY j."postedAt", j."id", e."lineNo"`;
  return rows.map((r) => {
    const known = (WHT_SOURCE_TYPES as readonly string[]).includes(r.sourceType);
    const amount = BigInt(r.amountMinor);
    const classified = known && !!r.investmentId && !!r.investmentAccountId && !!r.policyCode && r.rateBps !== null && r.rateBps >= 1 && r.rateBps <= 10000 && r.taxableBase !== null;
    let state: WhtLineState;
    if (!classified) state = 'UNCLASSIFIED';
    else if (r.reversed || r.sourceTax === null || BigInt(r.sourceTax) !== amount || BigInt(r.taxableBase!) < amount) state = 'SOURCE_MISMATCH';
    else if (r.batchId) state = r.batchStatus === 'POSTED' ? 'REMITTED' : 'ALLOCATED';
    else state = 'ELIGIBLE';
    return {
      lineNo: 0,
      sourceJournalId: r.journalId,
      sourceLineNo: r.lineNo,
      sourceType: r.sourceType as WhtSourceType,
      investmentId: r.investmentId ?? '',
      investmentAccountId: r.investmentAccountId ?? '',
      currency: r.currency,
      amountMinor: amount,
      whtPolicyCode: r.policyCode ?? '',
      whtRateBps: r.rateBps ?? 0,
      taxableBaseMinor: r.taxableBase === null ? 0n : BigInt(r.taxableBase),
      classification: known ? WHT_CLASSIFICATIONS[r.sourceType as WhtSourceType] : 'UNCLASSIFIED',
      creditPostedOn: r.postedOn,
      state,
      journalReference: r.journalReference,
      accountReference: r.accountReference,
      investmentReference: r.investmentReference,
      sourceId: r.sourceId,
      sourceTaxMinor: r.sourceTax,
      batchId: r.batchId,
      batchReference: r.batchReference,
      batchStatus: r.batchStatus,
    };
  });
}

/** The allocation lines a new batch would pin: ELIGIBLE credits of one WHT policy, numbered 1..n in posting order. */
export function eligibleAllocation(entries: readonly WhtScheduleEntry[], whtPolicyCode: string): WhtAllocationLine[] {
  return entries
    .filter((e) => e.state === 'ELIGIBLE' && e.whtPolicyCode === whtPolicyCode)
    .map((e, i) => ({
      lineNo: i + 1,
      sourceJournalId: e.sourceJournalId,
      sourceLineNo: e.sourceLineNo,
      sourceType: e.sourceType,
      investmentId: e.investmentId,
      investmentAccountId: e.investmentAccountId,
      currency: e.currency,
      amountMinor: e.amountMinor,
      whtPolicyCode: e.whtPolicyCode,
      whtRateBps: e.whtRateBps,
      taxableBaseMinor: e.taxableBaseMinor,
      classification: e.classification,
      creditPostedOn: e.creditPostedOn,
    }));
}

export interface WhtLiabilityRow {
  currency: string;
  openingMinor: string;
  creditsMinor: string;
  remittancesMinor: string;
  correctionsMinor: string;
  otherDebitsMinor: string;
  otherCreditsMinor: string;
  closingMinor: string;
  identityHolds: boolean;
  negative: boolean;
}

/**
 * 2310 roll-forward for one currency and period: opening (before periodStart) + WHT credits − remittances + corrections
 * ± other movements = closing (up to periodEnd), with the closing balance computed independently so the identity is checked,
 * not assumed. "Other" movements (any journal type that is not a known WHT source, remittance or correction) are shown
 * separately and make the schedule incomplete.
 */
export async function whtLiability(db: Tx, currency: string, periodStart: string, periodEnd: string): Promise<WhtLiabilityRow> {
  const [r] = await db.$queryRaw<Array<{ opening: string; credits: string; remit: string; corr: string; oDeb: string; oCred: string; closing: string }>>`
    WITH x AS (
      SELECT (j."postedAt" AT TIME ZONE 'UTC')::date AS d, j."sourceType" AS st, e."direction" AS dir, e."amountMinor" AS amt
        FROM "ledger_entries" e JOIN "ledger_journals" j ON j."id" = e."journalId"
       WHERE e."ledgerAccountCode" = '2310' AND e."currency" = ${currency})
    SELECT COALESCE(sum(CASE WHEN d < ${periodStart}::date THEN (CASE dir WHEN 'CREDIT' THEN amt ELSE -amt END) END), 0)::text AS opening,
           COALESCE(sum(CASE WHEN d BETWEEN ${periodStart}::date AND ${periodEnd}::date AND dir = 'CREDIT' AND st IN ('MATURITY_SETTLEMENT', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'INTEREST_PAYMENT') THEN amt END), 0)::text AS credits,
           COALESCE(sum(CASE WHEN d BETWEEN ${periodStart}::date AND ${periodEnd}::date AND dir = 'DEBIT' AND st = 'WHT_REMITTANCE' THEN amt END), 0)::text AS remit,
           COALESCE(sum(CASE WHEN d BETWEEN ${periodStart}::date AND ${periodEnd}::date AND dir = 'CREDIT' AND st = 'WHT_CORRECTION' THEN amt END), 0)::text AS corr,
           COALESCE(sum(CASE WHEN d BETWEEN ${periodStart}::date AND ${periodEnd}::date AND dir = 'DEBIT' AND st <> 'WHT_REMITTANCE' THEN amt END), 0)::text AS "oDeb",
           COALESCE(sum(CASE WHEN d BETWEEN ${periodStart}::date AND ${periodEnd}::date AND dir = 'CREDIT' AND st NOT IN ('MATURITY_SETTLEMENT', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER', 'INTEREST_PAYMENT', 'WHT_CORRECTION') THEN amt END), 0)::text AS "oCred",
           COALESCE(sum(CASE WHEN d <= ${periodEnd}::date THEN (CASE dir WHEN 'CREDIT' THEN amt ELSE -amt END) END), 0)::text AS closing
      FROM x`;
  const o = BigInt(r.opening), c = BigInt(r.credits), rem = BigInt(r.remit), cor = BigInt(r.corr), od = BigInt(r.oDeb), oc = BigInt(r.oCred), cl = BigInt(r.closing);
  return {
    currency,
    openingMinor: o.toString(),
    creditsMinor: c.toString(),
    remittancesMinor: rem.toString(),
    correctionsMinor: cor.toString(),
    otherDebitsMinor: od.toString(),
    otherCreditsMinor: oc.toString(),
    closingMinor: cl.toString(),
    identityHolds: o + c - rem + cor - od + oc === cl,
    negative: cl < 0n || o < 0n,
  };
}

/** Batch row values (everything the evidence guard requires; see ADMIN_A4A5_AUTHZ_GUARDS.sql 1g6 `cols`). */
export interface WhtBatchValues {
  batchReference: string;
  currency: string;
  authorityCode: string;
  periodStart: Date;
  periodEnd: Date;
  amountMinor: bigint;
  allocationCount: number;
  scheduleHash: string;
  whtPolicyCode: string;
  policyBasis: 'RELEASE_DECISION' | 'SYNTHETIC_TEST_ONLY';
  releaseDecisionId: string | null;
  clearingAccountCode: string;
  status: string;
  version: number;
  preparedByStaffId: string;
  preparedSessionId: string;
  authorizeApprovalId: string | null;
  settleApprovalId: string | null;
  failureCode: string | null;
  statementLineId: string | null;
  referenceKeyId: string | null;
  referenceDigest: string | null;
  valueDate: Date | null;
  journalId: string | null;
  cancelApprovalId: string | null;
  cancelReasonCode: string | null;
  correctionApprovalId: string | null;
  correctionReasonCode: string | null;
  correctionJournalId: string | null;
}

/** Exactly the guard's `cols` (29 columns), in its representation (dates YYYY-MM-DD, BIGINT as number). */
export const WHT_BATCH_CLAIM_COLUMNS = [
  'batchReference', 'currency', 'authorityCode', 'periodStart', 'periodEnd', 'amountMinor', 'allocationCount', 'scheduleHash',
  'whtPolicyCode', 'policyBasis', 'releaseDecisionId', 'clearingAccountCode', 'status', 'version', 'preparedByStaffId',
  'preparedSessionId', 'authorizeApprovalId', 'settleApprovalId', 'failureCode', 'statementLineId', 'referenceKeyId',
  'referenceDigest', 'valueDate', 'journalId', 'cancelApprovalId', 'cancelReasonCode', 'correctionApprovalId',
  'correctionReasonCode', 'correctionJournalId',
] as const;

export function whtBatchClaims(b: WhtBatchValues): Claims {
  return {
    batchReference: b.batchReference,
    currency: b.currency,
    authorityCode: b.authorityCode,
    periodStart: isoDate(b.periodStart),
    periodEnd: isoDate(b.periodEnd),
    amountMinor: claimInt(b.amountMinor),
    allocationCount: b.allocationCount,
    scheduleHash: b.scheduleHash,
    whtPolicyCode: b.whtPolicyCode,
    policyBasis: b.policyBasis,
    releaseDecisionId: b.releaseDecisionId,
    clearingAccountCode: b.clearingAccountCode,
    status: b.status,
    version: b.version,
    preparedByStaffId: b.preparedByStaffId,
    preparedSessionId: b.preparedSessionId,
    authorizeApprovalId: b.authorizeApprovalId,
    settleApprovalId: b.settleApprovalId,
    failureCode: b.failureCode,
    statementLineId: b.statementLineId,
    referenceKeyId: b.referenceKeyId,
    referenceDigest: b.referenceDigest,
    valueDate: isoDate(b.valueDate),
    journalId: b.journalId,
    cancelApprovalId: b.cancelApprovalId,
    cancelReasonCode: b.cancelReasonCode,
    correctionApprovalId: b.correctionApprovalId,
    correctionReasonCode: b.correctionReasonCode,
    correctionJournalId: b.correctionJournalId,
  };
}

/** The claimable values of a stored batch row (Prisma model WhtRemittanceBatch). */
export function whtBatchValuesOf(r: WhtBatchValues & Record<string, unknown>): WhtBatchValues {
  const out = {} as Record<string, unknown>;
  for (const k of WHT_BATCH_CLAIM_COLUMNS) out[k] = r[k];
  return out as unknown as WhtBatchValues;
}

/**
 * POL-26 release decision value (owner-recorded, a4a5_release_decisions.approvedValue) consumed by WHT remittance. Fields
 * that are absent or of the wrong type make the value unusable (fail closed): no authority / clearing account is ever assumed.
 */
export interface WhtReleaseValue {
  authorityCodes: string[];
  clearingAccountCode: string;
  whtPolicyCodes: string[];
}
export function whtReleaseValue(v: unknown): WhtReleaseValue | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const strs = (x: unknown) => (Array.isArray(x) && x.length > 0 && x.every((s) => typeof s === 'string' && s.length > 0) ? (x as string[]) : null);
  const authorityCodes = strs(o.authorityCodes);
  const whtPolicyCodes = strs(o.whtPolicyCodes);
  const clearing = typeof o.clearingAccountCode === 'string' && /^[0-9]{4}$/.test(o.clearingAccountCode) ? o.clearingAccountCode : null;
  if (!authorityCodes || !whtPolicyCodes || !clearing) return null;
  return { authorityCodes, clearingAccountCode: clearing, whtPolicyCodes };
}
