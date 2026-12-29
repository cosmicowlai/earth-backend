import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import sharp from 'sharp';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import { registerAccount } from './auth-helpers';

test('Magnet matches and releases both peers together, and promotes accepted requests', async (t) => {
  const db = new DatabaseSync(':memory:');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  const app = module.createNestApplication();
  t.after(() => app.close());
  configureApp(app);
  await app.init();

  async function signup(name: string, email: string) {
    const agent = request.agent(app.getHttpServer());
    agent.set('X-Earth-Client', 'web');
    const { body } = await registerAccount(agent, {
      email,
      name,
      city: 'Kyoto',
      password: 'magnet-test-password',
    }).expect(201);
    return {
      agent,
      id: body.id as string,
      prefs: (patch: object) =>
        agent.post('/api/settings').send(patch).expect(201),
      location: (longitude: number) =>
        agent
          .post('/api/magnet/location')
          .send({ latitude: 0, longitude })
          .expect(201),
      pulls: () => agent.get('/api/magnet/pulls').expect(200),
    };
  }
  const alice = await signup('Alice Adams', 'alice@magnet.test');
  const bob = await signup('Bob Baker', 'bob@magnet.test');
  const casey = await signup('Casey Clark', 'casey@magnet.test');

  assert.deepEqual((await alice.pulls()).body, { enabled: false, threads: [] });
  assert.equal(
    (await alice.agent.get('/api/settings').expect(200)).body.magnetRelease,
    'week',
  );
  await alice.agent
    .post('/api/settings')
    .send({ magnetRadiusKm: 0 })
    .expect(400);
  await alice.prefs({
    magnetMode: true,
    magnetRadiusKm: 1,
    magnetRelease: 'out-of-range',
  });
  await bob.prefs({
    magnetMode: true,
    magnetRadiusKm: 5,
    magnetRelease: 'never',
  });
  await alice.location(0);
  await bob.location(0.02);
  const empty = async () => {
    assert.deepEqual((await alice.pulls()).body.threads, []);
    assert.deepEqual((await bob.pulls()).body.threads, []);
  };
  await empty();

  async function matched() {
    const [first] = (await alice.pulls()).body.threads;
    const [second] = (await bob.pulls()).body.threads;
    assert.equal(first.id, second.id);
    assert.equal(first.otherName, 'BB');
    assert.equal(second.otherName, 'AA');
    assert.equal(first.distanceKm, null);
    assert.equal(second.distanceKm, null);
    return first.id as string;
  }

  await bob.location(0.005);
  const first = await matched();
  await bob.location(0.02);
  await empty();
  await alice.agent.get(`/api/magnet/pulls/${first}`).expect(404);
  await alice.prefs({ magnetRelease: 'day' });
  await bob.location(0.005);
  const expiring = await matched();
  assert.notEqual(expiring, first);
  const ciphertext = `e2ee:v1:${randomBytes(12).toString('base64url')}:${randomBytes(48).toString('base64url')}`;
  const pull = (id: string) => `/api/magnet/pulls/${id}`;
  await alice.agent
    .post(`${pull(expiring)}/request`)
    .send({ text: ciphertext })
    .expect(201);
  // A timed pull survives leaving range, while its displayed distance follows movement.
  await bob.location(0.02);
  assert.equal(await matched(), expiring);
  db.prepare(
    'UPDATE magnet_locations SET observed_at = ? WHERE user_id = ?',
  ).run(Date.now() - 16 * 60_000, bob.id);
  assert.equal(await matched(), expiring);
  await bob.location(0.005);
  db.prepare('UPDATE magnet_pulls SET appeared_at = ? WHERE id = ?').run(
    Date.now() - 86_400_001,
    expiring,
  );
  await bob.agent
    .post(`${pull(expiring)}/respond`)
    .send({ status: 'accepted' })
    .expect(404);
  await empty();
  await bob.location(0.005);
  await empty();

  await bob.location(0.02);
  await bob.location(0.005);
  const accepted = await matched();
  await casey.agent.get(pull(accepted)).expect(404);
  const photoId = randomUUID();
  const original = await sharp({
    create: { width: 100, height: 100, channels: 3, background: '#172a3d' },
  })
    .webp()
    .toBuffer();
  db.prepare('INSERT INTO photos (id, user_id, data) VALUES (?, ?, ?)').run(
    photoId,
    bob.id,
    original,
  );
  const originalUrl = `/api/media/${photoId}`;
  db.prepare(
    `INSERT INTO profiles (user_id, avatar_url, cover_url) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET avatar_url = excluded.avatar_url, cover_url = excluded.cover_url`,
  ).run(bob.id, originalUrl, originalUrl);
  const limited = (await alice.agent.get(pull(accepted)).expect(200)).body;
  for (const url of [limited.otherUser.avatarUrl, limited.otherUser.coverUrl]) {
    assert.notEqual(url, originalUrl);
    const blurred = await alice.agent
      .get(url)
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    assert.equal((await sharp(blurred.body).metadata()).width, 100);
    await casey.agent.get(url).expect(404);
  }
  const profile = (
    await alice.agent.get(`${pull(accepted)}/profile`).expect(200)
  ).body;
  assert.equal(profile.name, 'BB');
  assert.equal(profile.avatarUrl, limited.otherUser.avatarUrl);
  assert.equal(profile.coverUrl, limited.otherUser.coverUrl);
  assert.equal(profile.pullRequest, null);
  await casey.agent.get(`${pull(accepted)}/profile`).expect(404);
  await bob.prefs({ profilePicture: false });
  assert.equal(
    (await alice.agent.get(pull(accepted)).expect(200)).body.otherUser
      .avatarUrl,
    null,
  );
  assert.equal(limited.otherUser.name, 'BB');
  assert.equal(limited.otherUser.city, undefined);
  assert.deepEqual(limited.messages, []);
  await alice.agent
    .post(`${pull(accepted)}/request`)
    .send({ text: ciphertext })
    .expect(201);
  await bob.agent
    .post(`${pull(accepted)}/request`)
    .send({ text: ciphertext })
    .expect(409);
  await alice.agent
    .post(`${pull(accepted)}/respond`)
    .send({ status: 'accepted' })
    .expect(403);
  assert.deepEqual(
    (await alice.agent.get('/api/messages').expect(200)).body,
    [],
  );
  const pendingProfile = (
    await bob.agent.get(`${pull(accepted)}/profile`).expect(200)
  ).body;
  assert.equal(pendingProfile.name, 'AA');
  assert.equal(pendingProfile.pullRequest.isRecipient, true);
  const pending = (await bob.agent.get(pull(accepted)).expect(200)).body;
  assert.equal(pending.messageRequest.isRecipient, true);
  assert.equal(pending.messages[0].senderName, 'AA');
  assert.equal(pending.canReply, false);
  await bob.agent
    .post(`${pull(accepted)}/respond`)
    .send({ status: 'accepted' })
    .expect(201);
  await empty();
  const inbox = (
    await alice.agent.get('/api/messages?grouped=true').expect(200)
  ).body;
  assert.equal(inbox[0].id, accepted);
  assert.equal(inbox[0].approved, true);
  const conversation = (
    await bob.agent.get(`/api/messages/${accepted}?grouped=true`).expect(200)
  ).body;
  assert.equal(conversation.otherUser.name, 'Alice Adams');
  assert.equal(conversation.messages[0].text, ciphertext);
  assert.equal(conversation.canReply, true);
  await alice.agent
    .post(`/api/messages/${accepted}`)
    .send({ text: ciphertext })
    .expect(201);

  const drew = await signup('Drew Davis', 'drew@magnet.test');
  const evan = await signup('Evan Evans', 'evan@magnet.test');
  const peers = [casey, drew, evan];
  for (const [index, peer] of peers.entries()) {
    await peer.prefs({ magnetMode: true });
    await peer.location(-0.006 - index * 0.0005);
  }
  const beforeReset = (await alice.pulls()).body.threads;
  assert.equal(beforeReset.length, 3);
  const incoming = beforeReset.find(
    ({ otherName }: { otherName: string }) => otherName === 'CC',
  ).id as string;
  const outgoing = beforeReset.find(
    ({ otherName }: { otherName: string }) => otherName === 'DD',
  ).id as string;
  await casey.agent
    .post(`${pull(incoming)}/request`)
    .send({ text: ciphertext })
    .expect(201);
  await alice.agent
    .post(`${pull(outgoing)}/request`)
    .send({ text: ciphertext })
    .expect(201);
  await alice.prefs({ magnetMode: false });
  assert.deepEqual((await alice.pulls()).body, { enabled: false, threads: [] });
  for (const peer of peers) {
    const ids = (await peer.pulls()).body.threads.map(
      ({ id }: { id: string }) => id,
    );
    assert.ok(beforeReset.every(({ id }: { id: string }) => !ids.includes(id)));
  }
  await drew.agent
    .post(`${pull(outgoing)}/respond`)
    .send({ status: 'accepted' })
    .expect(404);
  await casey.agent.get(pull(incoming)).expect(404);
  await alice.agent
    .post(`/api/messages/${accepted}`)
    .send({ text: ciphertext })
    .expect(201);
  await bob.agent.get(`/api/messages/${accepted}`).expect(200);

  await alice.prefs({ magnetMode: true });
  assert.deepEqual((await alice.pulls()).body.threads, []);
  await alice.location(0);
  const newPulls = (await alice.pulls()).body.threads;
  assert.equal(newPulls.length, 3);
  for (const fresh of newPulls) {
    assert.equal(fresh.last, null);
    assert.ok(beforeReset.every(({ id }: { id: string }) => id !== fresh.id));
  }
  for (const peer of peers) await peer.prefs({ magnetMode: false });

  db.prepare(
    `INSERT INTO private_verifications (user_id, id, status, submitted_at)
    VALUES (?, ?, 'accepted', ?)`,
  ).run(alice.id, randomUUID(), new Date().toISOString());
  await alice.prefs({ gender: 'woman', vixenMode: true });
  await casey.prefs({ magnetMode: true, gender: 'man' });
  await casey.location(-0.008);
  assert.deepEqual((await casey.pulls()).body.threads, []);
  assert.deepEqual((await alice.pulls()).body.threads, []);
  await casey.prefs({ gender: 'woman' });

  await casey.location(-0.008);
  const [declined] = (await casey.pulls()).body.threads;
  await casey.agent
    .post(`${pull(declined.id)}/request`)
    .send({ text: ciphertext })
    .expect(201);
  await alice.agent
    .post(`${pull(declined.id)}/respond`)
    .send({ status: 'declined' })
    .expect(201);
  await casey.location(-0.02);
  await casey.location(-0.008);
  assert.deepEqual((await casey.pulls()).body.threads, []);
  await empty();

  await casey.prefs({ magnetRadiusKm: 5 });
  const [reported] = (await casey.pulls()).body.threads;
  assert.equal(reported.otherName, 'BB');
  await casey.agent
    .post(`/api/profiles/${bob.id}/report`)
    .send({ text: 'Test report' })
    .expect(201);
  assert.deepEqual((await casey.pulls()).body.threads, []);
  await empty();
});
