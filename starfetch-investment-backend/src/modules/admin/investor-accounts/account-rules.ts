/**
 * Phase A3 — account state and explicit blockers.
 *
 * `load*` read the facts from the database (inside the caller's transaction when given one); `*Blockers` are pure
 * functions over those facts, so the SAME rules decide (a) what the UI shows as available, (b) whether a request may
 * be created and (c) whether an approval may execute. The database re-checks the activation prerequisites, the
 * transitions and the evidence on its own (migration 20261213090000 + ADMIN_A3_AUTHZ_GUARDS.sql).
 */
import { Prisma } from '@prisma/client';
import { A3ApprovalAction, AccountStatus, Blocker, BLOCKERS, KycStatus } from './investor-accounts.constants';

type Db = Prisma.TransactionClient;

export interface OwnerRef {
  kind: 'INDIVIDUAL' | 'JOINT' | 'CORPORATE';
  userId: string | null;
  jointAccountId: string | null;
  corporateAccountId: string | null;
}

export interface BankRecordFact {
  id: string;
  status: string;
  source: string;
  sourceRecordId: string;
  sourceVersion: number;
  bankName: string;
  last4: string;
  version: number;
  changeApprovalId: string;
  verifiedAt: Date | null;
  verifiedByStaffId: string | null;
  verificationMethod: string | null;
  verificationReference: string | null;
  supersededAt: Date | null;
  supersededByApprovalId: string | null;
}

/** Identity of a bank-details source row: kind + row id + the row's own optimistic version. */
export interface BankSourceIdentity {
  source: 'INDIVIDUAL_KYC' | 'CORPORATE_PROFILE';
  sourceRecordId: string;
  sourceVersion: number;
}

/**
 * The owner's CURRENT bank-details source, without decrypting anything:
 *  • INDIVIDUAL → the owner's individual_kyc_profiles row; usable only once that KYC is APPROVED.
 *  • CORPORATE  → corporate_profiles of the most recent APPROVED corporate application of the corporate account.
 *  • JOINT      → UNSUPPORTED (no joint bank-details source exists; a member's own source is never used).
 * MISSING = no source row; NOT_APPROVED = a source row exists but its KYC / application is not approved.
 * The database applies the same definition (a3_bank_source_matches(), migration 20261213090000).
 */
export type BankSourceState =
  | { state: 'OK'; identity: BankSourceIdentity }
  | { state: 'NOT_APPROVED'; identity: BankSourceIdentity | null }
  | { state: 'MISSING' }
  | { state: 'UNSUPPORTED' };

/**
 * Reads the current source identity. With `lock`, the source rows are locked FOR SHARE until the caller's transaction
 * ends, so a concurrent source revision either commits before this read (and is seen) or waits until after the
 * caller's decision commits (and then makes the adopted record stale — never silently "verified").
 */
