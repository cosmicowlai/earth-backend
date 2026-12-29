import { isSupportedCountry, type CountryCode } from 'libphonenumber-js';

/** Fail at startup rather than run with invalid deployment configuration. */
export function validateEnvironment(env: Record<string, unknown>) {
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535');
  }
  const nodeEnv = String(env.NODE_ENV ?? 'development');
  if (!['development', 'test', 'production'].includes(nodeEnv)) {
    throw new Error('NODE_ENV must be development, test, or production');
  }
  const origin = String(env.FRONTEND_ORIGIN ?? 'http://localhost:5173');
  const url = new URL(origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin) {
    throw new Error(
      'FRONTEND_ORIGIN must be a single HTTP(S) origin without a path',
    );
  }
  const authURL = String(env.BETTER_AUTH_URL || origin);
  if (authURL !== origin) {
    throw new Error(
      'BETTER_AUTH_URL must match FRONTEND_ORIGIN for this same-origin application',
    );
  }
  const secret = String(env.BETTER_AUTH_SECRET || '');
  if ((nodeEnv === 'production' || secret) && secret.length < 32) {
    throw new Error('BETTER_AUTH_SECRET must contain at least 32 characters');
  }
  const seedDemoData = String(env.SEED_DEMO_DATA ?? 'false');
  if (!['true', 'false'].includes(seedDemoData)) {
    throw new Error('SEED_DEMO_DATA must be true or false');
  }
  if (nodeEnv === 'production' && seedDemoData === 'true') {
    throw new Error('Demo seeding is disabled in production.');
  }
  if (nodeEnv === 'production' && url.protocol !== 'https:') {
    throw new Error('FRONTEND_ORIGIN must use HTTPS in production');
  }
  if (!['true', 'false'].includes(String(env.MAGNET_ENABLED ?? 'true')))
    throw new Error('MAGNET_ENABLED must be true or false.');
  const paywall = String(env.PAYWALL_ENABLED ?? 'false');
  if (!['true', 'false'].includes(paywall))
    throw new Error('PAYWALL_ENABLED must be true or false.');
  if (paywall === 'true') {
    for (const key of [
      'RAZORPAY_KEY_ID',
      'RAZORPAY_KEY_SECRET',
      ...(nodeEnv === 'production' ? ['RAZORPAY_WEBHOOK_SECRET'] : []),
    ]) {
      if (!String(env[key] ?? '').trim())
        throw new Error(`PAYWALL_ENABLED requires ${key}.`);
    }
    const rate = Number(env.PAYMENT_INR_PER_USD);
    if (!Number.isSafeInteger(rate) || rate < 200 || rate > 100_000)
      throw new Error(
        'PAYMENT_INR_PER_USD must specify the INR price of 1 USD in paise.',
      );
  }
  const encryption = String(env.MESSAGING_E2EE ?? 'false');
  if (!['true', 'false'].includes(encryption))
    throw new Error('MESSAGING_E2EE must be true or false.');
  const postgisUrl = String(env.POSTGIS_URL ?? '').trim();
  if (postgisUrl) {
    const database = URL.parse(postgisUrl);
    if (
      !database?.hostname ||
      !['postgres:', 'postgresql:'].includes(database.protocol)
    )
      throw new Error('POSTGIS_URL must be a PostgreSQL connection URL.');
  }
  const smsCountries = String(
    env.AUTH_SMS_COUNTRIES || (nodeEnv === 'production' ? 'IN' : 'IN,US,GB'),
  )
    .split(',')
    .map((country) => country.trim().toUpperCase());
  if (
    !smsCountries.every((country) => isSupportedCountry(country as CountryCode))
  )
    throw new Error(
      'AUTH_SMS_COUNTRIES must contain supported ISO alpha-2 country codes.',
    );
  for (const key of ['AUTH_EMAIL_DAILY_LIMIT', 'AUTH_SMS_DAILY_LIMIT']) {
    const value = String(env[key] ?? '');
    if (
      value &&
      (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100_000)
    )
      throw new Error(`${key} must be an integer between 1 and 100000.`);
  }
  const swagger = String(env.SWAGGER_ENABLED ?? nodeEnv === 'development');
  if (!['true', 'false'].includes(swagger))
    throw new Error('SWAGGER_ENABLED must be true or false.');
  const testDelivery = String(env.AUTH_TEST_DELIVERY ?? 'off');
  if (!['off', 'email', 'sms', 'both'].includes(testDelivery))
    throw new Error('AUTH_TEST_DELIVERY must be off, email, sms, or both.');
  if (testDelivery !== 'off') {
    if (nodeEnv !== 'development')
      throw new Error('AUTH_TEST_DELIVERY is only available in development.');
    const required =
      testDelivery === 'both'
        ? [
            'BREVO_API_KEY',
            'AUTH_FROM_EMAIL',
            'MSG91_AUTH_KEY',
            'MSG91_AUTH_TEMPLATE_ID',
          ]
        : testDelivery === 'email'
          ? ['BREVO_API_KEY', 'AUTH_FROM_EMAIL']
          : ['MSG91_AUTH_KEY', 'MSG91_AUTH_TEMPLATE_ID'];
    for (const key of required) {
      if (!String(env[key] ?? '').trim())
        throw new Error(`AUTH_TEST_DELIVERY requires ${key}.`);
    }
  }
  if (nodeEnv === 'production') {
    if (String(env.AUTH_PHONE_IDENTITY_SECRET ?? '').trim().length < 32)
      throw new Error(
        'AUTH_PHONE_IDENTITY_SECRET must contain at least 32 characters.',
      );
    for (const key of [
      'BREVO_API_KEY',
      'MSG91_AUTH_KEY',
      'MSG91_AUTH_TEMPLATE_ID',
      'AUTH_FROM_EMAIL',
    ]) {
      if (!String(env[key] ?? '').trim())
        throw new Error(`AUTH_DELIVERY requires ${key} in production.`);
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(env.AUTH_FROM_EMAIL)))
      throw new Error(
        'AUTH_FROM_EMAIL must be a verified sender email address.',
      );
  }
  return {
    ...env,
    AUTH_SMS_COUNTRIES: smsCountries.join(','),
    POSTGIS_URL: postgisUrl,
    SWAGGER_ENABLED: nodeEnv !== 'production' && swagger === 'true',
    AUTH_TEST_DELIVERY: testDelivery,
    MESSAGING_E2EE: encryption === 'true',
    SEED_DEMO_DATA: seedDemoData === 'true',
    PORT: port,
    NODE_ENV: nodeEnv,
    FRONTEND_ORIGIN: origin,
    BETTER_AUTH_URL: authURL,
  };
}
