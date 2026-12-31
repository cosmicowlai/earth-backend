import {
  ensureUserRoles,
  migrateModeratorRoles,
  hasModeratorRole,
} from '../src/community/user-roles';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { AuthService } from '../src/community/auth.service';
import { TripsService } from '../src/trips/trips.service';
import { ProfilesService } from '../src/community/profiles.service';
import { CommunityService } from '../src/community/community.service';
import { QuickiesService } from '../src/community/quickies.service';
import { saveSettings, settings, SettingsDto } from '../src/community/settings';
import { validate } from '../src/community/dto';

function approvePrivateVerification(db: DatabaseSync, id: string) {
  db.prepare(
    "INSERT INTO private_verifications (user_id, id, status, submitted_at) VALUES (?, ?, 'accepted', ?)",
  ).run(id, randomUUID(), new Date().toISOString());
}

test('Vixen eligibility requires a woman with an approved private review or a current verified photo', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const trips = new TripsService(db);
    const auth = new AuthService(db);
    const profiles = new ProfilesService(db, trips, auth);
    new CommunityService(db, trips, auth, profiles, new QuickiesService(db));
    const user = { id: 'viewer', name: 'Priya', city: 'Mumbai' };
    db.prepare(
      'INSERT INTO users (id,email,name,city,password_hash,salt) VALUES (?,?,?,?,?,?)',
    ).run(user.id, 'viewer@example.com', user.name, user.city, '', '');

    auth.saveSettings(user, { gender: 'woman' });
    const enable = () => auth.saveSettings(user, { vixenMode: true });
    assert.equal(auth.settings(user).canUseVixen, false);
    assert.throws(enable, /partial or full profile verification/);

    const photoId = randomUUID();
    const avatar = `/api/media/${photoId}`;
    db.prepare('INSERT INTO photos (id, user_id, data) VALUES (?, ?, ?)').run(
      photoId,
      user.id,
      Buffer.from('fixture'),
    );
    db.prepare(
      'INSERT INTO profiles (user_id, avatar_url, verified_avatar_url) VALUES (?, ?, ?)',
    ).run(user.id, avatar, avatar);
    assert.equal(enable().vixenMode, true);
    assert.equal(
      auth.saveSettings(user, { profilePicture: false }).canUseVixen,
      true,
    );

    db.prepare(
      "INSERT INTO photo_reviews (photo_id, status, private_until_approved) VALUES (?, 'rejected', 0)",
    ).run(photoId);
    assert.equal(auth.settings(user).vixenMode, false);
    assert.throws(enable, /partial or full profile verification/);
    approvePrivateVerification(db, user.id);
    assert.equal(enable().canUseVixen, true);
    const changed = auth.saveSettings(user, { gender: 'other' });
    assert.equal(changed.canUseVixen, false);
    assert.equal(changed.vixenMode, false);
    assert.throws(enable, /partial or full profile verification/);
  } finally {
    db.close();
  }
});

test('production rejects existing demo accounts and reserves their email domain', async () => {
  const environment = { ...process.env };
  process.env.NODE_ENV = 'production';
  process.env.BETTER_AUTH_SECRET = 'zHc8nP2fQ9wD4mLvR6sYa3tUx7gKe5bJ';
  process.env.BETTER_AUTH_URL = 'https://earth.example';
  const db = new DatabaseSync(':memory:');
  try {
    const auth = new AuthService(db);
    await auth.initialize();
    const email = 'traveler@demo.earth.test';
    await assert.rejects(
      auth.register({ name: 'Traveler', email, password: 'test-password-123' }),
      /reserved for demo accounts/,
    );
    db.prepare(
      'INSERT INTO users (id,email,name,city,password_hash,salt) VALUES (?,?,?,?,?,?)',
    ).run('demo', email, 'Traveler', '', '', '');
    await assert.rejects(
      new AuthService(db).initialize(),
      /Production cannot start with demo accounts/,
    );
    process.env.FRONTEND_ORIGIN = process.env.BETTER_AUTH_URL =
      'https://dev.earth.cosmicowl.in';
    await assert.rejects(
      new AuthService(db).initialize(),
      /Production cannot start/,
    );
    db.exec(`
      CREATE TABLE demo_seed_records (key TEXT PRIMARY KEY, entity_id TEXT NOT NULL);
      INSERT INTO demo_seed_records VALUES ('hosted-dev-v1', 'content-only');
    `);
    await new AuthService(db).initialize();
    for (const origin of [
      'https://stage.earth.cosmicowl.in',
      'https://earth.cosmicowl.in',
    ]) {
      process.env.FRONTEND_ORIGIN = process.env.BETTER_AUTH_URL = origin;
      await assert.rejects(
        new AuthService(db).initialize(),
        /Production cannot start/,
      );
    }
  } finally {
    db.close();
    for (const key of [
      'NODE_ENV',
      'BETTER_AUTH_SECRET',
      'BETTER_AUTH_URL',
      'FRONTEND_ORIGIN',
    ]) {
      if (environment[key] === undefined) delete process.env[key];
      else process.env[key] = environment[key];
    }
  }
});

