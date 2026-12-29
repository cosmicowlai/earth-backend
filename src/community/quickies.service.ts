import { openActivity, registerCalendar } from './calendar';
import { assertPlanAvailable, withScheduleWrite } from './plan-schedule';
import { MessageStore, type MessageAction } from './message-store';
import { assertOwnedPhotos, uploadedPhotoUrl } from './photos';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  assertWomenOnly,
  settings,
  assertUnblocked,
  ensureSettingsSchema,
  conversationPresence,
} from './settings';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  IsInt,
  Min,
  Max,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  ArrayUnique,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { TRIPS_DATABASE } from '../trips/trips.service';
import { digest, type User } from './auth.service';
export const quickieTypes = [
  'Cafe Hopping',
  'Art',
  'Music',
  'Movies',
  'Sports',
  'Party',
  'Others',
];
export class QuickieDto {
  @IsOptional() @IsBoolean() womenOnly?: boolean;
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 100)
  city!: string;
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(3, 100)
  title!: string;
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(10, 3000)
  description!: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) date?: string;
  @IsOptional() @IsIn(quickieTypes) type?: string;
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @ArrayUnique()
  @IsIn(quickieTypes, { each: true })
  tags?: string[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @ArrayUnique()
  @Matches(uploadedPhotoUrl, { each: true })
  photos?: string[];
  @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) time?: string;
  @IsOptional() @IsString() @Length(1, 80) price?: string;
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(29)
  groupSize?: number;
}
type Activity = {
  id: string;
  title: string;
  description: string;
  date: string;
  type: string;
  tags: string;
  photos: string;
  time: string | null;
  price: string | null;
  publisher_id: string;
  publisher_type: string;
  city: string;
  group_size: number | null;
  women_only: number;
  cancellation: string | null;
};
const joinRequestMessage = 'Requested to join this activity.';

