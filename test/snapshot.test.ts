import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
test('backup includes committed WAL writes and restore never overwrites an existing database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'earth-backup-'));
  const db = new DatabaseSync(join(dir, 'source'));
  try {
    db.exec(
      'PRAGMA journal_mode=WAL; CREATE TABLE trips(id); CREATE TABLE users(id);CREATE TABLE photos(id); CREATE TABLE billing_orders(id);INSERT INTO trips VALUES(7)',
    );
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [resolve('scripts/snapshot.mjs'), ...args], {
        cwd: dir,
      }).status;
    assert.equal(run('backup', 'source', 'copy'), 0);
    assert.equal(run('restore', 'copy', 'restored'), 0);
    assert.notEqual(run('restore', 'copy', 'source'), 0);
    const restored = new DatabaseSync(join(dir, 'restored'), {
      readOnly: true,
    });
    try {
      assert.equal(restored.prepare('SELECT id FROM trips').get()?.id, 7);
    } finally {
      restored.close();
    }
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
