import { ensurePhotoRetention } from './retention';
import {
  reportContent,
  queueReport,
  publicReportTarget,
  profileReportEvidence,
  reportKinds,
  type ReportKind,
} from './content-safety';
import {
  decideReport,
  reportInbox,
  type ModerationAction,
} from './report-moderation';
import { Billing } from './billing';
import { assertPlanAvailable, withScheduleWrite } from './plan-schedule';
import { groupActivities, groupMembers } from './activity-members';
import { isEncryptedMessage } from './message-encryption';
import { PhotoModeration } from './moderation';
import { MessageStore, type MessageAction } from './message-store';
import { assertOwnedPhotos } from './photos';
import { resolveLocation } from './location-lookup';
import { saveUserLocation } from './user-location';
import {
  assertWomenOnly,
  canDiscover,
  assertUnblocked,
  settings,
  conversationPresence,
} from './settings';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { dayAt } from './calendar';
import { QuickiesService } from './quickies.service';
import { ProfilesService } from './profiles.service';
import { AuthService, digest, type User } from './auth.service';
import { DecisionDto, NearbyDto, PlanReasonDto, RequestDto } from './dto';
import {
  TRIPS_DATABASE,
  TripsService,
  type Trip,
} from '../trips/trips.service';
import { CreateTripDto, TripFiltersDto } from '../trips/trip.dto';

type ThreadRow = {
  id: string;
  trip_id: string;
  traveler_id: string;
  host_id: string;
};
type RequestRow = {
  id: string;
  thread_id: string;
  user_id: string;
  trip_id: string;
  seats: number;
  status:
    'pending' | 'accepted' | 'declined' | 'left' | 'removed' | 'cancelled';
};

type PlanKind = 'trip' | 'quickie';
const boostDurationMs = 60 * 60 * 1000;
type PlanAction = 'cancel' | 'remove' | 'leave';
type PlanRequest = {
  threadId: string;
  userId: string;
  status: RequestRow['status'];
};

