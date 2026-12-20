import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { ADMIN_CLOCK, AdminClock } from '../core/admin-clock';
import { forbidden, notFound, resourceVersionStale, validationFailed } from '../core/admin-errors';
import { lockStaffSet } from '../core/staff-locks';
import { ApprovalService, GovernanceCall, parseIfMatch, requireReason } from '../governance/approval.service';
import { PermissionResolver } from '../rbac/permission.resolver';
import { ADMIN_ERROR, adminError } from '../core/admin-errors';
import { HttpStatus } from '@nestjs/common';
import {
  blockedError,
  calculationPolicyStatus,
  etag,
  whtPolicyStatus,
  isoDate,
  isoTs,
  minor,
  newReference,
  newTermCalculationBlockers,
  objectOf,
  oneOf,
  onlyKeys,
  pageOf,
  parseDate,
  parseMinor,
  policyBlockers,
  requireIdempotencyKey,
  safeRef,
  Tx,
  uuidOf,
} from './a4a5-common';
import { accountEligibility, investmentClaims, InvestmentValues, productClaims, TERM_POLICY_KEYS, termBlockers, termClaims, TermPolicyFields, TermsInput, termsPayload, TermValues, withTermDefaults } from './a4a5-rules';
import {
  actionsFor,
  directAction,
  findDirectReplay,
  historyOf,
  keyDigest,
  lockIdempotencyKey,
  mapDirectWriteError,
  optCurrency,
  optDate,
  optEnum,
  optSearch,
  optUuid,
} from './a4a5-service-kit';
import {
  A4A5_APPROVAL_ACTIONS,
  A4A5_LIMITS,
  A4A5_ROUTE_ACTIONS,
  A4A5ApprovalAction,
  Blocker,
  BLOCKERS,
  CALCULATION_POLICIES,
  CONSENT_METHODS,
  DEFAULT_CALCULATION_POLICY,
  ELIGIBLE_ACCOUNT_TYPES,
  FUNDING_RELEASE_REASONS,
  INTEREST_PAYMENT_FREQUENCIES,
  INVESTMENT_STATUSES,
  MATURITY_STATUSES,
  PRODUCT_STATUSES,
  ROLLOVER_OPTIONS,
  SOLUTION_CODES,
  SUPPORTED_CURRENCIES,
  WHT_POLICIES,
} from './a4a5.constants';
import { EMPTY_RELEASE_STATE, loadReleaseState } from './a4a5-release-policy';
import { A4A5Approvals, INTEREST_PERIOD_BOUND_FIELDS } from './a4a5.handler';
import { calcPolicy, daysBetween, interestMinor, InterestError, periodFigures, policyDims } from './a4a5-interest';

type ProductRow = Prisma.ProductGetPayload<object>;
type TermRow = Prisma.ProductTermVersionGetPayload<object>;
type InvestmentRow = Prisma.InvestmentGetPayload<object>;
type MaturityRow = Prisma.InvestmentMaturityGetPayload<object>;
type PeriodRow = Prisma.InvestmentInterestPeriodGetPayload<object>;
export const INTEREST_PERIOD_HISTORY = ['INTEREST_PAYMENT_SETTLED'];

export const PRODUCT_DIRECT = ['PRODUCT_DRAFT_CREATED', 'PRODUCT_DRAFT_UPDATED'] as const;
export const INVESTMENT_DIRECT = ['INVESTMENT_DRAFT_CREATED'] as const;
export const PRODUCT_HISTORY = [...PRODUCT_DIRECT, 'PRODUCT_APPROVED', 'PRODUCT_PUBLISHED', 'PRODUCT_DEACTIVATED', 'PRODUCT_TERMS_VERSION_ADDED'];
export const INVESTMENT_HISTORY = [...INVESTMENT_DIRECT, 'INVESTMENT_APPROVED', 'INVESTMENT_FUNDED', 'INVESTMENT_FUNDING_RELEASED', 'INVESTMENT_BOOKED', 'MATURITY_SETTLED', 'INVESTMENT_REDEEMED', 'INVESTMENT_PARTIALLY_REDEEMED', 'INVESTMENT_ROLLED_OVER'];
export const MATURITY_HISTORY = ['MATURITY_SETTLED'];

/** Which approval steps apply to a row's current state (otherwise UNAVAILABLE). */
const PRODUCT_APPLIES: Record<string, readonly string[]> = {
  PRODUCT_APPROVE: ['DRAFT'],
  PRODUCT_PUBLISH: ['APPROVED', 'PUBLISHED'],
  PRODUCT_DEACTIVATE: ['APPROVED', 'PUBLISHED'],
  PRODUCT_TERMS_CHANGE: ['APPROVED', 'PUBLISHED'],
};
const INVESTMENT_APPLIES: Record<string, readonly string[]> = {
  INVESTMENT_APPROVE: ['DRAFT'],
  INVESTMENT_FUNDING_VERIFY: ['FUNDING_PENDING'],
  INVESTMENT_FUNDING_RELEASE: ['FUNDED'],
  INVESTMENT_BOOK: ['FUNDED'],
  INVESTMENT_REDEMPTION: ['BOOKED'],
  INVESTMENT_ROLLOVER: ['BOOKED'],
};

export type ParsedTerms = Omit<TermsInput, keyof TermPolicyFields> & Partial<TermPolicyFields>;

/**
 * Strict ProductTermsInput (unknown fields → 400). The 0.4.0 policy fields are optional: an omitted field takes the
 * management default for the product type (withTermDefaults). Internal consistency mirrors the database CHECKs.
 */
export function parseTermsInput(v: unknown): ParsedTerms {
  const t = objectOf(v, 'terms');
  onlyKeys(t, ['currency', 'minAmountMinor', 'maxAmountMinor', 'tenorDays', 'annualRateBps', 'calculationPolicyCode', 'eligibility', 'effectiveFrom', 'termsReference', ...TERM_POLICY_KEYS], 'terms');
  if (typeof t.currency !== 'string' || !/^[A-Z]{3}$/.test(t.currency)) throw validationFailed('terms.currency must be a 3-letter ISO code.');
  const min = parseMinor(t.minAmountMinor, 'terms.minAmountMinor');
  const max = t.maxAmountMinor === undefined || t.maxAmountMinor === null ? null : parseMinor(t.maxAmountMinor, 'terms.maxAmountMinor');
  if (max !== null && max < min) throw validationFailed('terms.maxAmountMinor must be ≥ terms.minAmountMinor.');
  const int = (x: unknown, field: string, lo: number, hi: number): number | null => {
    if (x === undefined || x === null) return null;
    if (typeof x !== 'number' || !Number.isInteger(x) || x < lo || x > hi) throw validationFailed(`${field} must be an integer ${lo}–${hi}, or null.`);
    return x;
  };
  const tenorDays = int(t.tenorDays, 'terms.tenorDays', 1, A4A5_LIMITS.tenorDaysMax);
  const annualRateBps = int(t.annualRateBps, 'terms.annualRateBps', 0, A4A5_LIMITS.rateBpsMax);
  let calculationPolicyCode: string | null = null;
  if (t.calculationPolicyCode !== undefined && t.calculationPolicyCode !== null) calculationPolicyCode = oneOf(t.calculationPolicyCode, Object.keys(CALCULATION_POLICIES), 'terms.calculationPolicyCode');
  if (!Array.isArray(t.eligibility) || t.eligibility.length < 1 || t.eligibility.length > 3) throw validationFailed('terms.eligibility must list 1–3 account types.');
  const eligibility = t.eligibility.map((e, i) => oneOf(e, ELIGIBLE_ACCOUNT_TYPES, `terms.eligibility[${i}]`));
  if (new Set(eligibility).size !== eligibility.length) throw validationFailed('terms.eligibility must not repeat a type.');
  const effectiveFrom = t.effectiveFrom === undefined || t.effectiveFrom === null ? null : parseDate(t.effectiveFrom, 'terms.effectiveFrom');
  let termsReference: string | null = null;
  if (t.termsReference !== undefined && t.termsReference !== null) {
    if (typeof t.termsReference !== 'string' || t.termsReference.trim().length < 3 || t.termsReference.trim().length > A4A5_LIMITS.termsReferenceMax || !/^[A-Za-z0-9][A-Za-z0-9/_.: -]*$/.test(t.termsReference.trim())) {
      throw validationFailed(`terms.termsReference must be 3–${A4A5_LIMITS.termsReferenceMax} characters (letters, digits, / _ . : - and spaces).`);
    }
    termsReference = t.termsReference.trim();
  }
  const out: ParsedTerms = { currency: t.currency, minAmountMinor: min, maxAmountMinor: max, tenorDays, annualRateBps, calculationPolicyCode, eligibility, effectiveFrom, termsReference };
  const bool = (x: unknown, field: string): boolean | undefined => {
    if (x === undefined) return undefined;
    if (typeof x !== 'boolean') throw validationFailed(`${field} must be true or false.`);
    return x;
  };
  if (t.interestPaymentFrequency !== undefined) out.interestPaymentFrequency = oneOf(t.interestPaymentFrequency, INTEREST_PAYMENT_FREQUENCIES, 'terms.interestPaymentFrequency');
  out.earlyRedemptionAllowed = bool(t.earlyRedemptionAllowed, 'terms.earlyRedemptionAllowed');
  if (t.earlyRedemptionPenaltyBps !== undefined) out.earlyRedemptionPenaltyBps = int(t.earlyRedemptionPenaltyBps, 'terms.earlyRedemptionPenaltyBps', 0, 10000);
  out.partialRedemptionAllowed = bool(t.partialRedemptionAllowed, 'terms.partialRedemptionAllowed');
  if (t.minRedemptionMinor !== undefined) out.minRedemptionMinor = t.minRedemptionMinor === null ? null : parseMinor(t.minRedemptionMinor, 'terms.minRedemptionMinor');
  if (t.minRemainingPrincipalMinor !== undefined) out.minRemainingPrincipalMinor = t.minRemainingPrincipalMinor === null ? null : parseMinor(t.minRemainingPrincipalMinor, 'terms.minRemainingPrincipalMinor');
  if (t.rolloverOptions !== undefined) {
    if (!Array.isArray(t.rolloverOptions) || t.rolloverOptions.length > ROLLOVER_OPTIONS.length) throw validationFailed(`terms.rolloverOptions must list at most ${ROLLOVER_OPTIONS.length} options.`);
    const opts = t.rolloverOptions.map((o, i) => oneOf(o, ROLLOVER_OPTIONS, `terms.rolloverOptions[${i}]`));
    if (new Set(opts).size !== opts.length) throw validationFailed('terms.rolloverOptions must not repeat an option.');
    out.rolloverOptions = opts;
  }
  if (t.withholdingTaxPolicyCode !== undefined) {
    out.withholdingTaxPolicyCode = t.withholdingTaxPolicyCode === null ? null : oneOf(t.withholdingTaxPolicyCode, Object.keys(WHT_POLICIES), 'terms.withholdingTaxPolicyCode');
  }
  for (const k of Object.keys(out) as Array<keyof ParsedTerms>) if (out[k] === undefined) delete out[k];
  return out;
}

