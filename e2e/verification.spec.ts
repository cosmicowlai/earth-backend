import { expect } from '@playwright/test';
import sharp from 'sharp';
import {
  clientHeaders,
  nav,
  newTravelerContext,
  register,
  test,
  setRegistrationAge,
  withDatabase,
} from './fixtures';

test('private approval unlocks an expired account for seven days', async ({
  page,
  browser,
  baseURL,
}) => {
  const traveler = await register(page, 'Private Traveler');
  setRegistrationAge(baseURL!, traveler.id, 48);
  const reviewerContext = await newTravelerContext(browser, baseURL);
  try {
    const reviewerPage = await reviewerContext.newPage();
    const reviewer = await register(reviewerPage, 'Earth Reviewer');
    withDatabase(baseURL!, (db) =>
      db
        .prepare("UPDATE user_roles SET role = 'moderator' WHERE user_id = ?")
        .run(reviewer.id),
    );

    await page.goto('/#/settings');
    const magnet = page.getByRole('switch', { name: /Magnet mode/ });
    await magnet.click();
    await expect(
      page.getByRole('dialog', { name: 'Buy Magnet mode' }),
    ).toBeVisible();

    const selfie = await sharp({
      create: { width: 64, height: 64, channels: 3, background: '#dc9062' },
    })
      .jpeg()
      .toBuffer();
    const submission = await page.request.post('/api/verification-requests', {
      headers: clientHeaders,
      multipart: {
        photo: { name: 'selfie.jpg', mimeType: 'image/jpeg', buffer: selfie },
      },
    });
    expect(submission.status()).toBe(201);

    await reviewerPage.goto('/');
    await nav(reviewerPage, 'Messages').click();
    await reviewerPage.getByRole('button', { name: /Verifications/ }).click();
    await reviewerPage
      .getByRole('button', { name: /Private Traveler/ })
      .click();
    await reviewerPage
      .getByRole('button', { name: 'Approve', exact: true })
      .click();
    await expect(
      reviewerPage
        .getByRole('status')
        .filter({ hasText: 'Private verification approved.' }),
    ).toBeVisible();

    await page.reload();
    await magnet.click();
    await expect(magnet).toBeChecked();
    await expect(
      page.getByRole('dialog', { name: 'Buy Magnet mode' }),
    ).toHaveCount(0);

    withDatabase(baseURL!, (db) =>
      db
        .prepare(
          'UPDATE verification_messages SET created_at = ? WHERE user_id = ?',
        )
        .run(new Date(Date.now() - 8 * 86_400_000).toISOString(), traveler.id),
    );
    await page.reload();
    await expect(magnet).not.toBeChecked();
    await magnet.click();
    await expect(
      page.getByRole('dialog', { name: 'Buy Magnet mode' }),
    ).toBeVisible();
  } finally {
    await reviewerContext.close();
  }
});
