import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DatabaseSync } from 'node:sqlite';
import { verificationPhotoAvailable } from './photos';
import { privateVerificationStatus } from './private-verifications';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
export const magnetReleases = ['out-of-range', 'day', 'week', 'never'] as const;
export type MagnetRelease = (typeof magnetReleases)[number];
export const maxMagnetRadiusKm = 500;
export class SettingsDto {
  @IsOptional() @IsIn(['woman', 'man', 'other', 'undisclosed']) gender?: string;
  @IsOptional() @IsBoolean() vixenMode?: boolean;
  @IsOptional() @IsBoolean() peersMode?: boolean;
  @IsOptional() @IsBoolean() magnetMode?: boolean;
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(maxMagnetRadiusKm)
  magnetRadiusKm?: number;
  @IsOptional() @IsIn(magnetReleases) magnetRelease?: MagnetRelease;
  @IsOptional() @IsBoolean() location?: boolean;
  @IsOptional() @IsBoolean() profilePicture?: boolean;
  @IsOptional() @IsBoolean() lastSeen?: boolean;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsBoolean() readReceipts?: boolean;
  @IsOptional() @IsBoolean() notifications?: boolean;
  @IsOptional() @IsIn(['en']) language?: string;
  @IsOptional() @IsString() @Length(0, 80) country?: string;
}
export const defaults = {
  gender: 'undisclosed',
  vixenMode: false,
  peersMode: false,
  magnetMode: false,
  magnetRadiusKm: 1,
  magnetRelease: 'week' as MagnetRelease,
  location: true,
  profilePicture: true,
  lastSeen: true,
  active: true,
  readReceipts: true,
  notifications: true,
  language: 'en',
  country: '',
};
function parseSettings(preferences?: string) {
  return { ...defaults, ...JSON.parse(preferences || '{}') } as typeof defaults;
}

export function canUseVixen(db: DatabaseSync, id: string, gender: string) {
  if (gender !== 'woman') return false;
  if (privateVerificationStatus(db, id) === 'accepted') return true;
  const verifiedPhoto = db
    .prepare(
      'SELECT avatar_url FROM profiles WHERE user_id = ? AND avatar_url = verified_avatar_url',
    )
    .get(id) as { avatar_url: string } | undefined;
  return (
    !!verifiedPhoto && verificationPhotoAvailable(db, verifiedPhoto.avatar_url)
  );
}

export function settings(db: DatabaseSync, id?: string) {
  const row = id
    ? (db.prepare('SELECT preferences FROM users WHERE id = ?').get(id) as
        { preferences: string } | undefined)
    : undefined;
  const preferences = parseSettings(row?.preferences);
  if (preferences.vixenMode && id && !canUseVixen(db, id, preferences.gender))
    preferences.vixenMode = false;
  return preferences;
}
export function saveSettings(db: DatabaseSync, id: string, input: SettingsDto) {
  // Optional DTO fields also accept null, which does not replace a preference.
  const patch = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value != null),
  );
  const next = { ...settings(db, id), ...patch };
  if (input.vixenMode && !canUseVixen(db, id, next.gender))
    throw new ForbiddenException(
      'Vixen mode is available to women with partial or full profile verification.',
    );
  if (next.gender !== 'woman') next.vixenMode = false;
  db.prepare('UPDATE users SET preferences = ? WHERE id = ?').run(
    JSON.stringify(next),
    id,
  );
  return next;
}
export function assertWomenOnly(
  db: DatabaseSync,
  id: string,
  womenOnly?: boolean,
) {
  if (womenOnly && settings(db, id).gender !== 'woman')
    throw new ForbiddenException('This activity is for women only.');
}
export function canDiscover(
  db: DatabaseSync,
  viewer: string | undefined,
  publisher: string | undefined,
  womenOnly: boolean,
  publisherType?: string,
) {
  const prefs = settings(db, viewer);
  if (prefs.peersMode) {
    const type =
      publisherType ??
      (publisher
        ? (
            db
              .prepare('SELECT publisher_type FROM users WHERE id = ?')
              .get(publisher) as { publisher_type: string } | undefined
          )?.publisher_type
        : undefined);
    if (type !== 'individual') return false;
  }
  return (
    !prefs.vixenMode ||
    (prefs.gender === 'woman' &&
      womenOnly &&
      settings(db, publisher).gender === 'woman')
  );
}
export function assertUnblocked(db: DatabaseSync, a: string, b: string) {
  if (
    db
      .prepare(
        'SELECT 1 FROM account_blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?)',
      )
      .get(a, b, b, a)
  )
    throw new BadRequestException('This connection is blocked.');
}

export function ensureSettingsSchema(db: DatabaseSync) {
  const columns = db.prepare('PRAGMA table_info(users)').all() as {
    name: string;
  }[];
  if (!columns.some((c) => c.name === 'preferences'))
    db.exec(
      "ALTER TABLE users ADD COLUMN preferences TEXT NOT NULL DEFAULT '{}'",
    );
  if (!columns.some((c) => c.name === 'last_active_at'))
    db.exec('ALTER TABLE users ADD COLUMN last_active_at TEXT');
  db.exec(
    'CREATE TABLE IF NOT EXISTS account_blocks (user_id TEXT NOT NULL REFERENCES users(id), blocked_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(user_id, blocked_id))',
  );
}
export function readReceipt(
  db: DatabaseSync,
  viewer: string,
  other: string,
  value: number,
) {
  return settings(db, viewer).readReceipts && settings(db, other).readReceipts
    ? value
    : 0;
}

export function conversationPresence(db: DatabaseSync, id: string) {
  const user = db
    .prepare('SELECT last_active_at, preferences FROM users WHERE id = ?')
    .get(id) as
    { last_active_at: string | null; preferences: string } | undefined;
  const preferences = parseSettings(user?.preferences);
  const lastActive = user?.last_active_at ?? null;
  return {
    active:
      preferences.active &&
      lastActive !== null &&
      Date.now() - Date.parse(lastActive) < 60_000,
    lastSeen: preferences.lastSeen ? lastActive : null,
  };
}