export async function currentBankSource(db: Db, owner: OwnerRef, lock = false): Promise<BankSourceState> {
  if (owner.kind === 'JOINT') return { state: 'UNSUPPORTED' };
  if (owner.kind === 'INDIVIDUAL' && owner.userId) {
    const rows = lock
      ? await db.$queryRaw<Array<{ id: string; version: number; status: string }>>`
          SELECT "id", "version", "status"::text AS "status" FROM "individual_kyc_profiles" WHERE "investorUserId" = ${owner.userId}::uuid FOR SHARE`
      : await db.$queryRaw<Array<{ id: string; version: number; status: string }>>`
          SELECT "id", "version", "status"::text AS "status" FROM "individual_kyc_profiles" WHERE "investorUserId" = ${owner.userId}::uuid`;
    const r = rows[0];
    if (!r) return { state: 'MISSING' };
    const identity: BankSourceIdentity = { source: 'INDIVIDUAL_KYC', sourceRecordId: r.id, sourceVersion: r.version };
    return r.status === 'APPROVED' ? { state: 'OK', identity } : { state: 'NOT_APPROVED', identity };
  }
  if (owner.kind === 'CORPORATE' && owner.corporateAccountId) {
    const apps = lock
      ? await db.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "onboarding_applications"
           WHERE "kind" = 'CORPORATE' AND "ownerCorporateAccountId" = ${owner.corporateAccountId}::uuid AND "status" = 'APPROVED'
           ORDER BY "createdAt" DESC, "id" ASC LIMIT 1 FOR SHARE`
      : await db.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "onboarding_applications"
           WHERE "kind" = 'CORPORATE' AND "ownerCorporateAccountId" = ${owner.corporateAccountId}::uuid AND "status" = 'APPROVED'
           ORDER BY "createdAt" DESC, "id" ASC LIMIT 1`;
    if (!apps[0]) {
      const any = await db.onboardingApplication.count({ where: { kind: 'CORPORATE', ownerCorporateAccountId: owner.corporateAccountId } });
      return any > 0 ? { state: 'NOT_APPROVED', identity: null } : { state: 'MISSING' };
    }
    const prof = lock
      ? await db.$queryRaw<Array<{ applicationId: string; profileVersion: number }>>`
          SELECT "applicationId", "profileVersion" FROM "corporate_profiles" WHERE "applicationId" = ${apps[0].id}::uuid FOR SHARE`
      : await db.$queryRaw<Array<{ applicationId: string; profileVersion: number }>>`
          SELECT "applicationId", "profileVersion" FROM "corporate_profiles" WHERE "applicationId" = ${apps[0].id}::uuid`;
    if (!prof[0]) return { state: 'MISSING' };
    return { state: 'OK', identity: { source: 'CORPORATE_PROFILE', sourceRecordId: prof[0].applicationId, sourceVersion: prof[0].profileVersion } };
  }
  return { state: 'MISSING' };
}

/** Whether a bank record was adopted from exactly the current, approved source revision. */
export function sourceMatches(record: Pick<BankRecordFact, 'source' | 'sourceRecordId' | 'sourceVersion'> | null, current: BankSourceState): boolean {
  return (
    !!record &&
    current.state === 'OK' &&
    record.source === current.identity.source &&
    record.sourceRecordId.toLowerCase() === current.identity.sourceRecordId.toLowerCase() &&
    record.sourceVersion === current.identity.sourceVersion
  );
}

/** Blockers that the source state alone (no decryption) imposes on adopting bank details. */
export function sourceStateBlockers(src: BankSourceState): Blocker[] {
  if (src.state === 'UNSUPPORTED') return [BLOCKERS.JOINT_BANK_SOURCE_NOT_SUPPORTED];
  if (src.state === 'MISSING') return [BLOCKERS.BANK_DETAILS_MISSING];
  if (src.state === 'NOT_APPROVED') return [BLOCKERS.BANK_SOURCE_NOT_APPROVED];
  return [];
}

export interface AccountFacts {
  account: {
    id: string;
    accountReference: string;
    ownerKind: 'INDIVIDUAL' | 'JOINT' | 'CORPORATE';
    ownerUserId: string | null;
    ownerJointAccountId: string | null;
    ownerCorporateAccountId: string | null;
    status: AccountStatus;
    displayName: string | null;
    version: number;
    kycClearedAt: Date | null;
    activatedAt: Date | null;
    activationApprovalId: string | null;
    suspendedAt: Date | null;
    suspensionApprovalId: string | null;
    closedAt: Date | null;
    closureApprovalId: string | null;
    lastChangeApprovalId: string | null;
  };
  owner: OwnerRef;
  ownerValid: boolean;
  kycStatus: KycStatus;
  /** JOINT only: each member's individual KYC status. */
  members: Array<{ userId: string; kycStatus: KycStatus }>;
  currentBank: BankRecordFact | null;
  /** The owner's current bank-details source identity (locked FOR SHARE when loaded for a decision). */
  bankSource: BankSourceState;
  deactivatedOwnerIds: string[];
  openQuarantine: boolean;
  portfolio: { id: string; holdingsCount: number } | null;
}

export function mapApplicationStatus(s: string | null | undefined): KycStatus {
  switch (s) {
    case 'DRAFT':
      return 'DRAFT';
    case 'SUBMITTED':
      return 'SUBMITTED';
    case 'IN_REVIEW':
      return 'UNDER_REVIEW';
    case 'INFO_REQUESTED':
      return 'INFO_REQUIRED';
    case 'APPROVED':
      return 'APPROVED';
    case 'REJECTED':
      return 'REJECTED';
    default:
      return 'NOT_STARTED';
  }
}

