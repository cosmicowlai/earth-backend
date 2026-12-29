import { communityRulesVersion } from './community-rules';
import { ForbiddenException } from '@nestjs/common';
import { APIError, createAuthEndpoint, getOAuthState } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { phoneEmailDomain } from './auth-identity';
import { moderateText } from './moderation';
import { betterAuth } from 'better-auth';
import { hashPassword, verifyPassword } from 'better-auth/crypto';
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { saveUserLocation, signupLocation } from './user-location';

// Development without a configured secret intentionally loses sessions on restart.
const developmentSecret = randomBytes(32).toString('hex');
export const authSecret = () =>
  process.env.BETTER_AUTH_SECRET || developmentSecret;
export const verifiedSignup = new AsyncLocalStorage<{
  email: string;
  profile?: { age: number; gender: string };
}>();

const verifiedSession = createAuthEndpoint.serverOnly(
  { method: 'POST', body: z.object({ userId: z.string() }) },
  async (ctx) => {
    const user = await ctx.context.internalAdapter.findUserById(
      ctx.body.userId,
    );
    if (!user?.emailVerified)
      throw new APIError('UNAUTHORIZED', { message: 'Unable to sign in.' });
    const session = await ctx.context.internalAdapter.createSession(user.id);
    await setSessionCookie(ctx, { session, user });
    return ctx.json({ token: session.token, user: { id: user.id } });
  },
);
export const legacyPassword = (salt: string, hash: string) =>
  `earth-scrypt$${salt}$${hash}`;
export async function verifyMigratedPassword({
  password,
  hash,
}: {
  password: string;
  hash: string;
}) {
  if (!hash.startsWith('earth-scrypt$'))
    return verifyPassword({ password, hash });
  const [, salt, encoded] = hash.split('$');
  if (!salt || !encoded || !/^[a-f0-9]{128}$/.test(encoded)) return false;
  const actual = await new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
  return timingSafeEqual(actual, Buffer.from(encoded, 'hex'));
}
export const googleConfigured = () =>
  Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
export const appleConfigured = () =>
  Boolean(process.env.APPLE_CLIENT_ID && process.env.APPLE_CLIENT_SECRET);
export const iosProviders = () => ({
  apple: Boolean(process.env.APPLE_APP_BUNDLE_IDENTIFIER),
  google: Boolean(process.env.GOOGLE_IOS_CLIENT_ID),
});
export const authOrigin = () =>
  process.env.BETTER_AUTH_URL ||
  process.env.FRONTEND_ORIGIN ||
  'http://localhost:5173';

function moderateAccountText(user: { name?: string; city?: unknown }) {
  try {
    moderateText(
      user.name,
      typeof user.city === 'string' ? user.city : undefined,
    );
  } catch (error) {
    if (error instanceof ForbiddenException)
      throw new APIError('FORBIDDEN', { message: error.message });
    throw error;
  }
}

async function socialSignupProfile() {
  const state = await getOAuthState();
  if (
    state?.adultConfirmed !== true ||
    state.rulesVersion !== communityRulesVersion
  )
    return undefined;
  return { age: null, gender: 'undisclosed' };
}

