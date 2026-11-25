/**
 * Column-level encryption for the structured store (AES-256-GCM). The key is derived from the owner
 * control token with the same scrypt scheme as the encrypted JSON stores; every value gets a random IV
 * and is bound to its table/column/row id (AAD) so ciphertext cannot be moved between rows or columns.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { CryptoUtil } from '../crypto/crypto.js';

const PREFIX = 'enc1';

export class ColumnCipher {
  private readonly key: Buffer;
  /** Public fingerprint of the key purpose label (not of the key). */
  readonly purposeId: string;

  constructor(ownerControlToken: string, purpose = 'JARVIS-SQLITE-V1') {
    if (typeof ownerControlToken !== 'string' || ownerControlToken.length < 32) throw new Error('Structured storage requires a configured owner control token.');
    this.key = scryptSync(ownerControlToken, purpose, 32);
    this.purposeId = CryptoUtil.sha256(purpose).slice(0, 12);
  }

  encrypt(plain: string, aad: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return [PREFIX, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
  }

  decrypt(value: string, aad: string): string {
    const parts = value.split('.');
    if (parts.length !== 4 || parts[0] !== PREFIX) throw new Error('Encrypted column has an unrecognised format.');
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(parts[1]!, 'base64url'));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(parts[2]!, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(parts[3]!, 'base64url')), decipher.final()]).toString('utf8');
  }
}
