/**
 * Content cipher for chunk bodies (AES-256-GCM, key = scrypt(owner token, purpose)); the same
 * primitives as EncryptedJsonFile. Used by every store adapter, so a remote vector database only
 * ever holds ciphertext for chunk text. Metadata and vectors stay clear so they can be filtered
 * and searched: embeddings are not encrypted (documented trade-off; vectors can leak topic
 * information, so remote stores must be loopback or self-hosted).
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

const PREFIX = 'enc1:';

export class ContentCipher {
  private readonly key: Buffer;

  constructor(ownerControlToken: string) {
    if (typeof ownerControlToken !== 'string' || ownerControlToken.length < 32) {
      throw new Error('Encrypted RAG storage requires a configured owner control token.');
    }
    this.key = scryptSync(ownerControlToken, 'JARVIS-RAG-CONTENT-V1', 32);
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  decrypt(value: string): string {
    if (!value.startsWith(PREFIX)) throw new Error('Stored chunk is not encrypted with the expected scheme.');
    const raw = Buffer.from(value.slice(PREFIX.length), 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  }
}
