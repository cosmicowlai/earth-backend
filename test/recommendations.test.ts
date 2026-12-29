import { registerAccount } from './auth-helpers';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { CommunityService } from '../src/community/community.service';
import { QuickiesService } from '../src/community/quickies.service';
import { TRIPS_DATABASE } from '../src/trips/trips.service';

test('Discover and Quickies rank eligible activities by distance, rating and both kinds of tag match', async (t) => {
  const db = new DatabaseSync(':memory:');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  const app = module.createNestApplication();
  t.after(() => app.close());
  configureApp(app);
  await app.init();
  const community = app.get(CommunityService);
  const quickies = app.get(QuickiesService);
  const viewer = request.agent(app.getHttpServer());
  viewer.set('X-Earth-Client', 'web');
  const { body } = await registerAccount(viewer, {
    name: 'Traveler',
    email: 'viewer@recommendation.test',
    city: 'Bengaluru',
    password: 'recommendation-test-password',
  }).expect(201);
  const viewerId = body.id as string;
  await viewer
    .post(`/api/profiles/${viewerId}`)
    .send({ bio: '', interests: ['Art & museums'] })
    .expect(201);

  const rows = [
    {
      title: 'Far but highly rated',
      city: 'London',
      rating: 5,
      tagsMatch: true,
      profileMatches: true,
    },
    {
      title: 'Activity tags only',
      city: 'Bengaluru',
      rating: 4,
      tagsMatch: true,
      profileMatches: false,
    },
    {
      title: 'Publisher tags only',
      city: 'Bengaluru',
      rating: 4,
      tagsMatch: false,
      profileMatches: true,
    },
    {
      title: 'Closer and highly rated',
      city: 'Bengaluru',
      rating: 5,
      tagsMatch: false,
      profileMatches: false,
    },
    {
      title: 'Both kinds of tags',
      city: 'Bengaluru',
      rating: 4,
      tagsMatch: true,
      profileMatches: true,
    },
    {
      title: 'Location unavailable',
      city: 'Unlisted town',
      rating: 5,
      tagsMatch: true,
      profileMatches: true,
    },
  ];
  let blockedPublisher: string | undefined;
  for (const row of rows) {
    const user = { id: randomUUID(), name: row.title, city: row.city };
    db.prepare(
      'INSERT INTO users (id, email, name, city, password_hash, salt) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      user.id,
      `${user.id}@recommendation.test`,
      user.name,
      user.city,
      '',
      '',
    );
    if (row.profileMatches)
      db.prepare('INSERT INTO profiles (user_id, interests) VALUES (?, ?)').run(
        user.id,
        '["Art & museums"]',
      );
    if (row.title === 'Far but highly rated') blockedPublisher = user.id;
    const trip = community.publish(
      {
        title: row.title,
        organizer: user.name,
        origin: 'Delhi',
        location: row.city,
        startDate: '2099-01-01',
        tags: [row.tagsMatch ? 'Culture' : 'Nature'],
      },
      user,
    );
    quickies.create(
      {
        title: row.title,
        description: 'A day out with friends.',
        city: row.city,
        tags: [row.tagsMatch ? 'Art' : 'Sports'],
      },
      user,
    );
    db.prepare('INSERT INTO profile_reviews VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      randomUUID(),
      viewerId,
      user.id,
      trip.id,
      row.rating,
      'An example review.',
      new Date().toISOString(),
    );
  }

  const titles = (items: { title: string }[]) =>
    items.map(({ title }) => title);
  await t.test(
    'search ranks publishers by location and filters both kinds of posts by radius',
    async () => {
      const publisherId = (title: string) =>
        (
          db.prepare('SELECT id FROM users WHERE name = ?').get(title) as {
            id: string;
          }
        ).id;
      const remoteActivity = 'Far but highly rated';
      const privateActivity = 'Publisher tags only';
      const cityFallbackActivity = 'Location unavailable';
      db.prepare(
        'INSERT INTO user_selected_cities (user_id, city, country_code) VALUES (?, ?, ?)',
      ).run(publisherId(cityFallbackActivity), 'Bengaluru', 'IN');
      db.prepare(
        'INSERT INTO user_locations (user_id, latitude, longitude) VALUES (?, ?, ?)',
      ).run(publisherId(remoteActivity), 13, 77.6);
      db.prepare('UPDATE users SET preferences = ? WHERE id = ?').run(
        JSON.stringify({ location: false }),
        publisherId(privateActivity),
      );
      await viewer
        .post('/api/location/selected-city')
        .send({ city: 'Bengaluru', countryCode: 'IN' })
        .expect(201);

      for (const path of ['/api/trips', '/api/quickies']) {
        const nearest = await viewer
          .get(`${path}?originCity=All&latitude=13&longitude=77.6`)
          .expect(200);
        assert.equal(nearest.body[0].title, remoteActivity);
        assert.equal(
          nearest.body.find(
            (item: { title: string }) => item.title === privateActivity,
          ).distanceKm,
          null,
        );

        const within = await viewer
          .get(`${path}?originCity=Bengaluru&originCountry=IN&radiusKm=50`)
          .expect(200);
        assert.ok(titles(within.body).includes(remoteActivity));
        assert.ok(!titles(within.body).includes(privateActivity));
        assert.ok(titles(within.body).includes(cityFallbackActivity));

        const empty = await viewer
          .get(`${path}?originCity=London&originCountry=GB&radiusKm=5`)
          .expect(200);
        assert.deepEqual(empty.body, []);

        const anyDistance = await viewer
          .get(
            `${path}?aroundYou=true&originCity=London&originCountry=GB&radiusKm=0`,
          )
          .expect(200);
        assert.ok(titles(anyDistance.body).includes(remoteActivity));
        assert.ok(!titles(anyDistance.body).includes(privateActivity));

        const oneKilometer = await viewer
          .get(`${path}?aroundYou=true&latitude=13&longitude=77.6&radiusKm=1`)
          .expect(200);
        assert.deepEqual(titles(oneKilometer.body), [remoteActivity]);
      }

      db.prepare('DELETE FROM user_selected_cities WHERE user_id = ?').run(
        publisherId(cityFallbackActivity),
      );
      db.prepare('DELETE FROM user_locations WHERE user_id = ?').run(
        publisherId(remoteActivity),
      );
      db.prepare("UPDATE users SET preferences = '{}' WHERE id = ?").run(
        publisherId(privateActivity),
      );
    },
  );

  const expected = [
    'Closer and highly rated',
    'Both kinds of tags',
    'Activity tags only',
    'Publisher tags only',
    'Far but highly rated',
    'Location unavailable',
  ];
  const discover = await viewer
    .get('/api/trips/nearby?city=All&recommended=true')
    .expect(200);
  assert.deepEqual(titles(discover.body.trips), expected);
  const quickieFeed = await viewer
    .get('/api/quickies?city=All&recommended=true')
    .expect(200);
  assert.deepEqual(titles(quickieFeed.body), expected);
  const filtered = await viewer
    .get('/api/quickies?city=Bengaluru&recommended=true')
    .expect(200);
  assert.deepEqual(titles(filtered.body), expected.slice(0, 4));

  // A consented position supersedes the profile city, and applies to both feeds.
  const refreshed = await viewer
    .post('/api/auth/location')
    .send({ latitude: 51.5, longitude: -0.1 })
    .expect(201);
  assert.equal(refreshed.body.location.countryCode, 'GB');
  assert.equal(refreshed.body.location.timezone, 'Europe/London');
  assert.deepEqual(refreshed.body.location.currencies, ['GBP']);
  const account = await viewer.get('/api/auth/me').expect(200);
  assert.deepEqual(account.body.user.location, refreshed.body.location);
  const rankedFromGps = await viewer
    .get('/api/trips/nearby?city=All&recommended=true')
    .expect(200);
  assert.equal(rankedFromGps.body.trips[0].title, 'Far but highly rated');
  const fromQuery = await viewer
    .get('/api/quickies?city=All&recommended=true&latitude=13&longitude=77.6')
    .expect(200);
  assert.equal(fromQuery.body[0].title, 'Closer and highly rated');
  assert.equal(fromQuery.body.length, 4);
  assert.equal(typeof fromQuery.body[0].distanceKm, 'number');
  await viewer.get('/api/quickies?recommended=true&latitude=13').expect(400);
  await viewer
    .post(`/api/settings/blocks/${blockedPublisher}/block`)
    .send({})
    .expect(201);
  const afterBlock = await viewer
    .get('/api/quickies?recommended=true')
    .expect(200);
  assert.ok(!titles(afterBlock.body).includes('Far but highly rated'));
  const discoverAfterBlock = await viewer
    .get('/api/trips/nearby?recommended=true')
    .expect(200);
  assert.ok(
    !titles(discoverAfterBlock.body.trips).includes('Far but highly rated'),
  );

  await t.test(
    'Around you excludes the viewer’s own posts and returns only nearby publishers',
    async () => {
      const currentViewer = {
        id: viewerId,
        name: 'Traveler',
        city: 'Bengaluru',
      };
      const ownTitle = 'My own nearby plan';
      community.publish(
        {
          title: ownTitle,
          organizer: currentViewer.name,
          origin: 'Delhi',
          location: 'London',
          startDate: '2099-01-01',
          tags: ['Nature'],
        },
        currentViewer,
      );
      quickies.create(
        {
          title: ownTitle,
          description: 'A day out with friends.',
          city: 'London',
          tags: ['Art'],
        },
        currentViewer,
      );
      db.prepare(
        'UPDATE user_locations SET latitude = ?, longitude = ? WHERE user_id = ?',
      ).run(13, 77.6, viewerId);
      db.prepare(
        'INSERT INTO user_locations (user_id, latitude, longitude) SELECT id, ?, ? FROM users WHERE name = ?',
      ).run(13, 77.6, 'Activity tags only');

      for (const path of ['/api/trips', '/api/quickies']) {
        const nearby = await viewer.get(`${path}?aroundYou=true`).expect(200);
        assert.equal(nearby.body.length, 4);
        assert.equal(nearby.body[0].title, 'Activity tags only');
        assert.ok(!titles(nearby.body).includes(ownTitle));
        assert.ok(!titles(nearby.body).includes('Location unavailable'));
      }
    },
  );
});
