import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { maskEmail } from '../../../common/utils/email-mask';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import { StaffStepUpService } from '../auth/services/staff-step-up.service';
import { AdminConfigService } from '../config/admin-config.service';
import { ts } from '../authz/authz-evidence';
import { AuthzEvidenceService } from '../authz/authz-evidence.service';
import { ADMIN_CLOCK, AdminClock, utc } from '../core/admin-clock';
import { ADMIN_ERROR, adminError, forbidden, notFound, resourceVersionStale, validationFailed } from '../core/admin-errors';
import { asConflict, lockStaffSet } from '../core/staff-locks';
import { ApprovalService, GovernanceCall, parseIfMatch, requireReason } from '../governance/approval.service';
import { isSuperAdminSingleActorRequest, SUPER_ADMIN_AUTHORIZATION_MODE } from '../governance/super-admin-authority';
import { PermissionResolver } from '../rbac/permission.resolver';
import {
  AccountFacts,
  accountBlockers,
  bankChangeBlockers,
  bankFact,
  sourceMatches,
  verificationBlockers,
  deactivationBlockers,
  investorVersion,
  loadAccountFacts,
  loadInvestorFacts,
} from './account-rules';
import { A3_BANK_SOURCE, BankSourcePort, BankSourceResult, maskedNumber } from './bank-source.reader';
import { blocked, InvestorAccountApprovals } from './investor-accounts.handler';
import {
  A3_APPROVAL_ACTIONS,
  A3_POLICY,
  A3ApprovalAction,
  ACCOUNT_STATUS_FILTERS,
  BANK_VERIFICATION_DECISIONS,
  BANK_VERIFICATION_METHODS,
  BANK_VERIFY_STEP_UP,
  Blocker,
  BLOCKERS,
  CLOSURE_REASON_CODES,
  DEACTIVATION_REASON_CODES,
  INVESTOR_IDENTITY_TYPES,
  KYC_STATUSES,
  QUARANTINE_RESOLUTIONS,
  SUSPENSION_REASON_CODES,
} from './investor-accounts.constants';

const IDEMPOTENCY_RE = /^[A-Za-z0-9_-]{16,64}$/;
const REF_RE = /^SF[IJC]-[0-9A-HJKMNP-TV-Z]{10}$/;

export function pageOf(q: { page?: string; pageSize?: string }) {
  const p = q.page === undefined ? 1 : Number(q.page);
  const s = q.pageSize === undefined ? A3_POLICY.pageSizeDefault : Number(q.pageSize);
  if (!Number.isInteger(p) || p < 1 || p > 10_000 || !Number.isInteger(s) || s < 1 || s > A3_POLICY.pageSizeMax) {
    throw validationFailed(`page must be ≥ 1 and pageSize 1–${A3_POLICY.pageSizeMax}.`);
  }
  return { page: p, pageSize: s };
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], field: string): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw validationFailed(`${field} must be one of ${allowed.join(', ')}.`);
  return v as T;
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function str(v: bigint | Prisma.Decimal | number | null | undefined): string {
  return v === null || v === undefined ? '0' : v.toString();
}

const opt = (d: Date | null | undefined) => (d ? utc(d) : null);

type BankVerificationDecision = (typeof BANK_VERIFICATION_DECISIONS)[number];

/** Blockers implied by the decrypting source read (bank name + last 4 only). */
export function readStateBlockers(src: BankSourceResult): Blocker[] {
  switch (src.state) {
    case 'OK':
      return [];
    case 'MISSING':
      return [BLOCKERS.BANK_DETAILS_MISSING];
    case 'INCOMPLETE':
      return [BLOCKERS.BANK_SOURCE_INCOMPLETE];
    case 'NOT_APPROVED':
      return [BLOCKERS.BANK_SOURCE_NOT_APPROVED];
    default:
      return [src.reason === 'JOINT_BANK_SOURCE_NOT_SUPPORTED' ? BLOCKERS.JOINT_BANK_SOURCE_NOT_SUPPORTED : BLOCKERS.BANK_SOURCE_UNAVAILABLE];
  }
}

export type ActionState = 'AVAILABLE' | 'DENIED' | 'BLOCKED' | 'PENDING_APPROVAL' | 'UNAVAILABLE';

/**
 * Phase A3 — Investor & Account Management (reads, maker requests, bank-detail verification) and read-only Portfolio
 * Management. Every state change is a maker-checker request through the A2 Approval Center, except the independent
 * manual bank-detail verification (its own permission + step-up; the verifier must be neither the maker nor the
 * checker of the change). Reads never return a full bank account number, a document or a password/credential field.
 */
