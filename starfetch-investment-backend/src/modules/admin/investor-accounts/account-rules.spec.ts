import { AccountFacts, accountBlockers, bankChangeBlockers, BankRecordFact, BankSourceState, sourceMatches, verificationBlockers } from './account-rules';
import { AccountStatus, BLOCKER_LABELS, blockerLabel, BLOCKERS } from './investor-accounts.constants';

/**
 * Acceptance correction P0-1 — the pure rules shared by availability, request creation and approval execution
 * (the database re-checks the same prerequisites; see the e2e IA-15 … IA-20).
 */
const KYC_ROW = '7d1d3a0e-8a43-4d6c-9a43-3a3b8c2f1a11';
const source = (version: number, state: 'OK' | 'NOT_APPROVED' = 'OK'): BankSourceState =>
  state === 'OK'
    ? { state: 'OK', identity: { source: 'INDIVIDUAL_KYC', sourceRecordId: KYC_ROW, sourceVersion: version } }
    : { state: 'NOT_APPROVED', identity: { source: 'INDIVIDUAL_KYC', sourceRecordId: KYC_ROW, sourceVersion: version } };
const record = (over: Partial<BankRecordFact> = {}): BankRecordFact => ({
  id: 'rec-1',
  status: 'VERIFIED',
  source: 'INDIVIDUAL_KYC',
  sourceRecordId: KYC_ROW,
  sourceVersion: 3,
  bankName: 'Synthetic Bank Plc',
  last4: '1234',
  version: 2,
  changeApprovalId: 'appr-1',
  verifiedAt: new Date('2026-10-01T00:00:00Z'),
  verifiedByStaffId: 'staff-3',
  verificationMethod: 'MANUAL_BANK_STATEMENT',
  verificationReference: 'DOC-1',
  supersededAt: null,
  supersededByApprovalId: null,
  ...over,
});
const facts = (status: AccountStatus, over: Partial<AccountFacts> = {}): AccountFacts => ({
  account: {
    id: 'acc-1',
    accountReference: 'SFI-ABCDEFGHJK',
    ownerKind: 'INDIVIDUAL',
    ownerUserId: 'user-1',
    ownerJointAccountId: null,
    ownerCorporateAccountId: null,
    status,
    displayName: null,
    version: 4,
    kycClearedAt: null,
    activatedAt: null,
    activationApprovalId: null,
    suspendedAt: null,
    suspensionApprovalId: null,
    closedAt: null,
    closureApprovalId: null,
    lastChangeApprovalId: null,
  },
  owner: { kind: 'INDIVIDUAL', userId: 'user-1', jointAccountId: null, corporateAccountId: null },
  ownerValid: true,
  kycStatus: 'APPROVED',
  members: [],
  currentBank: record(),
  bankSource: source(3),
  deactivatedOwnerIds: [],
  openQuarantine: false,
  portfolio: null,
  ...over,
});
const adoption = (version: number, last4 = '9999') => ({ source: 'INDIVIDUAL_KYC', sourceRecordId: KYC_ROW, sourceVersion: version, bankName: 'Other Bank', last4 });

describe('P0-1 BANK_DETAILS_CHANGE requires a non-ACTIVE account', () => {
  it.each(['ACTIVE', 'RESTRICTED'] as AccountStatus[])('%s → ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE (request and approval precheck use this rule)', (s) => {
    expect(accountBlockers('BANK_DETAILS_CHANGE', facts(s, { bankSource: source(4) }))).toContain(BLOCKERS.ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE);
  });
  it.each(['PENDING_ACTIVATION', 'SUSPENDED'] as AccountStatus[])('%s with a new source revision → allowed', (s) => {
    const f = facts(s, { bankSource: source(4) });
    expect(accountBlockers('BANK_DETAILS_CHANGE', f)).toEqual([]);
    expect(bankChangeBlockers(f, adoption(4))).toEqual([]);
  });
  it('CLOSED → ACCOUNT_CLOSED only', () => expect(accountBlockers('BANK_DETAILS_CHANGE', facts('CLOSED'))).toEqual([BLOCKERS.ACCOUNT_CLOSED]));
  it('the payload must name the CURRENT source revision (a revision between request and approval → BANK_SOURCE_CHANGED)', () => {
    expect(bankChangeBlockers(facts('SUSPENDED', { bankSource: source(5) }), adoption(4))).toEqual([BLOCKERS.BANK_SOURCE_CHANGED]);
  });
  it('same revision and same masked details as the current record → BANK_DETAILS_UNCHANGED', () => {
    expect(bankChangeBlockers(facts('SUSPENDED'), { ...adoption(3, '1234'), bankName: 'Synthetic Bank Plc' })).toEqual([BLOCKERS.BANK_DETAILS_UNCHANGED]);
  });
  it('last 4 alone is not an identity: same last 4 under a new revision is a change', () => {
    expect(bankChangeBlockers(facts('SUSPENDED', { bankSource: source(4) }), { ...adoption(4, '1234'), bankName: 'Synthetic Bank Plc' })).toEqual([]);
  });
  it('source not approved / missing / joint → explicit source blockers', () => {
    expect(bankChangeBlockers(facts('SUSPENDED', { bankSource: source(4, 'NOT_APPROVED') }), adoption(4))).toEqual([BLOCKERS.BANK_SOURCE_NOT_APPROVED]);
    expect(bankChangeBlockers(facts('SUSPENDED', { bankSource: { state: 'MISSING' } }), adoption(4))).toEqual([BLOCKERS.BANK_DETAILS_MISSING]);
    expect(bankChangeBlockers(facts('PENDING_ACTIVATION', { bankSource: { state: 'UNSUPPORTED' } }), adoption(4))).toEqual([BLOCKERS.JOINT_BANK_SOURCE_NOT_SUPPORTED]);
  });
});

