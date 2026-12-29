import 'reflect-metadata';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { QuickiesService } from '../src/community/quickies.service';
import { saveSettings } from '../src/community/settings';

test('Quickies persist fields, deduplicate views and contacts, and keep publisher inquiries private', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, city TEXT); INSERT INTO users VALUES ('host','Cafe Earth','Oakland'), ('guest','Sam','Oakland'), ('other','Lee','Oakland');",
  );
  db.exec(
    "ALTER TABLE users ADD COLUMN publisher_type TEXT NOT NULL DEFAULT 'individual'",
  );
  db.exec('CREATE TABLE profiles (user_id TEXT PRIMARY KEY, avatar_url TEXT)');
  const service = new QuickiesService(db);
  const host = { id: 'host', name: 'Cafe Earth', city: 'Oakland' };
  const guest = { id: 'guest', name: 'Sam', city: 'Oakland' };
  const other = { id: 'other', name: 'Lee', city: 'Oakland' };
  const activity = service.create(
    {
      title: 'Sip and dine',
      description: 'Join us at Cafe Earth for coffee and dinner.',
      date: '2098-12-05',
      type: 'Cafe Hopping',
      price: 'USD 15',
      groupSize: 6,
      city: 'Oakland',
    },
    host,
  );
  assert.equal(activity.time, null);
  assert.equal(activity.groupSize, 6);
  assert.equal(service.list()[0]?.groupSize, 6);
  assert.equal(activity.publisherType, 'individual');
  assert.equal(activity.views, 0);
  service.detail(activity.id, host, 'host-visitor');
  service.detail(activity.id, guest, 'visitor');
  service.detail(activity.id, guest, 'visitor');
  assert.equal(service.list()[0]?.views, 1);
  const thread = service.contact(activity.id, guest, 'What is on the menu?');
  assert.equal(
    service.contact(activity.id, guest, 'Can I bring a friend?').id,
    thread.id,
  );
  const publicActivity = service.list()[0]!;
  assert.equal(publicActivity.contacts, 1);
  assert.equal('members' in publicActivity, false);
  assert.equal('travelers' in publicActivity, false);
  assert.equal(JSON.stringify(publicActivity).includes('Sam'), false);
  assert.equal(service.inbox(host)[0]?.unread, 1);
  const activityTime = '2026-11-20T08:00:00.000Z';
  db.prepare('UPDATE users SET last_active_at = ?').run(activityTime);
  saveSettings(db, host.id, { lastSeen: false });
  const conversation = service.conversation(thread.id, host);
  assert.equal(conversation.otherUser.lastSeen, activityTime);
  assert.equal(service.conversation(thread.id, guest).otherUser.lastSeen, null);
  db.prepare('UPDATE users SET last_active_at = ? WHERE id = ?').run(
    new Date().toISOString(),
    host.id,
  );
  assert.equal(service.conversation(thread.id, guest).otherUser.active, true);
  assert.deepEqual(service.inbox(guest)[0]?.otherPresence, {
    active: true,
    lastSeen: null,
  });
  saveSettings(db, host.id, { active: false });
  const privatePresence = service.conversation(thread.id, guest).otherUser;
  assert.equal(privatePresence.active, false);
  assert.equal(privatePresence.lastSeen, null);
  assert.deepEqual(service.inbox(guest)[0]?.otherPresence, {
    active: false,
    lastSeen: null,
  });
  assert.equal(conversation.messages.length, 1);
  assert.equal('request' in conversation, false);
  assert.equal('messageRequest' in conversation, false);
  assert.equal(service.inbox(host)[0]?.unread, 0);
  service.send(thread.id, host, 'Of course!');
  assert.equal(service.conversation(thread.id, guest).messages.length, 2);
  const original = service.conversation(thread.id, host).messages[0]!;
  service.changeMessage(thread.id, host, original.id, {
    action: 'react',
    reaction: '👍',
  });
  assert.deepEqual(
    service.conversation(thread.id, guest).messages[0]?.reactions,
    [{ emoji: '👍', mine: 0 }],
  );
  service.send(thread.id, host, 'Here is a reply.', original.id);
  assert.equal(
    service.conversation(thread.id, guest).messages.at(-1)?.reply?.text,
    original.text,
  );
  assert.throws(() =>
    service.changeMessage(thread.id, host, original.id, { action: 'unsend' }),
  );
  assert.throws(() =>
    service.changeMessage(thread.id, other, original.id, {
      action: 'delete-for-you',
    }),
  );
  service.changeMessage(thread.id, host, original.id, {
    action: 'delete-for-you',
  });
  assert.equal(
    service
      .conversation(thread.id, host)
      .messages.some(({ id }) => id === original.id),
    false,
  );
  assert.equal(
    service
      .conversation(thread.id, guest)
      .messages.some(({ id }) => id === original.id),
    true,
  );
  assert.throws(() =>
    service.changeMessage(thread.id, guest, original.id, { action: 'unsend' }),
  );
  service.send(thread.id, guest, 'A message to unsend.');
  const removable = service.conversation(thread.id, guest).messages.at(-1)!;
  service.send(thread.id, host, 'Reply to a removable message.', removable.id);
  service.changeMessage(thread.id, guest, removable.id, { action: 'unsend' });
  const remaining = service.conversation(thread.id, guest).messages;
  assert.equal(
    remaining.some(({ id }) => id === removable.id),
    false,
  );
  assert.equal(remaining.at(-1)?.reply?.text, null);
  assert.throws(() => service.conversation(thread.id, other));
  assert.throws(() => service.send(thread.id, other, 'Private message'));
  assert.throws(() => service.contact(activity.id, host, 'Self contact'));
  assert.throws(() =>
    service.create(
      {
        title: 'Invalid date',
        description: 'An impossible date for an activity.',
        date: '2026-02-30',
        type: 'Art',
        city: 'Oakland',
      },
      host,
    ),
  );
  db.close();
});

