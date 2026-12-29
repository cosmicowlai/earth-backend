import { communityRulesVersion } from '../src/community/community-rules';
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/community/auth.service';
import { developmentCode } from '../src/community/auth-codes';
import { configureApp } from '../src/configure-app';
import { validateEnvironment } from '../src/config/environment';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import {
  codeProof,
  registerWithProof,
  verifySignupProof,
} from './auth-helpers';

const web = { 'X-Earth-Client': 'web' };
const account = {
  name: 'Taylor',
  city: 'Mumbai',
  password: 'long-original-password',
};

async function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(db)
    .compile();
  const app = module.createNestApplication({ logger: false });
  configureApp(app);
  await app.init();
  t.after(() => app.close());
  return {
    db,
    app,
    traveler: request.agent(app.getHttpServer()),
    other: request.agent(app.getHttpServer()),
  };
}

for (const [channel, contact] of [
  ['email', { email: 'taylor@example.com' }],
  ['mobile', { phone: '+919876543210' }],
] as const) {
  test(`${channel} accounts require signup proof and support passwords, codes, and recovery`, async (t) => {
    const { db, traveler, other } = await setup(t);
    await registerWithProof(traveler, { ...account, ...contact }).expect(400);
    const proof = await codeProof(traveler, contact);
    await traveler
      .post('/api/auth/code')
      .set(web)
      .send({ ...contact, purpose: 'signup' })
      .expect(429);
    await traveler
      .post('/api/auth/login/code')
      .set(web)
      .send(proof)
      .expect(400);
    const signup = await registerWithProof(traveler, {
      ...account,
      ...proof,
    }).expect(201);
    assert.equal(signup.body.email, undefined);
    assert.equal(signup.body.phone, undefined);
    await registerWithProof(traveler, { ...account, ...proof }).expect(400);
    await other
      .post('/api/auth/login')
      .set(web)
      .send({ ...contact, password: account.password })
      .expect(201);
    const codeLogin = await codeProof(traveler, contact, 'login');
    await traveler
      .post('/api/auth/login/code')
      .set(web)
      .send(codeLogin)
      .expect(201);
    await traveler
      .post('/api/auth/login/code')
      .set(web)
      .send(codeLogin)
      .expect(400);
    assert.equal(
      (await traveler.get('/api/auth/me')).body.user.id,
      signup.body.id,
    );

    const reset = await codeProof(traveler, contact, 'recovery');
    const password = 'a-new-strong-password';
    await traveler
      .post('/api/auth/recover')
      .set(web)
      .send({ ...reset, password })
      .expect(201);
    await traveler
      .post('/api/auth/recover')
      .set(web)
      .send({ ...reset, password })
      .expect(400);
    assert.equal((await traveler.get('/api/auth/me')).body.user, null);
    assert.equal((await other.get('/api/auth/me')).body.user, null);
    await traveler
      .post('/api/auth/login')
      .set(web)
      .send({ ...contact, password: account.password })
      .expect(401);
    await traveler
      .post('/api/auth/login')
      .set(web)
      .send({ ...contact, password })
      .expect(201);
    assert.equal(
      db
        .prepare(
          'SELECT count(*) AS n FROM earth_auth_user WHERE emailVerified = 1',
        )
        .get()?.n,
      1,
    );
  });
}