describe('P0-1 activation re-checks the source identity', () => {
  it('VERIFIED record of the current revision → no bank blocker', () => expect(accountBlockers('ACCOUNT_ACTIVATE', facts('PENDING_ACTIVATION'))).toEqual([]));
  it('a later revision → BANK_SOURCE_CHANGED (fresh adoption + verification needed)', () => {
    expect(accountBlockers('ACCOUNT_ACTIVATE', facts('SUSPENDED', { bankSource: source(4) }))).toEqual([BLOCKERS.BANK_SOURCE_CHANGED]);
  });
  it('KYC no longer approved → the record no longer matches either', () => {
    expect(accountBlockers('ACCOUNT_ACTIVATE', facts('SUSPENDED', { bankSource: source(3, 'NOT_APPROVED') }))).toContain(BLOCKERS.BANK_SOURCE_CHANGED);
  });
  it('PENDING_VERIFICATION → BANK_DETAILS_NOT_VERIFIED; none → BANK_DETAILS_MISSING', () => {
    expect(accountBlockers('ACCOUNT_ACTIVATE', facts('PENDING_ACTIVATION', { currentBank: record({ status: 'PENDING_VERIFICATION' }) }))).toEqual([BLOCKERS.BANK_DETAILS_NOT_VERIFIED]);
    expect(accountBlockers('ACCOUNT_ACTIVATE', facts('PENDING_ACTIVATION', { currentBank: null }))).toEqual([BLOCKERS.BANK_DETAILS_MISSING]);
  });
  it('JOINT is never activatable (no joint bank source)', () => {
    const f = facts('PENDING_ACTIVATION', { owner: { kind: 'JOINT', userId: null, jointAccountId: 'j-1', corporateAccountId: null }, bankSource: { state: 'UNSUPPORTED' }, currentBank: null });
    expect(accountBlockers('ACCOUNT_ACTIVATE', f)).toContain(BLOCKERS.JOINT_BANK_SOURCE_NOT_SUPPORTED);
  });
  it('sourceMatches compares kind + row id (case-insensitive uuid) + version — never last 4', () => {
    expect(sourceMatches(record({ sourceRecordId: KYC_ROW.toUpperCase() }), source(3))).toBe(true);
    expect(sourceMatches(record({ source: 'CORPORATE_PROFILE' }), source(3))).toBe(false);
    expect(sourceMatches(record({ sourceRecordId: '00000000-0000-4000-8000-000000000000' }), source(3))).toBe(false);
    expect(sourceMatches(record({ last4: '0000', bankName: 'x' }), source(3))).toBe(true);
    expect(sourceMatches(null, source(3))).toBe(false);
  });
});

describe('P0-1 verification decision', () => {
  const pending = record({ status: 'PENDING_VERIFICATION', verifiedAt: null, verifiedByStaffId: null });
  it('ACTIVE account → never decided (ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE)', () => {
    expect(verificationBlockers(facts('ACTIVE'), pending, 'VERIFIED')).toContain(BLOCKERS.ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE);
    expect(verificationBlockers(facts('ACTIVE'), pending, 'REJECTED')).toContain(BLOCKERS.ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE);
  });
  it('a revision after adoption → VERIFIED refused (BANK_SOURCE_CHANGED), REJECTED still allowed (fail closed)', () => {
    const f = facts('SUSPENDED', { bankSource: source(4) });
    expect(verificationBlockers(f, pending, 'VERIFIED')).toEqual([BLOCKERS.BANK_SOURCE_CHANGED]);
    expect(verificationBlockers(f, pending, 'REJECTED')).toEqual([]);
  });
  it('source no longer approved → the source blocker', () => {
    expect(verificationBlockers(facts('SUSPENDED', { bankSource: { state: 'MISSING' } }), pending, 'VERIFIED')).toEqual([BLOCKERS.BANK_DETAILS_MISSING]);
  });
});

describe('P1-4 blocker labels', () => {
  it('every blocker code has a deterministic English label; unknown codes fall back', () => {
    for (const code of Object.values(BLOCKERS)) expect(typeof BLOCKER_LABELS[code]).toBe('string');
    expect(blockerLabel('ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE')).toMatch(/suspend/i);
    expect(blockerLabel('SOMETHING_NEW_FROM_A_LATER_RELEASE')).toBe(blockerLabel('ANOTHER_UNKNOWN'));
  });
});
