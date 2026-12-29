import { registerAccount } from './auth-helpers';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { MessagingKeys } from '../src/community/message-encryption';
import { validateEnvironment } from '../src/config/environment';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { TRIPS_DATABASE } from '../src/trips/trips.service';

async function messagingApp(t: TestContext, encryptionEnabled: boolean) {
  const db = new DatabaseSync(':memory:');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .overrideProvider(MessagingKeys)
    .useFactory({
      factory: () =>
        new MessagingKeys(
          db,
          new ConfigService({ MESSAGING_E2EE: encryptionEnabled }),
        ),
    })
    .compile();
  const app = module.createNestApplication();
  t.after(() => app.close());
  configureApp(app);
  await app.init();
  const server = app.getHttpServer();
  async function signup(name: string) {
    const agent = request.agent(server);
    agent.set('X-Earth-Client', 'web');
    const { body } = await registerAccount(agent, {
      email: `${name}@encryption.test`,
      password: 'a-test-password',
      name,
      city: 'Kyoto',
    }).expect(201);
    return { agent, id: body.id as string };
  }
  return { db, server, signup };
}

test('messaging API pins public keys and accepts only ciphertext for user-authored chat', async (t) => {
  const { db, server, signup } = await messagingApp(t, true);
  const alice = await signup('Alice');
  const bob = await signup('Bob');
  const publicKey = createECDH('prime256v1')
    .generateKeys()
    .toString('base64url');
  const replacement = createECDH('prime256v1')
    .generateKeys()
    .toString('base64url');
  const aliceKey = `/api/messaging-keys/${alice.id}`;
  await request(server).get(aliceKey).expect(401);
  await alice.agent
    .post(aliceKey)
    .set('Origin', 'https://other.example')
    .send({ publicKey })
    .expect(403);
  await bob.agent.post(aliceKey).send({ publicKey }).expect(403);
  await alice.agent
    .post(aliceKey)
    .send({ publicKey: 'A'.repeat(87) })
    .expect(400);
  await alice.agent.post(aliceKey).send({ publicKey }).expect(201);
  await alice.agent.post(aliceKey).send({ publicKey }).expect(201);
  await alice.agent.post(aliceKey).send({ publicKey: replacement }).expect(409);
  const key = await bob.agent
    .get(aliceKey)
    .expect('Cache-Control', 'no-store')
    .expect(200);
  assert.equal(key.body.publicKey, publicKey);

  const ciphertext = () =>
    `e2ee:v1:${randomBytes(12).toString('base64url')}:${randomBytes(48).toString('base64url')}`;
  await bob.agent
    .post('/api/quickies')
    .send({
      title: 'Coffee for two',
      description: 'Meet at a neighborhood cafe for coffee.',
      city: 'Kyoto',
      tags: ['Cafe Hopping'],
    })
    .expect(201);
  const first = ciphertext();
  const profileRequest = `/api/profiles/${bob.id}/message-request`;
  await alice.agent
    .post(profileRequest)
    .send({ text: 'Private message' })
    .expect(400);
  await alice.agent
    .post(profileRequest)
    .send({ text: 'e2ee:v1:invalid' })
    .expect(400);
  const { body } = await alice.agent
    .post(profileRequest)
    .send({ text: first })
    .expect(201);
  const path = `/api/messages/${body.threadId}`;
  const decide = `/api/activity-requests/${body.threadId}/respond`;
  await bob.agent
    .post(decide)
    .send({ status: 'accepted', text: 'Private text' })
    .expect(400);
  await bob.agent.post(decide).send({ status: 'accepted' }).expect(201);
  await alice.agent.post(path).send({ text: 'Cleartext reply' }).expect(400);
  const reply = ciphertext();
  const initial = await bob.agent.get(path).expect(200);
  await alice.agent
    .post(path)
    .send({ text: reply, replyTo: initial.body.messages[0].id })
    .expect(201);
  const thread = await bob.agent
    .get(path)
    .expect('Cache-Control', 'no-store')
    .expect(200);
  assert.equal(thread.body.messages[0].text, first);
  assert.equal(thread.body.messages.at(-1).text, reply);
  assert.equal(thread.body.messages.at(-1).reply.text, first);
  assert.equal(thread.body.messages.at(-1).reply.senderId, alice.id);
  assert.deepEqual(
    db
      .prepare(
        "SELECT text FROM quickie_messages WHERE text LIKE 'e2ee:%' ORDER BY id",
      )
      .all()
      .map((row) => row.text),
    [first, reply],
  );
});

