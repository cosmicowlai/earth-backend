import 'reflect-metadata';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { CommunityService } from '../src/community/community.service';
import { QuickiesService } from '../src/community/quickies.service';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import { registerAccount } from './auth-helpers';

test('Featured plans rank active boosts newest first, then rank by request count', async (t) => {
  const db = new DatabaseSync(':memory:');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  const app = module.createNestApplication();
  t.after(() => app.close());
  configureApp(app);
  await app.init();

  const server = app.getHttpServer();
  const publisher = request.agent(server).set('X-Earth-Client', 'web');
  const traveler = request.agent(server).set('X-Earth-Client', 'web');
  const { body: host } = await registerAccount(publisher, {
    name: 'Plan Host',
    city: 'London',
    email: 'host@featured.test',
    password: 'featured-test-password',
  }).expect(201);
  const { body: guest } = await registerAccount(traveler, {
    name: 'Plan Guest',
    city: 'Delhi',
    email: 'guest@featured.test',
    password: 'featured-test-password',
  }).expect(201);

  const community = app.get(CommunityService);
  const quickies = app.get(QuickiesService);
  const trips = ['Popular', 'First', 'Second'].map((title, index) =>
    community.publish(
      {
        title: `${title} trip`,
        organizer: host.name,
        location: 'London',
        startDate: `2099-01-0${index + 1}`,
      },
      host,
    ),
  );
  const activities = ['Popular', 'First', 'Second'].map((title) =>
    quickies.create(
      {
        title: `${title} activity`,
        description: 'An afternoon with friends.',
        city: 'London',
        tags: ['Art'],
      },
      host,
    ),
  );
  community.request(trips[0]!.id, guest, { seats: 1, text: 'Can I join?' });
  quickies.contact(activities[0]!.id, guest, 'Can I join?');

  for (const [resource, plans] of [
    ['trips', trips],
    ['quickies', activities],
  ] as const) {
    const [popular, first, second] = plans;
    const feed = async () => {
      const { body } = await request(server)
        .get(`/api/${resource}?featured=true`)
        .expect(200);
      return (body as { id: string }[]).map(({ id }) => id);
    };
    const boost = (id: string) => `/api/${resource}/${id}/boost`;

    assert.equal((await feed())[0], popular.id);
    await traveler.post(boost(first.id)).send({}).expect(403);
    const before = Date.now();
    const { body: active } = await publisher
      .post(boost(first.id))
      .send({})
      .expect(201);
    assert.ok(active.boostedUntil >= before + 3_600_000);
    assert.ok(active.boostedUntil <= Date.now() + 3_600_000);
    await publisher.get(boost(first.id)).expect(200, active);
    await publisher.post(boost(first.id)).send({}).expect(201, active);
    assert.deepEqual((await feed()).slice(0, 2), [first.id, popular.id]);

    const changeExpiry = db.prepare(
      'UPDATE plan_boosts SET expires_at = ? WHERE plan_id = ?',
    );
    changeExpiry.run(Date.now() + 30 * 60 * 1000, first.id);
    await publisher.post(boost(second.id)).send({}).expect(201);
    assert.deepEqual(await feed(), [second.id, first.id, popular.id]);

    changeExpiry.run(Date.now() - 1, second.id);
    await publisher.get(boost(second.id)).expect(200, { boostedUntil: null });
    assert.deepEqual((await feed()).slice(0, 2), [first.id, popular.id]);
    await publisher.post(boost(second.id)).send({}).expect(201);
    assert.equal((await feed())[0], second.id);
  }

  const service = app.get(QuickiesService);
  for (let i = 0; i < 103; i++)
    service.create(
      {
        title: 'Gallery ' + i,
        type: 'Art',
        description: 'A local gallery trip',
        city: 'London',
      },
      host,
    );
  const page = async (offset: number) =>
    (
      await publisher
        .get('/api/quickies')
        .query({ featured: 'true', offset })
        .expect(200)
    ).body as { id: string }[];
  const a = await page(0),
    b = await page(100);
  assert.equal(a.length, 100);
  assert.equal(b.length, 6);
  assert.equal(new Set([...a, ...b].map((item) => item.id)).size, 106);
});
