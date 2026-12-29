import { registerAccount } from './auth-helpers';
import { MessagingKeys } from '../src/community/message-encryption';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import sharp from 'sharp';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { TRIPS_DATABASE, TripsService } from '../src/trips/trips.service';

let app: INestApplication;
let host: ReturnType<typeof request.agent>,
  traveler: ReturnType<typeof request.agent>,
  stranger: ReturnType<typeof request.agent>,
  guest: ReturnType<typeof request.agent>;
let tripId: string, threadId: string, requestId: string, photo: string;
const headers = { 'X-Earth-Client': 'web' };
const input = {
  title: 'Kyoto autumn adventure',
  origin: 'San Francisco, USA',
  location: 'Kyoto, Japan',
  organizer: 'Impersonated name',
  meetingPoint: 'Kyoto Station',
  description: 'A relaxed group trip through temples, markets, and local food.',
  itinerary: 'Day 1: Meet at the station. Day 2: Explore the old town.',
  included: 'Hotels and local trains',
  excluded: 'Flights and insurance',
  transport: 'Local trains',
  languages: 'English',
  requirements: '',
  startDate: '2099-11-10',
  endDate: '2099-11-16',
  budget: 1200,
  currency: 'USD',
  groupSize: 4,
  initialMembers: 2,
  style: 'Culture',
  accommodation: 'Hotel',
  photos: [] as string[],
};
let fixtureMonth = 0;
function separateDates() {
  const month = String(++fixtureMonth).padStart(2, '0');
  return { startDate: `2100-${month}-01`, endDate: `2100-${month}-07` };
}
before(async () => {
  const module = await Test.createTestingModule({ imports: [AppModule] })
    // Legacy fixtures exercise existing conversation behavior with readable messages.
    .overrideProvider(MessagingKeys)
    .useValue({ enabled: false, requireEncrypted: () => {} })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(new DatabaseSync(':memory:'))
    .compile();
  app = module.createNestApplication();
  configureApp(app);
  await app.init();
  host = request.agent(app.getHttpServer());
  traveler = request.agent(app.getHttpServer());
  stranger = request.agent(app.getHttpServer());
  guest = request.agent(app.getHttpServer());
  for (const [agent, name, city] of [
    [host, 'Alex', 'San Francisco'],
    [traveler, 'Sam', 'San Francisco'],
    [stranger, 'Lee', 'London'],
  ] as const) {
    const response = await registerAccount(
      agent,
      {
        name,
        city,
        email: `${name}@example.com`,
        password: 'correct-horse-battery-123',
      },
      headers,
    ).expect(201);
    assert.equal(response.body.name, name);
    assert.equal(response.body.password, undefined);
    assert.match(response.headers['set-cookie'][0], /HttpOnly/);
  }
});
after(async () => {
  await app?.close();
});

test('guests browse but cannot publish, like, request, message, or access private plans', async () => {
  await guest.get('/api/trips').expect(200);
  await guest.post('/api/trips').set(headers).send(input).expect(401);
  await guest.get('/api/plans').expect(401);
  await guest.get('/api/messages').expect(401);
  await guest
    .post(`/api/trips/${randomUUID()}/request`)
    .set(headers)
    .send({ text: 'Hello', seats: 1 })
    .expect(401);
  await guest
    .post(`/api/trips/${randomUUID()}/message`)
    .set(headers)
    .send({ text: 'Hello' })
    .expect(401);
  await guest
    .post(`/api/trips/${randomUUID()}/like`)
    .set(headers)
    .send({})
    .expect(401);
  await guest
    .post('/api/auth/login')
    .send({ email: 'Alex@example.com', password: 'correct-horse-battery-123' })
    .expect(403);
});

test('login uses sessions, rejects wrong passwords, and logout revokes the cookie', async () => {
  await guest
    .post('/api/auth/login')
    .set(headers)
    .send({ email: 'Alex@example.com', password: 'wrong-password-123' })
    .expect(401);
  const session = request.agent(app.getHttpServer());
  await session
    .post('/api/auth/login')
    .set(headers)
    .send({ email: 'Alex@example.com', password: 'correct-horse-battery-123' })
    .expect(201);
  const me = await session.get('/api/auth/me').expect(200);
  assert.equal(me.body.user.name, 'Alex');
  assert.equal(me.body.user.email, undefined);
  await session.post('/api/auth/logout').set(headers).send({}).expect(201);
  assert.equal((await session.get('/api/auth/me')).body.user, null);
  await session.get('/api/plans').expect(401);
});