export function mapIndividualKyc(s: string | null | undefined): KycStatus {
  return s ? (s as KycStatus) : 'NOT_STARTED';
}

/** Best status of a set of applications: APPROVED wins, otherwise the most recent one. */
export function applicationKyc(apps: Array<{ status: string }>): KycStatus {
  if (apps.some((a) => a.status === 'APPROVED')) return 'APPROVED';
  return mapApplicationStatus(apps[0]?.status);
}

export function ownerOf(a: { ownerKind: string; ownerUserId: string | null; ownerJointAccountId: string | null; ownerCorporateAccountId: string | null }): OwnerRef {
  return {
    kind: a.ownerKind as OwnerRef['kind'],
    userId: a.ownerUserId,
    jointAccountId: a.ownerJointAccountId,
    corporateAccountId: a.ownerCorporateAccountId,
  };
}

export function bankFact(b: {
  id: string;
  status: string;
  source: string;
  sourceRecordId: string;
  sourceVersion: number;
  bankName: string;
  accountNumberLast4: string;
  version: number;
  changeApprovalId: string;
  verifiedAt: Date | null;
  verifiedByStaffId: string | null;
  verificationMethod: string | null;
  verificationReference: string | null;
  supersededAt: Date | null;
  supersededByApprovalId: string | null;
}): BankRecordFact {
  return {
    id: b.id,
    status: b.status,
    source: b.source,
    sourceRecordId: b.sourceRecordId,
    sourceVersion: b.sourceVersion,
    bankName: b.bankName,
    last4: b.accountNumberLast4,
    version: b.version,
    changeApprovalId: b.changeApprovalId,
    verifiedAt: b.verifiedAt,
    verifiedByStaffId: b.verifiedByStaffId,
    verificationMethod: b.verificationMethod,
    verificationReference: b.verificationReference,
    supersededAt: b.supersededAt,
    supersededByApprovalId: b.supersededByApprovalId,
  };
}

/** Users whose deactivation blocks the owner: the individual owner, every joint member, every corporate initiator. */
export async function ownerPeople(db: Db, owner: OwnerRef): Promise<string[]> {
  if (owner.kind === 'INDIVIDUAL') return owner.userId ? [owner.userId] : [];
  if (owner.kind === 'JOINT' && owner.jointAccountId) {
    return (await db.jointAccountMember.findMany({ where: { jointAccountId: owner.jointAccountId }, select: { userId: true }, orderBy: { userId: 'asc' } })).map((m) => m.userId);
  }
  if (owner.kind === 'CORPORATE' && owner.corporateAccountId) {
    const apps = await db.onboardingApplication.findMany({
      where: { kind: 'CORPORATE', ownerCorporateAccountId: owner.corporateAccountId },
      select: { initiatingUserId: true },
    });
    return [...new Set(apps.map((a) => a.initiatingUserId))].sort();
  }
  return [];
}

export async function ownerKyc(db: Db, owner: OwnerRef): Promise<{ kycStatus: KycStatus; members: Array<{ userId: string; kycStatus: KycStatus }> }> {
  if (owner.kind === 'INDIVIDUAL' && owner.userId) {
    const k = await db.individualKycProfile.findUnique({ where: { investorUserId: owner.userId }, select: { status: true } });
    return { kycStatus: mapIndividualKyc(k?.status), members: [] };
  }
  if (owner.kind === 'CORPORATE' && owner.corporateAccountId) {
    const apps = await db.onboardingApplication.findMany({
      where: { kind: 'CORPORATE', ownerCorporateAccountId: owner.corporateAccountId },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: { status: true },
    });
    return { kycStatus: applicationKyc(apps), members: [] };
  }
  if (owner.kind === 'JOINT' && owner.jointAccountId) {
    const apps = await db.onboardingApplication.findMany({
      where: { kind: 'JOINT', ownerJointAccountId: owner.jointAccountId },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: { status: true },
    });
    const memberIds = await ownerPeople(db, owner);
    const profiles = await db.individualKycProfile.findMany({ where: { investorUserId: { in: memberIds } }, select: { investorUserId: true, status: true } });
    const members = memberIds.map((userId) => ({ userId, kycStatus: mapIndividualKyc(profiles.find((p) => p.investorUserId === userId)?.status) }));
    return { kycStatus: applicationKyc(apps), members };
  }
  return { kycStatus: 'NOT_STARTED', members: [] };
}

