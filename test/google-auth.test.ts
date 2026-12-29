import { communityRulesVersion } from '../src/community/policy-version';
import { registerAccount } from './auth-helpers';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID, scrypt } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import { AuthService } from '../src/community/auth.service';

function configure(t: TestContext, google = true) {
  for (const [key, value] of Object.entries({
    BETTER_AUTH_URL: 'http://localhost:5173',
    BETTER_AUTH_SECRET: 'test-only-secret-for-earth-authentication-123456789',
    GOOGLE_CLIENT_ID: google ? 'earth-client' : '',
    GOOGLE_CLIENT_SECRET: google ? 'test-secret' : '',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}
async function setup(t: TestContext, google = true) {
  configure(t, google);
  const db = new DatabaseSync(':memory:');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  const app = module.createNestApplication();
  configureApp(app);
  await app.init();
  t.after(() => app.close());
  const auth = app.get(AuthService);
  return { db, app, auth, agent: request.agent(app.getHttpServer()) };
}
const headers = { 'X-Earth-Client': 'web', Origin: 'http://localhost:5173' };
const socialBody = {
  provider: 'google',
  callbackURL: 'http://localhost:5173/',
  errorCallbackURL: 'http://localhost:5173/?google_auth=failed',
};

async function providerMock(t: TestContext, auth: AuthService) {
  const context = await auth.auth.$context;
  const provider = context.socialProviders.find(
    (provider) => provider.id === 'google',
  )!;
  const exchange = t.mock.method(
    provider,
    'validateAuthorizationCode',
    async (input: {
      code: string;
      codeVerifier: string;
      redirectURI: string;
    }) => {
      assert.ok(input.codeVerifier);
      assert.equal(
        input.redirectURI,
        'http://localhost:5173/api/auth/callback/google',
      );
      if (input.code !== 'valid-code')
        throw new Error('Invalid authorization code');
      return {
        accessToken: 'provider-access-token',
        idToken: 'provider-id-token',
      };
    },
  );
  const profile = {
    sub: 'google-subject-1',
    email: 'traveler@gmail.com',
    name: 'Traveler',
    email_verified: true,
  };
  t.mock.method(provider, 'getUserInfo', async () => ({
    user: {
      email: profile.email,
      name: profile.name,
      emailVerified: profile.email_verified,
    },
    data: profile,
  }));
  return { exchange, profile };
}

test('Offline city search works for guests and matches unaccented city and country names', async (t) => {
  const { agent } = await setup(t, false);
  const search = (q: string) =>
    agent.get('/api/location/cities').query({ q }).set(headers);
  await search('s').expect(400);
  const exact = await search('sao paulo').expect(200);
  assert.equal(exact.body[0].name, 'São Paulo');
  assert.equal(exact.body[0].countryCode, 'BR');
  const qualified = await search('porto portugal').expect(200);
  assert.ok(qualified.body.length <= 12);
  assert.equal(qualified.body[0].name, 'Porto');
  assert.ok(
    qualified.body.every(
      (city: { countryCode: string }) => city.countryCode === 'PT',
    ),
  );
  assert.deepEqual((await search('zzznomatchingcity').expect(200)).body, []);
});

test('Discover uses travel order and Quickies uses population tiers with one world city per country', async (t) => {
  const { agent } = await setup(t, false);
  const lists = (mode: string) =>
    agent
      .get('/api/location/city-lists')
      .query({
        mode,
        country: 'IN',
        selected: 'Bengaluru',
        selectedCountry: 'IN',
      })
      .expect(200);
  const discover = (await lists('discover')).body;
  const quickies = (await lists('quickies')).body;
  assert.deepEqual(
    discover.topCities.slice(0, 5).map((city: { name: string }) => city.name),
    ['Goa', 'Kasol', 'Rishikesh', 'Kashmir', 'Manali'],
  );
  assert.deepEqual(
    discover.topCities
      .slice(0, 5)
      .map((city: { stateName: string }) => city.stateName),
    [
      'Goa',
      'Himachal Pradesh',
      'Uttarakhand',
      'Jammu and Kashmir',
      'Himachal Pradesh',
    ],
  );
  assert.equal(discover.topCities[4].id, 1263967);
  assert.deepEqual(
    discover.worldCities.slice(0, 3).map((city: { name: string }) => city.name),
    ['Paris', 'Madrid', 'New York'],
  );
  assert.equal(quickies.topCities[0].name, 'Mumbai');
  assert.equal(quickies.topCities[0].stateName, 'Maharashtra');
  assert.equal(discover.worldCities[0].country, 'France');
  type RankedCity = {
    id: number;
    name: string;
    countryCode: string;
    tier: number;
  };
  for (const { topCities, worldCities } of [discover, quickies] as {
    topCities: RankedCity[];
    worldCities: RankedCity[];
  }[]) {
    assert.equal(topCities.length, 10);
    assert.ok(
      topCities.every(
        (city) => city.countryCode === 'IN' && city.name !== 'Bengaluru',
      ),
    );
    assert.equal(worldCities.length, 20);
    assert.equal(
      new Set(worldCities.map((city) => city.countryCode)).size,
      worldCities.length,
    );
    const topIds = new Set(topCities.map((city) => city.id));
    assert.ok(
      worldCities.every(
        (city) => !topIds.has(city.id) && city.countryCode !== 'IN',
      ),
    );
  }
  const fromGoa = await agent
    .get('/api/location/city-lists')
    .query({
      country: 'IN',
      mode: 'discover',
      selected: 'Goa',
      selectedCountry: 'IN',
    })
    .expect(200);
  assert.equal(fromGoa.body.topCities.length, 10);
  assert.equal(fromGoa.body.topCities[0].name, 'Kasol');
  assert.ok(
    fromGoa.body.topCities.every(
      (city: RankedCity) => !['Goa', 'Agra', 'Jaipur'].includes(city.name),
    ),
  );
  const tiers: number[] = quickies.worldCities.map(
    (city: RankedCity) => city.tier,
  );
  assert.deepEqual(
    tiers,
    [...tiers].sort((a, b) => a - b),
  );
});

test('Offline city search preserves established spellings', async (t) => {
  const { agent } = await setup(t, false);
  const indian = await agent
    .get('/api/location/cities')
    .query({ q: 'hosur india' })
    .expect(200);
  assert.equal(indian.body[0].name, 'Hosur');
  const brazilian = await agent
    .get('/api/location/cities')
    .query({ q: 'sao paulo' })
    .expect(200);
  assert.equal(brazilian.body[0].name, 'São Paulo');
});

test('Guests can resolve device location without saving it to an account', async (t) => {
  const { agent, db } = await setup(t, false);
  const locate = (point: object) =>
    agent.post('/api/location/resolve').set(headers).send(point);
  await locate({ latitude: 13 }).expect(400);
  await locate({ latitude: 91, longitude: 77.6 }).expect(400);
  const result = await locate({ latitude: 13, longitude: 77.6 })
    .expect('Cache-Control', 'no-store')
    .expect(200);
  assert.equal(result.body.city, 'Bengaluru');
  assert.equal(result.body.countryCode, 'IN');
  assert.equal(result.body.timezone, 'Asia/Kolkata');
  assert.deepEqual(result.body.currencies, ['INR']);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM user_locations').get()?.count,
    0,
  );
});

test('Password signup resolves device location offline and allows missing coordinates', async (t) => {
  const { agent, db } = await setup(t, false);
  const lookup = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Signup location lookup must not use the network');
  });
  const account = { name: 'Traveler', password: 'test-password-12345' };
  const register = (email: string, location = {}) =>
    registerAccount(agent, { ...account, email, ...location }, headers);
  const saved = db.prepare(
    'SELECT latitude, longitude FROM user_locations WHERE user_id = ?',
  );
  const browser = await register('browser@example.com', {
    latitude: 12.97,
    longitude: 77.59,
  }).expect(201);
  assert.equal(browser.body.city, 'Bengaluru');
  assert.deepEqual(browser.body.location, {
    city: 'Bengaluru',
    cityId: 1277333,
    admin1Code: '19',
    countryCode: 'IN',
    countryName: 'India',
    flag: '🇮🇳',
    currencies: ['INR'],
    callingCodes: [91],
    timezone: 'Asia/Kolkata',
  });
  assert.equal(saved.get(browser.body.id)?.latitude, 13);
  assert.equal(saved.get(browser.body.id)?.longitude, 77.6);

  await register('partial@example.com', { latitude: 12.97 }).expect(400);
  const missing = await register('no-location@example.com').expect(201);
  assert.equal(missing.body.city, '');
  assert.equal(missing.body.location, null);
  assert.equal(saved.get(missing.body.id), undefined);
  assert.equal(lookup.mock.callCount(), 0);
});

