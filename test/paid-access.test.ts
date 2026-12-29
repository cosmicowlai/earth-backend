import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { dayMs, trialUntil } from '../src/community/paid-access';

test('trial deadline uses registration and the earliest dated profile verification', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, joined_at TEXT);
      CREATE TABLE profiles (user_id TEXT PRIMARY KEY, first_photo_verified_at TEXT);
      CREATE TABLE private_verifications (id TEXT, user_id TEXT, status TEXT);
      CREATE TABLE verification_messages (request_id TEXT, created_at TEXT);
      INSERT INTO users VALUES ('traveler', '2026-12-01T15:00:00.000Z'), ('legacy', NULL);
      INSERT INTO profiles VALUES ('legacy', NULL);
    `);
    const joined = Date.parse('2026-12-01T15:00:00.000Z');
    const photo = '2026-12-03T18:00:00.000Z';
    const privateApproval = '2026-12-02T21:00:00.000Z';
    assert.equal(trialUntil(db, 'traveler'), joined + dayMs);
    assert.equal(trialUntil(db, 'legacy'), 0);
    assert.equal(trialUntil(db, 'unknown'), 0);

    db.prepare('INSERT INTO profiles VALUES (?, ?)').run('traveler', photo);
    db.exec(
      "INSERT INTO private_verifications VALUES ('review', 'traveler', 'rejected')",
    );
    db.prepare('INSERT INTO verification_messages VALUES (?, ?)').run(
      'review',
      privateApproval,
    );
    assert.equal(trialUntil(db, 'traveler'), Date.parse(photo) + 7 * dayMs);

    db.exec(
      "UPDATE private_verifications SET status = 'accepted' WHERE id = 'review'",
    );
    assert.equal(
      trialUntil(db, 'traveler'),
      Date.parse(privateApproval) + 7 * dayMs,
    );
  } finally {
    db.close();
  }
});
