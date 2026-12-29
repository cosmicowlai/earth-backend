import { communityRulesVersion } from '../src/community/policy-version';
import { randomInt, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  expect,
  test as base,
  type APIRequestContext,
  type Browser,
  type Page,
} from '@playwright/test';

function testClientHeaders() {
  return { 'X-Forwarded-For': `198.18.${randomInt(256)}.${randomInt(1, 255)}` };
}

export const test = base.extend({
  // Playwright reads fixture dependencies from the destructured first argument.
  // eslint-disable-next-line no-empty-pattern
  extraHTTPHeaders: async ({}, use) => {
    await use(testClientHeaders());
  },
});

export function newTravelerContext(
  browser: Browser,
  baseURL: string | undefined,
) {
  return browser.newContext({ baseURL, extraHTTPHeaders: testClientHeaders() });
}

export const password = 'earth-e2e-traveler-password';
export const clientHeaders = { 'X-Earth-Client': 'web' };

export async function post(
  request: APIRequestContext,
  path: string,
  data: object,
  status = 201,
) {
  const response = await request.post(`/api${path}`, {
    headers: clientHeaders,
    data,
  });
  expect(response.status(), await response.text()).toBe(status);
  return response.json();
}

export async function register(page: Page, name: string) {
  const email = `${randomUUID()}@earth-e2e.test`;
  const { challengeId } = await post(
    page.request,
    '/auth/code',
    { email, purpose: 'signup' },
    202,
  );
  const { signupToken } = await post(page.request, '/auth/signup/verify', {
    email,
    challengeId,
    code: '123456',
  });
  return post(page.request, '/auth/register', {
    signupToken,
    name,
    age: 29,
    rulesVersion: communityRulesVersion,
    gender: 'woman',
    password,
  });
}

export function withDatabase<T>(origin: string, run: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(
    join(process.env.EARTH_E2E_DB_DIR!, `${new URL(origin).port}.sqlite`),
  );
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return run(db);
  } finally {
    db.close();
  }
}

export function setRegistrationAge(
  origin: string,
  userId: string,
  hours: number,
) {
  withDatabase(origin, (db) =>
    db
      .prepare('UPDATE users SET joined_at = ? WHERE id = ?')
      .run(new Date(Date.now() - hours * 3_600_000).toISOString(), userId),
  );
}

export function nav(page: Page, name: string | RegExp) {
  return page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('button', { name });
}

export async function openPublishedTrip(page: Page, title: string) {
  await nav(page, 'Plans').click();
  await page.getByRole('button', { name: /^Published/ }).click();
  await page.getByRole('button', { name: title, exact: true }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
}

export async function simulateHostedCheckout(page: Page) {
  await page.route('https://rzp.io/i/*', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-1);
    return route.fulfill({
      contentType: 'text/html',
      body: `<meta http-equiv="refresh" content="0; url=${new URL('/__e2e/checkout/' + encodeURIComponent(id!), page.url()).href}">`,
    });
  });
}