type Thread = {
  id: string;
  activity_id: string;
  traveler_id: string;
  host_id: string;
  join_requested: number;
  status:
    'pending' | 'accepted' | 'declined' | 'left' | 'removed' | 'cancelled';
};
@Injectable()
export class QuickiesService {
  private readonly messageStore: MessageStore;
  constructor(@Inject(TRIPS_DATABASE) private readonly db: DatabaseSync) {
    registerCalendar(db);
    ensureSettingsSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS quickies (id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL, date TEXT NOT NULL, type TEXT NOT NULL, time TEXT, price TEXT, publisher_id TEXT NOT NULL REFERENCES users(id), publisher_type TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quickie_members (activity_id TEXT NOT NULL REFERENCES quickies(id), user_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(activity_id,user_id));
    CREATE TABLE IF NOT EXISTS quickie_views (activity_id TEXT NOT NULL REFERENCES quickies(id), viewer TEXT NOT NULL, PRIMARY KEY(activity_id,viewer));
    CREATE TABLE IF NOT EXISTS quickie_threads (id TEXT PRIMARY KEY, activity_id TEXT NOT NULL REFERENCES quickies(id), traveler_id TEXT NOT NULL REFERENCES users(id), host_id TEXT NOT NULL REFERENCES users(id), UNIQUE(activity_id,traveler_id));
    CREATE TABLE IF NOT EXISTS quickie_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL REFERENCES quickie_threads(id), sender_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quickie_reads (thread_id TEXT NOT NULL, user_id TEXT NOT NULL, last_message INTEGER NOT NULL, PRIMARY KEY(thread_id,user_id));`);
    if (
      !db
        .prepare('PRAGMA table_info(quickie_threads)')
        .all()
        .some(({ name }) => name === 'status')
    ) {
      db.exec(`ALTER TABLE quickie_threads ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
        UPDATE quickie_threads SET status = 'accepted' WHERE EXISTS (
          SELECT 1 FROM quickie_members WHERE activity_id = quickie_threads.activity_id AND user_id = traveler_id
        );`);
    }
    if (
      !db
        .prepare('PRAGMA table_info(quickie_messages)')
        .all()
        .some(({ name }) => name === 'kind')
    ) {
      db.exec(`ALTER TABLE quickie_messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text';
        UPDATE quickie_messages SET kind = 'request' WHERE id IN (
          SELECT min(id) FROM quickie_messages GROUP BY thread_id
        );
        UPDATE quickie_messages SET kind = 'decision' WHERE text IN (
          'Activity request accepted.', 'Activity request declined.'
        );`);
    }
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('quickies') WHERE name = 'cancellation'",
        )
        .get()
    )
      db.exec('ALTER TABLE quickies ADD COLUMN cancellation TEXT');
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('quickie_threads') WHERE name = 'join_requested'",
        )
        .get()
    ) {
      db.exec('SAVEPOINT quickie_join_requests');
      try {
        db.exec(
          'ALTER TABLE quickie_threads ADD COLUMN join_requested INTEGER NOT NULL DEFAULT 0',
        );
        db.prepare(
          `UPDATE quickie_threads SET join_requested = 1 WHERE EXISTS (
             SELECT 1 FROM quickie_messages AS m
             WHERE m.thread_id = quickie_threads.id AND m.kind = 'request'
               AND m.sender_id = quickie_threads.traveler_id AND m.text = ?
           )`,
        ).run(joinRequestMessage);
        db.exec('RELEASE quickie_join_requests');
      } catch (error) {
        db.exec(
          'ROLLBACK TO quickie_join_requests; RELEASE quickie_join_requests',
        );
        throw error;
      }
    }
    this.messageStore = new MessageStore(
      db,
      'quickie_messages',
      'quickie_reads',
    );
    const columns = db.prepare('PRAGMA table_info(quickies)').all() as {
      name: string;
    }[];
    if (!columns.some((column) => column.name === 'group_size')) {
      db.exec(
        'ALTER TABLE quickies ADD COLUMN group_size INTEGER CHECK (group_size BETWEEN 1 AND 29)',
      );
    }
    if (!columns.some((column) => column.name === 'city')) {
      db.exec(
        "ALTER TABLE quickies ADD COLUMN city TEXT NOT NULL DEFAULT ''; UPDATE quickies SET city = coalesce((SELECT city FROM users WHERE users.id = quickies.publisher_id), '');",
      );
    }
    if (!columns.some((column) => column.name === 'tags')) {
      db.exec(
        "ALTER TABLE quickies ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'",
      );
    }
    if (!columns.some((column) => column.name === 'photos'))
      db.exec(
        "ALTER TABLE quickies ADD COLUMN photos TEXT NOT NULL DEFAULT '[]'",
      );
    if (!columns.some((column) => column.name === 'women_only'))
      db.exec(
        'ALTER TABLE quickies ADD COLUMN women_only INTEGER NOT NULL DEFAULT 0',
      );
    db.exec(
      'CREATE INDEX IF NOT EXISTS quickies_by_city ON quickies(city COLLATE NOCASE, date)',
    );
  }
  private get(id: string) {
    const row = this.db
      .prepare('SELECT * FROM quickies WHERE id = ?')
      .get(id) as Activity | undefined;
    if (!row) throw new NotFoundException('Quickie not found.');
    return row;
  }
  private occupiedPlaces(row: Activity) {
    if (row.publisher_type === 'individual') {
      const { n } = this.db
        .prepare(
          'SELECT count(*) AS n FROM quickie_members WHERE activity_id = ?',
        )
        .get(row.id) as { n: number };
      return n + 1;
    }
    const { n } = this.db
      .prepare(
        "SELECT count(*) AS n FROM quickie_threads WHERE activity_id = ? AND status = 'accepted'",
      )
      .get(row.id) as { n: number };
    return n;
  }
  assertUpcoming(id: string) {
    this.checkUpcoming(this.get(id));
  }
  private checkUpcoming(row: Activity) {
    if (row.cancellation != null || !openActivity(row.city, row.date, row.time))
      throw new ConflictException('This activity is closed.');
  }
  private assertOpenPlace(row: Activity) {
    this.checkUpcoming(row);
    if (row.group_size != null && this.occupiedPlaces(row) >= row.group_size)
      throw new ConflictException('This group is full.');
  }
  private present(
    row: Activity,
    summary?: {
      views: number;
      contacts: number;
      members: number;
      accepted: number;
      name: string;
      avatarUrl: string | null;
      reviewCount: number;
      averageRating: number | null;
    },
  ) {
    const count = (table: string) =>
      (
        this.db
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE activity_id = ?`)
          .get(row.id) as { n: number }
      ).n;
    const hasReviews =
      !summary &&
      this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'profile_reviews'",
        )
        .get();
    const ratings = summary
      ? {
          reviewCount: summary.reviewCount,
          averageRating: summary.averageRating,
        }
      : hasReviews
        ? (this.db
            .prepare(
              'SELECT count(*) AS reviewCount, avg(rating) AS averageRating FROM profile_reviews WHERE subject_id = ?',
            )
            .get(row.publisher_id) as {
            reviewCount: number;
            averageRating: number | null;
          })
        : { reviewCount: 0, averageRating: null };
    const occupied =
      row.group_size == null
        ? null
        : summary
          ? row.publisher_type === 'individual'
            ? summary.members + 1
            : summary.accepted
          : this.occupiedPlaces(row);
    return {
      id: row.id,
      cancelled: row.cancellation != null,
      womenOnly: !!row.women_only,
      city: row.city,
      title: row.title,
      description: row.description,
      date: row.date || null,
      type: row.type,
      tags: row.tags === '[]' ? [row.type] : (JSON.parse(row.tags) as string[]),
      photos: JSON.parse(row.photos) as string[],
      time: row.time,
      price: row.price,
      groupSize: row.group_size,
      participants: row.publisher_type === 'individual' ? occupied : null,
      isFull:
        occupied != null &&
        row.group_size != null &&
        occupied >= row.group_size,
      publisherType: row.publisher_type,
      publisher: {
        ...(summary
          ? {
              id: row.publisher_id,
              name: summary.name,
              avatarUrl: summary.avatarUrl,
            }
          : (this.db
              .prepare(
                "SELECT users.id, users.name, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN profiles.avatar_url ELSE NULL END AS avatarUrl FROM users LEFT JOIN profiles ON profiles.user_id = users.id WHERE users.id = ?",
              )
              .get(row.publisher_id) as {
              id: string;
              name: string;
              avatarUrl: string | null;
            })),
        ...ratings,
      },
      views: summary?.views ?? count('quickie_views'),
      contacts: summary?.contacts ?? count('quickie_threads'),
    };
  }
  list(
    city?: string,
    user?: User | null,
    ids?: Iterable<string>,
    page?: { offset: number; featured: boolean },
  ) {
    const conditions = [
      'cancellation IS NULL',
      'activity_open(city,date,time)',
    ];
    const params: (string | number)[] = [];
    const prefs = settings(this.db, user?.id);
    if (prefs.peersMode) conditions.push("publisher_type='individual'");
    if (prefs.vixenMode)
      conditions.push(
        "women_only=1 AND EXISTS(SELECT 1 FROM users WHERE users.id=q.publisher_id AND json_extract(preferences,'$.gender')='woman')",
      );
    if (user) {
      conditions.push(
        'NOT EXISTS(SELECT 1 FROM account_blocks WHERE (user_id=? AND blocked_id=q.publisher_id) OR (blocked_id=? AND user_id=q.publisher_id))',
      );
      params.push(user.id, user.id);
    }
    if (city && city.trim().toLowerCase() !== 'all') {
      conditions.push('city = ? COLLATE NOCASE');
      params.push(city.trim());
    }
    if (ids) {
      conditions.push('id IN (SELECT value FROM json_each(?))');
      params.push(JSON.stringify([...ids]));
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const order = page?.featured
      ? `(SELECT expires_at FROM plan_boosts WHERE kind='quickie' AND plan_id=q.id AND expires_at>?) DESC,
      (SELECT rowid FROM plan_boosts WHERE kind='quickie' AND plan_id=q.id AND expires_at>?) DESC,contacts DESC,`
      : '';
    if (page?.featured) {
      const now = Date.now();
      params.push(now, now);
    }
    if (page) params.push(page.offset);
    const reviews = this.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='profile_reviews'",
      )
      .get();
    const rows = this.db
      .prepare(
        `SELECT q.*,
       (SELECT count(*) FROM quickie_views WHERE activity_id=q.id) AS views,
       (SELECT count(*) FROM quickie_threads WHERE activity_id=q.id) AS contacts,
       (SELECT count(*) FROM quickie_members WHERE activity_id=q.id) AS members,
       (SELECT count(*) FROM quickie_threads WHERE activity_id=q.id AND status='accepted') AS accepted,
       (SELECT name FROM users WHERE id=q.publisher_id) AS name,
       (SELECT avatar_url FROM profiles JOIN users ON users.id=profiles.user_id WHERE profiles.user_id=q.publisher_id AND coalesce(json_extract(users.preferences,'$.profilePicture'),1)=1) AS avatarUrl,
       ${
         reviews
           ? `(SELECT count(*) FROM profile_reviews WHERE subject_id=q.publisher_id) AS reviewCount,
       (SELECT avg(rating) FROM profile_reviews WHERE subject_id=q.publisher_id) AS averageRating`
           : '0 AS reviewCount,NULL AS averageRating'
       }
      FROM quickies q ${where} ORDER BY ${order}date,q.rowid DESC ${page ? 'LIMIT 100 OFFSET ?' : ''}`,
      )
      .all(...params) as (Activity &
      NonNullable<Parameters<QuickiesService['present']>[1]>)[];
    return rows.map((row) => this.present(row, row));
  }
  create(input: QuickieDto, user: User, editingId?: string) {
    assertWomenOnly(this.db, user.id, input.womenOnly);
    assertOwnedPhotos(this.db, user.id, input.photos ?? []);
    const tags = input.tags ?? (input.type ? [input.type] : []);
    if (
      !tags.length ||
      tags.length > 3 ||
      new Set(tags).size !== tags.length ||
      tags.some((tag) => !quickieTypes.includes(tag))
    )
      throw new BadRequestException('Choose between 1 and 3 activity tags.');
    if (input.date) {
      const parsed = new Date(`${input.date}T00:00:00Z`);
      if (
        Number.isNaN(parsed.valueOf()) ||
        parsed.toISOString().slice(0, 10) !== input.date
      )
        throw new BadRequestException('Choose a valid date.');
    }
    if (!openActivity(input.city, input.date, input.time))
      throw new BadRequestException('Choose an upcoming activity.');
    // Read trusted account data at publication time, never from the request.
    const publisher = this.db
      .prepare('SELECT publisher_type FROM users WHERE id = ?')
      .get(user.id) as { publisher_type: string } | undefined;
    if (!publisher) throw new NotFoundException('Publisher not found.');
    return withScheduleWrite(this.db, () => {
      assertPlanAvailable(
        this.db,
        user.id,
        input.date,
        input.date,
        editingId,
        input.time,
      );
      const id = editingId ?? randomUUID();
      const fields = [
        input.title,
        input.description,
        input.date ?? '',
        tags[0]!,
        input.time ?? null,
        input.price ?? null,
        input.city,
        input.groupSize ?? null,
        JSON.stringify(tags),
        JSON.stringify(input.photos ?? []),
        input.womenOnly ? 1 : 0,
      ] as const;
      if (editingId)
        this.db
          .prepare(
            'UPDATE quickies SET title=?, description=?, date=?, type=?, time=?, price=?, city=?, group_size=?, tags=?, photos=?, women_only=? WHERE id=?',
          )
          .run(...fields, id);
      else
        this.db
          .prepare(
            'INSERT INTO quickies (title, description, date, type, time, price, city, group_size, tags, photos, women_only, id, publisher_id, publisher_type) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run(...fields, id, user.id, publisher.publisher_type);
      return this.present(this.get(id));
    });
  }
  preview(id: string) {
    return this.present(this.get(id));
  }
  detail(id: string, user: User | null, visitor: string) {
    const row = this.get(id);
    if (row.publisher_id !== user?.id)
      this.db
        .prepare('INSERT OR IGNORE INTO quickie_views VALUES (?,?)')
        .run(id, digest(user?.id ?? visitor));
    return this.viewerDetail(row, user);
  }
  private viewerDetail(row: Activity, user: User | null) {
    const { id } = row;
    const thread = user ? this.activityThread(id, user.id) : undefined;
    return {
      ...this.present(row),
      requestStatus: thread?.status ?? null,
      joinRequested: thread?.join_requested === 1,
      threadId: thread?.id ?? null,
      joined:
        !!user &&
        (row.publisher_id === user.id ||
          !!this.db
            .prepare(
              'SELECT 1 FROM quickie_members WHERE activity_id = ? AND user_id = ?',
            )
            .get(id, user.id)),
    };
  }
  requests(id: string, user: User) {
    if (this.get(id).publisher_id !== user.id) throw new ForbiddenException();
    return this.db
      .prepare(
        `SELECT r.id, r.status, 1 AS seats, u.id AS userId, u.name,
          CASE WHEN coalesce(json_extract(u.preferences, '$.location'), 1) = 1 THEN u.city ELSE '' END AS city,
          CASE WHEN coalesce(json_extract(u.preferences, '$.profilePicture'), 1) = 1 THEN p.avatar_url END AS avatarUrl
         FROM quickie_threads r JOIN users u ON u.id = r.traveler_id
         LEFT JOIN profiles p ON p.user_id = u.id
         WHERE r.activity_id = ? AND r.host_id = ? AND r.status IN ('accepted', 'pending')
         ORDER BY r.status, r.rowid`,
      )
      .all(id, user.id);
  }
  sharedPlans(user: User, otherId: string) {
    const rows = this.db
      .prepare(
        `WITH memberships AS (
           SELECT activity_id, user_id FROM quickie_members
           UNION ALL
           SELECT activity_id, traveler_id FROM quickie_threads WHERE status = 'accepted'
         )
         SELECT q.* FROM quickies q
         WHERE q.cancellation IS NULL AND activity_open(q.city,q.date,q.time)
           AND (q.publisher_id = :viewer OR EXISTS (
             SELECT 1 FROM memberships WHERE activity_id = q.id AND user_id = :viewer
           ))
           AND (q.publisher_id = :peer OR EXISTS (
             SELECT 1 FROM memberships WHERE activity_id = q.id AND user_id = :peer
           ))`,
      )
      .all({ viewer: user.id, peer: otherId }) as Activity[];
    return rows.map((row) => this.viewerDetail(row, user));
  }

  joinedPlans(user: User) {
    const rows = this.db
      .prepare(
        `SELECT q.* FROM quickies q JOIN quickie_threads r ON r.activity_id = q.id
         WHERE r.traveler_id = ? AND r.status = 'accepted' AND q.cancellation IS NULL AND activity_open(q.city,q.date,q.time)
         ORDER BY q.date, q.rowid DESC`,
      )
      .all(user.id) as Activity[];
    return rows.map((row) => this.viewerDetail(row, user));
  }
  requestedPlans(user: User) {
    const rows = this.db
      .prepare(
        `SELECT q.* FROM quickies q JOIN quickie_threads r ON r.activity_id = q.id
       WHERE r.traveler_id = ? AND r.status = 'pending' AND r.join_requested = 1
         AND q.cancellation IS NULL
       ORDER BY r.rowid DESC`,
      )
      .all(user.id) as Activity[];
    return rows.map((row) => this.viewerDetail(row, user));
  }

  members(id: string) {
    const row = this.get(id);
    if (row.publisher_type !== 'individual' || row.group_size == null)
      throw new NotFoundException(
        'This activity does not have a public group.',
      );
    const members = this.db
      .prepare(
        `SELECT users.id, users.name, CASE WHEN coalesce(json_extract(users.preferences, '$.location'), 1) = 1 THEN users.city ELSE '' END AS city, NULL AS avatarUrl, 1 AS seats FROM quickie_members JOIN users ON users.id = quickie_members.user_id WHERE activity_id = ? ORDER BY quickie_members.rowid`,
      )
      .all(id);
    return { members, unlinkedTravelers: 0 };
  }
  private ensureThread(row: Activity, user: User) {
    this.checkUpcoming(row);
    assertUnblocked(this.db, user.id, row.publisher_id);
    if (row.publisher_id === user.id)
      throw new BadRequestException('You published this Quickie.');
    const existing = this.activityThread(row.id, user.id);
    if (
      existing?.status === 'declined' ||
      existing?.status === 'removed' ||
      existing?.status === 'cancelled'
    )
      throw new ConflictException(
        'Your request for this activity was rejected.',
      );
    if (existing?.status === 'accepted' || existing?.status === 'left')
      return existing;
    this.assertOpenPlace(row);
    if (existing) return existing;
    assertPlanAvailable(this.db, user.id, row.date, row.date, row.id, row.time);
    this.db
      .prepare(
        `INSERT OR IGNORE INTO quickie_threads
      (id, activity_id, traveler_id, host_id, status) VALUES (?, ?, ?, ?,
        CASE WHEN EXISTS (SELECT 1 FROM quickie_members WHERE activity_id = ? AND user_id = ?)
          THEN 'accepted' ELSE 'pending' END)`,
      )
      .run(randomUUID(), row.id, user.id, row.publisher_id, row.id, user.id);
    return this.activityThread(row.id, user.id)!;
  }

  private activityThread(id: string, traveler: string) {
    return this.db
      .prepare(
        'SELECT * FROM quickie_threads WHERE activity_id = ? AND traveler_id = ?',
      )
      .get(id, traveler) as Thread | undefined;
  }

  membership(id: string, user: User, join: boolean) {
    const row = this.get(id);
    if (row.publisher_type !== 'individual' || row.group_size == null)
      throw new BadRequestException(
        'Group membership is only available for individual group plans.',
      );
    if (row.publisher_id === user.id)
      throw new BadRequestException('You are the host of this group.');
    if (join) {
      assertWomenOnly(this.db, user.id, !!row.women_only);
      withScheduleWrite(this.db, () => {
        const thread = this.ensureThread(row, user);
        if (thread.status !== 'pending' || thread.join_requested) return;
        this.db
          .prepare('UPDATE quickie_threads SET join_requested = 1 WHERE id = ?')
          .run(thread.id);
        this.messageStore.add(
          thread.id,
          user.id,
          joinRequestMessage,
          'request',
        );
      });
    } else {
      this.db.exec('SAVEPOINT quickie_membership');
      try {
        this.db
          .prepare(
            'DELETE FROM quickie_members WHERE activity_id = ? AND user_id = ?',
          )
          .run(id, user.id);
        this.db
          .prepare(
            "UPDATE quickie_threads SET status = 'left' WHERE activity_id = ? AND traveler_id = ? AND status = 'accepted'",
          )
          .run(id, user.id);
        this.db.exec('RELEASE quickie_membership');
      } catch (error) {
        this.db.exec(
          'ROLLBACK TO quickie_membership; RELEASE quickie_membership',
        );
        throw error;
      }
    }
    return this.viewerDetail(row, user);
  }
  contact(id: string, user: User, text: string) {
    const row = this.get(id);
    assertWomenOnly(this.db, user.id, !!row.women_only);
    return withScheduleWrite(this.db, () => {
      const thread = this.ensureThread(row, user);
      if (
        !this.db
          .prepare('SELECT 1 FROM quickie_messages WHERE thread_id = ?')
          .get(thread.id) &&
        (thread.status === 'pending' || thread.status === 'accepted')
      )
        this.messageStore.add(thread.id, user.id, text, 'request');
      return { id: thread.id };
    });
  }

  decide(
    id: string,
    user: User,
    status: 'accepted' | 'declined',
    text?: string,
  ) {
    return withScheduleWrite(this.db, () => {
      const thread = this.authorize(id, user);
      if (thread.host_id !== user.id) throw new ForbiddenException();
      if (thread.status !== 'pending')
        throw new ConflictException('This request has already been answered.');
      const activity = this.get(thread.activity_id);
      if (status === 'accepted') {
        this.assertOpenPlace(activity);
        assertPlanAvailable(
          this.db,
          thread.traveler_id,
          activity.date,
          activity.date,
          activity.id,
          activity.time,
        );
        assertUnblocked(this.db, thread.host_id, thread.traveler_id);
        assertWomenOnly(this.db, thread.traveler_id, !!activity.women_only);
        if (
          activity.publisher_type === 'individual' &&
          activity.group_size != null
        ) {
          this.db
            .prepare('INSERT INTO quickie_members VALUES (?, ?)')
            .run(activity.id, thread.traveler_id);
        }
      }
      this.db
        .prepare('UPDATE quickie_threads SET status = ? WHERE id = ?')
        .run(status, id);
      this.messageStore.add(
        id,
        user.id,
        text ?? `Activity request ${status}.`,
        'decision',
      );
      return { threadId: id };
    });
  }

  private canChat(activity: Activity, thread: Thread) {
    return (
      activity.cancellation == null &&
      (thread.status === 'accepted' ||
        (thread.status === 'pending' &&
          activity.publisher_type === 'individual' &&
          (activity.group_size ?? 0) > 2))
    );
  }

  recordPlanNotice(threadId: string, sender: string, text: string) {
    this.messageStore.add(threadId, sender, text, 'decision');
  }

  private requestState(thread: Thread, user: User) {
    return {
      id: thread.id,
      status: thread.status,
      isRecipient: thread.host_id === user.id,
    };
  }
  has(id: string) {
    return !!this.db
      .prepare('SELECT 1 FROM quickie_threads WHERE id = ?')
      .get(id);
  }
  private authorize(id: string, user: User) {
    const row = this.db
      .prepare('SELECT * FROM quickie_threads WHERE id = ?')
      .get(id) as Thread | undefined;
    if (!row) throw new NotFoundException('Conversation not found.');
    if (row.host_id !== user.id && row.traveler_id !== user.id)
      throw new ForbiddenException();
    return row;
  }
  changeMessage(
    id: string,
    user: User,
    messageId: number,
    input: MessageAction,
  ) {
    const thread = this.authorize(id, user);
    if (input.action === 'react')
      assertUnblocked(this.db, thread.host_id, thread.traveler_id);
    return this.messageStore.change(id, user.id, messageId, input);
  }
  send(
    id: string,
    user: User,
    text: string,
    replyTo?: number,
    clientMessageId?: string,
  ) {
    const thread = this.authorize(id, user);
    assertUnblocked(this.db, thread.host_id, thread.traveler_id);
    if (!this.canChat(this.get(thread.activity_id), thread))
      throw new ConflictException(
        'The publisher must approve this request before chatting.',
      );
    this.messageStore.add(id, user.id, text, 'text', replyTo, clientMessageId);
    return { sent: true };
  }
  inbox(user: User, peerId?: string) {
    return (
      this.db
        .prepare(
          'SELECT * FROM quickie_threads WHERE (host_id = ? AND (? IS NULL OR traveler_id = ?)) OR (traveler_id = ? AND (? IS NULL OR host_id = ?))',
        )
        .all(
          user.id,
          peerId ?? null,
          peerId ?? null,
          user.id,
          peerId ?? null,
          peerId ?? null,
        ) as Thread[]
    ).map((row) => {
      const otherId = row.host_id === user.id ? row.traveler_id : row.host_id;
      const activity = this.get(row.activity_id);
      const other = this.db
        .prepare(
          "SELECT users.name, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN profiles.avatar_url ELSE NULL END AS avatarUrl FROM users LEFT JOIN profiles ON profiles.user_id = users.id WHERE users.id = ?",
        )
        .get(otherId) as {
        name: string;
        avatarUrl: string | null;
      };
      return {
        id: row.id,
        tripId: null,
        tripTitle: activity.title,
        otherUserId: otherId,
        planCity: activity.city,
        planDate: activity.date || null,
        planEnd: activity.date || null,
        acceptedAt:
          row.status === 'accepted'
            ? (this.db
                .prepare(
                  "SELECT created_at FROM quickie_messages WHERE thread_id = ? AND kind = 'decision' ORDER BY id LIMIT 1",
                )
                .get(row.id)?.created_at as string | undefined)
            : undefined,
        location: 'Quickie',
        otherName: other.name,
        otherAvatarUrl: other.avatarUrl,
        otherPresence: conversationPresence(this.db, otherId),
        ...this.messageStore.summary(row.id, user.id),
        isPublisher: row.host_id === user.id,
        activityRequest: this.requestState(row, user),
      };
    });
  }
  conversation(id: string, user: User, withRequest = false, before?: number) {
    const row = this.authorize(id, user);
    const otherId = row.host_id === user.id ? row.traveler_id : row.host_id;
    return {
      id,
      trip: null,
      quickie: this.present(this.get(row.activity_id)),
      otherUser: {
        ...this.db
          .prepare(
            "SELECT users.id, users.name, CASE WHEN coalesce(json_extract(users.preferences, '$.location'), 1) = 1 THEN users.city ELSE '' END AS city, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN profiles.avatar_url ELSE NULL END AS avatarUrl FROM users LEFT JOIN profiles ON profiles.user_id = users.id WHERE users.id = ?",
          )
          .get(otherId),
        ...conversationPresence(this.db, otherId),
      },
      ...this.messageStore.read(id, user.id, otherId, withRequest, before),
      isPublisher: row.host_id === user.id,
      activityRequest: this.requestState(row, user),
      canReply: this.canChat(this.get(row.activity_id), row),
    };
  }
}