@Injectable()
export class CommunityService {
  private readonly messageStore: MessageStore;
  private readonly groupStore: MessageStore;
  private processingPhotos = 0;
  constructor(
    @Inject(TRIPS_DATABASE) private readonly db: DatabaseSync,
    @Inject(TripsService) private readonly trips: TripsService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(ProfilesService) private readonly profiles: ProfilesService,
    @Inject(QuickiesService) private readonly quickies: QuickiesService,
    @Inject(PhotoModeration)
    private readonly photoModeration = new PhotoModeration(db),
    @Inject(Billing) private readonly billing = new Billing(db),
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS publication_keys(
      user_id TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL, plan_id TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(user_id,key)
    );
    CREATE TABLE IF NOT EXISTS plan_boosts (
        kind TEXT NOT NULL, plan_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY(kind, plan_id)
      );
      CREATE TABLE IF NOT EXISTS trip_owners (trip_id TEXT PRIMARY KEY REFERENCES trips(id), user_id TEXT NOT NULL REFERENCES users(id));
      CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), data BLOB NOT NULL);
      CREATE INDEX IF NOT EXISTS photos_by_user ON photos(user_id);
      CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, trip_id TEXT NOT NULL REFERENCES trips(id), traveler_id TEXT NOT NULL REFERENCES users(id), host_id TEXT NOT NULL REFERENCES users(id), UNIQUE(trip_id, traveler_id));
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL REFERENCES threads(id), sender_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS travel_requests (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id), user_id TEXT NOT NULL REFERENCES users(id), trip_id TEXT NOT NULL REFERENCES trips(id), seats INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
      CREATE TABLE IF NOT EXISTS thread_reads (thread_id TEXT NOT NULL REFERENCES threads(id), user_id TEXT NOT NULL REFERENCES users(id), last_message INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread_id, user_id));
      CREATE TABLE IF NOT EXISTS trip_likes (trip_id TEXT NOT NULL REFERENCES trips(id), user_id TEXT NOT NULL REFERENCES users(id), PRIMARY KEY(trip_id, user_id));
      CREATE TABLE IF NOT EXISTS trip_views (trip_id TEXT NOT NULL REFERENCES trips(id), viewer_hash TEXT NOT NULL, PRIMARY KEY(trip_id, viewer_hash));
      CREATE TABLE IF NOT EXISTS hidden_chats (user_id TEXT NOT NULL REFERENCES users(id), thread_id TEXT NOT NULL, last_message_id INTEGER NOT NULL, PRIMARY KEY(user_id, thread_id));
      CREATE TABLE IF NOT EXISTS chat_reports (user_id TEXT NOT NULL REFERENCES users(id), thread_id TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(user_id, thread_id));`);
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('travel_requests') WHERE name = 'explicit_join'",
        )
        .get()
    )
      db.exec(
        'ALTER TABLE travel_requests ADD COLUMN explicit_join INTEGER NOT NULL DEFAULT 1',
      );
    this.messageStore = new MessageStore(db, 'messages', 'thread_reads');
    db.exec(`CREATE TABLE IF NOT EXISTS group_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, sender_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archived_group_chats (
        thread_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        last_message_id INTEGER NOT NULL, PRIMARY KEY(thread_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS group_reads (thread_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id), last_message INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread_id, user_id));`);
    this.groupStore = new MessageStore(db, 'group_messages', 'group_reads');
    this.migrateHiddenChats();
    ensurePhotoRetention(db);
  }

  private migrateHiddenChats() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const columns = this.db.prepare('PRAGMA table_info(hidden_chats)').all();
      if (columns.some((column) => column.name === 'hidden_at')) {
        this.db.exec(`
          ALTER TABLE hidden_chats ADD COLUMN last_message_id INTEGER NOT NULL DEFAULT 0;
          UPDATE hidden_chats SET last_message_id = max(
            coalesce((SELECT max(id) FROM messages WHERE thread_id = hidden_chats.thread_id AND created_at <= hidden_at), 0),
            coalesce((SELECT max(id) FROM direct_messages WHERE thread_id = hidden_chats.thread_id AND created_at <= hidden_at), 0),
            coalesce((SELECT max(id) FROM quickie_messages WHERE thread_id = hidden_chats.thread_id AND created_at <= hidden_at), 0)
          );
          ALTER TABLE hidden_chats DROP COLUMN hidden_at;
        `);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  publishOnce<T extends { id: string }>(
    user: User,
    key: string | string[] | undefined,
    kind: 'trip' | 'quickie',
    input: object,
    create: () => T,
  ) {
    if (key === undefined) return create();
    if (typeof key !== 'string' || !/^[-A-Za-z0-9_]{16,80}$/.test(key))
      throw new BadRequestException('Invalid publication key.');
    const fingerprint = createHash('sha256')
      .update(kind + JSON.stringify(input, Object.keys(input).sort()))
      .digest('hex');
    return withScheduleWrite(this.db, () => {
      const previous = this.db
        .prepare(
          'SELECT fingerprint,plan_id FROM publication_keys WHERE user_id=? AND key=?',
        )
        .get(user.id, key);
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new ConflictException(
            'A different plan used this publication key.',
          );
        const id = String(previous.plan_id);
        return kind === 'trip'
          ? this.detail(id, user, user.id)
          : this.quickies.detail(id, user, user.id);
      }
      const result = create();
      this.db
        .prepare('INSERT INTO publication_keys VALUES(?,?,?,?,?)')
        .run(user.id, key, fingerprint, result.id, Date.now());
      return result;
    });
  }
  publish(input: CreateTripDto, user: User, editingId?: string) {
    assertWomenOnly(this.db, user.id, input.womenOnly);
    assertOwnedPhotos(this.db, user.id, input.photos ?? []);
    return withScheduleWrite(this.db, () => {
      if (editingId) this.editablePlan('trip', editingId, user);
      const trip = this.trips.create(
        {
          ...input,
          organizer: user.name,
          travelerKey: user.id,
        },
        editingId,
      );
      assertPlanAvailable(
        this.db,
        user.id,
        trip.startDate,
        trip.endDate,
        trip.id,
      );
      if (!editingId)
        this.db
          .prepare('INSERT INTO trip_owners VALUES (?, ?)')
          .run(trip.id, user.id);
      return this.present(trip, user);
    });
  }
  browse(filters: TripFiltersDto, user: User | null, ids?: Iterable<string>) {
    return this.trips
      .list(
        filters,
        user?.id,
        settings(this.db, user?.id).vixenMode,
        settings(this.db, user?.id).peersMode,
        ids,
      )
      .map((trip) => this.present(trip, user))
      .filter((trip) =>
        canDiscover(this.db, user?.id, trip.publisher?.id, !!trip.womenOnly),
      );
  }
  nearbyByCity(cityInput: string | undefined, user: User | null) {
    const city = (cityInput || user?.city || '').trim();
    const trips = this.browse({}, user);
    if (city.toLowerCase() === 'all')
      return { trips, nearby: false, city: 'All', locationAvailable: false };
    const ranked = trips.map((trip) => ({
      ...trip,
      sameCity: Boolean(
        city && trip.publisher?.city.toLowerCase() === city.toLowerCase(),
      ),
    }));
    const nearby = ranked.filter((trip) => trip.sameCity);
    return {
      trips: nearby.length ? nearby : ranked,
      nearby: nearby.length > 0,
      city,
      locationAvailable: Boolean(city),
    };
  }
  async saveLocation(user: User, query: NearbyDto) {
    if (query.latitude === undefined || query.longitude === undefined)
      throw new BadRequestException('Provide latitude and longitude.');
    const point = { latitude: query.latitude, longitude: query.longitude };
    const location = await resolveLocation(point);
    saveUserLocation(this.db, user.id, point, location);
    return { saved: true, location };
  }
  detail(id: string, user: User | null, visitor: string) {
    const trip = this.trips.get(id, user?.id);
    if (!trip.isOrganizer)
      this.db
        .prepare('INSERT OR IGNORE INTO trip_views VALUES (?, ?)')
        .run(id, digest(user?.id ?? visitor));
    return this.present(trip, user);
  }
  requests(id: string, user: User) {
    this.trips.get(id);
    if (
      !this.db
        .prepare('SELECT 1 FROM trip_owners WHERE trip_id = ? AND user_id = ?')
        .get(id, user.id)
    )
      throw new ForbiddenException();
    return this.db
      .prepare(
        `SELECT r.id, r.status, r.seats, u.id AS userId, u.name,
          CASE WHEN coalesce(json_extract(u.preferences, '$.location'), 1) = 1 THEN u.city ELSE '' END AS city,
          CASE WHEN coalesce(json_extract(u.preferences, '$.profilePicture'), 1) = 1 THEN p.avatar_url END AS avatarUrl
         FROM travel_requests r JOIN users u ON u.id = r.user_id
         LEFT JOIN profiles p ON p.user_id = u.id
         WHERE r.trip_id = ? AND r.status IN ('accepted', 'pending')
         ORDER BY r.status, r.rowid`,
      )
      .all(id);
  }
  members(id: string) {
    const trip = this.trips.get(id);
    const memberships = new Map(
      (
        this.db
          .prepare(
            'SELECT traveler_key, seats FROM participants WHERE trip_id = ?',
          )
          .all(id) as { traveler_key: string; seats: number }[]
      ).map((row) => [row.traveler_key, row.seats]),
    );
    const accepted = this.db
      .prepare(
        `SELECT users.id, users.name, CASE WHEN coalesce(json_extract(users.preferences, '$.location'), 1) = 1 THEN users.city ELSE '' END AS city, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN profiles.avatar_url ELSE NULL END AS avatarUrl
       FROM travel_requests JOIN users ON users.id = travel_requests.user_id
       LEFT JOIN profiles ON profiles.user_id = users.id
       WHERE travel_requests.trip_id = ? AND travel_requests.status = 'accepted'
       ORDER BY travel_requests.rowid`,
      )
      .all(id) as (User & { avatarUrl: string | null })[];
    const members = accepted
      .filter((member) => memberships.has(digest(member.id)))
      .map((member) => ({
        ...member,
        seats: memberships.get(digest(member.id))!,
      }));
    const host = this.db
      .prepare('SELECT user_id FROM trip_owners WHERE trip_id = ?')
      .get(id) as { user_id: string } | undefined;
    const linkedHost = host && memberships.has(digest(host.user_id)) ? 1 : 0;
    return {
      members,
      unlinkedTravelers: Math.max(
        0,
        trip.participants - members.length - linkedHost,
      ),
    };
  }
  like(id: string, user: User) {
    this.trips.get(id);
    const liked = this.db
      .prepare('SELECT 1 FROM trip_likes WHERE trip_id = ? AND user_id = ?')
      .get(id, user.id);
    if (liked)
      this.db
        .prepare('DELETE FROM trip_likes WHERE trip_id = ? AND user_id = ?')
        .run(id, user.id);
    else
      this.db.prepare('INSERT INTO trip_likes VALUES (?, ?)').run(id, user.id);
    return this.present(this.trips.get(id, user.id), user);
  }
  async upload(user: User, file?: { buffer: Buffer }) {
    if (!file?.buffer.length)
      throw new BadRequestException('Choose a JPEG, PNG, or WebP photo.');
    const buffer = file.buffer;
    const supported =
      buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
      buffer
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      (buffer.toString('ascii', 0, 4) === 'RIFF' &&
        buffer.toString('ascii', 8, 12) === 'WEBP');
    if (!supported)
      throw new BadRequestException('Choose a JPEG, PNG, or WebP photo.');
    if (this.processingPhotos >= 4)
      throw new ServiceUnavailableException(
        'Photo processing is busy. Try again shortly.',
      );

    let data: Buffer;
    ++this.processingPhotos;
    try {
      data = await sharp(buffer, {
        limitInputPixels: 25000000,
        animated: false,
      })
        .rotate()
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .timeout({ seconds: 5 })
        .toBuffer();
    } catch {
      throw new BadRequestException(
        'This photo could not be processed. Use a smaller JPEG, PNG, or WebP.',
      );
    } finally {
      --this.processingPhotos;
    }
    const existing = this.photoModeration.existingUpload(user.id, data);
    if (existing) return existing;
    const count = this.db
      .prepare('SELECT count(*) AS count FROM photos WHERE user_id = ?')
      .get(user.id) as { count: number };
    if (count.count >= 150)
      throw new BadRequestException(
        'Your photo storage limit has been reached.',
      );
    const id = randomUUID();
    this.db.exec('SAVEPOINT photo_upload');
    try {
      this.db
        .prepare('INSERT INTO photos (id, user_id, data) VALUES (?, ?, ?)')
        .run(id, user.id, data);
      const status = this.photoModeration.queueUpload(id, data);
      this.db.exec('RELEASE photo_upload');
      return { url: `/api/media/${id}`, status };
    } catch (error) {
      this.db.exec('ROLLBACK TO photo_upload; RELEASE photo_upload');
      throw error;
    }
  }
  photo(id: string, viewer: User | null) {
    const visibility = this.photoModeration.visibility(id);
    const row = this.db
      .prepare('SELECT data, user_id FROM photos WHERE id = ?')
      .get(id) as { data: Uint8Array; user_id: string } | undefined;
    if (
      !row ||
      visibility === 'hidden' ||
      (visibility === 'owner' && viewer?.id !== row.user_id)
    )
      throw new NotFoundException('Photo not found.');
    return { data: Buffer.from(row.data) };
  }
  startThread(tripId: string, user: User, text: string) {
    return withScheduleWrite(this.db, () => {
      const trip = this.trips.get(tripId, user.id);
      assertWomenOnly(this.db, user.id, trip.womenOnly);
      const thread = this.ensureThread(tripId, user);
      const status = this.travelRequest(thread.id)?.status;
      if (trip.cancelled)
        throw new ConflictException('This plan was cancelled.');
      if (
        status === 'declined' ||
        status === 'removed' ||
        status === 'cancelled'
      )
        throw new ConflictException('Your request for this trip was rejected.');
      if (!trip.joined && trip.spotsLeft < 1 && status !== 'accepted')
        throw new ConflictException('This group is full.');
      if (trip.groupSize === 2 && !status)
        return this.request(tripId, user, { text, seats: 1 }, false);
      if (
        !this.db
          .prepare('SELECT 1 FROM messages WHERE thread_id = ?')
          .get(thread.id) &&
        this.canChat(trip, status)
      )
        this.sendMessage(thread.id, user, text);
      return { threadId: thread.id };
    });
  }
  request(tripId: string, user: User, input: RequestDto, explicitJoin = true) {
    return withScheduleWrite(this.db, () => {
      const trip = this.trips.get(tripId, user.id);
      assertWomenOnly(this.db, user.id, trip.womenOnly);
      if (trip.cancelled)
        throw new ConflictException('This plan was cancelled.');
      if (trip.startDate < dayAt(trip.location))
        throw new ConflictException('This trip has already started.');
      if (trip.joined)
        throw new ConflictException('You are already part of this trip.');
      if (input.seats > trip.spotsLeft)
        throw new ConflictException(
          'There are not enough open places for your group.',
        );
      assertPlanAvailable(
        this.db,
        user.id,
        trip.startDate,
        trip.endDate,
        trip.id,
      );
      const thread = this.ensureThread(tripId, user);
      if (
        this.db
          .prepare('SELECT id FROM travel_requests WHERE thread_id = ?')
          .get(thread.id)
      )
        throw new ConflictException(
          'A request already exists for this trip. Continue in Messages.',
        );
      this.db
        .prepare(
          'INSERT INTO travel_requests (id, thread_id, user_id, trip_id, seats, explicit_join) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          randomUUID(),
          thread.id,
          user.id,
          tripId,
          input.seats,
          Number(explicitJoin),
        );
      this.addMessage(thread.id, user.id, input.text, 'request');
      return { threadId: thread.id };
    });
  }
  inbox(user: User, includeHidden = false, peerId?: string) {
    const rows = this.db
      .prepare(
        `SELECT threads.*, users.name AS other_name, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN profiles.avatar_url ELSE NULL END AS other_avatar_url FROM threads JOIN users ON users.id = CASE WHEN host_id = ? THEN traveler_id ELSE host_id END LEFT JOIN profiles ON profiles.user_id = users.id WHERE (host_id = ? OR traveler_id = ?) AND (? IS NULL OR users.id = ?) ORDER BY (SELECT max(id) FROM messages WHERE thread_id = threads.id) DESC`,
      )
      .all(
        user.id,
        user.id,
        user.id,
        peerId ?? null,
        peerId ?? null,
      ) as (ThreadRow & {
      other_name: string;
      other_avatar_url: string | null;
    })[];
    const tripThreads = rows.map((thread) => {
      const trip = this.trips.get(thread.trip_id, user.id);
      const request = this.travelRequest(thread.id);
      return {
        id: thread.id,
        tripId: trip.id,
        tripTitle: trip.title,
        otherUserId:
          thread.host_id === user.id ? thread.traveler_id : thread.host_id,
        planCity: trip.location,
        planDate: trip.startDate,
        planEnd: trip.endDate,
        acceptedAt:
          request?.status === 'accepted'
            ? (this.db
                .prepare(
                  "SELECT created_at FROM messages WHERE thread_id = ? AND kind = 'decision' ORDER BY id LIMIT 1",
                )
                .get(thread.id)?.created_at as string | undefined)
            : undefined,
        location: trip.location,
        otherName: thread.other_name,
        otherAvatarUrl: thread.other_avatar_url,
        otherPresence: conversationPresence(
          this.db,
          thread.host_id === user.id ? thread.traveler_id : thread.host_id,
        ),
        ...this.messageStore.summary(thread.id, user.id),
        request,
        approved: request?.status === 'accepted',
        isPublisher: thread.host_id === user.id,
      };
    });
    const hidden = this.db
      .prepare(
        'SELECT thread_id, last_message_id FROM hidden_chats WHERE user_id = ?',
      )
      .all(user.id) as { thread_id: string; last_message_id: number }[];
    const hiddenThrough = new Map(
      hidden.map((row) => [row.thread_id, row.last_message_id]),
    );
    return [
      ...(peerId ? [] : groupActivities(this.db, { viewer: user.id }))
        .filter((activity) => {
          const members = groupMembers(this.db, activity);
          return (
            (members.length > 1 && members.includes(user.id)) ||
            this.archivedGroup(activity.id, user.id)
          );
        })
        .map((activity) => ({
          id: activity.id,
          tripId: activity.kind === 'trip' ? activity.id : null,
          tripTitle: 'Group chat',
          location: '',
          otherName: activity.title,
          otherAvatarUrl: activity.photoUrl,
          approved: !this.archivedGroup(activity.id, user.id),
          isPublisher: activity.host === user.id,
          ...this.groupStore.summary(activity.id, user.id),
        })),
      ...tripThreads,
      ...this.profiles.inbox(user, peerId),
      ...this.quickies.inbox(user, peerId),
    ]
      .map((thread) => {
        const cutoff = hiddenThrough.get(thread.id);
        return {
          ...thread,
          hidden:
            cutoff !== undefined && Number(thread.last?.id ?? 0) <= cutoff,
        };
      })
      .filter((thread) => includeHidden || !thread.hidden)
      .sort((a, b) =>
        String(b.last?.created_at ?? '').localeCompare(
          String(a.last?.created_at ?? ''),
        ),
      );
  }
  groupedInbox(user: User) {
    const rows = this.inbox(user, true);
    const byPeer = new Map<string, typeof rows>();
    for (const row of rows) {
      const key = 'otherUserId' in row ? row.otherUserId : row.id;
      const threads = byPeer.get(key);
      if (threads) threads.push(row);
      else byPeer.set(key, [row]);
    }
    return [...byPeer.values()]
      .flatMap((threads) => {
        const visible = threads.filter((thread) => !thread.hidden);
        const first = visible[0];
        if (!first) return [];
        if (!('otherUserId' in first)) return [first];
        const approved = threads.filter((thread) => this.approved(thread));
        const latestPlan = this.acceptedPlans(threads)[0];
        return [
          {
            ...first,
            threadIds: threads.map(({ id }) => id),
            last: first.last,
            messageCount: visible.reduce(
              (sum, thread) => sum + thread.messageCount,
              0,
            ),
            unread: visible.reduce((sum, thread) => sum + thread.unread, 0),
            approved: approved.length > 0,
            approvedUnread: approved
              .filter((thread) => !thread.hidden)
              .reduce((sum, thread) => sum + thread.unread, 0),
            requestCount: visible.filter((thread) => !this.approved(thread))
              .length,
            tripTitle: latestPlan?.tripTitle ?? '',
            request: undefined,
            activityRequest: undefined,
            messageRequest: undefined,
          },
        ];
      })
      .sort((a, b) =>
        String(b.last?.created_at ?? '').localeCompare(
          String(a.last?.created_at ?? ''),
        ),
      );
  }

  private approved(row: ReturnType<CommunityService['inbox']>[number]) {
    return 'approved' in row
      ? row.approved
      : 'activityRequest' in row && row.activityRequest.status === 'accepted';
  }

  private acceptedPlans(rows: ReturnType<CommunityService['inbox']>) {
    return rows
      .filter((row) => this.approved(row) && 'planDate' in row)
      .sort((a, b) =>
        String('acceptedAt' in b ? (b.acceptedAt ?? '') : '').localeCompare(
          String('acceptedAt' in a ? (a.acceptedAt ?? '') : ''),
        ),
      );
  }

  private peerPlanState(
    user: User,
    peerId: string,
    rows = this.inbox(user, true, peerId),
  ) {
    const plans = this.acceptedPlans(rows);
    const activePlan = plans.find((plan) => {
      if (!('planEnd' in plan)) return false;
      const end = plan.planEnd ?? plan.planDate;
      return !end || end >= dayAt(plan.planCity);
    });
    const magnetChat = this.db
      .prepare(
        `SELECT 1 FROM direct_threads WHERE
      min(sender_id, recipient_id) = ? AND max(sender_id, recipient_id) = ? AND magnet = 1 AND status = 'accepted'`,
      )
      .get(...[user.id, peerId].sort());
    const closedPlan =
      !magnetChat &&
      rows.some((row) => {
        const state =
          'request' in row
            ? row.request
            : 'activityRequest' in row
              ? row.activityRequest
              : undefined;
        return (
          !!state &&
          typeof state === 'object' &&
          'status' in state &&
          ['left', 'removed', 'cancelled'].includes(String(state.status))
        );
      });
    const blocked = !!this.db
      .prepare(
        'SELECT 1 FROM account_blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?)',
      )
      .get(user.id, peerId, peerId, user.id);
    return {
      plans,
      activePlan,
      closedPlan,
      readOnly: blocked || (closedPlan && !activePlan),
    };
  }

  private assertMutablePeerChat(id: string, user: User) {
    const thread = this.db
      .prepare(
        `SELECT host_id AS a, traveler_id AS b FROM threads WHERE id = ?
       UNION ALL SELECT host_id, traveler_id FROM quickie_threads WHERE id = ?
       UNION ALL SELECT sender_id, recipient_id FROM direct_threads WHERE id = ?`,
      )
      .get(id, id, id) as { a: string; b: string } | undefined;
    if (
      thread &&
      (thread.a === user.id || thread.b === user.id) &&
      this.peerPlanState(user, thread.a === user.id ? thread.b : thread.a)
        .readOnly
    )
      throw new ForbiddenException('This conversation is read-only.');
  }

  groupedConversation(id: string, user: User, before?: number) {
    const selected = this.conversation(id, user, true, before);
    if ('groupMembers' in selected) {
      return {
        ...selected,
        sharedPlans: {
          trips: !selected.readOnly && selected.trip ? [selected.trip] : [],
          quickies:
            !selected.readOnly && selected.quickie ? [selected.quickie] : [],
        },
      };
    }
    const otherId = (selected.otherUser as { id: string }).id;
    const rows = before ? [] : this.inbox(user, true, otherId);
    const details = rows.map((row) =>
      row.id === id ? selected : this.conversation(row.id, user, true),
    );
    if (!details.some((detail) => detail.id === id)) details.push(selected);
    const isWritable = (detail: ReturnType<CommunityService['conversation']>) =>
      ('canReply' in detail && detail.canReply) ||
      ('approved' in detail && detail.approved);
    const sendThread =
      details.find(
        (detail) =>
          isWritable(detail) &&
          (('approved' in detail && detail.approved) ||
            ('activityRequest' in detail &&
              detail.activityRequest.status === 'accepted')),
      ) ?? details.find(isWritable);
    const { plans, activePlan, closedPlan, readOnly } = this.peerPlanState(
      user,
      otherId,
      rows,
    );
    const upcoming = plans
      .filter(
        (plan) =>
          'planDate' in plan &&
          plan.planDate != null &&
          plan.planDate >= dayAt(plan.planCity),
      )
      .sort((a, b) =>
        String('planDate' in a ? a.planDate : '').localeCompare(
          String('planDate' in b ? b.planDate : ''),
        ),
      );
    const planId = (upcoming[0] ?? activePlan)?.id;
    const plan = details.find((detail) => detail.id === planId);
    const messages = details
      .flatMap((detail) => {
        const request =
          'request' in detail
            ? detail.request
            : 'activityRequest' in detail
              ? detail.activityRequest
              : undefined;
        const requestMessage =
          request && detail.messages.find(({ kind }) => kind === 'request');
        const activity =
          detail.trip ?? ('quickie' in detail ? detail.quickie : undefined);
        const lane =
          'request' in detail ? 0 : 'activityRequest' in detail ? 1 : 2;
        return detail.messages.map((message) => ({
          ...message,
          id: message.id * 4 + lane,
          sourceId: message.id,
          sourceThreadId: detail.id,
          canReply: Boolean(isWritable(detail)),
          seen: message.id <= detail.otherLastReadMessageId,
          request:
            request && activity && requestMessage?.id === message.id
              ? {
                  id: request.id,
                  status: request.status,
                  kind: ('activityRequest' in detail
                    ? 'activity'
                    : 'travel') as 'activity' | 'travel',
                  planId: activity.id,
                  planTitle: activity.title,
                  canDecide: detail.isPublisher && request.status === 'pending',
                }
              : undefined,
        }));
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    const writable =
      closedPlan && activePlan
        ? details.find(
            (detail) => detail.id === activePlan.id && isWritable(detail),
          )
        : sendThread;
    return {
      ...selected,
      sharedPlans: {
        trips: this.sharedTrips(user, otherId),
        quickies: this.quickies.sharedPlans(user, otherId),
      },
      trip: plan?.trip ?? null,
      quickie: plan && 'quickie' in plan ? plan.quickie : undefined,
      messages,
      history: details.flatMap((d) => d.history),
      request: undefined,
      activityRequest: undefined,
      sendThreadId: readOnly ? undefined : writable?.id,
      canReply: !readOnly && Boolean(writable),
      readOnly,
    };
  }

  hideGroupedChat(id: string, user: User) {
    const selected = this.conversation(id, user);
    if ('groupMembers' in selected) return this.hideChat(id, user);
    const otherId = (selected.otherUser as { id: string }).id;
    for (const row of this.inbox(user, false, otherId))
      this.hideChat(row.id, user);
    return { ok: true };
  }
  hideChat(id: string, user: User) {
    const { messages } = this.conversation(id, user);
    this.db
      .prepare(
        'INSERT INTO hidden_chats (user_id, thread_id, last_message_id) VALUES (?, ?, ?) ON CONFLICT(user_id, thread_id) DO UPDATE SET last_message_id = excluded.last_message_id',
      )
      .run(user.id, id, messages.at(-1)?.id ?? 0);
    return { ok: true };
  }
  reportPublicContent(
    kind: ReportKind,
    id: string,
    reporter: User,
    reason: string,
  ) {
    return reportContent(this.db, kind, id, reporter.id, reason);
  }

  reportChat(
    id: string,
    user: User,
    reason: string,
    messageId?: number,
    excerpt?: string,
    createdAt?: string,
  ) {
    const detail = this.conversation(id, user);
    const group = 'groupMembers' in detail ? this.group(id, user) : null;
    const kind = group
      ? 'group_messages'
      : this.quickies.has(id)
        ? 'quickie_messages'
        : this.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(id)
          ? 'messages'
          : 'direct_messages';
    const message =
      messageId === undefined
        ? undefined
        : detail.messages.find(({ id }) => id === messageId);
    if (messageId !== undefined && !message)
      throw new NotFoundException('Message is no longer available.');
    const subject =
      message?.senderId ??
      group?.activity.host ??
      ('id' in detail.otherUser ? detail.otherUser.id : undefined);
    if (typeof subject !== 'string')
      throw new NotFoundException('Reported account is unavailable.');
    const peerMessages = detail.messages.filter(
      (item) => item.senderId === subject && item.kind === 'text',
    );
    const encrypted = (text: string) =>
      isEncryptedMessage(text) || text.startsWith('e2ee:group:v1:');
    const plaintext = message
      ? encrypted(message.text)
        ? excerpt
        : message.text
      : peerMessages
          .filter((item) => !encrypted(item.text))
          .slice(-5)
          .map(({ text }) => text)
          .join('\n\n');
    queueReport(
      this.db,
      kind,
      messageId === undefined ? id : `${id}/${messageId}`,
      subject,
      user.id,
      reason,
      {
        title: message ? 'Reported chat message' : 'Reported chat',
        text: plaintext || 'No readable message text was included.',
        sharedByReporter: Boolean(
          message && encrypted(message.text) && excerpt,
        ),
      },
      createdAt,
    );
    if (createdAt === undefined && messageId === undefined) {
      this.db
        .prepare(
          `
        INSERT INTO chat_reports VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id, thread_id) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at
      `,
        )
        .run(user.id, id, reason, new Date().toISOString());
    }
    return { ok: true };
  }

  moderationInbox(adminId: string) {
    // Import reports created before the moderation inbox existed exactly once.
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS report_import (completed INTEGER PRIMARY KEY)',
    );
    if (!this.db.prepare('SELECT 1 FROM report_import').get()) {
      this.db.exec('SAVEPOINT legacy_reports');
      try {
        for (const row of this.db
          .prepare(
            `SELECT content_reports.* FROM content_reports
            LEFT JOIN moderation_decisions USING (kind, target_id)
            WHERE decided_at IS NULL OR created_at > decided_at`,
          )
          .all()) {
          const kind = row.kind as ReportKind;
          if (!reportKinds.includes(kind)) continue;
          const id = String(row.target_id);
          const target = publicReportTarget(this.db, kind, id);
          if (target && target.publisher !== row.reporter_id)
            queueReport(
              this.db,
              kind,
              id,
              target.publisher,
              String(row.reporter_id),
              String(row.reason),
              target.evidence,
              String(row.created_at),
            );
        }
        for (const row of this.db
          .prepare(
            `SELECT profile_reports.* FROM profile_reports
            LEFT JOIN moderation_decisions ON kind = 'profile' AND target_id = subject_id
            WHERE reason <> '' AND (decided_at IS NULL OR created_at > decided_at)`,
          )
          .all()) {
          const id = String(row.subject_id);
          if (id !== row.reporter_id)
            queueReport(
              this.db,
              'profiles',
              id,
              id,
              String(row.reporter_id),
              String(row.reason),
              profileReportEvidence(this.db, id),
              String(row.created_at),
            );
        }
        const chats = this.db
          .prepare(
            `SELECT thread_id, reason, created_at, users.id, name, city
          FROM chat_reports JOIN users ON users.id = user_id
          LEFT JOIN moderation_decisions ON kind = 'chat' AND target_id = thread_id
          WHERE decided_at IS NULL OR created_at > decided_at`,
          )
          .all();
        for (const row of chats) {
          const raw = String(row.reason);
          const message = /\nMessage (\d+): ([\s\S]+)$/.exec(raw);
          try {
            this.reportChat(
              String(row.thread_id),
              {
                id: String(row.id),
                name: String(row.name),
                city: String(row.city),
              },
              message ? raw.slice(0, message.index) : raw,
              message ? Number(message[1]) : undefined,
              message?.[2],
              String(row.created_at),
            );
          } catch (error) {
            if (!(
              error instanceof NotFoundException ||
              error instanceof ForbiddenException ||
              error instanceof BadRequestException
            ))
              throw error;
          }
        }
        this.db.exec(
          'INSERT INTO report_import VALUES (1); RELEASE legacy_reports',
        );
      } catch (error) {
        this.db.exec('ROLLBACK TO legacy_reports; RELEASE legacy_reports');
        throw error;
      }
    }
    return reportInbox(this.db, adminId);
  }

  resolveReport(
    id: string,
    adminId: string,
    action: ModerationAction,
    remarks?: string,
  ) {
    return decideReport(this.db, id, adminId, action, remarks);
  }

  private archivedGroup(id: string, viewer: string) {
    return !!this.db
      .prepare(
        'SELECT 1 FROM archived_group_chats WHERE thread_id = ? AND user_id = ?',
      )
      .get(id, viewer);
  }

  private group(id: string, user: User) {
    const [activity] = groupActivities(this.db, { id, viewer: user.id });
    if (!activity) return null;
    const members = groupMembers(this.db, activity);
    const readOnly = this.archivedGroup(id, user.id);
    if (!readOnly && !members.includes(user.id))
      throw new NotFoundException('Conversation not found.');
    return { activity, members, readOnly };
  }

  sendGroup(
    id: string,
    user: User,
    payload: string,
    keys: Record<string, unknown>,
    replyTo?: number,
    clientMessageId?: string,
    allowPlaintext = false,
    kind = 'text',
  ) {
    this.db.exec('SAVEPOINT send_group_message');
    try {
      const group = this.group(id, user);
      if (!group) throw new NotFoundException('Conversation not found.');
      if (group.readOnly)
        throw new ForbiddenException('This conversation is read-only.');
      const plaintext = allowPlaintext && !isEncryptedMessage(payload);
      if (plaintext && payload.length > 2000)
        throw new BadRequestException(
          'Enter a message of up to 2,000 characters.',
        );
      if (!plaintext && !isEncryptedMessage(payload))
        throw new BadRequestException('Invalid encrypted group message.');
      if (
        !plaintext &&
        (Object.keys(keys).length !== group.members.length ||
          group.members.some(
            (member) =>
              typeof keys[member] !== 'string' ||
              keys[member].length > 128 ||
              !isEncryptedMessage(keys[member]),
          ))
      )
        throw new ConflictException(
          'Group membership changed. Refresh the conversation and try again.',
        );
      this.groupStore.add(
        id,
        user.id,
        JSON.stringify({
          payload,
          plaintext,
          keys: plaintext
            ? Object.fromEntries(group.members.map((member) => [member, true]))
            : keys,
        }),
        kind,
        replyTo,
        clientMessageId,
      );
      this.db.exec('RELEASE send_group_message');
      return { sent: true };
    } catch (error) {
      this.db.exec(
        'ROLLBACK TO send_group_message; RELEASE send_group_message',
      );
      throw error;
    }
  }

  conversation(id: string, user: User, withRequest = false, before?: number) {
    const group = this.group(id, user);
    if (group) {
      const { activity, members, readOnly } = group;
      return {
        id,
        groupMembers: readOnly ? [] : members,
        blockContact:
          readOnly && activity.host !== user.id
            ? (this.db
                .prepare('SELECT id, name FROM users WHERE id = ?')
                .get(activity.host) as { id: string; name: string } | undefined)
            : undefined,
        readOnly,
        canReply: !readOnly,
        otherUser: {
          id,
          name: activity.title,
          city: '',
          avatarUrl: activity.photoUrl,
        },
        viewerAvatarUrl:
          this.db
            .prepare('SELECT avatar_url FROM profiles WHERE user_id = ?')
            .get(user.id)?.avatar_url ?? null,
        trip:
          activity.kind === 'trip'
            ? this.present(this.trips.get(id, user.id), user)
            : null,
        quickie:
          activity.kind === 'quickie' ? this.quickies.preview(id) : undefined,
        ...this.groupStore.read(id, user.id, undefined, false, before),
        isPublisher: activity.host === user.id,
        approved: !readOnly,
      };
    }
    if (this.quickies.has(id))
      return this.quickies.conversation(id, user, withRequest, before);
    if (!this.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(id))
      return this.profiles.conversation(id, user, before);
    const thread = this.authorizeThread(id, user);
    const otherId =
      thread.host_id === user.id ? thread.traveler_id : thread.host_id;
    const trip = this.trips.get(thread.trip_id, user.id);
    const request = this.travelRequest(id);
    return {
      id,
      otherUser: {
        ...this.db
          .prepare(
            "SELECT users.id, users.name, CASE WHEN coalesce(json_extract(users.preferences, '$.location'), 1) = 1 THEN users.city ELSE '' END AS city, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN profiles.avatar_url ELSE NULL END AS avatarUrl FROM users LEFT JOIN profiles ON profiles.user_id = users.id WHERE users.id = ?",
          )
          .get(otherId),
        ...conversationPresence(this.db, otherId),
      },
      trip: this.present(trip, user),
      ...this.messageStore.read(id, user.id, otherId, withRequest, before),
      request,
      approved: request?.status === 'accepted',
      canReply: this.canChat(trip, request?.status),
      isPublisher: thread.host_id === user.id,
    };
  }
  changeMessage(
    id: string,
    user: User,
    messageId: number,
    input: MessageAction,
  ) {
    const group = this.group(id, user);
    if (group) {
      if (group.readOnly)
        throw new ForbiddenException('This conversation is read-only.');
      return this.groupStore.change(id, user.id, messageId, input);
    }
    this.assertMutablePeerChat(id, user);
    if (this.quickies.has(id))
      return this.quickies.changeMessage(id, user, messageId, input);
    if (!this.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(id))
      return this.profiles.changeMessage(id, user, messageId, input);
    const thread = this.authorizeThread(id, user);
    if (input.action === 'react')
      assertUnblocked(this.db, thread.host_id, thread.traveler_id);
    return this.messageStore.change(id, user.id, messageId, input);
  }
  sendMessage(
    id: string,
    user: User,
    text: string,
    replyTo?: number,
    clientMessageId?: string,
  ) {
    this.assertMutablePeerChat(id, user);
    if (this.quickies.has(id))
      return this.quickies.send(id, user, text, replyTo, clientMessageId);
    if (!this.db.prepare('SELECT 1 FROM threads WHERE id = ?').get(id))
      return this.profiles.send(id, user, text, replyTo, clientMessageId);
    const thread = this.authorizeThread(id, user);
    assertUnblocked(this.db, thread.host_id, thread.traveler_id);
    if (
      !this.canChat(
        this.trips.get(thread.trip_id, user.id),
        this.travelRequest(id)?.status,
      )
    )
      throw new ConflictException(
        'The publisher must approve this request before chatting.',
      );
    this.messageStore.add(id, user.id, text, 'text', replyTo, clientMessageId);
    return { sent: true };
  }
  decide(id: string, user: User, input: DecisionDto) {
    if (
      input.status === 'declined' &&
      (!input.text || input.text.trim().length < 10)
    )
      throw new BadRequestException(
        'Please give a reason of at least 10 characters.',
      );
    const request = this.db
      .prepare('SELECT * FROM travel_requests WHERE id = ?')
      .get(id) as RequestRow | undefined;
    if (!request) throw new NotFoundException('Request not found.');
    const thread = this.authorizeThread(request.thread_id, user);
    if (thread.host_id !== user.id)
      throw new ForbiddenException(
        'Only the publisher can respond to travel requests.',
      );
    const nestedTransaction = this.db.isTransaction;
    this.db.exec(
      nestedTransaction ? 'SAVEPOINT earth_nested_write' : 'BEGIN IMMEDIATE',
    );
    try {
      const current = this.travelRequest(thread.id)!;
      if (current.status !== 'pending')
        throw new ConflictException('This request has already been answered.');
      const trip = this.trips.get(request.trip_id, user.id);
      if (input.status === 'accepted' && trip.startDate < dayAt(trip.location))
        throw new ConflictException('This trip has already started.');
      if (input.status === 'accepted') {
        assertPlanAvailable(
          this.db,
          request.user_id,
          trip.startDate,
          trip.endDate,
          trip.id,
        );
        assertWomenOnly(this.db, request.user_id, trip.womenOnly);
        assertUnblocked(this.db, thread.host_id, request.user_id);
        if (trip.spotsLeft < request.seats)
          throw new ConflictException(
            'There are no longer enough open places for this group.',
          );
        const traveler = this.db
          .prepare('SELECT name FROM users WHERE id = ?')
          .get(request.user_id) as { name: string };
        this.db
          .prepare(
            'INSERT INTO participants (trip_id, traveler_key, name, seats) VALUES (?, ?, ?, ?)',
          )
          .run(
            request.trip_id,
            digest(request.user_id),
            traveler.name,
            request.seats,
          );
      }
      this.db
        .prepare('UPDATE travel_requests SET status = ? WHERE id = ?')
        .run(input.status, id);
      this.addMessage(
        thread.id,
        user.id,
        input.text && isEncryptedMessage(input.text)
          ? input.text
          : `Travel request ${input.status}.${input.text ? ` ${input.text}` : ''}`,
        'decision',
      );
      this.db.exec(nestedTransaction ? 'RELEASE earth_nested_write' : 'COMMIT');
    } catch (error) {
      this.db.exec(
        nestedTransaction
          ? 'ROLLBACK TO earth_nested_write; RELEASE earth_nested_write'
          : 'ROLLBACK',
      );
      throw error;
    }
    return { threadId: thread.id };
  }
  changeQuickie(
    id: string,
    input: Parameters<QuickiesService['create']>[0],
    user: User,
  ) {
    return withScheduleWrite(this.db, () => {
      this.editablePlan('quickie', id, user);
      this.quickies.create(input, user, id);
      return this.quickies.detail(id, user, user.id);
    });
  }

  private planOwner(kind: PlanKind, id: string) {
    const plan = this.db
      .prepare(
        kind === 'trip'
          ? 'SELECT user_id AS host, cancellation FROM trips JOIN trip_owners ON trip_owners.trip_id = trips.id WHERE trips.id = ?'
          : 'SELECT publisher_id AS host, cancellation FROM quickies WHERE id = ?',
      )
      .get(id) as { host: string; cancellation: string | null } | undefined;
    if (!plan) throw new NotFoundException('Plan not found.');
    return plan;
  }

  featurePlans<Plan extends { id: string }>(
    kind: PlanKind,
    plans: Plan[],
    alreadyRanked = false,
  ) {
    const now = Date.now();
    const boosts = new Map(
      this.db
        .prepare(
          'SELECT plan_id, expires_at FROM plan_boosts WHERE kind = ? AND expires_at > ? AND plan_id IN (SELECT value FROM json_each(?)) ORDER BY expires_at DESC, rowid DESC',
        )
        .all(kind, now, JSON.stringify(plans.map((p) => p.id)))
        .map((row, rank) => [
          row.plan_id as string,
          { rank, expiresAt: row.expires_at as number },
        ]),
    );
    if (alreadyRanked)
      return plans.map((plan) => ({
        ...plan,
        boostedUntil: boosts.get(plan.id)?.expiresAt ?? null,
      }));
    const requests = new Map(
      this.db
        .prepare(
          kind === 'trip'
            ? 'SELECT trip_id AS id, count(*) AS total FROM travel_requests GROUP BY trip_id'
            : 'SELECT activity_id AS id, count(*) AS total FROM quickie_threads GROUP BY activity_id',
        )
        .all()
        .map((row) => [row.id as string, row.total as number]),
    );
    return [...plans]
      .sort(
        (a, b) =>
          (boosts.get(a.id)?.rank ?? boosts.size) -
            (boosts.get(b.id)?.rank ?? boosts.size) ||
          (requests.get(b.id) ?? 0) - (requests.get(a.id) ?? 0),
      )
      .map((plan) => ({
        ...plan,
        boostedUntil: boosts.get(plan.id)?.expiresAt ?? null,
      }));
  }

  planBoost(kind: PlanKind, id: string, user: User, activate = false) {
    const assertPublisher = () => {
      const { host, cancellation } = this.planOwner(kind, id);
      if (host !== user.id)
        throw new ForbiddenException('Only the publisher can boost this plan.');
      if (cancellation != null)
        throw new ConflictException('This plan was cancelled.');
    };
    const status = (now: number) => {
      const row = this.db
        .prepare(
          'SELECT expires_at FROM plan_boosts WHERE kind = ? AND plan_id = ? AND expires_at > ?',
        )
        .get(kind, id, now);
      return { boostedUntil: (row?.expires_at as number | undefined) ?? null };
    };
    if (!activate) {
      assertPublisher();
      return status(Date.now());
    }
    return withScheduleWrite(this.db, () => {
      assertPublisher();
      const now = Date.now();
      if (
        kind === 'trip' &&
        this.trips.get(id).startDate < dayAt(this.trips.get(id).location)
      )
        throw new ConflictException('This trip has already started.');
      if (kind === 'quickie') this.quickies.assertUpcoming(id);
      const current = status(now);
      if (current.boostedUntil !== null) return current;
      const credit = this.billing.consumeBoost(user.id, now);
      if (credit)
        this.db
          .prepare('INSERT INTO boost_redemptions VALUES(?,?,?,?)')
          .run(credit, kind, id, now + boostDurationMs);
      this.db.prepare('DELETE FROM plan_boosts WHERE expires_at <= ?').run(now);
      this.db
        .prepare('INSERT OR IGNORE INTO plan_boosts VALUES (?, ?, ?)')
        .run(kind, id, now + boostDurationMs);
      return status(now);
    });
  }

  private planRequests(kind: PlanKind, id: string) {
    return this.db
      .prepare(
        kind === 'trip'
          ? 'SELECT user_id AS userId, thread_id AS threadId, status FROM travel_requests WHERE trip_id = ?'
          : 'SELECT traveler_id AS userId, id AS threadId, status FROM quickie_threads WHERE activity_id = ?',
      )
      .all(id) as PlanRequest[];
  }

  private editablePlan(kind: PlanKind, id: string, user: User) {
    const { host, cancellation } = this.planOwner(kind, id);
    if (host !== user.id)
      throw new ForbiddenException('Only the publisher can change this plan.');
    if (cancellation != null)
      throw new ConflictException('This plan was cancelled.');
    const requests = this.planRequests(kind, id);
    if (requests.some(({ status }) => status === 'accepted'))
      throw new ConflictException('There are accepted requests for this plan.');
    return requests.filter(({ status }) => status === 'pending');
  }

  private departure(
    kind: PlanKind,
    id: string,
    user: User,
    action: 'remove' | 'leave',
    target?: string,
  ) {
    const { host } = this.planOwner(kind, id);
    if (action === 'remove' ? host !== user.id : host === user.id)
      throw new ForbiddenException(
        action === 'remove'
          ? 'Only the publisher can remove a traveler.'
          : 'The publisher cannot leave this plan.',
      );
    const request = this.planRequests(kind, id).find(
      ({ userId }) => userId === (action === 'leave' ? user.id : target),
    );
    if (request?.status !== 'accepted')
      throw new ConflictException(
        'This traveler is no longer part of the plan.',
      );
    const [activity] = groupActivities(this.db, { id });
    const members = activity ? groupMembers(this.db, activity) : [];
    return {
      request,
      recipient: action === 'leave' ? host : request.userId,
      members:
        members.includes(request.userId) && members.length > 1 ? members : [],
    };
  }

  planNoticeRecipients(
    kind: PlanKind,
    id: string,
    user: User,
    action: PlanAction,
    target?: string,
  ) {
    if (action === 'cancel') {
      this.editablePlan(kind, id, user);
      return { recipients: [], groupMembers: [] };
    }
    const { recipient, members } = this.departure(
      kind,
      id,
      user,
      action,
      target,
    );
    return {
      recipients: [recipient],
      groupMembers: action === 'leave' ? members : [],
    };
  }

  private planNotice(
    kind: PlanKind,
    threadId: string,
    sender: string,
    text: string,
  ) {
    if (kind === 'trip') this.addMessage(threadId, sender, text, 'decision');
    else this.quickies.recordPlanNotice(threadId, sender, text);
  }

  private closeRequest(
    kind: PlanKind,
    id: string,
    request: PlanRequest,
    status: 'left' | 'removed' | 'cancelled',
  ) {
    if (request.status === 'accepted') {
      if (kind === 'trip') this.trips.leave(id, request.userId);
      else
        this.db
          .prepare(
            'DELETE FROM quickie_members WHERE activity_id = ? AND user_id = ?',
          )
          .run(id, request.userId);
    }
    this.db
      .prepare(
        kind === 'trip'
          ? 'UPDATE travel_requests SET status = ? WHERE thread_id = ?'
          : 'UPDATE quickie_threads SET status = ? WHERE id = ?',
      )
      .run(status, request.threadId);
  }

  changePlanMembership(
    kind: PlanKind,
    id: string,
    user: User,
    action: PlanAction,
    input: PlanReasonDto,
    allowPlaintext: boolean,
    target?: string,
  ) {
    const validateNotice = (text: unknown): string => {
      if (
        typeof text !== 'string' ||
        text.trim().length < 10 ||
        text.length > 11000 ||
        (!isEncryptedMessage(text) && (!allowPlaintext || text.length > 2000))
      )
        throw new BadRequestException(
          'Enter a valid reason of at least 10 characters.',
        );
      return text;
    };
    return withScheduleWrite(this.db, () => {
      const text = validateNotice(input.text);
      if (action === 'cancel') {
        const requests = this.editablePlan(kind, id, user);
        this.db
          .prepare(
            kind === 'trip'
              ? 'UPDATE trips SET cancellation = ? WHERE id = ?'
              : 'UPDATE quickies SET cancellation = ? WHERE id = ?',
          )
          .run(text, id);
        for (const request of requests) {
          this.closeRequest(kind, id, request, 'cancelled');
          this.planNotice(kind, request.threadId, user.id, 'Plan cancelled.');
        }
      } else {
        const { request, members } = this.departure(
          kind,
          id,
          user,
          action,
          target,
        );
        if (action === 'leave' && members.length) {
          if (
            !input.group ||
            !input.group.keys ||
            typeof input.group.keys !== 'object'
          )
            throw new ConflictException('Group membership changed. Try again.');
          this.sendGroup(
            id,
            user,
            validateNotice(input.group.text),
            input.group.keys,
            undefined,
            undefined,
            allowPlaintext,
            'decision',
          );
        }
        if (members.length) {
          this.db
            .prepare(
              'INSERT INTO archived_group_chats SELECT ?, ?, coalesce(max(id), 0) FROM group_messages WHERE thread_id = ? ON CONFLICT(thread_id, user_id) DO NOTHING',
            )
            .run(id, request.userId, id);
        }
        this.closeRequest(
          kind,
          id,
          request,
          action === 'leave' ? 'left' : 'removed',
        );
        this.planNotice(kind, request.threadId, user.id, text);
      }
      return kind === 'trip'
        ? this.present(this.trips.get(id, user.id), user)
        : this.quickies.detail(id, user, user.id);
    });
  }

  blockPlanContact(user: User, peerId: string) {
    return withScheduleWrite(this.db, () => {
      const blocks = this.auth.block(user, peerId, true);
      this.profiles.magnet.dismiss(user.id, peerId);

      const options = { a: user.id, b: peerId };
      const pair =
        '((t.host_id = :a AND t.traveler_id = :b) OR (t.host_id = :b AND t.traveler_id = :a))';
      const trips = this.db
        .prepare(
          `SELECT r.trip_id AS planId, r.user_id AS userId, r.thread_id AS threadId, r.status
         FROM threads t JOIN travel_requests r ON r.thread_id = t.id JOIN trips p ON p.id = r.trip_id
         WHERE ${pair} AND r.status IN ('pending', 'accepted') AND json_extract(p.details, '$.groupSize') = 2
         AND coalesce(json_extract(p.details, '$.endDate'), json_extract(p.details, '$.startDate')) >= plan_day(json_extract(p.details,'$.location'))`,
        )
        .all(options) as (PlanRequest & { planId: string })[];
      const quickies = this.db
        .prepare(
          `SELECT t.activity_id AS planId, t.traveler_id AS userId, t.id AS threadId, t.status
         FROM quickie_threads t JOIN quickies p ON p.id = t.activity_id
         WHERE ${pair} AND t.status IN ('pending', 'accepted') AND coalesce(p.group_size, 2) <= 2
         AND activity_open(p.city,p.date,p.time)`,
        )
        .all(options) as (PlanRequest & { planId: string })[];
      for (const [kind, requests] of [
        ['trip', trips],
        ['quickie', quickies],
      ] as const) {
        for (const request of requests) {
          this.closeRequest(kind, request.planId, request, 'cancelled');
          this.planNotice(kind, request.threadId, user.id, 'Plan cancelled.');
        }
      }
      return blocks;
    });
  }

  private sharedTrips(user: User, otherId: string) {
    const rows = this.db
      .prepare(
        `SELECT trip.id FROM trips AS trip
         JOIN trip_owners AS owner ON owner.trip_id = trip.id
         WHERE trip.cancellation IS NULL
           AND coalesce(json_extract(trip.details,'$.endDate'),json_extract(trip.details,'$.startDate')) >= plan_day(json_extract(trip.details,'$.location'))
           AND (owner.user_id = :viewer OR EXISTS (
             SELECT 1 FROM participants WHERE trip_id = trip.id AND traveler_key = :viewerKey
           ))
           AND (owner.user_id = :peer OR EXISTS (
             SELECT 1 FROM participants WHERE trip_id = trip.id AND traveler_key = :peerKey
           ))`,
      )
      .all({
        viewer: user.id,
        viewerKey: digest(user.id),
        peer: otherId,
        peerKey: digest(otherId),
      }) as { id: string }[];
    return rows.map(({ id }) =>
      this.present(this.trips.get(id, user.id), user),
    );
  }

  plans(user: User) {
    const rows = this.db
      .prepare(
        'SELECT id FROM trips WHERE id IN (SELECT trip_id FROM trip_owners WHERE user_id = ?) OR id IN (SELECT trip_id FROM participants WHERE traveler_key = ?) ORDER BY created_at DESC',
      )
      .all(user.id, digest(user.id)) as { id: string }[];
    const trips = rows.map((row) =>
      this.present(this.trips.get(row.id, user.id), user),
    );
    const requests = this.db
      .prepare(
        `SELECT t.id FROM travel_requests AS r JOIN trips AS t ON t.id = r.trip_id
       WHERE r.user_id = ? AND r.status = 'pending' AND r.explicit_join = 1
         AND t.cancellation IS NULL
       ORDER BY r.rowid DESC`,
      )
      .all(user.id) as { id: string }[];
    return {
      requested: requests.map(({ id }) =>
        this.present(this.trips.get(id, user.id), user),
      ),
      published: trips.filter((trip) => trip.isOrganizer),
      joined: trips.filter((trip) => trip.joined && !trip.isOrganizer),
    };
  }
  leave(id: string, user: User) {
    return withScheduleWrite(this.db, () => {
      const trip = this.trips.leave(id, user.id);
      const thread = this.db
        .prepare('SELECT id FROM threads WHERE trip_id = ? AND traveler_id = ?')
        .get(id, user.id) as { id: string } | undefined;
      if (thread) {
        const updated = this.db
          .prepare(
            "UPDATE travel_requests SET status = 'left' WHERE thread_id = ? AND status = 'accepted'",
          )
          .run(thread.id);
        if (updated.changes)
          this.addMessage(
            thread.id,
            user.id,
            'Left the travel plan.',
            'decision',
          );
      }
      return this.present(trip, user);
    });
  }
  private present(trip: Trip, user: User | null) {
    const publisher = this.db
      .prepare(
        `SELECT users.id, users.name, CASE WHEN coalesce(json_extract(users.preferences, '$.location'), 1) = 1 THEN users.city ELSE '' END AS city, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN profiles.avatar_url ELSE NULL END AS avatarUrl,
        (SELECT avg(rating) FROM profile_reviews WHERE subject_id = users.id) AS averageRating,
        (SELECT count(*) FROM profile_reviews WHERE subject_id = users.id) AS reviewCount FROM trip_owners JOIN users ON users.id = trip_owners.user_id LEFT JOIN profiles ON profiles.user_id = users.id WHERE trip_id = ?`,
      )
      .get(trip.id) as
      | (User & {
          avatarUrl: string | null;
          averageRating: number | null;
          reviewCount: number;
        })
      | undefined;
    const count = (table: 'trip_likes' | 'trip_views') =>
      (
        this.db
          .prepare(`SELECT count(*) AS count FROM ${table} WHERE trip_id = ?`)
          .get(trip.id) as { count: number }
      ).count;
    const thread = user
      ? (this.db
          .prepare(
            'SELECT id FROM threads WHERE trip_id = ? AND traveler_id = ?',
          )
          .get(trip.id, user.id) as { id: string } | undefined)
      : undefined;
    return {
      ...trip,
      origin: trip.origin ?? '',
      photos: trip.photos ?? [],
      publisher: publisher ?? null,
      likes: count('trip_likes'),
      views: count('trip_views'),
      liked: Boolean(
        user &&
        this.db
          .prepare('SELECT 1 FROM trip_likes WHERE trip_id = ? AND user_id = ?')
          .get(trip.id, user.id),
      ),
      requestStatus: thread
        ? (this.travelRequest(thread.id)?.status ?? null)
        : null,
      threadId: thread?.id ?? null,
    };
  }
  private ensureThread(tripId: string, user: User): ThreadRow {
    this.trips.get(tripId);
    const owner = this.db
      .prepare('SELECT user_id FROM trip_owners WHERE trip_id = ?')
      .get(tripId) as { user_id: string } | undefined;
    if (!owner)
      throw new ConflictException(
        'Messaging is unavailable for trips published before accounts were introduced.',
      );
    assertUnblocked(this.db, user.id, owner.user_id);
    if (owner.user_id === user.id)
      throw new ConflictException('You are the publisher of this trip.');
    this.db
      .prepare('INSERT OR IGNORE INTO threads VALUES (?, ?, ?, ?)')
      .run(randomUUID(), tripId, user.id, owner.user_id);
    return this.db
      .prepare('SELECT * FROM threads WHERE trip_id = ? AND traveler_id = ?')
      .get(tripId, user.id) as ThreadRow;
  }
  private authorizeThread(id: string, user: User) {
    const thread = this.db
      .prepare('SELECT * FROM threads WHERE id = ?')
      .get(id) as ThreadRow | undefined;
    if (
      !thread ||
      (thread.host_id !== user.id && thread.traveler_id !== user.id)
    )
      throw new NotFoundException('Conversation not found.');
    return thread;
  }
  private canChat(trip: Trip, status: RequestRow['status'] | undefined) {
    return (
      !trip.cancelled &&
      (status === 'accepted' ||
        (trip.groupSize > 2 && (status === undefined || status === 'pending')))
    );
  }
  private travelRequest(threadId: string) {
    return this.db
      .prepare('SELECT * FROM travel_requests WHERE thread_id = ?')
      .get(threadId) as RequestRow | undefined;
  }
  private addMessage(
    threadId: string,
    userId: string,
    text: string,
    kind = 'text',
  ) {
    this.messageStore.add(threadId, userId, text, kind);
  }
}
