import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import {
  createHmac,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { deliverCode, type CodePurpose } from './auth-delivery';
import type { AuthIdentity } from './auth-identity';

const minute = 60_000;
const day = 24 * 60 * minute;
const maxAttempts = 5;
export const developmentCode = '123456';
const developmentCodeNumber = Number(developmentCode);

type Challenge = { digest: string; attempts: number; user_id: string | null };

export class AuthCodes {
  private readonly logger = new Logger(AuthCodes.name);

  constructor(
    private readonly db: DatabaseSync,
    private readonly secret: string,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS auth_code_challenges (
        id TEXT PRIMARY KEY,
        recipient TEXT NOT NULL,
        purpose TEXT NOT NULL,
        digest TEXT NOT NULL,
        user_id TEXT,
        expires INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS auth_code_recipient ON auth_code_challenges(recipient);
      CREATE INDEX IF NOT EXISTS auth_code_expiry ON auth_code_challenges(expires);
      CREATE TABLE IF NOT EXISTS auth_code_sends (
        recipient TEXT NOT NULL,
        purpose TEXT NOT NULL,
        channel TEXT NOT NULL,
        queued INTEGER NOT NULL,
        sent INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_code_send_time ON auth_code_sends(queued);
      CREATE INDEX IF NOT EXISTS auth_code_send_recipient ON auth_code_sends(recipient, queued);
      CREATE INDEX IF NOT EXISTS auth_code_send_channel ON auth_code_sends(channel) WHERE sent = 1;
    `);
  }

  private mac(...fields: string[]) {
    return createHmac('sha256', this.secret)
      .update(JSON.stringify(fields))
      .digest('hex');
  }

  issue(
    identity: AuthIdentity,
    purpose: CodePurpose,
    userId: string | null,
    requestId?: string,
  ) {
    const id = randomUUID();
    const recipient = this.mac('recipient', identity.email);
    const now = Date.now();
    const testDelivery = process.env.AUTH_TEST_DELIVERY;
    const live =
      process.env.NODE_ENV === 'production' ||
      (process.env.NODE_ENV === 'development' &&
        (testDelivery === identity.channel || testDelivery === 'both'));
    const sample = live ? randomInt(999_999) : null;
    const code =
      sample === null
        ? developmentCode
        : String(
            sample >= developmentCodeNumber ? sample + 1 : sample,
          ).padStart(6, '0');
    const eligible = purpose === 'signup' ? !userId : Boolean(userId);
    const limit = Number(
      identity.channel === 'sms'
        ? process.env.AUTH_SMS_DAILY_LIMIT || 100
        : process.env.AUTH_EMAIL_DAILY_LIMIT || 250,
    );
    this.db.exec('BEGIN IMMEDIATE');
    let send = false;
    let allowed: boolean;
    try {
      this.db
        .prepare('DELETE FROM auth_code_challenges WHERE expires <= ?')
        .run(now);
      this.db
        .prepare('DELETE FROM auth_code_sends WHERE queued <= ?')
        .run(now - day);
      allowed = Boolean(
        this.db
          .prepare(
            `
        SELECT count(*) < 8
          AND count(*) FILTER (WHERE purpose = ? AND queued > ?) = 0 AS allowed
        FROM auth_code_sends WHERE recipient = ? AND queued > ?
      `,
          )
          .get(purpose, now - minute, recipient, now - 60 * minute)?.allowed,
      );
      const budget = this.db
        .prepare(
          'SELECT count(*) < ? AS available FROM auth_code_sends WHERE channel = ? AND sent = 1',
        )
        .get(limit, identity.channel)?.available;
      if (allowed) {
        send = eligible && Boolean(budget);
        this.db
          .prepare('INSERT INTO auth_code_sends VALUES (?, ?, ?, ?, ?)')
          .run(recipient, purpose, identity.channel, now, Number(send));
        if (send) {
          this.db
            .prepare(
              'DELETE FROM auth_code_challenges WHERE recipient = ? AND purpose = ?',
            )
            .run(recipient, purpose);
          this.db
            .prepare(
              `
            INSERT INTO auth_code_challenges (id, recipient, purpose, digest, user_id, expires)
            VALUES (?, ?, ?, ?, ?, ?)
          `,
            )
            .run(
              id,
              recipient,
              purpose,
              this.mac('code', id, code),
              userId,
              now + 5 * minute,
            );
        } else if (!budget) {
          this.logger.warn({
            event: 'auth.delivery_budget',
            requestId,
            channel: identity.channel,
          });
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (!allowed)
      throw new HttpException(
        'Too many code requests. Wait before requesting another code.',
        429,
      );
    if (send && live) void deliverCode(identity, purpose, code, requestId);
    return { challengeId: id };
  }

  consume(
    identity: AuthIdentity,
    purpose: CodePurpose,
    id: string,
    code: string,
  ) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare(
          `
        UPDATE auth_code_challenges SET attempts = attempts + 1
        WHERE id = ? AND recipient = ? AND purpose = ? AND expires > ? AND attempts < ?
        RETURNING digest, attempts, user_id
      `,
        )
        .get(
          id,
          this.mac('recipient', identity.email),
          purpose,
          Date.now(),
          maxAttempts,
        ) as Challenge | undefined;
      const matches =
        row &&
        timingSafeEqual(
          Buffer.from(row.digest, 'hex'),
          Buffer.from(this.mac('code', id, code), 'hex'),
        );
      if (row && (matches || row.attempts >= maxAttempts))
        this.db
          .prepare('DELETE FROM auth_code_challenges WHERE id = ?')
          .run(id);
      this.db.exec('COMMIT');
      if (matches) return row.user_id;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    throw new BadRequestException(
      'The code is invalid or expired. Request a new code and try again.',
    );
  }

  invalidate(identity: AuthIdentity) {
    this.db
      .prepare('DELETE FROM auth_code_challenges WHERE recipient = ?')
      .run(this.mac('recipient', identity.email));
  }
}
