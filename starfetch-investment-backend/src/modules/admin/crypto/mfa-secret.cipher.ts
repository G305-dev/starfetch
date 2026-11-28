import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM envelope for TOTP secrets with an environment keyring (D-19).
 *
 * - 256-bit keys, one 96-bit random IV per encryption, 128-bit tag.
 * - AAD binds the ciphertext to (staffId, factorId, keyVersion): a ciphertext
 *   copied to another factor or staff row fails authentication.
 * - The key version is stored next to the ciphertext so old rows stay
 *   decryptable after rotation; `reencrypt` moves a row to the current key.
 */

export interface MfaKeyring {
  current: string;
  keys: ReadonlyMap<string, Buffer>;
}

export interface EncryptedSecret {
  ciphertext: string; // base64
  iv: string; // base64
  authTag: string; // base64
  keyVersion: string;
}

const AAD_DOMAIN = 'starfetch:admin:mfa-secret:v1';

function aad(staffId: string, factorId: string, keyVersion: string): Buffer {
  return Buffer.from(`${AAD_DOMAIN}|${staffId}|${factorId}|${keyVersion}`, 'utf8');
}

export class MfaSecretCipher {
  constructor(private readonly keyring: MfaKeyring) {
    const key = keyring.keys.get(keyring.current);
    if (!key || key.length !== 32) throw new Error('MFA keyring current key must be 32 bytes');
  }

  get currentVersion(): string {
    return this.keyring.current;
  }

  encrypt(plain: Buffer, staffId: string, factorId: string): EncryptedSecret {
    const keyVersion = this.keyring.current;
    const key = this.keyring.keys.get(keyVersion)!;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(aad(staffId, factorId, keyVersion));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      keyVersion,
    };
  }

  decrypt(enc: EncryptedSecret, staffId: string, factorId: string): Buffer {
    const key = this.keyring.keys.get(enc.keyVersion);
    if (!key) throw new Error('MFA key version not in keyring');
    const iv = Buffer.from(enc.iv, 'base64');
    const tag = Buffer.from(enc.authTag, 'base64');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('Malformed MFA envelope');
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(aad(staffId, factorId, enc.keyVersion));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(enc.ciphertext, 'base64')), decipher.final()]);
  }

  /** Re-encryption procedure step: decrypt under the stored version, encrypt under the current one. */
  reencrypt(enc: EncryptedSecret, staffId: string, factorId: string): EncryptedSecret {
    const plain = this.decrypt(enc, staffId, factorId);
    try {
      return this.encrypt(plain, staffId, factorId);
    } finally {
      plain.fill(0);
    }
  }
}
