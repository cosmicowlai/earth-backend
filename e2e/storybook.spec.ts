import { expect, test } from '@playwright/test';

const stories = [
  ['community-planboostbutton--activated', 'button', 'Boost active'],
  ['community-planboostbutton--purchase-required', 'dialog', 'Buy a Boost'],
  ['community-paymentchoices--checkout-unavailable', 'alert', undefined],
  ['community-paymentreturn--boost-confirmed', 'status', undefined],
  ['community-paymentreturn--pending', 'button', 'Check again'],
  ['community-settings--magnet-purchase-required', 'dialog', 'Buy Magnet mode'],
  ['community-settings--purchase-history', 'dialog', 'Purchases'],
  ['community-inboxlist--magnet-pulls', 'button', /Pulls/],
  ['community-conversationactions--open', 'button', 'Report'],
  ['atomics-womenonlychoice--available', 'button', 'Women only'],
  ['community-messages--moderator-reports', 'button', 'Reports (1)'],
  ['community-inboxlist--reports', 'button', /Content reports/],
  ['community-inboxlist--empty-reports', 'button', 'Reports (0)'],
  ['community-messages--no-open-reports', 'button', 'Reports (0)'],
  ['community-messages--closed-chat', 'button', 'Delete chat'],
  ['community-messages--closed-group-chat', 'button', 'Block'],
  ['community-reportconversation--multiple-cases', 'button', 'Take action'],
  ['community-plans--requested', 'button', 'Requested (2)'],
  ['community-plans--no-requests', 'button', 'Requested (0)'],
] as const;

for (const [id, role, name] of stories) {
  test(`Storybook renders ${id}`, async ({ page }) => {
    const errors: Error[] = [];
    page.on('pageerror', (error) => errors.push(error));
    await page.goto(
      `http://127.0.0.1:4419/iframe.html?id=${id}&viewMode=story`,
    );
    await expect(page.getByRole(role, { name }).first()).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('payment choices show in Storybook Docs', async ({ page }) => {
  test.setTimeout(45_000);
  await page.goto(
    'http://127.0.0.1:4419/?path=/docs/community-paymentchoices--docs',
  );
  const canvas = page
    .frameLocator('#storybook-preview-iframe')
    .locator('#story--community-paymentchoices--boost--primary');
  await expect(
    canvas.getByRole('heading', { name: 'Buy a Boost' }),
  ).toBeVisible({ timeout: 20_000 });
  await expect(
    canvas.getByRole('button', { name: 'Pay ₹42.50 by UPI or card' }),
  ).toBeVisible();
});

test('Storybook payment choices open a simulated checkout and return', async ({
  page,
}) => {
  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-paymentchoices--magnet-mode&viewMode=story',
  );
  await page
    .getByRole('button', { name: 'Pay ₹340.00 by UPI or card' })
    .click();
  const checkout = page.getByRole('region', { name: 'Simulated checkout' });
  await expect(checkout).toContainText('30 days of Magnet mode · ₹340.00');
  await checkout
    .getByRole('link', { name: 'Simulate successful payment' })
    .click();
  await expect(page.getByRole('status')).toHaveText(
    'Payment confirmed. You can turn on Magnet mode in Settings.',
  );
});

test('payment dialog uses the Earth dark theme and fits a phone viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-paymentchoices--mobile-dark&viewMode=story',
  );
  const dialog = page.getByRole('dialog', { name: 'Buy Magnet mode' });
  await expect(dialog).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(
    dialog.getByRole('button', { name: 'Pay $4.00 by card' }),
  ).toHaveClass('trip-primary');
  await expect(
    dialog.getByRole('button', { name: 'Pay ₹340.00 by UPI or card' }),
  ).toBeInViewport();
  expect(
    await dialog.evaluate((element) => element.scrollWidth),
  ).toBeLessThanOrEqual((await dialog.boundingBox())!.width);
});

test('review reports are available after opening a review', async ({
  page,
}) => {
  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-profilereviews--default&viewMode=story',
  );
  const report = page.getByRole('button', { name: 'Report review' });
  const readReview = page.getByRole('button', { name: /Read .* review/ });
  await expect(readReview).toBeVisible();
  await expect(report).toHaveCount(0);
  await readReview.click();
  const review = page.getByRole('dialog', { name: 'Traveler review' });
  const reviewFooter = review
    .locator('footer')
    .filter({ hasText: 'Shared trip:' });
  await expect(
    reviewFooter.getByRole('button', { name: 'Report review' }),
  ).toHaveCSS('text-decoration-line', 'underline');
  await report.click();
  const reportDialog = page.getByRole('dialog', { name: 'Report review' });
  await expect(reportDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(reportDialog).toBeHidden();
  await expect(review).toBeVisible();

  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-profilecollectionmodal--default&viewMode=story',
  );
  const allReviews = page.getByRole('dialog', { name: 'All traveler reviews' });
  await expect(
    allReviews
      .locator('.collection-review-footer')
      .filter({ hasText: 'Shared trip:' })
      .getByRole('button', { name: 'Report review' }),
  ).toBeVisible();
  await report.click();
  await expect(reportDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(reportDialog).toBeHidden();
  await expect(allReviews).toBeVisible();
});