test('Vixen mode filters both feeds and enforces women-only publishing and membership', () => {
  const db = new DatabaseSync(':memory:');
  const trips = new TripsService(db);
  const auth = new AuthService(db);
  const profiles = new ProfilesService(db, trips, auth);
  const quickies = new QuickiesService(db);
  const community = new CommunityService(db, trips, auth, profiles, quickies);
  const woman = { id: 'woman', name: 'Maya', city: 'Mumbai' };
  const man = { id: 'man', name: 'Sam', city: 'Mumbai' };
  const viewer = { id: 'viewer', name: 'Priya', city: 'Mumbai' };
  for (const user of [woman, man, viewer])
    db.prepare(
      'INSERT INTO users (id,email,name,city,password_hash,salt) VALUES (?,?,?,?,?,?)',
    ).run(user.id, `${user.id}@example.com`, user.name, user.city, '', '');
  saveSettings(db, woman.id, { gender: 'woman' });
  approvePrivateVerification(db, viewer.id);
  saveSettings(db, viewer.id, {
    gender: 'woman',
    vixenMode: true,
    country: 'India',
  });
  assert.equal(settings(db, viewer.id).country, 'India');
  assert.throws(() => saveSettings(db, man.id, { vixenMode: true }));
  const quickie = {
    title: 'Coffee together',
    description: 'Explore the local coffee scene together.',
    city: 'Mumbai',
    tags: ['Cafe Hopping'],
    groupSize: 4,
  };
  const privateQuickie = quickies.create(
    { ...quickie, womenOnly: true },
    woman,
  );
  quickies.create(quickie, woman);
  quickies.create(quickie, man);
  assert.throws(() => quickies.create({ ...quickie, womenOnly: true }, man));
  assert.deepEqual(
    quickies.list(undefined, viewer).map((q) => q.id),
    [privateQuickie.id],
  );
  assert.equal(quickies.list().length, 3);
  assert.throws(() => quickies.membership(privateQuickie.id, man, true));
  assert.equal(
    quickies.membership(privateQuickie.id, viewer, true).requestStatus,
    'pending',
  );
  const trip = {
    title: 'Explore the coast',
    origin: 'Mumbai',
    location: 'Goa',
    organizer: woman.name,
    startDate: '2099-01-01',
    tags: ['Nature'],
  };
  const privateTrip = community.publish({ ...trip, womenOnly: true }, woman);
  community.publish({ ...trip, startDate: '2099-01-02' }, woman);
  community.publish(trip, man);
  assert.throws(() => community.publish({ ...trip, womenOnly: true }, man));
  assert.deepEqual(
    community.browse({}, viewer).map((t) => t.id),
    [privateTrip.id],
  );
  assert.throws(() =>
    community.request(privateTrip.id, man, { text: 'Can I join?', seats: 1 }),
  );
  saveSettings(db, woman.id, { gender: 'man' });
  assert.equal(community.browse({}, viewer).length, 0);
  assert.equal(quickies.list(undefined, viewer).length, 0);
  saveSettings(db, viewer.id, { gender: 'man' });
  assert.equal(settings(db, viewer.id).vixenMode, false);
  assert.equal(community.browse({}, viewer).length, 3);
  db.close();
});

