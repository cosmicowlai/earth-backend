import { participation } from './community-rules';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { magnetAccess } from './paid-access';
import { withScheduleWrite } from './plan-schedule';
import { aerialDistanceKm, type Coordinates } from './recommendations';
import { settings, type MagnetRelease } from './settings';

const day = 86_400_000;
const locationFreshness = 15 * 60_000;
const durations: Partial<Record<MagnetRelease, number>> = {
  day,
  week: 7 * day,
};

type Participant = {
  id: string;
  publisherType: string;
  point: (Coordinates & { observed_at: number }) | undefined;
  preferences: ReturnType<typeof settings>;
};

function orderedPair(a: string, b: string) {
  return a < b ? ([a, b] as const) : ([b, a] as const);
}

type Pull = {
  id: string;
  a: string;
  b: string;
  appeared_at: number | null;
  in_range: number;
  dismissed: number;
  sender_id: string | null;
  text: string | null;
  sent_at: string | null;
  read_at: string | null;
};

export class Magnet {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS magnet_locations (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        latitude REAL NOT NULL, longitude REAL NOT NULL, observed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS magnet_pulls (
        id TEXT PRIMARY KEY, a TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        b TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        appeared_at INTEGER, in_range INTEGER NOT NULL DEFAULT 0, dismissed INTEGER NOT NULL DEFAULT 0,
        sender_id TEXT, text TEXT, sent_at TEXT, read_at TEXT,
        UNIQUE(a, b)
      );
      CREATE INDEX IF NOT EXISTS magnet_pulls_by_b ON magnet_pulls(b);
      CREATE INDEX IF NOT EXISTS magnet_locations_by_latitude ON magnet_locations(latitude);
      CREATE INDEX IF NOT EXISTS magnet_locations_by_observed_at ON magnet_locations(observed_at);
    `);
  }

  private participant(id: string): Participant {
    const preferences = settings(this.db, id);
    const eligible = participation(this.db, id);
    preferences.magnetMode &&=
      eligible.adult &&
      eligible.accepted &&
      magnetAccess(this.db, id) &&
      !this.db
        .prepare('SELECT 1 FROM suspended_accounts WHERE user_id = ?')
        .get(id);
    return {
      id,
      publisherType: String(
        this.db.prepare('SELECT publisher_type FROM users WHERE id = ?').get(id)
          ?.publisher_type,
      ),
      preferences,
      point: this.db
        .prepare(
          'SELECT latitude, longitude, observed_at FROM magnet_locations WHERE user_id = ?',
        )
        .get(id) as Participant['point'],
    };
  }

  private suppressed(a: string, b: string) {
    return !!this.db
      .prepare(
        `
      SELECT 1 FROM account_blocks WHERE (user_id = :a AND blocked_id = :b) OR (user_id = :b AND blocked_id = :a)
      UNION ALL SELECT 1 FROM profile_reports WHERE (reporter_id = :a AND subject_id = :b) OR (reporter_id = :b AND subject_id = :a)
      UNION ALL SELECT 1 FROM direct_threads WHERE min(sender_id, recipient_id) = :a AND max(sender_id, recipient_id) = :b AND status = 'accepted'
    `,
      )
      .get({ a, b });
  }

  private pairs(id: string) {
    return this.db
      .prepare(
        'SELECT * FROM magnet_pulls WHERE dismissed = 0 AND (a = ? OR b = ?)',
      )
      .all(id, id) as Pull[];
  }

  private other(pull: Pull, viewer: string) {
    return pull.a === viewer ? pull.b : pull.a;
  }

  private update(
    a: Participant,
    b: Participant,
    pull: Pull | undefined,
    now: number,
  ) {
    const first = a.preferences;
    const second = b.preferences;
    const eligible =
      first.magnetMode &&
      second.magnetMode &&
      first.location &&
      second.location &&
      (!first.vixenMode || second.gender === 'woman') &&
      (!second.vixenMode || first.gender === 'woman') &&
      (!first.peersMode || b.publisherType === 'individual') &&
      (!second.peersMode || a.publisherType === 'individual');
    const [low, high] = orderedPair(a.id, b.id);
    const suppressed = this.suppressed(low, high);
    const inRange = !!(
      eligible &&
      !suppressed &&
      a.point &&
      b.point &&
      aerialDistanceKm(a.point, b.point) <=
        Math.min(first.magnetRadiusKm, second.magnetRadiusKm)
    );
    const releases = [first.magnetRelease, second.magnetRelease];
    let appeared = pull?.appeared_at;
    if (pull && appeared != null) {
      const elapsed = now - appeared;
      const expired = releases.some((release) => {
        const duration = durations[release];
        return duration !== undefined && elapsed >= duration;
      });
      if (
        !eligible ||
        suppressed ||
        expired ||
        (!inRange && releases.includes('out-of-range'))
      ) {
        this.db
          .prepare(
            `UPDATE magnet_pulls SET appeared_at = NULL, in_range = ?, sender_id = NULL,
          text = NULL, sent_at = NULL, read_at = NULL WHERE id = ?`,
          )
          .run(+(inRange && !!pull.in_range), pull.id);
        // A timed release stays gone until the pair leaves and reenters range.
        if (!inRange || pull.in_range) return;
        appeared = null;
      }
    }
    if (pull && pull.in_range !== +inRange && (!inRange || appeared != null))
      this.db
        .prepare('UPDATE magnet_pulls SET in_range = ? WHERE id = ?')
        .run(+inRange, pull.id);

    if (
      appeared != null ||
      !inRange ||
      pull?.in_range ||
      !a.point ||
      !b.point ||
      Math.min(a.point.observed_at, b.point.observed_at) <=
        now - locationFreshness
    )
      return;

    this.db
      .prepare(
        `INSERT INTO magnet_pulls (id, a, b, appeared_at, in_range) VALUES (?, ?, ?, ?, 1)
      ON CONFLICT(a, b) DO UPDATE SET id = excluded.id, appeared_at = excluded.appeared_at, in_range = 1
      WHERE dismissed = 0`,
      )
      .run(randomUUID(), low, high, now);
  }

  reset(id: string) {
    this.db
      .prepare('DELETE FROM magnet_pulls WHERE a = ? OR b = ?')
      .run(id, id);
    this.db.prepare('DELETE FROM magnet_locations WHERE user_id = ?').run(id);
  }

  purgeStaleLocations(now = Date.now()) {
    this.db
      .prepare('DELETE FROM magnet_locations WHERE observed_at <= ?')
      .run(now - locationFreshness);
  }

  refresh(id: string, point?: Coordinates) {
    const now = Date.now();
    this.purgeStaleLocations(now);
    const me = this.participant(id);
    if (!me.preferences.magnetMode || !me.preferences.location) {
      this.db.prepare('DELETE FROM magnet_locations WHERE user_id = ?').run(id);
      me.point = undefined;
    } else if (point) {
      const latitude = Math.round(point.latitude * 1000) / 1000;
      const longitude = Math.round(point.longitude * 1000) / 1000;
      this.db
        .prepare(
          `INSERT INTO magnet_locations VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET latitude = excluded.latitude, longitude = excluded.longitude,
        observed_at = excluded.observed_at`,
        )
        .run(id, latitude, longitude, now);
      me.point = { latitude, longitude, observed_at: now };
    }

    const existing = this.pairs(id);
    const considered = new Set<string>();
    for (const pull of existing) {
      const peer = this.other(pull, id);
      considered.add(peer);
      this.update(me, this.participant(peer), pull, now);
    }
    if (!me.point || me.point.observed_at <= now - locationFreshness) return;
    const candidates = this.db
      .prepare(
        `SELECT user_id FROM magnet_locations
      WHERE user_id <> ? AND observed_at > ? AND latitude BETWEEN ? AND ?`,
      )
      .all(
        id,
        now - locationFreshness,
        me.point.latitude - me.preferences.magnetRadiusKm / 110,
        me.point.latitude + me.preferences.magnetRadiusKm / 110,
      ) as { user_id: string }[];
    for (const { user_id } of candidates)
      if (!considered.has(user_id))
        this.update(me, this.participant(user_id), undefined, now);
  }

  private visible(id: string) {
    const now = Date.now();
    this.purgeStaleLocations(now);
    const me = this.participant(id);
    for (const pull of this.pairs(id))
      this.update(me, this.participant(this.other(pull, id)), pull, now);
    return this.pairs(id).filter(({ appeared_at }) => appeared_at !== null);
  }

  private require(id: string, viewer: string) {
    const find = this.db.prepare(
      'SELECT * FROM magnet_pulls WHERE id = ? AND dismissed = 0 AND appeared_at IS NOT NULL AND (a = ? OR b = ?)',
    );
    const pull = find.get(id, viewer, viewer) as Pull | undefined;
    if (pull) {
      this.update(
        this.participant(viewer),
        this.participant(this.other(pull, viewer)),
        pull,
        Date.now(),
      );
      const current = find.get(id, viewer, viewer) as Pull | undefined;
      if (current) return current;
    }
    throw new NotFoundException('This pull is no longer available.');
  }

  private identity(pull: Pull, viewer: string) {
    const peer = this.other(pull, viewer);
    const person = this.db
      .prepare(
        `SELECT name, avatar_url, cover_url FROM users
      LEFT JOIN profiles ON profiles.user_id = users.id WHERE users.id = ?`,
      )
      .get(peer) as {
      name: string;
      avatar_url: string | null;
      cover_url: string | null;
    };
    const initials = person.name
      .trim()
      .split(/\s+/u)
      .slice(0, 2)
      .map((part) => Array.from(part)[0])
      .join('')
      .toUpperCase();
    const media = (kind: 'avatar' | 'cover') =>
      `/api/magnet/pulls/${pull.id}/photo/${kind}`;
    return {
      id: peer,
      name: initials,
      avatarUrl:
        person.avatar_url && settings(this.db, peer).profilePicture
          ? media('avatar')
          : null,
      coverUrl: person.cover_url ? media('cover') : null,
    };
  }

  list(viewer: string) {
    return withScheduleWrite(this.db, () =>
      this.visible(viewer)
        .map((pull) => {
          const peer = this.identity(pull, viewer);
          return {
            id: pull.id,
            pull: true,
            tripId: null,
            tripTitle: '',
            distanceKm: null,
            location: '',
            otherName: peer.name,
            otherAvatarUrl: peer.avatarUrl,
            last:
              pull.text && pull.sent_at
                ? { text: pull.text, created_at: pull.sent_at }
                : null,
            messageCount: Number(!!pull.sender_id),
            unread: Number(
              !!pull.sender_id && pull.sender_id !== viewer && !pull.read_at,
            ),
            isPublisher: false,
            approved: false,
          };
        })
        .sort((a, b) =>
          (b.last?.created_at ?? '').localeCompare(a.last?.created_at ?? ''),
        ),
    );
  }

  detail(id: string, viewer: string, markRead = true) {
    return withScheduleWrite(this.db, () => {
      const pull = this.require(id, viewer);
      const otherUser = this.identity(pull, viewer);
      const messageRequest = pull.sender_id
        ? {
            id,
            status: 'pending' as const,
            isRecipient: pull.sender_id !== viewer,
          }
        : undefined;
      const messages =
        pull.sender_id && pull.text && pull.sent_at
          ? [
              {
                id: 1,
                senderId: pull.sender_id,
                senderName: pull.sender_id === viewer ? '' : otherUser.name,
                text: pull.text,
                kind: 'request',
                createdAt: pull.sent_at,
              },
            ]
          : [];
      if (markRead && messageRequest?.isRecipient && !pull.read_at)
        this.db
          .prepare('UPDATE magnet_pulls SET read_at = ? WHERE id = ?')
          .run(new Date().toISOString(), id);
      return {
        id,
        pull: true,
        otherUser,
        messages,
        messageRequest,
        otherLastReadMessageId: 0,
        trip: null,
        approved: false,
        canReply: false,
        isPublisher: false,
      };
    });
  }

  photo(id: string, viewer: string, kind: 'avatar' | 'cover') {
    return withScheduleWrite(this.db, () => {
      const pull = this.require(id, viewer);
      const peer = this.identity(pull, viewer);
      if (!(kind === 'avatar' ? peer.avatarUrl : peer.coverUrl))
        throw new NotFoundException('Photo not found.');
      return this.db
        .prepare(`SELECT ${kind}_url AS url FROM profiles WHERE user_id = ?`)
        .get(peer.id)?.url as string;
    });
  }

  request(id: string, viewer: string, text: string) {
    return withScheduleWrite(this.db, () => {
      const pull = this.require(id, viewer);
      if (pull.sender_id)
        throw new ConflictException(
          'A message request already exists for this pull.',
        );
      this.db
        .prepare(
          'UPDATE magnet_pulls SET sender_id = ?, text = ?, sent_at = ? WHERE id = ?',
        )
        .run(viewer, text, new Date().toISOString(), id);
      return { threadId: id };
    });
  }

  decide(
    id: string,
    viewer: string,
    status: 'accepted' | 'declined',
    promote: (pull: Pull, recipient: string) => string,
  ) {
    return withScheduleWrite(this.db, () => {
      const pull = this.require(id, viewer);
      if (!pull.sender_id || pull.sender_id === viewer)
        throw new ForbiddenException(
          'Only the recipient can respond to this message request.',
        );
      const threadId = status === 'accepted' ? promote(pull, viewer) : null;
      this.dismiss(pull.a, pull.b);
      return { threadId };
    });
  }

  dismiss(a: string, b: string) {
    const [low, high] = orderedPair(a, b);
    this.db
      .prepare(
        `UPDATE magnet_pulls SET dismissed = 1, appeared_at = NULL, sender_id = NULL,
      text = NULL, sent_at = NULL, read_at = NULL WHERE a = ? AND b = ?`,
      )
      .run(low, high);
  }
}
