import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

import type { Database } from './database.js';

const SESSION_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const KEY_LENGTH = 64;
const deriveKey = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;

export class AuthService {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns a session token, or null if the email is already registered. */
  async register(email: string, password: string): Promise<string | null> {
    const hash = await hashPassword(password);
    const result = this.db
      .prepare('INSERT INTO users (email, password_hash) VALUES (?, ?) ON CONFLICT (email) DO NOTHING')
      .run(email, hash);
    return result.changes === 0 ? null : this.createSession(Number(result.lastInsertRowid));
  }

  async login(email: string, password: string): Promise<string | null> {
    const user = this.db.prepare('SELECT id, password_hash FROM users WHERE email = ?').get(email) as
      | { id: number; password_hash: string }
      | undefined;
    if (!user) {
      // Do the same work as for a real account, so timing does not reveal which emails exist.
      await hashPassword(password);
      return null;
    }
    return (await verifyPassword(password, user.password_hash)) ? this.createSession(user.id) : null;
  }

  userIdFor(token: string): number | null {
    const row = this.db
      .prepare('SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?')
      .get(hashToken(token), this.now()) as { user_id: number } | undefined;
    return row?.user_id ?? null;
  }

  logout(token: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  }

  private createSession(userId: number): string {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(this.now());
    const token = randomBytes(32).toString('base64url');
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(hashToken(token), userId, this.now() + SESSION_LIFETIME_MS);
    return token;
  }
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt, KEY_LENGTH);
  return `${salt.toString('base64')}:${key.toString('base64')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt = '', key = ''] = stored.split(':');
  const expected = Buffer.from(key, 'base64');
  return timingSafeEqual(await deriveKey(password, Buffer.from(salt, 'base64'), KEY_LENGTH), expected);
}

/** Only hashes are stored, so a leaked database does not contain usable tokens. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