/** Defaults for the product type + the database CHECK consistency rules (400 when the combination is impossible). */
export function resolveTerms(solutionCode: string, parsed: ParsedTerms): TermsInput {
  const t = withTermDefaults(solutionCode, parsed);
  // 0.5.0 (DEC-2 #1): a FIXED_NOTE term set without a calculation policy gets the default (ACT/365, nearest kobo). Booked /
  // approved versions are never rewritten — this applies only to a term set being saved or proposed now.
  if (solutionCode === 'FIXED_NOTE' && t.calculationPolicyCode === null) t.calculationPolicyCode = DEFAULT_CALCULATION_POLICY;
  if (t.earlyRedemptionAllowed !== (t.earlyRedemptionPenaltyBps !== null)) throw validationFailed('terms.earlyRedemptionPenaltyBps is required exactly when early redemption is allowed.');
  if (t.partialRedemptionAllowed && !t.earlyRedemptionAllowed) throw validationFailed('terms.partialRedemptionAllowed needs earlyRedemptionAllowed.');
  if ((t.minRedemptionMinor !== null || t.minRemainingPrincipalMinor !== null) && !t.partialRedemptionAllowed) {
    throw validationFailed('terms.minRedemptionMinor / minRemainingPrincipalMinor apply only when partial redemption is allowed.');
  }
  return t;
}

function parseName(v: unknown): string {
  if (typeof v !== 'string') throw validationFailed('name is required.');
  const t = v.trim();
  if (t.length < A4A5_LIMITS.nameMin || t.length > A4A5_LIMITS.nameMax) throw validationFailed(`name must be ${A4A5_LIMITS.nameMin}–${A4A5_LIMITS.nameMax} characters.`);
  return t;
}

export function termView(t: TermRow) {
  return {
    productTermVersionId: t.id,
    version: t.version,
    status: t.status,
    currency: t.currency,
    minAmountMinor: minor(t.minAmountMinor)!,
    maxAmountMinor: minor(t.maxAmountMinor),
    tenorDays: t.tenorDays,
    annualRateBps: t.annualRateBps,
    calculationPolicyCode: t.calculationPolicyCode,
    calculationPolicyStatus: calculationPolicyStatus(t.calculationPolicyCode),
    ...policyDims(t.calculationPolicyCode),
    eligibility: [...t.eligibility],
    effectiveFrom: isoDate(t.effectiveFrom),
    termsReference: t.termsReference,
    interestPaymentFrequency: t.interestPaymentFrequency,
    earlyRedemptionAllowed: t.earlyRedemptionAllowed,
    earlyRedemptionPenaltyBps: t.earlyRedemptionPenaltyBps,
    partialRedemptionAllowed: t.partialRedemptionAllowed,
    minRedemptionMinor: minor(t.minRedemptionMinor),
    minRemainingPrincipalMinor: minor(t.minRemainingPrincipalMinor),
    rolloverOptions: [...t.rolloverOptions],
    withholdingTaxPolicyCode: t.withholdingTaxPolicyCode,
    withholdingTaxPolicyStatus: whtPolicyStatus(t.withholdingTaxPolicyCode),
    contentHash: t.contentHash,
    approvedAt: isoTs(t.approvedAt),
    approvedByStaffId: t.approvedByStaffId,
    approvalRequestId: t.approvalRequestId,
    createdAt: isoTs(t.createdAt)!,
  };
}

/**
 * Phase A4 — products (draft → approve → publish → deactivate / new term versions), investment instructions
 * (draft → approve → funding verify / release → book) and maturities (settlement), all decisions through the unchanged
 * A2 Approval Center. Direct writes are staging only (DRAFT rows, no money); every guarded row carries verifier
 * evidence; the database re-checks state, terms, eligibility and money.
 */
