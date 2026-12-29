import type { DatabaseSync } from 'node:sqlite';
import { removeStoredPhoto } from './photos';

const day = 86_400_000;
const defaultPaidRetentionDays = 7 * 365;
export const closedSafetyDays = 180;
export const unattendedPhotoDays = 30;

export function ensurePhotoRetention(db: DatabaseSync) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM pragma_table_info('photos') WHERE name = 'uploaded_at'",
      )
      .get()
  ) {
    db.exec('ALTER TABLE photos ADD COLUMN uploaded_at TEXT');
    db.prepare('UPDATE photos SET uploaded_at = ?').run(
      new Date().toISOString(),
    );
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS mark_photo_upload AFTER INSERT ON photos
    WHEN NEW.uploaded_at IS NULL BEGIN
      UPDATE photos SET uploaded_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
    END;
    CREATE INDEX IF NOT EXISTS photos_uploaded_at ON photos(uploaded_at);
  `);
}

export function purgeExpiredData(db: DatabaseSync, now = Date.now()) {
  const safetyCutoff = new Date(now - closedSafetyDays * day).toISOString();
  const photoCutoff = new Date(now - unattendedPhotoDays * day).toISOString();
  const demoPhotos = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE name = 'demo_seed_records' AND type = 'table'",
    )
    .get()
    ? "AND NOT EXISTS (SELECT 1 FROM demo_seed_records WHERE entity_id = '/api/media/' || photos.id)"
    : '';
  db.exec('SAVEPOINT retention');
  try {
    // Remove closed legacy report copies before expiring their decision markers.
    db.exec(`
      DELETE FROM content_reports WHERE EXISTS (
        SELECT 1 FROM moderation_decisions d WHERE d.kind = content_reports.kind
          AND d.target_id = content_reports.target_id AND d.decided_at >= content_reports.created_at
      );
      UPDATE profile_reports SET reason = '' WHERE reason <> '' AND EXISTS (
        SELECT 1 FROM moderation_decisions d WHERE d.kind = 'profile'
          AND d.target_id = profile_reports.subject_id AND d.decided_at >= profile_reports.created_at
      );
      DELETE FROM profile_reports WHERE reason = '' AND EXISTS (
        SELECT 1 FROM users WHERE email LIKE '%@deleted.invalid'
          AND id IN (profile_reports.reporter_id, profile_reports.subject_id)
      );
      DELETE FROM chat_reports WHERE EXISTS (
        SELECT 1 FROM moderation_decisions d WHERE d.kind = 'chat'
          AND d.target_id = chat_reports.thread_id AND d.decided_at >= chat_reports.created_at
      );
    `);
    db.prepare('DELETE FROM publication_keys WHERE created_at<=?').run(
      now - 7 * day,
    );
    db.prepare('DELETE FROM report_actions WHERE decided_at <= ?').run(
      safetyCutoff,
    );
    db.prepare('DELETE FROM moderation_decisions WHERE decided_at <= ?').run(
      safetyCutoff,
    );
    db.prepare(
      "DELETE FROM verification_messages WHERE request_id LIKE 'report:%' AND created_at <= ?",
    ).run(safetyCutoff);
    db.prepare('DELETE FROM auth_verified_grants WHERE expires <= ?').run(now);
    db.prepare('DELETE FROM auth_code_challenges WHERE expires <= ?').run(now);
    db.prepare('DELETE FROM auth_code_sends WHERE queued <= ?').run(now - day);
    db.prepare(
      `
      DELETE FROM billing_orders WHERE status = 'closed' AND expires_at <= ?
    `,
    ).run(now - 30 * day);

    const configuredDays = Number(
      process.env.DELETED_ACCOUNT_PAID_ORDER_RETENTION_DAYS,
    );
    const paidDays =
      Number.isSafeInteger(configuredDays) && configuredDays > 0
        ? configuredDays
        : defaultPaidRetentionDays;
    db.prepare(
      `
      DELETE FROM billing_orders WHERE status IN ('paid','reversed') AND coalesce(paid_at, expires_at) <= ?
        AND user_id IN (SELECT id FROM users WHERE email LIKE '%@deleted.invalid')
    `,
    ).run(now - paidDays * day);

    db.prepare(
      'DELETE FROM payment_events WHERE created < ? AND NOT EXISTS(SELECT 1 FROM billing_orders WHERE payment_id=payment_events.payment)',
    ).run(Math.floor((now - 30 * day) / 1000));
    const expired = db
      .prepare(
        `
      SELECT id FROM photos WHERE id IN (SELECT photo_id FROM photo_reviews WHERE status = 'rejected')
      OR (uploaded_at <= ? ${demoPhotos}
        AND NOT EXISTS (SELECT 1 FROM profiles WHERE '/api/media/' || photos.id IN (avatar_url, cover_url))
        AND NOT EXISTS (SELECT 1 FROM trips, json_each(trips.details, '$.photos') WHERE value = '/api/media/' || photos.id)
        AND NOT EXISTS (SELECT 1 FROM quickies, json_each(quickies.photos) WHERE value = '/api/media/' || photos.id)
        AND NOT EXISTS (SELECT 1 FROM pending_reports, json_each(evidence, '$.photos') WHERE value = '/api/media/' || photos.id)) LIMIT 100
    `,
      )
      .all(photoCutoff);
    for (const { id } of expired) removeStoredPhoto(db, String(id));
    db.exec('RELEASE retention');
  } catch (error) {
    db.exec('ROLLBACK TO retention; RELEASE retention');
    throw error;
  }
}