test('photo uploads are authenticated, converted to WebP, metadata-free, and served safely', async () => {
  const buffer = await sharp({
    create: { width: 40, height: 30, channels: 3, background: '#245443' },
  })
    .jpeg()
    .toBuffer();
  await guest
    .post('/api/photos')
    .set(headers)
    .attach('photo', buffer, 'trip.jpg')
    .expect(401);
  const uploaded = await host
    .post('/api/photos')
    .set(headers)
    .attach('photo', buffer, 'trip.jpg')
    .expect(201);
  photo = uploaded.body.url;
  assert.match(photo, /^\/api\/media\//);
  const media = await guest.get(photo).expect(200);
  assert.match(media.headers['content-type'], /image\/webp/);
  const metadata = await sharp(media.body).metadata();
  assert.equal(metadata.format, 'webp');
  assert.equal(metadata.exif, undefined);
  await host
    .post('/api/photos')
    .set(headers)
    .attach('photo', Buffer.from('<svg onload="alert(1)"></svg>'), 'fake.jpg')
    .expect(400);
});

test('publishes photos, departure/destination, existing friends, and authenticated publisher identity', async () => {
  const response = await host
    .post('/api/trips')
    .set(headers)
    .send({ ...input, photos: [photo], travelerKey: randomUUID() })
    .expect(201);
  tripId = response.body.id;
  assert.equal(response.body.organizer, 'Alex');
  assert.equal(response.body.publisher.name, 'Alex');
  assert.equal(response.body.publisher.city, 'San Francisco');
  assert.equal(response.body.participants, 2);
  assert.equal(response.body.spotsLeft, 2);
  assert.equal(response.body.durationDays, 7);
  assert.equal(response.body.travelerKey, undefined);
  assert.equal(response.body.publisher.email, undefined);
  assert.deepEqual(response.body.photos, [photo]);
  await stranger
    .post('/api/trips')
    .set(headers)
    .send({ ...input, photos: [photo] })
    .expect(400);
  const publicTrip = (await guest.get('/api/trips')).body[0];
  assert.equal(publicTrip.isOrganizer, false);
  assert.equal(publicTrip.joined, false);
});

test('an undated publication can be retried after a lost response', async () => {
  const post = (title: string) =>
    host
      .post('/api/quickies')
      .set(headers)
      .set('Idempotency-Key', 'retry-undated-coffee')
      .send({
        city: 'London',
        type: 'Art',
        title,
        description: 'Coffee and an art gallery.',
      });
  const first = await post('Coffee together').expect(201);
  assert.equal(
    (await post('Coffee together').expect(201)).body.id,
    first.body.id,
  );
  await post('Another plan').expect(409);
});
test('location, optional dates, budgets, and open-place filters search published trips', async () => {
  for (const query of [
    { location: 'KYOTO' },
    { members: 2 },
    { from: '2099-11-10', to: '2099-11-16' },
    { maxBudget: 1200, currency: 'USD' },
    { maxDays: 7 },
  ]) {
    assert.equal(
      (await guest.get('/api/trips').query(query).expect(200)).body.length,
      1,
    );
  }
  for (const query of [
    { location: 'Bali' },
    { members: 3 },
    { maxDays: 6 },
    { currency: 'EUR' },
    { to: '2099-11-15' },
  ])
    assert.equal(
      (await guest.get('/api/trips').query(query).expect(200)).body.length,
      0,
    );
  await guest.get('/api/trips').query({ members: 0 }).expect(400);
  await guest.get('/api/trips').query({ members: 30 }).expect(400);
  await guest.get('/api/trips').query({ from: '2099-02-30' }).expect(400);
  await guest
    .get('/api/trips')
    .query({ from: '2099-11-20', to: '2099-11-10' })
    .expect(400);
  assert.equal(
    (
      await guest
        .get('/api/trips')
        .query({ location: "' OR 1=1 --" })
        .expect(200)
    ).body.length,
    0,
  );
});

test('nearby feed uses activity distance for GPS and keeps the city fallback', async () => {
  const nearby = await guest
    .get('/api/trips/nearby?city=San%20Francisco')
    .expect(200);
  assert.equal(nearby.body.nearby, true);
  assert.equal(nearby.body.trips[0].id, tripId);
  const allCities = await traveler
    .get('/api/trips/nearby?city=All')
    .query({ latitude: 0, longitude: 0 })
    .expect(200);
  const allTrips = await traveler.get('/api/trips').expect(200);
  assert.equal(allCities.body.city, 'All');
  assert.equal(allCities.body.nearby, false);
  assert.deepEqual(
    allCities.body.trips.map((trip: { id: string }) => trip.id),
    allTrips.body.map((trip: { id: string }) => trip.id),
  );
  const fallback = await guest.get('/api/trips/nearby?city=Paris').expect(200);
  assert.equal(fallback.body.nearby, false);
  assert.equal(fallback.body.trips.length, 1);
  assert.equal((await traveler.get('/api/trips/nearby')).body.nearby, true);
  await host
    .post('/api/auth/location')
    .set(headers)
    .send({ latitude: 37.7749, longitude: -122.4194 })
    .expect(201);
  const nearPublisher = await guest
    .get('/api/trips/nearby')
    .query({ latitude: 37.78, longitude: -122.42 })
    .expect(200);
  assert.equal(nearPublisher.body.nearby, false);
  assert.ok(nearPublisher.body.trips[0].distanceKm > 8000);
  const location = await guest
    .get('/api/trips/nearby')
    .query({ latitude: 35.01, longitude: 135.77 })
    .expect(200);
  assert.equal(location.body.nearby, true);
  assert.equal(typeof location.body.trips[0].distanceKm, 'number');
  assert.equal(location.body.trips[0].publisher.latitude, undefined);
  await guest.get('/api/trips/nearby?latitude=30').expect(400);
});

test('views are deduplicated for a guest and publisher views are excluded; likes toggle per account', async () => {
  const first = await guest.get(`/api/trips/${tripId}`).expect(200);
  const second = await guest.get(`/api/trips/${tripId}`).expect(200);
  assert.equal(first.body.views, 1);
  assert.equal(second.body.views, 1);
  assert.equal((await host.get(`/api/trips/${tripId}`)).body.views, 1);
  const liked = await traveler
    .post(`/api/trips/${tripId}/like`)
    .set(headers)
    .send({})
    .expect(201);
  assert.equal(liked.body.likes, 1);
  assert.equal(liked.body.liked, true);
  const unliked = await traveler
    .post(`/api/trips/${tripId}/like`)
    .set(headers)
    .send({})
    .expect(201);
  assert.equal(unliked.body.likes, 0);
});

test('travelers can ask questions before requesting and conversations are private', async () => {
  const contacted = await traveler
    .post(`/api/trips/${tripId}/message`)
    .set(headers)
    .send({ text: 'Are beginner hikers welcome?' })
    .expect(201);
  threadId = contacted.body.threadId;
  assert.deepEqual(
    (await traveler.get('/api/plans').expect(200)).body.requested,
    [],
  );
  const inbox = await host.get('/api/messages').expect(200);
  assert.equal(inbox.body[0].otherName, 'Sam');
  assert.equal(inbox.body[0].unread, 1);
  assert.equal(
    (await host.get(`/api/messages/${threadId}`)).body.messages[0].text,
    'Are beginner hikers welcome?',
  );
  await stranger.get(`/api/messages/${threadId}`).expect(404);
  await stranger
    .post(`/api/messages/${threadId}`)
    .set(headers)
    .send({ text: 'Trying to intrude' })
    .expect(404);
  const reply = {
    text: 'Yes, absolutely!',
    clientMessageId: '4ba91248-8ed7-42c6-8fd2-2e21df669005',
  };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await host
      .post(`/api/messages/${threadId}`)
      .set(headers)
      .send(reply)
      .expect(201);
  }
  assert.equal(
    (await traveler.get(`/api/messages/${threadId}`)).body.messages.length,
    2,
  );
});

