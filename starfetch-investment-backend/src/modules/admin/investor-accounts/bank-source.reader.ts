import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../../infrastructure/database/prisma.service';
import { bankEnvelopeFromColumns, CorporateBankAccountEncryptionService } from '../../corporate-onboarding/crypto/corporate-bank-account-encryption';
import { INDIVIDUAL_KYC_ENCRYPTION, IndividualKycEncryptionProvider } from '../../individual-kyc/individual-kyc-encryption';

/**
 * Phase A3 — read-only access to the investor's EXISTING bank details source, reduced to the masked foundation.
 *
 * The full account number stays in the existing KMS-encrypted stores (individual KYC envelope, corporate profile
 * column). This reader decrypts in memory, keeps ONLY the bank name and the last four digits, zeroes the plaintext
 * and returns. Nothing here persists, logs or returns the number; admin staff never type one.
 *
 * sourceVersion is the source row's own optimistic version (individual_kyc_profiles.version /
 * corporate_profiles.profileVersion): every change to the source moves it. A bank record is adopted from exactly one
 * (source, sourceRecordId, sourceVersion); approval, manual verification and activation re-read that identity in
 * their own transaction (rows locked FOR SHARE) and fail closed on any later revision. The last four digits are a
 * display aid only — never an identity.
 */
export interface BankSourceOwner {
  kind: 'INDIVIDUAL' | 'JOINT' | 'CORPORATE';
  userId: string | null;
  jointAccountId: string | null;
  corporateAccountId: string | null;
}

export interface BankSourceSnapshot {
  source: 'INDIVIDUAL_KYC' | 'CORPORATE_PROFILE';
  sourceRecordId: string;
  sourceVersion: number;
  bankName: string;
  last4: string;
}

/**
 * Result of reading the owner's current source (never contains more than bank name + last 4):
 *  • OK           — an APPROVED source with complete bank details (individual KYC contract `completeBank` rules /
 *                   corporate bank section COMPLETE with a decryptable 10-digit number).
 *  • MISSING      — no source row, or the source has no bank details at all.
 *  • INCOMPLETE   — bank details are present but incomplete (missing name/type/number, malformed number).
 *  • NOT_APPROVED — the source exists but its KYC / corporate application is not APPROVED: never adopted.
 *  • UNAVAILABLE  — the source cannot be read now (encryption port missing, KMS denied, envelope damaged) or does not
 *                   exist for this owner kind (JOINT_BANK_SOURCE_NOT_SUPPORTED). Fails closed; never a mocked value.
 */
export type BankSourceResult =
  | { state: 'OK'; snapshot: BankSourceSnapshot }
  | { state: 'MISSING' }
  | { state: 'INCOMPLETE' }
  | { state: 'NOT_APPROVED' }
  | { state: 'UNAVAILABLE'; reason: BankSourceUnavailableReason };

export type BankSourceUnavailableReason =
  | 'JOINT_BANK_SOURCE_NOT_SUPPORTED'
  | 'OWNER_INVALID'
  | 'KYC_ENCRYPTION_UNAVAILABLE'
  | 'KYC_ENVELOPE_INCOMPLETE'
  | 'KYC_DECRYPT_FAILED'
  | 'CORPORATE_ENCRYPTION_UNAVAILABLE'
  | 'CORPORATE_DECRYPT_FAILED';

export const A3_BANK_SOURCE = Symbol('A3_BANK_SOURCE');

/**
 * The decrypting half of the bank-details source. The NON-decrypting identity (row id + version + approval) is read
 * by account-rules.currentBankSource() — the same definition the database enforces — so decisions never depend on
 * a decryption inside a deciding transaction.
 */
export interface BankSourcePort {
  read(owner: BankSourceOwner): Promise<BankSourceResult>;
}

/** Last four digits of a 10-digit NUBAN, or null. Never returns more. */
export function last4Of(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/[^0-9]/g, '');
  if (!/^[0-9]{10}$/.test(digits)) return null;
  return digits.slice(-4);
}

export function maskedNumber(last4: string): string {
  return `******${last4}`;
}

@Injectable()
export class KmsBankSourceReader implements BankSourcePort {
  private readonly logger = new Logger('A3BankSource');

  constructor(
    private readonly prisma: PrismaService,
    private readonly moduleRef: ModuleRef,
  ) {}

  async read(owner: BankSourceOwner): Promise<BankSourceResult> {
    // No joint bank-details source exists; a member's own KYC bank details are never used for the joint account.
    if (owner.kind === 'JOINT') return { state: 'UNAVAILABLE', reason: 'JOINT_BANK_SOURCE_NOT_SUPPORTED' };
    if (owner.kind === 'INDIVIDUAL' && owner.userId) return this.readIndividual(owner.userId);
    if (owner.kind === 'CORPORATE' && owner.corporateAccountId) return this.readCorporate(owner.corporateAccountId);
    return { state: 'UNAVAILABLE', reason: 'OWNER_INVALID' };
  }