test('blocking prevents messages and read receipts respect account privacy', () => {
  const db = new DatabaseSync(':memory:');
  const auth = new AuthService(db);
  db.exec('CREATE TABLE profiles (user_id TEXT PRIMARY KEY, avatar_url TEXT)');
  const quickies = new QuickiesService(db);
  const host = { id: 'host', name: 'Maya', city: 'Mumbai' };
  const guest = { id: 'guest', name: 'Priya', city: 'Mumbai' };
  for (const user of [host, guest])
    db.prepare(
      'INSERT INTO users (id,email,name,city,password_hash,salt) VALUES (?,?,?,?,?,?)',
    ).run(user.id, `${user.id}@example.com`, user.name, user.city, '', '');
  const activity = quickies.create(
    {
      title: 'Coffee together',
      description: 'Explore the local coffee scene together.',
      city: 'Mumbai',
      tags: ['Cafe Hopping'],
    },
    host,
  );
  const thread = quickies.contact(activity.id, guest, 'See you there!');
  quickies.decide(thread.id, host, 'accepted');
  quickies.conversation(thread.id, host);
  assert.ok(quickies.conversation(thread.id, guest).otherLastReadMessageId > 0);
  auth.saveSettings(host, { readReceipts: false });
  assert.equal(
    quickies.conversation(thread.id, guest).otherLastReadMessageId,
    0,
  );
  auth.block(host, guest.id, true);
  assert.throws(() => auth.block(host, 'missing-traveler', true), {
    message: 'Traveler not found.',
  });
  assert.throws(() => quickies.contact(activity.id, guest, 'Hello again'));
  assert.throws(() => quickies.send(thread.id, guest, 'Hello again'));
  auth.block(host, guest.id, false);
  assert.deepEqual(quickies.send(thread.id, guest, 'Hello again'), {
    sent: true,
  });
  db.close();
});

test('profile privacy is enforced and deleted accounts are not recreated by auth migration', async () => {
  const db = new DatabaseSync(':memory:');
  const trips = new TripsService(db);
  const auth = new AuthService(db);
  const profiles = new ProfilesService(db, trips, auth);
  const quickies = new QuickiesService(db);
  const community = new CommunityService(db, trips, auth, profiles, quickies);
  await auth.initialize();
  const host = { id: 'host', name: 'Maya', city: 'Mumbai' };
  const viewer = { id: 'viewer', name: 'Sam', city: 'Mumbai' };
  for (const user of [host, viewer])
    db.prepare(
      'INSERT INTO users (id,email,name,city,password_hash,salt,last_active_at) VALUES (?,?,?,?,?,?,?)',
    ).run(
      user.id,
      `${user.id}@example.com`,
      user.name,
      user.city,
      '',
      '',
      new Date().toISOString(),
    );
  db.prepare('INSERT INTO profiles (user_id,avatar_url) VALUES (?,?)').run(
    host.id,
    '/api/media/example',
  );
  assert.equal(profiles.profile(host.id, viewer).active, true);
  saveSettings(db, host.id, {
    profilePicture: false,
    lastSeen: false,
    active: false,
  });
  const hidden = profiles.profile(host.id, viewer);
  assert.equal(hidden.avatarUrl, null);
  assert.equal(hidden.lastSeen, null);
  assert.equal(hidden.active, false);
  assert.equal(profiles.profile(host.id, host).avatarUrl, '/api/media/example');
  const removedTrip = community.publish(
    {
      title: 'Private custom itinerary',
      description: 'Personal contact information that should be removed.',
      organizer: host.name,
      origin: 'Seattle',
      location: 'Portland',
      startDate: '2099-01-01',
    },
    host,
  );
  const photoId = randomUUID();
  db.prepare('INSERT INTO photos (id, user_id, data) VALUES (?, ?, ?)').run(
    photoId,
    host.id,
    Buffer.from('test image bytes'),
  );
  db.prepare("UPDATE user_roles SET role = 'moderator' WHERE user_id = ?").run(
    host.id,
  );
  auth.deleteAccount(host);
  assert.equal(
    db.prepare('SELECT 1 FROM photos WHERE id = ?').get(photoId),
    undefined,
  );
  assert.equal(
    db.prepare('SELECT 1 FROM user_roles WHERE user_id = ?').get(host.id),
    undefined,
  );
  assert.equal(
    db.prepare('SELECT 1 FROM profiles WHERE user_id = ?').get(host.id),
    undefined,
  );
  const removed = db
    .prepare('SELECT details, cancellation FROM trips WHERE id = ?')
    .get(removedTrip.id);
  assert.equal(removed?.cancellation, 'Plan no longer available.');
  assert.ok(!String(removed?.details).includes('Personal contact information'));
  const anonymous = db
    .prepare('SELECT name,email,city FROM users WHERE id = ?')
    .get(host.id) as { name: string; email: string; city: string };
  assert.equal(anonymous.name, 'Deleted traveler');
  assert.equal(anonymous.city, '');
  const restarted = new AuthService(db);
  await restarted.initialize();
  assert.equal(
    db.prepare('SELECT 1 FROM earth_auth_user WHERE id = ?').get(host.id),
    undefined,
  );
  db.close();
});