test('city filtering uses the activity city and migration preserves existing activities', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, city TEXT); INSERT INTO users VALUES ('host','Alex','London'); CREATE TABLE quickies (id TEXT PRIMARY KEY, title TEXT, description TEXT, date TEXT, type TEXT, time TEXT, price TEXT, publisher_id TEXT, publisher_type TEXT); INSERT INTO quickies VALUES ('old','Old plan','Existing plan','2098-12-05','Art',NULL,NULL,'host','individual');",
  );
  db.exec(
    "ALTER TABLE users ADD COLUMN publisher_type TEXT NOT NULL DEFAULT 'individual'",
  );
  db.exec('CREATE TABLE profiles (user_id TEXT PRIMARY KEY, avatar_url TEXT)');
  const service = new QuickiesService(db);
  assert.equal(service.list('London')[0]?.id, 'old');
  assert.equal(service.list('London')[0]?.groupSize, null);
  const activity = service.create(
    {
      title: 'Coffee in Lisbon',
      description: 'A coffee meetup while visiting Lisbon.',
      city: 'Lisbon',
      date: '2098-12-06',
      type: 'Cafe Hopping',
    },
    { id: 'host', name: 'Alex', city: 'London' },
  );
  assert.equal(activity.city, 'Lisbon');
  assert.equal(service.list(' london ').length, 1);
  assert.equal(service.list('lisbon')[0]?.id, activity.id);
  assert.equal(service.list('Mumbai').length, 0);
  assert.equal(service.list('All').length, 2);
  assert.equal(service.list(' all ').length, 2);
  assert.equal(service.list('Lisbon')[0]?.city, 'Lisbon');
  new QuickiesService(db);
  assert.equal(service.list().length, 2);
  db.close();
});

