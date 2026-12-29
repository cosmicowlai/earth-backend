import { BadRequestException } from '@nestjs/common';
import type { DatabaseSync } from 'node:sqlite';

export const uploadedPhotoUrl = /^\/api\/media\/[0-9a-f-]{36}$/;

export function assertOwnedPhotos(
  db: DatabaseSync,
  userId: string,
  urls: string[],
) {
  if (!urls.length) return;
  const owned = db.prepare('SELECT 1 FROM photos WHERE id = ? AND user_id = ?');
  for (const url of urls) {
    if (
      !uploadedPhotoUrl.test(url) ||
      !owned.get(url.split('/').at(-1)!, userId)
    ) {
      throw new BadRequestException(
        'Only your uploaded photos can be attached.',
      );
    }
  }
}

export function verificationPhotoAvailable(db: DatabaseSync, url: string) {
  return !db
    .prepare(
      "SELECT 1 FROM photo_reviews WHERE photo_id = ? AND status <> 'approved'",
    )
    .get(url.split('/').at(-1)!);
}

/** Remove the uploaded bytes and every attachment referencing that URL. */
export function removeStoredPhoto(db: DatabaseSync, id: string) {
  const url = `/api/media/${id}`;
  const result = db.prepare('DELETE FROM photos WHERE id = ?').run(id);
  if (!result.changes) return false;
  db.prepare('DELETE FROM photo_reviews WHERE photo_id = ?').run(id);
  db.prepare(
    `
    UPDATE profiles SET
      avatar_url = nullif(avatar_url, :url),
      cover_url = nullif(cover_url, :url),
      verified_avatar_url = nullif(verified_avatar_url, :url)
    WHERE :url IN (avatar_url, cover_url, verified_avatar_url)
  `,
  ).run({ url });
  db.prepare(
    `
    UPDATE trips SET details = json_set(details, '$.photos', json((
      SELECT json_group_array(value) FROM json_each(details, '$.photos') WHERE value <> :url
    )))
    WHERE EXISTS (SELECT 1 FROM json_each(details, '$.photos') WHERE value = :url)
  `,
  ).run({ url });
  db.prepare(
    `
    UPDATE quickies SET photos = (
      SELECT json_group_array(value) FROM json_each(photos) WHERE value <> :url
    )
    WHERE EXISTS (SELECT 1 FROM json_each(photos) WHERE value = :url)
  `,
  ).run({ url });
  db.prepare(
    `
    UPDATE pending_reports SET evidence = json_set(evidence, '$.photos', json((
      SELECT json_group_array(value) FROM json_each(evidence, '$.photos') WHERE value <> :url
    )))
    WHERE EXISTS (SELECT 1 FROM json_each(evidence, '$.photos') WHERE value = :url)
  `,
  ).run({ url });
  return true;
}

export function removeOwnedAttachments(
  db: DatabaseSync,
  ownerId: string,
  urls: unknown[],
) {
  const owned = db.prepare('SELECT 1 FROM photos WHERE id = ? AND user_id = ?');
  for (const url of new Set(urls)) {
    if (typeof url !== 'string' || !uploadedPhotoUrl.test(url)) continue;
    const id = url.slice('/api/media/'.length);
    if (owned.get(id, ownerId)) removeStoredPhoto(db, id);
  }
}
