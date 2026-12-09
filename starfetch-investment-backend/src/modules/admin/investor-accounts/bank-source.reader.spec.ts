import { DecryptCommand, GenerateDataKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { CorporateBankAccountEncryptionService, EncryptedCorporateBankAccount } from '../../corporate-onboarding/crypto/corporate-bank-account-encryption';
import { IndividualKycPayload } from '../../individual-kyc/individual-kyc.contract';
import { INDIVIDUAL_KYC_ENCRYPTION, TestIndividualKycEncryptionProvider } from '../../individual-kyc/individual-kyc-encryption';
import { BankSourceResult, KmsBankSourceReader, last4Of, maskedNumber } from './bank-source.reader';

/**
 * Acceptance correction P0-3 — the REAL KmsBankSourceReader against:
 *  • the real individual KYC payload shape (IndividualKycPayload, encrypted by the real TestIndividualKycEncryptionProvider
 *    exactly as IndividualKycService does: encrypt(JSON.stringify(payload), profile.id, userId));
 *  • the real corporate masking API (CorporateBankAccountEncryptionService.encrypt/mask) over a synthetic in-memory
 *    KMS (GenerateDataKey/Decrypt with encryption-context binding; a denied credential throws like AWS does).
 * Synthetic data only; no network; the full number must never appear in any result or log line.
 */
const NUBAN = '0123456789';
const NUBAN_PREFIX = NUBAN.slice(0, 6);

/** Synthetic KMS: wraps data keys under a local key, binds the encryption context, can deny. */
class SyntheticKms {
  denied = false;
  private readonly keys = new Map<string, { plaintext: Buffer; context: string }>();
  async send(cmd: unknown): Promise<{ Plaintext?: Uint8Array; CiphertextBlob?: Uint8Array }> {
    if (this.denied) throw Object.assign(new Error('AccessDeniedException: synthetic denial'), { name: 'AccessDeniedException' });
    if (cmd instanceof GenerateDataKeyCommand) {
      const plaintext = randomBytes(32);
      const blob = randomBytes(48);
      this.keys.set(blob.toString('base64'), { plaintext: Buffer.from(plaintext), context: JSON.stringify(cmd.input.EncryptionContext) });
      return { Plaintext: new Uint8Array(plaintext), CiphertextBlob: new Uint8Array(blob) };
    }
    if (cmd instanceof DecryptCommand) {
      const k = this.keys.get(Buffer.from(cmd.input.CiphertextBlob as Uint8Array).toString('base64'));
      if (!k || k.context !== JSON.stringify(cmd.input.EncryptionContext)) throw Object.assign(new Error('InvalidCiphertextException'), { name: 'InvalidCiphertextException' });
      return { Plaintext: new Uint8Array(k.plaintext) };
    }
    throw new Error('unexpected KMS command');
  }
}

type KycRow = Record<string, unknown> & { id: string; investorUserId: string; status: string; version: number };
type AppRow = { id: string; ownerCorporateAccountId: string; status: string; createdAt: Date };
type ProfileRow = Record<string, unknown> & { applicationId: string; profileVersion: number };

function harness(opts: { kycPort?: boolean; corporatePort?: boolean } = {}) {
  const kyc = new Map<string, KycRow>();
  const apps: AppRow[] = [];
  const profiles = new Map<string, ProfileRow>();
  const prisma = {
    individualKycProfile: { findUnique: async ({ where }: { where: { investorUserId: string } }) => kyc.get(where.investorUserId) ?? null },
    onboardingApplication: {
      findFirst: async ({ where }: { where: { ownerCorporateAccountId: string; status: string } }) =>
        apps
          .filter((a) => a.ownerCorporateAccountId === where.ownerCorporateAccountId && a.status === where.status)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || a.id.localeCompare(b.id))[0] ?? null,
      count: async ({ where }: { where: { ownerCorporateAccountId: string } }) => apps.filter((a) => a.ownerCorporateAccountId === where.ownerCorporateAccountId).length,
    },
    corporateProfile: { findUnique: async ({ where }: { where: { applicationId: string } }) => profiles.get(where.applicationId) ?? null },
  };
  const kycPort = new TestIndividualKycEncryptionProvider('test', randomBytes(32));
  const kms = new SyntheticKms();
  const config = new ConfigService({ corporate: { bank: { kmsKeyId: 'synthetic-corporate-bank-key', kmsKeyVersion: 'v1' } }, nodeEnv: 'test' });
  const corpEnc = new CorporateBankAccountEncryptionService(config, kms as unknown as KMSClient);
  const moduleRef = {
    get: (token: unknown) => {
      if (token === INDIVIDUAL_KYC_ENCRYPTION && opts.kycPort !== false) return kycPort;
      if (token === CorporateBankAccountEncryptionService && opts.corporatePort !== false) return corpEnc;
      throw new Error('Nest could not find the provider');
    },
  };
  const reader = new KmsBankSourceReader(prisma as unknown as PrismaService, moduleRef as unknown as ModuleRef);

  async function individual(status: string, payload: IndividualKycPayload | null, version = 3) {
    const userId = randomUUID();
    const id = randomUUID();
    const row: KycRow = { id, investorUserId: userId, status, version, encryptedPayload: null };
    if (payload) Object.assign(row, await kycPort.encrypt(JSON.stringify(payload), id, userId));
    kyc.set(userId, row);
    return { userId, row };
  }
  async function corporate(appStatus: string, bank: { number?: string | null; bankName?: string | null; status?: string; accountName?: string | null } = {}) {
    const corporateAccountId = randomUUID();
    const applicationId = randomUUID();
    apps.push({ id: applicationId, ownerCorporateAccountId: corporateAccountId, status: appStatus, createdAt: new Date('2026-10-01T00:00:00Z') });
    const env: EncryptedCorporateBankAccount | null = bank.number === null ? null : await corpEnc.encrypt(bank.number ?? NUBAN, applicationId);
    profiles.set(applicationId, {
      applicationId,
      profileVersion: 7,
      bankDetailsStatus: bank.status ?? 'COMPLETE',
      bankName: bank.bankName === undefined ? 'Synthetic Corporate Bank' : bank.bankName,
      accountName: bank.accountName === undefined ? 'Synthetic Holdings Ltd' : bank.accountName,
      accountType: 'CURRENT',
      bvnLinkedToAccount: true,
      bankAccountNumberCiphertext: env?.ciphertext ?? null,
      bankAccountNumberIv: env?.iv ?? null,
      bankAccountNumberAuthTag: env?.authTag ?? null,
      bankAccountNumberEncryptedDataKey: env?.encryptedDataKey ?? null,
      bankAccountNumberKeyProvider: env?.keyProvider ?? null,
      bankAccountNumberKeyId: env?.keyId ?? null,
      bankAccountNumberKeyVersion: env?.keyVersion ?? null,
      bankAccountNumberContextVersion: env?.contextVersion ?? null,
    });
    return { corporateAccountId, applicationId };
  }
  return { reader, kms, kyc, apps, profiles, individual, corporate };
}

