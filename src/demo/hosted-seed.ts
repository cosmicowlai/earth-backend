// One-shot offline worker. No HTTP listener or live provider credentials.
import { NestFactory } from '@nestjs/core';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { seedDemoData } from './seed';

async function run() {
  if (
    process.env.EARTH_SEED_TARGET !== 'earth-dev' ||
    process.env.NODE_ENV !== 'development'
  )
    throw new Error('Only the isolated dev worker may seed.');
  process.umask(0o077);
  const live = 'data/trips.sqlite';
  if (!statSync(live).size) throw new Error('Dev database missing.');
  const temp = mkdtempSync('data/.seed-');
  const file = join(temp, 'candidate.sqlite');
  try {
    const source = new DatabaseSync(live);
    try {
      // Flush committed WAL data before replacing the main file.
      if (
        source.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !==
        'delete'
      )
        throw new Error('Database is busy');
      await backup(source, file);
    } finally {
      source.close();
    }
    process.env.TRIPS_DATABASE_PATH = file;
    process.env.BETTER_AUTH_SECRET = randomBytes(32).toString('hex');
    const { AppModule } = await import('../app.module.js');
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: false,
      abortOnError: false,
    });
    try {
      await seedDemoData(app, randomBytes(32).toString('hex'));
    } finally {
      await app.close();
    }
    const db = new DatabaseSync(file);
    try {
      // Hosted demos supply content only. Never publish a usable demo login.
      db.exec(`
        DELETE FROM earth_auth_session WHERE userId IN (SELECT id FROM users WHERE email LIKE '%@demo.earth.test');
        DELETE FROM earth_auth_account WHERE providerId = 'credential' AND userId IN (SELECT id FROM users WHERE email LIKE '%@demo.earth.test');
        UPDATE user_roles SET role = 'standard' WHERE role = 'moderator' AND user_id IN (SELECT id FROM users WHERE email LIKE '%@demo.earth.test');
        INSERT OR IGNORE INTO demo_seed_records(key, entity_id) VALUES ('hosted-dev-v1', 'content-only');
      `);
      if (
        db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get() ||
        db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !==
          'delete'
      )
        throw new Error('Seeded database failed verification');
    } finally {
      db.close();
    }
    renameSync(file, live);
    console.log('Verified and installed dev demo content.');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
