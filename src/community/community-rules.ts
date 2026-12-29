import { ForbiddenException } from '@nestjs/common';
import type { DatabaseSync } from 'node:sqlite';

import { communityRulesVersion } from './policy-version';
export { communityRulesVersion } from './policy-version';

export function participation(db: DatabaseSync, id: string) {
  const row = db
    .prepare(
      'SELECT age_at_signup AS age, joined_at AS joined, community_rules_version AS version, prelaunch_account AS prelaunch FROM users WHERE id = ?',
    )
    .get(id);
  const joined = Date.parse(String(row?.joined));
  const age = Number(row?.age);
  const eligibleAt = new Date(joined);
  eligibleAt.setUTCFullYear(
    eligibleAt.getUTCFullYear() + Math.max(0, 18 - age),
  );
  const accepted =
    row?.version === communityRulesVersion || row?.prelaunch === 1;
  return {
    adult:
      row?.age == null
        ? accepted
        : age >= 18 || Date.now() >= eligibleAt.getTime(),
    accepted,
  };
}

export function requireParticipation(db: DatabaseSync, id: string) {
  const { adult, accepted } = participation(db, id);
  if (!adult || !accepted)
    throw new ForbiddenException(
      'This account is not eligible to participate. Contact Earth support if you need help.',
    );
}
