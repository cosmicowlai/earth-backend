import { purgeExpiredData } from '../src/community/retention';
import {
  codeProof,
  registerWithProof,
  verifySignupProof,
} from './auth-helpers';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { TRIPS_DATABASE } from '../src/trips/trips.service';

test('local moderation blocks listed phrases and keeps photos private until approved', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'earth-moderation-'));
  const databasePath = join(directory, 'trips.sqlite');
  const db = new DatabaseSync(databasePath);
  const env = {
    MODERATION_REQUIRE_PHOTO_REVIEW: 'true',
    MODERATION_BLOCKED_PHRASES: 'flagged',
  };
  const previous = Object.fromEntries(
    Object.keys(env).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, env);

  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  const app = module.createNestApplication();
  t.after(async () => {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  configureApp(app);
  await app.init();

  function review(...args: string[]) {
    return execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/moderate-photos.ts', ...args],
      {
        env: { ...process.env, TRIPS_DATABASE_PATH: databasePath },
        encoding: 'utf8',
      },
    );
  }

  const agent = request.agent(app.getHttpServer());
  agent.set('X-Earth-Client', 'web');
  const account = {
    name: 'Alex',
    city: 'Kyoto',
    email: 'alex@moderation.test',
    password: 'moderation-test-password',
  };
  const proof = await codeProof(agent, { email: account.email });
  const {
    body: { signupToken },
  } = await verifySignupProof(agent, proof).expect(201);
  await registerWithProof(agent, {
    ...account,
    signupToken,
    name: 'FLAGGED',
  }).expect(403);
  const signup = await registerWithProof(agent, {
    ...account,
    signupToken,
  }).expect(201);
  const profile = `/api/profiles/${signup.body.id}`;
  await agent
    .post(profile)
    .send({ bio: 'I like hiking.', interests: [] })
    .expect(201);
  await agent
    .post(profile)
    .send({ bio: 'ＦＬＡ\u200bＧＧＥＤ', interests: [] })
    .expect(403);
  assert.equal(
    (await agent.get(profile).expect(200)).body.bio,
    'I like hiking.',
  );

  const trip = {
    title: 'Visit the old town',
    origin: 'Osaka',
    location: 'Kyoto',
    organizer: 'Alex',
    startDate: '2099-09-01',
    requirements: 'FLAGGED',
  };
  await agent.post('/api/trips').send(trip).expect(403);
  const quickie = {
    title: 'An afternoon of art',
    city: 'Kyoto',
    description: 'Visit the local galleries.',
    tags: ['Art'],
  };
  await agent
    .post('/api/quickies')
    .send({ ...quickie, description: 'FLAGGED description' })
    .expect(403);

  const image = sharp({
    create: { width: 24, height: 24, channels: 3, background: '#245443' },
  });
  const png = await image.clone().png().toBuffer();
  const upload = await agent
    .post('/api/photos')
    .attach('photo', png, 'photo.png')
    .expect(201);
  const url = upload.body.url;
  const id = url.split('/').at(-1);
  assert.equal(upload.body.status, 'pending');

  const guest = request(app.getHttpServer());
  await guest.get(url).expect(404);
  await agent.get(url).expect('Cache-Control', 'private, no-store').expect(200);
  await agent
    .post(profile)
    .send({ bio: '', interests: [], coverUrl: url })
    .expect(409);
  await agent
    .post('/api/quickies')
    .send({ ...quickie, photos: [url] })
    .expect(409);
  assert.equal(
    db.prepare('SELECT count(*) AS count FROM quickies').get()?.count,
    0,
  );
  assert.ok(review('list').includes(id));
  const previewPath = join(directory, 'review.webp');
  review('export', id, previewPath);
  assert.equal(
    (await sharp(readFileSync(previewPath)).metadata()).format,
    'webp',
  );
  review('approve', id);

  const repeated = await agent
    .post('/api/photos')
    .attach('photo', png, 'photo.png')
    .expect(201);
  assert.deepEqual(repeated.body, { url, status: 'approved' });
  await guest.get(url).expect('Cache-Control', 'private, no-store').expect(200);
  await agent
    .post(profile)
    .send({ bio: '', interests: [], avatarUrl: url })
    .expect(201);
  await agent
    .post('/api/quickies')
    .send({ ...quickie, photos: [url] })
    .expect(201);
  await agent
    .post('/api/trips')
    .send({ ...trip, requirements: '', photos: [url] })
    .expect(201);
  review('reject', id);
  await guest.get(url).expect(404);
  assert.equal(
    db.prepare('SELECT 1 FROM photos WHERE id = ?').get(id),
    undefined,
  );
  assert.equal(
    db
      .prepare('SELECT avatar_url FROM profiles WHERE user_id = ?')
      .get(signup.body.id)?.avatar_url,
    null,
  );
  for (const query of [
    "SELECT 1 FROM trips, json_each(trips.details, '$.photos') WHERE value = ?",
    'SELECT 1 FROM quickies, json_each(quickies.photos) WHERE value = ?',
  ])
    assert.equal(db.prepare(query).get(url), undefined);

  const legacyId = randomUUID();
  db.prepare('INSERT INTO photos (id, user_id, data) VALUES (?, ?, ?)').run(
    legacyId,
    signup.body.id,
    await image.webp().toBuffer(),
  );
  const legacyUrl = `/api/media/${legacyId}`;
  await agent
    .post(profile)
    .send({ bio: '', interests: [], coverUrl: legacyUrl })
    .expect(409);
  review('reject', legacyId);
  await guest.get(legacyUrl).expect(404);
  await agent
    .post(profile)
    .send({ bio: '', interests: [], coverUrl: legacyUrl })
    .expect(400);

  const { body: published } = await agent
    .post('/api/trips')
    .send({
      ...trip,
      startDate: '2099-10-01',
      requirements: 'Bring a water bottle.',
    })
    .expect(201);
  const reportPath = `/api/reports/trips/${published.id}`;
  await guest
    .post(reportPath)
    .set('X-Earth-Client', 'web')
    .send({ text: 'Safety concern' })
    .expect(401);
  await agent.post(reportPath).send({ text: 'Safety concern' }).expect(400);
  const reporter = request.agent(app.getHttpServer());
  reporter.set('X-Earth-Client', 'web');
  const reporterEmail = 'reporter@moderation.test';
  const reporterProof = await codeProof(reporter, { email: reporterEmail });
  await registerWithProof(reporter, {
    ...reporterProof,
    name: 'Other traveler',
    email: reporterEmail,
  }).expect(201);
  await reporter.post(reportPath).send({ text: 'Safety concern' }).expect(201);
  assert.equal(
    db
      .prepare('SELECT reason FROM content_reports WHERE target_id = ?')
      .get(published.id)?.reason,
    'Safety concern',
  );
  const moderation = (...args: string[]) =>
    execFileSync(
      process.execPath,
      ['--import', 'tsx', 'scripts/moderate-content.ts', ...args],
      {
        env: { ...process.env, TRIPS_DATABASE_PATH: databasePath },
        encoding: 'utf8',
      },
    );
  assert.ok(moderation('list').includes(published.id));
  moderation('remove', 'trips', published.id);
  assert.ok(!moderation('list').includes(published.id));
  assert.equal(
    db.prepare('SELECT cancellation FROM trips WHERE id = ?').get(published.id)
      ?.cancellation,
    'Plan no longer available.',
  );

  const old = new Date(Date.now() - 181 * 86_400_000).toISOString();
  db.prepare(
    'UPDATE moderation_decisions SET decided_at = ? WHERE target_id = ?',
  ).run(old, published.id);
  db.prepare(
    'UPDATE content_reports SET created_at = ? WHERE target_id = ?',
  ).run(old, published.id);
  const orphan = randomUUID();
  db.prepare(
    'INSERT INTO photos (id, user_id, data, uploaded_at) VALUES (?, ?, ?, ?)',
  ).run(orphan, signup.body.id, png, old);
  purgeExpiredData(db);
  assert.equal(
    db.prepare('SELECT 1 FROM photos WHERE id = ?').get(orphan),
    undefined,
  );
  assert.equal(
    db
      .prepare('SELECT 1 FROM moderation_decisions WHERE target_id = ?')
      .get(published.id),
    undefined,
  );
  assert.equal(
    db
      .prepare('SELECT 1 FROM content_reports WHERE target_id = ?')
      .get(published.id),
    undefined,
  );

  moderation('suspend', 'profile', signup.body.id);
  await agent
    .post('/api/trips')
    .send({ ...trip, requirements: '' })
    .expect(401);
});
