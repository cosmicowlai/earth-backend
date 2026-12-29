import { profileReportEvidence, queueReport } from './content-safety';
import { magnetAccess, magnetEnabled } from './paid-access';
import { withScheduleWrite } from './plan-schedule';
import type { Coordinates } from './recommendations';
import { Magnet } from './magnet';
import { shareGroup } from './activity-members';
import { isEncryptedMessage } from './message-encryption';
import { dayAt } from './calendar';
import { MessageStore, type MessageAction } from './message-store';
import {
  settings,
  assertUnblocked,
  conversationPresence,
  type SettingsDto,
} from './settings';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
  type OnModuleInit,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AuthService, digest, type User } from './auth.service';
import { TRIPS_DATABASE, TripsService } from '../trips/trips.service';
import { ProfileDto, ReviewDto } from './dto';
import { badgesForCompletedTrips } from './travel-badges';
import { interestGroups } from './interests';
import { uploadedPhotoUrl, verificationPhotoAvailable } from './photos';
import { verifyProfilePhoto } from './profile-photo-verification';
import { privateVerificationStatus } from './private-verifications';

type DirectThread = {
  id: string;
  sender_id: string;
  recipient_id: string;
  status: 'pending' | 'accepted' | 'declined';
  magnet: number;
};
type SavedProfile = {
  languages: string;
  identity_verified: number;
  demo_identity: number;
  bio: string;
  interests: string;
  avatar_url: string | null;
  verified_avatar_url: string | null;
  cover_url: string | null;
};

