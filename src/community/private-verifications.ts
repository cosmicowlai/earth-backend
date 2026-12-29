import { purgeExpiredData } from './retention';
import { hasModeratorRole, migrateModeratorRoles } from './user-roles';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Logger,
  type OnModuleInit,
  type OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { TRIPS_DATABASE } from '../trips/trips.service';

export const teamEarthThreadId = 'team-earth';
const teamEarthName = 'Team Earth';
const selfieRetention = 30 * 86_400_000;
const approvedMessage =
  'Your private verification was approved. Your profile now shows the private verification badge.';

type ReviewStatus = 'pending' | 'accepted' | 'rejected';
export type VerificationDecision = Exclude<ReviewStatus, 'pending'>;

export function ensurePrivateVerificationSchema(db: DatabaseSync) {
  db.exec(`
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS private_verifications (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
      submitted_at TEXT NOT NULL,
      photo BLOB,
      CHECK ((status = 'pending') = (photo IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS verification_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id),
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      read_at TEXT
    );
    CREATE INDEX IF NOT EXISTS verification_messages_user
      ON verification_messages(user_id, id);
  `);
}

export function privateVerificationStatus(db: DatabaseSync, userId: string) {
  const row = db
    .prepare('SELECT status FROM private_verifications WHERE user_id = ?')
    .get(userId) as { status: ReviewStatus } | undefined;
  return row?.status ?? null;
}

