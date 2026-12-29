import { registerAccount } from './auth-helpers';
import { MessagingKeys } from '../src/community/message-encryption';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import sharp from 'sharp';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { TRIPS_DATABASE } from '../src/trips/trips.service';

const db = new DatabaseSync(':memory:');
const headers = { 'X-Earth-Client': 'web' };
let app: INestApplication;
let host: ReturnType<typeof request.agent>,
  traveler: ReturnType<typeof request.agent>,
  outsider: ReturnType<typeof request.agent>;
let hostId: string,
  travelerId: string,
  outsiderId: string,
  photo: string,
  directId: string,
  tripId: string;
const profile = {
  bio: 'Slow mornings, local food, and hikes with good company.',
  interests: ['Hiking', 'Art & museums', 'Coffee', 'Wildlife', 'Slow travel'],
  avatarUrl: null as string | null,
  coverUrl: null as string | null,
};
before(async () => {
  db.exec(`CREATE TABLE hidden_chats (
    user_id TEXT NOT NULL REFERENCES users(id),
    thread_id TEXT NOT NULL,
    hidden_at TEXT NOT NULL,
    PRIMARY KEY (user_id, thread_id)
  )`);
  const module = await Test.createTestingModule({ imports: [AppModule] })
    // Legacy fixtures exercise existing conversation behavior with readable messages.
    .overrideProvider(MessagingKeys)
    .useValue({ requireEncrypted: () => {} })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  app = module.createNestApplication();
  configureApp(app);
  await app.init();
  host = request.agent(app.getHttpServer());
  traveler = request.agent(app.getHttpServer());
  outsider = request.agent(app.getHttpServer());
  const ids: string[] = [];
  for (const [agent, name] of [
    [host, 'Alex'],
    [traveler, 'Sam'],
    [outsider, 'Lee'],
  ] as const) {
    const response = await registerAccount(
      agent,
      {
        name,
        city: 'San Francisco',
        email: `${name}@profile.test`,
        password: 'profile-preview-1234',
      },
      headers,
    ).expect(201);
    ids.push(response.body.id);
  }
  [hostId, travelerId, outsiderId] = ids as [string, string, string];
});
after(async () => {
  await app?.close();
});