test('requests appear with messages and require publisher approval before joining a plan', async () => {
  await traveler
    .post(`/api/trips/${tripId}/request`)
    .set(headers)
    .send({ seats: 2, text: 'My friend and I would love to join.' })
    .expect(201);
  const detail = await host.get(`/api/messages/${threadId}`).expect(200);
  requestId = detail.body.request.id;
  assert.equal(detail.body.request.status, 'pending');
  const conversationPath = `/api/messages/${threadId}?grouped=true`;
  const pendingChat = await host.get(conversationPath).expect(200);
  assert.deepEqual(pendingChat.body.sharedPlans, { trips: [], quickies: [] });
  const requestsPath = `/api/trips/${tripId}/requests`;
  await guest.get(requestsPath).expect(401);
  await traveler.get(requestsPath).expect(403);
  const pending = (await host.get(requestsPath).expect(200)).body;
  assert.deepEqual(
    pending.map(({ id, status, seats }) => ({ id, status, seats })),
    [{ id: requestId, status: 'pending', seats: 2 }],
  );
  await traveler.get(`/api/messages/${tripId}`).expect(404);
  assert.equal(detail.body.messages.at(-1).kind, 'request');
  const plans = (await traveler.get('/api/plans').expect(200)).body;
  assert.equal(plans.joined.length, 0);
  assert.deepEqual(
    plans.requested.map(({ id }) => id),
    [tripId],
  );
  assert.deepEqual(
    (await host.get('/api/plans').expect(200)).body.requested,
    [],
  );
  await traveler
    .post(`/api/trips/${tripId}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Duplicate' })
    .expect(409);
  await traveler
    .post(`/api/requests/${requestId}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(403);
  await stranger
    .post(`/api/requests/${requestId}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(404);
  await host
    .post(`/api/requests/${requestId}/respond`)
    .set(headers)
    .send({ status: 'accepted', text: 'Looking forward to it!' })
    .expect(201);
  const joined = await traveler.get('/api/plans').expect(200);
  assert.equal(joined.body.joined[0].id, tripId);
  assert.deepEqual(joined.body.requested, []);
  assert.equal(joined.body.joined[0].participants, 4);
  for (const viewer of [host, traveler]) {
    const chat = await viewer.get(conversationPath).expect(200);
    assert.deepEqual(
      chat.body.sharedPlans.trips.map(({ id }) => id),
      [tripId],
    );
  }
  await stranger.get(conversationPath).expect(404);
  assert.equal(
    (await host.get(requestsPath).expect(200)).body[0].status,
    'accepted',
  );
  await traveler.get(`/api/messages/${tripId}`).expect(200);
  await stranger.get(`/api/messages/${tripId}`).expect(404);
  assert.ok(
    (await traveler.get('/api/messages').expect(200)).body.some(
      (thread: { id: string; approved: boolean }) =>
        thread.id === tripId && thread.approved,
    ),
  );
  assert.equal((await host.get('/api/plans')).body.published[0].id, tripId);
  await host
    .post(`/api/requests/${requestId}/respond`)
    .set(headers)
    .send({ status: 'declined', text: 'Our travel plans are not a match.' })
    .expect(409);
  await stranger
    .post(`/api/trips/${tripId}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Is there space?' })
    .expect(409);
  await stranger
    .post(`/api/trips/${tripId}/message`)
    .set(headers)
    .send({ text: 'Could I still join?' })
    .expect(409);
  await guest
    .post(`/api/trips/${tripId}/join`)
    .set(headers)
    .send({})
    .expect(404);
  await traveler
    .post(`/api/trips/${tripId}/leave`)
    .set(headers)
    .send({
      text: 'I left the plan due to a schedule change.',
      group: { text: 'I left the plan due to a schedule change.', keys: {} },
    })
    .expect(201);
  assert.equal((await traveler.get('/api/plans')).body.joined.length, 0);
  assert.deepEqual((await host.get(requestsPath).expect(200)).body, []);
  assert.equal(
    (await traveler.get(`/api/messages/${tripId}`).expect(200)).body.readOnly,
    true,
  );
  assert.equal(
    (await host.get(`/api/messages/${threadId}`)).body.request.status,
    'left',
  );
});

test('publisher can decline a request without allocating places', async () => {
  const result = await stranger
    .post(`/api/trips/${tripId}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Would like to join.' })
    .expect(201);
  const detail = await host.get(`/api/messages/${result.body.threadId}`);
  const id = detail.body.request.id;
  await host
    .post(`/api/requests/${id}/respond`)
    .set(headers)
    .send({ status: 'declined', text: 'Our travel plans are not a match.' })
    .expect(201);
  await stranger
    .post(`/api/trips/${tripId}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Could I try again?' })
    .expect(409);
  await stranger
    .post(`/api/trips/${tripId}/message`)
    .set(headers)
    .send({ text: 'Could I try again?' })
    .expect(409);
  assert.equal((await stranger.get('/api/plans')).body.joined.length, 0);
  assert.deepEqual(
    (await host.get(`/api/trips/${tripId}/requests`).expect(200)).body,
    [],
  );
  assert.equal((await guest.get(`/api/trips/${tripId}`)).body.spotsLeft, 2);
});

test('acceptance checks capacity again when multiple pending groups compete for places', async () => {
  const created = await host
    .post('/api/trips')
    .set(headers)
    .send({
      ...input,
      ...separateDates(),
      title: 'A smaller group',
      groupSize: 3,
      initialMembers: 1,
    })
    .expect(201);
  const first = await traveler
    .post(`/api/trips/${created.body.id}/request`)
    .set(headers)
    .send({ seats: 2, text: 'Two of us would love to join.' })
    .expect(201);
  const second = await stranger
    .post(`/api/trips/${created.body.id}/request`)
    .set(headers)
    .send({ seats: 2, text: 'Two more travelers interested.' })
    .expect(201);
  const firstRequest = (await host.get(`/api/messages/${first.body.threadId}`))
    .body.request.id;
  const secondRequest = (
    await host.get(`/api/messages/${second.body.threadId}`)
  ).body.request.id;
  await host
    .post(`/api/requests/${firstRequest}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  await host
    .post(`/api/requests/${secondRequest}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(409);
  assert.equal(
    (await host.get(`/api/messages/${second.body.threadId}`)).body.request
      .status,
    'pending',
  );
  assert.equal(
    (await host.get(`/api/trips/${created.body.id}`)).body.participants,
    3,
  );
});

test('posting validates dates, members, photo URLs, and unexpected properties', async () => {
  for (const patch of [
    { origin: '' },
    { initialMembers: 4 },
    { groupSize: 1 },
    { budget: -1 },
    { budget: '100' },
    { startDate: '2099-02-30' },
    { endDate: '2099-11-09' },
    { startDate: '2000-01-01' },
    { photos: ['javascript:alert(1)'] },
    { surprise: true },
  ])
    await host
      .post('/api/trips')
      .set(headers)
      .send({ ...input, ...patch })
      .expect(400);
});

test('budgets may be omitted or null, while zero remains an explicit amount', async () => {
  for (const budget of [undefined, null, 0]) {
    const response = await host
      .post('/api/trips')
      .set(headers)
      .send({
        ...input,
        ...separateDates(),
        title: 'Flexible budget preview',
        budget,
        currency: undefined,
        included: '',
        excluded: undefined,
      })
      .expect(201);
    assert.equal(response.body.budget, budget === 0 ? 0 : null);
    assert.equal(response.body.currency, 'USD');
    assert.equal(response.body.included, 'To be agreed with the group.');
    assert.equal(response.body.excluded, 'To be agreed with the group.');
    const detail = await guest
      .get(`/api/trips/${response.body.id}`)
      .expect(200);
    assert.equal(detail.body.budget, response.body.budget);
    const filtered = await guest
      .get('/api/trips')
      .query({ maxBudget: 100, currency: 'USD' })
      .expect(200);
    assert.equal(
      filtered.body.some(
        (trip: { id: string }) => trip.id === response.body.id,
      ),
      budget === 0,
    );
  }
  await host
    .post('/api/trips')
    .set(headers)
    .send({ ...input, budget: '' })
    .expect(400);
});

test('existing SQLite membership is migrated and persists when reopened', () => {
  const folder = mkdtempSync(join(tmpdir(), 'earth-trips-'));
  const path = join(folder, 'trips.sqlite');
  try {
    const first = new TripsService(new DatabaseSync(path));
    const created = first.create({ ...input, travelerKey: randomUUID() });
    first.onModuleDestroy();
    const reopened = new TripsService(new DatabaseSync(path));
    try {
      assert.equal(reopened.get(created.id).participants, 2);
    } finally {
      reopened.onModuleDestroy();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('published estimates retain category costs and travel tags without inventing a breakdown', async () => {
  const response = await host
    .post('/api/trips')
    .set(headers)
    .send({
      ...input,
      ...separateDates(),
      title: 'A week on the wild side.',
      budget: 840,
      currency: 'GBP',
      costAccommodation: 420,
      costTransport: 220,
      costFood: 200,
      tags: ['Group trip', 'Road trip', 'Nature'],
    })
    .expect(201);
  const saved = await guest.get(`/api/trips/${response.body.id}`).expect(200);
  assert.equal(saved.body.costAccommodation, 420);
  assert.equal(saved.body.costTransport, 220);
  assert.equal(saved.body.costFood, 200);
  assert.deepEqual(saved.body.tags, ['Group trip', 'Road trip', 'Nature']);
  for (const invalid of [
    { budget: 800, costAccommodation: 420, costTransport: 220, costFood: 200 },
    { budget: null, costFood: 20 },
    { costFood: -1 },
    { costFood: '200' },
    { tags: ['Unsupported'] },
    { tags: ['Group trip', 'Road trip', 'Nature', 'Adventure'] },
  ])
    await host
      .post('/api/trips')
      .set(headers)
      .send({ ...input, ...invalid })
      .expect(400);
  const unspecified = await host
    .post('/api/trips')
    .set(headers)
    .send({ ...input, ...separateDates(), budget: null })
    .expect(201);
  assert.equal(unspecified.body.costAccommodation, null);
  assert.equal(unspecified.body.costTransport, null);
  assert.equal(unspecified.body.costFood, null);
});

test('discovery searches destinations, trip titles and host names', async () => {
  const byTitle = await guest
    .get('/api/trips?location=wild%20side')
    .expect(200);
  assert(
    byTitle.body.some(
      (trip: { title: string }) => trip.title === 'A week on the wild side.',
    ),
  );
  const byHost = await guest.get('/api/trips?location=Alex').expect(200);
  assert(byHost.body.length > 0);
  assert(
    byHost.body.every(
      (trip: { organizer: string }) => trip.organizer === 'Alex',
    ),
  );
});

test('joined traveler profiles include only accepted current members and public identity fields', async () => {
  const plan = await host
    .post('/api/trips')
    .set(headers)
    .send({
      ...input,
      ...separateDates(),
      title: 'Meet the crew',
      groupSize: 6,
      initialMembers: 2,
    })
    .expect(201);
  const id = plan.body.id;
  const initial = await guest.get(`/api/trips/${id}/members`).expect(200);
  assert.deepEqual(initial.body, { members: [], unlinkedTravelers: 1 });
  const requested = await traveler
    .post(`/api/trips/${id}/request`)
    .set(headers)
    .send({ seats: 2, text: 'A friend and I would love to join.' })
    .expect(201);
  const waiting = await host
    .get(`/api/messages/${requested.body.threadId}`)
    .expect(200);
  assert.deepEqual(
    (await guest.get(`/api/trips/${id}/members`)).body.members,
    [],
  );
  await host
    .post(`/api/requests/${waiting.body.request.id}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  const joined = await guest.get(`/api/trips/${id}/members`).expect(200);
  assert.equal(joined.headers['cache-control'], 'no-store');
  assert.equal(joined.body.members.length, 1);
  const member = joined.body.members[0];
  assert.equal(member.name, 'Sam');
  assert.equal(member.city, 'San Francisco');
  assert.equal(member.seats, 2);
  assert.deepEqual(
    Object.keys(member).sort(),
    ['id', 'name', 'city', 'avatarUrl', 'seats'].sort(),
  );
  assert.equal(joined.body.unlinkedTravelers, 2);
  await guest.get(`/api/profiles/${member.id}`).expect(200);
  const declined = await stranger
    .post(`/api/trips/${id}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Could I join too?' })
    .expect(201);
  const other = await host
    .get(`/api/messages/${declined.body.threadId}`)
    .expect(200);
  await host
    .post(`/api/requests/${other.body.request.id}/respond`)
    .set(headers)
    .send({ status: 'declined', text: 'Our travel plans are not a match.' })
    .expect(201);
  assert.deepEqual(
    (await guest.get(`/api/trips/${id}/members`)).body.members.map(
      (person: { id: string }) => person.id,
    ),
    [member.id],
  );
  await traveler
    .post(`/api/trips/${id}/leave`)
    .set(headers)
    .send({
      text: 'I left the plan due to a schedule change.',
      group: { text: 'I left the plan due to a schedule change.', keys: {} },
    })
    .expect(201);
  assert.deepEqual((await guest.get(`/api/trips/${id}/members`)).body, {
    members: [],
    unlinkedTravelers: 1,
  });
  await guest.get(`/api/trips/${randomUUID()}/members`).expect(404);
});

test('advanced search combines numeric budget, route, group, duration, categories, ratings and transport', async () => {
  const created = await host
    .post('/api/trips')
    .set(headers)
    .send({
      ...input,
      ...separateDates(),
      title: 'Highland nature road adventure',
      origin: 'London',
      location: 'Scottish Highlands',
      budget: 300,
      groupSize: 6,
      style: 'Adventure',
      tags: ['Nature', 'Adventure'],
      transport: 'Rental car',
      initialMembers: 1,
    })
    .expect(201);
  const id = created.body.id;
  const search = async (query: object) =>
    (await guest.get('/api/trips').query(query).expect(200)).body.some(
      (trip: { id: string }) => trip.id === id,
    );
  assert.equal(
    await search({
      minBudget: 250,
      maxBudget: 350,
      currency: 'USD',
      origin: 'london',
      destination: 'highlands',
      members: 2,
      maxPeople: 6,
      maxDays: 7,
      categories: 'Nature,Nightlife',
      mode: 'Car',
    }),
    true,
  );
  for (const query of [
    { minBudget: 301, currency: 'USD' },
    { maxBudget: 299, currency: 'USD' },
    { currency: 'GBP' },
    { origin: 'Paris' },
    { destination: 'Japan' },
    { maxPeople: 5 },
    { maxDays: 6 },
    { categories: 'Spiritual,International' },
    { mode: 'Flight' },
    { minRating: 4.5 },
  ])
    assert.equal(await search(query), false, JSON.stringify(query));
  const db = app.get<DatabaseSync>(TRIPS_DATABASE);
  const owner = db
    .prepare('SELECT user_id FROM trip_owners WHERE trip_id = ?')
    .get(id) as { user_id: string };
  const author = db
    .prepare('SELECT id FROM users WHERE id != ? LIMIT 1')
    .get(owner.user_id) as { id: string };
  db.prepare(
    'INSERT INTO profile_reviews (id, author_id, subject_id, trip_id, rating, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    randomUUID(),
    author.id,
    owner.user_id,
    id,
    4,
    'Review fixture for publisher rating search.',
    new Date().toISOString(),
  );
  assert.equal(await search({ minRating: 4 }), true);
  assert.equal(await search({ minRating: 4.5 }), false);
  for (const query of [
    { minBudget: 1 },
    { minBudget: 500, maxBudget: 100, currency: 'USD' },
    { minBudget: -1, currency: 'USD' },
    { maxPeople: 31 },
    { categories: 'Unknown' },
    { minRating: 6 },
    { mode: 'Boat' },
  ])
    await guest.get('/api/trips').query(query).expect(400);
  for (const style of ['Nightlife', 'Spiritual', 'International']) {
    const plan = await host
      .post('/api/trips')
      .set(headers)
      .send({
        ...input,
        ...separateDates(),
        title: `Sample ${style} trip`,
        style,
      })
      .expect(201);
    const results = await guest
      .get('/api/trips')
      .query({ categories: style })
      .expect(200);
    assert.ok(
      results.body.some((trip: { id: string }) => trip.id === plan.body.id),
    );
  }
});

test('publishing requires only trip basics and leaves optional sections unspecified', async () => {
  const minimal = {
    title: 'A flexible Kyoto trip',
    organizer: 'Publisher',
    origin: 'San Francisco',
    location: 'Kyoto',
    startDate: '2101-01-01',
  };
  const created = await host
    .post('/api/trips')
    .set(headers)
    .send(minimal)
    .expect(201);
  assert.equal(created.body.endDate, null);
  assert.equal(created.body.durationDays, null);
  assert.equal(created.body.budget, null);
  assert.equal(created.body.groupSize, 4);
  assert.equal(created.body.participants, 1);
  assert.equal(created.body.spotsLeft, 3);
  for (const field of [
    'meetingPoint',
    'transport',
    'languages',
    'description',
    'itinerary',
    'style',
    'accommodation',
    'requirements',
  ]) {
    assert.equal(created.body[field], '');
  }
  const saved = await host.get(`/api/trips/${created.body.id}`).expect(200);
  assert.equal(saved.body.endDate, null);
  assert.equal(saved.body.durationDays, null);
  for (const patch of [
    { endDate: '2099-02-30' },
    { meetingPoint: 'x' },
    { transport: 'x' },
    { languages: 'x' },
    { description: 'too short' },
    { itinerary: 'short' },
    { groupSize: 1 },
  ]) {
    await host
      .post('/api/trips')
      .set(headers)
      .send({ ...minimal, ...patch })
      .expect(400);
  }
});

test('conflicting dates block publication, new requests, and approval of older pending requests', async () => {
  const postTrip = (agent: typeof host, startDate: string, endDate?: string) =>
    agent
      .post('/api/trips')
      .set(headers)
      .send({ ...input, startDate, endDate });
  const quickie = {
    title: 'Thinking about the group',
    description: 'Meet in the city and explore the local area together.',
    city: 'Kyoto',
    tags: ['Cafe Hopping'],
    groupSize: 4,
    date: '2102-01-04',
  };
  const trip = (await postTrip(host, '2102-01-01', '2102-01-04').expect(201))
    .body;
  await postTrip(host, '2102-01-04', '2102-01-06').expect(409);
  await postTrip(host, '2102-01-05').expect(201);
  await host.post('/api/quickies').set(headers).send(quickie).expect(409);
  const activity = (
    await stranger.post('/api/quickies').set(headers).send(quickie).expect(201)
  ).body;
  await stranger
    .post('/api/quickies')
    .set(headers)
    .send({ ...quickie, time: '15:00' })
    .expect(409);
  await postTrip(stranger, '2102-01-04').expect(409);

  const tripRequest = await traveler
    .post(`/api/trips/${trip.id}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Could I join this trip?' })
    .expect(201);
  await traveler
    .post(`/api/quickies/${activity.id}/message`)
    .set(headers)
    .send({ text: 'Where is the meeting point?' })
    .expect(201);
  assert.deepEqual(
    (await traveler.get('/api/plans').expect(200)).body.requestedQuickies,
    [],
  );
  const activityRequest = await traveler
    .post(`/api/quickies/${activity.id}/join`)
    .set(headers)
    .send({})
    .expect(201);
  const quickieRequests = (await traveler.get('/api/plans').expect(200)).body
    .requestedQuickies;
  assert.deepEqual(
    quickieRequests.map(({ id }) => id),
    [activity.id],
  );
  const requestId = (
    await host.get(`/api/messages/${tripRequest.body.threadId}`)
  ).body.request.id;
  await host
    .post(`/api/requests/${requestId}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  await stranger
    .post(`/api/activity-requests/${activityRequest.body.threadId}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(409);
  const another = (
    await stranger
      .post('/api/quickies')
      .set(headers)
      .send({ ...quickie, date: '2102-01-02' })
      .expect(201)
  ).body;
  await traveler
    .post(`/api/quickies/${another.id}/join`)
    .set(headers)
    .send({})
    .expect(409);
  await traveler
    .post(`/api/quickies/${another.id}/message`)
    .set(headers)
    .send({ text: 'Can I join?' })
    .expect(409);

  await traveler
    .post(`/api/trips/${trip.id}/leave`)
    .set(headers)
    .send({
      text: 'I left the plan due to a schedule change.',
      group: { text: 'I left the plan due to a schedule change.', keys: {} },
    })
    .expect(201);
  await stranger
    .post(`/api/activity-requests/${activityRequest.body.threadId}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  for (const viewer of [stranger, traveler]) {
    const chat = await viewer
      .get(`/api/messages/${activityRequest.body.threadId}?grouped=true`)
      .expect(200);
    assert.deepEqual(
      chat.body.sharedPlans.quickies.map(({ id }) => id),
      [activity.id],
    );
  }
  const joinedQuickies = (await traveler.get('/api/plans').expect(200)).body
    .joinedQuickies;
  assert.ok(
    joinedQuickies.some(
      ({ id, requestStatus }) =>
        id === activity.id && requestStatus === 'accepted',
    ),
  );
  const overlappingTrip = (
    await postTrip(host, '2102-01-08', '2102-01-10').expect(201)
  ).body;
  const future = (
    await stranger
      .post('/api/quickies')
      .set(headers)
      .send({ ...quickie, date: '2102-01-09' })
      .expect(201)
  ).body;
  const futureRequest = await traveler
    .post(`/api/quickies/${future.id}/join`)
    .set(headers)
    .send({})
    .expect(201);
  await stranger
    .post(`/api/activity-requests/${futureRequest.body.threadId}/respond`)
    .set(headers)
    .send({ status: 'accepted' })
    .expect(201);
  await traveler
    .post(`/api/trips/${overlappingTrip.id}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Could I join this trip?' })
    .expect(409);
  await traveler
    .post(`/api/quickies/${activity.id}/leave`)
    .set(headers)
    .send({
      text: 'I left the plan due to a schedule change.',
      group: { text: 'I left the plan due to a schedule change.', keys: {} },
    })
    .expect(201);
  const remainingQuickies = (await traveler.get('/api/plans').expect(200)).body
    .joinedQuickies;
  assert.deepEqual(
    remainingQuickies.map(({ id }) => id),
    [future.id],
  );
});

test('publishers can edit and cancel plans without accepted requests', async () => {
  const fields = {
    ...input,
    startDate: '2110-01-01',
    endDate: '2110-01-07',
    initialMembers: 1,
  };
  const { body: plan } = await host
    .post('/api/trips')
    .set(headers)
    .send(fields)
    .expect(201);
  const path = `/api/trips/${plan.id}`;
  const change = { ...fields, title: 'A changed trip plan' };
  await traveler.post(`${path}/change`).set(headers).send(change).expect(403);
  const edited = (
    await host.post(`${path}/change`).set(headers).send(change).expect(201)
  ).body;
  assert.equal(edited.id, plan.id);
  assert.equal(edited.title, change.title);
  const pending = (
    await traveler
      .post(`${path}/request`)
      .set(headers)
      .send({ seats: 1, text: 'Could I join this plan?' })
      .expect(201)
  ).body;
  const reason = {
    text: 'Plan cancelled. The trip dates are no longer available.',
  };
  await traveler
    .post(`${path}/manage/cancel`)
    .set(headers)
    .send(reason)
    .expect(403);
  const cancelled = (
    await host
      .post(`${path}/manage/cancel`)
      .set(headers)
      .send(reason)
      .expect(201)
  ).body;
  assert.equal(cancelled.cancelled, true);
  const conversation = (
    await traveler
      .get(`/api/messages/${pending.threadId}?grouped=true`)
      .expect(200)
  ).body;
  assert.ok(
    conversation.messages.some(({ text }) => text === 'Plan cancelled.'),
  );
  assert.equal(
    (await traveler.get(path).expect(200)).body.requestStatus,
    'cancelled',
  );
  await stranger
    .post(`${path}/request`)
    .set(headers)
    .send({ seats: 1, text: 'I would like to join.' })
    .expect(409);
  const feed = (await guest.get('/api/trips').expect(200)).body;
  assert.ok(!feed.some(({ id }) => id === plan.id));

  const activity = {
    title: 'Gallery day',
    description: 'Walk through the galleries together.',
    city: 'London',
    tags: ['Art'],
    groupSize: 4,
  };
  const { body: quickie } = await host
    .post('/api/quickies')
    .set(headers)
    .send(activity)
    .expect(201);
  const quickiePath = `/api/quickies/${quickie.id}`;
  const changed = (
    await host
      .post(`${quickiePath}/change`)
      .set(headers)
      .send({ ...activity, title: 'A changed gallery day' })
      .expect(201)
  ).body;
  assert.equal(changed.title, 'A changed gallery day');
  assert.equal(changed.id, quickie.id);
  await host
    .post(`${quickiePath}/manage/cancel`)
    .set(headers)
    .send(reason)
    .expect(201);
  assert.equal((await guest.get(quickiePath).expect(200)).body.cancelled, true);
});

test('departed travelers keep a read-only group history and their seats reopen', async () => {
  const { body: trip } = await host
    .post('/api/trips')
    .set(headers)
    .send({
      ...input,
      startDate: '2110-02-01',
      endDate: '2110-02-07',
      initialMembers: 1,
    })
    .expect(201);
  const path = `/api/trips/${trip.id}`;
  const chat = `/api/messages/${trip.id}`;
  const entries = [];
  for (const agent of [traveler, stranger]) {
    const { body: contact } = await agent
      .post(`${path}/request`)
      .set(headers)
      .send({ text: 'Can I join this trip?', seats: 1 })
      .expect(201);
    const { body } = await host
      .get(`/api/messages/${contact.threadId}`)
      .expect(200);
    await host
      .post(`/api/requests/${body.request.id}/respond`)
      .set(headers)
      .send({ status: 'accepted' })
      .expect(201);
    entries.push(contact);
  }
  await host.post(`${path}/change`).set(headers).send(input).expect(409);
  await host
    .post(`${path}/manage/cancel`)
    .set(headers)
    .send({ text: 'Plan cancelled. The dates are unavailable.' })
    .expect(409);
  const members = (await host.get(chat).expect(200)).body.groupMembers;
  const { body: accepted } = await host.get(`${path}/requests`).expect(200);
  const removal = `${path}/manage/remove?traveler=${accepted[0].userId}`;
  const reason =
    'You were removed from the plan. The arrangements have changed.';
  await stranger.post(removal).set(headers).send({ text: reason }).expect(403);
  await host
    .post(`${path}/manage/leave`)
    .set(headers)
    .send({ text: reason })
    .expect(403);
  await host
    .post(`${chat}/group`)
    .set(headers)
    .send({ text: 'Before removal', keys: {} })
    .expect(201);
  const removed = (
    await host.post(removal).set(headers).send({ text: reason }).expect(201)
  ).body;
  assert.equal(removed.spotsLeft, 2);
  await host
    .post(`${chat}/group`)
    .set(headers)
    .send({ text: 'After removal', keys: {} })
    .expect(201);
  const archived = (await traveler.get(`${chat}?grouped=true`).expect(200))
    .body;
  assert.equal(archived.readOnly, true);
  assert.deepEqual(
    archived.messages.map(({ text }) => text),
    ['Before removal'],
  );
  assert.ok(
    (await traveler.get('/api/messages?grouped=true').expect(200)).body.some(
      ({ id }) => id === trip.id,
    ),
  );
  await traveler
    .post(`${chat}/group`)
    .set(headers)
    .send({ text: 'No longer in group', keys: {} })
    .expect(403);
  await traveler
    .post(`${chat}/items/${archived.messages[0].id}`)
    .set(headers)
    .send({ action: 'react', reaction: '👍' })
    .expect(403);
  const direct = (
    await traveler
      .get(`/api/messages/${entries[0].threadId}?grouped=true`)
      .expect(200)
  ).body;
  assert.equal(direct.messages.at(-1).text, reason);
  const leave = `${path}/manage/leave`;
  const context = (await stranger.get(leave).expect(200)).body;
  assert.equal(context.groupMembers.length, members.length - 1);
  const leaving = 'I left the plan. I can no longer make these dates.';
  const result = (
    await stranger
      .post(leave)
      .set(headers)
      .send({ text: leaving, group: { text: leaving, keys: {} } })
      .expect(201)
  ).body;
  assert.equal(result.spotsLeft, 3);
  const hostChat = (await host.get(chat).expect(200)).body;
  assert.equal(hostChat.groupMembers.length, 1);
  assert.equal(hostChat.messages.at(-1).text, leaving);
  assert.equal((await stranger.get(chat).expect(200)).body.readOnly, true);
  assert.equal(archived.blockContact.id, archived.messages[0].senderId);
  await traveler
    .post(`${chat}/report`)
    .set(headers)
    .send({ text: 'Unsafe behavior' })
    .expect(201);
  await traveler
    .post(`${chat}/hide?grouped=true`)
    .set(headers)
    .send({})
    .expect(201);
  assert.ok(
    !(await traveler.get('/api/messages?grouped=true').expect(200)).body.some(
      ({ id }) => id === trip.id,
    ),
  );
});

test('one-to-one chat stays active through another booked plan and blocking frees the seat', async () => {
  async function book(startDate: string) {
    const { body: plan } = await host
      .post('/api/trips')
      .set(headers)
      .send({
        ...input,
        startDate,
        endDate: startDate,
        groupSize: 2,
        initialMembers: 1,
      })
      .expect(201);
    const { body: contact } = await traveler
      .post(`/api/trips/${plan.id}/request`)
      .set(headers)
      .send({ seats: 1, text: 'Could I travel with you?' })
      .expect(201);
    const { body } = await host
      .get(`/api/messages/${contact.threadId}`)
      .expect(200);
    await host
      .post(`/api/requests/${body.request.id}/respond`)
      .set(headers)
      .send({ status: 'accepted' })
      .expect(201);
    return { plan, threadId: contact.threadId, travelerId: body.otherUser.id };
  }

  const first = await book('2110-03-01');
  const second = await book('2110-04-01');
  await traveler
    .post(`/api/trips/${first.plan.id}/manage/leave`)
    .set(headers)
    .send({ text: 'I left the plan because I am unavailable on those dates.' })
    .expect(201);
  const active = (
    await traveler
      .get(`/api/messages/${first.threadId}?grouped=true`)
      .expect(200)
  ).body;
  assert.equal(active.readOnly, false);
  assert.equal(active.sendThreadId, second.threadId);
  await host
    .post(`/api/settings/blocks/${first.travelerId}/block`)
    .set(headers)
    .send({})
    .expect(201);
  const blocked = (
    await traveler.get(`/api/trips/${second.plan.id}`).expect(200)
  ).body;
  assert.equal(blocked.requestStatus, 'cancelled');
  assert.equal(blocked.spotsLeft, 1);
  assert.equal(blocked.cancelled, false);
  const readOnly = (
    await traveler
      .get(`/api/messages/${second.threadId}?grouped=true`)
      .expect(200)
  ).body;
  assert.equal(readOnly.readOnly, true);
  await traveler
    .post(`/api/trips/${second.plan.id}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Can I apply again?' })
    .expect(400);
  await stranger
    .post(`/api/trips/${second.plan.id}/request`)
    .set(headers)
    .send({ seats: 1, text: 'Could I take this place?' })
    .expect(201);
});
