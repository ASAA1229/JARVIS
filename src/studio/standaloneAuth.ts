import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

interface CredentialFile {
  version: 1;
  salt: string;
  passwordHash: string;
}

export const STUDIO_PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 1024;

export class StudioOwnerAuth {
  constructor(private readonly path: string) {}

  isConfigured(): boolean {
    return existsSync(this.path);
  }

  setup(password: string): void {
    if (this.isConfigured()) throw new Error('Studio owner account is already configured.');
    if (password.length < STUDIO_PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      throw new Error(`Password must be ${STUDIO_PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters.`);
    }

    const salt = randomBytes(16);
    const credentials: CredentialFile = {
      version: 1,
      salt: salt.toString('base64'),
      passwordHash: scryptSync(password, salt, 32).toString('hex'),
    };
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(credentials), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      renameSync(temporary, this.path);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch { /* preserve the write error */ }
      throw error;
    }
  }

  verify(password: string): boolean {
    if (!this.isConfigured() || password.length > PASSWORD_MAX_LENGTH) return false;
    const credentials = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<CredentialFile>;
    if (credentials.version !== 1 || typeof credentials.salt !== 'string' ||
        typeof credentials.passwordHash !== 'string' || !/^[a-f0-9]{64}$/.test(credentials.passwordHash)) {
      throw new Error('Studio credential file is invalid; refusing authentication.');
    }
    const salt = Buffer.from(credentials.salt, 'base64');
    if (salt.length !== 16) throw new Error('Studio credential file is invalid; refusing authentication.');
    const expected = Buffer.from(credentials.passwordHash, 'hex');
    const presented = scryptSync(password, salt, 32);
    return timingSafeEqual(presented, expected);
  }
}