test('publishing reads the current profile type and permits unspecified date, time and price', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, city TEXT, publisher_type TEXT NOT NULL DEFAULT 'individual'); INSERT INTO users (id,name,city) VALUES ('host','Alex','London');",
  );
  db.exec('CREATE TABLE profiles (user_id TEXT PRIMARY KEY, avatar_url TEXT)');
  const service = new QuickiesService(db);
  const host = { id: 'host', name: 'Outdated name', city: 'London' };
  const input = {
    city: 'Lisbon',
    title: 'Flexible coffee',
    description: 'Get together for a relaxed coffee.',
    type: 'Cafe Hopping',
  };
  const individual = service.create(input, host);
  assert.equal(individual.publisherType, 'individual');
  assert.equal(individual.date, null);
  assert.throws(
    () => service.create({ ...input, date: '2001-01-01' }, host),
    /upcoming/,
  );
  db.exec("INSERT INTO users(id,name,city) VALUES ('guest','Sam','London')");
  const guest = { id: 'guest', name: 'Sam', city: 'London' };
  const thread = service.contact(individual.id, guest, 'Hi there');
  service.decide(thread.id, host, 'accepted');
  assert.equal(service.joinedPlans(guest)[0]?.id, individual.id);
  assert.equal(service.sharedPlans(guest, host.id)[0]?.id, individual.id);
  for (let i = 0; i < 205; i++) service.send(thread.id, host, 'History ' + i);
  const first = service.conversation(thread.id, guest, true);
  assert.equal(first.messages.length, 200);
  assert.equal(service.inbox(guest)[0]?.unread, 7);
  const older = service.conversation(
    thread.id,
    guest,
    true,
    first.history[0]!.before,
  );
  assert.equal(older.messages.filter((m) => m.senderId === host.id).length, 7);
  assert.equal(service.inbox(guest)[0]?.unread, 0);
  db.prepare('UPDATE quickies SET date=? WHERE id=?').run(
    '2001-01-01',
    individual.id,
  );
  assert.equal(service.list().length, 0);
  assert.equal(service.joinedPlans(guest).length, 0);
  db.prepare('UPDATE quickies SET date=? WHERE id=?').run('', individual.id);

  assert.equal(individual.time, null);
  assert.equal(individual.price, null);
  assert.equal(individual.groupSize, null);
  assert.equal((individual.publisher as { name: string }).name, 'Alex');
  db.prepare("UPDATE users SET publisher_type = 'business' WHERE id = ?").run(
    host.id,
  );
  const business = service.create(input, host);
  assert.equal(business.publisherType, 'business');
  assert.equal(
    service.list().find((item) => item.id === individual.id)?.publisherType,
    'individual',
  );
  db.close();
});

test('activity tags persist, preserve legacy categories, and reject invalid selections', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, city TEXT, publisher_type TEXT NOT NULL DEFAULT 'individual'); INSERT INTO users (id,name,city) VALUES ('host','Alex','London');",
  );
  db.exec('CREATE TABLE profiles (user_id TEXT PRIMARY KEY, avatar_url TEXT)');
  const service = new QuickiesService(db);
  const host = { id: 'host', name: 'Alex', city: 'London' };
  const input = {
    city: 'London',
    title: 'Creative afternoon',
    description: 'Meet for coffee, art, and live music.',
  };
  const activity = service.create(
    { ...input, tags: ['Cafe Hopping', 'Art', 'Music'] },
    host,
  );
  assert.deepEqual(service.list()[0]?.tags, ['Cafe Hopping', 'Art', 'Music']);
  assert.equal(activity.type, 'Cafe Hopping');
  assert.deepEqual(service.create({ ...input, type: 'Movies' }, host).tags, [
    'Movies',
  ]);
  for (const tags of [
    [],
    ['Art', 'Art'],
    ['Unknown'],
    ['Art', 'Music', 'Movies', 'Party'],
  ]) {
    assert.throws(() => service.create({ ...input, tags }, host));
  }
  assert.throws(() => service.create(input, host));
  new QuickiesService(db);
  assert.deepEqual(
    service.list().find((item) => item.id === activity.id)?.tags,
    activity.tags,
  );
  db.close();
});

