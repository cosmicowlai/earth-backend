import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { userRoles } from '../src/community/user-roles';

const [userId, role, ...extra] = process.argv.slice(2);
if (!userId || !userRoles.some((value) => value === role) || extra.length) {
  throw new Error(
    'Usage: npm run user:role -- <user-id> <standard|moderator|business>',
  );
}
if (existsSync('.env')) process.loadEnvFile();
const path = process.env.TRIPS_DATABASE_PATH || 'data/trips.sqlite';
if (!existsSync(path))
  throw new Error('Database not found. Start the backend first.');
const db = new DatabaseSync(path, { timeout: 5000 });
try {
  const result = db
    .prepare(
      `
    UPDATE user_roles SET role = ? WHERE user_id = ?
      AND EXISTS (SELECT 1 FROM users WHERE id = ? AND email NOT LIKE '%@deleted.invalid')
  `,
    )
    .run(role!, userId, userId);
  if (result.changes !== 1) throw new Error('Active user not found.');
  console.log(`Role set to ${role} for ${userId}.`);
} finally {
  db.close();
}