export function createBetterAuth(db: DatabaseSync, native = false) {
  if (process.env.NODE_ENV === 'production' && !process.env.BETTER_AUTH_SECRET)
    throw new Error('BETTER_AUTH_SECRET is required in production');
  return betterAuth({
    appName: 'Earth',
    database: db,
    baseURL: authOrigin(),
    basePath: '/api/auth',
    secret: authSecret(),
    logger: { disabled: true },
    plugins: [{ id: 'earth-verified-session', endpoints: { verifiedSession } }],
    trustedOrigins: [
      authOrigin(),
      ...(appleConfigured() && !native ? ['https://appleid.apple.com'] : []),
    ],
    advanced: {
      database: { generateId: () => randomUUID() },
      cookiePrefix: 'earth',
      ipAddress: { ipAddressHeaders: ['x-earth-client-ip'] },
      useSecureCookies: process.env.NODE_ENV === 'production',
    },
    user: {
      modelName: 'earth_auth_user',
      additionalFields: {
        city: { type: 'string', required: false, defaultValue: '' },
      },
    },
    session: {
      modelName: 'earth_auth_session',
      expiresIn: 7 * 86400,
      cookieCache: { enabled: false },
    },
    account: {
      modelName: 'earth_auth_account',
      accountLinking: { enabled: true, disableImplicitLinking: true },
      encryptOAuthTokens: true,
      storeStateStrategy: 'database',
    },
    verification: { modelName: 'earth_auth_verification' },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: 10,
      maxPasswordLength: 128,
      password: { hash: hashPassword, verify: verifyMigratedPassword },
    },
    // The native instance is server-only and accepts a single audience per provider.
    socialProviders: {
      ...((native ? iosProviders().google : googleConfigured()) && {
        google: {
          clientId: native
            ? process.env.GOOGLE_IOS_CLIENT_ID!
            : process.env.GOOGLE_CLIENT_ID!,
          clientSecret: native ? undefined : process.env.GOOGLE_CLIENT_SECRET,
          prompt: 'select_account' as const,
          accessType: 'online' as const,
          disableIdTokenSignIn: !native,
          disableImplicitSignUp: native,
          requireEmailVerification: true,
        },
      }),
      ...((native ? iosProviders().apple : appleConfigured()) && {
        apple: {
          clientId: native
            ? process.env.APPLE_APP_BUNDLE_IDENTIFIER!
            : process.env.APPLE_CLIENT_ID!,
          clientSecret: native ? undefined : process.env.APPLE_CLIENT_SECRET,
          disableIdTokenSignIn: !native,
          disableImplicitSignUp: native,
          requireEmailVerification: true,
          mapProfileToUser: (profile) => ({
            name: profile.name?.trim() || 'Earth traveler',
          }),
        },
      }),
    },
    onAPIError: { errorURL: `${authOrigin()}/?google_auth=failed` },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 100,
      storage: 'database',
      modelName: 'earth_auth_rate_limit',
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user, context) => {
            const verified =
              verifiedSignup.getStore()?.email === user.email.toLowerCase();
            if (
              !verified &&
              user.email.toLowerCase().endsWith(phoneEmailDomain)
            )
              throw new APIError('FORBIDDEN', {
                message: 'Invalid email address.',
              });
            if (
              process.env.NODE_ENV === 'production' &&
              user.email.toLowerCase().endsWith('@demo.earth.test')
            )
              throw new APIError('FORBIDDEN', {
                message: 'This email domain is reserved for demo accounts.',
              });
            if (
              context?.path === '/callback/:id' &&
              !(await socialSignupProfile())
            )
              return false;
            if (
              native &&
              context?.path === '/sign-in/social' &&
              !context.body?.requestSignUp
            )
              return false;
            moderateAccountText(user);
            if (verified) return { data: { ...user, emailVerified: true } };
          },
          after: async (user, context) => {
            const signup = verifiedSignup.getStore();
            const profile =
              signup?.email === user.email.toLowerCase()
                ? signup.profile
                : context?.path === '/callback/:id'
                  ? await socialSignupProfile()
                  : native &&
                      context?.path === '/sign-in/social' &&
                      context.body?.requestSignUp
                    ? { age: null, gender: 'undisclosed' }
                    : undefined;
            const legacyCity =
              'city' in user && typeof user.city === 'string' ? user.city : '';
            const browserLocation =
              context?.path === '/callback/:id' ? undefined : context?.body;
            const { city, coordinates, location } = await signupLocation(
              browserLocation,
              legacyCity,
            );
            db.exec('SAVEPOINT create_signup_profile');
            try {
              db.prepare(
                'INSERT INTO users (id, email, name, city, password_hash, salt, joined_at, age_at_signup, preferences, community_rules_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
              ).run(
                user.id,
                user.email.toLowerCase(),
                user.name,
                city,
                '',
                '',
                user.createdAt.toISOString(),
                profile?.age ?? null,
                JSON.stringify(profile ? { gender: profile.gender } : {}),
                profile ? communityRulesVersion : null,
              );
              if (coordinates)
                saveUserLocation(db, user.id, coordinates, location);
              db.exec('RELEASE create_signup_profile');
            } catch (error) {
              db.exec(
                'ROLLBACK TO create_signup_profile; RELEASE create_signup_profile',
              );
              throw error;
            }
          },
        },
        update: {
          before: async (user) => {
            moderateAccountText(user);
          },
          after: async (user) => {
            db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(
              user.name,
              user.email.toLowerCase(),
              user.id,
            );
          },
        },
      },
    },
  });
}