test('Peers mode filters both feeds, combines with Vixen mode, and can be turned off', () => {
  const db = new DatabaseSync(':memory:');
  const trips = new TripsService(db);
  const auth = new AuthService(db);
  const profiles = new ProfilesService(db, trips, auth);
  const quickies = new QuickiesService(db);
  const community = new CommunityService(db, trips, auth, profiles, quickies);
  const individual = { id: 'individual', name: 'Maya', city: 'Mumbai' };
  const business = { id: 'business', name: 'Travel Studio', city: 'Mumbai' };
  const viewer = { id: 'viewer', name: 'Priya', city: 'Mumbai' };
  for (const user of [individual, business, viewer]) {
    db.prepare(
      'INSERT INTO users (id,email,name,city,password_hash,salt) VALUES (?,?,?,?,?,?)',
    ).run(user.id, `${user.id}@example.com`, user.name, user.city, '', '');
    saveSettings(db, user.id, { gender: 'woman' });
  }
  db.prepare("UPDATE users SET publisher_type = 'business' WHERE id = ?").run(
    business.id,
  );
  const individualTrips: string[] = [];
  const individualQuickies: string[] = [];
  for (const host of [individual, business]) {
    for (const womenOnly of [true, false]) {
      const trip = community.publish(
        {
          title: 'Explore the coast',
          origin: 'Mumbai',
          location: 'Goa',
          organizer: host.name,
          startDate: womenOnly ? '2099-01-01' : '2099-01-02',
          womenOnly,
        },
        host,
      );
      const quickie = quickies.create(
        {
          title: 'Coffee together',
          description: 'Explore the local coffee scene together.',
          city: 'Goa',
          tags: ['Cafe Hopping'],
          womenOnly,
        },
        host,
      );
      if (host === individual) {
        individualTrips.push(trip.id);
        individualQuickies.push(quickie.id);
      }
    }
  }
  assert.equal(community.browse({}, viewer).length, 4);
  assert.equal(quickies.list(undefined, viewer).length, 4);
  saveSettings(db, viewer.id, { peersMode: true });
  assert.deepEqual(
    new Set(community.browse({}, viewer).map((t) => t.id)),
    new Set(individualTrips),
  );
  assert.deepEqual(
    new Set(quickies.list(undefined, viewer).map((q) => q.id)),
    new Set(individualQuickies),
  );
  approvePrivateVerification(db, viewer.id);
  saveSettings(db, viewer.id, { vixenMode: true });
  assert.deepEqual(
    community.browse({}, viewer).map((t) => t.id),
    [individualTrips[0]],
  );
  assert.deepEqual(
    quickies.list(undefined, viewer).map((q) => q.id),
    [individualQuickies[0]],
  );
  saveSettings(db, viewer.id, { peersMode: false, vixenMode: false });
  assert.equal(community.browse({}, viewer).length, 4);
  assert.equal(quickies.list(undefined, viewer).length, 4);
  db.close();
});

