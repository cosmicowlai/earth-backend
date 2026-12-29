import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { TRIPS_DATABASE } from '../trips/trips.service';
import { assertOwnedPhotos } from './photos';

const blockedPhrases = ['kill yourself', 'i will kill you', 'i will rape you'];
const normalize = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\p{Cf}/gu, '')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .trim();

export function moderateText(...fields: (string | null | undefined)[]) {
  const text = ` ${normalize(fields.filter(Boolean).join(' '))} `;
  const custom = process.env.MODERATION_BLOCKED_PHRASES?.split(',') ?? [];
  if (
    [...blockedPhrases, ...custom].some((phrase) => {
      const normalized = normalize(phrase);
      return normalized && text.includes(` ${normalized} `);
    })
  ) {
    throw new ForbiddenException(
      'This text could not be approved. Edit it and try again.',
    );
  }
}

function requirePhotoReview() {
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.MODERATION_REQUIRE_PHOTO_REVIEW === 'true'
  );
}

type PhotoStatus = 'pending' | 'approved' | 'rejected';

@Injectable()
export class PhotoModeration {
  constructor(@Inject(TRIPS_DATABASE) private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS photo_reviews (
      photo_id TEXT PRIMARY KEY REFERENCES photos(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
      checksum TEXT,
      private_until_approved INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS photo_reviews_checksum ON photo_reviews(checksum);`);
  }

  existingUpload(userId: string, data: Buffer) {
    if (!requirePhotoReview()) return;
    const checksum = createHash('sha256').update(data).digest('hex');
    const review = this.db
      .prepare(
        'SELECT photos.id, status FROM photo_reviews JOIN photos ON photos.id = photo_reviews.photo_id WHERE checksum = ? AND user_id = ?',
      )
      .get(checksum, userId) as { id: string; status: PhotoStatus } | undefined;
    if (review?.status === 'rejected') this.reject();
    if (review)
      return { url: `/api/media/${review.id}`, status: review.status };
  }

  queueUpload(id: string, data: Buffer): PhotoStatus {
    if (!requirePhotoReview()) return 'approved';
    this.db
      .prepare("INSERT INTO photo_reviews VALUES (?, 'pending', ?, 1)")
      .run(id, createHash('sha256').update(data).digest('hex'));
    return 'pending';
  }

  checkAttachments(userId: string, urls: string[]) {
    assertOwnedPhotos(this.db, userId, urls);
    if (!urls.length) return;
    const required = requirePhotoReview();

    const queue = this.db.prepare(
      "INSERT OR IGNORE INTO photo_reviews VALUES (?, 'pending', NULL, 0)",
    );
    const get = this.db.prepare(
      'SELECT status FROM photo_reviews WHERE photo_id = ?',
    );
    let pending = false;
    for (const url of new Set(urls)) {
      const id = url.split('/').at(-1)!;
      if (required) queue.run(id);
      const review = get.get(id) as { status: PhotoStatus } | undefined;
      if (review?.status === 'rejected') this.reject();
      pending ||= review?.status === 'pending';
    }
    if (pending)
      throw new ConflictException(
        'A photo is awaiting review. Try again after it is approved, or remove it to continue.',
      );
  }

  visibility(id: string) {
    const review = this.db
      .prepare(
        'SELECT status, private_until_approved FROM photo_reviews WHERE photo_id = ?',
      )
      .get(id) as
      { status: PhotoStatus; private_until_approved: number } | undefined;
    if (review?.status === 'rejected') return 'hidden';
    if (review?.status === 'pending' && review.private_until_approved)
      return 'owner';
    return 'public';
  }

  private reject(): never {
    throw new ForbiddenException(
      'This photo could not be approved. Choose a different photo.',
    );
  }
}