@Injectable()
export class ProfilesService implements OnModuleInit, OnModuleDestroy {
  private magnetCleanup?: ReturnType<typeof setInterval>;
  private readonly logger = new Logger(ProfilesService.name);
  readonly magnet: Magnet;
  private readonly messageStore: MessageStore;
  constructor(
    @Inject(TRIPS_DATABASE) private readonly db: DatabaseSync,
    @Inject(TripsService) private readonly trips: TripsService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS profiles (
      user_id TEXT PRIMARY KEY REFERENCES users(id), bio TEXT NOT NULL DEFAULT '', interests TEXT NOT NULL DEFAULT '[]', avatar_url TEXT, cover_url TEXT
    );
    CREATE TABLE IF NOT EXISTS profile_reviews (
      id TEXT PRIMARY KEY, author_id TEXT NOT NULL REFERENCES users(id), subject_id TEXT NOT NULL REFERENCES users(id), trip_id TEXT NOT NULL REFERENCES trips(id), rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5), text TEXT NOT NULL, created_at TEXT NOT NULL,
      UNIQUE(author_id, subject_id, trip_id)
    );
    CREATE INDEX IF NOT EXISTS profile_reviews_by_subject ON profile_reviews(subject_id);
    CREATE TABLE IF NOT EXISTS profile_reports (
      reporter_id TEXT NOT NULL REFERENCES users(id), subject_id TEXT NOT NULL REFERENCES users(id),
      reason TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(reporter_id, subject_id)
    );
    CREATE TABLE IF NOT EXISTS direct_threads (
      id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES users(id), recipient_id TEXT NOT NULL REFERENCES users(id), status TEXT NOT NULL DEFAULT 'pending', UNIQUE(sender_id, recipient_id)
    );
    CREATE TABLE IF NOT EXISTS direct_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL REFERENCES direct_threads(id), sender_id TEXT NOT NULL REFERENCES users(id), text TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'text', created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS direct_reads (thread_id TEXT NOT NULL REFERENCES direct_threads(id), user_id TEXT NOT NULL REFERENCES users(id), last_message INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(thread_id, user_id));
    CREATE UNIQUE INDEX IF NOT EXISTS direct_pair ON direct_threads(min(sender_id, recipient_id), max(sender_id, recipient_id));`);
    if (
      !db
        .prepare('PRAGMA table_info(direct_threads)')
        .all()
        .some(({ name }) => name === 'magnet')
    )
      db.exec(
        'ALTER TABLE direct_threads ADD COLUMN magnet INTEGER NOT NULL DEFAULT 0',
      );
    this.magnet = new Magnet(db);
    this.messageStore = new MessageStore(db, 'direct_messages', 'direct_reads');
    const columns = db.prepare('PRAGMA table_info(profiles)').all() as {
      name: string;
    }[];
    for (const [name, definition] of [
      ['languages', "TEXT NOT NULL DEFAULT '[]'"],
      ['identity_verified', 'INTEGER NOT NULL DEFAULT 0'],
      ['demo_identity', 'INTEGER NOT NULL DEFAULT 0'],
      ['verified_avatar_url', 'TEXT'],
      ['first_photo_verified_at', 'TEXT'],
    ]) {
      if (!columns.some((column) => column.name === name))
        db.exec(`ALTER TABLE profiles ADD COLUMN ${name} ${definition}`);
    }
  }
  report(id: string, reporter: User, reason: string) {
    if (id === reporter.id)
      throw new BadRequestException('You cannot report your own profile.');
    this.person(id);
    this.db
      .prepare(
        `INSERT INTO profile_reports (reporter_id, subject_id, reason, created_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(reporter_id, subject_id)
         DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at`,
      )
      .run(reporter.id, id, reason, new Date().toISOString());
    queueReport(
      this.db,
      'profiles',
      id,
      id,
      reporter.id,
      reason,
      profileReportEvidence(this.db, id),
    );
    this.magnet.dismiss(reporter.id, id);
    return { ok: true };
  }
  profile(id: string, viewer: User | null) {
    const person = this.person(id);
    const preferences = settings(this.db, id);
    const activity = this.db
      .prepare(
        'SELECT last_active_at, age_at_signup, joined_at FROM users WHERE id = ?',
      )
      .get(id) as {
      last_active_at: string | null;
      age_at_signup: number | null;
      joined_at: string | null;
    };
    const isBlocked =
      !!viewer &&
      !!this.db
        .prepare(
          'SELECT 1 FROM account_blocks WHERE user_id = ? AND blocked_id = ?',
        )
        .get(viewer.id, id);
    const saved = this.db
      .prepare('SELECT * FROM profiles WHERE user_id = ?')
      .get(id) as SavedProfile | undefined;
    const completed = this.completed(id);
    const reviews = this.reviews(id).reviews;
    const stats = this.db
      .prepare(
        'SELECT count(*) AS count, avg(rating) AS average FROM profile_reviews WHERE subject_id = ?',
      )
      .get(id) as { count: number; average: number | null };
    const eligible =
      viewer && viewer.id !== id
        ? completed.filter(
            (trip) =>
              this.wasParticipant(trip.id, viewer.id) &&
              !this.db
                .prepare(
                  'SELECT 1 FROM profile_reviews WHERE author_id = ? AND subject_id = ? AND trip_id = ?',
                )
                .get(viewer.id, id, trip.id),
          )
        : [];
    const canSeeAvatar = viewer?.id === id || preferences.profilePicture;
    const privateStatus = privateVerificationStatus(this.db, id);
    return {
      ...person,
      city:
        viewer?.id === id
          ? (
              this.db
                .prepare('SELECT city FROM users WHERE id = ?')
                .get(id) as { city: string }
            ).city
          : person.city,
      age: viewer?.id === id ? activity.age_at_signup : null,
      joinedAt: activity.joined_at,
      gender:
        preferences.gender === 'woman' ||
        preferences.gender === 'man' ||
        preferences.gender === 'other'
          ? preferences.gender
          : null,
      isBlocked,
      active:
        !!viewer &&
        preferences.active &&
        !!activity.last_active_at &&
        Date.now() - Date.parse(activity.last_active_at) < 60000,
      lastSeen: viewer && preferences.lastSeen ? activity.last_active_at : null,
      bio: saved?.bio ?? '',
      languages: JSON.parse(saved?.languages ?? '[]') as string[],
      identityVerified: !!saved?.identity_verified,
      demoIdentity: !!saved?.demo_identity,
      privateVerified: privateStatus === 'accepted',
      privateVerificationStatus: viewer?.id === id ? privateStatus : null,
      interests: JSON.parse(saved?.interests ?? '[]') as string[],
      avatarUrl: canSeeAvatar ? (saved?.avatar_url ?? null) : null,
      avatarVerified:
        canSeeAvatar &&
        !!saved?.avatar_url &&
        saved.verified_avatar_url === saved.avatar_url &&
        verificationPhotoAvailable(this.db, saved.avatar_url),
      coverUrl: saved?.cover_url ?? null,
      isSelf: viewer?.id === id,
      completedCount: completed.length,
      badges: badgesForCompletedTrips(completed.length),
      completedTrips: completed.slice(0, 5),
      reviews,
      reviewCount: stats.count,
      averageRating: stats.average,
      eligibleReviewTrips: eligible,
      interestGroups,
      messageContact: viewer ? this.messageContact(id, viewer) : null,
    };
  }
  completedPage(id: string, offset = 0, limit = 5) {
    this.person(id);
    const trips = this.completed(id, limit + 1, offset);
    return {
      trips: trips.slice(0, limit),
      nextOffset: trips.length > limit ? offset + limit : null,
    };
  }
  reviews(id: string, offset = 0, limit = 5) {
    this.person(id);
    const rows = this.db
      .prepare(
        `SELECT profile_reviews.id, author_id AS authorId,
      users.name AS authorName, users.joined_at AS authorJoinedAt,
      profiles.avatar_url AS authorPhoto, rating, text,
      profile_reviews.created_at AS createdAt, trip_id AS tripId,
      json_extract(trips.details, '$.title') AS tripTitle
      FROM profile_reviews JOIN users ON users.id = author_id
      LEFT JOIN profiles ON profiles.user_id = author_id
      JOIN trips ON trips.id = trip_id WHERE subject_id = ?
      ORDER BY profile_reviews.created_at DESC, profile_reviews.id DESC LIMIT ? OFFSET ?`,
      )
      .all(id, limit + 1, offset);
    return {
      reviews: rows.slice(0, limit),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }
  update(id: string, user: User, input: ProfileDto) {
    if (id !== user.id)
      throw new ForbiddenException('You can only edit your own profile.');
    for (const url of [input.avatarUrl, input.coverUrl]) {
      if (
        url &&
        !this.db
          .prepare('SELECT id FROM photos WHERE id = ? AND user_id = ?')
          .get(url.split('/').at(-1)!, user.id)
      )
        throw new BadRequestException(
          'Use photos uploaded by your own account.',
        );
    }
    const languages = input.languages ? JSON.stringify(input.languages) : null;
    this.db
      .prepare(
        `INSERT INTO profiles (user_id, bio, interests, avatar_url, cover_url, languages)
         VALUES (?, ?, ?, ?, ?, coalesce(?, '[]'))
         ON CONFLICT(user_id) DO UPDATE SET
           bio = excluded.bio,
           interests = excluded.interests,
           languages = coalesce(?, profiles.languages),
           verified_avatar_url = CASE WHEN profiles.avatar_url IS excluded.avatar_url THEN profiles.verified_avatar_url ELSE NULL END,
           avatar_url = excluded.avatar_url,
           cover_url = excluded.cover_url`,
      )
      .run(
        id,
        input.bio,
        JSON.stringify(input.interests),
        input.avatarUrl ?? null,
        input.coverUrl ?? null,
        languages,
        languages,
      );
    return this.profile(id, user);
  }
  async verifyPhoto(id: string, user: User, selfie?: Buffer) {
    if (id !== user.id)
      throw new ForbiddenException('You can only verify your own profile.');
    const saved = this.db
      .prepare('SELECT avatar_url FROM profiles WHERE user_id = ?')
      .get(id) as Pick<SavedProfile, 'avatar_url'> | undefined;
    const avatar = saved?.avatar_url;
    if (!avatar || !uploadedPhotoUrl.test(avatar))
      throw new BadRequestException('Add a profile photo before verifying.');
    const photo = this.db
      .prepare('SELECT data FROM photos WHERE id = ? AND user_id = ?')
      .get(avatar.split('/').at(-1)!, id) as { data: Uint8Array } | undefined;
    if (!photo || !verificationPhotoAvailable(this.db, avatar))
      throw new BadRequestException(
        'Use an approved profile photo before verifying.',
      );
    if (!selfie?.length)
      throw new BadRequestException(
        'Take a selfie to verify your profile photo.',
      );

    if (!selfie.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
      throw new BadRequestException(
        'The selfie could not be read. Retake your photo.',
      );

    await verifyProfilePhoto(photo.data, selfie);
    if (
      !verificationPhotoAvailable(this.db, avatar) ||
      !this.db
        .prepare(
          'UPDATE profiles SET verified_avatar_url = avatar_url, first_photo_verified_at = COALESCE(first_photo_verified_at, ?) WHERE user_id = ? AND avatar_url = ?',
        )
        .run(new Date().toISOString(), id, avatar).changes
    )
      throw new ConflictException(
        'Your profile photo changed. Open verification and try again.',
      );
    return { avatarUrl: avatar, avatarVerified: true };
  }
  review(id: string, user: User, input: ReviewDto) {
    this.person(id);
    if (id === user.id)
      throw new ForbiddenException('You cannot review yourself.');
    if (
      !this.wasParticipant(input.tripId, user.id) ||
      !this.wasParticipant(input.tripId, id)
    )
      throw new ForbiddenException(
        'Reviews are available only after a shared completed trip.',
      );
    const trip = this.trips.get(input.tripId);
    if (!trip.endDate || trip.endDate >= dayAt(trip.location))
      throw new ConflictException(
        'You can leave a review after the trip has ended.',
      );
    if (
      this.db
        .prepare(
          'SELECT 1 FROM profile_reviews WHERE author_id = ? AND subject_id = ? AND trip_id = ?',
        )
        .get(user.id, id, input.tripId)
    )
      throw new ConflictException(
        'You have already reviewed this traveler for this trip.',
      );
    this.db
      .prepare('INSERT INTO profile_reviews VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(
        randomUUID(),
        user.id,
        id,
        input.tripId,
        input.rating,
        input.text,
        new Date().toISOString(),
      );
    return this.profile(id, user);
  }
  messageContact(id: string, user: User) {
    if (
      id === user.id ||
      this.db
        .prepare(
          `
      SELECT 1 FROM account_blocks WHERE (user_id = ? AND blocked_id = ?) OR (user_id = ? AND blocked_id = ?)
    `,
        )
        .get(user.id, id, id, user.id)
    )
      return null;
    const tables = this.db
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('threads', 'travel_requests', 'quickie_threads')",
      )
      .get() as { n: number };
    if (tables.n !== 3) return null;

    const thread = this.db
      .prepare(
        `
      SELECT t.id, r.status
      FROM threads t LEFT JOIN travel_requests r ON r.thread_id = t.id
      WHERE (t.traveler_id = :viewer AND t.host_id = :profile)
         OR (t.traveler_id = :profile AND t.host_id = :viewer AND r.status = 'accepted')
      UNION ALL
      SELECT id, status FROM quickie_threads
      WHERE (traveler_id = :viewer AND host_id = :profile)
         OR (traveler_id = :profile AND host_id = :viewer AND status = 'accepted')
      ORDER BY status
    `,
      )
      .all({ viewer: user.id, profile: id }) as {
      id: string;
      status: string | null;
    }[];
    const direct = this.findDirect(user.id, id);
    if (direct?.magnet && direct.status === 'accepted')
      return { threadId: direct.id };
    const approved = thread.find(({ status }) => status === 'accepted');
    if (approved) return { threadId: approved.id };
    if (shareGroup(this.db, user.id, id)) return { privateChat: true };
    const pending = thread.find(
      ({ status }) => status === 'pending' || status === null,
    );
    if (pending) return { threadId: pending.id };

    const activity = this.db
      .prepare(
        `
      SELECT trips.id, 'trip' AS kind, json_extract(details, '$.womenOnly') AS womenOnly
      FROM trips JOIN trip_owners ON trip_owners.trip_id = trips.id
      WHERE trip_owners.user_id = :profile AND trips.cancellation IS NULL AND json_extract(details, '$.startDate') >= plan_day(json_extract(details,'$.location'))
        AND NOT EXISTS (SELECT 1 FROM threads WHERE trip_id = trips.id AND traveler_id = :viewer)
      UNION ALL
      SELECT id, 'quickie', women_only FROM quickies
      WHERE publisher_id = :profile AND cancellation IS NULL AND activity_open(city,date,time)
        AND NOT EXISTS (SELECT 1 FROM quickie_threads WHERE activity_id = quickies.id AND traveler_id = :viewer)
    `,
      )
      .all({
        viewer: user.id,
        profile: id,
      }) as {
      id: string;
      kind: 'trip' | 'quickie';
      womenOnly: number | null;
    }[];
    const eligible = activity.find(
      ({ womenOnly }) =>
        !womenOnly || settings(this.db, user.id).gender === 'woman',
    );
    return eligible ? { activityId: eligible.id, kind: eligible.kind } : null;
  }

  openPrivateChat(id: string, user: User) {
    assertUnblocked(this.db, user.id, id);
    this.db.exec('SAVEPOINT open_group_private_chat');
    try {
      if (id === user.id || !shareGroup(this.db, user.id, id))
        throw new ForbiddenException(
          'You must share an approved group to start a private chat.',
        );
      const existing = this.findDirect(user.id, id);
      const threadId = existing?.id ?? randomUUID();
      if (existing)
        this.db
          .prepare("UPDATE direct_threads SET status = 'accepted' WHERE id = ?")
          .run(threadId);
      else
        this.db
          .prepare(
            "INSERT INTO direct_threads (id, sender_id, recipient_id, status) VALUES (?, ?, ?, 'accepted')",
          )
          .run(threadId, user.id, id);
      this.db.exec('RELEASE open_group_private_chat');
      return { threadId };
    } catch (error) {
      this.db.exec(
        'ROLLBACK TO open_group_private_chat; RELEASE open_group_private_chat',
      );
      throw error;
    }
  }
  chatVerification(id: string) {
    const photo = this.db
      .prepare(
        `SELECT avatar_url FROM profiles JOIN users ON users.id = profiles.user_id
         WHERE user_id = ? AND coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1
           AND verified_avatar_url = avatar_url`,
      )
      .get(id) as { avatar_url: string } | undefined;
    return {
      avatarVerified:
        !!photo && verificationPhotoAvailable(this.db, photo.avatar_url),
      privateVerified: privateVerificationStatus(this.db, id) === 'accepted',
    };
  }

  inbox(user: User, peerId?: string) {
    const threads = this.db
      .prepare(
        'SELECT * FROM direct_threads WHERE (sender_id = ? AND (? IS NULL OR recipient_id = ?)) OR (recipient_id = ? AND (? IS NULL OR sender_id = ?))',
      )
      .all(
        user.id,
        peerId ?? null,
        peerId ?? null,
        user.id,
        peerId ?? null,
        peerId ?? null,
      ) as DirectThread[];
    return threads.map((thread) => {
      const other = this.person(
        thread.sender_id === user.id ? thread.recipient_id : thread.sender_id,
      );
      const approved =
        thread.status === 'accepted' &&
        (thread.magnet === 1 || shareGroup(this.db, user.id, other.id));
      return {
        id: thread.id,
        tripId: null,
        tripTitle:
          thread.status === 'pending'
            ? 'Message request'
            : 'Traveler conversation',
        location: other.city,
        otherName: other.name,
        otherAvatarUrl: other.avatarUrl,
        otherPresence: conversationPresence(this.db, other.id),
        otherUserId: other.id,
        ...this.messageStore.summary(thread.id, user.id),
        approved,
        isPublisher: false,
        messageRequest: approved
          ? undefined
          : {
              id: thread.id,
              status: thread.status,
              isRecipient: thread.recipient_id === user.id,
            },
      };
    });
  }
  conversation(id: string, user: User, before?: number) {
    const thread = this.authorize(id, user);
    const otherId =
      thread.sender_id === user.id ? thread.recipient_id : thread.sender_id;
    const approved =
      thread.status === 'accepted' &&
      (thread.magnet === 1 || shareGroup(this.db, user.id, otherId));
    return {
      id,
      trip: null,
      otherUser: {
        ...this.person(otherId),
        ...conversationPresence(this.db, otherId),
      },
      ...this.messageStore.read(id, user.id, otherId, false, before),
      approved,
      isPublisher: false,
      messageRequest: approved
        ? undefined
        : {
            id,
            status: thread.status,
            isRecipient: thread.recipient_id === user.id,
          },
    };
  }
  changeMessage(
    id: string,
    user: User,
    messageId: number,
    input: MessageAction,
  ) {
    const thread = this.authorize(id, user);
    if (input.action === 'react')
      assertUnblocked(this.db, thread.sender_id, thread.recipient_id);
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
    assertUnblocked(this.db, thread.sender_id, thread.recipient_id);
    if (
      thread.status !== 'accepted' ||
      (!thread.magnet &&
        !shareGroup(this.db, thread.sender_id, thread.recipient_id))
    )
      throw new ConflictException(
        'This message request must be accepted before chatting.',
      );
    this.messageStore.add(id, user.id, text, 'text', replyTo, clientMessageId);
    return { sent: true };
  }
  respond(
    id: string,
    user: User,
    status: 'accepted' | 'declined',
    text?: string,
  ) {
    if (status === 'declined' && (!text || text.trim().length < 10))
      throw new BadRequestException(
        'Please give a reason of at least 10 characters.',
      );
    const thread = this.authorize(id, user);
    if (thread.recipient_id !== user.id)
      throw new ForbiddenException(
        'Only the recipient can respond to this message request.',
      );
    if (status === 'accepted') {
      assertUnblocked(this.db, thread.sender_id, thread.recipient_id);
      if (!shareGroup(this.db, thread.sender_id, thread.recipient_id))
        throw new ForbiddenException(
          'You must share an approved group to start a private chat.',
        );
    }
    if (thread.status !== 'pending')
      throw new ConflictException('This request has already been answered.');
    this.db
      .prepare('UPDATE direct_threads SET status = ? WHERE id = ?')
      .run(status, id);
    this.addDirect(
      id,
      user.id,
      text && isEncryptedMessage(text)
        ? text
        : `Message request ${status}.${text?.trim() ? ` ${text.trim()}` : ''}`,
      'decision',
    );
    return { threadId: id };
  }
  onModuleInit() {
    this.magnet.purgeStaleLocations();
    this.magnetCleanup = setInterval(() => {
      try {
        this.magnet.purgeStaleLocations();
      } catch (error) {
        this.logger.error('Could not expire stale Magnet locations.', error);
      }
    }, 60_000);
    this.magnetCleanup.unref();
  }

  onModuleDestroy() {
    clearInterval(this.magnetCleanup);
  }

  updateSettings(user: User, input: SettingsDto) {
    if (input.magnetMode === true && !magnetEnabled())
      throw new ForbiddenException('Magnet is currently unavailable.');
    if (input.magnetMode === true && !magnetAccess(this.db, user.id))
      throw new HttpException('Purchase Magnet mode to continue.', 402);
    return withScheduleWrite(this.db, () => {
      if (input.magnetMode !== false) this.magnet.refresh(user.id);
      const result = this.auth.saveSettings(user, input);
      if (input.magnetMode === false || input.location === false)
        this.magnet.reset(user.id);
      else this.magnet.refresh(user.id);
      return result;
    });
  }

  updateMagnetLocation(user: User, point: Coordinates) {
    withScheduleWrite(this.db, () => this.magnet.refresh(user.id, point));
  }

  respondToPull(id: string, user: User, status: 'accepted' | 'declined') {
    return this.magnet.decide(id, user.id, status, (pull, recipient) => {
      const sender = pull.sender_id!;
      const existing = this.findDirect(sender, recipient);
      const threadId = existing?.id ?? pull.id;
      if (existing) {
        this.db
          .prepare(
            "UPDATE direct_threads SET status = 'accepted', magnet = 1 WHERE id = ?",
          )
          .run(threadId);
      } else {
        this.db
          .prepare(
            "INSERT INTO direct_threads (id, sender_id, recipient_id, status, magnet) VALUES (?, ?, ?, 'accepted', 1)",
          )
          .run(threadId, sender, recipient);
      }
      this.db
        .prepare(
          "INSERT INTO direct_messages (thread_id, sender_id, text, kind, created_at) VALUES (?, ?, ?, 'request', ?)",
        )
        .run(threadId, sender, pull.text, pull.sent_at);
      this.addDirect(
        threadId,
        recipient,
        'Message request accepted.',
        'decision',
      );
      return threadId;
    });
  }

  private person(id: string): User & { avatarUrl: string | null } {
    const person = this.db
      .prepare(
        "SELECT users.id, users.name, CASE WHEN coalesce(json_extract(users.preferences, '$.location'), 1) = 1 THEN users.city ELSE '' END AS city, users.publisher_type AS publisherType, CASE WHEN coalesce(json_extract(users.preferences, '$.profilePicture'), 1) = 1 THEN profiles.avatar_url ELSE NULL END AS avatarUrl FROM users LEFT JOIN profiles ON profiles.user_id = users.id WHERE users.id = ?",
      )
      .get(id) as (User & { avatarUrl: string | null }) | undefined;
    if (!person) throw new NotFoundException('Traveler not found.');
    return person;
  }
  private completed(id: string, limit = -1, offset = 0) {
    const rows = this.db
      .prepare(
        "SELECT trips.id FROM trips WHERE cancellation IS NULL AND json_extract(details, '$.endDate') < plan_day(json_extract(details,'$.location')) AND (id IN (SELECT trip_id FROM trip_owners WHERE user_id = ?) OR id IN (SELECT trip_id FROM participants WHERE traveler_key = ?)) ORDER BY json_extract(details, '$.endDate') DESC, trips.id DESC LIMIT ? OFFSET ?",
      )
      .all(id, digest(id), limit, offset) as {
      id: string;
    }[];
    return rows.map((row) => {
      const trip = this.trips.get(row.id);
      return {
        id: trip.id,
        title: trip.title,
        location: trip.location,
        endDate: trip.endDate,
        photo: trip.photos?.[0] ?? null,
      };
    });
  }
  private wasParticipant(tripId: string, userId: string) {
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM participants WHERE trip_id = ? AND traveler_key = ?',
        )
        .get(tripId, digest(userId)) ||
      this.db
        .prepare('SELECT 1 FROM trip_owners WHERE trip_id = ? AND user_id = ?')
        .get(tripId, userId),
    );
  }
  private findDirect(a: string, b: string) {
    return this.db
      .prepare(
        'SELECT * FROM direct_threads WHERE (sender_id = ? AND recipient_id = ?) OR (sender_id = ? AND recipient_id = ?)',
      )
      .get(a, b, b, a) as DirectThread | undefined;
  }
  private authorize(id: string, user: User) {
    const thread = this.db
      .prepare('SELECT * FROM direct_threads WHERE id = ?')
      .get(id) as DirectThread | undefined;
    if (
      !thread ||
      (thread.sender_id !== user.id && thread.recipient_id !== user.id)
    )
      throw new NotFoundException('Conversation not found.');
    return thread;
  }
  private addDirect(id: string, userId: string, text: string, kind = 'text') {
    this.messageStore.add(id, userId, text, kind);
  }
}
