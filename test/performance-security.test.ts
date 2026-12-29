import { registerAccount } from './auth-helpers';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { get, request as httpRequest } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { TRIPS_DATABASE } from '../src/trips/trips.service';

test('public feeds negotiate compression and unsafe request bodies are rejected early', async (t) => {
  const db = new DatabaseSync(':memory:');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  const app = module.createNestApplication();
  t.after(() => app.close());
  configureApp(app);
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  const agent = request.agent(app.getHttpServer());
  agent.set('X-Earth-Client', 'web');
  const account = {
    name: 'Alex',
    city: 'Kyoto',
    email: 'alex@compression.test',
    password: 'compression-test-password',
  };
  await registerAccount(agent, account).expect(201);
  await agent
    .post('/api/trips')
    .send({
      title: 'Explore the old town',
      description: 'Explore the history and museums. '.repeat(50),
      origin: 'Osaka',
      location: 'Kyoto',
      organizer: 'Alex',
      startDate: '2099-09-01',
    })
    .expect(201);

  const plain = await fetch(`${base}/api/trips`, {
    headers: { 'Accept-Encoding': 'identity' },
  });
  const input = Buffer.from(await plain.arrayBuffer());
  assert.ok(input.length > 1024);
  assert.equal(plain.headers.get('content-encoding'), null);
  for (const [encoding, decode] of [
    ['br', brotliDecompressSync],
    ['gzip', gunzipSync],
  ] as const) {
    const reply = await new Promise<{
      data: Buffer;
      encoding: string | undefined;
    }>((resolve, reject) => {
      get(
        `${base}/api/trips`,
        { headers: { 'Accept-Encoding': encoding } },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () =>
            resolve({
              data: Buffer.concat(chunks),
              encoding: response.headers['content-encoding'],
            }),
          );
        },
      ).on('error', reject);
    });
    assert.equal(reply.encoding, encoding);
    assert.ok(
      reply.data.length < input.length,
      reply.data.subarray(0, 80).toString(),
    );
    assert.deepEqual(decode(reply.data), input);
  }
  const session = await agent
    .get('/api/trips')
    .set('Accept-Encoding', 'gzip')
    .expect(200);
  assert.equal(session.headers['content-encoding'], undefined);
  const lookup = await agent
    .get('/api/trips')
    .query({ location: "' OR 1=1 --" })
    .expect(200);
  assert.deepEqual(lookup.body, []);

  const zip = gzipSync(JSON.stringify({ ...account, name: 'x'.repeat(70000) }));
  await agent
    .post('/api/auth/login')
    .set('Content-Encoding', 'gzip')
    .set('Content-Type', 'application/octet-stream')
    .send(zip)
    .expect(415);
  await agent
    .post('/api/auth/login')
    .send({ ...account, password: 'x'.repeat(35000) })
    .expect(413);
  await agent.get(`/api/trips?location=${'x'.repeat(4096)}`).expect(414);
  await agent.post('/api/auth/sign-up/email').send(account).expect(404);
  const chunked = await new Promise<number | undefined>((resolve, reject) => {
    const upload = httpRequest(
      `${base}/api/photos`,
      {
        method: 'POST',
        headers: { 'X-Earth-Client': 'web', 'Transfer-Encoding': 'chunked' },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    upload.on('error', reject);
    upload.end('body');
  });
  assert.equal(chunked, 411);
  await agent
    .post('/api/photos')
    .field('extra', 'unexpected')
    .attach('photo', Buffer.from('data'), 'photo.png')
    .expect(400);

  let limited = false;
  for (let count = 0; count < 361 && !limited; count++) {
    const result = await request(app.getHttpServer())
      .get(`/api/unmatched-${count}`)
      .set('X-Forwarded-For', `198.51.100.${(count % 254) + 1}`);
    if (result.status === 429) {
      assert.ok(Number(result.headers['retry-after']) > 0);
      limited = true;
    }
  }
  assert.ok(
    limited,
    'untrusted forwarding headers must not bypass the early request limit',
  );
});
