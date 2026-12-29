import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import { DatabaseSync } from 'node:sqlite';
import { AppModule } from '../src/app.module';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import { PrivateVerifications } from '../src/community/private-verifications';
import { ProfilesService } from '../src/community/profiles.service';
import { RecommendationService } from '../src/community/recommendations';
import { CommunityService } from '../src/community/community.service';
import { resetDemoData } from '../src/demo/reset';
import { QuickiesService } from '../src/community/quickies.service';
import { AuthService, type User } from '../src/community/auth.service';
import { demoPassword } from '../src/demo/demo-data';
import { seedDemoData } from '../src/demo/seed';
import { validateEnvironment } from '../src/config/environment';

test('demo startup configuration is explicit and forbidden in production', () => {
  assert.equal(validateEnvironment({}).SEED_DEMO_DATA, false);
  assert.equal(
    validateEnvironment({ SEED_DEMO_DATA: 'true' }).SEED_DEMO_DATA,
    true,
  );
  assert.equal(
    validateEnvironment({ SEED_DEMO_DATA: 'false' }).SEED_DEMO_DATA,
    false,
  );
  assert.throws(
    () => validateEnvironment({ SEED_DEMO_DATA: 'yes' }),
    /SEED_DEMO_DATA/,
  );
  assert.throws(
    () =>
      validateEnvironment({
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: 'x'.repeat(32),
        SEED_DEMO_DATA: 'true',
      }),
    /disabled in production/,
  );
});