test('Better Auth handles Google OAuth, protects start requests, and issues revocable sessions', async (t) => {
  const { app, auth, agent, db } = await setup(t);
  await providerMock(t, auth);
  await agent.post('/api/auth/sign-in/social').send(socialBody).expect(403);
  const pending = await agent
    .post('/api/auth/sign-in/social')
    .set(headers)
    .send(socialBody)
    .expect(200);
  await agent
    .get('/api/auth/callback/google')
    .query({
      state: new URL(pending.body.url).searchParams.get('state'),
      code: 'valid-code',
    })
    .expect(302);
  assert.equal((await agent.get('/api/auth/me')).body.user, null);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM earth_auth_user').get()?.n,
    0,
  );
  const config = await agent.get('/api/auth/google/config').expect(200);
  assert.deepEqual(config.body, { enabled: true });
  const start = await agent
    .post('/api/auth/sign-in/social')
    .set(headers)
    .send({
      ...socialBody,
      additionalData: {
        adultConfirmed: true,
        rulesVersion: communityRulesVersion,
      },
    })
    .expect(200);
  const url = new URL(start.body.url);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(
    url.searchParams.get('redirect_uri'),
    'http://localhost:5173/api/auth/callback/google',
  );
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('code_challenge'));
  assert.equal(url.searchParams.has('client_secret'), false);
  assert.ok(
    start.headers['set-cookie'].some((cookie: string) =>
      cookie.includes('HttpOnly'),
    ),
  );
  const state = url.searchParams.get('state');
  const callback = await agent
    .get('/api/auth/callback/google')
    .query({ state, code: 'valid-code' })
    .expect(302);
  assert.equal(callback.headers.location, socialBody.callbackURL);
  const me = await agent.get('/api/auth/me').expect(200);
  assert.equal(me.body.user.name, 'Traveler');
  assert.equal(me.body.user.city, '');
  assert.equal(me.body.user.location, null);
  assert.equal(me.body.user.participation.adult, true);
  assert.equal(me.body.user.participation.accepted, true);
  const eligibility = db
    .prepare(
      'SELECT prelaunch_account, age_at_signup, community_rules_version FROM users WHERE id = ?',
    )
    .get(me.body.user.id);
  assert.equal(eligibility?.prelaunch_account, 0);
  assert.equal(eligibility?.age_at_signup, null);
  assert.equal(eligibility?.community_rules_version, communityRulesVersion);
  assert.match(me.body.user.id, /^[0-9a-f-]{36}$/);
  assert.equal(me.body.user.email, undefined);
  assert.equal(
    db.prepare('SELECT id FROM users WHERE id = ?').get(me.body.user.id)?.id,
    me.body.user.id,
  );
  const account = db
    .prepare(
      "SELECT accessToken FROM earth_auth_account WHERE providerId = 'google'",
    )
    .get();
  assert.notEqual(account?.accessToken, 'provider-access-token');
  // A different browser cannot complete an existing flow.
  await request(app.getHttpServer())
    .get('/api/auth/callback/google')
    .query({ state, code: 'valid-code' })
    .expect(302);
  const replay = await agent
    .get('/api/auth/callback/google')
    .query({ state, code: 'valid-code' })
    .expect(302);
  assert.ok(replay.headers.location.includes('google_auth=failed'));
  await agent.post('/api/auth/logout').set(headers).send({}).expect(201);
  assert.equal((await agent.get('/api/auth/me')).body.user, null);
  await agent.get('/api/plans').expect(401);
});