const fullBank = { bankName: 'Synthetic Bank Plc', accountNumber: NUBAN, accountName: 'Ada Synthetic', accountType: 'SAVINGS', bvnLinkedToAccount: true };
const realShape = (bankDetails: IndividualKycPayload['bankDetails']): IndividualKycPayload => ({
  personal: { nationality: 'NG', stateOfResidence: 'Lagos', residentialAddress: '1 Synthetic Close', occupation: 'Engineer', pepStatus: 'NO' },
  investmentProfile: { primaryInvestmentObjective: 'GROWTH', riskTolerance: 'MODERATE', financialCurrency: 'NGN', annualIncomeMinor: '1200000000' },
  sourceOfFunds: { sourceOfFunds: ['SALARY'], expectedAnnualInflowMinor: '500000000' },
  bankDetails,
});
const ind = (userId: string) => ({ kind: 'INDIVIDUAL' as const, userId, jointAccountId: null, corporateAccountId: null });
const corp = (corporateAccountId: string) => ({ kind: 'CORPORATE' as const, userId: null, jointAccountId: null, corporateAccountId });
function expectNoRaw(r: BankSourceResult) {
  const s = JSON.stringify(r);
  expect(s).not.toContain(NUBAN);
  expect(s).not.toContain(NUBAN_PREFIX);
}