test('plaintext testing mode supports contact, rejection, and private and group chat without keys', async (t) => {
  const { db, server, signup } = await messagingApp(t, false);
  await request(server)
    .get('/api/messaging-config')
    .expect(200, { encryptionEnabled: false });
  const publisher = await signup('Publisher');
  const guest = await signup('Guest');
  const requester = await signup('Requester');
  const { body: activity } = await publisher.agent
    .post('/api/quickies')
    .send({
      title: 'Group coffee',
      description: 'Meet at a neighborhood cafe for coffee.',
      city: 'Kyoto',
      tags: ['Cafe Hopping'],
      groupSize: 4,
    })
    .expect(201);
  const messagePath = `/api/quickies/${activity.id}/message`;
  const { body: accepted } = await guest.agent
    .post(messagePath)
    .send({ text: 'Could I join?' })
    .expect(201);
  const { body: declined } = await requester.agent
    .post(messagePath)
    .send({ text: 'Could I also join?' })
    .expect(201);
  const reason = 'There is a scheduling conflict.';
  await publisher.agent
    .post(`/api/activity-requests/${declined.id}/respond`)
    .send({ status: 'declined', text: reason })
    .expect(201);
  assert.equal(
    (
      await requester.agent.get(`/api/messages/${declined.id}`).expect(200)
    ).body.messages.at(-1).text,
    reason,
  );
  await publisher.agent
    .post(`/api/activity-requests/${accepted.id}/respond`)
    .send({ status: 'accepted' })
    .expect(201);
  const requests = await publisher.agent
    .get(`/api/quickies/${activity.id}/requests`)
    .expect(200);
  assert.deepEqual(
    requests.body.map(({ id, status }) => ({ id, status })),
    [{ id: accepted.id, status: 'accepted' }],
  );
  await guest.agent
    .post(`/api/messages/${accepted.id}`)
    .send({ text: 'Thanks for accepting!' })
    .expect(201);
  const room = `/api/messages/${activity.id}`;
  await requester.agent
    .post(`${room}/group`)
    .send({ text: 'Outside the group', keys: {} })
    .expect(404);
  await publisher.agent
    .post(`${room}/group`)
    .send({ text: 'Welcome to the group!', keys: {} })
    .expect(201);
  const group = await guest.agent.get(room).expect(200);
  assert.equal(group.body.messages[0].text, 'Welcome to the group!');
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM messaging_keys').get()?.n,
    0,
  );
});

test('messaging encryption is opt-in, including in production', () => {
  const production = {
    NODE_ENV: 'production',
    FRONTEND_ORIGIN: 'https://earth.example',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    AUTH_PHONE_IDENTITY_SECRET: 'y'.repeat(32),
    BREVO_API_KEY: 'test',
    MSG91_AUTH_KEY: 'test',
    MSG91_AUTH_TEMPLATE_ID: 'test',
    AUTH_FROM_EMAIL: 'test@example.com',
  };
  assert.equal(validateEnvironment({}).MESSAGING_E2EE, false);
  assert.equal(validateEnvironment(production).MESSAGING_E2EE, false);
  assert.equal(
    validateEnvironment({ ...production, MESSAGING_E2EE: 'true' })
      .MESSAGING_E2EE,
    true,
  );
});
