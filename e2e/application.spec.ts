import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import {
  nav,
  newTravelerContext,
  openPublishedTrip,
  password,
  post,
  register,
  test,
  withDatabase,
} from './fixtures';

test('a guest can register, log out and sign in with a password', async ({
  page,
}) => {
  const email = `${randomUUID()}@earth-e2e.test`;
  await page.goto('/');
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Create an account/ }).click();
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByRole('button', { name: 'Send code' }).click();
  await dialog.getByLabel('Verification code').fill('123456');
  await dialog.getByRole('button', { name: 'Verify code' }).click();
  await dialog.getByLabel('Your name').fill('New Earth Traveler');
  await dialog.getByLabel('Age').fill('29');
  await expect(dialog.getByText(/By signing up, you confirm/)).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Gender' }).click();
  await dialog.getByRole('option', { name: 'Woman', exact: true }).click();
  await dialog.getByLabel(/Password/).fill(password);
  await dialog
    .getByRole('button', { name: 'Create account', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Open my profile' }),
  ).toBeVisible();

  await page.getByLabel('Account and appearance').click();
  await page.getByRole('button', { name: 'Log out' }).click();
  await page.getByRole('button', { name: 'Log in', exact: true }).click();
  await dialog.getByLabel('Email').fill(email);
  await dialog.getByLabel('Password', { exact: true }).fill(password);
  await dialog.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Open my profile' }),
  ).toBeVisible();
});

test('publisher posts a trip, sees it in Plans, and a traveler requests and joins', async ({
  page,
  browser,
  baseURL,
}) => {
  const title = 'Browser hike in London';
  const host = await register(page, 'London Host');
  await page.goto('/');
  await page.getByRole('button', { name: 'Publish trip', exact: true }).click();
  const composer = page.getByRole('dialog', { name: 'Publish a travel plan' });
  await composer.getByLabel('Trip title').fill(title);
  await composer.getByLabel('Traveling to').fill('London');
  await composer.getByLabel('Traveling from').fill('London');
  await composer.locator('input[name="startDate"]').fill('2099-02-01');
  await composer.getByRole('button', { name: 'Nature' }).click();
  await composer.getByRole('button', { name: /Publish trip/ }).click();
  await expect(composer).toBeHidden();
  await openPublishedTrip(page, title);
  await expect(page.getByRole('button', { name: 'Report trip' })).toHaveCount(
    0,
  );

  const guestContext = await newTravelerContext(browser, baseURL);
  try {
    const guest = await guestContext.newPage();
    await register(guest, 'London Guest');
    await guest.goto('/');
    const search = guest
      .getByRole('main')
      .getByRole('search', { name: 'Find destination trips' });
    await search.getByRole('combobox', { name: 'Place' }).fill('London');
    await search
      .getByRole('button', { name: 'Find destination trips' })
      .click();
    await guest.getByRole('button', { name: title, exact: true }).click();
    const planActions = guest
      .getByRole('complementary')
      .filter({ hasText: 'Your plan' });
    await planActions.getByRole('button', { name: 'Report trip' }).click();
    const report = guest.getByRole('dialog', { name: 'Report trip' });
    await expect(report).toHaveClass(/rejection-dialog/);
    await report.getByRole('button', { name: 'Cancel', exact: true }).click();
    await guest.getByRole('button', { name: 'Request to join' }).click();
    await guest
      .getByLabel('Introduce yourself and your travel plans')
      .fill('I would love to join this hike.');
    await guest.getByRole('button', { name: 'Send travel request' }).click();
    await expect(
      guest.getByRole('button', { name: /View conversation/ }),
    ).toBeVisible();

    await nav(guest, 'Plans').click();
    await guest
      .getByRole('button', { name: 'Requested (1)', exact: true })
      .click();
    await guest.getByRole('button', { name: title, exact: true }).click();
    await expect(guest.getByRole('heading', { name: title })).toBeVisible();
    await guest
      .locator('.trip-breadcrumb')
      .getByRole('button', { name: 'Discover' })
      .click();
    await expect(
      guest.getByRole('button', { name: 'Requested (1)', exact: true }),
    ).toHaveAttribute('aria-pressed', 'true');

    await page.getByRole('button', { name: /View requests/i }).click();
    await page
      .getByRole('button', { name: 'Accept request from London Guest' })
      .click();
    await expect(
      page.getByLabel("View London Guest's profile (accepted)"),
    ).toBeVisible();
    await nav(guest, 'Plans').click();
    await expect(
      guest.getByRole('button', { name: 'Requested (0)', exact: true }),
    ).toBeVisible();
    await guest.getByRole('button', { name: /^Joined/ }).click();
    await expect(
      guest.getByRole('button', { name: title, exact: true }),
    ).toBeVisible();

    await nav(guest, /Messages/).click();
    await expect(
      guest.getByText(host.name, { exact: true }).first(),
    ).toBeVisible();
  } finally {
    await guestContext.close();
  }
});