export async function ownerIsValid(db: Db, owner: OwnerRef): Promise<boolean> {
  if (owner.kind === 'INDIVIDUAL' && owner.userId) {
    const u = await db.user.findUnique({ where: { id: owner.userId }, select: { role: true, primaryAccountType: true } });
    // An UNCLASSIFIED investor (no account type selected) is not an eligible owner (acceptance correction P0-2).
    return !!u && u.role === 'INVESTOR' && u.primaryAccountType === 'INDIVIDUAL';
  }
  if (owner.kind === 'JOINT' && owner.jointAccountId) return (await db.jointAccount.count({ where: { id: owner.jointAccountId } })) === 1;
  if (owner.kind === 'CORPORATE' && owner.corporateAccountId) return (await db.corporateAccount.count({ where: { id: owner.corporateAccountId } })) === 1;
  return false;
}

export async function ownerHasOpenQuarantine(db: Db, owner: OwnerRef): Promise<boolean> {
  const where: Prisma.InvestmentAccountQuarantineWhereInput =
    owner.kind === 'INDIVIDUAL'
      ? { subjectUserId: owner.userId ?? undefined }
      : owner.kind === 'JOINT'
        ? { subjectJointAccountId: owner.jointAccountId ?? undefined }
        : { subjectCorporateAccountId: owner.corporateAccountId ?? undefined };
  return (await db.investmentAccountQuarantine.count({ where: { ...where, status: 'OPEN' } })) > 0;
}

const ACCOUNT_SELECT = {
  id: true,
  accountReference: true,
  ownerKind: true,
  ownerUserId: true,
  ownerJointAccountId: true,
  ownerCorporateAccountId: true,
  status: true,
  displayName: true,
  version: true,
  kycClearedAt: true,
  activatedAt: true,
  activationApprovalId: true,
  suspendedAt: true,
  suspensionApprovalId: true,
  closedAt: true,
  closureApprovalId: true,
  lastChangeApprovalId: true,
} as const;

/**
 * Loads the facts of one account. `lockSource` (decision paths, inside the deciding transaction) locks the owner's
 * bank-details source rows FOR SHARE so the source cannot move between the check and the commit.
 */
export async function loadAccountFacts(db: Db, accountId: string, opts: { lockSource?: boolean } = {}): Promise<AccountFacts | null> {
  const a = await db.investmentAccount.findUnique({ where: { id: accountId }, select: ACCOUNT_SELECT });
  if (!a) return null;
  const owner = ownerOf(a);
  const bankSource = await currentBankSource(db, owner, opts.lockSource === true);
  const [ownerValid, kyc, bank, people, openQuarantine, portfolio] = await Promise.all([
    ownerIsValid(db, owner),
    ownerKyc(db, owner),
    db.bankAccountRecord.findFirst({ where: { investmentAccountId: a.id, status: { in: ['PENDING_VERIFICATION', 'VERIFIED'] } } }),
    ownerPeople(db, owner),
    ownerHasOpenQuarantine(db, owner),
    db.portfolio.findUnique({ where: { investmentAccountId: a.id }, select: { id: true, _count: { select: { holdings: true } } } }),
  ]);
  const deactivated = people.length
    ? (await db.investorDeactivation.findMany({ where: { userId: { in: people } }, select: { userId: true } })).map((d) => d.userId).sort()
    : [];
  return {
    account: { ...a, ownerKind: owner.kind, status: a.status as AccountStatus },
    owner,
    ownerValid,
    kycStatus: kyc.kycStatus,
    members: kyc.members,
    currentBank: bank ? bankFact(bank) : null,
    bankSource,
    deactivatedOwnerIds: deactivated,
    openQuarantine,
    portfolio: portfolio ? { id: portfolio.id, holdingsCount: portfolio._count.holdings } : null,
  };
}

