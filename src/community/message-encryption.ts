import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ECDH } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { TRIPS_DATABASE } from '../trips/trips.service';

const envelope = /^e2ee:v1:([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{23,10688})$/;
export function isEncryptedMessage(text: string) {
  const match = envelope.exec(text);
  if (!match) return false;
  const ciphertext = Buffer.from(match[2]!, 'base64url');
  return (
    ciphertext.length >= 17 && ciphertext.toString('base64url') === match[2]
  );
}

export function ensureMessagingKeys(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS messaging_keys (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    public_key TEXT NOT NULL
  )`);
}

@Injectable()
export class MessagingKeys {
  readonly enabled: boolean;

  constructor(
    @Inject(TRIPS_DATABASE) private readonly db: DatabaseSync,
    @Inject(ConfigService) config: ConfigService,
  ) {
    this.enabled = config.get<boolean>('MESSAGING_E2EE') === true;
  }

  requireEncrypted(text: string) {
    if (isEncryptedMessage(text)) return;
    if (!this.enabled) {
      if (text.length > 2000)
        throw new BadRequestException(
          'Enter a message of up to 2,000 characters.',
        );
      return;
    }
    throw new BadRequestException(
      'Messages must be end-to-end encrypted. Refresh the app and try again.',
    );
  }

  get(userId: string) {
    const row = this.db
      .prepare(
        'SELECT public_key AS publicKey FROM messaging_keys WHERE user_id = ?',
      )
      .get(userId) as { publicKey: string } | undefined;
    if (!row)
      throw new NotFoundException(
        'This person has not set up encrypted messaging yet.',
      );
    return row;
  }

  register(userId: string, publicKey: string) {
    try {
      const bytes = Buffer.from(publicKey, 'base64url');
      const point = ECDH.convertKey(
        bytes,
        'prime256v1',
        undefined,
        undefined,
        'uncompressed',
      ) as Buffer;
      if (
        bytes.length !== 65 ||
        !bytes.equals(point) ||
        publicKey !== bytes.toString('base64url')
      )
        throw new Error('Invalid point');
    } catch {
      throw new BadRequestException('Invalid messaging public key.');
    }
    this.db
      .prepare(
        'INSERT INTO messaging_keys VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING',
      )
      .run(userId, publicKey);
    if (this.get(userId).publicKey !== publicKey)
      throw new ConflictException(
        'Messaging is linked to the browser where you first set it up.',
      );
    return { publicKey };
  }
}