test('a publisher creates, discovers, and boosts a Quickie', async ({
  page,
}) => {
  const title = 'Browser coffee meetup';
  await register(page, 'Quickie Host');
  await page.goto('/');
  await nav(page, 'Quickies').click();
  await page
    .getByRole('button', { name: 'Publish Quickie', exact: true })
    .click();
  const composer = page.getByRole('dialog', { name: 'Publish a Quickie' });
  await composer.getByLabel('Title').fill(title);
  await composer.getByLabel('Description').fill('Coffee and conversation.');
  await composer.getByLabel('City').fill('London');
  await composer.getByRole('button', { name: 'Art', exact: true }).click();
  await composer.getByRole('button', { name: /Publish Quickie/ }).click();
  await expect(composer).toBeHidden();

  await page.getByRole('button', { name: title, exact: true }).click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Report Quickie' }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Boost', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Boost active' }),
  ).toBeDisabled();
});

test('the Requested tab opens a Quickie join request and returns to Plans', async ({
  page,
  browser,
  baseURL,
}) => {
  await register(page, 'Quickie Request Host');
  const quickie = await post(page.request, '/quickies', {
    title: 'Saturday cafe group',
    description: 'Meet at the cafe for coffee and a walk.',
    city: 'London',
    tags: ['Art'],
    groupSize: 4,
  });
  const context = await newTravelerContext(browser, baseURL);
  try {
    const traveler = await context.newPage();
    await register(traveler, 'Quickie Request Traveler');
    await post(traveler.request, `/quickies/${quickie.id}/join`, {});
    await traveler.setViewportSize({ width: 390, height: 844 });
    await traveler.goto('/#/plans');
    const requested = traveler.getByRole('button', {
      name: 'Requested (1)',
      exact: true,
    });
    await requested.click();
    await traveler
      .getByRole('button', { name: quickie.title, exact: true })
      .click();
    await expect(
      traveler.getByRole('heading', { name: quickie.title }),
    ).toBeVisible();
    await traveler.getByRole('button', { name: 'Back to Plans' }).click();
    await expect(requested).toHaveAttribute('aria-pressed', 'true');
  } finally {
    await context.close();
  }
});

test('Quickie photos fill the mobile plan width for a guest', async ({
  page,
  browser,
  baseURL,
}) => {
  await register(page, 'Gallery Publisher');
  const title = 'Mobile gallery meetup';
  const quickie = await post(page.request, '/quickies', {
    title,
    description: 'A walk around town with time for photos.',
    city: 'London',
    tags: ['Art'],
  });
  const context = await newTravelerContext(browser, baseURL);
  try {
    const guest = await context.newPage();
    await guest.setViewportSize({ width: 600, height: 900 });
    await guest.route(`**/api/quickies/${quickie.id}`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          photos: [
            '/quickie-gallery-test/portrait',
            '/quickie-gallery-test/landscape',
          ],
        },
      });
    });
    await guest.route('**/quickie-gallery-test/*', (route) => {
      const portrait = route.request().url().endsWith('/portrait');
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${portrait ? 120 : 360}" height="${portrait ? 360 : 120}"></svg>`,
      });
    });
    await guest.goto('/');
    await guest
      .getByRole('navigation', { name: 'Mobile navigation' })
      .getByRole('button', { name: 'Quickies' })
      .click();
    await guest.getByRole('button', { name: title, exact: true }).click();
    const gallery = guest.getByLabel('Quickie photos');
    await expect(gallery.getByRole('img')).toHaveCount(2);
    const planWidth = await guest
      .getByRole('heading', { name: title })
      .evaluate(
        (heading) =>
          heading.closest('.detail-experience')!.getBoundingClientRect().width,
      );
    for (const photo of await gallery.getByRole('img').all()) {
      await expect
        .poll(async () => (await photo.boundingBox())?.width)
        .toBe(planWidth);
    }
  } finally {
    await context.close();
  }
});

