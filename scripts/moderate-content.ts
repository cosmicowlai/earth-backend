import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { removePlanContent } from '../src/community/content-safety';

const [action, kind, id, ...extra] = process.argv.slice(2);
const kinds = ['trips', 'quickies', 'reviews', 'profile', 'chat'];
const idPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

if (
  extra.length ||
  (action === 'list'
    ? kind || id
    : !id ||
      !idPattern.test(id) ||
      !(
        (action === 'restore' && kind === 'profile') ||
        (action === 'suspend' && kind === 'profile') ||
        (action === 'reviewed' && kind && kinds.includes(kind)) ||
        (action === 'remove' && kind && kinds.slice(0, 3).includes(kind))
      ))
) {
  throw new Error(
    'Use list, reviewed <kind> <id>, remove <trips|quickies|reviews> <id>, or suspend/restore profile <id>.',
  );
}

if (existsSync('.env')) process.loadEnvFile();
const db = new DatabaseSync(
  process.env.TRIPS_DATABASE_PATH || 'data/trips.sqlite',
  {
    readOnly: action === 'list',
    timeout: 5000,
  },
);
try {
  if (action === 'list') {
    console.table(
      db
        .prepare(
          `
      WITH reports AS (
        SELECT kind, target_id, reporter_id, reason, created_at FROM content_reports
        UNION ALL SELECT 'profile', subject_id, reporter_id, reason, created_at FROM profile_reports WHERE reason <> ''
        UNION ALL SELECT 'chat', thread_id, user_id, reason, created_at FROM chat_reports
        UNION ALL SELECT 'chat', target_id, reporter_id, reason, created_at FROM pending_reports
        WHERE kind IN ('messages', 'direct_messages', 'quickie_messages', 'group_messages')
          AND instr(target_id, '/') > 0
      )
      SELECT reports.* FROM reports LEFT JOIN moderation_decisions USING (kind, target_id)
      WHERE decided_at IS NULL OR reports.created_at > decided_at
      ORDER BY created_at
    `,
        )
        .all(),
    );
  } else if (action && kind && id) {
    db.exec('PRAGMA secure_delete = ON; BEGIN IMMEDIATE');
    if (action === 'remove') {
      if (kind === 'trips' || kind === 'quickies')
        removePlanContent(db, kind, id);
      if (kind === 'reviews')
        db.prepare('DELETE FROM profile_reviews WHERE id = ?').run(id);
    }
    if (action === 'suspend') {
      db.prepare('INSERT OR IGNORE INTO suspended_accounts VALUES (?, ?)').run(
        id,
        new Date().toISOString(),
      );
      db.prepare('DELETE FROM earth_auth_session WHERE userId = ?').run(id);
      db.prepare('DELETE FROM magnet_locations WHERE user_id = ?').run(id);
      db.prepare('DELETE FROM magnet_pulls WHERE a = ? OR b = ?').run(id, id);
    }
    if (action === 'restore')
      db.prepare('DELETE FROM suspended_accounts WHERE user_id = ?').run(id);
    db.prepare(
      `
      INSERT INTO moderation_decisions VALUES (?, ?, ?, ?)
      ON CONFLICT(kind, target_id) DO UPDATE SET action = excluded.action, decided_at = excluded.decided_at
    `,
    ).run(kind, id, action, new Date().toISOString());
    if (action === 'remove' || action === 'reviewed') {
      if (kind === 'chat') {
        db.prepare(
          `
          DELETE FROM pending_reports
          WHERE kind IN ('messages', 'direct_messages', 'quickie_messages', 'group_messages')
            AND (target_id = ? OR target_id LIKE ?)
        `,
        ).run(id, `${id}/%`);
      } else {
        db.prepare(
          'DELETE FROM pending_reports WHERE kind = ? AND target_id = ?',
        ).run(kind === 'profile' ? 'profiles' : kind, id);
      }
    }
    db.exec('COMMIT');
  }
} finally {
  db.close();
}