test('public profiles show only public fields and honest empty stats', async () => {
  const response = await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}`)
    .expect(200);
  assert.equal(response.body.name, 'Alex');
  assert.equal(response.body.age, null);
  assert.ok(Number.isFinite(Date.parse(response.body.joinedAt)));
  assert.equal(response.body.gender, null);
  assert.equal(response.body.bio, '');
  assert.deepEqual(response.body.interests, []);
  assert.equal(response.body.completedCount, 0);
  assert.equal(response.body.reviewCount, 0);
  assert.equal(response.body.averageRating, null);
  for (const privateField of [
    'email',
    'password_hash',
    'salt',
    'latitude',
    'longitude',
  ])
    assert.equal(response.body[privateField], undefined);
  await request(app.getHttpServer())
    .get(`/api/profiles/${randomUUID()}`)
    .expect(404);
});

test('travelers can report another profile without starting a chat', async () => {
  const reason = 'This profile is impersonating another traveler.';
  await request(app.getHttpServer())
    .post(`/api/profiles/${hostId}/report`)
    .set(headers)
    .send({ text: reason })
    .expect(401);
  await traveler
    .post(`/api/profiles/${travelerId}/report`)
    .set(headers)
    .send({ text: reason })
    .expect(400);
  await traveler
    .post(`/api/profiles/${hostId}/report`)
    .set(headers)
    .send({ text: reason })
    .expect(201);
  assert.equal(
    db
      .prepare(
        'SELECT reason FROM profile_reports WHERE reporter_id = ? AND subject_id = ?',
      )
      .get(travelerId, hostId)?.reason,
    reason,
  );
  assert.equal(
    (await traveler.get(`/api/profiles/${hostId}`).expect(200)).body
      .messageContact,
    null,
  );
});

test('only owners can edit a profile, with at most five unique curated interests', async () => {
  await request(app.getHttpServer())
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send(profile)
    .expect(401);
  await traveler
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send(profile)
    .expect(403);
  const updated = await host
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send(profile)
    .expect(201);
  assert.deepEqual(updated.body.interests, profile.interests);
  assert.equal(updated.body.isSelf, true);
  for (const interests of [
    [...profile.interests, 'Photography'],
    ['Coffee', 'Coffee'],
    ['Unknown category'],
  ])
    await host
      .post(`/api/profiles/${hostId}`)
      .set(headers)
      .send({ ...profile, interests })
      .expect(400);
  await host
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send({ ...profile, email: 'not-editable@example.com' })
    .expect(400);
  const changed = await host
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send({ ...profile, interests: ['Beaches', 'Street food'] })
    .expect(201);
  assert.deepEqual(changed.body.interests, ['Beaches', 'Street food']);
});

test('profile and optional cover photos must belong to the editor and can be removed', async () => {
  const buffer = await sharp({
    create: { width: 24, height: 24, channels: 3, background: '#245443' },
  })
    .png()
    .toBuffer();
  photo = (
    await host
      .post('/api/photos')
      .set(headers)
      .attach('photo', buffer, 'avatar.png')
      .expect(201)
  ).body.url;
  const updated = await host
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send({ ...profile, avatarUrl: photo, coverUrl: photo })
    .expect(201);
  assert.equal(updated.body.avatarUrl, photo);
  assert.equal(updated.body.coverUrl, photo);
  await traveler
    .post(`/api/profiles/${travelerId}`)
    .set(headers)
    .send({ ...profile, avatarUrl: photo })
    .expect(400);
  await host
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send({ ...profile, avatarUrl: 'https://untrusted.example/photo.png' })
    .expect(400);
  const cleared = await host
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send(profile)
    .expect(201);
  assert.equal(cleared.body.coverUrl, null);
  assert.equal(cleared.body.avatarUrl, null);
});

test('photo verification compares faces and only verifies the current avatar', async () => {
  const endpoint = `/api/profiles/${hostId}/verify-photo`;
  const portrait = (number: number) =>
    resolve(__dirname, `../images/demo/portrait-${number}.webp`);
  const matching = await sharp(portrait(1))
    .flop()
    .resize(400)
    .jpeg()
    .toBuffer();
  const different = await sharp(portrait(2)).resize(400).jpeg().toBuffer();

  await request(app.getHttpServer())
    .post(endpoint)
    .set(headers)
    .attach('photo', matching, 'selfie.jpg')
    .expect(401);
  await traveler
    .post(endpoint)
    .set(headers)
    .attach('photo', matching, 'selfie.jpg')
    .expect(403);
  await host
    .post(endpoint)
    .set(headers)
    .attach('photo', matching, 'selfie.jpg')
    .expect(400);

  const uploaded = await host
    .post('/api/photos')
    .set(headers)
    .attach('photo', portrait(1))
    .expect(201);
  const avatarUrl = uploaded.body.url as string;
  const save = (url: string | null, bio = profile.bio) =>
    host
      .post(`/api/profiles/${hostId}`)
      .set(headers)
      .send({ ...profile, bio, avatarUrl: url })
      .expect(201);
  assert.equal((await save(avatarUrl)).body.avatarVerified, false);
  const photoCount = db
    .prepare('SELECT count(*) AS count FROM photos')
    .get()?.count;

  await host
    .post(endpoint)
    .set(headers)
    .attach('photo', different, 'selfie.jpg')
    .expect(422);
  const verified = await host
    .post(endpoint)
    .set(headers)
    .attach('photo', matching, 'selfie.jpg')
    .expect(201);
  assert.deepEqual(verified.body, { avatarUrl, avatarVerified: true });
  assert.equal(
    db.prepare('SELECT count(*) AS count FROM photos').get()?.count,
    photoCount,
  );
  const publicProfile = await traveler
    .get(`/api/profiles/${hostId}`)
    .expect(200);
  assert.equal(publicProfile.body.avatarVerified, true);
  assert.equal(publicProfile.body.identityVerified, false);
  assert.equal(
    (await save(avatarUrl, 'Updated bio')).body.avatarVerified,
    true,
  );
  assert.equal((await save(photo)).body.avatarVerified, false);
  assert.equal((await save(avatarUrl)).body.avatarVerified, false);
  await save(null);
});

test('only admins can review private selfies and every decision discards the photo', async () => {
  db.prepare("UPDATE user_roles SET role = 'moderator' WHERE user_id = ?").run(
    hostId,
  );
  const path = '/api/verification-requests';
  const selfie = await sharp(
    resolve(__dirname, '../images/demo/portrait-4.webp'),
  )
    .jpeg()
    .toBuffer();

  await request(app.getHttpServer())
    .post(path)
    .set(headers)
    .attach('photo', selfie, 'selfie.jpg')
    .expect(401);
  const submit = () =>
    outsider.post(path).set(headers).attach('photo', selfie, 'selfie.jpg');
  await submit().expect(201);
  await submit().expect(409);

  assert.deepEqual((await traveler.get(path).expect(200)).body, {
    isModerator: false,
    requests: [],
  });
  const inbox = await host.get(path).expect(200);
  assert.equal(inbox.body.isModerator, true);
  const [pending] = inbox.body.requests;
  assert.equal(pending.userId, outsiderId);
  assert.equal(pending.photo, undefined);
  await traveler.get(`${path}/${pending.id}/photo`).expect(403);
  await traveler
    .post(`${path}/${pending.id}/accepted`)
    .set(headers)
    .send({})
    .expect(403);
  await host
    .get(`${path}/${pending.id}/photo`)
    .expect('Cache-Control', 'private, no-store')
    .expect(200);
  await host
    .post(`${path}/${pending.id}/rejected`)
    .set(headers)
    .send({})
    .expect(400);
  const reason = 'Please submit a well-lit selfie with your face visible.';
  await host
    .post(`${path}/${pending.id}/rejected`)
    .set(headers)
    .send({ reason })
    .expect(201);
  await host.get(`${path}/${pending.id}/photo`).expect(404);
  assert.equal(
    db
      .prepare('SELECT photo FROM private_verifications WHERE id = ?')
      .get(pending.id)?.photo,
    null,
  );

  await submit().expect(201);
  const retried = (await host.get(path).expect(200)).body.requests[0];
  assert.notEqual(retried.id, pending.id);
  await host
    .post(`${path}/${pending.id}/accepted`)
    .set(headers)
    .send({})
    .expect(404);
  await host
    .post(`${path}/${retried.id}/accepted`)
    .set(headers)
    .send({})
    .expect(201);
  await host.get(`${path}/${retried.id}/photo`).expect(404);
  assert.deepEqual((await host.get(path).expect(200)).body.requests, []);
  const teamEarthPath = '/api/messages/team-earth';
  await traveler.get(teamEarthPath).expect(404);
  const inboxWithUpdates = await outsider
    .get('/api/messages?grouped=true')
    .expect(200);
  const teamEarth = inboxWithUpdates.body.find(({ id }) => id === 'team-earth');
  assert.equal(teamEarth.otherName, 'Team Earth');
  assert.equal(teamEarth.teamEarth, true);
  assert.equal(teamEarth.unread, 2);
  const updates = await outsider.get(teamEarthPath).expect(200);
  assert.equal(updates.body.readOnly, true);
  assert.equal(updates.body.canReply, false);
  assert.equal(updates.body.messages.length, 2);
  assert.ok(updates.body.messages[0].text.includes(reason));
  assert.match(updates.body.messages[1].text, /was approved/);
  assert.ok(
    updates.body.messages.every(
      ({ senderName }) => senderName === 'Team Earth',
    ),
  );
  const readInbox = await outsider
    .get('/api/messages?grouped=true')
    .expect(200);
  assert.equal(readInbox.body.find(({ id }) => id === 'team-earth').unread, 0);
  await outsider
    .post(teamEarthPath)
    .set(headers)
    .send({ text: 'Reply' })
    .expect(400);
  const publicProfile = await traveler
    .get(`/api/profiles/${outsiderId}`)
    .expect(200);
  assert.equal(publicProfile.body.privateVerified, true);
  assert.equal(publicProfile.body.privateVerificationStatus, null);
  assert.equal(publicProfile.body.avatarVerified, false);
  assert.equal(publicProfile.body.avatarUrl, null);
  const self = await outsider.get(`/api/profiles/${outsiderId}`).expect(200);
  assert.equal(self.body.privateVerificationStatus, 'accepted');
  assert.equal(
    db
      .prepare('SELECT photo FROM private_verifications WHERE id = ?')
      .get(retried.id)?.photo,
    null,
  );
});

test('profile contact requires an activity and the publisher approves one-to-one chat', async () => {
  const path = `/api/profiles/${hostId}/message-request`;
  await request(app.getHttpServer())
    .post(path)
    .set(headers)
    .send({})
    .expect(401);
  await host.post(path).set(headers).send({}).expect(403);
  await traveler.post(path).set(headers).send({ text: 'Hello!' }).expect(403);

  await host
    .post('/api/quickies')
    .set(headers)
    .send({
      title: 'One-to-one walk',
      description: 'Meet for a walk through the neighborhood.',
      city: 'San Francisco',
      tags: ['Cafe Hopping'],
    })
    .expect(201);
  assert.ok(
    (await traveler.get(`/api/profiles/${hostId}`)).body.messageContact
      .activityId,
  );
  const sent = await traveler
    .post(path)
    .set(headers)
    .send({ text: 'Could I join?' })
    .expect(201);
  directId = sent.body.threadId;
  const repeat = await traveler.post(path).set(headers).send({}).expect(201);
  assert.equal(repeat.body.threadId, directId);

  const inbox = await host.get('/api/messages').expect(200);
  assert.equal(inbox.body[0].activityRequest.status, 'pending');
  const chat = `/api/messages/${directId}`;
  const decision = `/api/activity-requests/${directId}/respond`;
  const conversation = await host.get(chat).expect(200);
  assert.equal(conversation.body.otherUser.name, 'Sam');
  assert.equal(conversation.body.messages.length, 1);
  await outsider.get(chat).expect(403);
  await traveler
    .post(chat)
    .set(headers)
    .send({ text: 'Cannot send more yet' })
    .expect(409);
  await traveler
    .post(decision)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(403);
  await outsider
    .post(decision)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(403);
  await host
    .post(decision)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  await traveler
    .post(chat)
    .set(headers)
    .send({ text: 'Thanks for accepting!' })
    .expect(201);
  await host
    .post(chat)
    .set(headers)
    .send({ text: 'Nice to meet you!' })
    .expect(201);
  assert.equal((await traveler.get(chat)).body.messages.length, 4);
  assert.equal(
    (await traveler.get(`/api/profiles/${hostId}`)).body.messageContact
      .threadId,
    directId,
  );
});

test('read receipts advance only when the recipient opens the conversation', async () => {
  await traveler
    .post(`/api/messages/${directId}`)
    .set(headers)
    .send({ text: 'Checking the read receipt.' })
    .expect(201);
  const before = await traveler.get(`/api/messages/${directId}`).expect(200);
  const sentId = before.body.messages.at(-1).id;
  assert.ok(before.body.otherLastReadMessageId < sentId);
  await host.get(`/api/messages/${directId}`).expect(200);
  const after = await traveler.get(`/api/messages/${directId}`).expect(200);
  assert.equal(after.body.otherLastReadMessageId, sentId);
});

test('chat reports require membership and deleting a chat only hides it for the caller', async () => {
  const action = (name: 'hide' | 'report') =>
    `/api/messages/${directId}/${name}`;
  await outsider.post(action('hide')).set(headers).send({}).expect(403);
  await outsider
    .post(action('report'))
    .set(headers)
    .send({ text: 'Report' })
    .expect(403);
  await host
    .post(action('report'))
    .set(headers)
    .send({ text: '   ' })
    .expect(400);
  await host
    .post(action('report'))
    .set(headers)
    .send({ text: 'A reason to review this conversation.' })
    .expect(201);
  const before = await host.get('/api/messages').expect(200);
  assert.equal(before.body[0].messageCount, 5);
  await host.post(action('hide')).set(headers).send({}).expect(201);
  const hidden = await host.get('/api/messages').expect(200);
  assert.equal(
    hidden.body.some((thread: { id: string }) => thread.id === directId),
    false,
  );
  const otherInbox = await traveler.get('/api/messages').expect(200);
  assert.equal(otherInbox.body[0].id, directId);
  await traveler
    .post(`/api/messages/${directId}`)
    .set(headers)
    .send({ text: 'A new message after deletion.' })
    .expect(201);
  const restored = await host.get('/api/messages').expect(200);
  assert.equal(restored.body[0].id, directId);
  assert.equal(restored.body[0].messageCount, 6);
  assert.equal(restored.body[0].unread, 1);
});

test('unsending the latest message does not move a read receipt backwards', async () => {
  await traveler
    .post(`/api/messages/${directId}`)
    .set(headers)
    .send({ text: 'This read message will be unsent.' })
    .expect(201);
  const sent = await traveler.get(`/api/messages/${directId}`).expect(200);
  const sentId = sent.body.messages.at(-1).id;
  await host.get(`/api/messages/${directId}`).expect(200);
  await traveler
    .post(`/api/messages/${directId}/items/${sentId}`)
    .set(headers)
    .send({ action: 'unsend' })
    .expect(201);
  await host.get(`/api/messages/${directId}`).expect(200);
  const afterUnsend = await traveler
    .get(`/api/messages/${directId}`)
    .expect(200);
  assert.equal(afterUnsend.body.otherLastReadMessageId, sentId);
});

test('declined activity requests remain closed and cannot be answered twice', async () => {
  const sent = await outsider
    .post(`/api/profiles/${hostId}/message-request`)
    .set(headers)
    .send({ text: 'Hello from another traveler.' })
    .expect(201);
  const chat = await host
    .get(`/api/messages/${sent.body.threadId}?grouped=true`)
    .expect(200);
  assert.equal(chat.body.otherUser.privateVerified, true);
  assert.equal(chat.body.otherUser.avatarVerified, false);
  const inbox = await host.get('/api/messages?grouped=true').expect(200);
  const row = inbox.body.find(({ threadIds }) =>
    threadIds?.includes(sent.body.threadId),
  );
  assert.deepEqual(row.otherVerification, {
    avatarVerified: false,
    privateVerified: true,
  });
  const path = `/api/activity-requests/${sent.body.threadId}/respond`;
  await host
    .post(path)
    .set(headers)
    .send({ status: 'declined', text: '   ' })
    .expect(400);
  await host
    .post(path)
    .set(headers)
    .send({ status: 'declined', text: 'Our plans are not a match.' })
    .expect(201);
  await outsider
    .post(`/api/messages/${sent.body.threadId}`)
    .set(headers)
    .send({ text: 'Trying to continue' })
    .expect(409);
  await host.post(path).set(headers).send({ status: 'accepted' }).expect(409);
});

test('completed trip counts and reviews require actual shared membership and an ended trip', async () => {
  const input = {
    title: 'Shared completed adventure',
    origin: 'San Francisco',
    location: 'Kyoto, Japan',
    organizer: 'Alex',
    meetingPoint: 'Kyoto Station',
    description: 'A friendly trip exploring local food and temples together.',
    itinerary: 'Day 1: Meet and explore. Day 2: Share a meal.',
    transport: 'Trains',
    languages: 'English',
    requirements: '',
    startDate: '2099-11-10',
    endDate: '2099-11-12',
    groupSize: 3,
    initialMembers: 1,
    style: 'Culture',
    accommodation: 'Hotel',
    photos: [],
  };
  const created = await host
    .post('/api/trips')
    .set(headers)
    .send(input)
    .expect(201);
  tripId = created.body.id;
  await host
    .post(`/api/profiles/${hostId}/reviews`)
    .set(headers)
    .send({ tripId, rating: 5, text: 'A really wonderful travel companion.' })
    .expect(403);
  await outsider
    .post(`/api/profiles/${hostId}/reviews`)
    .set(headers)
    .send({ tripId, rating: 5, text: 'I did not join this travel plan.' })
    .expect(403);
  const requested = await traveler
    .post(`/api/trips/${tripId}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Would love to travel together.' })
    .expect(201);
  const travelRequest = (
    await host.get(`/api/messages/${requested.body.threadId}`)
  ).body.request;
  await host
    .post(`/api/requests/${travelRequest.id}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  await traveler
    .post(`/api/profiles/${hostId}/reviews`)
    .set(headers)
    .send({ tripId, rating: 5, text: 'Such a thoughtful travel companion.' })
    .expect(409);
  // A controlled clock fixture: only this isolated test database is moved into the past.
  db.prepare(
    "UPDATE trips SET details = json_set(details, '$.startDate', '2020-01-10', '$.endDate', '2020-01-12') WHERE id = ?",
  ).run(tripId);
  const completed = await traveler.get(`/api/profiles/${hostId}`).expect(200);
  assert.equal(completed.body.completedCount, 1);
  assert.deepEqual(
    completed.body.badges.map((badge: { id: string }) => badge.id),
    ['first-stamp'],
  );
  const travelerCompleted = await traveler
    .get(`/api/profiles/${travelerId}`)
    .expect(200);
  assert.equal(travelerCompleted.body.completedCount, 1);
  assert.deepEqual(
    travelerCompleted.body.badges.map((badge: { id: string }) => badge.id),
    ['first-stamp'],
  );
  assert.equal(completed.body.eligibleReviewTrips.length, 1);
  const reviewed = await traveler
    .post(`/api/profiles/${hostId}/reviews`)
    .set(headers)
    .send({
      tripId,
      rating: 5,
      text: 'Such a thoughtful travel companion. Loved the relaxed pace!',
    })
    .expect(201);
  assert.equal(reviewed.body.averageRating, 5);
  assert.equal(reviewed.body.reviewCount, 1);
  assert.equal(reviewed.body.reviews[0].authorName, 'Sam');
  assert.equal(reviewed.body.reviews[0].authorId, travelerId);
  assert.equal(reviewed.body.eligibleReviewTrips.length, 0);
  await traveler
    .post(`/api/profiles/${hostId}/reviews`)
    .set(headers)
    .send({ tripId, rating: 4, text: 'Trying to submit a second review.' })
    .expect(409);
  await outsider
    .post(`/api/profiles/${hostId}/reviews`)
    .set(headers)
    .send({ tripId, rating: 0, text: 'An invalid rating on a real trip.' })
    .expect(400);
  assert.equal(
    (await request(app.getHttpServer()).get(`/api/profiles/${outsiderId}`)).body
      .completedCount,
    0,
  );
});

test('publisher ratings match profile reviews and travelers can receive reciprocal reviews', async () => {
  const plan = await request(app.getHttpServer())
    .get(`/api/trips/${tripId}`)
    .expect(200);
  assert.equal(plan.body.publisher.averageRating, 5);
  assert.equal(plan.body.publisher.reviewCount, 1);
  const travelerReviewed = await host
    .post(`/api/profiles/${travelerId}/reviews`)
    .set(headers)
    .send({
      tripId,
      rating: 4,
      text: 'A considerate companion, happy to share planning and explore at the group’s pace.',
    })
    .expect(201);
  assert.equal(travelerReviewed.body.averageRating, 4);
  assert.equal(travelerReviewed.body.reviewCount, 1);
  const unrated = await request(app.getHttpServer())
    .get(`/api/profiles/${outsiderId}`)
    .expect(200);
  assert.equal(unrated.body.averageRating, null);
  assert.equal(unrated.body.reviewCount, 0);
  assert.deepEqual(unrated.body.badges, []);
});

test('review pages validate offsets and expose public reviewer metadata', async () => {
  for (const offset of ['-1', '1.5', 'oops', '1000001']) {
    await request(app.getHttpServer())
      .get(`/api/profiles/${hostId}/reviews?offset=${offset}`)
      .expect(400);
  }
  const page = await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}/reviews`)
    .expect(200);
  assert.ok(page.body.reviews.length <= 6);
  for (const review of page.body.reviews) {
    assert.ok(review.authorJoinedAt);
    assert.equal(review.email, undefined);
    assert.equal(review.password_hash, undefined);
  }
  const empty = await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}/reviews?offset=1000`)
    .expect(200);
  assert.deepEqual(empty.body, { reviews: [], nextOffset: null });
  await request(app.getHttpServer())
    .get(`/api/profiles/${randomUUID()}/reviews`)
    .expect(404);
});

test('completed adventure pages are bounded and validate pagination', async () => {
  const profile = await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}`)
    .expect(200);
  const page = await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}/completed-trips`)
    .expect(200);
  assert.ok(page.body.trips.length <= 5);
  assert.deepEqual(page.body.trips, profile.body.completedTrips);
  const empty = await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}/completed-trips?offset=1000`)
    .expect(200);
  assert.deepEqual(empty.body, { trips: [], nextOffset: null });
  await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}/completed-trips?offset=-1`)
    .expect(400);
  await request(app.getHttpServer())
    .get(`/api/profiles/${randomUUID()}/completed-trips`)
    .expect(404);
});

test('collection pages support ten items, stable continuation and bounded limits', async () => {
  const trip = db
    .prepare('SELECT trip_id FROM profile_reviews LIMIT 1')
    .get() as { trip_id: string };
  for (let index = 0; index < 12; index++) {
    const author = randomUUID();
    db.prepare(
      'INSERT INTO users (id, email, name, city, password_hash, salt) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      author,
      `${author}@test.invalid`,
      `Sample ${index}`,
      'London',
      'unused',
      'unused',
    );
    db.prepare(
      'INSERT INTO profile_reviews (id, author_id, subject_id, trip_id, rating, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      randomUUID(),
      author,
      hostId,
      trip.trip_id,
      5,
      'Sample pagination review for a completed adventure.',
      '2025-01-01T00:00:00.000Z',
    );
  }
  const first = await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}/reviews?limit=10`)
    .expect(200);
  assert.equal(first.body.reviews.length, 10);
  assert.equal(first.body.nextOffset, 10);
  const next = await request(app.getHttpServer())
    .get(`/api/profiles/${hostId}/reviews?limit=10&offset=10`)
    .expect(200);
  assert.ok(next.body.reviews.length > 0);
  assert.equal(next.body.nextOffset, null);
  assert.equal(
    new Set(
      [...first.body.reviews, ...next.body.reviews].map(
        (review: { id: string }) => review.id,
      ),
    ).size,
    first.body.reviews.length + next.body.reviews.length,
  );
  for (const collection of ['reviews', 'completed-trips']) {
    for (const limit of ['0', '11', '1.5', 'bad']) {
      await request(app.getHttpServer())
        .get(`/api/profiles/${hostId}/${collection}?limit=${limit}`)
        .expect(400);
    }
  }
});