test('a mobile guest can navigate discovery, Quickies, and login-gated Plans', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const mobile = page.getByRole('navigation', { name: 'Mobile navigation' });
  await mobile.getByRole('button', { name: 'Quickies' }).click();
  await expect(
    page.getByRole('region', { name: 'Search Quickies' }),
  ).toBeVisible();
  await mobile.getByRole('button', { name: 'Plans' }).click();
  await page
    .getByRole('main')
    .getByRole('button', { name: 'Log in', exact: true })
    .click();
  await expect(
    page.getByRole('dialog', { name: 'Welcome back, traveler.' }),
  ).toBeVisible();
});

test('privacy and web account deletion are available from a phone browser', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/privacy');
  await expect(
    page.getByRole('heading', { name: 'Privacy', exact: true }),
  ).toBeVisible();
  await page.getByRole('link', { name: 'Delete your account' }).click();
  await expect(
    page.getByRole('link', {
      name: 'Sign in on the website to delete account',
    }),
  ).toBeVisible();

  await register(page, 'Deleting Traveler');
  await page.reload();
  await page
    .getByRole('link', { name: 'Open Settings to delete account' })
    .click();
  await page
    .getByRole('button', { name: 'Delete account', exact: true })
    .click();
  await page
    .getByRole('button', { name: 'Delete account permanently' })
    .click();
  await expect(page).toHaveURL(/\/$/);
  const session = await page.request.get('/api/auth/me');
  expect((await session.json()).user).toBeNull();
});

test('Magnet follows both Location settings and browser permission', async ({
  page,
}) => {
  await register(page, 'Location Traveler');
  await page.addInitScript(() => {
    const permission = Object.assign(new EventTarget(), { state: 'granted' });
    const query = navigator.permissions.query.bind(navigator.permissions);
    Object.defineProperty(navigator.permissions, 'query', {
      value: (descriptor: PermissionDescriptor) =>
        descriptor.name === 'geolocation'
          ? Promise.resolve(permission)
          : query(descriptor),
    });
    window.addEventListener('test-deny-location', () => {
      permission.state = 'denied';
      permission.dispatchEvent(new Event('change'));
    });
  });
  await page.goto('/#/settings');
  const location = page.getByRole('switch', { name: /^Location / });
  const magnet = page.getByRole('switch', { name: /^Magnet mode / });
  await expect(magnet).toBeEnabled();
  const radius = page.getByRole('slider', { name: /Pull radius/ });
  const radiusTop = () =>
    radius.evaluate(
      (element) => element.getBoundingClientRect().top + window.scrollY,
    );
  const initialRadiusTop = await radiusTop();
  await location.uncheck();
  await expect(magnet).toBeDisabled();
  await expect(
    page.getByText('Turn on Location under Privacy to find Pulls.'),
  ).toBeVisible();
  await expect.poll(radiusTop).toBe(initialRadiusTop);
  await location.click();
  await expect(location).toBeChecked();
  await expect(magnet).toBeEnabled();
  await page.evaluate(() =>
    window.dispatchEvent(new Event('test-deny-location')),
  );
  await expect(magnet).toBeDisabled();
  await nav(page, 'Discover').click();
  await expect(
    page.locator('summary[aria-label*="London"]').first(),
  ).toBeVisible();
});

