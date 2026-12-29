import 'reflect-metadata';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import { validateEnvironment } from '../src/config/environment';

test('Swagger serves local assets, DTO schemas, saved requests and a separate playground', async (t) => {
  const module = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TRIPS_DATABASE)
    .useValue(new DatabaseSync(':memory:'))
    .compile();
  const app = module.createNestApplication({ logger: false });
  const config = app.get(ConfigService);
  t.mock.method(config, 'get', (key: string) =>
    key === 'SWAGGER_ENABLED'
      ? true
      : ConfigService.prototype.get.call(config, key),
  );
  configureApp(app);
  await app.init();
  t.after(() => app.close());

  const agent = request.agent(app.getHttpServer());
  await agent
    .get('/api/docs')
    .expect(200)
    .expect(/swagger-ui-bundle\.js/);
  await agent.get('/api/docs/swagger-ui-bundle.js').expect(200);
  await agent.get('/api/docs/swagger-ui.css').expect(200);
  await agent.get('/api/docs/integrations').expect(200);
  const full = (await agent.get('/api/docs/openapi.json').expect(200)).body;
  const playground = (
    await agent.get('/api/docs/integrations/openapi.json').expect(200)
  ).body;
  assert.ok(full.paths['/messages/team-earth'].get);
  assert.ok(full.paths['/auth/sign-in/social'].post);
  assert.ok(full.paths['/auth/callback/google'].get);
  assert.ok(
    full.paths['/verification-requests'].post.requestBody.content[
      'multipart/form-data'
    ],
  );
  const trip = full.components.schemas.CreateTripDto;
  assert.ok(trip.required.includes('title'));
  assert.ok(!trip.required.includes('budget'));
  assert.equal(trip.properties.budget.maximum, 10000000);
  assert.equal(
    full.paths['/trips'].get.parameters.find(
      ({ name }) => name === 'categories',
    ).explode,
    false,
  );
  assert.equal(playground.paths['/trips'], undefined);

  const base = { 'X-Earth-Client': 'web' };
  const codeExamples =
    playground.paths['/auth/code'].post.requestBody.content['application/json']
      .examples;
  const verifyExamples =
    playground.paths['/auth/signup/verify'].post.requestBody.content[
      'application/json'
    ].examples;
  const registration =
    playground.paths['/auth/register'].post.requestBody.content[
      'application/json'
    ].examples.minimal.value;
  for (const [channel, issueExample, verifyExample] of [
    ['email', codeExamples.emailSignup, verifyExamples.emailCode],
    ['phone', codeExamples.smsSignup, verifyExamples.smsCode],
  ] as const) {
    const challenge = await agent
      .post('/api/auth/code')
      .set(base)
      .send(issueExample.value)
      .expect(202);
    assert.ok(challenge.body.challengeId);
    const proof = await agent
      .post('/api/auth/signup/verify')
      .set(base)
      .send({
        ...verifyExample.value,
        [channel]: issueExample.value[channel],
        challengeId: challenge.body.challengeId,
      })
      .expect(201);
    await agent
      .post('/api/auth/register')
      .set(base)
      .send({
        ...registration,
        signupToken: proof.body.signupToken,
      })
      .expect(201);
  }
  const parameters = playground.paths['/location/cities'].get.parameters;
  await agent
    .get('/api/location/cities')
    .query({ q: parameters[0].example })
    .expect(200);
  const coordinates =
    playground.paths['/location/resolve'].post.requestBody.content[
      'application/json'
    ].examples.sanFrancisco.value;
  await agent
    .post('/api/location/resolve')
    .set(base)
    .send(coordinates)
    .expect(200);
});

test('live delivery testing requires explicit development configuration', () => {
  assert.equal(
    validateEnvironment({ NODE_ENV: 'development' }).AUTH_TEST_DELIVERY,
    'off',
  );
  assert.throws(
    () =>
      validateEnvironment({ NODE_ENV: 'test', AUTH_TEST_DELIVERY: 'email' }),
    /only available in development/,
  );
  assert.throws(
    () =>
      validateEnvironment({
        NODE_ENV: 'development',
        AUTH_TEST_DELIVERY: 'email',
      }),
    /BREVO_API_KEY/,
  );
  assert.equal(
    validateEnvironment({
      NODE_ENV: 'development',
      AUTH_TEST_DELIVERY: 'email',
      BREVO_API_KEY: 'test-key',
      AUTH_FROM_EMAIL: 'verify@example.com',
    }).AUTH_TEST_DELIVERY,
    'email',
  );
});