test('profile facts default honestly and verification cannot be self assigned', async () => {
  const response = await request(app.getHttpServer())
    .get(`/api/profiles/${outsiderId}`)
    .expect(200);
  assert.deepEqual(response.body.languages, []);
  assert.equal(response.body.identityVerified, false);
  assert.equal(response.body.demoIdentity, false);
  assert.equal(response.body.publisherType, 'individual');
  await outsider
    .post(`/api/profiles/${outsiderId}`)
    .set(headers)
    .send({ ...profile, avatarUrl: null, identityVerified: true })
    .expect(400);
  await outsider
    .post(`/api/profiles/${outsiderId}`)
    .set(headers)
    .send({ ...profile, publisherType: 'business' })
    .expect(400);
});

test('profile language updates preserve omitted languages and allow clearing them', async () => {
  const save = (changes: object) =>
    outsider
      .post(`/api/profiles/${outsiderId}`)
      .set(headers)
      .send({ ...profile, ...changes });

  const updated = await save({ languages: [' English ', 'हिन्दी'] }).expect(201);
  assert.deepEqual(updated.body.languages, ['English', 'हिन्दी']);
  const unchanged = await save({}).expect(201);
  assert.deepEqual(unchanged.body.languages, ['English', 'हिन्दी']);
  await save({ languages: ['English', ' English '] }).expect(400);
  const cleared = await save({ languages: [] }).expect(201);
  assert.deepEqual(cleared.body.languages, []);
});