test('OAuth state requires the initiating browser and does not exchange invalid or expired state', async (t) => {
  const { app, auth, agent, db } = await setup(t);
  const { exchange } = await providerMock(t, auth);
  const start = await agent
    .post('/api/auth/sign-in/social')
    .set(headers)
    .send(socialBody)
    .expect(200);
  const state = new URL(start.body.url).searchParams.get('state');
  await request(app.getHttpServer())
    .get('/api/auth/callback/google')
    .query({ state, code: 'valid-code' })
    .expect(302);
  assert.equal(exchange.mock.callCount(), 0);
  await agent
    .get('/api/auth/callback/google')
    .query({ state: 'invalid', code: 'valid-code' })
    .expect(302);
  assert.equal(exchange.mock.callCount(), 0);
  db.prepare(
    "UPDATE earth_auth_verification SET expiresAt = 0, value = json_set(value, '$.expiresAt', 0)",
  ).run();
  await agent
    .get('/api/auth/callback/google')
    .query({ state, code: 'valid-code' })
    .expect(302);
  assert.equal(exchange.mock.callCount(), 0);
  assert.equal((await agent.get('/api/auth/me')).body.user, null);
});

test('Google cancellation and unverified emails cannot create an app session', async (t) => {
  const { auth, agent } = await setup(t);
  const { profile, exchange } = await providerMock(t, auth);
  let start = await agent
    .post('/api/auth/sign-in/social')
    .set(headers)
    .send(socialBody)
    .expect(200);
  let state = new URL(start.body.url).searchParams.get('state');
  const cancelled = await agent
    .get('/api/auth/callback/google')
    .query({ state, error: 'access_denied' })
    .expect(302);
  assert.ok(cancelled.headers.location.includes('google_auth=failed'));
  assert.equal(exchange.mock.callCount(), 0);
  profile.email_verified = false;
  start = await agent
    .post('/api/auth/sign-in/social')
    .set(headers)
    .send(socialBody)
    .expect(200);
  state = new URL(start.body.url).searchParams.get('state');
  await agent
    .get('/api/auth/callback/google')
    .query({ state, code: 'valid-code' })
    .expect(302);
  assert.equal((await agent.get('/api/auth/me')).body.user, null);
});