@Injectable()
export class PrivateVerifications implements OnModuleInit, OnModuleDestroy {
  private expiryTimer?: ReturnType<typeof setInterval>;
  private readonly logger = new Logger(PrivateVerifications.name);
  constructor(
    @Inject(TRIPS_DATABASE) private readonly db: DatabaseSync,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {}

  expirePendingSelfies(now = Date.now()) {
    this.db
      .prepare(
        "UPDATE private_verifications SET status = 'rejected', photo = NULL WHERE status = 'pending' AND submitted_at <= ?",
      )
      .run(new Date(now - selfieRetention).toISOString());
  }

  onModuleInit() {
    migrateModeratorRoles(
      this.db,
      (this.config.get<string>('VERIFICATION_ADMIN_IDS') ?? '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
      this.config.get('NODE_ENV') !== 'production',
    );
    this.expirePendingSelfies();
    purgeExpiredData(this.db);
    this.expiryTimer = setInterval(() => {
      try {
        this.expirePendingSelfies();
        purgeExpiredData(this.db);
        this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      } catch (error) {
        this.logger.error(
          'Could not purge expired account and moderation data.',
          error,
        );
      }
    }, 3_600_000);
    this.expiryTimer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.expiryTimer);
  }

  isModerator(userId: string) {
    return hasModeratorRole(this.db, userId);
  }

  private requireModerator(userId: string) {
    if (!this.isModerator(userId))
      throw new ForbiddenException(
        'Only moderators can review verification requests.',
      );
  }

  inbox(userId: string) {
    const isModerator = this.isModerator(userId);
    if (isModerator) this.expirePendingSelfies();
    const requests = isModerator
      ? (this.db
          .prepare(
            `
        SELECT private_verifications.id, user_id AS userId, users.name,
               submitted_at AS submittedAt
        FROM private_verifications JOIN users ON users.id = user_id
        WHERE status = 'pending' AND user_id <> ?
        ORDER BY submitted_at DESC, private_verifications.id
      `,
          )
          .all(userId) as {
          id: string;
          userId: string;
          name: string;
          submittedAt: string;
        }[])
      : [];
    return { isModerator, requests };
  }

  async submit(userId: string, photo?: Buffer) {
    if (!photo?.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
      throw new BadRequestException(
        'Take a selfie before submitting for review.',
      );
    const status = privateVerificationStatus(this.db, userId);
    if (status === 'pending' || status === 'accepted')
      throw new ConflictException(
        'A private verification request is already on file.',
      );
    const selfie = await sharp(photo, { limitInputPixels: 16_000_000 })
      .autoOrient()
      .resize(960, 960, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 86 })
      .toBuffer()
      .catch(() => {
        throw new BadRequestException(
          'The selfie could not be read. Retake your photo.',
        );
      });
    const id = this.enqueue(userId, selfie);
    if (!id)
      throw new ConflictException(
        'A private verification request is already on file.',
      );
    return { privateVerificationStatus: 'pending' as const };
  }

  enqueue(userId: string, photo: Buffer) {
    const hasReviewer = this.db
      .prepare(
        `
      SELECT 1 FROM user_roles
      WHERE role = 'moderator' AND user_id <> ?
        AND NOT EXISTS (SELECT 1 FROM suspended_accounts WHERE user_id = user_roles.user_id)
      LIMIT 1
    `,
      )
      .get(userId);
    if (!hasReviewer)
      throw new ServiceUnavailableException(
        'Private verification is unavailable right now.',
      );

    const id = randomUUID();
    const result = this.db
      .prepare(
        `
      INSERT INTO private_verifications (user_id, id, status, submitted_at, photo)
      SELECT id, ?, 'pending', ?, ? FROM users
      WHERE id = ? AND email NOT LIKE '%@deleted.invalid'
      ON CONFLICT(user_id) DO UPDATE SET
        id = excluded.id, status = excluded.status,
        submitted_at = excluded.submitted_at, photo = excluded.photo
      WHERE private_verifications.status = 'rejected'
    `,
      )
      .run(id, new Date().toISOString(), photo, userId);
    return result.changes ? id : null;
  }

  photo(id: string, reviewerId: string) {
    this.requireModerator(reviewerId);
    this.expirePendingSelfies();
    const row = this.db
      .prepare(
        "SELECT photo FROM private_verifications WHERE id = ? AND user_id <> ? AND status = 'pending'",
      )
      .get(id, reviewerId) as { photo: Uint8Array } | undefined;
    if (!row) throw new NotFoundException('Verification request unavailable.');
    return Buffer.from(row.photo);
  }

  messageThread(userId: string) {
    const last = this.db
      .prepare(
        'SELECT text, created_at FROM verification_messages WHERE user_id = ? ORDER BY id DESC LIMIT 1',
      )
      .get(userId) as { text: string; created_at: string } | undefined;
    if (!last) return null;
    const { messageCount, unread } = this.db
      .prepare(
        'SELECT count(*) AS messageCount, count(*) - count(read_at) AS unread FROM verification_messages WHERE user_id = ?',
      )
      .get(userId) as { messageCount: number; unread: number };
    return {
      id: teamEarthThreadId,
      teamEarth: true,
      tripId: null,
      tripTitle: '',
      location: '',
      otherName: teamEarthName,
      last,
      unread,
      messageCount,
      requestCount: 0,
      isPublisher: false,
      approved: true,
    };
  }

  conversation(userId: string) {
    const messages = this.db
      .prepare(
        'SELECT id, text, created_at AS createdAt FROM verification_messages WHERE user_id = ? ORDER BY id',
      )
      .all(userId) as { id: number; text: string; createdAt: string }[];
    const latest = messages.at(-1);
    if (!latest) throw new NotFoundException('Conversation not found.');
    this.db
      .prepare(
        'UPDATE verification_messages SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id <= ?',
      )
      .run(new Date().toISOString(), userId, latest.id);
    return {
      id: teamEarthThreadId,
      teamEarth: true,
      otherUser: { id: teamEarthThreadId, name: teamEarthName, city: '' },
      otherLastReadMessageId: 0,
      trip: null,
      isPublisher: false,
      approved: true,
      readOnly: true,
      canReply: false,
      messages: messages.map((message) => ({
        ...message,
        senderId: teamEarthThreadId,
        senderName: teamEarthName,
        kind: 'decision',
      })),
    };
  }

  seedApprovalMessage(userId: string, fixtureId: string) {
    this.db
      .prepare(
        `INSERT INTO verification_messages (request_id, user_id, text, created_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`,
      )
      .run(
        fixtureId,
        userId,
        'Your private verification was approved. This is a sample verification update for the demo.',
        new Date().toISOString(),
      );
  }

  decide(
    id: string,
    reviewerId: string,
    decision: VerificationDecision,
    reason?: string,
  ) {
    this.requireModerator(reviewerId);
    this.expirePendingSelfies();
    if (decision === 'rejected' && (!reason || reason.length < 10))
      throw new BadRequestException(
        'Enter a reason of at least 10 characters.',
      );

    this.db.exec('SAVEPOINT verification_decision');
    try {
      const applicant = this.db
        .prepare(
          `UPDATE private_verifications SET status = ?, photo = NULL
           WHERE id = ? AND user_id <> ? AND status = 'pending'
           RETURNING user_id`,
        )
        .get(decision, id, reviewerId) as { user_id: string } | undefined;
      if (!applicant)
        throw new NotFoundException('Verification request unavailable.');
      const message =
        decision === 'accepted'
          ? approvedMessage
          : `Your private verification was rejected.

Reason: ${reason}

You can submit a new selfie from your profile.`;
      this.db
        .prepare(
          'INSERT INTO verification_messages (request_id, user_id, text, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(id, applicant.user_id, message, new Date().toISOString());
      this.db.exec('RELEASE verification_decision');
      return { ok: true };
    } catch (error) {
      this.db.exec(
        'ROLLBACK TO verification_decision; RELEASE verification_decision',
      );
      throw error;
    }
  }
}
