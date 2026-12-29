import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DatabaseSync } from 'node:sqlite';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { validateEnvironment } from '../src/config/environment';

let app: INestApplication;
before(async () => {
  const module = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(new DatabaseSync(':memory:'))
    .compile();
  app = module.createNestApplication();
  configureApp(app);
  await app.init();
});
after(async () => {
  await app?.close();
});

test('live and ready probes', async () => {
  await request(app.getHttpServer())
    .get('/api/health/live')
    .expect(200, { status: 'ok' });
  await request(app.getHttpServer())
    .get('/api/health/ready')
    .expect(200, { status: 'ready' });
});
test('readiness fails while storage is read only', async () => {
  const db = app.get<DatabaseSync>(TRIPS_DATABASE);
  db.exec('PRAGMA query_only=ON');
  try {
    await request(app.getHttpServer()).get('/api/health/ready').expect(503);
  } finally {
    db.exec('PRAGMA query_only=OFF');
  }
});
test('health endpoint returns status and security headers', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/health')
    .set('Origin', 'http://localhost:5173')
    .expect(200);
  assert.deepEqual(response.body, { status: 'ok' });
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(
    response.headers['access-control-allow-origin'],
    'http://localhost:5173',
  );
});

test('untrusted origins do not receive a matching CORS permission', async () => {
  const response = await request(app.getHttpServer())
    .get('/api/health')
    .set('Origin', 'https://untrusted.example')
    .expect(200);
  assert.notEqual(
    response.headers['access-control-allow-origin'],
    'https://untrusted.example',
  );
});

test('unknown routes return 404', async () => {
  await request(app.getHttpServer()).get('/api/missing').expect(404);
});

test('invalid configuration fails early', () => {
  for (const port of ['0', '65536', 'abc', '1.5']) {
    assert.throws(() => validateEnvironment({ PORT: port }), /PORT/);
  }
  assert.throws(() => validateEnvironment({ NODE_ENV: 'invalid' }), /NODE_ENV/);
  assert.throws(
    () => validateEnvironment({ FRONTEND_ORIGIN: 'https://example.com/path' }),
    /FRONTEND_ORIGIN/,
  );
});

test('requests over the configured limit receive 429', async () => {
  // Earlier tests use the same IP; enough requests always reach the limit.
  let lastStatus = 0;
  for (let count = 0; count < 101; count++) {
    lastStatus = (await request(app.getHttpServer()).get('/api/health')).status;
  }
  assert.equal(lastStatus, 429);
});
