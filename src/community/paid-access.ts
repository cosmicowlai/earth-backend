import type { DatabaseSync } from 'node:sqlite';

export const dayMs = 86_400_000;
export const magnetEnabled = () => process.env.MAGNET_ENABLED !== 'false';
export const paywallEnabled = () => process.env.PAYWALL_ENABLED === 'true';

export function trialUntil(db: DatabaseSync, userId: string) {
  const row = db
    .prepare(
      `
    SELECT users.joined_at, profiles.first_photo_verified_at,
           verification_messages.created_at AS privately_verified_at
    FROM users
    LEFT JOIN profiles ON profiles.user_id = users.id
    LEFT JOIN private_verifications pv ON pv.user_id = users.id AND pv.status = 'accepted'
    LEFT JOIN verification_messages ON verification_messages.request_id = pv.id
    WHERE users.id = ?
  `,
    )
    .get(userId);
  if (!row) return 0;
  const joined = Date.parse(String(row.joined_at));
  const firstVerification = Math.min(
    ...[row.first_photo_verified_at, row.privately_verified_at]
      .map((date) => Date.parse(String(date)))
      .filter(Number.isFinite),
  );
  return Math.max(
    Number.isFinite(joined) ? joined + dayMs : 0,
    Number.isFinite(firstVerification) ? firstVerification + 7 * dayMs : 0,
  );
}

export function magnetAccessPeriod(db: DatabaseSync, userId: string) {
  if (!magnetEnabled())
    return { magnetAccessStatus: 'disabled', magnetValidUntil: null } as const;
  if (!paywallEnabled())
    return { magnetAccessStatus: 'unlimited', magnetValidUntil: null } as const;
  const pass = db
    .prepare(
      "SELECT max(access_until) AS expiry FROM billing_orders WHERE user_id = ? AND product = 'magnet' AND status = 'paid'",
    )
    .get(userId)?.expiry as number | null;
  const expiry = Math.max(trialUntil(db, userId), pass ?? 0);
  return expiry > Date.now()
    ? ({ magnetAccessStatus: 'active', magnetValidUntil: expiry } as const)
    : ({ magnetAccessStatus: 'expired', magnetValidUntil: null } as const);
}

export function magnetAccess(db: DatabaseSync, userId: string) {
  const { magnetAccessStatus } = magnetAccessPeriod(db, userId);
  return magnetAccessStatus === 'active' || magnetAccessStatus === 'unlimited';
}