test('Google login does not implicitly link to an existing password account', async (t) => {
  const { auth, agent, db } = await setup(t);
  await providerMock(t, auth);
  const created = await auth.register({
    email: 'traveler@gmail.com',
    password: 'password-for-existing-user',
    name: 'Existing',
    city: 'London',
  });
  auth.revokeSeedSession(created.token);
  const start = await agent
    .post('/api/auth/sign-in/social')
    .set(headers)
    .send(socialBody)
    .expect(200);
  const state = new URL(start.body.url).searchParams.get('state');
  const callback = await agent
    .get('/api/auth/callback/google')
    .query({ state, code: 'valid-code' })
    .expect(302);
  assert.ok(callback.headers.location.includes('google_auth=failed'));
  assert.equal((await agent.get('/api/auth/me')).body.user, null);
  assert.equal(
    (
      db
        .prepare(
          "SELECT count(*) AS n FROM earth_auth_account WHERE providerId = 'google'",
        )
        .get() as { n: number }
    ).n,
    0,
  );
  await agent
    .post('/api/auth/login')
    .set(headers)
    .send({
      email: 'traveler@gmail.com',
      password: 'password-for-existing-user',
    })
    .expect(201);
  assert.equal((await agent.get('/api/auth/me')).body.user.id, created.user.id);
});

test('Google stays disabled without credentials; native auth rejects untrusted origins', async (t) => {
  const { agent } = await setup(t, false);
  assert.deepEqual((await agent.get('/api/auth/google/config')).body, {
    enabled: false,
  });
  await agent
    .post('/api/auth/sign-in/social')
    .set(headers)
    .send(socialBody)
    .expect(404);
  await agent
    .post('/api/auth/sign-up/email')
    .set('X-Earth-Client', 'web')
    .set('Origin', 'https://untrusted.example')
    .send({
      email: 'attacker@example.com',
      password: 'long-password-value',
      name: 'Attacker',
    })
    .expect(403);
});