test('Quickie publisher ratings reflect their profile reviews', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, city TEXT, publisher_type TEXT); INSERT INTO users VALUES ('host', 'Alex', 'London', 'individual'); CREATE TABLE profile_reviews (subject_id TEXT, rating INTEGER); INSERT INTO profile_reviews VALUES ('host', 4), ('host', 5), ('other', 1);",
  );
  db.exec('CREATE TABLE profiles (user_id TEXT PRIMARY KEY, avatar_url TEXT)');
  const service = new QuickiesService(db);
  const host = { id: 'host', name: 'Alex', city: 'London' };
  const activity = service.create(
    {
      title: 'Art afternoon',
      description: 'Visit a gallery together.',
      city: 'London',
      type: 'Art',
    },
    host,
  );
  assert.equal(activity.publisher.reviewCount, 2);
  assert.equal(activity.publisher.averageRating, 4.5);
  db.exec("DELETE FROM profile_reviews WHERE subject_id = 'host'");
  const refreshed = service.list()[0]!;
  assert.equal(refreshed.publisher.reviewCount, 0);
  assert.equal(refreshed.publisher.averageRating, null);
  db.close();
});

test('individual Quickie groups list joined profiles, enforce capacity and exclude business events', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(
    "CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, city TEXT, publisher_type TEXT); INSERT INTO users VALUES ('host', 'Alex', 'London', 'individual'), ('guest', 'Sam', 'London', 'individual'), ('other', 'Lee', 'London', 'individual'), ('late', 'Jo', 'London', 'individual');",
  );
  db.exec('CREATE TABLE profiles (user_id TEXT PRIMARY KEY, avatar_url TEXT)');
  const service = new QuickiesService(db);
  const host = { id: 'host', name: 'Alex', city: 'London' };
  const guest = { id: 'guest', name: 'Sam', city: 'London' };
  const other = { id: 'other', name: 'Lee', city: 'London' };
  const late = { id: 'late', name: 'Jo', city: 'London' };
  const input = {
    title: 'Gallery visit',
    description: 'Enjoy the gallery together.',
    city: 'London',
    type: 'Art',
    groupSize: 2,
  };
  const plan = service.create(input, host);
  const thread = service.contact(plan.id, guest, 'Can I come along?');
  assert.equal(service.members(plan.id).members.length, 0);
  assert.equal(service.membership(plan.id, guest, true).participants, 1);
  const waiting = service.membership(plan.id, other, true);
  service.decide(thread.id, host, 'accepted');
  assert.equal(service.membership(plan.id, guest, true).participants, 2);
  assert.deepEqual(
    service.members(plan.id).members.map((member) => ({ ...member })),
    [{ id: 'guest', name: 'Sam', city: 'London', avatarUrl: null, seats: 1 }],
  );
  const full = service.detail(plan.id, guest, 'guest');
  assert.equal(full.joined, true);
  assert.equal(full.isFull, true);
  assert.throws(() => service.membership(plan.id, late, true), /full/);
  assert.throws(() => service.contact(plan.id, late, 'Can I come?'), /full/);
  assert.throws(
    () => service.decide(waiting.threadId!, host, 'accepted'),
    /full/,
  );
  assert.equal(service.membership(plan.id, guest, false).participants, 1);
  assert.equal(service.detail(plan.id, late, 'late').isFull, false);
  service.decide(
    waiting.threadId!,
    host,
    'declined',
    'The dates did not work out.',
  );
  assert.throws(() => service.membership(plan.id, other, true), /rejected/);
  assert.throws(
    () => service.contact(plan.id, other, 'Trying again'),
    /rejected/,
  );
  assert.equal(
    service.membership(plan.id, late, true).requestStatus,
    'pending',
  );
  assert.equal(service.members(plan.id).members.length, 0);
  assert.throws(() => service.membership(plan.id, host, false), /host/);
  db.exec("UPDATE users SET publisher_type = 'business' WHERE id = 'host'");
  const event = service.create(input, host);
  assert.equal(event.participants, null);
  assert.throws(() => service.members(event.id), /public group/);
  assert.throws(() => service.membership(event.id, guest, true), /individual/);
  for (const traveler of [guest, other]) {
    const request = service.contact(event.id, traveler, 'Can I come?');
    service.decide(request.id, host, 'accepted');
  }
  assert.equal(service.detail(event.id, late, 'late').isFull, true);
  assert.throws(() => service.contact(event.id, late, 'Can I come?'), /full/);
  db.close();
});