@Injectable()
export class ProductsInvestmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalService,
    private readonly handler: A4A5Approvals,
    private readonly resolver: PermissionResolver,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  private get db(): Tx {
    return this.prisma as unknown as Tx;
  }

  /** Signed-in ACTIVE staff with `permission` (locked, inside the write transaction). */
  private async requireActor(tx: Tx, staffId: string, permission: string) {
    const [me] = await lockStaffSet(tx, [staffId]);
    if (!me || me.status !== 'ACTIVE' || me.recoveryReviewRequiredAt !== null) throw forbidden();
    const perms = await this.resolver.resolve(staffId, tx);
    if (!perms.permissions.includes(permission)) throw forbidden('You do not have permission for this action.', { requiredPermission: permission });
  }

  // ── Products ──────────────────────────────────────────────────────────────

  async listProducts(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const status = optEnum(q.status, PRODUCT_STATUSES, 'status');
    const solutionCode = optEnum(q.solutionCode, SOLUTION_CODES, 'solutionCode');
    const s = optSearch(q.q);
    const where: Prisma.ProductWhereInput = {
      ...(status ? { status } : {}),
      ...(solutionCode ? { solutionCode } : {}),
      ...(s ? { OR: [{ name: { contains: s, mode: 'insensitive' } }, { productReference: s.toUpperCase() }] } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    const pub = await this.termVersions(rows.map((r) => r.publishedTermVersionId).filter((x): x is string => !!x));
    return { items: rows.map((r) => this.productItem(r, pub)), page, pageSize, total };
  }

  private async termVersions(ids: string[]) {
    const rows = ids.length ? await this.prisma.productTermVersion.findMany({ where: { id: { in: ids } } }) : [];
    return new Map(rows.map((r) => [r.id, r]));
  }

  private productItem(p: ProductRow, terms: Map<string, TermRow>) {
    return {
      productId: p.id,
      productReference: p.productReference,
      name: p.name,
      solutionCode: p.solutionCode,
      status: p.status,
      version: p.version,
      etag: etag(p.version),
      publishedTermVersionId: p.publishedTermVersionId,
      publishedTermVersion: p.publishedTermVersionId ? (terms.get(p.publishedTermVersionId)?.version ?? null) : null,
      createdAt: isoTs(p.createdAt)!,
      updatedAt: isoTs(p.updatedAt)!,
    };
  }

  async getProduct(viewerId: string, id: string) {
    const p = await this.prisma.product.findUnique({ where: { id } });
    if (!p) throw notFound('The product');
    const [versions, investmentCount, perms, history] = await Promise.all([
      this.prisma.productTermVersion.findMany({ where: { productId: id }, orderBy: { version: 'desc' }, take: 50 }),
      this.prisma.investment.count({ where: { productId: id } }),
      this.resolver.resolve(viewerId),
      historyOf(this.prisma, 'product', id, PRODUCT_HISTORY),
    ]);
    const now = this.clock.now();
    const acts = await actionsFor(this.handler, this.prisma, {
      actions: A4A5_ROUTE_ACTIONS.product,
      targetType: 'product',
      targetId: id,
      version: p.version,
      perms: perms.permissions,
      applicable: (a) => (PRODUCT_APPLIES[a] ?? []).includes(p.status),
      now,
    });
    const draft = versions.find((v) => v.status === 'DRAFT') ?? null;
    const published = p.publishedTermVersionId ? (versions.find((v) => v.id === p.publishedTermVersionId) ?? null) : null;
    const latestApproved = versions.find((v) => v.status === 'APPROVED') ?? null;
    return {
      ...this.productItem(p, new Map(versions.map((v) => [v.id, v]))),
      terms: { draft: draft && termView(draft), published: published && termView(published), latestApproved: latestApproved && termView(latestApproved), versions: versions.map(termView) },
      publishedAt: isoTs(p.publishedAt),
      deactivatedAt: isoTs(p.deactivatedAt),
      investmentCount,
      history,
      availableActions: {
        ...acts.availableActions,
        EDIT_DRAFT: directAction({ enabled: this.handler.featureEnabled('A4'), permission: 'products.draft', perms: perms.permissions, blockers: [], applicable: p.status === 'DRAFT' }),
      },
      stepUp: acts.stepUp,
    };
  }

  async createProduct(call: GovernanceCall, b: Record<string, unknown>) {
    this.handler.assertFeature('A4');
    const key = requireIdempotencyKey(call.idempotencyKey);
    onlyKeys(b, ['name', 'solutionCode', 'terms']);
    const name = parseName(b.name);
    const solutionCode = oneOf(b.solutionCode, SOLUTION_CODES, 'solutionCode');
    const terms = resolveTerms(solutionCode, parseTermsInput(b.terms));
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, ['PRODUCT_DRAFT_CREATED'], call.contentSha256);
    if (replay) return this.getProduct(call.session.staffId, replay);
    const tb = [...termBlockers(solutionCode, terms), ...newTermCalculationBlockers(terms.calculationPolicyCode)];
    if (tb.length) throw blockedError(tb, 'These terms cannot be saved.');
    const id = randomUUID();
    const tid = randomUUID();
    let target: string = id;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        const again = await findDirectReplay(tx, call.session.staffId, key, ['PRODUCT_DRAFT_CREATED'], call.contentSha256);
        if (again) {
          target = again;
          return;
        }
        await this.requireActor(tx, call.session.staffId, 'products.draft');
        const pv = {
          productReference: newReference('SFP'),
          name,
          solutionCode,
          status: 'DRAFT',
          publishedTermVersionId: null,
          createdByStaffId: call.session.staffId,
          lastChangeApprovalId: null,
          publishedAt: null,
          deactivatedAt: null,
          version: 1,
        };
        await tx.product.create({ data: { id, ...pv, authzEvidence: this.evidence.seal('products', 'I', id, productClaims(pv), { session: call.session.sessionId }) } });
        const tv: TermValues = { productId: id, version: 1, status: 'DRAFT', ...terms, approvedAt: null, approvedByStaffId: null, approvalRequestId: null, createdByStaffId: call.session.staffId };
        await tx.productTermVersion.create({ data: { id: tid, ...tv, authzEvidence: this.evidence.seal('product_term_versions', 'I', tid, termClaims(tv), { session: call.session.sessionId }) } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'PRODUCT_DRAFT_CREATED',
          targetType: 'product',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { productReference: pv.productReference, toStatus: 'DRAFT', termVersion: 1, version: 1, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapDirectWriteError(e, BLOCKERS.TERMS_INCOMPLETE);
    }
    return this.getProduct(call.session.staffId, target);
  }

  /** PATCH /products/{id}/draft — name and/or the DRAFT term version, only while DRAFT (If-Match = product version). */
  async updateProductDraft(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    this.handler.assertFeature('A4');
    const key = requireIdempotencyKey(call.idempotencyKey);
    const ifMatch = parseIfMatch(call.ifMatch);
    if (ifMatch === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the product version is required.');
    onlyKeys(b, ['name', 'terms']);
    if (b.name === undefined && b.terms === undefined) throw validationFailed('Give name and/or terms.');
    const name = b.name === undefined ? undefined : parseName(b.name);
    const parsed = b.terms === undefined ? undefined : parseTermsInput(b.terms);
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, ['PRODUCT_DRAFT_UPDATED'], call.contentSha256, id);
    if (replay) return this.getProduct(call.session.staffId, replay);
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        if (await findDirectReplay(tx, call.session.staffId, key, ['PRODUCT_DRAFT_UPDATED'], call.contentSha256, id)) return;
        await this.requireActor(tx, call.session.staffId, 'products.draft');
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "products" WHERE "id" = ${id}::uuid FOR UPDATE`;
        if (!rows.length) throw notFound('The product');
        const p = await tx.product.findUniqueOrThrow({ where: { id } });
        if (p.version !== ifMatch) throw resourceVersionStale(p.version);
        if (p.status !== 'DRAFT') throw blockedError([BLOCKERS.PRODUCT_NOT_DRAFT], 'Only a DRAFT product can be edited.');
        const draft = await tx.productTermVersion.findFirst({ where: { productId: id, status: 'DRAFT' } });
        if (!draft) throw blockedError([BLOCKERS.TERM_VERSION_NOT_DRAFT]);
        const terms = parsed === undefined ? undefined : resolveTerms(p.solutionCode, parsed);
        if (terms) {
          const tb = [...termBlockers(p.solutionCode, terms), ...newTermCalculationBlockers(terms.calculationPolicyCode)];
          if (tb.length) throw blockedError(tb, 'These terms cannot be saved.');
          const tv: TermValues = { ...draft, ...terms };
          await tx.productTermVersion.update({
            where: { id: draft.id },
            data: { ...terms, authzEvidence: this.evidence.seal('product_term_versions', 'U', draft.id, termClaims(tv), { session: call.session.sessionId, actor: call.session.staffId }) },
          });
        }
        const next = { ...p, name: name ?? p.name, version: p.version + 1 };
        await tx.product.update({
          where: { id },
          data: { name: next.name, version: next.version, authzEvidence: this.evidence.seal('products', 'U', id, productClaims(next), { session: call.session.sessionId, actor: call.session.staffId }) },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'PRODUCT_DRAFT_UPDATED',
          targetType: 'product',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { fromStatus: 'DRAFT', toStatus: 'DRAFT', version: next.version, termsChanged: !!terms, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapDirectWriteError(e, BLOCKERS.PRODUCT_NOT_DRAFT);
    }
    return this.getProduct(call.session.staffId, id);
  }

  async requestProductChange(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const action = oneOf(b.action, A4A5_ROUTE_ACTIONS.product, 'action');
    const reason = requireReason(b.reason);
    const p = await this.prisma.product.findUnique({ where: { id } });
    if (!p) throw notFound('The product');
    const base = { productReference: p.productReference, productName: p.name, solutionCode: p.solutionCode, fromStatus: p.status };
    let payload: Record<string, unknown>;
    if (action === 'PRODUCT_APPROVE' || action === 'PRODUCT_PUBLISH') {
      onlyKeys(b, ['action', 'reason', 'productTermVersionId']);
      const tvId = uuidOf(b.productTermVersionId, 'productTermVersionId');
      const tv = await this.prisma.productTermVersion.findFirst({ where: { id: tvId, productId: id } });
      if (!tv) throw notFound('The term version');
      payload = { ...base, productTermVersionId: tvId, termVersion: tv.version, toStatus: action === 'PRODUCT_APPROVE' ? 'APPROVED' : 'PUBLISHED' };
    } else if (action === 'PRODUCT_DEACTIVATE') {
      onlyKeys(b, ['action', 'reason']);
      payload = { ...base, toStatus: 'DEACTIVATED' };
    } else {
      onlyKeys(b, ['action', 'reason', 'terms']);
      const terms = resolveTerms(p.solutionCode, parseTermsInput(b.terms));
      const nb = newTermCalculationBlockers(terms.calculationPolicyCode);
      if (nb.length) throw blockedError(nb, 'These terms cannot be proposed.');
      payload = { ...base, toStatus: p.status, terms: termsPayload(terms) };
    }
    return this.approvals.createTargeted(call, { action, targetId: id, payload, reason });
  }

  // ── Investments ───────────────────────────────────────────────────────────

  async listInvestments(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const accountId = optUuid(q.accountId, 'accountId');
    const productId = optUuid(q.productId, 'productId');
    const status = optEnum(q.status, INVESTMENT_STATUSES, 'status');
    const currency = optCurrency(q.currency);
    const s = optSearch(q.q)?.toUpperCase();
    let accountIds: string[] | undefined;
    if (s && /^SF[IJC]-/.test(s)) accountIds = (await this.prisma.investmentAccount.findMany({ where: { accountReference: s }, select: { id: true } })).map((a) => a.id);
    const where: Prisma.InvestmentWhereInput = {
      ...(accountId ? { investmentAccountId: accountId } : {}),
      ...(productId ? { productId } : {}),
      ...(status ? { status } : {}),
      ...(currency ? { currency } : {}),
      ...(s ? (accountIds ? { investmentAccountId: { in: accountIds } } : { investmentReference: s }) : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.investment.count({ where }),
      this.prisma.investment.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { items: await this.investmentItems(rows), page, pageSize, total };
  }

  private async investmentItems(rows: InvestmentRow[]) {
    if (!rows.length) return [];
    const [accounts, products, terms, maturities] = await Promise.all([
      this.prisma.investmentAccount.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.investmentAccountId))] } }, select: { id: true, accountReference: true } }),
      this.prisma.product.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.productId))] } } }),
      this.prisma.productTermVersion.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.productTermVersionId))] } } }),
      this.prisma.investmentMaturity.findMany({ where: { investmentId: { in: rows.map((r) => r.id) } } }),
    ]);
    const A = new Map(accounts.map((a) => [a.id, a.accountReference]));
    const P = new Map(products.map((p) => [p.id, p]));
    const T = new Map(terms.map((t) => [t.id, t]));
    const M = new Map(maturities.map((m) => [m.investmentId, m]));
    return rows.map((i) => {
      const p = P.get(i.productId)!;
      const m = M.get(i.id);
      const booked = i.status === 'BOOKED';
      const matured = i.status === 'MATURED';
      return {
        investmentId: i.id,
        investmentReference: i.investmentReference,
        accountId: i.investmentAccountId,
        accountReference: A.get(i.investmentAccountId) ?? '',
        productId: i.productId,
        productReference: p.productReference,
        productTermVersionId: i.productTermVersionId,
        termVersion: T.get(i.productTermVersionId)?.version ?? 1,
        solutionCode: p.solutionCode,
        solutionName: p.name,
        requestedAmountMinor: minor(i.requestedAmountMinor)!,
        amountInvestedMinor: minor(i.amountInvestedMinor),
        currency: i.currency,
        status: i.status,
        startDate: isoDate(i.startDate),
        maturityDate: isoDate(i.maturityDate),
        // Book value only (no market valuation): BOOKED → booked principal; otherwise unavailable (never 0).
        currentValueMinor: booked && i.amountInvestedMinor !== null ? (BigInt(i.amountInvestedMinor) - BigInt(i.redeemedPrincipalMinor)).toString() : null,
        redeemedPrincipalMinor: BigInt(i.redeemedPrincipalMinor).toString(),
        outstandingPrincipalMinor: booked && i.amountInvestedMinor !== null ? (BigInt(i.amountInvestedMinor) - BigInt(i.redeemedPrincipalMinor)).toString() : null,
        rolledOverFromInvestmentId: i.rolledOverFromInvestmentId,
        closedAt: isoTs(i.closedAt),
        totalReturnMinor: matured && m ? minor(m.actualReturnMinor) : null,
        valuationStatus: booked ? 'BOOK_VALUE_PRINCIPAL' : matured ? 'SETTLED' : 'UNAVAILABLE',
        valuationAsOf: booked ? isoTs(i.bookedAt) : matured ? isoTs(i.maturedAt) : null,
        version: i.version,
        etag: etag(i.version),
        createdAt: isoTs(i.createdAt)!,
        updatedAt: isoTs(i.updatedAt)!,
      };
    });
  }

  async getInvestment(viewerId: string, id: string) {
    const i = await this.prisma.investment.findUnique({ where: { id } });
    if (!i) throw notFound('The investment');
    const [[item], term, reservation, journal, maturity, perms, history] = await Promise.all([
      this.investmentItems([i]),
      this.prisma.productTermVersion.findUniqueOrThrow({ where: { id: i.productTermVersionId } }),
      this.prisma.ledgerReservation.findFirst({ where: { sourceType: 'INVESTMENT', sourceId: id } }),
      this.prisma.ledgerJournal.findFirst({ where: { sourceType: 'INVESTMENT_BOOKING', sourceId: id } }),
      this.prisma.investmentMaturity.findUnique({ where: { investmentId: id } }),
      this.resolver.resolve(viewerId),
      historyOf(this.prisma, 'investment', id, INVESTMENT_HISTORY),
    ]);
    const acts = await actionsFor(this.handler, this.prisma, {
      actions: A4A5_ROUTE_ACTIONS.investment,
      targetType: 'investment',
      targetId: id,
      version: i.version,
      perms: perms.permissions,
      applicable: (a) => (INVESTMENT_APPLIES[a] ?? []).includes(i.status),
      now: this.clock.now(),
    });
    return {
      ...item,
      terms: termView(term),
      funding: reservation
        ? { reservationId: reservation.id, status: reservation.status, amountMinor: minor(reservation.amountMinor)!, currency: reservation.currency, reservedAt: isoTs(reservation.createdAt)!, approvalRequestId: reservation.approvalRequestId }
        : null,
      booking: journal && i.bookedAt ? { journalId: journal.id, journalReference: journal.journalReference, bookedAt: isoTs(i.bookedAt)!, approvalRequestId: journal.approvalRequestId } : null,
      maturity: maturity ? { maturityId: maturity.id, dueDate: isoDate(maturity.dueDate)!, status: maturity.status, principalMinor: minor(maturity.principalMinor)!, expectedReturnMinor: minor(maturity.expectedReturnMinor) } : null,
      redemptions: (await this.prisma.investmentRedemption.findMany({ where: { investmentId: id }, orderBy: { createdAt: 'asc' } })).map((r) => ({
        redemptionId: r.id,
        redemptionReference: r.redemptionReference,
        type: r.type,
        valueDate: isoDate(r.valueDate)!,
        principalMinor: minor(r.principalMinor)!,
        accruedInterestMinor: minor(r.accruedInterestMinor)!,
        penaltyMinor: minor(r.penaltyMinor)!,
        taxWithheldMinor: minor(r.taxWithheldMinor)!,
        netPayableMinor: minor(r.netPayableMinor)!,
        outstandingAfterMinor: minor(r.outstandingAfterMinor)!,
        approvalRequestId: r.approvalRequestId,
        createdAt: isoTs(r.createdAt)!,
      })),
      rollover: await this.rolloverView(id),
      periodicInterest: await this.periodicInterestView(i, term.interestPaymentFrequency),
      history,
      ...acts,
    };
  }

  /** 0.5.0 summary of credited periodic interest (all "0" for AT_MATURITY); the full schedule is GET interest-schedule. */
  private async periodicInterestView(i: { id: string; status: string }, frequency: string) {
    const rows = await this.prisma.investmentInterestPeriod.findMany({ where: { investmentId: i.id }, orderBy: { sequence: 'asc' } });
    let g = 0n;
    let tx = 0n;
    let settled = 0;
    for (const r of rows) {
      if (r.status !== 'SETTLED') continue;
      settled += 1;
      g += BigInt(r.grossInterestMinor ?? 0n);
      tx += BigInt(r.taxWithheldMinor ?? 0n);
    }
    const next = i.status === 'BOOKED' ? rows.find((r) => r.status !== 'SETTLED') : undefined;
    return {
      frequency,
      interimPeriodCount: rows.length,
      settledPeriodCount: settled,
      paidGrossMinor: g.toString(),
      paidTaxMinor: tx.toString(),
      paidNetMinor: (g - tx).toString(),
      nextDueDate: next ? isoDate(next.periodEnd) : null,
    };
  }

  private async rolloverView(id: string) {
    const r = await this.prisma.investmentRollover.findFirst({ where: { OR: [{ sourceInvestmentId: id }, { newInvestmentId: id }] } });
    if (!r) return null;
    return {
      rolloverId: r.id,
      role: r.sourceInvestmentId === id ? 'SOURCE' : 'SUCCESSOR',
      sourceInvestmentId: r.sourceInvestmentId,
      newInvestmentId: r.newInvestmentId,
      option: r.option,
      valueDate: isoDate(r.valueDate)!,
      sourcePrincipalMinor: minor(r.sourcePrincipalMinor)!,
      grossInterestMinor: minor(r.grossInterestMinor)!,
      taxWithheldMinor: minor(r.taxWithheldMinor)!,
      newPrincipalMinor: minor(r.newPrincipalMinor)!,
      cashCreditMinor: minor(r.cashCreditMinor)!,
      consentMethod: r.consentMethod,
      consentReference: r.consentReference,
      consentedAt: isoTs(r.consentedAt)!,
      approvalRequestId: r.approvalRequestId,
      periodicInterestPaidMinor: minor(r.periodicInterestPaidMinor)!,
      periodicTaxPaidMinor: minor(r.periodicTaxPaidMinor)!,
    };
  }

  async createInvestment(call: GovernanceCall, b: Record<string, unknown>) {
    this.handler.assertFeature('A4');
    const key = requireIdempotencyKey(call.idempotencyKey);
    onlyKeys(b, ['accountId', 'productId', 'productTermVersionId', 'requestedAmountMinor', 'currency']);
    const accountId = uuidOf(b.accountId, 'accountId');
    const productId = uuidOf(b.productId, 'productId');
    const termId = uuidOf(b.productTermVersionId, 'productTermVersionId');
    const amount = parseMinor(b.requestedAmountMinor, 'requestedAmountMinor');
    if (typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency)) throw validationFailed('currency must be a 3-letter ISO code.');
    const currency = b.currency;
    const replay = await findDirectReplay(this.prisma, call.session.staffId, key, INVESTMENT_DIRECT, call.contentSha256);
    if (replay) return this.getInvestment(call.session.staffId, replay);
    const id = randomUUID();
    let target: string = id;
    try {
      await this.prisma.$transaction(async (tx) => {
        await lockIdempotencyKey(tx, call.session.staffId, key);
        const again = await findDirectReplay(tx, call.session.staffId, key, INVESTMENT_DIRECT, call.contentSha256);
        if (again) {
          target = again;
          return;
        }
        await this.requireActor(tx, call.session.staffId, 'investments.prepare');
        const account = await tx.investmentAccount.findUnique({ where: { id: accountId }, select: { id: true } });
        if (!account) throw notFound('The account');
        // Product locked FOR SHARE: a concurrent publish / deactivate waits (the DB trigger re-checks the pinned version).
        const prows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "products" WHERE "id" = ${productId}::uuid FOR SHARE`;
        if (!prows.length) throw notFound('The product');
        const p = await tx.product.findUniqueOrThrow({ where: { id: productId } });
        const t = await tx.productTermVersion.findFirst({ where: { id: termId, productId } });
        if (!t) throw notFound('The term version');
        const blockers: Blocker[] = [];
        if (p.status === 'DEACTIVATED') blockers.push(BLOCKERS.PRODUCT_DEACTIVATED);
        else if (p.status !== 'PUBLISHED') blockers.push(BLOCKERS.PRODUCT_NOT_PUBLISHED);
        else if (p.publishedTermVersionId !== termId) blockers.push(BLOCKERS.PRODUCT_TERMS_CHANGED);
        if (currency !== t.currency || !(SUPPORTED_CURRENCIES as readonly string[]).includes(currency)) blockers.push(BLOCKERS.CURRENCY_NOT_SUPPORTED);
        if (amount < BigInt(t.minAmountMinor)) blockers.push(BLOCKERS.AMOUNT_BELOW_MINIMUM);
        if (t.maxAmountMinor !== null && amount > BigInt(t.maxAmountMinor)) blockers.push(BLOCKERS.AMOUNT_ABOVE_MAXIMUM);
        const elig = await accountEligibility(tx, accountId, { currency, eligibility: t.eligibility, lockSource: true });
        blockers.push(...elig.blockers);
        if (blockers.length) throw blockedError(blockers, 'This investment instruction cannot be prepared.');
        const v: InvestmentValues = {
          investmentReference: newReference('SFV'),
          investmentAccountId: accountId,
          productId,
          productTermVersionId: termId,
          requestedAmountMinor: amount,
          currency,
          status: 'DRAFT',
          amountInvestedMinor: null,
          startDate: null,
          maturityDate: null,
          bookedAt: null,
          maturedAt: null,
          approvalRequestId: null,
          fundingApprovalId: null,
          bookingApprovalId: null,
          maturityApprovalId: null,
          releaseApprovalId: null,
          releasedAt: null,
          createdByStaffId: call.session.staffId,
          version: 1,
          redeemedPrincipalMinor: 0n,
          closedApprovalId: null,
          closedAt: null,
          rolledOverFromInvestmentId: null,
        };
        await tx.investment.create({ data: { id, ...v, authzEvidence: this.evidence.seal('investments', 'I', id, investmentClaims(v), { session: call.session.sessionId }) } });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'INVESTMENT_DRAFT_CREATED',
          targetType: 'investment',
          targetId: id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { investmentReference: v.investmentReference, toStatus: 'DRAFT', amountMinor: amount.toString(), currency, version: 1, requestDigest: keyDigest(key), bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      mapDirectWriteError(e, BLOCKERS.PRODUCT_TERMS_CHANGED);
    }
    return this.getInvestment(call.session.staffId, target);
  }

  async requestInvestmentChange(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const action = oneOf(b.action, A4A5_ROUTE_ACTIONS.investment, 'action') as A4A5ApprovalAction;
    const reason = requireReason(b.reason);
    const i = await this.prisma.investment.findUnique({ where: { id } });
    if (!i) throw notFound('The investment');
    if (action === 'INVESTMENT_REDEMPTION') return this.requestRedemption(call, i, b, reason);
    if (action === 'INVESTMENT_ROLLOVER') return this.requestRollover(call, i, b, reason);
    let reasonCode: string | undefined;
    if (action === 'INVESTMENT_FUNDING_RELEASE') {
      onlyKeys(b, ['action', 'reason', 'reasonCode']);
      reasonCode = oneOf(b.reasonCode, FUNDING_RELEASE_REASONS, 'reasonCode');
    } else {
      onlyKeys(b, ['action', 'reason']);
    }
    const [[item]] = await Promise.all([this.investmentItems([i])]);
    const to: Record<string, string> = {
      INVESTMENT_APPROVE: 'FUNDING_PENDING',
      INVESTMENT_FUNDING_VERIFY: 'FUNDED',
      INVESTMENT_FUNDING_RELEASE: 'FUNDING_RELEASED',
      INVESTMENT_BOOK: 'BOOKED',
      INVESTMENT_REDEMPTION: 'REDEEMED',
      INVESTMENT_ROLLOVER: 'ROLLED_OVER',
    };
    const payload: Record<string, unknown> = {
      investmentReference: i.investmentReference,
      accountReference: item.accountReference,
      productReference: item.productReference,
      productName: item.solutionName,
      termVersion: item.termVersion,
      amountMinor: minor(i.requestedAmountMinor),
      currency: i.currency,
      fromStatus: i.status,
      toStatus: to[action],
      ...(reasonCode ? { reasonCode } : {}),
    };
    return this.approvals.createTargeted(call, { action, targetId: id, payload, reason });
  }

  // ── Early redemption / rollover (0.4.0, POL-04 / POL-05 / POL-21) ────────────

  /** GET /investments/{id}/redemption-quote — read-only server quote (no write, no step-up). */
  async redemptionQuote(viewerId: string, id: string, q: Record<string, string | undefined>) {
    this.handler.assertFeature('A4_A5');
    const amount = q.principalMinor === undefined ? null : minorAmountOf(q.principalMinor, 'principalMinor');
    const i = await this.prisma.investment.findUnique({ where: { id }, select: { id: true } });
    if (!i) throw notFound('The investment');
    const perms = await this.resolver.resolve(viewerId);
    const c = await this.handler.redemptionContext(this.prisma as unknown as Tx, id, amount, this.clock.now());
    const blockers = [...new Set([...policyBlockers('INVESTMENT_REDEMPTION', this.handler.synthetic, this.handler.synthetic ? EMPTY_RELEASE_STATE : await loadReleaseState(this.prisma as unknown as Tx)), ...c.blockers])];
    return {
      quote: c.quote,
      blockers,
      requiredPermission: A4A5_APPROVAL_ACTIONS.INVESTMENT_REDEMPTION.maker,
      checkerPermission: A4A5_APPROVAL_ACTIONS.INVESTMENT_REDEMPTION.checker,
      canRequest: perms.permissions.includes(A4A5_APPROVAL_ACTIONS.INVESTMENT_REDEMPTION.maker) && !blockers.length && !!c.quote?.quoteHash,
      policyMode: this.handler.synthetic ? 'SYNTHETIC_TEST_ONLY' : 'PRODUCTION',
      quotedAt: isoTs(this.clock.now())!,
    };
  }

  /** GET /investments/{id}/rollover-quote — read-only server quote for an option and a published target term version. */
  async rolloverQuote(viewerId: string, id: string, q: Record<string, string | undefined>) {
    this.handler.assertFeature('A4_A5');
    const option = q.option === undefined ? undefined : oneOf(q.option, ROLLOVER_OPTIONS, 'option');
    const target = q.targetTermVersionId === undefined ? undefined : uuidOf(q.targetTermVersionId, 'targetTermVersionId');
    const custom = q.rolloverPrincipalMinor === undefined ? undefined : minorAmountOf(q.rolloverPrincipalMinor, 'rolloverPrincipalMinor').toString();
    if (custom !== undefined && option !== 'CUSTOM_PARTIAL_PRINCIPAL') throw validationFailed('rolloverPrincipalMinor is only used with option CUSTOM_PARTIAL_PRINCIPAL.');
    const i = await this.prisma.investment.findUnique({ where: { id }, select: { id: true } });
    if (!i) throw notFound('The investment');
    const perms = await this.resolver.resolve(viewerId);
    const payload = option || target ? { option: option ?? null, targetTermVersionId: target ?? null, ...(option === 'CUSTOM_PARTIAL_PRINCIPAL' ? { rolloverPrincipalMinor: custom ?? null } : {}) } : null;
    const c = await this.handler.rolloverContext(this.prisma as unknown as Tx, id, payload, this.clock.now());
    // Consent is recorded with the request, not the quote: its blockers are not reported here.
    const consent = new Set<string>([BLOCKERS.ROLLOVER_CONSENT_REQUIRED, BLOCKERS.ROLLOVER_CONSENT_INVALID, BLOCKERS.ROLLOVER_TERMS_MISMATCH]);
    const blockers = [...new Set([...policyBlockers('INVESTMENT_ROLLOVER', this.handler.synthetic, this.handler.synthetic ? EMPTY_RELEASE_STATE : await loadReleaseState(this.prisma as unknown as Tx)), ...c.blockers.filter((b) => !consent.has(b))])];
    return {
      quote: c.quote,
      blockers,
      consentRequired: true,
      consentMethods: [...CONSENT_METHODS],
      requiredPermission: A4A5_APPROVAL_ACTIONS.INVESTMENT_ROLLOVER.maker,
      checkerPermission: A4A5_APPROVAL_ACTIONS.INVESTMENT_ROLLOVER.checker,
      canRequest: perms.permissions.includes(A4A5_APPROVAL_ACTIONS.INVESTMENT_ROLLOVER.maker) && !blockers.length && !!c.quote?.quoteHash,
      policyMode: this.handler.synthetic ? 'SYNTHETIC_TEST_ONLY' : 'PRODUCTION',
      quotedAt: isoTs(this.clock.now())!,
    };
  }

  private async requestRedemption(call: GovernanceCall, i: InvestmentRow, b: Record<string, unknown>, reason: string) {
    onlyKeys(b, ['action', 'reason', 'principalMinor', 'quoteHash']);
    const amount = minorAmountOf(b.principalMinor, 'principalMinor');
    const quoteHash = hashOf(b.quoteHash, 'quoteHash');
    const [item] = await this.investmentItems([i]);
    // Display copy for the checker; the binding figures are recomputed under lock by the precheck and must hash to quoteHash.
    const c = await this.handler.redemptionContext(this.prisma as unknown as Tx, i.id, amount, this.clock.now());
    const q = c.quote;
    const payload: Record<string, unknown> = {
      investmentReference: i.investmentReference,
      accountReference: item.accountReference,
      productReference: item.productReference,
      productName: item.solutionName,
      termVersion: item.termVersion,
      currency: i.currency,
      principalMinor: amount.toString(),
      quoteHash,
      redemptionType: q?.redemptionType ?? null,
      valueDate: q?.valueDate ?? null,
      daysElapsed: q?.daysElapsed ?? null,
      outstandingBeforeMinor: q?.outstandingBeforeMinor ?? null,
      outstandingAfterMinor: q?.outstandingAfterMinor ?? null,
      accruedInterestMinor: q?.accruedInterestMinor ?? null,
      penaltyBps: q?.penaltyBps ?? null,
      penaltyMinor: q?.penaltyMinor ?? null,
      whtPolicyCode: q?.whtPolicyCode ?? null,
      whtRateBps: q?.whtRateBps ?? null,
      taxableInterestMinor: q?.taxableInterestMinor ?? null,
      taxWithheldMinor: q?.taxWithheldMinor ?? null,
      netPayableMinor: q?.netPayableMinor ?? '',
      fromStatus: i.status,
      toStatus: q?.redemptionType === 'PARTIAL' ? 'BOOKED' : 'REDEEMED',
    };
    return this.approvals.createTargeted(call, { action: 'INVESTMENT_REDEMPTION', targetId: i.id, payload, reason });
  }

  private async requestRollover(call: GovernanceCall, i: InvestmentRow, b: Record<string, unknown>, reason: string) {
    onlyKeys(b, ['action', 'reason', 'option', 'targetTermVersionId', 'quoteHash', 'consent', 'rolloverPrincipalMinor']);
    const option = oneOf(b.option, ROLLOVER_OPTIONS, 'option');
    // DEC-2 #2: the custom amount is required for CUSTOM_PARTIAL_PRINCIPAL and forbidden otherwise (bound into the quote hash).
    let rolloverPrincipalMinor: string | null = null;
    if (option === 'CUSTOM_PARTIAL_PRINCIPAL') rolloverPrincipalMinor = minorAmountOf(b.rolloverPrincipalMinor, 'rolloverPrincipalMinor').toString();
    else if (b.rolloverPrincipalMinor !== undefined && b.rolloverPrincipalMinor !== null) throw validationFailed('rolloverPrincipalMinor is only used with option CUSTOM_PARTIAL_PRINCIPAL.');
    const targetTermVersionId = uuidOf(b.targetTermVersionId, 'targetTermVersionId');
    const quoteHash = hashOf(b.quoteHash, 'quoteHash');
    const cb = objectOf(b.consent, 'consent');
    onlyKeys(cb, ['method', 'reference', 'termsContentHash', 'consentedAt'], 'consent');
    const consent = {
      method: oneOf(cb.method, CONSENT_METHODS, 'consent.method'),
      reference: safeRef(cb.reference, 'consent.reference'),
      termsContentHash: hashOf(cb.termsContentHash, 'consent.termsContentHash'),
      consentedAt: timestampOf(cb.consentedAt, 'consent.consentedAt'),
    };
    const [item] = await this.investmentItems([i]);
    const c = await this.handler.rolloverContext(this.prisma as unknown as Tx, i.id, { option, targetTermVersionId, consent, rolloverPrincipalMinor }, this.clock.now());
    const q = c.quote;
    const payload: Record<string, unknown> = {
      investmentReference: i.investmentReference,
      accountReference: item.accountReference,
      productReference: item.productReference,
      productName: item.solutionName,
      termVersion: item.termVersion,
      currency: i.currency,
      option,
      targetTermVersionId,
      rolloverPrincipalMinor,
      quoteHash,
      consent,
      sourcePrincipalMinor: q?.sourcePrincipalMinor ?? null,
      grossInterestMinor: q?.grossInterestMinor ?? null,
      whtPolicyCode: q?.whtPolicyCode ?? null,
      taxWithheldMinor: q?.taxWithheldMinor ?? null,
      newPrincipalMinor: q?.newPrincipalMinor ?? null,
      cashCreditMinor: q?.cashCreditMinor ?? null,
      periodicInterestPaidMinor: q?.periodicInterestPaidMinor ?? null,
      periodicTaxPaidMinor: q?.periodicTaxPaidMinor ?? null,
      remainingInterestMinor: q?.remainingInterestMinor ?? null,
      remainingTaxMinor: q?.remainingTaxMinor ?? null,
      newMaturityDate: q?.target?.newMaturityDate ?? null,
      fromStatus: i.status,
      toStatus: 'ROLLED_OVER',
    };
    return this.approvals.createTargeted(call, { action: 'INVESTMENT_ROLLOVER', targetId: i.id, payload, reason });
  }

  // ── Maturities ────────────────────────────────────────────────────────────

  async listMaturities(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const dueFrom = optDate(q.dueFrom, 'dueFrom');
    const dueTo = optDate(q.dueTo, 'dueTo');
    const accountId = optUuid(q.accountId, 'accountId');
    const status = optEnum(q.status, MATURITY_STATUSES, 'status');
    const where: Prisma.InvestmentMaturityWhereInput = {
      ...(accountId ? { investmentAccountId: accountId } : {}),
      ...(status ? { status } : {}),
      ...(dueFrom || dueTo ? { dueDate: { ...(dueFrom ? { gte: dueFrom } : {}), ...(dueTo ? { lte: dueTo } : {}) } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.investmentMaturity.count({ where }),
      this.prisma.investmentMaturity.findMany({ where, orderBy: [{ dueDate: 'asc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);
    return { items: await this.maturityItems(rows), page, pageSize, total };
  }

  private async maturityItems(rows: MaturityRow[]) {
    if (!rows.length) return [];
    const [invs, accounts] = await Promise.all([
      this.prisma.investment.findMany({ where: { id: { in: rows.map((r) => r.investmentId) } }, select: { id: true, investmentReference: true } }),
      this.prisma.investmentAccount.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.investmentAccountId))] } }, select: { id: true, accountReference: true } }),
    ]);
    const I = new Map(invs.map((x) => [x.id, x.investmentReference]));
    const A = new Map(accounts.map((x) => [x.id, x.accountReference]));
    // 0.5.0: periodic interest already credited. A SCHEDULED maturity shows the live sum of SETTLED interim periods; a
    // settled / rolled-over maturity shows the amounts recorded on it at settlement.
    const open = rows.filter((m) => m.status === 'SCHEDULED').map((m) => m.investmentId);
    const live = new Map<string, { g: bigint; t: bigint }>();
    if (open.length) {
      for (const p of await this.prisma.investmentInterestPeriod.findMany({ where: { investmentId: { in: open }, status: 'SETTLED' }, select: { investmentId: true, grossInterestMinor: true, taxWithheldMinor: true } })) {
        const x = live.get(p.investmentId) ?? { g: 0n, t: 0n };
        live.set(p.investmentId, { g: x.g + BigInt(p.grossInterestMinor ?? 0n), t: x.t + BigInt(p.taxWithheldMinor ?? 0n) });
      }
    }
    const paid = (m: MaturityRow) => (m.status === 'SCHEDULED' ? (live.get(m.investmentId) ?? { g: 0n, t: 0n }) : { g: BigInt(m.periodicInterestPaidMinor), t: BigInt(m.periodicTaxPaidMinor) });
    return rows.map((m) => ({
      maturityId: m.id,
      investmentId: m.investmentId,
      investmentReference: I.get(m.investmentId) ?? '',
      accountId: m.investmentAccountId,
      accountReference: A.get(m.investmentAccountId) ?? '',
      currency: m.currency,
      dueDate: isoDate(m.dueDate)!,
      principalMinor: minor(m.principalMinor)!,
      expectedReturnMinor: minor(m.expectedReturnMinor),
      payableMinor: m.expectedReturnMinor === null ? null : (BigInt(m.principalMinor) + BigInt(m.expectedReturnMinor)).toString(),
      actualReturnMinor: minor(m.actualReturnMinor),
      // 0.4.0 withholding tax (recorded at settlement / rollover; null before, and null when no confirmed policy applied).
      taxableReturnMinor: minor(m.taxableReturnMinor),
      taxWithheldMinor: minor(m.taxWithheldMinor),
      whtPolicyCode: m.whtPolicyCode,
      whtRateBps: m.whtRateBps,
      netReturnMinor: m.actualReturnMinor === null ? null : (BigInt(m.actualReturnMinor) - BigInt(m.taxWithheldMinor ?? 0n)).toString(),
      calculationPolicyCode: m.calculationPolicyCode,
      periodicInterestPaidMinor: paid(m).g.toString(),
      periodicTaxPaidMinor: paid(m).t.toString(),
      status: m.status,
      settlementJournalId: m.settlementJournalId,
      settledAt: isoTs(m.settledAt),
      version: m.version,
      etag: etag(m.version),
      createdAt: isoTs(m.createdAt)!,
    }));
  }

  async getMaturity(viewerId: string, id: string) {
    const m = await this.prisma.investmentMaturity.findUnique({ where: { id } });
    if (!m) throw notFound('The maturity');
    const [[item], perms, history] = await Promise.all([this.maturityItems([m]), this.resolver.resolve(viewerId), historyOf(this.prisma, 'investment_maturity', id, MATURITY_HISTORY)]);
    const acts = await actionsFor(this.handler, this.prisma, {
      actions: A4A5_ROUTE_ACTIONS.maturity,
      targetType: 'investment_maturity',
      targetId: id,
      version: m.version,
      perms: perms.permissions,
      applicable: () => m.status === 'SCHEDULED',
      now: this.clock.now(),
    });
    return { ...item, history, ...acts };
  }

  async requestMaturitySettlement(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const action = oneOf(b.action, A4A5_ROUTE_ACTIONS.maturity, 'action');
    onlyKeys(b, ['action', 'reason']);
    const reason = requireReason(b.reason);
    const m = await this.prisma.investmentMaturity.findUnique({ where: { id } });
    if (!m) throw notFound('The maturity');
    const [item] = await this.maturityItems([m]);
    const payload = {
      investmentReference: item.investmentReference,
      accountReference: item.accountReference,
      dueDate: item.dueDate,
      principalMinor: item.principalMinor,
      expectedReturnMinor: item.expectedReturnMinor,
      payableMinor: item.payableMinor,
      currency: m.currency,
      calculationPolicyCode: m.calculationPolicyCode,
      fromStatus: m.status,
      toStatus: 'SETTLED',
    };
    return this.approvals.createTargeted(call, { action, targetId: id, payload, reason });
  }

  // ── 0.5.0 periodic interest (DEC-2 #1, POL-19) ─────────────────────────────

  /**
   * GET /investments/{id}/interest-schedule — the interim periods (rows scheduled at booking / rollover) + the FINAL period
   * (settled by the maturity / rollover). Unsettled figures are estimates on today's outstanding principal; settled ones are
   * the posted figures. Σ gross of all entries = lifetimeInterestMinor exactly (cumulative-difference method).
   */
  async interestSchedule(viewerId: string, id: string) {
    this.handler.assertFeature('A4_A5');
    const i = await this.prisma.investment.findUnique({ where: { id } });
    if (!i) throw notFound('The investment');
    const [term, rows, perms] = await Promise.all([
      this.prisma.productTermVersion.findUniqueOrThrow({ where: { id: i.productTermVersionId } }),
      this.prisma.investmentInterestPeriod.findMany({ where: { investmentId: id }, orderBy: { sequence: 'asc' } }),
      this.resolver.resolve(viewerId),
    ]);
    const now = this.clock.now();
    const today = isoDate(now)!;
    const code = term.calculationPolicyCode;
    const policy = code ? (() => { try { return calcPolicy(code); } catch (e) { if (e instanceof InterestError) return null; throw e; } })() : null;
    const outstanding = i.amountInvestedMinor === null ? null : BigInt(i.amountInvestedMinor) - BigInt(i.redeemedPrincipalMinor);
    const rate = term.annualRateBps;
    const wht = this.handler.whtOf(term.withholdingTaxPolicyCode);
    const canEstimate = policy !== null && outstanding !== null && rate !== null && i.startDate !== null && i.maturityDate !== null;
    const lifetime = canEstimate ? interestMinor(policy!, outstanding!, rate!, i.startDate!, i.maturityDate!) : null;
    let priorG = 0n;
    let priorT = 0n;
    let paidG = 0n;
    let paidT = 0n;
    const entries: Record<string, unknown>[] = [];
    const pendingByTarget = new Map<string, string>();
    if (rows.length) {
      const pend = await this.prisma.adminApprovalRequest.findMany({ where: { targetType: 'investment_interest_period', targetId: { in: rows.map((r) => r.id) }, status: 'PENDING' }, select: { id: true, targetId: true } });
      for (const p of pend) pendingByTarget.set(p.targetId, p.id);
    }
    const estimate = (start: Date, end: Date) => {
      if (!canEstimate) return null;
      try {
        return periodFigures(policy!, outstanding!, rate!, i.startDate!, start, end, { grossMinor: priorG, taxMinor: priorT }, wht && wht.status !== 'UNCONFIRMED' ? wht : null);
      } catch (e) {
        if (e instanceof InterestError) return null;
        throw e;
      }
    };
    const s = (v: bigint | null | undefined) => (v === null || v === undefined ? null : v.toString());
    for (const r of rows) {
      const settled = r.status === 'SETTLED';
      let f: { gross: bigint; tax: bigint; cumG: bigint; cumT: bigint; principal: bigint | null } | null = null;
      if (settled) {
        f = { gross: BigInt(r.grossInterestMinor ?? 0n), tax: BigInt(r.taxWithheldMinor ?? 0n), cumG: BigInt(r.cumulativeGrossMinor ?? 0n), cumT: BigInt(r.cumulativeTaxMinor ?? 0n), principal: r.principalMinor };
        paidG += f.gross;
        paidT += f.tax;
      } else {
        const e = estimate(r.periodStart, r.periodEnd);
        if (e) f = { gross: e.grossInterestMinor, tax: e.taxWithheldMinor, cumG: e.cumulativeGrossMinor, cumT: e.cumulativeTaxMinor, principal: outstanding };
      }
      if (f) {
        priorG = f.cumG;
        priorT = f.cumT;
      }
      const state = settled ? 'SETTLED' : i.status !== 'BOOKED' ? 'NOT_PAYABLE' : isoDate(r.periodEnd)! <= today ? 'DUE' : 'SCHEDULED';
      const acts = await actionsFor(this.handler, this.prisma, {
        actions: A4A5_ROUTE_ACTIONS.interest,
        targetType: 'investment_interest_period',
        targetId: r.id,
        version: r.version,
        perms: perms.permissions,
        applicable: () => r.status === 'SCHEDULED' && i.status === 'BOOKED',
        now,
      });
      entries.push({
        periodId: r.id,
        sequence: r.sequence,
        periodStart: isoDate(r.periodStart),
        periodEnd: isoDate(r.periodEnd),
        daysInPeriod: daysBetween(r.periodStart, r.periodEnd),
        isFinal: false,
        state,
        status: r.status,
        principalMinor: s(f?.principal),
        grossInterestMinor: s(f?.gross),
        taxWithheldMinor: s(f?.tax),
        netInterestMinor: f ? (f.gross - f.tax).toString() : null,
        cumulativeGrossMinor: s(f?.cumG),
        cumulativeTaxMinor: s(f?.cumT),
        estimated: !settled,
        settlementJournalId: r.settlementJournalId,
        settledAt: isoTs(r.settledAt),
        approvalRequestId: r.settlementApprovalId ?? pendingByTarget.get(r.id) ?? null,
        version: r.version,
        etag: etag(r.version),
        availableActions: acts.availableActions,
        stepUp: acts.stepUp,
      });
    }
    if (rows.length && i.maturityDate) {
      const last = rows[rows.length - 1];
      const e = estimate(last.periodEnd, i.maturityDate);
      const done = i.status === 'MATURED' || i.status === 'ROLLED_OVER';
      entries.push({
        periodId: null,
        sequence: last.sequence + 1,
        periodStart: isoDate(last.periodEnd),
        periodEnd: isoDate(i.maturityDate),
        daysInPeriod: daysBetween(last.periodEnd, i.maturityDate),
        isFinal: true,
        state: 'FINAL',
        status: null,
        principalMinor: s(outstanding),
        grossInterestMinor: s(e?.grossInterestMinor),
        taxWithheldMinor: s(e?.taxWithheldMinor),
        netInterestMinor: s(e?.netInterestMinor),
        cumulativeGrossMinor: s(e?.cumulativeGrossMinor),
        cumulativeTaxMinor: s(e?.cumulativeTaxMinor),
        estimated: !done,
        settlementJournalId: null,
        settledAt: null,
        approvalRequestId: null,
        version: null,
        etag: null,
        availableActions: null,
        stepUp: null,
      });
    }
    return {
      investmentId: i.id,
      investmentReference: i.investmentReference,
      currency: i.currency,
      status: i.status,
      frequency: term.interestPaymentFrequency,
      calculationPolicyCode: code,
      dayCountConvention: policy?.dayCount ?? null,
      roundingMode: policy?.rounding ?? null,
      annualRateBps: rate,
      startDate: isoDate(i.startDate),
      maturityDate: isoDate(i.maturityDate),
      outstandingPrincipalMinor: s(outstanding),
      lifetimeInterestMinor: s(lifetime),
      paidGrossMinor: paidG.toString(),
      paidTaxMinor: paidT.toString(),
      entries,
      businessDate: today,
    };
  }

  /** POST /interest-periods/{id}/change-requests — INTEREST_PAYMENT_SETTLEMENT (three-person; credits investor cash only). */
  async requestInterestPaymentSettlement(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const action = oneOf(b.action, A4A5_ROUTE_ACTIONS.interest, 'action');
    onlyKeys(b, ['action', 'reason']);
    const reason = requireReason(b.reason);
    const per: PeriodRow | null = await this.prisma.investmentInterestPeriod.findUnique({ where: { id } });
    if (!per) throw notFound('The interest period');
    const i = await this.prisma.investment.findUniqueOrThrow({ where: { id: per.investmentId } });
    const [item] = await this.investmentItems([i]);
    // Display copy + the bound amounts; the precheck recomputes them under lock (QUOTE_CHANGED on any difference).
    const c = await this.handler.interestPeriodContext(this.prisma as unknown as Tx, id, this.clock.now());
    const q = c.quote;
    const net = q ? BigInt(q.netInterestMinor) : null;
    const payload: Record<string, unknown> = {
      investmentReference: i.investmentReference,
      accountReference: item.accountReference,
      currency: per.currency,
      periodId: per.id,
      sequence: per.sequence,
      periodStart: isoDate(per.periodStart),
      periodEnd: isoDate(per.periodEnd),
      principalMinor: q?.principalMinor ?? null,
      calculationPolicyCode: per.calculationPolicyCode,
      cumulativeGrossMinor: q?.cumulativeGrossMinor ?? null,
      priorGrossMinor: q?.priorGrossMinor ?? null,
      grossInterestMinor: q?.grossInterestMinor ?? null,
      whtPolicyCode: q?.whtPolicyCode ?? null,
      whtRateBps: q?.whtRateBps ?? null,
      cumulativeTaxMinor: c.figures ? c.figures.cumulativeTaxMinor.toString() : null,
      priorTaxMinor: c.figures ? c.figures.priorTaxMinor.toString() : null,
      taxWithheldMinor: q?.taxWithheldMinor ?? null,
      netInterestMinor: q?.netInterestMinor ?? null,
      journalLines: q
        ? [
            { ledgerAccountCode: '5010', direction: 'DEBIT', amountMinor: q.grossInterestMinor },
            { ledgerAccountCode: '2310', direction: 'CREDIT', amountMinor: q.taxWithheldMinor },
            { ledgerAccountCode: '2010', direction: 'CREDIT', amountMinor: net!.toString() },
          ].filter((l) => l.amountMinor !== '0')
        : null,
      requiresIndependentVerification: true,
    };
    for (const k of INTEREST_PERIOD_BOUND_FIELDS) if (payload[k] === undefined) payload[k] = null;
    return this.approvals.createTargeted(call, { action, targetId: id, payload, reason });
  }
}

/** A positive whole amount in minor units (string of digits, ≤ 15 digits; no floats, no exponent). */
function minorAmountOf(v: unknown, field: string): bigint {
  if (typeof v !== 'string' || !/^[1-9][0-9]{0,14}$/.test(v)) throw validationFailed(`${field} must be a positive whole amount in minor units, as a string of digits.`);
  return BigInt(v);
}

function hashOf(v: unknown, field: string): string {
  if (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) throw validationFailed(`${field} must be a lowercase hex SHA-256.`);
  return v;
}

function timestampOf(v: unknown, field: string): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(v) || Number.isNaN(new Date(v).getTime())) {
    throw validationFailed(`${field} must be an ISO-8601 UTC timestamp.`);
  }
  return new Date(v).toISOString();
}