test('migration preserves IDs, legacy scrypt passwords, provider identities and domain foreign keys', async (t) => {
  configure(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const id = randomUUID();
  const googleId = randomUUID();
  const salt = '0123456789abcdef0123456789abcdef';
  const hash = await new Promise<Buffer>((resolve, reject) =>
    scrypt(
      'existing-password',
      salt,
      64,
      { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, city TEXT NOT NULL, password_hash TEXT NOT NULL, salt TEXT NOT NULL, joined_at TEXT, google_sub TEXT);
    CREATE TABLE owned_records (user_id TEXT REFERENCES users(id));`);
  db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    'old@example.com',
    'Existing',
    'Mumbai',
    hash.toString('hex'),
    salt,
    '2024-01-01T00:00:00.000Z',
    null,
  );
  db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    googleId,
    'old@gmail.com',
    'Google user',
    'Delhi',
    '',
    '',
    null,
    'old-google-sub',
  );
  db.prepare('INSERT INTO owned_records VALUES (?)').run(id);
  const auth = new AuthService(db);
  await auth.initialize();
  await assert.rejects(
    auth.login({ email: 'old@example.com', password: 'incorrect-password' }),
  );
  await assert.rejects(
    auth.login({ email: 'old@example.com', password: 'existing-password' }),
  );
  db.prepare('UPDATE earth_auth_user SET emailVerified = 1 WHERE id = ?').run(
    id,
  );
  const login = await auth.login({
    email: 'OLD@example.com',
    password: 'existing-password',
  });
  assert.equal(login.user.id, id);
  assert.equal(login.user.city, 'Mumbai');
  assert.deepEqual(login.user.participation, { adult: true, accepted: true });
  assert.equal(
    db.prepare('SELECT community_rules_version FROM users WHERE id = ?').get(id)
      ?.community_rules_version,
    null,
  );
  const req = {
    headers: {
      cookie: login.cookies.map((cookie) => cookie.split(';')[0]).join('; '),
    },
    authUser: undefined,
  };
  await auth.resolve(req);
  assert.equal(auth.current(req)?.id, id);
  await auth.logout(req);
  await auth.resolve(req);
  assert.equal(auth.current(req), null);
  const legacy = { headers: { cookie: 'earth_session=obsolete-session' } };
  await auth.resolve(legacy);
  assert.equal(auth.current(legacy), null);
  const second = new AuthService(db);
  await second.initialize();
  assert.equal(
    (
      db.prepare('SELECT count(*) AS n FROM earth_auth_user').get() as {
        n: number;
      }
    ).n,
    2,
  );
  assert.equal(
    db
      .prepare(
        "SELECT userId FROM earth_auth_account WHERE providerId = 'google' AND accountId = 'old-google-sub'",
      )
      .get()?.userId,
    googleId,
  );
  assert.equal(
    db.prepare('SELECT user_id FROM owned_records').get()?.user_id,
    id,
  );
});

function enableAppleAndNative(t: TestContext) {
  for (const [key, value] of Object.entries({
    APPLE_CLIENT_ID: 'earth.web',
    APPLE_CLIENT_SECRET: 'test-client-secret',
    APPLE_APP_BUNDLE_IDENTIFIER: 'earth.ios',
    GOOGLE_IOS_CLIENT_ID: 'earth-google-ios',
  })) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }
}

test('Apple web uses form_post, preserves state and keeps other routes protected', async (t) => {
  enableAppleAndNative(t);
  const { agent, auth } = await setup(t);
  const config = await agent.get('/api/auth/social/config').expect(200);
  assert.deepEqual(config.body, {
    apple: true,
    google: true,
    ios: { apple: true, google: true },
  });
  const context = await auth.auth.$context;
  const apple = context.socialProviders.find((p) => p.id === 'apple')!;
  t.mock.method(apple, 'validateAuthorizationCode', async () => ({
    accessToken: 'test',
    idToken: 'test',
  }));
  t.mock.method(apple, 'getUserInfo', async () => ({
    user: {
      email: 'apple-user@example.org',
      name: 'Traveler',
      emailVerified: true,
    },
    data: { sub: 'test-apple-sub' },
  }));
  const start = await agent
    .post('/api/auth/sign-in/social')
    .set(headers)
    .send({
      ...socialBody,
      provider: 'apple',
      additionalData: {
        adultConfirmed: true,
        rulesVersion: communityRulesVersion,
      },
    })
    .expect(200);
  const url = new URL(start.body.url);
  assert.equal(url.origin, 'https://appleid.apple.com');
  assert.equal(url.searchParams.get('client_id'), 'earth.web');
  assert.equal(url.searchParams.get('response_mode'), 'form_post');
  const path = '/api/auth/callback/apple';
  assert.equal(url.searchParams.get('redirect_uri'), headers.Origin + path);
  const post = { state: url.searchParams.get('state'), code: 'test-code' };
  const fromApple = {
    Origin: 'https://appleid.apple.com',
    'Sec-Fetch-Site': 'cross-site',
  };
  await agent
    .post('/api/auth/logout')
    .set(fromApple)
    .type('form')
    .send(post)
    .expect(403);
  await agent
    .post(path)
    .set('Origin', 'https://example.org')
    .type('form')
    .send(post)
    .expect(403);
  const callback = await agent
    .post(path)
    .set(fromApple)
    .type('form')
    .send(post)
    .expect(302);
  const target = new URL(callback.headers.location);
  assert.equal(target.pathname, path);
  await agent.get(target.pathname + target.search).expect(302);
  assert.equal(
    (await agent.get('/api/auth/me')).body.user?.participation.accepted,
    true,
  );
});

test('Disabled native providers cannot issue challenges', async (t) => {
  const before = process.env.APPLE_APP_BUNDLE_IDENTIFIER;
  process.env.APPLE_APP_BUNDLE_IDENTIFIER = '';
  t.after(() => {
    if (before === undefined) delete process.env.APPLE_APP_BUNDLE_IDENTIFIER;
    else process.env.APPLE_APP_BUNDLE_IDENTIFIER = before;
  });
  const { agent } = await setup(t, false);
  await agent
    .post('/api/auth/social/challenge')
    .set(headers)
    .send({ provider: 'apple' })
    .expect(404);
});

for (const provider of ['apple', 'google'] as const) {
  test(
    'Native ' +
      provider +
      ' validates signed tokens, nonce, enrollment and session cookies',
    async (t) => {
      enableAppleAndNative(t);
      const { agent, auth } = await setup(t);
      const native = (auth as unknown as { nativeAuth: AuthService['auth'] })
        .nativeAuth;
      const context = await native.$context;
      const entry = context.socialProviders.find((p) => p.id === provider)!;
      const { generateKeyPairSync, sign } = await import('node:crypto');
      const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
      assert.ok(entry.idToken && 'jwks' in entry.idToken);
      t.mock.method(entry.idToken, 'jwks', async () => keys.publicKey);
      const challenge = async () =>
        (
          await agent
            .post('/api/auth/social/challenge')
            .set(headers)
            .send({ provider })
            .expect(201)
        ).body.nonce as string;
      const login = (
        nonce: string,
        register = true,
        tokenNonce = nonce,
        aud = provider === 'apple' ? 'earth.ios' : 'earth-google-ios',
      ) => {
        const now = Math.floor(Date.now() / 1000);
        const claims = {
          iss:
            provider === 'apple'
              ? 'https://appleid.apple.com'
              : 'https://accounts.google.com',
          aud,
          nonce: tokenNonce,
          iat: now,
          exp: now + 300,
          sub: 'example-subject',
          email: 'native-user@example.org',
          email_verified: true,
          name: 'Traveler',
        };
        const encoded = (obj: object) =>
          Buffer.from(JSON.stringify(obj)).toString('base64url');
        const input =
          encoded({ alg: 'RS256', kid: 'test' }) + '.' + encoded(claims);
        const token =
          input +
          '.' +
          sign('RSA-SHA256', Buffer.from(input), keys.privateKey).toString(
            'base64url',
          );
        return agent
          .post('/api/auth/social/ios')
          .set(headers)
          .send({
            provider,
            nonce,
            token,
            ...(register && {
              adultConfirmed: true,
              rulesVersion: communityRulesVersion,
            }),
          });
      };
      await login(await challenge(), true, randomUUID()).expect(401);
      const wrong = await challenge();
      await login(wrong, true, wrong, 'wrong-client').expect(401);
      await login(await challenge(), false).expect(401);
      const nonce = await challenge();
      const response = await login(nonce).expect(201);
      assert.equal(response.body.participation.accepted, true);
      assert.equal(response.body.token, undefined);
      assert.equal(
        (await agent.get('/api/auth/me')).body.user.id,
        response.body.id,
      );
      await login(nonce).expect(401);
      await agent.post('/api/auth/logout').set(headers).send({}).expect(201);
      await login(await challenge(), false).expect(201);
    },
  );
}
