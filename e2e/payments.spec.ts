import { expect } from '@playwright/test';
import {
  openPublishedTrip,
  post,
  register,
  test,
  setRegistrationAge,
  simulateHostedCheckout,
} from './fixtures';

test('expired users can buy and redeem a single Boost by card', async ({
  page,
  baseURL,
}) => {
  const user = await register(page, 'Boost Publisher');
  const title = 'Card checkout trek';
  const { id } = await post(page.request, '/trips', {
    title,
    organizer: user.name,
    origin: 'London',
    location: 'London',
    startDate: '2099-01-11',
  });
  setRegistrationAge(baseURL!, user.id, 25);
  await simulateHostedCheckout(page);
  await page.goto('/');
  await openPublishedTrip(page, title);
  await page.getByRole('button', { name: 'Boost', exact: true }).click();
  const offer = page.getByRole('dialog', { name: 'Buy a Boost' });
  await expect(offer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(offer).toBeHidden();
  await page.getByRole('button', { name: 'Boost', exact: true }).click();
  await offer.getByRole('button', { name: 'Pay $0.50 by card' }).click();
  await expect(
    page.getByRole('heading', { name: 'Razorpay test checkout' }),
  ).toBeVisible();
  await expect(page.getByText('USD 0.50')).toBeVisible();
  await page.getByRole('link', { name: 'Complete payment' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Payment status' }),
  ).toContainText('Payment confirmed');
  await page.getByRole('button', { name: 'Continue to Earth' }).click();
  await openPublishedTrip(page, title);
  await page.getByRole('button', { name: 'Boost', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Boost active' }),
  ).toBeDisabled();
  const response = await page.request.get('/api/trips?featured=true');
  expect((await response.json())[0]).toMatchObject({
    id,
    boostedUntil: expect.any(Number),
  });
  await page.goto('/#/settings');
  const payments = page.getByRole('region', { name: 'Payments', exact: true });
  await payments
    .getByRole('button', { name: 'Purchases', exact: true })
    .click();
  const history = page.getByRole('dialog', { name: 'Purchases' });
  const purchase = history.getByRole('listitem').filter({ hasText: 'Boost' });
  await expect(purchase).toContainText('$0.50');
  await expect(purchase).toContainText('Used');
  await page.keyboard.press('Escape');
  await expect(history).toBeHidden();
  await expect(
    payments.getByRole('button', { name: 'Purchases' }),
  ).toBeFocused();
});

test('Magnet trial expires and UPI checkout can be cancelled and completed', async ({
  page,
  baseURL,
}) => {
  const user = await register(page, 'Magnet Traveler');
  await simulateHostedCheckout(page);
  await page.goto('/#/settings');
  const magnet = page.getByRole('switch', { name: /Magnet mode/ });
  await magnet.click();
  await expect(magnet).toBeChecked();
  await expect(
    page.getByRole('dialog', { name: 'Buy Magnet mode' }),
  ).toHaveCount(0);

  setRegistrationAge(baseURL!, user.id, 25);
  await page.reload();
  await expect(
    page.getByText('No active access', { exact: true }),
  ).toBeVisible();
  await expect(magnet).not.toBeChecked();
  await magnet.click();
  const upi = page.getByRole('button', { name: 'Pay ₹340.00 by UPI or card' });
  await upi.click();
  await page.getByRole('link', { name: 'Cancel checkout' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Payment status' }),
  ).toContainText('expired or was cancelled');
  await page
    .getByRole('dialog', { name: 'Payment status' })
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await page.waitForURL('**/#/settings');
  await expect(magnet).not.toBeChecked();
  await magnet.click();
  await upi.click();
  await expect(page.getByText('INR 340.00')).toBeVisible();
  await page.getByRole('link', { name: 'Complete payment' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Payment status' }),
  ).toContainText('Payment confirmed');
  await page.getByRole('button', { name: 'Continue to Earth' }).click();
  await expect(magnet).toBeChecked();
  const payments = page.getByRole('region', { name: 'Payments', exact: true });
  await payments
    .getByRole('button', { name: 'Purchases', exact: true })
    .click();
  const history = page.getByRole('dialog', { name: 'Purchases' });
  const purchase = history.getByRole('listitem');
  await expect(purchase).toHaveCount(1);
  await expect(purchase).toContainText('Magnet mode');
  await expect(purchase).toContainText('₹340.00');
  await history.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(
    payments.getByText('Magnet valid till', { exact: true }),
  ).toBeVisible();
  await expect(payments.locator('time')).toBeVisible();
  await expect(
    page
      .getByRole('group', { name: 'Magnet mode', exact: true })
      .getByText('Magnet valid till', { exact: true }),
  ).toHaveCount(0);
});

test.describe('paywall disabled', () => {
  test.use({ baseURL: 'http://127.0.0.1:4418' });
  test('Boost and Magnet stay available after the free period', async ({
    page,
    baseURL,
  }) => {
    const user = await register(page, 'Free Publisher');
    const title = 'Always open trek';
    await post(page.request, '/trips', {
      title,
      organizer: user.name,
      origin: 'London',
      location: 'London',
      startDate: '2099-01-12',
    });
    setRegistrationAge(baseURL!, user.id, 30);
    await page.goto('/#/settings');
    await expect(
      page.getByText('No expiration', { exact: true }),
    ).toBeVisible();
    const magnet = page.getByRole('switch', { name: /Magnet mode/ });
    await magnet.click();
    await expect(magnet).toBeChecked();
    await expect(
      page.getByRole('dialog', { name: 'Buy Magnet mode' }),
    ).toHaveCount(0);
    await openPublishedTrip(page, title);
    await page.getByRole('button', { name: 'Boost', exact: true }).click();
    await expect(
      page.getByRole('button', { name: 'Boost active' }),
    ).toBeDisabled();
    await expect(page.getByRole('dialog', { name: 'Buy a Boost' })).toHaveCount(
      0,
    );
  });
});
