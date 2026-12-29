import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Billing } from '../src/community/billing';
import { createHmac, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { CommunityService } from '../src/community/community.service';
import { dayMs } from '../src/community/paid-access';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import { registerAccount } from './auth-helpers';

test('Trial expiry, private approval and captured payments gate Boost and Magnet mode', async (t) => {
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
  const agent = request.agent(server).set('X-Earth-Client', 'web');
  const { body: user } = await registerAccount(agent, {
    name: 'Paying Traveler',
    city: 'London',
    email: 'traveler@billing.test',
    password: 'billing-test-password',
  }).expect(201);
  const settings = () => agent.post('/api/settings').send({ magnetMode: true });
  const pay = (path: string) => agent.post(`/api/billing/${path}`).send({});
  const community = app.get(CommunityService);
  const plan = community.publish(
    {
      title: 'Billing test trip',
      organizer: user.name,
      location: 'London',
      startDate: '2099-01-01',
    },
    user,
  );
  const boost = () => agent.post(`/api/trips/${plan.id}/boost`).send({});
  const expireBoost = () => db.exec('UPDATE plan_boosts SET expires_at = 0');
  const setDate = (daysAgo: number) =>
    new Date(Date.now() - daysAgo * dayMs).toISOString();

  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(
      String(url),
      /^https:\/\/api\.razorpay\.com\/v1\/payment_links/,
    );
    if (options?.method === 'POST') {
      assert.equal(
        options.headers.Authorization,
        'Basic dGVzdC1rZXk6dGVzdC1zZWNyZXQ=',
      );
      const payload = JSON.parse(String(options.body));
      const id = `plink_${links.size + 1}`;
      const link = {
        id,
        reference_id: payload.reference_id,
        currency: payload.currency,
        amount: payload.amount,
        amount_paid: 0,
        status: 'created',
        short_url: `https://rzp.io/i/${id}`,
        payments: [],
      };
      links.set(id, link);
      return Response.json(link);
    }
    return Response.json(links.get(String(url).split('/').at(-1)!));
  });
  const links = new Map<
    string,
    {
      id: string;
      reference_id: string;
      currency: string;
      amount: number;
      amount_paid: number;
      status: string;
      short_url: string;
      payments: { status: string; amount: number; created_at: number }[];
    }
  >();
  for (const [key, value] of Object.entries({
    PAYWALL_ENABLED: 'false',
    RAZORPAY_KEY_ID: 'test-key',
    RAZORPAY_KEY_SECRET: 'test-secret',
    PAYMENT_INR_PER_USD: '8500',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const history = () => agent.get('/api/billing/purchases');
  await request(server).get('/api/billing/purchases').expect(401);
  await pay('checkout/boost/USD').expect(404);
  await history().expect(200, {
    magnetAccessStatus: 'unlimited',
    magnetValidUntil: null,
    purchases: [],
  });
  process.env.PAYWALL_ENABLED = 'true';
  await settings().expect(201);
  await boost().expect(201);
  expireBoost();
  db.prepare('UPDATE users SET joined_at = ? WHERE id = ?').run(
    setDate(2),
    user.id,
  );
  await settings().expect(402);
  await agent
    .get('/api/settings')
    .expect(200)
    .expect(({ body }) => assert.equal(body.magnetMode, false));
  await boost().expect(402);

  const verificationId = randomUUID();
  db.prepare(
    "INSERT INTO private_verifications (id, user_id, status, submitted_at) VALUES (?, ?, 'accepted', ?)",
  ).run(verificationId, user.id, setDate(9));
  db.prepare(
    'INSERT INTO verification_messages (request_id, user_id, text, created_at) VALUES (?, ?, ?, ?)',
  ).run(verificationId, user.id, 'Approved', setDate(1));
  await settings().expect(201);
  await boost().expect(201);
  expireBoost();
  db.prepare(
    'UPDATE verification_messages SET created_at = ? WHERE request_id = ?',
  ).run(setDate(8), verificationId);
  await settings().expect(402);
  await boost().expect(402);

  await pay('checkout/boost/USD').expect(201, {
    checkoutUrl: 'https://rzp.io/i/plink_1',
  });
  await pay('checkout/boost/INR').expect(201, {
    checkoutUrl: 'https://rzp.io/i/plink_1',
  });
  const boostLink = links.get('plink_1')!;
  const confirmBoost = () => pay(`confirm/${boostLink.reference_id}`);
  assert.equal(boostLink.currency, 'USD');
  assert.equal(boostLink.amount, 50);
  await confirmBoost().expect(201, { status: 'pending', product: 'boost' });
  await history().expect(200, {
    magnetAccessStatus: 'expired',
    magnetValidUntil: null,
    purchases: [],
  });
  await request(server)
    .post(`/api/billing/confirm/${boostLink.reference_id}`)
    .set('X-Earth-Client', 'web')
    .send({})
    .expect(401);
  const other = request.agent(server).set('X-Earth-Client', 'web');
  await registerAccount(other, {
    name: 'Other Traveler',
    city: 'Delhi',
    email: 'other@billing.test',
    password: 'billing-test-password',
  }).expect(201);
  await other
    .post(`/api/billing/confirm/${boostLink.reference_id}`)
    .send({})
    .expect(404);
  await boost().expect(402);

  function capture(link: typeof boostLink) {
    link.status = 'paid';
    link.amount_paid = link.amount;
    link.payments = [
      {
        status: 'captured',
        amount: link.amount,
        created_at: Math.floor(Date.now() / 1000),
      },
    ];
  }
  capture(boostLink);
  boostLink.currency = 'INR';
  await confirmBoost().expect(503);
  await boost().expect(402);
  boostLink.currency = 'USD';
  boostLink.amount_paid = 1;
  await confirmBoost().expect(201, { status: 'pending', product: 'boost' });
  await boost().expect(402);
  capture(boostLink);
  await confirmBoost().expect(201, { status: 'paid', product: 'boost' });
  await boost().expect(201);
  await boost().expect(201);
  await confirmBoost().expect(201, { status: 'paid', product: 'boost' });
  expireBoost();
  await boost().expect(402);

  await pay('checkout/magnet/INR').expect(201, {
    checkoutUrl: 'https://rzp.io/i/plink_2',
  });
  const magnetLink = links.get('plink_2')!;
  assert.equal(magnetLink.currency, 'INR');
  assert.equal(magnetLink.amount, 34_000);
  capture(magnetLink);
  Object.assign(magnetLink.payments[0]!, { payment_id: 'pay_magnet' });
  await app.get(Billing).sweep();
  assert.equal(
    db
      .prepare('SELECT status FROM billing_orders WHERE id=?')
      .get(magnetLink.reference_id)?.status,
    'paid',
  );
  await pay('offers/magnet')
    .expect(201)
    .expect(({ body }) => assert.equal(body.paymentRequired, false));
  await settings().expect(201);
  const { body: summary } = await history().expect(200);
  const [pass, boostPurchase] = summary.purchases;
  assert.equal(summary.purchases.length, 2);
  assert.equal(
    summary.magnetValidUntil,
    magnetLink.payments[0]!.created_at * 1000 + 30 * dayMs,
  );
  assert.deepEqual(pass, {
    id: magnetLink.reference_id,
    product: 'magnet',
    currency: 'INR',
    amount: 34_000,
    purchasedAt: magnetLink.payments[0]!.created_at * 1000,
    validUntil: summary.magnetValidUntil,
    usedAt: null,
  });
  assert.equal(boostPurchase.id, boostLink.reference_id);
  assert.equal(boostPurchase.amount, 50);
  assert.equal(
    boostPurchase.purchasedAt,
    boostLink.payments[0]!.created_at * 1000,
  );
  assert.equal(typeof boostPurchase.usedAt, 'number');
  await other
    .get('/api/billing/purchases')
    .expect(200)
    .expect(({ body }) => assert.deepEqual(body.purchases, []));
  process.env.RAZORPAY_WEBHOOK_SECRET = 'test-secret';
  const event = JSON.stringify({
    event: 'payment.dispute.created',
    created_at: 1,
    payload: {
      dispute: { entity: { id: 'disp_1', payment_id: 'pay_magnet' } },
    },
  });
  const post = (
    body: string,
    signature = createHmac('sha256', 'test-secret').update(body).digest('hex'),
  ) =>
    request(server)
      .post('/api/billing/webhook')
      .set('X-Razorpay-Signature', signature)
      .set('Content-Type', 'application/json')
      .send(body);
  await post(event, 'bad').expect(403);
  await post(event).expect(204);
  await post(event).expect(204);
  await settings().expect(402);
  await post(event.replace('dispute.created', 'dispute.won')).expect(204);
  await post(event).expect(204);
  await settings().expect(201);
  await post(
    event
      .replace('payment.dispute.created', 'refund.processed')
      .replace('"dispute"', '"refund"')
      .replace('disp_1', 'rfnd_1'),
  ).expect(204);
  await settings().expect(402);
  delete process.env.RAZORPAY_WEBHOOK_SECRET;
  db.exec(
    "UPDATE billing_orders SET access_until = 0 WHERE product = 'magnet'",
  );
  await history()
    .expect(200)
    .expect(({ body }) => assert.equal(body.magnetValidUntil, null));
  await settings().expect(402);
  process.env.PAYWALL_ENABLED = 'false';
  await settings().expect(201);
  await boost().expect(201);
});
