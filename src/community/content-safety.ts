import { removeOwnedAttachments } from './photos';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const reportKinds = ['trips', 'quickies', 'reviews'] as const;
export type ReportKind = (typeof reportKinds)[number];

export function ensureContentSafetySchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS content_reports (
      kind TEXT NOT NULL, target_id TEXT NOT NULL, reporter_id TEXT NOT NULL,
      reason TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY (kind, target_id, reporter_id)
    );
    CREATE TABLE IF NOT EXISTS moderation_decisions (
      kind TEXT NOT NULL, target_id TEXT NOT NULL, action TEXT NOT NULL, decided_at TEXT NOT NULL,
      PRIMARY KEY (kind, target_id)
    );
    CREATE TABLE IF NOT EXISTS pending_reports (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_id TEXT NOT NULL,
      subject_id TEXT NOT NULL, reporter_id TEXT NOT NULL, reason TEXT NOT NULL,
      evidence TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(kind, target_id, subject_id, reporter_id)
    );
    CREATE INDEX IF NOT EXISTS pending_reports_subject ON pending_reports(subject_id);
    CREATE TABLE IF NOT EXISTS report_actions (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, target_id TEXT NOT NULL,
      subject_id TEXT NOT NULL, moderator_id TEXT NOT NULL, action TEXT NOT NULL,
      remarks TEXT NOT NULL, decided_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS suspended_accounts (
      user_id TEXT PRIMARY KEY REFERENCES users(id), suspended_at TEXT NOT NULL
    );
  `);
  if (
    db
      .prepare(
        "SELECT 1 FROM pragma_table_info('report_actions') WHERE name = 'admin_id'",
      )
      .get()
  )
    db.exec(
      'ALTER TABLE report_actions RENAME COLUMN admin_id TO moderator_id',
    );
}

export function reportContent(
  db: DatabaseSync,
  kind: ReportKind,
  id: string,
  reporter: string,
  reason: string,
) {
  const target = publicReportTarget(db, kind, id);
  if (!target) throw new NotFoundException('Content is no longer available.');
  const now = new Date().toISOString();
  queueReport(
    db,
    kind,
    id,
    target.publisher,
    reporter,
    reason,
    target.evidence,
    now,
  );
  db.prepare(
    `
    INSERT INTO content_reports VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(kind, target_id, reporter_id) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at
  `,
  ).run(kind, id, reporter, reason, now);
  return { reported: true };
}

export const chatReportKinds = [
  'messages',
  'direct_messages',
  'quickie_messages',
  'group_messages',
] as const;
type ChatReportKind = (typeof chatReportKinds)[number];
export type ReportEvidence = {
  title: string;
  text?: string;
  photos?: string[];
  sharedByReporter?: boolean;
};
export type ModerationKind = ReportKind | ChatReportKind | 'profiles';

export function queueReport(
  db: DatabaseSync,
  kind: ModerationKind,
  target: string,
  subject: string,
  reporter: string,
  reason: string,
  evidence: ReportEvidence,
  createdAt = new Date().toISOString(),
) {
  if (reporter === subject)
    throw new BadRequestException('You cannot report your own content.');
  db.prepare(
    `
    INSERT INTO pending_reports VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(kind, target_id, subject_id, reporter_id) DO UPDATE SET
      reason = excluded.reason, evidence = excluded.evidence, created_at = excluded.created_at
    WHERE pending_reports.created_at <= excluded.created_at
  `,
  ).run(
    randomUUID(),
    kind,
    target,
    subject,
    reporter,
    reason,
    JSON.stringify(evidence),
    createdAt,
  );
}

function photos(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === 'string')
        .slice(0, 12)
    : [];
}

export function publicReportTarget(
  db: DatabaseSync,
  kind: ReportKind,
  id: string,
) {
  if (kind === 'trips') {
    const row = db
      .prepare(
        `SELECT user_id, details FROM trips JOIN trip_owners ON trip_id = trips.id WHERE trips.id = ?`,
      )
      .get(id);
    if (!row) return;
    const details = JSON.parse(String(row.details));
    return {
      publisher: String(row.user_id),
      evidence: {
        title: String(details.title ?? 'Trip'),
        text: [
          details.description,
          details.itinerary,
          details.requirements && `Requirements: ${details.requirements}`,
          details.included && `Included: ${details.included}`,
          details.excluded && `Excluded: ${details.excluded}`,
        ]
          .filter(
            (value): value is string =>
              typeof value === 'string' && value.length > 0,
          )
          .join('\n\n'),
        photos: photos(details.photos),
      },
    };
  }
  if (kind === 'quickies') {
    const row = db
      .prepare(
        'SELECT publisher_id, title, description, photos FROM quickies WHERE id = ?',
      )
      .get(id);
    if (!row) return;
    return {
      publisher: String(row.publisher_id),
      evidence: {
        title: String(row.title),
        text: String(row.description),
        photos: photos(JSON.parse(String(row.photos))),
      },
    };
  }
  const row = db
    .prepare('SELECT author_id, rating, text FROM profile_reviews WHERE id = ?')
    .get(id);
  if (row)
    return {
      publisher: String(row.author_id),
      evidence: {
        title: `Review · ${row.rating}/5 stars`,
        text: String(row.text),
      },
    };
}

export function profileReportEvidence(
  db: DatabaseSync,
  id: string,
): ReportEvidence {
  const row = db
    .prepare(
      `SELECT users.name, bio, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN avatar_url END AS avatar_url,
      CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN cover_url END AS cover_url FROM users
    LEFT JOIN profiles ON profiles.user_id = users.id WHERE users.id = ?`,
    )
    .get(id);
  return {
    title: String(row?.name ?? 'Profile'),
    text: String(row?.bio ?? ''),
    photos: photos([row?.avatar_url, row?.cover_url]),
  };
}

export function removePlanContent(
  db: DatabaseSync,
  kind: 'trips' | 'quickies',
  id: string,
) {
  const current = publicReportTarget(db, kind, id);
  if (current)
    removeOwnedAttachments(
      db,
      current.publisher,
      current.evidence.photos ?? [],
    );
  if (kind === 'trips') {
    db.prepare(
      `
      UPDATE trips SET cancellation = 'Plan no longer available.',
        details = json_object('title', 'Removed trip', 'organizer', 'Former host',
          'location', '', 'origin', '', 'startDate', '', 'groupSize', 2, 'photos', json('[]'))
      WHERE id = ?
    `,
    ).run(id);
    db.prepare(
      "UPDATE travel_requests SET status = 'cancelled' WHERE trip_id = ? AND status IN ('pending', 'accepted')",
    ).run(id);
    db.prepare('DELETE FROM participants WHERE trip_id = ?').run(id);
    db.prepare('DELETE FROM profile_reviews WHERE trip_id = ?').run(id);
  } else {
    db.prepare(
      `
      UPDATE quickies SET cancellation = 'Plan no longer available.', title = 'Removed Quickie',
        description = '', date = '', time = NULL, price = NULL, city = '', tags = '[]', photos = '[]'
      WHERE id = ?
    `,
    ).run(id);
    db.prepare(
      "UPDATE quickie_threads SET status = 'cancelled' WHERE activity_id = ? AND status IN ('pending', 'accepted')",
    ).run(id);
    db.prepare('DELETE FROM quickie_members WHERE activity_id = ?').run(id);
  }
  db.prepare('DELETE FROM plan_boosts WHERE plan_id = ?').run(id);
}
