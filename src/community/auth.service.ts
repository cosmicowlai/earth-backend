import { removeStoredPhoto } from './photos';
import { ensureUserRoles } from './user-roles';
import { ensureContentSafetySchema, removePlanContent } from './content-safety';
import {
  communityRulesVersion,
  participation,
  requireParticipation,
} from './community-rules';
import { magnetAccess, magnetEnabled } from './paid-access';
import { ensureMessagingKeys } from './message-encryption';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
  type OnModuleInit,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from 'better-auth/crypto';
import { getMigrations } from 'better-auth/db/migration';
import { fromNodeHeaders, toNodeHandler } from 'better-auth/node';
import { TRIPS_DATABASE } from '../trips/trips.service';
import { LoginDto, RegisterDto } from './dto';
import {
  canUseVixen,
  ensureSettingsSchema,
  settings,
  saveSettings,
  SettingsDto,
} from './settings';
import {
  createBetterAuth,
  authSecret,
  googleConfigured,
  iosProviders,
  legacyPassword,
  verifiedSignup,
} from './better-auth';
import { AuthCodes } from './auth-codes';
import { demoPassword } from '../demo/demo-data';
import {
  authIdentity,
  phoneEmailDomain,
  openPhone,
  sealPhone,
  type AuthIdentity,
} from './auth-identity';
import { moderateText } from './moderation';
import { ensurePrivateVerificationSchema } from './private-verifications';
import type {
  AccountCodeDto,
  AccountLinkDto,
  AccountPasswordDto,
  AuthCodeDto,
  CodeLoginDto,
  RecoverDto,
  VerifiedRegisterDto,
} from './auth.dto';

type SelfUser = User & {
  participation: ReturnType<typeof participation>;
  location: import('./location-lookup').ResolvedLocation | null;
};