  private async approvedCorporateApplication(corporateAccountId: string): Promise<string | null> {
    const app = await this.prisma.onboardingApplication.findFirst({
      where: { kind: 'CORPORATE', ownerCorporateAccountId: corporateAccountId, status: 'APPROVED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: { id: true },
    });
    return app?.id ?? null;
  }

  private async readIndividual(userId: string): Promise<BankSourceResult> {
    // One row read: the identity (id, version) and the envelope come from the same row version.
    const p = await this.prisma.individualKycProfile.findUnique({ where: { investorUserId: userId } });
    if (!p) return { state: 'MISSING' };
    if (p.status !== 'APPROVED') return { state: 'NOT_APPROVED' };
    if (!p.encryptedPayload) return { state: 'MISSING' };
    let port: IndividualKycEncryptionProvider;
    try {
      port = this.moduleRef.get<IndividualKycEncryptionProvider>(INDIVIDUAL_KYC_ENCRYPTION, { strict: false });
    } catch {
      return { state: 'UNAVAILABLE', reason: 'KYC_ENCRYPTION_UNAVAILABLE' };
    }
    if (!p.payloadIv || !p.payloadAuthTag || !p.encryptedDataKey || !p.encryptionKeyProvider || !p.encryptionKeyId || !p.encryptionKeyVersion || p.encryptionContextVersion === null) {
      return { state: 'UNAVAILABLE', reason: 'KYC_ENVELOPE_INCOMPLETE' };
    }
    let plaintext: Buffer | undefined;
    let parsed: { bankDetails?: Record<string, unknown> } | undefined;
    try {
      plaintext = await port.decrypt(
        {
          encryptedPayload: p.encryptedPayload,
          payloadIv: p.payloadIv,
          payloadAuthTag: p.payloadAuthTag,
          encryptedDataKey: p.encryptedDataKey,
          encryptionKeyProvider: p.encryptionKeyProvider as Parameters<IndividualKycEncryptionProvider['decrypt']>[0]['encryptionKeyProvider'],
          encryptionKeyId: p.encryptionKeyId,
          encryptionKeyVersion: p.encryptionKeyVersion,
          encryptionContextVersion: p.encryptionContextVersion as 1,
        },
        p.id,
        p.investorUserId,
      );
      parsed = JSON.parse(plaintext.toString('utf8')) as { bankDetails?: Record<string, unknown> };
    } catch {
      // Never log the error object: it could carry ciphertext context. A denied/unavailable KMS fails closed.
      this.logger.warn('Individual KYC bank details could not be read for the admin masked view.');
      return { state: 'UNAVAILABLE', reason: 'KYC_DECRYPT_FAILED' };
    } finally {
      plaintext?.fill(0);
    }
    const bd = parsed?.bankDetails;
    try {
      if (!bd || typeof bd !== 'object' || Object.values(bd).every((v) => v === undefined || v === null || v === '')) return { state: 'MISSING' };
      const bankName = typeof bd.bankName === 'string' ? bd.bankName.trim() : '';
      const last4 = typeof bd.accountNumber === 'string' && /^\d{10}$/.test(bd.accountNumber) ? bd.accountNumber.slice(-4) : null;
      // Same completeness rule as the individual KYC contract (completeBank): name, 10-digit NUBAN, account name,
      // account type and the BVN-linked declaration.
      const complete =
        bankName.length > 0 && bankName.length <= 120 &&
        !!last4 &&
        typeof bd.accountName === 'string' && bd.accountName.trim().length > 0 && bd.accountName.trim().length <= 160 &&
        typeof bd.accountType === 'string' && bd.accountType.trim().length > 0 && bd.accountType.trim().length <= 40 &&
        typeof bd.bvnLinkedToAccount === 'boolean';
      if (!complete || bankName.length < 2) return { state: 'INCOMPLETE' };
      return { state: 'OK', snapshot: { source: 'INDIVIDUAL_KYC', sourceRecordId: p.id, sourceVersion: p.version, bankName, last4 } };
    } finally {
      // Drop every reference to the plaintext fields (strings cannot be zeroed in JS; they become unreachable here).
      if (bd) for (const k of Object.keys(bd)) delete bd[k];
    }
  }

  private async readCorporate(corporateAccountId: string): Promise<BankSourceResult> {
    const appId = await this.approvedCorporateApplication(corporateAccountId);
    if (!appId) {
      const any = await this.prisma.onboardingApplication.count({ where: { kind: 'CORPORATE', ownerCorporateAccountId: corporateAccountId } });
      return any > 0 ? { state: 'NOT_APPROVED' } : { state: 'MISSING' };
    }
    // One row read: profileVersion and the bank columns come from the same row version.
    const p = await this.prisma.corporateProfile.findUnique({ where: { applicationId: appId } });
    if (!p) return { state: 'MISSING' };
    const anyBank = !!(p.bankName || p.accountName || p.accountType || p.bankAccountNumberCiphertext);
    if (!anyBank) return { state: 'MISSING' };
    const bankName = (p.bankName ?? '').trim();
    if (p.bankDetailsStatus !== 'COMPLETE' || bankName.length < 2 || !(p.accountName ?? '').trim() || !(p.accountType ?? '').trim() || typeof p.bvnLinkedToAccount !== 'boolean') {
      return { state: 'INCOMPLETE' };
    }
    const envelope = bankEnvelopeFromColumns(p);
    if (!envelope) return { state: 'INCOMPLETE' };
    let enc: CorporateBankAccountEncryptionService;
    try {
      enc = this.moduleRef.get(CorporateBankAccountEncryptionService, { strict: false });
    } catch {
      return { state: 'UNAVAILABLE', reason: 'CORPORATE_ENCRYPTION_UNAVAILABLE' };
    }
    try {
      // The corporate module's own masking API: it decrypts in memory and returns only the masked form.
      const masked = await enc.mask(envelope, appId);
      const last4 = masked ? masked.replace(/[^0-9]/g, '') : '';
      if (!/^[0-9]{4}$/.test(last4)) return { state: 'UNAVAILABLE', reason: 'CORPORATE_DECRYPT_FAILED' };
      return { state: 'OK', snapshot: { source: 'CORPORATE_PROFILE', sourceRecordId: appId, sourceVersion: p.profileVersion, bankName, last4 } };
    } catch {
      this.logger.warn('Corporate bank details could not be read for the admin masked view.');
      return { state: 'UNAVAILABLE', reason: 'CORPORATE_DECRYPT_FAILED' };
    }
  }
}