test('demo seed fills the database and preserves content on repeat runs', async () => {
  const db = new DatabaseSync(':memory:');
  const app = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  await app.init();
  try {
    await seedDemoData(app);
    const reviewer = app.get(PrivateVerifications);
    const adminIds = ['maya', 'moderator'].map(
      (name) =>
        db
          .prepare('SELECT id FROM users WHERE email = ?')
          .get(`${name}@demo.earth.test`)!.id as string,
    );
    for (const id of adminIds) {
      const inbox = reviewer.inbox(id);
      assert.equal(inbox.isModerator, true);
      assert.deepEqual(inbox.requests.map((request) => request.name).sort(), [
        'Iris Bennett',
        'Lina Costa',
        'Noor Hassan',
      ]);
    }
    for (const id of adminIds) {
      const cases = app.get(CommunityService).moderationInbox(id);
      assert.deepEqual(cases.map(({ kind }) => kind).sort(), [
        'direct_messages',
        'profiles',
        'reviews',
        'trips',
      ]);
      assert.equal(
        cases.find(({ kind }) => kind === 'trips')?.reports.length,
        2,
      );
    }
    const mayaProfile = app.get(ProfilesService).profile(adminIds[0]!, null);
    assert.equal(mayaProfile.age, null);
    assert.equal(mayaProfile.gender, 'woman');
    const aroundAmritsar = {
      aroundYou: 'true',
      originCity: 'Amritsar',
      originCountry: 'IN',
    } as const;
    const nearby = await app
      .get(RecommendationService)
      .byPublisherDistance(
        app.get(CommunityService).browse(aroundAmritsar, null),
        null,
        aroundAmritsar,
        null,
      );
    assert.deepEqual(nearby.map(({ title }) => title).sort(), [
      'An afternoon in Tarn Taran',
      'Kulcha and chai in Amritsar',
      'Sketching the lanes of old Amritsar',
    ]);
    const amritsarQuickies = app.get(QuickiesService).list('Amritsar');
    const nearbyQuickies = await app
      .get(RecommendationService)
      .byPublisherDistance(
        app.get(QuickiesService).list(),
        null,
        aroundAmritsar,
        null,
      );
    assert.equal(amritsarQuickies.length, 7);
    assert.deepEqual(
      nearbyQuickies.map(({ id }) => id).sort(),
      amritsarQuickies.map(({ id }) => id).sort(),
    );
    const mismatchedQuickies = db
      .prepare(
        `SELECT q.id FROM demo_seed_records d
      JOIN quickies q ON q.id = d.entity_id
      JOIN users u ON u.id = q.publisher_id
      WHERE d.key LIKE 'quickie:%' AND q.city != u.city COLLATE NOCASE`,
      )
      .all();
    assert.deepEqual(mismatchedQuickies, []);
    const tables = [
      'users',
      'profiles',
      'trips',
      'photos',
      'participants',
      'travel_requests',
      'threads',
      'messages',
      'trip_likes',
      'trip_views',
      'profile_reviews',
      'quickies',
      'quickie_threads',
      'quickie_messages',
      'direct_threads',
      'direct_messages',
      'magnet_pulls',
    ];
    const counts = () =>
      tables.map((table) =>
        Number(
          (
            db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
              n: number;
            }
          ).n,
        ),
      );
    const first = counts();
    first.forEach((count, index) =>
      assert.ok(count > 0, `${tables[index]} populated`),
    );
    const quickiesWithoutPhotos = db
      .prepare(
        'SELECT count(*) AS n FROM quickies WHERE json_array_length(photos) = 0',
      )
      .get();
    assert.equal(quickiesWithoutPhotos?.n, 0);
    const userAvatars = db
      .prepare(
        "SELECT count(DISTINCT avatar_url) AS n FROM profiles JOIN demo_seed_records ON entity_id = user_id WHERE key LIKE 'user:%'",
      )
      .get();
    assert.equal(userAvatars?.n, 9);
    const emptyInboxes = db
      .prepare(
        "SELECT u.id FROM users u WHERE u.email IN ('maya@demo.earth.test','aarav@demo.earth.test','sam@demo.earth.test','noor@demo.earth.test','noah@demo.earth.test','iris@demo.earth.test','ethan@demo.earth.test','lina@demo.earth.test') AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.host_id=u.id OR t.traveler_id=u.id)",
      )
      .all();
    assert.equal(emptyInboxes.length, 0);
    db.prepare(
      "UPDATE messages SET text='Edited preview message' WHERE id=(SELECT min(id) FROM messages)",
    ).run();
    await seedDemoData(app);
    assert.deepEqual(counts(), first);
    assert.ok(
      db
        .prepare("SELECT 1 FROM messages WHERE text='Edited preview message'")
        .get(),
    );
    const user = db
      .prepare(
        "SELECT id,name,city FROM users WHERE email = 'maya@demo.earth.test'",
      )
      .get() as User;
    const aarav = db
      .prepare("SELECT id FROM users WHERE email = 'aarav@demo.earth.test'")
      .get()?.id as string;
    db.prepare('UPDATE earth_auth_user SET emailVerified = 0 WHERE id = ?').run(
      user.id,
    );
    db.prepare(
      "DELETE FROM earth_auth_account WHERE userId = ? AND providerId = 'credential'",
    ).run(aarav);
    const expectedJoinedAt = app
      .get(ProfilesService)
      .profile(user.id, null).joinedAt;
    assert.ok(expectedJoinedAt);
    db.prepare('UPDATE users SET joined_at = NULL WHERE id IN (?, ?)').run(
      user.id,
      aarav,
    );
    db.prepare('UPDATE earth_auth_user SET createdAt = ? WHERE id = ?').run(
      expectedJoinedAt,
      user.id,
    );
    const restartedAuth = new AuthService(db);
    await restartedAuth.initialize();
    assert.equal(
      app.get(ProfilesService).profile(user.id, null).joinedAt,
      expectedJoinedAt,
    );
    assert.ok(app.get(ProfilesService).profile(aarav, null).joinedAt);
    for (const [email, id] of [
      ['maya@demo.earth.test', user.id],
      ['aarav@demo.earth.test', aarav],
    ] as const) {
      const login = await restartedAuth.login({
        email,
        password: demoPassword,
      });
      assert.equal(login.user.id, id);
      restartedAuth.revokeSeedSession(login.token);
    }
    const community = app.get(CommunityService);
    const fixtureId = (key: string) =>
      db
        .prepare('SELECT entity_id FROM demo_seed_records WHERE key = ?')
        .get(key)?.entity_id as string;
    const demoUser = (key: string) =>
      db
        .prepare('SELECT id, name, city FROM users WHERE id = ?')
        .get(fixtureId(`user:${key}`)) as User;
    const groupId = fixtureId('trip:privacy-group');
    const pairId = fixtureId('trip:privacy-pair');
    const mila = demoUser('mila');
    const sam = demoUser('sam');
    const noah = demoUser('noah');
    const lina = demoUser('lina');
    const profiles = app.get(ProfilesService);
    const seededPulls = profiles.magnet.list(user.id);
    assert.deepEqual(seededPulls.map(({ otherName }) => otherName).sort(), [
      'IB',
      'LC',
      'MT',
      'NH',
    ]);
    const incoming = fixtureId('magnet-pull:noor:maya');
    const outgoing = fixtureId('magnet-pull:maya:lina');
    assert.equal(
      profiles.magnet.detail(incoming, user.id).messageRequest?.isRecipient,
      true,
    );
    assert.equal(
      profiles.magnet.detail(outgoing, user.id).messageRequest?.isRecipient,
      false,
    );
    assert.equal(
      profiles.magnet.detail(fixtureId('magnet-pull:maya:mila'), user.id)
        .messages.length,
      0,
    );
    for (const pull of seededPulls) {
      const peer = profiles.magnet.detail(pull.id, user.id).otherUser.id;
      assert.ok(profiles.magnet.list(peer).some(({ id }) => id === pull.id));
    }
    assert.ok(community.inbox(mila).some((thread) => thread.id === groupId));
    assert.throws(() => community.conversation(groupId, sam));
    assert.throws(() => community.conversation(groupId, lina));
    assert.equal(profiles.messageContact(mila.id, sam), null);
    assert.equal(profiles.messageContact(mila.id, noah)?.privateChat, true);
    assert.equal(
      community.conversation(fixtureId('privacy-direct:waterfront'), noah)
        .messages.length,
      1,
    );
    assert.ok(
      community
        .inbox(sam)
        .some(
          (thread) =>
            thread.tripId === pairId &&
            'approved' in thread &&
            thread.approved === false,
        ),
    );
    assert.ok(
      community
        .inbox(lina)
        .some(
          (thread) =>
            thread.tripId === pairId &&
            'approved' in thread &&
            thread.approved === true,
        ),
    );
    const groupQuickie = fixtureId('quickie:privacy-waterfront');
    assert.ok(
      community.inbox(mila).some((thread) => thread.id === groupQuickie),
    );
    assert.throws(() => community.conversation(groupQuickie, sam));
    assert.equal(
      app.get(QuickiesService).detail(groupQuickie, sam, sam.id).requestStatus,
      'pending',
    );
    const groupedInbox = community.groupedInbox(sam);
    const mayaChat = groupedInbox.filter(
      (thread) => 'otherUserId' in thread && thread.otherUserId === user.id,
    );
    assert.equal(mayaChat.length, 1);
    assert.ok('threadIds' in mayaChat[0]! && mayaChat[0].threadIds!.length > 2);
    const conversation = community.groupedConversation(mayaChat[0]!.id, sam);
    const requestItems = conversation.messages.flatMap((message) =>
      'request' in message && message.request ? [message.request] : [],
    );
    assert.ok(
      requestItems.some(
        (request) => request.planId === groupId && request.status === 'pending',
      ),
    );
    assert.ok(
      requestItems.some(
        (request) => request.planId === pairId && request.status === 'pending',
      ),
    );
    assert.ok(
      requestItems.some(
        (request) =>
          request.planId === groupQuickie && request.kind === 'activity',
      ),
    );
    const milaInbox = community.groupedInbox(mila);
    const milaMayaChat = milaInbox.find(
      (thread) => 'otherUserId' in thread && thread.otherUserId === user.id,
    )!;
    assert.ok('approved' in milaMayaChat && milaMayaChat.approved);
    assert.equal(
      community.groupedConversation(milaMayaChat.id, mila).trip?.id,
      groupId,
    );
    const demoThreads = db
      .prepare(
        `SELECT threads.id, users.name
        FROM threads JOIN users ON users.id = threads.traveler_id
        WHERE host_id = ? AND users.email IN ('sam@demo.earth.test', 'noor@demo.earth.test')`,
      )
      .all(user.id) as { id: string; name: string }[];
    const samThread = demoThreads.find(({ name }) => name === 'Sam Rivera');
    const noorThread = demoThreads.find(({ name }) => name === 'Noor Hassan');
    assert.ok(samThread && noorThread);
    const inbox = community.inbox(user);
    const samPresence = inbox.find(
      ({ id }) => id === samThread.id,
    )?.otherPresence;
    const noorPresence = inbox.find(
      ({ id }) => id === noorThread.id,
    )?.otherPresence;
    assert.ok(samPresence?.lastSeen);
    assert.ok(
      Date.now() - Date.parse(samPresence.lastSeen) >= 24 * 60 * 60 * 1000,
    );
    assert.equal(samPresence.active, false);
    assert.equal(noorPresence?.lastSeen, null);
    assert.ok(community.conversation(samThread.id, user).otherUser.lastSeen);
    assert.equal(
      community.conversation(noorThread.id, user).otherUser.lastSeen,
      null,
    );
    const manual = app.get(QuickiesService).create(
      {
        title: 'Keep this manually created activity',
        description:
          'This activity was created outside the seed and must survive reset.',
        city: 'San Francisco',
        type: 'Art',
      },
      user,
    );
    db.prepare(
      "UPDATE profiles SET bio='Edited biography' WHERE user_id=?",
    ).run(user.id);
    db.prepare(
      "UPDATE quickies SET title='Edited seeded activity' WHERE id=(SELECT entity_id FROM demo_seed_records WHERE key LIKE 'quickie:%' LIMIT 1)",
    ).run();
    const publish = community.publish;
    const beforeFailure = counts();
    community.publish = () => {
      throw new Error('Simulated reset failure');
    };
    try {
      await assert.rejects(resetDemoData(app), /Simulated reset failure/);
      assert.deepEqual(counts(), beforeFailure);
      assert.ok(
        db
          .prepare("SELECT 1 FROM messages WHERE text='Edited preview message'")
          .get(),
      );
    } finally {
      community.publish = publish;
    }
    await resetDemoData(app);
    assert.equal(
      db
        .prepare("SELECT 1 FROM messages WHERE text='Edited preview message'")
        .get(),
      undefined,
    );
    assert.equal(
      db.prepare("SELECT 1 FROM profiles WHERE bio='Edited biography'").get(),
      undefined,
    );
    assert.equal(
      db
        .prepare("SELECT 1 FROM quickies WHERE title='Edited seeded activity'")
        .get(),
      undefined,
    );
    assert.ok(db.prepare('SELECT 1 FROM quickies WHERE id=?').get(manual.id));
    assert.ok(db.prepare('SELECT 1 FROM users WHERE id=?').get(user.id));
    const afterReset = counts();
    const expected = [...first];
    expected[tables.indexOf('quickies')]!++;
    assert.deepEqual(afterReset, expected);
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0);
    await resetDemoData(app);
    assert.deepEqual(counts(), afterReset);
    assert.equal(profiles.magnet.list(user.id).length, 4);
  } finally {
    await app.close();
  }
});