test('moderator resolves a shared report and Team Earth notifies both sides', async ({
  page,
  browser,
  baseURL,
}) => {
  const moderator = await register(page, 'Report Moderator');
  withDatabase(baseURL!, (db) =>
    db
      .prepare("UPDATE user_roles SET role = 'moderator' WHERE user_id = ?")
      .run(moderator.id),
  );
  const contexts = await Promise.all(
    Array.from({ length: 3 }, () => newTravelerContext(browser, baseURL)),
  );
  try {
    const [subjectPage, firstPage, secondPage] = await Promise.all(
      contexts.map((context) => context.newPage()),
    );
    const subject = await register(subjectPage!, 'Reported Traveler');
    const firstReporter = await register(firstPage!, 'Report One');
    await register(secondPage!, 'Report Two');
    const photoId = randomUUID();
    const photoUrl = `/api/media/${photoId}`;
    withDatabase(baseURL!, (db) => {
      expect(
        db
          .prepare('SELECT role FROM user_roles WHERE user_id = ?')
          .get(firstReporter.id)?.role,
      ).toBe('standard');
      db.prepare(
        "UPDATE user_roles SET role = 'business' WHERE user_id = ?",
      ).run(firstReporter.id);
      db.prepare('INSERT INTO photos (id, user_id, data) VALUES (?, ?, ?)').run(
        photoId,
        subject.id,
        Buffer.from('test photo bytes'),
      );
    });
    await post(subjectPage!.request, `/profiles/${subject.id}`, {
      bio: 'Profile to review',
      interests: [],
      avatarUrl: photoUrl,
    });
    expect((await firstPage!.request.get(photoUrl)).status()).toBe(200);

    for (const [reporter, text] of [
      [firstPage!, 'Spam or scam: First report description'],
      [secondPage!, 'Harassment or bullying'],
    ] as const) {
      await post(reporter.request, `/profiles/${subject.id}/report`, { text });
    }
    const unauthorized = await firstPage!.request.get(
      '/api/moderation/reports',
    );
    expect(await unauthorized.json()).toEqual({
      isModerator: false,
      cases: [],
    });

    await page.goto('/');
    await nav(page, 'Messages').click();
    await page
      .getByRole('button', { name: 'Reports (1)', exact: true })
      .click();
    await page
      .getByRole('button', { name: /Reported Traveler.*Content reports/ })
      .click();
    const history = page.getByLabel('Reports for this account');
    await expect(
      history.getByRole('button', { name: 'Report One' }),
    ).toBeVisible();
    await expect(
      history.getByRole('button', { name: 'Report Two' }),
    ).toBeVisible();
    await expect(
      history.getByText('First report description', { exact: false }),
    ).toBeVisible();
    const inbox = await page.request.get('/api/moderation/reports');
    const { cases } = await inbox.json();
    await post(
      firstPage!.request,
      `/moderation/reports/${cases[0].id}`,
      { action: 'ban' },
      403,
    );

    await history.getByRole('button', { name: 'Take action' }).click();
    const dialog = page.getByRole('dialog', { name: 'Take action' });
    await dialog.getByRole('combobox', { name: 'Action' }).click();
    await dialog.getByRole('option', { name: 'Remove content' }).click();
    await dialog
      .getByLabel('Remarks (optional)')
      .fill('Reviewed under the Community Rules.');
    await dialog.getByRole('button', { name: 'Confirm action' }).click();
    await expect(
      page.getByRole('button', { name: 'Reports (0)', exact: true }),
    ).toBeVisible();
    await expect(page.getByText('No open reports')).toBeVisible();

    expect((await firstPage!.request.get(photoUrl)).status()).toBe(404);
    withDatabase(baseURL!, (db) =>
      expect(
        db.prepare('SELECT 1 FROM photos WHERE id = ?').get(photoId),
      ).toBeUndefined(),
    );
    const profileResponse = await subjectPage!.request.get(
      `/api/profiles/${subject.id}`,
    );
    expect(await profileResponse.text()).not.toContain('Reported Traveler');
    for (const recipient of [subjectPage!, firstPage!, secondPage!]) {
      const response = await recipient.request.get('/api/messages/team-earth');
      expect(response.ok(), await response.text()).toBe(true);
      const { messages } = await response.json();
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        senderName: 'Team Earth',
        text: expect.stringContaining('The reported content was removed.'),
      });
      expect(messages[0].text).toContain('Reviewed under the Community Rules.');
      expect(messages[0].text).not.toContain('Report One');
    }

    const threadId = randomUUID();
    const messageId = withDatabase(baseURL!, (db) => {
      db.prepare(
        `INSERT INTO direct_threads (id, sender_id, recipient_id, status) VALUES (?, ?, ?, 'accepted')`,
      ).run(threadId, subject.id, firstReporter.id);
      const message =
        db.prepare(`INSERT INTO direct_messages (thread_id, sender_id, text, created_at)
        VALUES (?, ?, ?, ?) `);
      message.run(
        threadId,
        firstReporter.id,
        'Unrelated chat message',
        new Date().toISOString(),
      );
      return Number(
        message.run(
          threadId,
          subject.id,
          'Reported chat message text',
          new Date().toISOString(),
        ).lastInsertRowid,
      );
    });
    await post(firstPage!.request, `/messages/${threadId}/report`, {
      text: 'Harassment or bullying',
      messageId,
      excerpt: 'Unverified replacement',
    });
    const chatInbox = await page.request.get('/api/moderation/reports');
    const chatCase = (await chatInbox.json()).cases[0];
    expect(chatCase.reports[0].evidence.text).toBe(
      'Reported chat message text',
    );
    await post(page.request, `/moderation/reports/${chatCase.id}`, {
      action: 'remove',
    });
    const chat = await firstPage!.request.get(`/api/messages/${threadId}`);
    const remaining = (await chat.json()).messages;
    expect(remaining.map(({ text }: { text: string }) => text)).toEqual([
      'Unrelated chat message',
    ]);

    for (const action of ['warn', 'none', 'ban']) {
      await post(firstPage!.request, `/profiles/${subject.id}/report`, {
        text: 'Unsafe behavior',
      });
      const report = (
        await (await page.request.get('/api/moderation/reports')).json()
      ).cases[0];
      await post(page.request, `/moderation/reports/${report.id}`, { action });
    }
    await post(
      subjectPage!.request,
      `/messages/${threadId}`,
      { text: 'Attempt to message after ban' },
      403,
    );
    const notice = await subjectPage!.request.get('/api/messages/team-earth');
    expect((await notice.json()).messages.at(-1).text).toContain(
      'account was banned',
    );

    const viewer = firstPage!;
    withDatabase(baseURL!, (db) =>
      db
        .prepare(
          'INSERT INTO account_blocks (user_id, blocked_id) VALUES (?, ?)',
        )
        .run(subject.id, firstReporter.id),
    );
    await viewer.goto('/');
    await nav(viewer, 'Messages').click();
    await viewer.getByRole('button', { name: /^All \(/ }).click();
    const thread = viewer.getByRole('button', {
      name: /Earth traveler.*Unrelated chat message/,
    });
    await thread.click();
    const actions = viewer.locator('summary[aria-label="Chat actions"]');
    await actions.click();
    await viewer.getByText('Report', { exact: true }).click();
    const reportDialog = viewer.getByRole('dialog', { name: 'Report chat' });
    await reportDialog.getByRole('combobox', { name: 'Reason' }).click();
    await reportDialog.getByRole('option', { name: 'Unsafe behavior' }).click();
    await reportDialog
      .getByRole('button', { name: 'Report chat', exact: true })
      .click();
    await expect(viewer.getByText('Report submitted.')).toBeVisible();

    await actions.click();
    await viewer.getByText('Block', { exact: true }).click();
    await viewer
      .getByRole('dialog', { name: 'Block traveler' })
      .getByRole('button', { name: 'Block traveler' })
      .click();
    await expect(viewer.getByText('Earth traveler was blocked.')).toBeVisible();
    await thread.click();
    await actions.click();
    await viewer.getByText('Delete chat', { exact: true }).click();
    await viewer
      .getByRole('dialog', { name: 'Delete chat' })
      .getByRole('button', { name: 'Delete chat' })
      .click();
    await expect(
      viewer.getByText('Chat removed from your inbox.'),
    ).toBeVisible();
    await expect(thread).toHaveCount(0);
    withDatabase(baseURL!, (db) =>
      db
        .prepare("UPDATE user_roles SET role = 'standard' WHERE user_id = ?")
        .run(moderator.id),
    );
    const revoked = await page.request.get('/api/moderation/reports');
    expect(await revoked.json()).toEqual({ isModerator: false, cases: [] });
    const verification = await page.request.get('/api/verification-requests');
    expect(await verification.json()).toEqual({
      isModerator: false,
      requests: [],
    });
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
});

test('session lookup failure offers a retry instead of showing an anonymous account', async ({
  page,
}) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ status: 503, json: { message: 'Unavailable' } }),
  );
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('check your session');
  await page.unroute('**/api/auth/me');
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(
    page.getByRole('button', { name: 'Log in', exact: true }),
  ).toBeVisible();
});

test('an unfinished Quickie survives a reload in the same tab', async ({
  page,
}) => {
  await register(page, 'Draft host');
  await page.goto('/');
  await nav(page, 'Quickies').click();
  const open = () =>
    page.getByRole('button', { name: 'Publish Quickie', exact: true }).click();
  await open();
  const composer = page.getByRole('dialog', { name: 'Publish a Quickie' });
  await composer.getByLabel('Title').fill('Draft coffee');
  await page.reload();
  await open();
  await expect(composer.getByLabel('Title')).toHaveValue('Draft coffee');
});