test('codes are bound to destination and purpose, expire, and lock after five wrong attempts', async (t) => {
  const { app, db, traveler } = await setup(t);
  const service = app.get(AuthService);
  const email = { email: 'taylor@example.com' };
  const proof = await codeProof(traveler, email);
  await registerWithProof(traveler, {
    ...account,
    ...proof,
    email: 'different@example.com',
  }).expect(400);
  await traveler
    .post('/api/auth/recover')
    .set(web)
    .send({ ...proof, password: account.password })
    .expect(400);
  for (let i = 0; i < 5; i++) {
    assert.throws(
      () => service.verifySignup({ ...proof, code: '000000' }),
      /invalid or expired/,
    );
  }
  const expired = await codeProof(traveler, { email: 'expired@example.com' });
  db.prepare('UPDATE auth_code_challenges SET expires = 0 WHERE id = ?').run(
    expired.challengeId,
  );
  assert.throws(() => service.verifySignup(proof), /invalid or expired/);
  assert.throws(() => service.verifySignup(expired), /invalid or expired/);
  const unknown = await codeProof(
    traveler,
    { email: 'unknown@example.com' },
    'login',
  );
  await traveler
    .post('/api/auth/login/code')
    .set(web)
    .send(unknown)
    .expect(400);
  await traveler
    .post('/api/auth/code')
    .set(web)
    .send({ phone: '+911234567890', purpose: 'signup' })
    .expect(400);
  await traveler
    .post('/api/auth/code')
    .set(web)
    .send({ email: 'not-a-phone@phone.earth.invalid', purpose: 'signup' })
    .expect(400);
});

test('legacy ownership proof revokes the password and sessions created before verification', async (t) => {
  const { app, db, traveler, other } = await setup(t);
  const email = 'legacy@example.com';
  const legacy = await app.get(AuthService).register({ ...account, email });
  db.prepare('UPDATE earth_auth_user SET emailVerified = 0 WHERE id = ?').run(
    legacy.user.id,
  );
  const cookie = legacy.cookies.map((item) => item.split(';')[0]!).join('; ');
  await other
    .get('/api/auth/me')
    .set('Cookie', cookie)
    .expect(200, { user: null });
  const proof = await codeProof(traveler, { email }, 'login');
  await traveler.post('/api/auth/login/code').set(web).send(proof).expect(201);
  await other
    .get('/api/auth/me')
    .set('Cookie', cookie)
    .expect(200, { user: null });
  await other
    .post('/api/auth/login')
    .set(web)
    .send({ email, password: account.password })
    .expect(401);
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM earth_auth_account WHERE userId = ? AND providerId = 'credential'",
      )
      .get(legacy.user.id)?.n,
    0,
  );
});

test(
  'a password reset invalidates logins that were checking the old password',
  { timeout: 8000 },
  async (t) => {
    const { app, traveler, other } = await setup(t);
    const contact = { email: 'racing-login@example.com' };
    const signup = await codeProof(traveler, contact);
    await registerWithProof(traveler, { ...account, ...signup }).expect(201);
    const recovery = await codeProof(traveler, contact, 'recovery');
    const { password } = await app.get(AuthService).auth.$context;
    const verify = password.verify.bind(password);
    const checked = Promise.withResolvers<boolean>();
    const resume = Promise.withResolvers<void>();
    t.mock.method(
      password,
      'verify',
      async (input: Parameters<typeof verify>[0]) => {
        const valid = await verify(input);
        checked.resolve(valid);
        await resume.promise;
        return valid;
      },
    );
    const pendingLogin = other
      .post('/api/auth/login')
      .set(web)
      .send({ ...contact, password: account.password })
      .then((response) => response);
    try {
      assert.equal(
        await Promise.race([checked.promise, pendingLogin.then(() => false)]),
        true,
      );
      await traveler
        .post('/api/auth/recover')
        .set(web)
        .send({ ...recovery, password: 'new-password-after-reset' })
        .expect(201);
    } finally {
      resume.resolve();
    }
    const response = await pendingLogin;
    assert.equal(response.status, 401);
    assert.equal(response.headers['set-cookie'], undefined);
    await other.get('/api/auth/me').expect(200, { user: null });
  },
);

const production = {
  NODE_ENV: 'production',
  FRONTEND_ORIGIN: 'https://earth.example',
  BETTER_AUTH_URL: 'https://earth.example',
  BETTER_AUTH_SECRET: 'test-session-secret-with-enough-characters',
  AUTH_PHONE_IDENTITY_SECRET: 'test-phone-secret-with-enough-characters',
  AUTH_SMS_COUNTRIES: 'IN',
  AUTH_SMS_DAILY_LIMIT: '1',
  AUTH_FROM_EMAIL: 'verify@earth.example',
  BREVO_API_KEY: 'test-brevo-api-key',
  MSG91_AUTH_KEY: 'test-msg91-auth-key',
  MSG91_AUTH_TEMPLATE_ID: 'test-msg91-template',
};