describe('KmsBankSourceReader — individual KYC (real payload shape, real envelope)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => (warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)));
  afterEach(() => warn.mockRestore());

  it('APPROVED + complete bank section → OK with bank name + last 4 only, bound to the row id and version', async () => {
    const h = harness();
    const { userId, row } = await h.individual('APPROVED', realShape(fullBank), 5);
    const r = await h.reader.read(ind(userId));
    expect(r).toEqual({ state: 'OK', snapshot: { source: 'INDIVIDUAL_KYC', sourceRecordId: row.id, sourceVersion: 5, bankName: 'Synthetic Bank Plc', last4: '6789' } });
    expectNoRaw(r);
  });
  it('a later revision (version moves) is reported as such — identity = row id + version, not last 4', async () => {
    const h = harness();
    const { userId, row } = await h.individual('APPROVED', realShape(fullBank), 5);
    row.version = 6;
    const r = await h.reader.read(ind(userId));
    expect(r.state === 'OK' && r.snapshot.sourceVersion).toBe(6);
  });
  it.each(['DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'INFO_REQUIRED', 'REJECTED'])('KYC %s → NOT_APPROVED (never adopted, nothing decrypted)', async (status) => {
    const h = harness();
    const { userId } = await h.individual(status, realShape(fullBank));
    expect(await h.reader.read(ind(userId))).toEqual({ state: 'NOT_APPROVED' });
  });
  it('no profile / no payload / no bank section / empty bank section → MISSING', async () => {
    const h = harness();
    expect(await h.reader.read(ind(randomUUID()))).toEqual({ state: 'MISSING' });
    const a = await h.individual('APPROVED', null);
    expect(await h.reader.read(ind(a.userId))).toEqual({ state: 'MISSING' });
    const b = await h.individual('APPROVED', realShape(undefined));
    expect(await h.reader.read(ind(b.userId))).toEqual({ state: 'MISSING' });
    const c = await h.individual('APPROVED', realShape({ bankName: null, accountNumber: '', accountName: null }));
    expect(await h.reader.read(ind(c.userId))).toEqual({ state: 'MISSING' });
  });
  it.each([
    ['no account name', { ...fullBank, accountName: '' }],
    ['no account type', { ...fullBank, accountType: null }],
    ['no BVN declaration', { ...fullBank, bvnLinkedToAccount: null }],
    ['9-digit number', { ...fullBank, accountNumber: '012345678' }],
    ['non-digit number', { ...fullBank, accountNumber: '01234567AB' }],
    ['bank name too long', { ...fullBank, bankName: 'x'.repeat(121) }],
  ])('incomplete (%s) → INCOMPLETE, no digits leaked', async (_label, bank) => {
    const h = harness();
    const { userId } = await h.individual('APPROVED', realShape(bank));
    const r = await h.reader.read(ind(userId));
    expect(r).toEqual({ state: 'INCOMPLETE' });
    expectNoRaw(r);
  });
  it('encryption port not wired → UNAVAILABLE (KYC_ENCRYPTION_UNAVAILABLE), never a mocked value', async () => {
    const h = harness({ kycPort: false });
    const { userId } = await h.individual('APPROVED', realShape(fullBank));
    expect(await h.reader.read(ind(userId))).toEqual({ state: 'UNAVAILABLE', reason: 'KYC_ENCRYPTION_UNAVAILABLE' });
  });
  it('damaged / partial envelope or a different row binding → UNAVAILABLE; the log line carries no secret', async () => {
    const h = harness();
    const a = await h.individual('APPROVED', realShape(fullBank));
    a.row.payloadAuthTag = null;
    expect(await h.reader.read(ind(a.userId))).toEqual({ state: 'UNAVAILABLE', reason: 'KYC_ENVELOPE_INCOMPLETE' });
    const b = await h.individual('APPROVED', realShape(fullBank));
    b.row.id = randomUUID(); // envelope AAD is bound to the original profile id → authentication fails
    expect(await h.reader.read(ind(b.userId))).toEqual({ state: 'UNAVAILABLE', reason: 'KYC_DECRYPT_FAILED' });
    const c = await h.individual('APPROVED', realShape(fullBank));
    c.row.encryptedDataKey = Buffer.alloc(60).toString('base64'); // wrong wrapping → like a denied/unknown key
    expect(await h.reader.read(ind(c.userId))).toEqual({ state: 'UNAVAILABLE', reason: 'KYC_DECRYPT_FAILED' });
    for (const call of warn.mock.calls) expect(JSON.stringify(call)).not.toMatch(new RegExp(`${NUBAN}|${NUBAN_PREFIX}|Synthetic Bank`));
  });
});

