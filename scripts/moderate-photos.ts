import { removeStoredPhoto } from '../src/community/photos';
import { existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

function main() {
  const [command = '', id = '', destination = '', ...extra] =
    process.argv.slice(2);
  if (
    extra.length ||
    (command === 'list'
      ? Boolean(id || destination)
      : !['export', 'approve', 'reject'].includes(command) ||
        !/^[a-f0-9-]{36}$/i.test(id) ||
        (command === 'export') !== Boolean(destination))
  ) {
    throw new Error(
      'Use list, export <photo-id> <file.webp>, approve <photo-id>, or reject <photo-id>.',
    );
  }

  if (existsSync('.env')) process.loadEnvFile();
  const db = new DatabaseSync(
    process.env.TRIPS_DATABASE_PATH || 'data/trips.sqlite',
    {
      readOnly: command === 'list' || command === 'export',
      timeout: 5000,
    },
  );
  try {
    if (command === 'list') {
      console.table(
        db
          .prepare(
            "SELECT photo_id, user_id FROM photo_reviews JOIN photos ON photos.id = photo_id WHERE status = 'pending' ORDER BY photo_reviews.rowid",
          )
          .all(),
      );
      return;
    }
    if (command === 'export') {
      const photo = db
        .prepare(
          "SELECT data FROM photos JOIN photo_reviews ON photo_id = photos.id WHERE photos.id = ? AND status = 'pending'",
        )
        .get(id) as { data: Uint8Array } | undefined;
      if (!photo) throw new Error('Pending photo not found.');
      writeFileSync(destination, photo.data, { flag: 'wx', mode: 0o600 });
      return;
    }
    if (command === 'approve') {
      const result = db
        .prepare(
          "UPDATE photo_reviews SET status = 'approved' WHERE photo_id = ? AND status = 'pending'",
        )
        .run(id);
      if (!result.changes) throw new Error('Pending photo not found.');
      console.log(`Photo ${id} approved.`);
    } else {
      db.exec('PRAGMA secure_delete = ON; BEGIN IMMEDIATE');
      if (!removeStoredPhoto(db, id)) throw new Error('Photo not found.');
      db.exec('COMMIT');
      console.log(`Photo ${id} removed.`);
    }
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