test('Location privacy hides personal city and distance while preserving activity destinations', async () => {
  const db = new DatabaseSync(':memory:');
  const trips = new TripsService(db);
  const auth = new AuthService(db);
  const profiles = new ProfilesService(db, trips, auth);
  const quickies = new QuickiesService(db);
  const community = new CommunityService(db, trips, auth, profiles, quickies);
  const host = { id: 'host', name: 'Maya', city: 'Mumbai' };
  const viewer = { id: 'viewer', name: 'Priya', city: 'Mumbai' };
  for (const user of [host, viewer])
    db.prepare(
      'INSERT INTO users (id,email,name,city,password_hash,salt) VALUES (?,?,?,?,?,?)',
    ).run(user.id, `${user.id}@example.com`, user.name, user.city, '', '');
  const trip = community.publish(
    {
      title: 'Explore the coast',
      origin: 'Mumbai',
      location: 'Goa',
      organizer: host.name,
      startDate: '2099-01-01',
    },
    host,
  );
  const quickie = quickies.create(
    {
      title: 'Coffee together',
      description: 'Explore the local coffee scene together.',
      city: 'Goa',
      tags: ['Cafe Hopping'],
      groupSize: 4,
    },
    host,
  );
  await community.saveLocation(host, { latitude: 19, longitude: 73 });
  assert.equal(profiles.profile(host.id, viewer).city, 'Mumbai');
  saveSettings(db, host.id, { location: false });
  assert.equal(profiles.profile(host.id, viewer).city, '');
  assert.equal(profiles.profile(host.id, host).city, 'Mumbai');
  assert.equal(community.browse({}, viewer)[0]?.publisher?.city, '');
  assert.equal(community.browse({}, viewer)[0]?.location, 'Goa');
  assert.equal(community.nearbyByCity('Mumbai', viewer).nearby, false);
  const thread = community.startThread(trip.id, viewer, 'Hello!');
  assert.equal(
    (
      community.conversation(thread.threadId, viewer).otherUser as {
        city: string;
      }
    ).city,
    '',
  );
  const quickieThread = quickies.contact(quickie.id, viewer, 'Hello!');
  assert.equal(
    (
      quickies.conversation(quickieThread.id, viewer).otherUser as {
        city: string;
      }
    ).city,
    '',
  );
  assert.equal(quickies.list()[0]?.city, 'Goa');
  quickies.decide(quickieThread.id, host, 'accepted');
  saveSettings(db, viewer.id, { location: false });
  assert.equal(
    (quickies.members(quickie.id).members[0] as { city: string }).city,
    '',
  );
  saveSettings(db, host.id, { location: true });
  assert.equal(profiles.profile(host.id, viewer).city, 'Mumbai');
  db.close();
});

test('validated settings patches preserve unrelated preferences when toggling Peers mode', async () => {
  const db = new DatabaseSync(':memory:');
  new AuthService(db);
  const id = 'viewer';
  db.prepare(
    'INSERT INTO users (id,email,name,city,password_hash,salt) VALUES (?,?,?,?,?,?)',
  ).run(id, 'viewer@example.com', 'Priya', 'Mumbai', '', '');
  approvePrivateVerification(db, id);
  saveSettings(db, id, {
    gender: 'woman',
    vixenMode: true,
    location: false,
    country: 'India',
  });
  const before = settings(db, id);
  try {
    for (const peersMode of [true, false]) {
      const patch = await validate(SettingsDto).transform(
        { peersMode, location: null, country: null },
        { type: 'body', metatype: SettingsDto },
      );
      const expected = { ...before, peersMode };
      assert.deepEqual(saveSettings(db, id, patch), expected);
      assert.deepEqual(settings(db, id), expected);
    }
  } finally {
    db.close();
  }
});

test('legacy moderator migration preserves production role boundaries and supports revocation', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL);
      CREATE TABLE suspended_accounts (user_id TEXT PRIMARY KEY);
      CREATE TABLE verification_reviewers (user_id TEXT PRIMARY KEY);
      INSERT INTO users VALUES ('former-reviewer', 'local@example.test'), ('configured', 'operator@example.test');
      INSERT INTO verification_reviewers VALUES ('former-reviewer');
    `);
    ensureUserRoles(db);
    migrateModeratorRoles(db, ['configured'], false);
    assert.equal(hasModeratorRole(db, 'configured'), true);
    assert.equal(hasModeratorRole(db, 'former-reviewer'), false);
    db.prepare(
      "UPDATE user_roles SET role = 'business' WHERE user_id = 'configured'",
    ).run();
    migrateModeratorRoles(db, ['configured'], false);
    assert.equal(hasModeratorRole(db, 'configured'), false);
    db.prepare(
      "INSERT INTO users VALUES ('new-user', 'new@example.test')",
    ).run();
    assert.equal(
      db.prepare("SELECT role FROM user_roles WHERE user_id = 'new-user'").get()
        ?.role,
      'standard',
    );
  } finally {
    db.close();
  }
});