/** KYC blockers shared by activation (empty = every owner has final KYC approval). */
export function kycBlockers(f: Pick<AccountFacts, 'owner' | 'kycStatus' | 'members'>): Blocker[] {
  const out: Blocker[] = [];
  if (f.kycStatus !== 'APPROVED') out.push(BLOCKERS.KYC_NOT_APPROVED);
  if (f.owner.kind === 'JOINT' && (f.members.length === 0 || f.members.some((m) => m.kycStatus !== 'APPROVED'))) out.push(BLOCKERS.JOINT_MEMBER_KYC_NOT_APPROVED);
  return out;
}

/** Explicit blockers for an account lifecycle action (empty = allowed). */
export function accountBlockers(action: A3ApprovalAction, f: AccountFacts, payload: Record<string, unknown> = {}): Blocker[] {
  const out: Blocker[] = [];
  const s = f.account.status;
  if (s === 'CLOSED') return [BLOCKERS.ACCOUNT_CLOSED];
  switch (action) {
    case 'ACCOUNT_ACTIVATE':
      if (s !== 'PENDING_ACTIVATION' && s !== 'SUSPENDED') out.push(BLOCKERS.ACCOUNT_NOT_PENDING_OR_SUSPENDED);
      if (!f.ownerValid) out.push(BLOCKERS.OWNERSHIP_INVALID);
      if (f.openQuarantine) out.push(BLOCKERS.OWNERSHIP_QUARANTINED);
      out.push(...kycBlockers(f));
      if (f.owner.kind === 'JOINT') out.push(BLOCKERS.JOINT_BANK_SOURCE_NOT_SUPPORTED);
      if (!f.currentBank) out.push(BLOCKERS.BANK_DETAILS_MISSING);
      else if (f.currentBank.status !== 'VERIFIED') out.push(BLOCKERS.BANK_DETAILS_NOT_VERIFIED);
      // The VERIFIED record must still describe the CURRENT approved source revision (a later revision = re-adopt).
      else if (!sourceMatches(f.currentBank, f.bankSource)) out.push(BLOCKERS.BANK_SOURCE_CHANGED);
      if (f.deactivatedOwnerIds.length > 0) out.push(BLOCKERS.OWNER_DEACTIVATED);
      break;
    case 'ACCOUNT_SUSPEND':
      if (s !== 'ACTIVE') out.push(BLOCKERS.ACCOUNT_NOT_ACTIVE);
      break;
    case 'ACCOUNT_CLOSE':
      if (f.portfolio && f.portfolio.holdingsCount > 0) out.push(BLOCKERS.PORTFOLIO_HAS_HOLDINGS);
      break;
    case 'ACCOUNT_AMEND':
      if ('displayName' in payload && (payload.displayName ?? null) === f.account.displayName) out.push(BLOCKERS.NO_CHANGE);
      break;
    case 'BANK_DETAILS_CHANGE':
      // Replacing the bank details of an ACTIVE account would leave it without a VERIFIED record: the account must
      // first be suspended through an approved ACCOUNT_SUSPEND (never automatically). The database enforces the same.
      if (s === 'ACTIVE' || s === 'RESTRICTED') out.push(BLOCKERS.ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE);
      if (f.deactivatedOwnerIds.length > 0) out.push(BLOCKERS.OWNER_DEACTIVATED);
      if (!f.ownerValid) out.push(BLOCKERS.OWNERSHIP_INVALID);
      out.push(...sourceStateBlockers(f.bankSource));
      break;
    default:
      break;
  }
  return out;
}

export interface InvestorFacts {
  userId: string;
  role: string;
  deactivated: boolean;
  /** Accounts this person owns or co-owns (individual, joint memberships, corporate accounts they initiated). */
  accounts: Array<{ id: string; ownerKind: string; status: string; accountReference: string }>;
}

