import type { DatabaseSync } from 'node:sqlite';

export const userRoles = ['standard', 'moderator', 'business'] as const;
export type UserRole = (typeof userRoles)[number];

export function ensureUserRoles(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_roles (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('standard', 'moderator', 'business'))
    );
    INSERT OR IGNORE INTO user_roles SELECT id, 'standard' FROM users
      WHERE email NOT LIKE '%@deleted.invalid';
    CREATE TRIGGER IF NOT EXISTS assign_standard_role AFTER INSERT ON users
      BEGIN INSERT INTO user_roles VALUES (NEW.id, 'standard'); END;
    CREATE TABLE IF NOT EXISTS role_migrations (name TEXT PRIMARY KEY);
  `);
}

export function migrateModeratorRoles(
  db: DatabaseSync,
  legacyIds: string[],
  development: boolean,
) {
  db.exec('SAVEPOINT migrate_moderator_roles');
  try {
    const migrated = db
      .prepare(
        "INSERT OR IGNORE INTO role_migrations VALUES ('legacy-verification-reviewers')",
      )
      .run();
    if (migrated.changes) {
      if (
        development &&
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'verification_reviewers'",
          )
          .get()
      ) {
        db.exec(
          "UPDATE user_roles SET role = 'moderator' WHERE user_id IN (SELECT user_id FROM verification_reviewers)",
        );
      }
      const promote = db.prepare(
        "UPDATE user_roles SET role = 'moderator' WHERE user_id = ?",
      );
      for (const id of legacyIds) promote.run(id);
      db.exec('DROP TABLE IF EXISTS verification_reviewers');
    }
    db.exec('RELEASE migrate_moderator_roles');
  } catch (error) {
    db.exec(
      'ROLLBACK TO migrate_moderator_roles; RELEASE migrate_moderator_roles',
    );
    throw error;
  }
}

export function hasModeratorRole(db: DatabaseSync, userId: string) {
  return Boolean(
    db
      .prepare(
        `
    SELECT 1 FROM user_roles
    WHERE user_id = ? AND role = 'moderator'
      AND NOT EXISTS (SELECT 1 FROM suspended_accounts WHERE user_id = user_roles.user_id)
  `,
      )
      .get(userId),
  );
}