@Injectable()
export class InvestorAccountsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalService,
    private readonly handler: InvestorAccountApprovals,
    private readonly resolver: PermissionResolver,
    private readonly stepUp: StaffStepUpService,
    private readonly evidence: AuthzEvidenceService,
    private readonly audit: AdminAuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
    @Inject(A3_BANK_SOURCE) private readonly bankSource: BankSourcePort,
    @Optional() @Inject(AdminConfigService) private readonly config?: AdminConfigService,
  ) {}

  // ── Availability (the same rules the request and the approval use) ──────

  private async pendingFor(targetType: string, targetId: string) {
    return this.prisma.adminApprovalRequest.findMany({
      where: { status: 'PENDING', targetType, targetId },
      select: { id: true, action: true, version: true, createdAt: true, makerStaffId: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  private availability(perms: string[], action: A3ApprovalAction, blockers: Blocker[], pending: Array<{ id: string; action: string }>) {
    const spec = A3_APPROVAL_ACTIONS[action];
    const base = { requiredPermission: spec.maker, checkerPermission: spec.checker };
    const p = pending.find((r) => r.action === action);
    if (p) return { ...base, state: 'PENDING_APPROVAL' as ActionState, approvalRequestId: p.id, blockers: [] as Blocker[] };
    if (!perms.includes(spec.maker)) return { ...base, state: 'DENIED' as ActionState, blockers: [] as Blocker[] };
    if (blockers.length) return { ...base, state: 'BLOCKED' as ActionState, blockers };
    return { ...base, state: 'AVAILABLE' as ActionState, blockers: [] as Blocker[] };
  }

  // ── Investors ────────────────────────────────────────────────────────────

  /**
   * Investor list. Filters, counts and item values come from ONE SQL projection (projectInvestors), so a filter value
   * always equals the value displayed on the row and `total` always counts exactly the filtered rows:
   *  • accountType = the person's identity type: INDIVIDUAL | CORPORATE | UNCLASSIFIED (no type selected). A person is
   *    never "JOINT"; joint membership is the separate `jointMember` filter / `jointMemberships` count.
   *  • corporate KYC / account come from the SELECTED corporate application: the most recent APPROVED one, otherwise
   *    the most recent one (createdAt desc, id asc) — the same application for the filter and the row.
   *  • accountStatus = the primary account's status, else QUARANTINED / NO_ACCOUNT / NOT_ELIGIBLE (see constants).
   */
  async listInvestors(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const conds: Prisma.Sql[] = [];
    if (q.q !== undefined) {
      const term = q.q.trim();
      if (term.length < A3_POLICY.searchMin || term.length > A3_POLICY.searchMax) throw validationFailed(`q must be ${A3_POLICY.searchMin}–${A3_POLICY.searchMax} characters.`);
      if (REF_RE.test(term.toUpperCase())) {
        const ref = term.toUpperCase();
        conds.push(Prisma.sql`EXISTS (SELECT 1 FROM "investment_accounts" a WHERE a."accountReference" = ${ref} AND (
            a."ownerUserId" = v."id"
         OR a."ownerCorporateAccountId" IN (SELECT o."ownerCorporateAccountId" FROM "onboarding_applications" o WHERE o."kind" = 'CORPORATE' AND o."initiatingUserId" = v."id")
         OR a."ownerJointAccountId" IN (SELECT m."jointAccountId" FROM "joint_account_members" m WHERE m."userId" = v."id")))`);
      } else {
        const t = term.toLowerCase();
        conds.push(Prisma.sql`(strpos(v."normalizedEmail", ${t}) > 0
          OR EXISTS (SELECT 1 FROM "investor_profiles" ip WHERE ip."userId" = v."id" AND (strpos(lower(ip."firstName"), ${t}) > 0 OR strpos(lower(ip."lastName"), ${t}) > 0))
          OR EXISTS (SELECT 1 FROM "corporate_applicant_profiles" cp WHERE cp."userId" = v."id" AND strpos(lower(cp."companyName"), ${t}) > 0))`);
      }
    }
    if (q.accountType !== undefined) {
      if (q.accountType === 'JOINT') throw validationFailed('accountType is the investor identity type (INDIVIDUAL, CORPORATE, UNCLASSIFIED); use jointMember=true for joint account members.');
      const t = oneOf(q.accountType, INVESTOR_IDENTITY_TYPES, 'accountType');
      conds.push(Prisma.sql`v."identityType" = ${t}`);
    }
    if (q.jointMember !== undefined) {
      if (q.jointMember !== 'true' && q.jointMember !== 'false') throw validationFailed('jointMember must be true or false.');
      conds.push(q.jointMember === 'true' ? Prisma.sql`v."jointMemberships" > 0` : Prisma.sql`v."jointMemberships" = 0`);
    }
    if (q.accountStatus !== undefined) conds.push(Prisma.sql`v."accountStatus" = ${oneOf(q.accountStatus, ACCOUNT_STATUS_FILTERS, 'accountStatus')}`);
    if (q.kycStatus !== undefined) conds.push(Prisma.sql`v."kycStatus" = ${oneOf(q.kycStatus, KYC_STATUSES, 'kycStatus')}`);
    if (q.deactivated !== undefined) {
      if (q.deactivated !== 'true' && q.deactivated !== 'false') throw validationFailed('deactivated must be true or false.');
      conds.push(Prisma.sql`v."deactivated" = ${q.deactivated === 'true'}`);
    }
    const where = conds.length ? Prisma.join(conds, ' AND ') : Prisma.sql`TRUE`;
    const [totalRows, rows] = await Promise.all([
      this.prisma.$queryRaw<Array<{ n: bigint }>>`${investorProjection()} SELECT count(*) AS n FROM v WHERE ${where}`,
      this.prisma.$queryRaw<ProjectedInvestor[]>`${investorProjection()} SELECT v.* FROM v WHERE ${where} ORDER BY v."createdAt" DESC, v."id" ASC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`,
    ]);
    const users = await this.prisma.user.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: INVESTOR_SELECT });
    const byId = new Map(users.map((u) => [u.id, u]));
    return { items: rows.filter((r) => byId.has(r.id)).map((r) => this.investorItem(byId.get(r.id)!, r)), page, pageSize, total: Number(totalRows[0].n) };
  }

  private async projectOne(userId: string): Promise<ProjectedInvestor | null> {
    const rows = await this.prisma.$queryRaw<ProjectedInvestor[]>`${investorProjection()} SELECT v.* FROM v WHERE v."id" = ${userId}::uuid`;
    return rows[0] ?? null;
  }

  private investorItem(u: InvestorRow, v: ProjectedInvestor) {
    return {
      investorId: u.id,
      accountId: v.accountId,
      accountReference: v.accountReference,
      displayName: displayNameOf(u),
      emailMasked: maskEmail(u.email),
      accountType: v.identityType,
      accountStatus: v.accountStatus,
      kycStatus: v.kycStatus,
      kycSource: v.identityType === 'CORPORATE' ? 'CORPORATE_APPLICATION' : 'INDIVIDUAL_KYC',
      corporateAccountId: v.identityType === 'CORPORATE' ? v.corpId : null,
      jointMember: v.jointMemberships > 0,
      jointMemberships: v.jointMemberships,
      deactivated: v.deactivated,
      createdAt: utc(u.createdAt),
      updatedAt: utc(u.updatedAt),
    };
  }

  async getInvestor(viewerId: string, userId: string) {
    const u = await this.prisma.user.findFirst({ where: { id: userId, role: 'INVESTOR' }, select: INVESTOR_SELECT });
    if (!u) throw notFound('The investor');
    const projected = await this.projectOne(userId);
    if (!projected) throw notFound('The investor');
    const facts = (await loadInvestorFacts(this.prisma as unknown as Prisma.TransactionClient, userId))!;
    const [perms, pending, deactivation, quarantine, portfolio] = await Promise.all([
      this.resolver.resolve(viewerId),
      this.pendingFor('investor_user', userId),
      this.prisma.investorDeactivation.findUnique({ where: { userId }, select: { deactivatedAt: true, reasonCode: true, approvalId: true, sessionsRevoked: true } }),
      this.prisma.investmentAccountQuarantine.findMany({ where: { subjectUserId: userId }, orderBy: { createdAt: 'asc' }, select: QUARANTINE_SELECT }),
      this.prisma.portfolio.findUnique({ where: { userId }, select: { id: true, investmentAccountId: true, _count: { select: { holdings: true, transactions: true } } } }),
    ]);
    const memberships = await this.prisma.jointAccountMember.findMany({ where: { userId }, select: { jointAccountId: true } });
    const corp = u.initiatedOnboardingApplications.map((a) => a.ownerCorporateAccountId).filter((x): x is string => !!x);
    const version = investorVersion(facts);
    return {
      ...this.investorItem(u, projected),
      version,
      etag: `"${version}"`,
      emailVerified: u.emailVerifiedAt !== null,
      accounts: facts.accounts.map((a) => ({
        accountId: a.id,
        accountReference: a.accountReference,
        accountType: a.ownerKind,
        status: a.status,
        relationship: a.ownerKind === 'INDIVIDUAL' ? 'OWNER' : a.ownerKind === 'JOINT' ? 'JOINT_MEMBER' : 'CORPORATE_INITIATOR',
      })),
      jointAccountIds: memberships.map((m) => m.jointAccountId),
      corporateAccountIds: [...new Set(corp)],
      deactivation: deactivation
        ? { deactivatedAt: utc(deactivation.deactivatedAt), reasonCode: deactivation.reasonCode, approvalRequestId: deactivation.approvalId, sessionsRevoked: deactivation.sessionsRevoked }
        : null,
      portfolio: portfolio
        ? { portfolioId: portfolio.id, linkedAccountId: portfolio.investmentAccountId, holdingsCount: portfolio._count.holdings, transactionsCount: portfolio._count.transactions }
        : null,
      quarantine: await this.quarantineViews(viewerId, quarantine),
      availableActions: { DEACTIVATE: this.availability(perms.permissions, 'INVESTOR_DEACTIVATE', deactivationBlockers(facts), pending) },
      stepUp: { DEACTIVATE: { operation: 'governance.request.INVESTOR_DEACTIVATE', targetType: 'investor_user', targetId: userId, targetVersion: version } },
    };
  }

  async requestDeactivation(call: GovernanceCall, userId: string, b: Record<string, unknown>) {
    const reasonCode = oneOf(b.reasonCode, DEACTIVATION_REASON_CODES, 'reasonCode');
    const reason = requireReason(b.reason);
    const u = await this.prisma.user.findFirst({ where: { id: userId, role: 'INVESTOR' }, select: { email: true } });
    if (!u) throw notFound('The investor');
    return this.approvals.createTargeted(call, { action: 'INVESTOR_DEACTIVATE', targetId: userId, payload: { reasonCode, investorLabel: maskEmail(u.email) }, reason });
  }

  // ── Accounts ─────────────────────────────────────────────────────────────

  async getAccount(viewerId: string, accountId: string) {
    const f = await loadAccountFacts(this.prisma as unknown as Prisma.TransactionClient, accountId);
    if (!f) throw notFound('The account');
    const [perms, pending, row] = await Promise.all([
      this.resolver.resolve(viewerId),
      this.pendingFor('investment_account', accountId),
      this.prisma.investmentAccount.findUniqueOrThrow({ where: { id: accountId }, select: { origin: true, currency: true, createdAt: true, updatedAt: true, backfillRunId: true, creationApprovalId: true } }),
    ]);
    const a = f.account;
    // BANK_DETAILS_CHANGE availability is computed by the SAME function as the bank-details view (source read included).
    const bankChange = await this.bankChange(f);
    const act = (x: A3ApprovalAction) => this.availability(perms.permissions, x, x === 'BANK_DETAILS_CHANGE' ? bankChange.blockers : accountBlockers(x, f), pending);
    // The bank summary (name + masked number) is bank-details.read data; accounts.read alone sees only its status.
    const canReadBank = perms.permissions.includes('bank-details.read');
    return {
      accountId: a.id,
      accountReference: a.accountReference,
      accountType: a.ownerKind,
      displayName: a.displayName ?? (await this.ownerLabel(f)),
      customDisplayName: a.displayName,
      status: a.status,
      currency: row.currency,
      version: a.version,
      etag: `"${a.version}"`,
      origin: row.origin,
      owner: { kind: f.owner.kind, userId: f.owner.userId, jointAccountId: f.owner.jointAccountId, corporateAccountId: f.owner.corporateAccountId, valid: f.ownerValid },
      kycStatus: f.kycStatus,
      jointMembers: f.members.map((m) => ({ investorId: m.userId, kycStatus: m.kycStatus, deactivated: f.deactivatedOwnerIds.includes(m.userId) })),
      deactivatedOwnerIds: f.deactivatedOwnerIds,
      quarantined: f.openQuarantine,
      bankDetails: f.currentBank
        ? {
            bankDetailsId: f.currentBank.id,
            status: f.currentBank.status,
            bankName: canReadBank ? f.currentBank.bankName : null,
            accountNumberMasked: canReadBank ? maskedNumber(f.currentBank.last4) : null,
            redacted: !canReadBank,
            matchesSource: sourceMatches(f.currentBank, f.bankSource),
            verifiedAt: opt(f.currentBank.verifiedAt),
          }
        : null,
      portfolio: f.portfolio ? { portfolioId: f.portfolio.id, holdingsCount: f.portfolio.holdingsCount } : null,
      lifecycle: {
        kycClearedAt: opt(a.kycClearedAt),
        activatedAt: opt(a.activatedAt),
        activationApprovalId: a.activationApprovalId,
        suspendedAt: opt(a.suspendedAt),
        suspensionApprovalId: a.suspensionApprovalId,
        closedAt: opt(a.closedAt),
        closureApprovalId: a.closureApprovalId,
        lastChangeApprovalId: a.lastChangeApprovalId,
      },
      createdAt: utc(row.createdAt),
      updatedAt: utc(row.updatedAt),
      availableActions: {
        ACTIVATE: act('ACCOUNT_ACTIVATE'),
        UPDATE: act('ACCOUNT_AMEND'),
        SUSPEND: act('ACCOUNT_SUSPEND'),
        CLOSE: act('ACCOUNT_CLOSE'),
        BANK_DETAILS_CHANGE: act('BANK_DETAILS_CHANGE'),
      },
      // Exact step-up bindings (operation per action; payloadHash = SHA-256 of the body that will be sent).
      stepUp: Object.fromEntries(
        (['ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE'] as const).map((action) => [
          action,
          { operation: `governance.request.${action}`, targetType: 'investment_account', targetId: a.id, targetVersion: a.version },
        ]),
      ),
      pendingRequests: pending.map((p) => ({ approvalRequestId: p.id, action: p.action, createdAt: utc(p.createdAt) })),
    };
  }

  private async ownerLabel(f: AccountFacts): Promise<string> {
    if (f.owner.kind === 'INDIVIDUAL' && f.owner.userId) {
      const u = await this.prisma.user.findUnique({ where: { id: f.owner.userId }, select: { email: true, investorProfile: { select: { firstName: true, lastName: true } } } });
      return u?.investorProfile ? `${u.investorProfile.firstName} ${u.investorProfile.lastName}`.trim() : u ? maskEmail(u.email) : f.account.accountReference;
    }
    if (f.owner.kind === 'JOINT' && f.owner.jointAccountId) {
      return (await this.prisma.jointAccount.findUnique({ where: { id: f.owner.jointAccountId }, select: { displayName: true } }))?.displayName ?? f.account.accountReference;
    }
    if (f.owner.kind === 'CORPORATE' && f.owner.corporateAccountId) {
      const d = await this.prisma.corporateOnboardingDetails.findFirst({
        where: { application: { ownerCorporateAccountId: f.owner.corporateAccountId, kind: 'CORPORATE' } },
        orderBy: { createdAt: 'desc' },
        select: { institutionName: true },
      });
      return d?.institutionName ?? f.account.accountReference;
    }
    return f.account.accountReference;
  }

  async requestActivation(call: GovernanceCall, accountId: string, b: Record<string, unknown>) {
    const reason = requireReason(b.reason);
    const a = await this.prisma.investmentAccount.findUnique({ where: { id: accountId }, select: { accountReference: true, ownerKind: true, status: true } });
    if (!a) throw notFound('The account');
    return this.approvals.createTargeted(call, {
      action: 'ACCOUNT_ACTIVATE',
      targetId: accountId,
      payload: { accountReference: a.accountReference, ownerKind: a.ownerKind, fromStatus: a.status, toStatus: 'ACTIVE' },
      reason,
    });
  }

  async requestChange(call: GovernanceCall, accountId: string, b: Record<string, unknown>) {
    const change = oneOf(b.change, ['UPDATE', 'SUSPEND', 'CLOSE'] as const, 'change');
    const reason = requireReason(b.reason);
    const a = await this.prisma.investmentAccount.findUnique({ where: { id: accountId }, select: { accountReference: true, ownerKind: true, status: true, displayName: true } });
    if (!a) throw notFound('The account');
    const base = { accountReference: a.accountReference, ownerKind: a.ownerKind, change, fromStatus: a.status };
    if (change === 'UPDATE') {
      const allowed = new Set(['change', 'reason', 'displayName']);
      for (const k of Object.keys(b)) if (!allowed.has(k)) throw validationFailed(`Only displayName can be changed (unexpected field ${k}).`);
      if (!('displayName' in b)) throw validationFailed('displayName is required (a string of 2–120 characters, or null to clear it).');
      let displayName: string | null = null;
      if (b.displayName !== null) {
        if (typeof b.displayName !== 'string' || b.displayName.trim().length < 2 || b.displayName.trim().length > 120) throw validationFailed('displayName must be 2–120 characters, or null.');
        displayName = b.displayName.trim();
      }
      return this.approvals.createTargeted(call, { action: 'ACCOUNT_AMEND', targetId: accountId, payload: { ...base, displayName, previousDisplayName: a.displayName }, reason });
    }
    if (change === 'SUSPEND') {
      const reasonCode = oneOf(b.reasonCode, SUSPENSION_REASON_CODES, 'reasonCode');
      return this.approvals.createTargeted(call, { action: 'ACCOUNT_SUSPEND', targetId: accountId, payload: { ...base, toStatus: 'SUSPENDED', reasonCode }, reason });
    }
    const reasonCode = oneOf(b.reasonCode, CLOSURE_REASON_CODES, 'reasonCode');
    return this.approvals.createTargeted(call, { action: 'ACCOUNT_CLOSE', targetId: accountId, payload: { ...base, toStatus: 'CLOSED', reasonCode }, reason });
  }

  // ── Bank details (masked foundation) ─────────────────────────────────────

  /**
   * The one BANK_DETAILS_CHANGE availability computation (account detail, bank-details view and the request use it):
   * account-state rules (incl. ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE) + the source identity state + the
   * decrypting read (bank name + last 4 only) + "already recorded" detection.
   */
  private async bankChange(f: AccountFacts): Promise<{ src: BankSourceResult; blockers: Blocker[] }> {
    const src = await this.bankSource.read(f.owner);
    const out: Blocker[] = [...accountBlockers('BANK_DETAILS_CHANGE', f), ...readStateBlockers(src)];
    if (src.state === 'OK') {
      const s = src.snapshot;
      out.push(...bankChangeBlockers(f, { source: s.source, sourceRecordId: s.sourceRecordId, sourceVersion: s.sourceVersion, bankName: s.bankName, last4: s.last4 }));
    }
    return { src, blockers: [...new Set(out)] };
  }

  async getBankDetails(viewerId: string, accountId: string) {
    const f = await loadAccountFacts(this.prisma as unknown as Prisma.TransactionClient, accountId);
    if (!f) throw notFound('The account');
    const [perms, history, change] = await Promise.all([
      this.resolver.resolve(viewerId),
      this.prisma.bankAccountRecord.findMany({ where: { investmentAccountId: accountId }, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 50 }),
      this.bankChange(f),
    ]);
    const src = change.src;
    const current = history.find((r) => r.status === 'PENDING_VERIFICATION' || r.status === 'VERIFIED') ?? null;
    const changeIds = history.map((r) => r.changeApprovalId);
    const changes = await this.prisma.adminApprovalRequest.findMany({ where: { id: { in: changeIds } }, select: { id: true, makerStaffId: true, checkerStaffId: true, authorizationMode: true } });
    const canVerify = (r: (typeof history)[number]) => {
      const none: BankVerificationDecision[] = [];
      if (r.status !== 'PENDING_VERIFICATION') return { state: 'UNAVAILABLE' as ActionState, blockers: [BLOCKERS.BANK_RECORD_NOT_PENDING], allowedDecisions: none };
      if (!perms.permissions.includes('bank-details.verify')) return { state: 'DENIED' as ActionState, blockers: [] as Blocker[], allowedDecisions: none };
      const c = changes.find((x) => x.id === r.changeApprovalId);
      const singleActor = !!c && isSuperAdminSingleActorRequest(c, viewerId, perms.roles, this.config?.superAdminFullAuthorityEnabled === true);
      if (c?.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && !singleActor) return { state: 'BLOCKED' as ActionState, blockers: [BLOCKERS.VERIFIER_NOT_INDEPENDENT], allowedDecisions: none };
      if (c && !singleActor && (c.makerStaffId === viewerId || c.checkerStaffId === viewerId)) return { state: 'BLOCKED' as ActionState, blockers: [BLOCKERS.VERIFIER_NOT_INDEPENDENT], allowedDecisions: none };
      const verifiedBlockers = verificationBlockers(f, bankFact(r), 'VERIFIED');
      const rejectBlockers = verificationBlockers(f, bankFact(r), 'REJECTED');
      if (rejectBlockers.length) return { state: 'BLOCKED' as ActionState, blockers: rejectBlockers, allowedDecisions: none };
      // A record whose source moved on can still be REJECTED (fail closed), never VERIFIED.
      if (verifiedBlockers.length) return { state: 'BLOCKED' as ActionState, blockers: verifiedBlockers, allowedDecisions: ['REJECTED'] as BankVerificationDecision[] };
      return { state: 'AVAILABLE' as ActionState, blockers: [] as Blocker[], allowedDecisions: [...BANK_VERIFICATION_DECISIONS] as BankVerificationDecision[] };
    };
    const pending = await this.pendingFor('investment_account', accountId);
    const view = (r: (typeof history)[number]) => ({
      bankDetailsId: r.id,
      status: r.status,
      bankName: r.bankName,
      accountNumberMasked: maskedNumber(r.accountNumberLast4),
      source: r.source,
      sourceVersion: r.sourceVersion,
      matchesSource: sourceMatches(bankFact(r), f.bankSource),
      version: r.version,
      etag: `"${r.version}"`,
      changeApprovalRequestId: r.changeApprovalId,
      verification: r.verifiedAt
        ? { decision: r.status === 'REJECTED' ? 'REJECTED' : 'VERIFIED', decidedAt: utc(r.verifiedAt), verifiedByStaffId: r.verifiedByStaffId, method: r.verificationMethod, reference: r.verificationReference, note: r.verificationNote }
        : null,
      supersededAt: opt(r.supersededAt),
      createdAt: utc(r.createdAt),
      verify: { ...canVerify(r), requiredPermission: 'bank-details.verify', stepUp: { operation: BANK_VERIFY_STEP_UP.operation, targetType: BANK_VERIFY_STEP_UP.targetType, targetId: r.id, targetVersion: r.version } },
    });
    const sourceView =
      src.state === 'OK'
        ? {
            state: 'OK',
            source: src.snapshot.source,
            sourceVersion: src.snapshot.sourceVersion,
            bankName: src.snapshot.bankName,
            accountNumberMasked: maskedNumber(src.snapshot.last4),
            matchesCurrent: !!current && sourceMatches(bankFact(current), f.bankSource) && current.accountNumberLast4 === src.snapshot.last4 && current.bankName === src.snapshot.bankName,
          }
        : src.state === 'UNAVAILABLE'
          ? { state: 'UNAVAILABLE', reason: src.reason }
          : { state: src.state };
    return {
      accountId,
      accountReference: f.account.accountReference,
      accountStatus: f.account.status,
      accountVersion: f.account.version,
      current: current ? view(current) : null,
      history: history.map(view),
      source: sourceView,
      availableActions: { BANK_DETAILS_CHANGE: this.availability(perms.permissions, 'BANK_DETAILS_CHANGE', change.blockers, pending) },
      stepUp: { BANK_DETAILS_CHANGE: { operation: 'governance.request.BANK_DETAILS_CHANGE', targetType: 'investment_account', targetId: accountId, targetVersion: f.account.version } },
    };
  }

  /**
   * Adopts the investor's CURRENT approved source bank details (individual KYC / corporate profile) as the account's
   * bank details, masked (bank name + last 4). Staff never type an account number. Requires an explicit If-Match
   * (account version). The source identity (row + version) is captured; the request is refused, and a pending
   * approval goes STALE, when the account is ACTIVE (suspend first) or the source moved on.
   */
  async requestBankChange(call: GovernanceCall, accountId: string, b: Record<string, unknown>) {
    const reason = requireReason(b.reason);
    for (const k of Object.keys(b)) if (k !== 'reason') throw validationFailed(`Bank details come from the investor's verified source; ${k} cannot be supplied.`);
    if (parseIfMatch(call.ifMatch) === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the account version is required.');
    const f = await loadAccountFacts(this.prisma as unknown as Prisma.TransactionClient, accountId);
    if (!f) throw notFound('The account');
    const { src, blockers } = await this.bankChange(f);
    if (blockers.length || src.state !== 'OK') {
      const e = blocked(blockers.length ? blockers : [BLOCKERS.BANK_SOURCE_UNAVAILABLE], 'The bank details cannot be adopted now.');
      throw adminError(e.status, e.code, e.message, e.context);
    }
    const s = src.snapshot;
    // createTargeted re-runs the same checks under the account lock (source FOR SHARE) before storing the request.
    return this.approvals.createTargeted(call, {
      action: 'BANK_DETAILS_CHANGE',
      targetId: accountId,
      payload: {
        accountReference: f.account.accountReference,
        source: s.source,
        sourceRecordId: s.sourceRecordId,
        sourceVersion: s.sourceVersion,
        bankName: s.bankName,
        last4: s.last4,
        accountNumberMasked: maskedNumber(s.last4),
      },
      reason,
    });
  }

  /**
   * Independent manual verification of a PENDING_VERIFICATION bank record (bank-details.verify). Idempotency-Key,
   * If-Match = record version, a fresh step-up (accounts.bank-details.verify, bank_account_record, id, version, body
   * digest) consumed here and sealed into the evidence. The verifier is neither the maker nor the checker of the
   * change (service + database). No external bank verification is simulated: the method names the document checked.
   */
  async verifyBankDetails(call: GovernanceCall, bankDetailsId: string, b: Record<string, unknown>) {
    this.handler.assertEnabled();
    const key = call.idempotencyKey;
    if (!key || !IDEMPOTENCY_RE.test(key)) throw adminError(HttpStatus.BAD_REQUEST, ADMIN_ERROR.IDEMPOTENCY_KEY_REQUIRED, 'An Idempotency-Key header (16–64 characters, A–Z a–z 0–9 _ -) is required.');
    const ifMatch = parseIfMatch(call.ifMatch);
    if (ifMatch === null) throw adminError(HttpStatus.PRECONDITION_REQUIRED, ADMIN_ERROR.PRECONDITION_REQUIRED, 'An If-Match header with the bank details version is required.');
    const decision = oneOf(b.decision, BANK_VERIFICATION_DECISIONS, 'decision');
    const method = oneOf(b.method, BANK_VERIFICATION_METHODS, 'method');
    if (typeof b.reference !== 'string' || b.reference.trim().length < 3 || b.reference.trim().length > 120) throw validationFailed('reference must be 3–120 characters (the document or case reference checked).');
    const reference = b.reference.trim();
    let note: string | null = null;
    if (b.note !== undefined && b.note !== null) {
      if (typeof b.note !== 'string' || b.note.trim().length > A3_POLICY.noteMax) throw validationFailed(`note must be at most ${A3_POLICY.noteMax} characters.`);
      note = b.note.trim() || null;
    }
    const keyDigest = sha256(key);

    const replay = await this.findVerificationReplay(call, bankDetailsId, keyDigest);
    if (replay) return replay;

    const now = this.clock.now();
    let denial: string | null = null;
    try {
      await this.prisma.$transaction(async (tx) => {
        const [me] = await lockStaffSet(tx, [call.session.staffId]);
        if (!me || me.status !== 'ACTIVE' || me.recoveryReviewRequiredAt !== null) throw forbidden();
        const perms = await this.resolver.resolve(call.session.staffId, tx);
        if (!perms.permissions.includes('bank-details.verify')) throw forbidden('You do not have permission for this action.', { requiredPermission: 'bank-details.verify' });
        // Lock order = the approval path's: account (FOR UPDATE) → bank record (FOR UPDATE) → source rows (FOR SHARE).
        // The record's account never changes, so reading it before the locks is safe.
        const owning = await tx.bankAccountRecord.findUnique({ where: { id: bankDetailsId }, select: { investmentAccountId: true } });
        if (!owning) throw notFound('The bank details');
        await tx.$queryRaw`SELECT "id" FROM "investment_accounts" WHERE "id" = ${owning.investmentAccountId}::uuid FOR UPDATE`;
        const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "bank_account_records" WHERE "id" = ${bankDetailsId}::uuid FOR UPDATE`;
        if (rows.length === 0) throw notFound('The bank details');
        const r = await tx.bankAccountRecord.findUniqueOrThrow({ where: { id: bankDetailsId } });
        if (ifMatch !== r.version) throw resourceVersionStale(r.version);
        if (r.status !== 'PENDING_VERIFICATION') {
          const e = blocked([BLOCKERS.BANK_RECORD_NOT_PENDING], 'These bank details are not awaiting verification.');
          throw adminError(e.status, e.code, e.message, e.context);
        }
        const facts = await loadAccountFacts(tx, r.investmentAccountId, { lockSource: true });
        if (!facts) throw notFound('The bank details');
        const vb = verificationBlockers(facts, bankFact(r), decision);
        if (vb.length) {
          const e = blocked(vb, decision === 'VERIFIED' ? 'These bank details cannot be verified now.' : 'These bank details cannot be decided now.');
          throw adminError(e.status, e.code, e.message, e.context);
        }
        const change = await tx.adminApprovalRequest.findUnique({
          where: { id: r.changeApprovalId },
          select: { makerStaffId: true, checkerStaffId: true, authorizationMode: true },
        });
        const singleActor = !!change && isSuperAdminSingleActorRequest(
          change,
          call.session.staffId,
          perms.roles,
          this.config?.superAdminFullAuthorityEnabled === true,
        );
        if (change?.authorizationMode === SUPER_ADMIN_AUTHORIZATION_MODE.SINGLE_ACTOR && !singleActor) {
          denial = 'SUPER_ADMIN_SINGLE_ACTOR_REQUIRED';
          throw forbidden('This bank verification is bound to its active Super Admin maker under the single-actor policy.');
        }
        if (change && !singleActor && (change.makerStaffId === call.session.staffId || change.checkerStaffId === call.session.staffId)) {
          denial = 'VERIFIER_NOT_INDEPENDENT';
          throw adminError(HttpStatus.FORBIDDEN, ADMIN_ERROR.SELF_APPROVAL_FORBIDDEN, 'The verifier must be independent of the person who requested and the person who approved this change.', {
            blockers: [BLOCKERS.VERIFIER_NOT_INDEPENDENT],
          });
        }
        const grant = await this.stepUp.consumeGrant(tx, call.session, call.stepUp, {
          operation: BANK_VERIFY_STEP_UP.operation,
          targetType: BANK_VERIFY_STEP_UP.targetType,
          targetId: r.id,
          targetVersion: r.version,
          payloadHash: call.contentSha256,
        });
        const v = r.version + 1;
        await tx.bankAccountRecord.update({
          where: { id: r.id },
          data: {
            status: decision,
            version: v,
            verifiedAt: now,
            verifiedByStaffId: call.session.staffId,
            verificationMethod: method,
            verificationReference: reference,
            verificationNote: note,
            authzEvidence: this.evidence.seal(
              'bank_account_records',
              'U',
              r.id,
              {
                status: decision,
                version: v,
                verifiedAt: ts(now),
                verifiedByStaffId: call.session.staffId,
                verificationMethod: method,
                verificationReference: reference,
                verificationNote: note,
                supersededAt: null,
                supersededByApprovalId: null,
              },
              { verifierGrant: grant },
            ),
          },
        });
        await this.audit.record(tx, {
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: decision === 'VERIFIED' ? 'BANK_DETAILS_VERIFIED' : 'BANK_DETAILS_REJECTED',
          targetType: 'bank_account_record',
          targetId: r.id,
          outcome: 'SUCCESS',
          requestId: call.meta.requestId ?? null,
          details: { bankRecord: r.id, status: decision, identityMethod: method, version: v, requestDigest: keyDigest, bodyDigest: call.contentSha256 },
        });
      });
    } catch (e) {
      if (denial) {
        await this.audit.recordDenial({
          actorKind: 'STAFF',
          actorStaffId: call.session.staffId,
          sessionId: call.session.sessionId,
          action: 'BANK_DETAILS_VERIFICATION_DENIED',
          targetType: 'bank_account_record',
          targetId: bankDetailsId,
          outcome: 'DENIED',
          reasonCode: denial,
          requestId: call.meta.requestId ?? null,
        });
      }
      asConflict(e);
    }
    return this.bankRecordView(bankDetailsId);
  }

  private async findVerificationReplay(call: GovernanceCall, id: string, keyDigest: string) {
    const prior = await this.prisma.adminAuditEvent.findFirst({
      where: {
        actorStaffId: call.session.staffId,
        action: { in: ['BANK_DETAILS_VERIFIED', 'BANK_DETAILS_REJECTED'] },
        details: { path: ['requestDigest'], equals: keyDigest },
      },
      select: { targetId: true, details: true },
    });
    if (!prior) return null;
    const d = (prior.details ?? {}) as Record<string, unknown>;
    if (prior.targetId !== id || d.bodyDigest !== call.contentSha256) {
      throw adminError(HttpStatus.UNPROCESSABLE_ENTITY, ADMIN_ERROR.IDEMPOTENCY_KEY_REUSED, 'This Idempotency-Key was already used for a different request.');
    }
    return { ...(await this.bankRecordView(id)), idempotentReplay: true };
  }

  private async bankRecordView(id: string) {
    const r = await this.prisma.bankAccountRecord.findUniqueOrThrow({ where: { id } });
    return {
      bankDetailsId: r.id,
      accountId: r.investmentAccountId,
      status: r.status,
      bankName: r.bankName,
      accountNumberMasked: maskedNumber(r.accountNumberLast4),
      version: r.version,
      etag: `"${r.version}"`,
      verification: r.verifiedAt
        ? { decision: r.status === 'REJECTED' ? 'REJECTED' : r.status === 'SUPERSEDED' ? 'VERIFIED' : r.status, decidedAt: utc(r.verifiedAt), verifiedByStaffId: r.verifiedByStaffId, method: r.verificationMethod, reference: r.verificationReference, note: r.verificationNote }
        : null,
    };
  }

  // ── Quarantine (reconciliation workflow) ─────────────────────────────────

  async listQuarantine(viewerId: string, q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    if (q.status !== undefined && q.status !== 'OPEN' && q.status !== 'RESOLVED') throw validationFailed('status must be OPEN or RESOLVED.');
    const where: Prisma.InvestmentAccountQuarantineWhereInput = q.status ? { status: q.status } : {};
    const [total, rows] = await Promise.all([
      this.prisma.investmentAccountQuarantine.count({ where }),
      this.prisma.investmentAccountQuarantine.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize, select: QUARANTINE_SELECT }),
    ]);
    return { items: await this.quarantineViews(viewerId, rows), page, pageSize, total };
  }

  /**
   * Quarantine rows with their RESOLVE availability (the viewer's permission, OPEN state and the pending resolution
   * request id). Which resolution fits (LINK_EXISTING_ACCOUNT / CREATE_ACCOUNT / NO_ACCOUNT) is validated when the
   * request is made (422 ACCOUNT_ACTION_BLOCKED with the blockers) and again at approval.
   */
  private async quarantineViews(viewerId: string, rows: QuarantineRow[]) {
    if (rows.length === 0) return [];
    const [perms, pending] = await Promise.all([
      this.resolver.resolve(viewerId),
      this.prisma.adminApprovalRequest.findMany({
        where: { status: 'PENDING', targetType: 'account_quarantine', targetId: { in: rows.map((r) => r.id) } },
        select: { id: true, action: true, targetId: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    return rows.map((q) => {
      const mine = pending.filter((p) => p.targetId === q.id);
      return quarantineView(q, {
        RESOLVE: this.availability(perms.permissions, 'ACCOUNT_QUARANTINE_RESOLVE', q.status === 'OPEN' ? [] : [BLOCKERS.QUARANTINE_NOT_OPEN], mine),
        pendingApprovalRequestId: mine[0]?.id ?? null,
      });
    });
  }

  async requestQuarantineResolution(call: GovernanceCall, id: string, b: Record<string, unknown>) {
    const resolution = oneOf(b.resolution, QUARANTINE_RESOLUTIONS, 'resolution');
    const reason = requireReason(b.reason);
    const q = await this.prisma.investmentAccountQuarantine.findUnique({ where: { id }, select: { subjectKind: true, reasonCode: true } });
    if (!q) throw notFound('The quarantine record');
    const payload: Record<string, unknown> = { resolution, subjectKind: q.subjectKind, subjectLabel: `${q.subjectKind}:${q.reasonCode}` };
    if (resolution === 'LINK_EXISTING_ACCOUNT') {
      if (typeof b.accountId !== 'string' || !/^[0-9a-f-]{36}$/i.test(b.accountId)) throw validationFailed('accountId (UUID) is required to link an existing account.');
      const acct = await this.prisma.investmentAccount.findUnique({ where: { id: b.accountId }, select: { accountReference: true } });
      if (!acct) throw notFound('The account');
      payload.accountId = b.accountId;
      payload.linkAccountReference = acct.accountReference;
    } else if (b.accountId !== undefined) {
      throw validationFailed('accountId is only used with LINK_EXISTING_ACCOUNT.');
    }
    return this.approvals.createTargeted(call, { action: 'ACCOUNT_QUARANTINE_RESOLVE', targetId: id, payload, reason });
  }

  // ── Portfolios (read-only) ───────────────────────────────────────────────

  async listPortfolios(q: Record<string, string | undefined>) {
    const { page, pageSize } = pageOf(q);
    const and: Prisma.PortfolioWhereInput[] = [];
    const uuid = (v: string, f: string) => {
      if (!/^[0-9a-f-]{36}$/i.test(v)) throw validationFailed(`${f} must be a UUID.`);
      return v;
    };
    if (q.accountId !== undefined) and.push({ investmentAccountId: uuid(q.accountId, 'accountId') });
    if (q.investorId !== undefined) {
      const id = uuid(q.investorId, 'investorId');
      and.push({ OR: [{ userId: id }, { jointAccount: { members: { some: { userId: id } } } }] });
    }
    if (q.linked !== undefined) {
      if (q.linked !== 'true' && q.linked !== 'false') throw validationFailed('linked must be true or false.');
      and.push(q.linked === 'true' ? { investmentAccountId: { not: null } } : { investmentAccountId: null });
    }
    if (q.accountReference !== undefined) {
      const ref = q.accountReference.toUpperCase();
      if (!REF_RE.test(ref)) throw validationFailed('accountReference is not a valid account reference.');
      and.push({ investmentAccount: { accountReference: ref } });
    }
    const where: Prisma.PortfolioWhereInput = and.length ? { AND: and } : {};
    const [total, rows] = await Promise.all([
      this.prisma.portfolio.count({ where }),
      this.prisma.portfolio.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize, select: PORTFOLIO_SELECT }),
    ]);
    const sums = await this.sums(rows.map((r) => r.id));
    return { items: rows.map((r) => portfolioItem(r, sums.get(r.id))), page, pageSize, total };
  }

  private async sums(ids: string[]) {
    const out = new Map<string, PortfolioSums>();
    if (ids.length === 0) return out;
    const [h, t] = await Promise.all([
      this.prisma.holding.groupBy({ by: ['portfolioId', 'currency'], where: { portfolioId: { in: ids } }, _sum: { valueMinor: true }, _count: { _all: true } }),
      this.prisma.transaction.groupBy({ by: ['portfolioId'], where: { portfolioId: { in: ids } }, _max: { occurredAt: true } }),
    ]);
    for (const id of ids) {
      const rows = h.filter((x) => x.portfolioId === id).sort((a, b) => a.currency.localeCompare(b.currency));
      // Each currency is summed on its own; holdingsValueMinor is the NGN figure only (labelled by `currency`).
      const ngn = rows.filter((x) => x.currency === 'NGN').reduce((acc, x) => acc + (x._sum.valueMinor ?? 0n), 0n);
      out.set(id, {
        holdingsValueMinor: ngn.toString(),
        holdingsCurrencies: rows.map((x) => x.currency),
        holdingsValueByCurrency: rows.map((x) => ({ currency: x.currency, holdingsCount: x._count._all, valueMinor: (x._sum.valueMinor ?? 0n).toString() })),
        lastTransactionAt: opt(t.find((x) => x.portfolioId === id)?._max.occurredAt ?? null),
      });
    }
    return out;
  }

  async getPortfolio(viewerId: string, id: string, q: Record<string, string | undefined>) {
    const p = await this.prisma.portfolio.findUnique({ where: { id }, select: PORTFOLIO_SELECT });
    if (!p) throw notFound('The portfolio');
    const { page, pageSize } = pageOf({ page: q.page, pageSize: q.pageSize });
    const [holdings, txTotal, txs, sums, quarantine] = await Promise.all([
      this.prisma.holding.findMany({ where: { portfolioId: id }, orderBy: [{ asOf: 'desc' }, { id: 'asc' }], take: 200 }),
      this.prisma.transaction.count({ where: { portfolioId: id } }),
      this.prisma.transaction.findMany({ where: { portfolioId: id }, orderBy: [{ occurredAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * pageSize, take: pageSize }),
      this.sums([id]),
      this.prisma.investmentAccountQuarantine.findMany({ where: { portfolioId: id }, orderBy: { createdAt: 'asc' }, select: QUARANTINE_SELECT }),
    ]);
    return {
      ...portfolioItem(p, sums.get(id)),
      readOnly: true,
      holdings: holdings.map((h) => ({
        holdingId: h.id,
        instrumentLabel: h.instrumentLabel,
        quantity: h.quantity === null ? null : h.quantity.toString(),
        valueMinor: str(h.valueMinor),
        currency: h.currency,
        asOf: utc(h.asOf),
      })),
      transactions: {
        items: txs.map((t) => ({ transactionId: t.id, type: t.type, status: t.status, amountMinor: str(t.amountMinor), currency: t.currency, description: t.description, occurredAt: utc(t.occurredAt) })),
        page,
        pageSize,
        total: txTotal,
      },
      quarantine: await this.quarantineViews(viewerId, quarantine),
    };
  }
}

// ── Projections ────────────────────────────────────────────────────────────

interface ProjectedInvestor {
  id: string;
  createdAt: Date;
  identityType: 'INDIVIDUAL' | 'CORPORATE' | 'UNCLASSIFIED';
  corpId: string | null;
  accountId: string | null;
  accountReference: string | null;
  accountStatus: string;
  kycStatus: string;
  jointMemberships: number;
  deactivated: boolean;
  quarantined: boolean;
}

/**
 * The investor projection (CTE `v`): one row per INVESTOR with the exact values the list filters on and displays.
 * Selected corporate application = most recent APPROVED, else most recent (createdAt desc, id asc).
 * Quarantined = an OPEN quarantine record on the person, their portfolio or (corporate) their selected corporate account.
 */
function investorProjection(): Prisma.Sql {
  return Prisma.sql`
    WITH b AS (
      SELECT u."id", u."createdAt", u."normalizedEmail",
             CASE u."primaryAccountType" WHEN 'CORPORATE' THEN 'CORPORATE' WHEN 'INDIVIDUAL' THEN 'INDIVIDUAL' ELSE 'UNCLASSIFIED' END AS "identityType",
             (SELECT k."status"::text FROM "individual_kyc_profiles" k WHERE k."investorUserId" = u."id") AS "kycInd",
             sel."status" AS "appStatus", sel."ownerCorporateAccountId" AS "corpId",
             (SELECT count(*) FROM "joint_account_members" m WHERE m."userId" = u."id")::int AS "jointMemberships",
             EXISTS (SELECT 1 FROM "investor_deactivations" d WHERE d."userId" = u."id") AS "deactivated"
        FROM "users" u
        LEFT JOIN LATERAL (
          SELECT o."status"::text AS "status", o."ownerCorporateAccountId" FROM "onboarding_applications" o
           WHERE o."kind" = 'CORPORATE' AND o."initiatingUserId" = u."id"
           ORDER BY (o."status" = 'APPROVED') DESC, o."createdAt" DESC, o."id" ASC LIMIT 1) sel ON TRUE
       WHERE u."role" = 'INVESTOR'
    ), p AS (
      SELECT b.*, acc."id" AS "accountId", acc."accountReference", acc."status"::text AS "accStatus",
             EXISTS (SELECT 1 FROM "investment_account_quarantine" q WHERE q."status" = 'OPEN' AND (
                  q."subjectUserId" = b."id"
               OR q."portfolioId" IN (SELECT pf."id" FROM "portfolios" pf WHERE pf."userId" = b."id")
               OR (b."identityType" = 'CORPORATE' AND q."subjectCorporateAccountId" = b."corpId"))) AS "quarantined"
        FROM b
        LEFT JOIN "investment_accounts" acc
          ON (b."identityType" <> 'CORPORATE' AND acc."ownerUserId" = b."id")
          OR (b."identityType" = 'CORPORATE' AND b."corpId" IS NOT NULL AND acc."ownerCorporateAccountId" = b."corpId")
    ), v AS (
      SELECT p."id", p."createdAt", p."normalizedEmail", p."identityType", p."corpId", p."accountId", p."accountReference",
             p."jointMemberships", p."deactivated", p."quarantined",
             CASE WHEN p."accStatus" IS NOT NULL THEN p."accStatus"
                  WHEN p."quarantined" THEN 'QUARANTINED'
                  WHEN p."identityType" = 'INDIVIDUAL' OR (p."identityType" = 'CORPORATE' AND p."corpId" IS NOT NULL) THEN 'NO_ACCOUNT'
                  ELSE 'NOT_ELIGIBLE' END AS "accountStatus",
             CASE WHEN p."identityType" = 'CORPORATE'
                  THEN COALESCE(CASE p."appStatus" WHEN 'IN_REVIEW' THEN 'UNDER_REVIEW' WHEN 'INFO_REQUESTED' THEN 'INFO_REQUIRED' ELSE p."appStatus" END, 'NOT_STARTED')
                  ELSE COALESCE(p."kycInd", 'NOT_STARTED') END AS "kycStatus"
        FROM p
    )`;
}

const INVESTOR_SELECT = {
  id: true,
  email: true,
  primaryAccountType: true,
  emailVerifiedAt: true,
  createdAt: true,
  updatedAt: true,
  investorProfile: { select: { firstName: true, lastName: true, individualKycProfile: { select: { status: true } } } },
  corporateApplicantProfile: { select: { companyName: true } },
  investmentAccount: { select: { id: true, accountReference: true, status: true } },
  investorDeactivation: { select: { id: true } },
  investmentAccountQuarantine: { where: { status: 'OPEN' }, select: { id: true } },
  initiatedOnboardingApplications: {
    where: { kind: 'CORPORATE' as const },
    orderBy: [{ createdAt: 'desc' as const }, { id: 'asc' as const }],
    take: 20,
    select: { status: true, ownerCorporateAccountId: true, corporateOwner: { select: { investmentAccount: { select: { id: true, accountReference: true, status: true } } } } },
  },
  _count: { select: { jointMemberships: true } },
} satisfies Prisma.UserSelect;

type InvestorRow = Prisma.UserGetPayload<{ select: typeof INVESTOR_SELECT }>;

function displayNameOf(u: InvestorRow): string {
  if (u.primaryAccountType === 'CORPORATE' && u.corporateApplicantProfile) return u.corporateApplicantProfile.companyName;
  if (u.investorProfile) return `${u.investorProfile.firstName} ${u.investorProfile.lastName}`.trim();
  if (u.corporateApplicantProfile) return u.corporateApplicantProfile.companyName;
  return maskEmail(u.email);
}

const QUARANTINE_SELECT = {
  id: true,
  subjectKind: true,
  portfolioId: true,
  subjectUserId: true,
  subjectJointAccountId: true,
  subjectCorporateAccountId: true,
  reasonCode: true,
  details: true,
  holdingsCount: true,
  holdingsValueMinorSum: true,
  transactionsCount: true,
  transactionsAmountMinorSum: true,
  totalsCurrency: true,
  totalsByCurrency: true,
  runId: true,
  status: true,
  resolution: true,
  resolvedAccountId: true,
  resolutionApprovalId: true,
  resolvedAt: true,
  version: true,
  createdAt: true,
} satisfies Prisma.InvestmentAccountQuarantineSelect;

type QuarantineRow = Prisma.InvestmentAccountQuarantineGetPayload<{ select: typeof QUARANTINE_SELECT }>;

function quarantineView(q: QuarantineRow, actions: { RESOLVE: unknown; pendingApprovalRequestId: string | null }) {
  return {
    quarantineId: q.id,
    subjectKind: q.subjectKind,
    subject: { portfolioId: q.portfolioId, investorId: q.subjectUserId, jointAccountId: q.subjectJointAccountId, corporateAccountId: q.subjectCorporateAccountId },
    reasonCode: q.reasonCode,
    details: q.details,
    // Frozen at detection. The two sums are in totalsCurrency; MIXED (several currencies) / NONE (no amounts) carry 0
    // there and the per-currency totals are in totalsByCurrency — never one sum across currencies.
    holdingsCount: q.holdingsCount,
    holdingsValueMinorSum: str(q.holdingsValueMinorSum),
    transactionsCount: q.transactionsCount,
    transactionsAmountMinorSum: str(q.transactionsAmountMinorSum),
    totalsCurrency: q.totalsCurrency,
    totalsByCurrency: q.totalsByCurrency,
    backfillRunId: q.runId,
    status: q.status,
    resolution: q.resolution,
    resolvedAccountId: q.resolvedAccountId,
    resolutionApprovalRequestId: q.resolutionApprovalId,
    resolvedAt: opt(q.resolvedAt),
    version: q.version,
    etag: `"${q.version}"`,
    createdAt: utc(q.createdAt),
    pendingApprovalRequestId: actions.pendingApprovalRequestId,
    availableActions: { RESOLVE: actions.RESOLVE },
    stepUp: { RESOLVE: { operation: 'governance.request.ACCOUNT_QUARANTINE_RESOLVE', targetType: 'account_quarantine', targetId: q.id, targetVersion: q.version } },
  };
}

const PORTFOLIO_SELECT = {
  id: true,
  userId: true,
  jointAccountId: true,
  investmentAccountId: true,
  createdAt: true,
  updatedAt: true,
  investmentAccount: { select: { accountReference: true, status: true, ownerKind: true } },
  _count: { select: { holdings: true, transactions: true, quarantine: { where: { status: 'OPEN' } } } },
} satisfies Prisma.PortfolioSelect;

interface PortfolioSums {
  holdingsValueMinor: string;
  holdingsCurrencies: string[];
  holdingsValueByCurrency: Array<{ currency: string; holdingsCount: number; valueMinor: string }>;
  lastTransactionAt: string | null;
}

function portfolioItem(p: Prisma.PortfolioGetPayload<{ select: typeof PORTFOLIO_SELECT }>, s: PortfolioSums | undefined) {
  return {
    portfolioId: p.id,
    accountId: p.investmentAccountId,
    accountReference: p.investmentAccount?.accountReference ?? null,
    accountStatus: p.investmentAccount?.status ?? null,
    accountType: p.investmentAccount?.ownerKind ?? (p.jointAccountId ? 'JOINT' : 'INDIVIDUAL'),
    owner: { investorId: p.userId, jointAccountId: p.jointAccountId },
    linked: p.investmentAccountId !== null,
    quarantined: p._count.quarantine > 0,
    holdingsCount: p._count.holdings,
    // NGN book value only (currency = 'NGN'); other currencies are never converted or added — see holdingsValueByCurrency.
    holdingsValueMinor: s?.holdingsValueMinor ?? '0',
    currency: 'NGN',
    holdingsCurrencies: s?.holdingsCurrencies ?? [],
    holdingsValueByCurrency: s?.holdingsValueByCurrency ?? [],
    multiCurrency: (s?.holdingsCurrencies.length ?? 0) > 1,
    transactionsCount: p._count.transactions,
    lastTransactionAt: s?.lastTransactionAt ?? null,
    valuationStatus: 'BOOK_VALUE_AS_RECORDED',
    createdAt: utc(p.createdAt),
    updatedAt: utc(p.updatedAt),
  };
}