test('production requires delivery configuration and enforces explicit SMS countries', () => {
  assert.throws(
    () => validateEnvironment({ ...production, BREVO_API_KEY: '' }),
    /BREVO_API_KEY/,
  );
  assert.throws(
    () => validateEnvironment({ ...production, AUTH_SMS_COUNTRIES: 'XX' }),
    /AUTH_SMS_COUNTRIES/,
  );
  assert.equal(validateEnvironment(production).AUTH_SMS_COUNTRIES, 'IN');
});

test('production sends random codes via the configured channels and never accepts the development code', async (t) => {
  const previous = { ...process.env };
  Object.assign(process.env, production);
  t.after(() => {
    for (const key of Object.keys(production)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const outbound: { url: string; init?: RequestInit }[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string, init?: RequestInit) => {
      outbound.push({ url, init });
      return url.includes('brevo')
        ? Response.json({}, { status: 201 })
        : Response.json({ type: 'success' });
    },
  );
  const { traveler } = await setup(t);
  const contacts = [
    { email: 'live-mode@example.com' },
    { phone: '+919876543210' },
  ];
  for (const [index, contact] of contacts.entries()) {
    const issued = await traveler
      .post('/api/auth/code')
      .set(web)
      .send({ ...contact, purpose: 'signup' })
      .expect(202);
    const delivery = outbound[index]!;
    const payload = JSON.parse(String(delivery.init?.body));
    const code =
      index === 0
        ? String(payload.textContent).match(/\b\d{6}\b/)?.[0]
        : (payload.recipients[0].VAR1 as string);
    assert.match(issued.headers['x-request-id'], /^[a-f0-9-]{36}$/);
    assert.match(code!, /^\d{6}$/);
    assert.notEqual(code, developmentCode);
    assert.deepEqual(Object.keys(issued.body), ['challengeId']);
    const details = {
      ...account,
      ...contact,
      challengeId: issued.body.challengeId,
    };
    await registerWithProof(traveler, {
      ...details,
      code: developmentCode,
    }).expect(400);
    const verified = await registerWithProof(traveler, {
      ...details,
      code,
    }).expect(201);
    assert.match(String(verified.headers['set-cookie']), /; Secure/i);
    if (index === 0) {
      assert.equal(delivery.url, 'https://api.brevo.com/v3/smtp/email');
      assert.deepEqual(payload.to, [{ email: contact.email }]);
    } else {
      assert.equal(delivery.url, 'https://control.msg91.com/api/v5/flow');
      assert.equal(payload.recipients[0].mobiles, '919876543210');
    }
  }
  await traveler
    .post('/api/auth/code')
    .set(web)
    .send({ phone: '+12025550123', purpose: 'signup' })
    .expect(400);
  await traveler
    .post('/api/auth/code')
    .set(web)
    .send({ phone: '+919812345678', purpose: 'signup' })
    .expect(202);
  assert.equal(outbound.length, 2);
});

test('verified signup can omit a password and manage verified account credentials later', async (t) => {
  const { db, traveler, other } = await setup(t);
  const email = { email: 'passwordless@example.com' };
  const phone = { phone: '+919876543210' };
  const signupProof = await codeProof(traveler, email);
  const verified = await verifySignupProof(traveler, signupProof).expect(201);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM earth_auth_user').get()?.n,
    0,
  );
  const signupToken = verified.body.signupToken as string;
  await traveler
    .post('/api/auth/register')
    .set(web)
    .send({ signupToken, name: 'Taylor' })
    .expect(400);
  await traveler
    .post('/api/auth/register')
    .set(web)
    .send({
      signupToken,
      name: 'Taylor',
      gender: 'woman',
      age: 17,
      rulesVersion: communityRulesVersion,
    })
    .expect(400);
  const created = await traveler
    .post('/api/auth/register')
    .set(web)
    .send({
      signupToken,
      name: 'Taylor',
      gender: 'woman',
      age: 27,
      rulesVersion: communityRulesVersion,
    })
    .expect(201);
  await traveler
    .post('/api/auth/register')
    .set(web)
    .send({
      signupToken,
      name: 'Taylor',
      gender: 'woman',
      age: 27,
      rulesVersion: communityRulesVersion,
    })
    .expect(400);
  assert.equal(
    db
      .prepare('SELECT age_at_signup FROM users WHERE id = ?')
      .get(created.body.id)?.age_at_signup,
    27,
  );
  assert.equal((await traveler.get('/api/settings')).body.gender, 'woman');
  await traveler.get('/api/settings/account').expect(200, {
    primaryContact: 'email',
    email: email.email,
    phone: null,
    hasEmail: true,
    hasPhone: false,
    hasPassword: false,
  });
  await other
    .post('/api/auth/login')
    .set(web)
    .send({ ...email, password: account.password })
    .expect(401);

  // Use a second authenticated session to check session revocation.
  const loginProof = await codeProof(other, email, 'login');
  await other
    .post('/api/auth/login/code')
    .set(web)
    .send(loginProof)
    .expect(201);

  async function accountGrant() {
    const requested = await traveler
      .post('/api/settings/account/code')
      .set(web)
      .send({ ...email, purpose: 'account' })
      .expect(202);
    return (
      await traveler
        .post('/api/settings/account/verify')
        .set(web)
        .send({
          ...email,
          challengeId: requested.body.challengeId,
          code: developmentCode,
        })
        .expect(201)
    ).body.accountToken as string;
  }
  const linkGrant = await accountGrant();
  await traveler
    .post('/api/settings/account/code')
    .set(web)
    .send({ ...phone, purpose: 'link' })
    .expect(400);
  const link = await traveler
    .post('/api/settings/account/code')
    .set(web)
    .send({ ...phone, purpose: 'link', accountToken: linkGrant })
    .expect(202);
  const linkProof = {
    ...phone,
    challengeId: link.body.challengeId,
    code: developmentCode,
    accountToken: linkGrant,
  };
  await other
    .post('/api/settings/account/contact')
    .set(web)
    .send({ ...linkProof, code: '000000' })
    .expect(400);
  const linked = await traveler
    .post('/api/settings/account/contact')
    .set(web)
    .send(linkProof)
    .expect(201);
  assert.equal(linked.body.hasPhone, true);
  assert.equal(linked.body.phone, phone.phone);
  assert.equal(linked.body.email, email.email);
  assert.notEqual(
    db
      .prepare('SELECT details FROM auth_phone_details WHERE user_id = ?')
      .get(created.body.id)?.details,
    phone.phone,
  );
  const phoneLoginProof = await codeProof(other, phone, 'login');
  const linkedLogin = await other
    .post('/api/auth/login/code')
    .set(web)
    .send(phoneLoginProof)
    .expect(201);
  assert.equal(linkedLogin.body.id, created.body.id);

  // Advance this recipient's cooldown while the rest of the app uses real time.
  db.prepare(
    "UPDATE auth_code_sends SET queued = queued - 61000 WHERE purpose = 'account'",
  ).run();
  const accountToken = await accountGrant();
  const saved = await traveler
    .post('/api/settings/account/password')
    .set(web)
    .send({ accountToken, password: account.password })
    .expect(201);
  assert.equal(saved.body.hasPassword, true);
  await traveler.get('/api/auth/me').expect(200, { user: created.body });
  await other.get('/api/auth/me').expect(200, { user: null });
  const passwordLogin = await other
    .post('/api/auth/login')
    .set(web)
    .send({ ...phone, password: account.password })
    .expect(201);
  assert.equal(passwordLogin.body.id, created.body.id);

  db.prepare(
    "UPDATE auth_code_sends SET queued = queued - 61000 WHERE purpose = 'account'",
  ).run();
  const reset = await accountGrant();
  await traveler
    .post('/api/settings/account/password')
    .set(web)
    .send({ accountToken: reset, password: 'reset-account-password' })
    .expect(201);
  await other
    .post('/api/auth/login')
    .set(web)
    .send({ ...email, password: account.password })
    .expect(401);
  await other
    .post('/api/auth/login')
    .set(web)
    .send({ ...phone, password: 'reset-account-password' })
    .expect(201);
});

test('a mobile signup can verify and add an email for the same account', async (t) => {
  const { db, traveler, other } = await setup(t);
  const phone = { phone: '+919876543210' };
  const email = { email: 'linked@example.com' };
  const proof = await codeProof(traveler, phone);
  const created = await registerWithProof(traveler, {
    ...account,
    ...proof,
  }).expect(201);
  assert.equal(
    (await traveler.get('/api/settings/account').expect(200)).body.phone,
    phone.phone,
  );
  db.prepare('DELETE FROM auth_phone_details WHERE user_id = ?').run(
    created.body.id,
  );
  assert.equal(
    (await traveler.get('/api/settings/account').expect(200)).body.phone,
    null,
  );
  const current = await traveler
    .post('/api/settings/account/code')
    .set(web)
    .send({ ...phone, purpose: 'account' })
    .expect(202);
  const verified = await traveler
    .post('/api/settings/account/verify')
    .set(web)
    .send({
      ...phone,
      challengeId: current.body.challengeId,
      code: developmentCode,
    })
    .expect(201);
  const accountToken = verified.body.accountToken as string;
  const target = await traveler
    .post('/api/settings/account/code')
    .set(web)
    .send({ ...email, accountToken, purpose: 'link' })
    .expect(202);
  await traveler
    .post('/api/settings/account/contact')
    .set(web)
    .send({
      ...email,
      accountToken,
      challengeId: target.body.challengeId,
      code: developmentCode,
    })
    .expect(201);
  const contacts = (await traveler.get('/api/settings/account').expect(200))
    .body;
  assert.equal(contacts.email, email.email);
  assert.equal(contacts.phone, phone.phone);
  const response = await other
    .post('/api/auth/login')
    .set(web)
    .send({ ...email, password: account.password })
    .expect(201);
  assert.equal(response.body.id, created.body.id);
});

test('signup and account settings reject registered contacts before issuing any codes', async (t) => {
  const { db, traveler, other } = await setup(t);
  const email = { email: 'registered@example.com' };
  const phone = { phone: '+919876543210' };
  const emailProof = await codeProof(traveler, email);
  await registerWithProof(traveler, { ...account, ...emailProof }).expect(201);
  const phoneProof = await codeProof(other, phone);
  await registerWithProof(other, { ...account, ...phoneProof }).expect(201);
  const before = db
    .prepare('SELECT count(*) AS n FROM auth_code_sends')
    .get()?.n;

  for (const [contact, message] of [
    [
      { email: 'REGISTERED@example.com' },
      'This email address is already registered.',
    ],
    [phone, 'This mobile number is already registered.'],
  ] as const) {
    const result = await traveler
      .post('/api/auth/code')
      .set(web)
      .send({ ...contact, purpose: 'signup' })
      .expect(409);
    assert.equal(result.body.message, message);
  }

  for (const [agent, current, target, message] of [
    [traveler, email, phone, 'This mobile number is already registered.'],
    [
      other,
      phone,
      { email: 'REGISTERED@example.com' },
      'This email address is already registered.',
    ],
  ] as const) {
    const result = await agent
      .post('/api/settings/account/code')
      .set(web)
      .send({ ...current, purpose: 'account', target })
      .expect(409);
    assert.equal(result.body.message, message);
  }
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM auth_code_sends').get()?.n,
    before,
  );
});
