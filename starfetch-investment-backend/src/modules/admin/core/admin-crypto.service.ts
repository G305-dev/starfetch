import { Injectable } from '@nestjs/common';
import { AdminConfigService } from '../config/admin-config.service';
import { MfaSecretCipher } from '../crypto/mfa-secret.cipher';
import { RecoveryCodeHasher } from '../crypto/recovery-code.hasher';
import { hmacHex, newOpaqueToken, sha256Hex, constantTimeEqual } from '../crypto/tokens';
import { ipClassHash } from './admin-clock';

/**
 * Per-purpose secret services built from the enabled admin runtime (A1 item 5).
 * Each purpose has its own secret; none is shared with investor JWT/CSRF,
 * TIN/bank envelope keys or KYC worker keys (enforced in admin-config).
 */
@Injectable()
export class AdminCryptoService {
  private cipherInstance?: MfaSecretCipher;
  private hasherInstance?: RecoveryCodeHasher;

  constructor(private readonly config: AdminConfigService) {}

  get cipher(): MfaSecretCipher {
    this.cipherInstance ??= new MfaSecretCipher(this.config.secrets().mfaKeyring);
    return this.cipherInstance;
  }

  get hasher(): RecoveryCodeHasher {
    this.hasherInstance ??= new RecoveryCodeHasher(this.config.secrets().recoveryCodeSecret);
    return this.hasherInstance;
  }

  ipClass(ip: string): { hash: string; label: string } {
    return ipClassHash(this.config.secrets().rateLimitSecret, ip);
  }

  newToken(): { token: string; hash: string } {
    const token = newOpaqueToken();
    return { token, hash: sha256Hex(token) };
  }

  // ── CSRF (A1 item 9) ─────────────────────────────────────────────────────
  // token = b64url(kind ":" bindingId) "." random "." b64url(HMAC(secret, kind, bindingId, random))
  // kind = challenge (before MFA) | session (after). A token minted for one
  // binding is invalid for every other binding, including the session that the
  // same challenge later produced.

  issueCsrf(kind: 'challenge' | 'session', bindingId: string): string {
    const binding = Buffer.from(`${kind}:${bindingId}`, 'utf8').toString('base64url');
    const random = newOpaqueToken();
    return `${binding}.${random}.${this.csrfMac(kind, bindingId, random)}`;
  }

  verifyCsrf(token: string | undefined, kind: 'challenge' | 'session', bindingId: string): boolean {
    if (typeof token !== 'string' || token.length < 40 || token.length > 200) return false;
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return false;
    const expectedBinding = Buffer.from(`${kind}:${bindingId}`, 'utf8').toString('base64url');
    const bindingOk = constantTimeEqual(parts[0], expectedBinding);
    const macOk = constantTimeEqual(parts[2], this.csrfMac(kind, bindingId, parts[1]));
    return bindingOk && macOk;
  }

  private csrfMac(kind: string, bindingId: string, random: string): string {
    return Buffer.from(hmacHex(this.config.secrets().csrfSecret, 'starfetch:admin:csrf:v1', kind, bindingId, random), 'hex').toString(
      'base64url',
    );
  }
}
