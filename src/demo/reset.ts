import type { INestApplicationContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseSync } from 'node:sqlite';
import { TRIPS_DATABASE } from '../trips/trips.service';
import { travelers } from './demo-data';
import { seedDemoData } from './seed';

/** Rebuild tracked fixtures, retaining accounts and uploaded images for stable references. */
export async function resetDemoData(app: INestApplicationContext) {
  if (app.get(ConfigService).get('NODE_ENV') === 'production') {
    throw new Error('Demo reset is disabled in production.');
  }
  const db = app.get<DatabaseSync>(TRIPS_DATABASE);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS demo_seed_records (key TEXT PRIMARY KEY, entity_id TEXT NOT NULL);
      DELETE FROM verification_messages WHERE request_id = 'demo-verification:maya' OR EXISTS (
        SELECT 1 FROM demo_seed_records WHERE key LIKE 'moderation-report:%'
          AND request_id LIKE 'report:' || entity_id || ':%'
      );
      DELETE FROM suspended_accounts WHERE EXISTS (
        SELECT 1 FROM report_actions JOIN demo_seed_records ON entity_id = report_actions.id
        WHERE key LIKE 'moderation-report:%' AND action = 'ban'
          AND subject_id = suspended_accounts.user_id AND decided_at = suspended_at
      );
      DELETE FROM pending_reports WHERE id IN (SELECT entity_id FROM demo_seed_records WHERE key LIKE 'moderation-report:%');
      DELETE FROM private_verifications WHERE id IN (SELECT entity_id FROM demo_seed_records WHERE key LIKE 'private-verification:%');
      CREATE TEMP TABLE reset_demo_trips AS SELECT entity_id AS id FROM demo_seed_records
        WHERE key LIKE 'trip:%' OR key LIKE 'history-trip:%';
      CREATE TEMP TABLE reset_demo_quickies AS SELECT entity_id AS id FROM demo_seed_records WHERE key LIKE 'quickie:%';
      DELETE FROM magnet_pulls WHERE id IN (SELECT entity_id FROM demo_seed_records WHERE key LIKE 'magnet-pull:%');
      DELETE FROM direct_reads WHERE thread_id IN (SELECT entity_id FROM demo_seed_records WHERE key LIKE 'privacy-direct:%' OR key LIKE 'magnet-pull:%');
      DELETE FROM direct_messages WHERE thread_id IN (SELECT entity_id FROM demo_seed_records WHERE key LIKE 'privacy-direct:%' OR key LIKE 'magnet-pull:%');
      DELETE FROM direct_threads WHERE id IN (SELECT entity_id FROM demo_seed_records WHERE key LIKE 'privacy-direct:%' OR key LIKE 'magnet-pull:%');
      DELETE FROM group_reads WHERE thread_id IN (SELECT id FROM reset_demo_trips UNION ALL SELECT id FROM reset_demo_quickies);
      DELETE FROM group_messages WHERE thread_id IN (SELECT id FROM reset_demo_trips UNION ALL SELECT id FROM reset_demo_quickies);
      DELETE FROM thread_reads WHERE thread_id IN (SELECT id FROM threads WHERE trip_id IN (SELECT id FROM reset_demo_trips));
      DELETE FROM messages WHERE thread_id IN (SELECT id FROM threads WHERE trip_id IN (SELECT id FROM reset_demo_trips));
      DELETE FROM travel_requests WHERE trip_id IN (SELECT id FROM reset_demo_trips);
      DELETE FROM threads WHERE trip_id IN (SELECT id FROM reset_demo_trips);
      DELETE FROM profile_reviews WHERE trip_id IN (SELECT id FROM reset_demo_trips);
      DELETE FROM trip_likes WHERE trip_id IN (SELECT id FROM reset_demo_trips);
      DELETE FROM trip_views WHERE trip_id IN (SELECT id FROM reset_demo_trips);
      DELETE FROM participants WHERE trip_id IN (SELECT id FROM reset_demo_trips);
      DELETE FROM trip_owners WHERE trip_id IN (SELECT id FROM reset_demo_trips);
      DELETE FROM trips WHERE id IN (SELECT id FROM reset_demo_trips);
      DELETE FROM quickie_reads WHERE thread_id IN (SELECT id FROM quickie_threads WHERE activity_id IN (SELECT id FROM reset_demo_quickies));
      DELETE FROM quickie_messages WHERE thread_id IN (SELECT id FROM quickie_threads WHERE activity_id IN (SELECT id FROM reset_demo_quickies));
      DELETE FROM quickie_threads WHERE activity_id IN (SELECT id FROM reset_demo_quickies);
      DELETE FROM quickie_members WHERE activity_id IN (SELECT id FROM reset_demo_quickies);
      DELETE FROM quickie_views WHERE activity_id IN (SELECT id FROM reset_demo_quickies);
      DELETE FROM quickies WHERE id IN (SELECT id FROM reset_demo_quickies);
      DROP TABLE reset_demo_trips;
      DROP TABLE reset_demo_quickies;`);
    for (const person of travelers) {
      const row = db
        .prepare('SELECT entity_id AS id FROM demo_seed_records WHERE key = ?')
        .get(`user:${person.key}`) as { id: string } | undefined;
      if (!row) continue;
      db.prepare(
        'UPDATE users SET name = ?, city = ?, publisher_type = ? WHERE id = ?',
      ).run(person.name, person.city, 'individual', row.id);
      db.prepare(
        'UPDATE earth_auth_user SET name = ?, city = ? WHERE id = ?',
      ).run(person.name, person.city, row.id);
      db.prepare('DELETE FROM profiles WHERE user_id = ?').run(row.id);
      db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(row.id);
    }
    // Preserve unrelated fixture namespaces, account IDs, and reusable photo URLs.
    db.exec(`DELETE FROM demo_seed_records WHERE key LIKE 'trip:%' OR key LIKE 'history-trip:%'
      OR key LIKE 'history-finished:%' OR key LIKE 'history-review:%' OR key LIKE 'request:%'
      OR key LIKE 'privacy-direct:%' OR key LIKE 'magnet-pull:%' OR key LIKE 'privacy-left:%' OR key LIKE 'privacy-quickie-request:%'
      OR key LIKE 'message:%' OR key LIKE 'view:%' OR key LIKE 'like:%' OR key LIKE 'profile-facts:%' OR key LIKE 'private-verification:%'
      OR key LIKE 'moderation-report:%' OR key LIKE 'preview-conversation:%' OR key LIKE 'preview-quickie-conversation:%' OR key LIKE 'quickie:%';`);
    await seedDemoData(app);
    for (const person of travelers) {
      db.prepare(
        `UPDATE profiles SET cover_url = (SELECT entity_id FROM demo_seed_records WHERE key = ?)
        WHERE user_id = (SELECT entity_id FROM demo_seed_records WHERE key = ?)`,
      ).run(`preview-profile-photos:${person.key}`, `user:${person.key}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