test('Quickie endpoints validate publishing and integrate direct messages with the inbox', async () => {
  const input = {
    city: 'San Francisco',
    title: 'Friday movie plan',
    description: 'Meet at the cinema for a movie and a chat.',
    date: '2098-12-04',
    type: 'Movies',
    groupSize: 6,
  };
  await request(app.getHttpServer())
    .post('/api/quickies')
    .set(headers)
    .send(input)
    .expect(401);
  await host
    .post('/api/quickies')
    .set(headers)
    .send({ ...input, type: 'Travel' })
    .expect(400);
  await traveler
    .post('/api/quickies')
    .set(headers)
    .send({ ...input, photos: [photo] })
    .expect(400);
  await host
    .post(`/api/profiles/${hostId}`)
    .set(headers)
    .send({ ...profile, avatarUrl: photo })
    .expect(201);
  const published = await host
    .post('/api/quickies')
    .set(headers)
    .send({ ...input, photos: [photo] })
    .expect(201);
  assert.equal(published.body.publisherType, 'individual');
  assert.equal(published.body.groupSize, 6);
  assert.deepEqual(published.body.photos, [photo]);
  assert.equal(published.body.publisher.avatarUrl, photo);
  for (const groupSize of [0, -1, 30, 2.5, 'many']) {
    await host
      .post('/api/quickies')
      .set(headers)
      .send({ ...input, groupSize })
      .expect(400);
  }
  for (const spoof of [
    { publisherType: 'business' },
    { publisher: { id: travelerId } },
  ]) {
    await host
      .post('/api/quickies')
      .set(headers)
      .send({ ...input, ...spoof })
      .expect(400);
  }
  await host
    .post('/api/quickies')
    .set(headers)
    .send({ ...input, city: '' })
    .expect(400);
  const { date: _date, groupSize: _groupSize, ...flexibleInput } = input;
  void _groupSize;
  void _date;
  const flexible = await host
    .post('/api/quickies')
    .set(headers)
    .send(flexibleInput)
    .expect(201);
  assert.equal(flexible.body.date, null);
  assert.equal(flexible.body.time, null);
  assert.equal(flexible.body.price, null);
  assert.equal(flexible.body.groupSize, null);
  assert.deepEqual(flexible.body.photos, []);
  assert.equal(flexible.body.publisherType, 'individual');
  const id = published.body.id;
  assert.equal(published.body.publisher.id, hostId);
  const local = await traveler
    .get('/api/quickies?city=san%20francisco')
    .expect(200);
  assert.ok(local.body.some((activity: { id: string }) => activity.id === id));
  const allCities = await traveler.get('/api/quickies?city=All').expect(200);
  assert.ok(
    allCities.body.some((activity: { id: string }) => activity.id === id),
  );
  const elsewhere = await traveler.get('/api/quickies?city=Lisbon').expect(200);
  assert.equal(
    elsewhere.body.some((activity: { id: string }) => activity.id === id),
    false,
  );
  await host
    .post('/api/quickies')
    .set(headers)
    .send({ ...input, city: 123 })
    .expect(400);

  await traveler.get(`/api/quickies/${id}`).expect(200);
  const contact = await traveler
    .post(`/api/quickies/${id}/message`)
    .set(headers)
    .send({ text: 'Which movie are we watching?' })
    .expect(201);
  const travelerInbox = await traveler.get('/api/messages').expect(200);
  assert.equal(
    travelerInbox.body.find(
      (thread: { id: string }) => thread.id === contact.body.id,
    )?.otherAvatarUrl,
    photo,
  );
  const travelerChat = await traveler
    .get(`/api/messages/${contact.body.id}`)
    .expect(200);
  assert.equal(travelerChat.body.otherUser.avatarUrl, photo);
  await host
    .post('/api/settings')
    .set(headers)
    .send({ profilePicture: false })
    .expect(201);
  const privateChat = await traveler
    .get(`/api/messages/${contact.body.id}`)
    .expect(200);
  assert.equal(privateChat.body.otherUser.avatarUrl, null);
  await host
    .post('/api/settings')
    .set(headers)
    .send({ profilePicture: true })
    .expect(201);
  const inbox = await host.get('/api/messages').expect(200);
  assert.ok(
    inbox.body.some((thread: { id: string }) => thread.id === contact.body.id),
  );
  const conversation = await host
    .get(`/api/messages/${contact.body.id}`)
    .expect(200);
  assert.equal(conversation.body.quickie.id, id);
  assert.equal(conversation.body.request, undefined);
  assert.equal(conversation.body.messageRequest, undefined);
  await host
    .post(`/api/activity-requests/${contact.body.id}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  await host
    .post(`/api/messages/${contact.body.id}`)
    .set(headers)
    .send({ text: 'Let’s pick together!' })
    .expect(201);
  await outsider.get(`/api/messages/${contact.body.id}`).expect(403);
  const detail = await request(app.getHttpServer())
    .get(`/api/quickies/${id}`)
    .expect(200);
  assert.equal(detail.body.contacts, 1);
  assert.equal(detail.body.members, undefined);
  assert.equal(detail.body.travelers, undefined);
});

test('group approval opens a shared encrypted chat and unlocks private chats between accepted members', async () => {
  const { body: activity } = await host
    .post('/api/quickies')
    .set(headers)
    .send({
      title: 'Group coffee outing',
      description: 'Visit three neighborhood coffee shops as a group.',
      city: 'San Francisco',
      tags: ['Cafe Hopping'],
      groupSize: 4,
      photos: [photo],
    })
    .expect(201);
  const path = `/api/messages/${activity.id}`;
  const profilePath = `/api/profiles/${outsiderId}`;
  async function apply(agent: typeof traveler) {
    const { body } = await agent
      .post(`/api/quickies/${activity.id}/join`)
      .set(headers)
      .send({})
      .expect(201);
    assert.equal(body.joined, false);
    return `/api/activity-requests/${body.threadId}/respond`;
  }
  const travelerRequest = await apply(traveler);
  const outsiderRequest = await apply(outsider);
  const requestsPath = `/api/quickies/${activity.id}/requests`;
  await traveler.get(requestsPath).expect(403);
  assert.equal((await traveler.get(profilePath)).body.messageContact, null);
  await traveler
    .post(`${profilePath}/message-request`)
    .set(headers)
    .send({})
    .expect(403);
  await traveler.get(path).expect(404);

  await host
    .post(travelerRequest)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  const requests = (await host.get(requestsPath).expect(200)).body;
  assert.deepEqual(
    requests.map(({ userId, status }) => ({ userId, status })),
    [
      { userId: travelerId, status: 'accepted' },
      { userId: outsiderId, status: 'pending' },
    ],
  );
  const group = (await traveler.get(path).expect(200)).body;
  assert.deepEqual(group.groupMembers, [hostId, travelerId]);
  assert.equal(group.otherUser.avatarUrl, photo);
  const inbox = await traveler.get('/api/messages?grouped=true').expect(200);
  assert.equal(
    inbox.body.find((thread: { id: string }) => thread.id === activity.id)
      ?.otherAvatarUrl,
    group.otherUser.avatarUrl,
  );
  await outsider.get(path).expect(404);
  const ciphertext = `e2ee:v1:${Buffer.alloc(12).toString('base64url')}:${Buffer.alloc(48).toString('base64url')}`;
  const keys = { [hostId]: ciphertext, [travelerId]: ciphertext };
  await host
    .post(`${path}/group`)
    .set(headers)
    .send({ text: ciphertext, keys })
    .expect(201);
  const travelerChat = await traveler.get(path).expect(200);
  assert.equal(travelerChat.body.messages[0].senderAvatarUrl, photo);
  await host
    .post('/api/settings')
    .set(headers)
    .send({ profilePicture: false })
    .expect(201);
  const privateAvatarChat = await traveler.get(path).expect(200);
  assert.equal(privateAvatarChat.body.messages[0].senderAvatarUrl, null);
  const ownChat = await host.get(path).expect(200);
  assert.equal(ownChat.body.viewerAvatarUrl, photo);
  assert.equal(ownChat.body.messages[0].senderAvatarUrl, photo);
  await host
    .post('/api/settings')
    .set(headers)
    .send({ profilePicture: true })
    .expect(201);

  await host
    .post(outsiderRequest)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  assert.equal((await outsider.get(path).expect(200)).body.messages.length, 0);
  await traveler
    .post(`${path}/group`)
    .set(headers)
    .send({ text: ciphertext, keys })
    .expect(409);
  await traveler
    .post(`${path}/group`)
    .set(headers)
    .send({
      text: ciphertext,
      keys: { ...keys, [outsiderId]: ciphertext },
    })
    .expect(201);
  const outsiderChat = await outsider.get(path).expect(200);
  assert.equal(outsiderChat.body.messages.length, 1);
  assert.equal(
    outsiderChat.body.messages[0].text,
    `e2ee:group:v1:${JSON.stringify([ciphertext, ciphertext])}`,
  );
  assert.equal(
    (await traveler.get(profilePath)).body.messageContact.privateChat,
    true,
  );
  const { body: privateChat } = await traveler
    .post(`${profilePath}/message-request`)
    .set(headers)
    .send({})
    .expect(201);
  await traveler
    .post(`/api/messages/${privateChat.threadId}`)
    .set(headers)
    .send({ text: 'Hello, group member!' })
    .expect(201);

  await outsider
    .post(`/api/quickies/${activity.id}/leave`)
    .set(headers)
    .send({
      text: ciphertext,
      group: { text: ciphertext, keys: { ...keys, [outsiderId]: ciphertext } },
    })
    .expect(201);
  const remaining = (await host.get(requestsPath).expect(200)).body;
  assert.deepEqual(
    remaining.map(({ userId }) => userId),
    [travelerId],
  );
  assert.equal((await outsider.get(path).expect(200)).body.readOnly, true);
  assert.equal((await traveler.get(profilePath)).body.messageContact, null);
  await traveler
    .post(`/api/messages/${privateChat.threadId}`)
    .set(headers)
    .send({ text: 'Can this still be sent?' })
    .expect(409);
});