export type User = { id: string; name: string; city: string };
export type SessionRequest = {
  headers: Record<string, string | string[] | undefined>;
  authUser?: User | null;
  requestId?: string;
};
export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
export const cookieValue = (request: SessionRequest, name: string) => {
  const cookie = request.headers.cookie;
  return typeof cookie === 'string'
    ? cookie
        .split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${name}=`))
        ?.slice(name.length + 1)
    : undefined;
};

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  readonly auth;
  private readonly nativeAuth;
  readonly handler;
  private ready?: Promise<void>;
  private readonly codes: AuthCodes;
  constructor(@Inject(TRIPS_DATABASE) private readonly db: DatabaseSync) {
    // Domain records retain their IDs and schema for all existing foreign keys.
    db.exec(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, city TEXT NOT NULL,
      password_hash TEXT NOT NULL, salt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_locations (user_id TEXT PRIMARY KEY REFERENCES users(id), latitude REAL NOT NULL, longitude REAL NOT NULL, resolved_location TEXT)`);
    ensureUserRoles(db);
    ensurePrivateVerificationSchema(db);
    ensureContentSafetySchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS user_selected_cities (
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      city TEXT NOT NULL,
      country_code TEXT
    )`);
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('user_locations') WHERE name = 'resolved_location'",
        )
        .get()
    )
      db.exec('ALTER TABLE user_locations ADD COLUMN resolved_location TEXT');
    const columns = db.prepare('PRAGMA table_info(users)').all() as {
      name: string;
    }[];
    if (!columns.some((column) => column.name === 'joined_at'))
      db.exec('ALTER TABLE users ADD COLUMN joined_at TEXT');
    if (!columns.some((column) => column.name === 'google_sub'))
      db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
    if (!columns.some((column) => column.name === 'publisher_type'))
      db.exec(
        "ALTER TABLE users ADD COLUMN publisher_type TEXT NOT NULL DEFAULT 'individual' CHECK (publisher_type IN ('individual', 'business'))",
      );
    if (!columns.some((column) => column.name === 'community_rules_version'))
      db.exec('ALTER TABLE users ADD COLUMN community_rules_version TEXT');
    if (!columns.some((column) => column.name === 'age_at_signup'))
      db.exec('ALTER TABLE users ADD COLUMN age_at_signup INTEGER');
    if (!columns.some((column) => column.name === 'prelaunch_account')) {
      db.exec('SAVEPOINT prelaunch_account_migration');
      try {
        db.exec(`
          ALTER TABLE users ADD COLUMN prelaunch_account INTEGER NOT NULL DEFAULT 0;
          UPDATE users SET prelaunch_account = 1 WHERE email NOT LIKE '%@deleted.invalid';
        `);
        db.exec('RELEASE prelaunch_account_migration');
      } catch (error) {
        db.exec(
          'ROLLBACK TO prelaunch_account_migration; RELEASE prelaunch_account_migration',
        );
        throw error;
      }
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS auth_verified_grants (
        token TEXT PRIMARY KEY, identity TEXT NOT NULL,
        purpose TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS auth_verified_grants_expiry ON auth_verified_grants(expires);
      CREATE TABLE IF NOT EXISTS auth_phone_details (
        user_id TEXT PRIMARY KEY REFERENCES users(id), details TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_contact_links (
        identity TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
        UNIQUE(user_id)
      );
    `);
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('auth_verified_grants') WHERE name = 'phone_details'",
        )
        .get()
    )
      db.exec('ALTER TABLE auth_verified_grants ADD COLUMN phone_details TEXT');
    ensureSettingsSchema(db);
    ensureMessagingKeys(db);
    this.auth = createBetterAuth(db);
    this.nativeAuth = createBetterAuth(db, true);
    db.exec(
      'CREATE TABLE IF NOT EXISTS ios_sign_in_challenges (nonce TEXT PRIMARY KEY, provider TEXT NOT NULL, expires INTEGER NOT NULL)',
    );
    this.codes = new AuthCodes(db, authSecret());
    this.handler = toNodeHandler(this.auth);
  }
  onModuleInit() {
    return this.initialize();
  }
  initialize(): Promise<void> {
    return (this.ready ??= this.migrate());
  }
  private async migrate() {
    if (
      process.env.NODE_ENV === 'production' &&
      this.db
        .prepare(
          "SELECT 1 FROM users WHERE email LIKE '%@demo.earth.test' LIMIT 1",
        )
        .get() &&
      !(
        process.env.FRONTEND_ORIGIN === 'https://dev.earth.cosmicowl.in' &&
        process.env.BETTER_AUTH_URL === process.env.FRONTEND_ORIGIN &&
        this.db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='demo_seed_records'",
          )
          .get() &&
        this.db
          .prepare(
            "SELECT 1 FROM demo_seed_records WHERE key='hosted-dev-v1' AND entity_id='content-only'",
          )
          .get()
      )
    ) {
      throw new Error(
        'Production cannot start with demo accounts. Use a database without demo data.',
      );
    }
    const { runMigrations } = await getMigrations(this.auth.options);
    await runMigrations();
    this.db.exec(`
      CREATE TRIGGER IF NOT EXISTS auth_primary_identity_unique
      BEFORE INSERT ON earth_auth_user
      WHEN EXISTS(SELECT 1 FROM auth_contact_links WHERE identity = NEW.email)
      BEGIN SELECT RAISE(ABORT, 'Identity already exists'); END;
      CREATE TRIGGER IF NOT EXISTS auth_linked_identity_unique
      BEFORE INSERT ON auth_contact_links
      WHEN EXISTS(SELECT 1 FROM earth_auth_user WHERE email = NEW.identity)
      BEGIN SELECT RAISE(ABORT, 'Identity already exists'); END;
    `);
    const rows = this.db
      .prepare(
        "SELECT * FROM users WHERE email NOT LIKE '%@deleted.invalid' AND id NOT IN (SELECT id FROM earth_auth_user)",
      )
      .all() as (User & {
      email: string;
      password_hash: string;
      salt: string;
      joined_at: string | null;
      google_sub: string | null;
    })[];
    const nestedTransaction = this.db.isTransaction;
    this.db.exec(
      nestedTransaction ? 'SAVEPOINT earth_nested_write' : 'BEGIN IMMEDIATE',
    );
    try {
      this.db.exec(`
        UPDATE users
        SET joined_at = (
          SELECT CASE
            WHEN typeof(createdAt) IN ('integer', 'real')
              THEN strftime('%Y-%m-%dT%H:%M:%fZ', createdAt / 1000.0, 'unixepoch')
            ELSE strftime('%Y-%m-%dT%H:%M:%fZ', createdAt)
          END
          FROM earth_auth_user WHERE id = users.id
        )
        WHERE joined_at IS NULL AND EXISTS (
          SELECT 1 FROM earth_auth_user WHERE id = users.id
        )
      `);
      for (const row of rows) {
        const date = row.joined_at
          ? new Date(row.joined_at).getTime()
          : Date.now();
        this.db
          .prepare(
            'INSERT INTO earth_auth_user (id, name, email, emailVerified, city, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            row.id,
            row.name,
            row.email.toLowerCase(),
            row.google_sub ? 1 : 0,
            row.city,
            date,
            date,
          );
        const insert = this.db.prepare(
          'INSERT INTO earth_auth_account (id, userId, accountId, providerId, password, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        if (row.password_hash)
          insert.run(
            randomUUID(),
            row.id,
            row.id,
            'credential',
            legacyPassword(row.salt, row.password_hash),
            date,
            date,
          );
        if (row.google_sub)
          insert.run(
            randomUUID(),
            row.id,
            row.google_sub,
            'google',
            null,
            date,
            date,
          );
      }
      this.db.exec(nestedTransaction ? 'RELEASE earth_nested_write' : 'COMMIT');
    } catch (error) {
      this.db.exec(
        nestedTransaction
          ? 'ROLLBACK TO earth_nested_write; RELEASE earth_nested_write'
          : 'ROLLBACK',
      );
      throw error;
    }
    // Legacy session and OAuth-state tables are no longer read or written.
    await this.repairDemoCredentials();
  }

  private async repairDemoCredentials() {
    if (
      process.env.NODE_ENV === 'production' ||
      !this.db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'demo_seed_records'",
        )
        .get()
    )
      return;
    const fixtures = this.db
      .prepare(
        `
      SELECT u.id, u.emailVerified, EXISTS (
        SELECT 1 FROM earth_auth_account c
        WHERE c.userId = u.id AND c.providerId = 'credential' AND c.password IS NOT NULL
      ) AS hasPassword
      FROM demo_seed_records seed
      JOIN users domain ON domain.id = seed.entity_id
      JOIN earth_auth_user u ON u.id = domain.id AND u.email = domain.email
      WHERE seed.key LIKE 'user:%'
        AND u.email = substr(seed.key, 6) || '@demo.earth.test'
    `,
      )
      .all() as { id: string; emailVerified: number; hasPassword: number }[];
    for (const fixture of fixtures) {
      if (!fixture.hasPassword) {
        const password = await hashPassword(demoPassword);
        const now = Date.now();
        this.db
          .prepare(
            `
          INSERT INTO earth_auth_account (id, userId, accountId, providerId, password, createdAt, updatedAt)
          SELECT ?, ?, ?, 'credential', ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM earth_auth_account c WHERE c.userId = ? AND c.providerId = 'credential' AND c.password IS NOT NULL
          )
        `,
          )
          .run(
            randomUUID(),
            fixture.id,
            fixture.id,
            password,
            now,
            now,
            fixture.id,
          );
      }
      if (!fixture.emailVerified)
        this.db
          .prepare('UPDATE earth_auth_user SET emailVerified = 1 WHERE id = ?')
          .run(fixture.id);
    }
  }
  challenge(provider: 'apple' | 'google') {
    if (!iosProviders()[provider])
      throw new NotFoundException('Provider unavailable.');
    const nonce = randomUUID();
    const now = Date.now();
    this.db
      .prepare('DELETE FROM ios_sign_in_challenges WHERE expires <= ?')
      .run(now);
    this.db
      .prepare('INSERT INTO ios_sign_in_challenges VALUES (?, ?, ?)')
      .run(nonce, provider, now + 5 * 60_000);
    return { nonce };
  }

  async nativeLogin(
    input: import('./auth.dto').NativeLoginDto,
    request: SessionRequest,
  ) {
    const { provider, nonce, token, name } = input;
    if (!iosProviders()[provider])
      throw new NotFoundException('Provider unavailable.');
    const consumed = this.db
      .prepare(
        'DELETE FROM ios_sign_in_challenges WHERE nonce = ? AND provider = ? AND expires > ?',
      )
      .run(nonce, provider, Date.now());
    if (!consumed.changes)
      throw new UnauthorizedException('Sign-in expired. Try again.');
    const requestSignUp =
      input.adultConfirmed === true &&
      input.rulesVersion === communityRulesVersion;
    const response = await this.nativeAuth.api.signInSocial({
      headers: fromNodeHeaders(request.headers),
      body: {
        provider,
        requestSignUp,
        idToken: {
          token,
          nonce,
          ...(provider === 'apple' && name
            ? { user: { name: { firstName: name } } }
            : {}),
        },
      },
      asResponse: true,
    });
    if (!response.ok)
      throw new UnauthorizedException(
        'Could not sign in. New travelers must choose Sign up and accept the Community Rules first.',
      );
    return this.readLoginResponse(response);
  }

  googleConfigured() {
    return googleConfigured();
  }
  // Only called after verification or by the local demo seeding scripts.
  async register(
    input: Omit<RegisterDto, 'password'> & { password?: string },
    request?: SessionRequest,
    profile?: { age: number; gender: string },
  ) {
    if ((input.latitude == null) !== (input.longitude == null))
      throw new BadRequestException('Provide latitude and longitude together.');
    if (
      process.env.NODE_ENV === 'production' &&
      input.email.toLowerCase().endsWith('@demo.earth.test')
    )
      throw new ForbiddenException(
        'This email domain is reserved for demo accounts.',
      );
    moderateText(input.name, input.city);
    await this.initialize();
    const email = input.email.toLowerCase();
    const { password, ...details } = input;
    const signup = await verifiedSignup.run(
      {
        email,
        profile:
          profile ??
          (!request && process.env.NODE_ENV !== 'production'
            ? { age: 18, gender: 'undisclosed' }
            : undefined),
      },
      () =>
        this.auth.api.signUpEmail({
          body: { ...details, email, password: password ?? randomUUID() },
          headers: request ? fromNodeHeaders(request.headers) : undefined,
          asResponse: true,
        }),
    );
    const data = (await signup.json()) as {
      user?: { id: string };
      message?: string;
    };
    if (!signup.ok || !data.user)
      throw new HttpException(
        data.message || 'Unable to create this account.',
        signup.status,
      );
    if (this.account(email)?.id !== data.user.id)
      throw new ConflictException('An account already exists. Try signing in.');
    if (!password)
      this.db
        .prepare(
          "DELETE FROM earth_auth_account WHERE userId = ? AND providerId = 'credential'",
        )
        .run(data.user.id);
    return this.sessionFor(data.user.id, request);
  }
  async login(
    input: LoginDto,
    request?: SessionRequest,
    contact?: AuthIdentity,
  ) {
    await this.initialize();
    const identity = input.email.toLowerCase();
    const email = this.account(identity)?.email ?? identity;
    const credential = this.db.prepare(`
      SELECT account.password FROM earth_auth_account account
      JOIN earth_auth_user user ON user.id = account.userId
      WHERE user.email = ? AND account.providerId = 'credential'
    `);
    const previousPassword = credential.get(email)?.password;
    const result = await this.auth.api.signInEmail({
      body: { ...input, email },
      headers: request ? fromNodeHeaders(request.headers) : undefined,
      asResponse: true,
    });
    if (!result.ok && [400, 401, 403].includes(result.status))
      throw new UnauthorizedException(
        'Unable to sign in. Check your details or use a verification code.',
      );
    const session = await this.readLoginResponse(result);
    // A password reset may have committed while Better Auth was checking the old hash.
    if (credential.get(email)?.password !== previousPassword) {
      this.db
        .prepare('DELETE FROM earth_auth_session WHERE token = ?')
        .run(session.token);
      throw new UnauthorizedException('Your password changed. Sign in again.');
    }
    if (contact) this.savePhoneDetails(session.user.id, sealPhone(contact));
    return session;
  }

  private account(email: string) {
    return this.db
      .prepare(
        `SELECT id, email, emailVerified FROM earth_auth_user
        WHERE email = ? OR id = (SELECT user_id FROM auth_contact_links WHERE identity = ?)`,
      )
      .get(email, email) as
      { id: string; email: string; emailVerified: number } | undefined;
  }

  private async sessionFor(userId: string, request?: SessionRequest) {
    return this.readLoginResponse(
      await this.auth.api.verifiedSession({
        body: { userId },
        headers: request ? fromNodeHeaders(request.headers) : undefined,
        asResponse: true,
      }),
    );
  }

  issueCode(input: AuthCodeDto, request: SessionRequest) {
    const identity = authIdentity(input);
    const owner = this.account(identity.email);
    if (input.purpose === 'signup' && owner)
      throw new ConflictException(this.contactAlreadyRegistered(identity));
    return this.codes.issue(
      identity,
      input.purpose,
      owner?.id ?? null,
      request.requestId,
    );
  }

  private grant(
    identity: string,
    purpose: 'signup' | 'account',
    phoneDetails: string | null = null,
  ) {
    const token = randomUUID();
    const now = Date.now();
    this.db
      .prepare('DELETE FROM auth_verified_grants WHERE expires <= ?')
      .run(now);
    this.db
      .prepare(
        'INSERT INTO auth_verified_grants (token, identity, purpose, expires, phone_details) VALUES (?, ?, ?, ?, ?)',
      )
      .run(digest(token), identity, purpose, now + 10 * 60_000, phoneDetails);
    return token;
  }

  private grantIdentity(token: string, purpose: 'signup' | 'account') {
    const row = this.db
      .prepare(
        'SELECT identity FROM auth_verified_grants WHERE token = ? AND purpose = ? AND expires > ?',
      )
      .get(digest(token), purpose, Date.now()) as
      { identity: string } | undefined;
    if (!row)
      throw new BadRequestException(
        'Verification expired. Request a new code.',
      );
    return row.identity;
  }

  private spendGrant(token: string, purpose: 'signup' | 'account') {
    const row = this.db
      .prepare(
        'DELETE FROM auth_verified_grants WHERE token = ? AND purpose = ? AND expires > ? RETURNING identity, phone_details',
      )
      .get(digest(token), purpose, Date.now()) as
      { identity: string; phone_details: string | null } | undefined;
    if (!row)
      throw new BadRequestException(
        'Verification expired. Request a new code.',
      );
    return row;
  }

  verifySignup(input: CodeLoginDto) {
    const identity = authIdentity(input);
    this.codes.consume(identity, 'signup', input.challengeId, input.code);
    return {
      signupToken: this.grant(identity.email, 'signup', sealPhone(identity)),
    };
  }

  async completeSignup(input: VerifiedRegisterDto, request: SessionRequest) {
    const { signupToken, age, gender, rulesVersion, ...details } = input;
    if (rulesVersion !== communityRulesVersion || age < 18)
      throw new ForbiddenException(
        'Earth participation requires age 18 or older and acceptance of the current community rules.',
      );
    if ((details.latitude == null) !== (details.longitude == null))
      throw new BadRequestException('Provide latitude and longitude together.');
    moderateText(details.name, details.city);
    const grant = this.spendGrant(signupToken, 'signup');
    const session = await this.register(
      { ...details, email: grant.identity },
      request,
      { age, gender },
    );
    this.savePhoneDetails(session.user.id, grant.phone_details);
    return session;
  }

  private savePhoneDetails(userId: string, details: string | null) {
    if (details)
      this.db
        .prepare(
          'INSERT INTO auth_phone_details VALUES (?, ?) ON CONFLICT(user_id) DO NOTHING',
        )
        .run(userId, details);
  }

  accountCredentials(user: User) {
    const primary = this.db
      .prepare('SELECT email FROM earth_auth_user WHERE id = ?')
      .get(user.id)?.email;
    if (typeof primary !== 'string')
      throw new UnauthorizedException('Sign in to manage your account.');
    const linked = this.db
      .prepare('SELECT identity FROM auth_contact_links WHERE user_id = ?')
      .get(user.id)?.identity as string | undefined;
    const primaryContact = primary.endsWith(phoneEmailDomain)
      ? 'phone'
      : 'email';
    const phoneIdentity = primaryContact === 'phone' ? primary : linked;
    const details = this.db
      .prepare('SELECT details FROM auth_phone_details WHERE user_id = ?')
      .get(user.id)?.details;
    const phone =
      phoneIdentity && typeof details === 'string'
        ? openPhone(phoneIdentity, details)
        : null;
    const hasPassword = Boolean(
      this.db
        .prepare(
          "SELECT 1 FROM earth_auth_account WHERE userId = ? AND providerId = 'credential' AND password IS NOT NULL",
        )
        .get(user.id),
    );
    return {
      primaryContact,
      email: (primaryContact === 'email' ? primary : linked) ?? null,
      phone,
      hasEmail: primaryContact === 'email' || Boolean(linked),
      hasPhone: primaryContact === 'phone' || Boolean(linked),
      hasPassword,
    };
  }

  private requireContact(user: User, identity: AuthIdentity) {
    if (this.account(identity.email)?.id !== user.id)
      throw new BadRequestException(
        'Enter a verified contact on this account.',
      );
  }

  issueAccountCode(user: User, input: AccountCodeDto, request: SessionRequest) {
    const identity = authIdentity(input);
    if (input.purpose === 'account') {
      this.requireContact(user, identity);
      if (input.target)
        this.requireAvailableContact(user, authIdentity(input.target));
    } else {
      if (
        !input.accountToken ||
        this.grantIdentity(input.accountToken, 'account') !== user.id
      )
        throw new BadRequestException(
          'Verification expired. Request a new code.',
        );
      this.requireAvailableContact(user, identity);
    }
    return this.codes.issue(
      identity,
      input.purpose,
      user.id,
      request.requestId,
    );
  }

  verifyAccountCode(user: User, input: CodeLoginDto) {
    const identity = authIdentity(input);
    this.requireContact(user, identity);
    if (
      this.codes.consume(identity, 'account', input.challengeId, input.code) !==
      user.id
    )
      throw new BadRequestException(
        'The code is invalid or expired. Request a new code.',
      );
    this.savePhoneDetails(user.id, sealPhone(identity));
    return { accountToken: this.grant(user.id, 'account') };
  }

  private requireAvailableContact(user: User, identity: AuthIdentity) {
    const credentials = this.accountCredentials(user);
    if (
      identity.channel === 'sms' ? credentials.hasPhone : credentials.hasEmail
    )
      throw new ConflictException(
        'That contact method is already on your account.',
      );
    if (this.account(identity.email))
      throw new ConflictException(this.contactAlreadyRegistered(identity));
  }

  private contactAlreadyRegistered(identity: AuthIdentity) {
    return identity.channel === 'sms'
      ? 'This mobile number is already registered.'
      : 'This email address is already registered.';
  }

  linkAccountContact(user: User, input: AccountLinkDto) {
    if (this.grantIdentity(input.accountToken, 'account') !== user.id)
      throw new BadRequestException(
        'Verification expired. Request a new code.',
      );
    const identity = authIdentity(input);
    this.requireAvailableContact(user, identity);
    if (
      this.codes.consume(identity, 'link', input.challengeId, input.code) !==
      user.id
    )
      throw new BadRequestException(
        'The code is invalid or expired. Request a new code.',
      );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.requireAvailableContact(user, identity);
      this.spendGrant(input.accountToken, 'account');
      this.db
        .prepare('INSERT INTO auth_contact_links VALUES (?, ?)')
        .run(identity.email, user.id);
      this.savePhoneDetails(user.id, sealPhone(identity));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.accountCredentials(user);
  }

  async updateAccountPassword(
    user: User,
    input: AccountPasswordDto,
    request: SessionRequest,
  ) {
    if (this.grantIdentity(input.accountToken, 'account') !== user.id)
      throw new BadRequestException(
        'Verification expired. Request a new code.',
      );
    const password = await hashPassword(input.password);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.spendGrant(input.accountToken, 'account').identity !== user.id)
        throw new BadRequestException(
          'Verification expired. Request a new code.',
        );
      this.writePassword(user.id, password);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.logger.log({
      event: 'auth.password_updated',
      requestId: request.requestId,
    });
    return this.sessionFor(user.id, request);
  }

  async loginWithCode(input: CodeLoginDto, request: SessionRequest) {
    const identity = authIdentity(input);
    const user = this.account(identity.email);
    if (
      !user ||
      this.codes.consume(identity, 'login', input.challengeId, input.code) !==
        user.id
    )
      throw new BadRequestException(
        'The code is invalid or expired. Request a new code and try again.',
      );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.claimLegacyAccount(identity);
      this.savePhoneDetails(user.id, sealPhone(identity));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return this.sessionFor(user.id, request);
  }

  private claimLegacyAccount(identity: AuthIdentity) {
    const user = this.account(identity.email);
    if (!user || user.emailVerified) return;
    // Access created before ownership was established does not transfer.
    this.db
      .prepare('DELETE FROM earth_auth_account WHERE userId = ?')
      .run(user.id);
    this.db
      .prepare('DELETE FROM earth_auth_session WHERE userId = ?')
      .run(user.id);
    this.db
      .prepare(
        'UPDATE earth_auth_user SET emailVerified = 1, updatedAt = ? WHERE id = ?',
      )
      .run(Date.now(), user.id);
    this.db
      .prepare("UPDATE users SET password_hash = '', salt = '' WHERE id = ?")
      .run(user.id);
  }

  async recover(input: RecoverDto, request: SessionRequest) {
    const identity = authIdentity(input);
    const user = this.account(identity.email);
    if (
      !user ||
      this.codes.consume(
        identity,
        'recovery',
        input.challengeId,
        input.code,
      ) !== user.id
    )
      throw new BadRequestException(
        'The code is invalid or expired. Request a new code and try again.',
      );
    this.codes.invalidate(identity);
    const password = await hashPassword(input.password);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.account(identity.email)?.id !== user.id)
        throw new BadRequestException(
          'The code is invalid or expired. Request a new code and try again.',
        );
      this.claimLegacyAccount(identity);
      this.savePhoneDetails(user.id, sealPhone(identity));
      this.writePassword(user.id, password);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.logger.log({
      event: 'auth.password_reset',
      requestId: request.requestId,
      channel: identity.channel,
    });
    return { reset: true };
  }
  private writePassword(userId: string, password: string) {
    this.db
      .prepare('DELETE FROM earth_auth_session WHERE userId = ?')
      .run(userId);
    this.db
      .prepare("UPDATE users SET password_hash = '', salt = '' WHERE id = ?")
      .run(userId);
    const now = Date.now();
    const changed = this.db
      .prepare(
        "UPDATE earth_auth_account SET password = ?, updatedAt = ? WHERE userId = ? AND providerId = 'credential'",
      )
      .run(password, now, userId);
    if (!changed.changes)
      this.db
        .prepare(
          `INSERT INTO earth_auth_account
          (id, userId, accountId, providerId, password, createdAt, updatedAt)
          VALUES (?, ?, ?, 'credential', ?, ?, ?)`,
        )
        .run(randomUUID(), userId, userId, password, now, now);

    this.db
      .prepare('DELETE FROM auth_code_challenges WHERE user_id = ?')
      .run(userId);
    this.db
      .prepare(
        "DELETE FROM auth_verified_grants WHERE identity = ? AND purpose = 'account'",
      )
      .run(userId);
  }
  private async readLoginResponse(response: Response) {
    const data = (await response.json()) as {
      message?: string;
      token: string;
      user: { id: string };
    };
    if (!response.ok)
      throw new HttpException(
        data.message || 'Unable to sign in.',
        response.status,
      );
    const user = this.db
      .prepare('SELECT id, name, city FROM users WHERE id = ?')
      .get(data.user.id) as User;
    return {
      user: this.withLocation(user),
      token: data.token,
      cookies: response.headers.getSetCookie(),
    };
  }
  async resolve(request: SessionRequest) {
    await this.initialize();
    const session = await this.auth.api.getSession({
      headers: fromNodeHeaders(request.headers),
      query: { disableRefresh: true },
    });
    request.authUser = session
      ? ((this.db
          .prepare(
            'SELECT users.id, users.name, users.city FROM users JOIN earth_auth_user ON earth_auth_user.id = users.id WHERE users.id = ? AND earth_auth_user.emailVerified = 1',
          )
          .get(session.user.id) as User | undefined) ?? null)
      : null;
    if (request.authUser)
      this.db
        .prepare(
          'UPDATE users SET last_active_at = ? WHERE id = ? AND (last_active_at IS NULL OR last_active_at <= ?)',
        )
        .run(
          new Date().toISOString(),
          request.authUser.id,
          new Date(Date.now() - 15_000).toISOString(),
        );
  }
  private withLocation(user: User): SelfUser {
    const row = this.db
      .prepare('SELECT resolved_location FROM user_locations WHERE user_id = ?')
      .get(user.id) as { resolved_location: string | null } | undefined;
    return {
      ...user,
      participation: participation(this.db, user.id),
      location: row?.resolved_location
        ? JSON.parse(row.resolved_location)
        : null,
    };
  }
  currentWithLocation(request: SessionRequest): SelfUser | null {
    const user = this.current(request);
    return user ? this.withLocation(user) : null;
  }
  current(request: SessionRequest): User | null {
    return request.authUser ?? null;
  }
  require(request: SessionRequest): User {
    const user = this.current(request);
    if (!user)
      throw new UnauthorizedException('Log in to connect with this traveler.');
    return user;
  }
  requireParticipant(request: SessionRequest) {
    const user = this.require(request);
    if (
      this.db
        .prepare('SELECT 1 FROM suspended_accounts WHERE user_id = ?')
        .get(user.id)
    )
      throw new ForbiddenException(
        'This account is suspended. Contact Earth support for help.',
      );
    requireParticipation(this.db, user.id);
    return user;
  }

  forgetLocation(user: User) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of [
        'user_locations',
        'user_selected_cities',
        'magnet_locations',
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(user.id);
      this.db
        .prepare('DELETE FROM magnet_pulls WHERE a = ? OR b = ?')
        .run(user.id, user.id);
      saveSettings(this.db, user.id, { location: false, magnetMode: false });
      this.db.prepare("UPDATE users SET city = '' WHERE id = ?").run(user.id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { cleared: true };
  }

  async logout(request: SessionRequest) {
    const response = await this.auth.api.signOut({
      headers: fromNodeHeaders(request.headers),
      asResponse: true,
    });
    if (!response.ok)
      throw new HttpException('Unable to log out.', response.status);
    return response.headers.getSetCookie();
  }
  settings(user: User) {
    const preferences = settings(this.db, user.id);
    return {
      ...preferences,
      magnetAvailable: magnetEnabled(),
      magnetMode: preferences.magnetMode && magnetAccess(this.db, user.id),
      canUseVixen: canUseVixen(this.db, user.id, preferences.gender),
    };
  }
  saveSettings(user: User, input: SettingsDto) {
    const preferences = saveSettings(this.db, user.id, input);
    return {
      ...preferences,
      magnetAvailable: magnetEnabled(),
      magnetMode: preferences.magnetMode && magnetAccess(this.db, user.id),
      canUseVixen: canUseVixen(this.db, user.id, preferences.gender),
    };
  }
  blocks(user: User) {
    return this.db
      .prepare(
        'SELECT users.id, users.name FROM account_blocks JOIN users ON users.id = blocked_id WHERE user_id = ?',
      )
      .all(user.id);
  }
  block(user: User, id: string, blocked: boolean) {
    if (id === user.id)
      throw new UnauthorizedException('You cannot block yourself.');
    if (blocked && !this.db.prepare('SELECT 1 FROM users WHERE id = ?').get(id))
      throw new NotFoundException('Traveler not found.');
    if (blocked)
      this.db
        .prepare('INSERT OR IGNORE INTO account_blocks VALUES (?, ?)')
        .run(user.id, id);
    else
      this.db
        .prepare(
          'DELETE FROM account_blocks WHERE user_id = ? AND blocked_id = ?',
        )
        .run(user.id, id);
    return this.blocks(user);
  }
  deleteAccount(user: User) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `DELETE FROM auth_verified_grants WHERE identity = ?
          OR identity IN (SELECT email FROM earth_auth_user WHERE id = ?)
          OR identity IN (SELECT identity FROM auth_contact_links WHERE user_id = ?)`,
        )
        .run(user.id, user.id, user.id);
      this.db
        .prepare('DELETE FROM auth_phone_details WHERE user_id = ?')
        .run(user.id);
      // Retain anonymous historical activity references while erasing credentials and profile data.
      this.db
        .prepare('DELETE FROM earth_auth_session WHERE userId = ?')
        .run(user.id);
      this.db
        .prepare('DELETE FROM earth_auth_account WHERE userId = ?')
        .run(user.id);
      this.db
        .prepare('DELETE FROM auth_contact_links WHERE user_id = ?')
        .run(user.id);
      this.db
        .prepare(
          "DELETE FROM auth_verified_grants WHERE purpose = 'account' AND identity = ?",
        )
        .run(user.id);
      this.db.prepare('DELETE FROM earth_auth_user WHERE id = ?').run(user.id);
      this.db
        .prepare('DELETE FROM auth_code_challenges WHERE user_id = ?')
        .run(user.id);
      this.db
        .prepare('DELETE FROM magnet_locations WHERE user_id = ?')
        .run(user.id);
      this.db
        .prepare('DELETE FROM magnet_pulls WHERE a = ? OR b = ?')
        .run(user.id, user.id);
      this.db.prepare('DELETE FROM profiles WHERE user_id = ?').run(user.id);
      this.db
        .prepare(
          "DELETE FROM profile_reports WHERE reason = '' AND (reporter_id = ? OR subject_id = ?)",
        )
        .run(user.id, user.id);
      this.db
        .prepare('DELETE FROM verification_messages WHERE user_id = ?')
        .run(user.id);
      this.db
        .prepare('DELETE FROM private_verifications WHERE user_id = ?')
        .run(user.id);
      this.db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(user.id);
      this.db
        .prepare('DELETE FROM messaging_keys WHERE user_id = ?')
        .run(user.id);
      this.db
        .prepare(
          'DELETE FROM profile_reviews WHERE author_id = ? OR subject_id = ?',
        )
        .run(user.id, user.id);
      for (const [kind, query] of [
        ['trips', 'SELECT trip_id AS id FROM trip_owners WHERE user_id = ?'],
        ['quickies', 'SELECT id FROM quickies WHERE publisher_id = ?'],
      ] as const) {
        for (const { id } of this.db.prepare(query).all(user.id))
          removePlanContent(this.db, kind, String(id));
      }
      this.db
        .prepare('DELETE FROM participants WHERE traveler_key = ?')
        .run(digest(user.id));
      for (const table of [
        'messages',
        'quickie_messages',
        'group_messages',
        'direct_messages',
      ]) {
        this.db
          .prepare(`DELETE FROM ${table}_viewer_state WHERE user_id = ?`)
          .run(user.id);
        this.db
          .prepare(`DELETE FROM ${table} WHERE sender_id = ?`)
          .run(user.id);
      }
      this.db
        .prepare('DELETE FROM trip_views WHERE viewer_hash = ?')
        .run(digest(user.id));
      this.db
        .prepare('DELETE FROM quickie_views WHERE viewer = ?')
        .run(digest(user.id));
      for (const table of [
        'publication_keys',
        'quickie_members',
        'trip_likes',
        'messages_delivered',
        'direct_messages_delivered',
        'quickie_messages_delivered',
        'group_messages_delivered',
        'thread_reads',
        'direct_reads',
        'quickie_reads',
        'group_reads',
        'hidden_chats',
        'archived_group_chats',
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(user.id);
      this.db
        .prepare(
          "UPDATE travel_requests SET status = 'cancelled' WHERE user_id = ? AND status IN ('accepted', 'pending')",
        )
        .run(user.id);
      this.db
        .prepare(
          "UPDATE quickie_threads SET status = 'cancelled' WHERE traveler_id = ? AND status IN ('accepted', 'pending')",
        )
        .run(user.id);
      this.db
        .prepare(
          "UPDATE direct_threads SET status = 'declined' WHERE sender_id = ? OR recipient_id = ?",
        )
        .run(user.id, user.id);
      this.db
        .prepare(
          'UPDATE billing_orders SET checkout_url = NULL WHERE user_id = ?',
        )
        .run(user.id);
      this.db
        .prepare('DELETE FROM suspended_accounts WHERE user_id = ?')
        .run(user.id);
      for (const { id } of this.db
        .prepare('SELECT id FROM photos WHERE user_id = ?')
        .all(user.id))
        removeStoredPhoto(this.db, String(id));
      this.db
        .prepare('DELETE FROM user_locations WHERE user_id = ?')
        .run(user.id);
      this.db
        .prepare('DELETE FROM user_selected_cities WHERE user_id = ?')
        .run(user.id);
      this.db
        .prepare(
          'DELETE FROM account_blocks WHERE user_id = ? OR blocked_id = ?',
        )
        .run(user.id, user.id);
      this.db
        .prepare(
          "UPDATE users SET name = 'Deleted traveler', email = ?, city = '', age_at_signup = NULL, last_active_at = NULL, password_hash = '', salt = '', google_sub = NULL, community_rules_version = NULL, prelaunch_account = 0, preferences = '{}' WHERE id = ?",
        )
        .run(`${user.id}@deleted.invalid`, user.id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { deleted: true };
  }
  revokeSeedSession(token: string) {
    this.db
      .prepare('DELETE FROM earth_auth_session WHERE token = ?')
      .run(token);
  }
}
