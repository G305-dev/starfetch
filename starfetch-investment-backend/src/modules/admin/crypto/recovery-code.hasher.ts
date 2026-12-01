import { randomBytes } from 'node:crypto';
import { base32Encode } from './totp';
import { hmacHex } from './tokens';

/**
 * Recovery codes and enrolment PINs are high-entropy (60-bit codes) or
 * attempt-limited (8-digit PIN, 5 failures), so a keyed HMAC is sufficient.
 * Domains keep the two uses separate under one secret.
 */
export class RecoveryCodeHasher {
  constructor(private readonly secret: Buffer) {
    if (secret.length < 32) throw new Error('Recovery-code secret must be at least 32 bytes');
  }

  /** 12 base32 characters (60 bits). */
  static generateCode(): string {
    return base32Encode(randomBytes(8)).slice(0, 12);
  }

  static format(code: string): string {
    return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
  }

  static normalize(input: string): string {
    return input.replace(/[-\s]/g, '').toUpperCase();
  }

  hashRecoveryCode(staffId: string, code: string): string {
    return hmacHex(this.secret, 'starfetch:admin:recovery-code:v1', staffId, RecoveryCodeHasher.normalize(code));
  }

  hashEnrolmentPin(invitationId: string, pin: string): string {
    return hmacHex(this.secret, 'starfetch:admin:enrol-pin:v1', invitationId, pin);
  }
}