test('profile scrollbars appear only while their section is hovered', async ({
  page,
}) => {
  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-profile--scrollable-collections&viewMode=story',
  );
  const trips = page.locator('.completed-trip-list');
  const reviews = page.locator('.profile-reviews');
  const transparent = 'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)';
  await expect(trips).toBeVisible();
  await expect(reviews).toBeVisible();

  for (const [scroller, other, heading] of [
    [trips, reviews, 'Completed adventures'],
    [reviews, trips, 'Words from travel companions'],
  ] as const) {
    const overflow = await scroller.evaluate(
      (row) => row.scrollWidth - row.clientWidth,
    );
    expect(overflow).toBeGreaterThan(0);
    await page
      .getByRole('heading', { name: heading, exact: true })
      .scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await expect(scroller).toHaveCSS('scrollbar-color', transparent);
    const height = await scroller.evaluate(
      (row) => row.getBoundingClientRect().height,
    );
    await page.getByRole('heading', { name: heading, exact: true }).hover();
    await expect(scroller).not.toHaveCSS('scrollbar-color', transparent);
    await expect(other).toHaveCSS('scrollbar-color', transparent);
    expect(
      await scroller.evaluate((row) => row.getBoundingClientRect().height),
    ).toBe(height);
    await page.mouse.move(0, 0);
    await expect(scroller).toHaveCSS('scrollbar-color', transparent);
  }
});

test('profile collections still scroll on a touch viewport', async ({
  browser,
}) => {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: browser.browserType().name() !== 'firefox',
  });
  try {
    await page.goto(
      'http://127.0.0.1:4419/iframe.html?id=community-profile--scrollable-collections-mobile&viewMode=story',
    );
    for (const selector of ['.completed-trip-list', '.profile-reviews']) {
      const scroller = page.locator(selector);
      await expect(scroller).toBeVisible();
      await expect(scroller).toHaveCSS(
        'scrollbar-color',
        'rgba(0, 0, 0, 0) rgba(0, 0, 0, 0)',
      );
      await scroller.evaluate((row) => {
        row.scrollLeft = row.scrollWidth;
      });
      await expect
        .poll(() => scroller.evaluate((row) => row.scrollLeft))
        .toBeGreaterThan(0);
    }
  } finally {
    await page.close();
  }
});

test('a failed report submission keeps the selected reason and details', async ({
  page,
}) => {
  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-reportcontent--report-error&viewMode=story',
  );
  const dialog = page.getByRole('dialog', { name: 'Report review' });
  await dialog.getByRole('combobox', { name: 'Reason' }).click();
  await dialog.getByRole('option', { name: 'Spam or scam' }).click();
  await dialog.getByLabel('Details (optional)').fill('Please check this.');
  await dialog
    .getByRole('button', { name: 'Report review', exact: true })
    .click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'This example could not be loaded.',
  );
  await expect(dialog.getByLabel('Details (optional)')).toHaveValue(
    'Please check this.',
  );
  await expect(
    dialog.getByRole('button', { name: 'Report review', exact: true }),
  ).toBeEnabled();
});

test('a failed moderation action keeps the remarks available for retry', async ({
  page,
}) => {
  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-reportconversation--action-error&viewMode=story',
  );
  const dialog = page.getByRole('dialog', { name: 'Take action' });
  await dialog.getByRole('combobox', { name: 'Action' }).click();
  await dialog.getByRole('option', { name: 'Warn user' }).click();
  await dialog
    .getByLabel('Remarks (optional)')
    .fill('Please review the Community Rules.');
  await dialog.getByRole('button', { name: 'Confirm action' }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'This example could not be loaded.',
  );
  await expect(dialog.getByLabel('Remarks (optional)')).toHaveValue(
    'Please review the Community Rules.',
  );
  await expect(
    dialog.getByRole('button', { name: 'Confirm action' }),
  ).toBeEnabled();
});

test('reports are hidden in the regular traveler inbox', async ({ page }) => {
  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-messages--default&viewMode=story',
  );
  await expect(
    page.getByRole('button', { name: /^Verifications/ }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /^Reports/ })).toHaveCount(0);
});

test('submitting a review report shows confirmation in its footer', async ({
  page,
}) => {
  await page.goto(
    'http://127.0.0.1:4419/iframe.html?id=community-profilereviews--open-review&viewMode=story',
  );
  const review = page.getByRole('dialog', { name: 'Traveler review' });
  await review.getByRole('button', { name: 'Report review' }).click();
  const report = page.getByRole('dialog', { name: 'Report review' });
  await report.getByRole('combobox', { name: 'Reason' }).click();
  await report.getByRole('option', { name: 'Inappropriate content' }).click();
  await report
    .getByRole('button', { name: 'Report review', exact: true })
    .click();
  await expect(review.locator('footer').getByRole('status')).toHaveText(
    'Report sent',
  );
  await expect(report).toBeHidden();
});

test('policy pages show a single page title on desktop and mobile', async ({
  page,
}) => {
  for (const [story, title] of [
    ['privacy', 'Privacy'],
    ['community-rules', 'Community Rules'],
    ['child-safety', 'Child Safety'],
  ]) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(
      `http://127.0.0.1:4419/iframe.html?id=community-policypage--${story}&viewMode=story`,
    );
    const heading = page.getByRole('heading', {
      level: 1,
      name: title,
      exact: true,
    });
    await expect(heading).toHaveClass('policy-desktop-title');
    await expect(
      page.getByRole('button', { name: 'Back', exact: true }),
    ).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(heading).toHaveClass('mobile-page-title');
    await expect(
      page.locator('.policy-mobile-heading').getByRole('button'),
    ).toBeVisible();
  }
});