export async function loadInvestorFacts(db: Db, userId: string): Promise<InvestorFacts | null> {
  const u = await db.user.findUnique({ where: { id: userId }, select: { id: true, role: true, investorDeactivation: { select: { id: true } } } });
  if (!u) return null;
  const [memberships, corpApps] = await Promise.all([
    db.jointAccountMember.findMany({ where: { userId }, select: { jointAccountId: true } }),
    db.onboardingApplication.findMany({ where: { kind: 'CORPORATE', initiatingUserId: userId, ownerCorporateAccountId: { not: null } }, select: { ownerCorporateAccountId: true } }),
  ]);
  const accounts = await db.investmentAccount.findMany({
    where: {
      OR: [
        { ownerUserId: userId },
        ...(memberships.length ? [{ ownerJointAccountId: { in: memberships.map((m) => m.jointAccountId) } }] : []),
        ...(corpApps.length ? [{ ownerCorporateAccountId: { in: corpApps.map((c) => c.ownerCorporateAccountId!) } }] : []),
      ],
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { id: true, ownerKind: true, status: true, accountReference: true },
  });
  return { userId: u.id, role: u.role, deactivated: !!u.investorDeactivation, accounts };
}

/** Investor version for If-Match: 0 while active, 1 once deactivated (deactivation is final; no other admin-mutable state). */
export function investorVersion(f: Pick<InvestorFacts, 'deactivated'>): number {
  return f.deactivated ? 1 : 0;
}

export function deactivationBlockers(f: InvestorFacts): Blocker[] {
  if (f.role !== 'INVESTOR') return [BLOCKERS.NOT_AN_INVESTOR];
  if (f.deactivated) return [BLOCKERS.INVESTOR_ALREADY_DEACTIVATED];
  const out: Blocker[] = [];
  if (f.accounts.some((a) => a.status === 'ACTIVE' && a.ownerKind !== 'JOINT')) out.push(BLOCKERS.INVESTOR_HAS_ACTIVE_ACCOUNT);
  if (f.accounts.some((a) => a.status === 'ACTIVE' && a.ownerKind === 'JOINT')) out.push(BLOCKERS.INVESTOR_IN_ACTIVE_JOINT_ACCOUNT);
  return out;
}

/**
 * BANK_DETAILS_CHANGE payload checks against the CURRENT facts: the source must still be the exact approved revision
 * captured in the request (identity + version, owner-bound by currentBankSource); an identical current record is not
 * re-recorded. Used at request (preview) and inside the approving transaction (source locked FOR SHARE).
 */
export function bankChangeBlockers(f: AccountFacts, payload: Record<string, unknown>): Blocker[] {
  const blockersFromState = sourceStateBlockers(f.bankSource);
  if (blockersFromState.length) return blockersFromState;
  const requested = {
    source: payload.source as BankRecordFact['source'],
    sourceRecordId: typeof payload.sourceRecordId === 'string' ? payload.sourceRecordId : '',
    sourceVersion: typeof payload.sourceVersion === 'number' ? payload.sourceVersion : -1,
  };
  if (!sourceMatches(requested, f.bankSource)) return [BLOCKERS.BANK_SOURCE_CHANGED];
  const c = f.currentBank;
  if (c && sourceMatches(c, f.bankSource) && c.last4 === payload.last4 && c.bankName === payload.bankName) return [BLOCKERS.BANK_DETAILS_UNCHANGED];
  return [];
}

/**
 * Manual verification decision checks (inside the verifying transaction, account + record locked, source FOR SHARE):
 *  • the account must be PENDING_ACTIVATION or SUSPENDED (an ACTIVE account never has its bank record decided);
 *  • VERIFIED additionally needs the record to describe the CURRENT approved source revision (identity + version);
 *    a later revision fails closed — the record can still be REJECTED, and a fresh adoption supersedes it.
 */
export function verificationBlockers(f: AccountFacts, record: BankRecordFact, decision: 'VERIFIED' | 'REJECTED'): Blocker[] {
  const out: Blocker[] = [];
  const s = f.account.status;
  if (s === 'CLOSED') out.push(BLOCKERS.ACCOUNT_CLOSED);
  else if (s !== 'PENDING_ACTIVATION' && s !== 'SUSPENDED') out.push(BLOCKERS.ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE);
  if (decision === 'VERIFIED') {
    if (f.owner.kind === 'JOINT') out.push(BLOCKERS.JOINT_BANK_SOURCE_NOT_SUPPORTED);
    else if (!sourceMatches(record, f.bankSource)) out.push(f.bankSource.state === 'OK' ? BLOCKERS.BANK_SOURCE_CHANGED : (sourceStateBlockers(f.bankSource)[0] ?? BLOCKERS.BANK_SOURCE_CHANGED));
  }
  return out;
}