describe('KmsBankSourceReader — corporate profile (real masking API, synthetic KMS)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => (warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)));
  afterEach(() => warn.mockRestore());

  it('latest APPROVED application + COMPLETE bank section → OK via CorporateBankAccountEncryptionService.mask (last 4 only)', async () => {
    const h = harness();
    const { corporateAccountId, applicationId } = await h.corporate('APPROVED');
    const r = await h.reader.read(corp(corporateAccountId));
    expect(r).toEqual({ state: 'OK', snapshot: { source: 'CORPORATE_PROFILE', sourceRecordId: applicationId, sourceVersion: 7, bankName: 'Synthetic Corporate Bank', last4: '6789' } });
    expectNoRaw(r);
  });
  it('the most recent APPROVED application is the source (same selection as the database)', async () => {
    const h = harness();
    const { corporateAccountId } = await h.corporate('APPROVED');
    const newer = randomUUID();
    h.apps.push({ id: newer, ownerCorporateAccountId: corporateAccountId, status: 'APPROVED', createdAt: new Date('2026-11-01T00:00:00Z') });
    const older = [...h.profiles.values()][0];
    h.profiles.set(newer, { ...older, applicationId: newer, profileVersion: 2, bankAccountNumberCiphertext: null, bankAccountNumberIv: null, bankAccountNumberAuthTag: null, bankAccountNumberEncryptedDataKey: null, bankAccountNumberKeyProvider: null, bankAccountNumberKeyId: null, bankAccountNumberKeyVersion: null, bankAccountNumberContextVersion: null });
    // The newer approved profile has no envelope → INCOMPLETE (the older one is never used as a fallback).
    expect(await h.reader.read(corp(corporateAccountId))).toEqual({ state: 'INCOMPLETE' });
  });
  it('applications exist but none APPROVED → NOT_APPROVED; no application → MISSING', async () => {
    const h = harness();
    const { corporateAccountId } = await h.corporate('SUBMITTED');
    expect(await h.reader.read(corp(corporateAccountId))).toEqual({ state: 'NOT_APPROVED' });
    expect(await h.reader.read(corp(randomUUID()))).toEqual({ state: 'MISSING' });
  });
  it('no bank data → MISSING; section not COMPLETE / no account name / 1-char bank name → INCOMPLETE', async () => {
    const h = harness();
    const a = await h.corporate('APPROVED', { number: null, bankName: null, accountName: null });
    const pa = h.profiles.get(a.applicationId)!;
    pa.accountType = null;
    expect(await h.reader.read(corp(a.corporateAccountId))).toEqual({ state: 'MISSING' });
    const b = await h.corporate('APPROVED', { status: 'IN_PROGRESS' });
    expect(await h.reader.read(corp(b.corporateAccountId))).toEqual({ state: 'INCOMPLETE' });
    const c = await h.corporate('APPROVED', { accountName: '' });
    expect(await h.reader.read(corp(c.corporateAccountId))).toEqual({ state: 'INCOMPLETE' });
    const d = await h.corporate('APPROVED', { bankName: 'X' });
    expect(await h.reader.read(corp(d.corporateAccountId))).toEqual({ state: 'INCOMPLETE' });
  });
  it('denied KMS credential / encryption context of another application / service not wired → UNAVAILABLE, no secret logged', async () => {
    const h = harness();
    const a = await h.corporate('APPROVED');
    h.kms.denied = true;
    expect(await h.reader.read(corp(a.corporateAccountId))).toEqual({ state: 'UNAVAILABLE', reason: 'CORPORATE_DECRYPT_FAILED' });
    h.kms.denied = false;
    const b = await h.corporate('APPROVED');
    const other = await h.corporate('APPROVED');
    // Swap envelopes between applications: the KMS context (applicationId) no longer matches → fails closed.
    const pb = h.profiles.get(b.applicationId)!;
    const po = h.profiles.get(other.applicationId)!;
    pb.bankAccountNumberEncryptedDataKey = po.bankAccountNumberEncryptedDataKey;
    expect(await h.reader.read(corp(b.corporateAccountId))).toEqual({ state: 'UNAVAILABLE', reason: 'CORPORATE_DECRYPT_FAILED' });
    const n = harness({ corporatePort: false });
    const c = await n.corporate('APPROVED');
    expect(await n.reader.read(corp(c.corporateAccountId))).toEqual({ state: 'UNAVAILABLE', reason: 'CORPORATE_ENCRYPTION_UNAVAILABLE' });
    for (const call of warn.mock.calls) expect(JSON.stringify(call)).not.toMatch(new RegExp(`${NUBAN}|${NUBAN_PREFIX}`));
  });
});

describe('KmsBankSourceReader — JOINT and helpers', () => {
  it('JOINT → UNAVAILABLE JOINT_BANK_SOURCE_NOT_SUPPORTED; members’ own KYC bank details are never read', async () => {
    const h = harness();
    const spy = jest.spyOn(h.kyc, 'get');
    expect(await h.reader.read({ kind: 'JOINT', userId: null, jointAccountId: randomUUID(), corporateAccountId: null })).toEqual({ state: 'UNAVAILABLE', reason: 'JOINT_BANK_SOURCE_NOT_SUPPORTED' });
    expect(spy).not.toHaveBeenCalled();
  });
  it('an owner reference without its id → UNAVAILABLE OWNER_INVALID', async () => {
    const h = harness();
    expect(await h.reader.read({ kind: 'INDIVIDUAL', userId: null, jointAccountId: null, corporateAccountId: null })).toEqual({ state: 'UNAVAILABLE', reason: 'OWNER_INVALID' });
  });
  it('last4Of / maskedNumber never return more than four digits', () => {
    expect(last4Of(NUBAN)).toBe('6789');
    expect(last4Of('012345678')).toBeNull();
    expect(last4Of(1234567890)).toBeNull();
    expect(maskedNumber('6789')).toBe('******6789');
  });
});
