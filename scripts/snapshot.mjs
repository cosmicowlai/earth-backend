import { DatabaseSync, backup } from 'node:sqlite';
import { mkdtempSync, linkSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';

const [operation, source, destination] = process.argv.slice(2);
if (!['backup', 'restore'].includes(operation) || !source || !destination)
  throw new Error('Use snapshot.mjs backup|restore SOURCE NEW_FILE');
const target = resolve(destination);
if (
  ['', '-wal', '-shm', '-journal'].some((suffix) => existsSync(target + suffix))
)
  throw new Error('Choose an unused destination.');
process.umask(0o077);
const temp = mkdtempSync(join(dirname(target), '.snapshot-'));
const path = join(temp, 'verified.sqlite');
try {
  const input = new DatabaseSync(resolve(source), { readOnly: true });
  try {
    await backup(input, path);
  } finally {
    input.close();
  }
  const check = new DatabaseSync(path);
  try {
    check.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE');
    if (
      check.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' ||
      check.prepare('PRAGMA foreign_key_check').get()
    )
      throw new Error('Database integrity check failed');
    for (const table of ['trips', 'users', 'photos', 'billing_orders'])
      check.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get();
  } finally {
    check.close();
  }
  chmodSync(path, 0o600);
  linkSync(path, target);
  console.log(
    JSON.stringify({ event: 'sqlite.' + operation, status: 'verified' }),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
