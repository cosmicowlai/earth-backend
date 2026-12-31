import 'reflect-metadata';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { seedDemoReports } from './report-fixtures';
import { withScheduleWrite } from '../community/plan-schedule';
import { PrivateVerifications } from '../community/private-verifications';
import { seedDemoAvatar } from './demo-photos';
import { seedQuickies } from './seed-quickies';
import { QuickiesService } from '../community/quickies.service';
import type { INestApplicationContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AuthService, digest, type User } from '../community/auth.service';
import { ProfilesService } from '../community/profiles.service';
import { CommunityService } from '../community/community.service';
import { TRIPS_DATABASE, TripsService } from '../trips/trips.service';
import {
  travelers,
  trips,
  demoPassword,
  joinedTravelers,
  travelerProfiles,
  completedDemoPlans,
  sampleHostReviews,
  sampleTravelerReviews,
} from './demo-data';

/** Additive and repeatable: existing accounts, trips, and interactions are never reset. */
export async function seedDemoData(
  app: INestApplicationContext,
  password = demoPassword,
) {
  const config = app.get(ConfigService);
  if (config.get('NODE_ENV') === 'production')
    throw new Error('Demo seeding is disabled in production.');
  const db = app.get<DatabaseSync>(TRIPS_DATABASE);
  const auth = app.get(AuthService);
  const community = app.get(CommunityService);
  const profiles = app.get(ProfilesService);
  const tripStore = app.get(TripsService);
  await seedQuickies(db, auth, app.get(QuickiesService), community, password);
  db.exec(
    'CREATE TABLE IF NOT EXISTS demo_seed_records (key TEXT PRIMARY KEY, entity_id TEXT NOT NULL)',
  );
  const record = (key: string) =>
    (
      db
        .prepare('SELECT entity_id FROM demo_seed_records WHERE key = ?')
        .get(key) as { entity_id: string } | undefined
    )?.entity_id;
  const remember = (key: string, id: string) =>
    db.prepare('INSERT INTO demo_seed_records VALUES (?, ?)').run(key, id);
  const users = new Map<string, User>();
  const tripIds = new Map<string, string>();
  let addedUsers = 0;
  let addedTrips = 0;
  let addedPhotos = 0;
  let addedMembers = 0;
  let addedHistoricalTrips = 0;
  let addedReviews = 0;
  for (const [index, person] of travelers.entries()) {
    const key = `user:${person.key}`;
    let id = record(key);
    if (!id) {
      const session = await auth.register({
        email: `${person.key}@demo.earth.test`,
        password,
        name: person.name,
        city: person.city,
      });
      id = session.user.id;
      remember(key, id);
      // Seed accounts have no active sessions until someone actually logs in.
      auth.revokeSeedSession(session.token);
      addedUsers++;
    }
    const user = db
      .prepare('SELECT id, name, city FROM users WHERE id = ?')
      .get(id) as User | undefined;
    if (!user)
      throw new Error(
        `The demo record for ${person.key} refers to a deleted account.`,
      );
    users.set(person.key, user);
    const demographicsKey = `profile-demographics:${person.key}`;
    if (!record(demographicsKey)) {
      db.prepare(
        `UPDATE users
         SET age_at_signup = coalesce(age_at_signup, ?),
             preferences = CASE
               WHEN coalesce(json_extract(preferences, '$.gender'), 'undisclosed') = 'undisclosed'
                 THEN json_set(preferences, '$.gender', ?)
               ELSE preferences
             END
         WHERE id = ? AND email = ?`,
      ).run(person.age, person.gender, id, `${person.key}@demo.earth.test`);
      remember(demographicsKey, id);
    }

    const lastSeenKey = `last-seen:${person.key}`;
    if (!record(lastSeenKey)) {
      const shareLastSeen = index % 2 === 0;
      const minutesAgo = person.key === 'sam' ? 24 * 60 : (index + 1) * 45;
      db.prepare(
        `UPDATE users SET
          preferences = json_insert(preferences, '$.lastSeen', json(?)),
          last_active_at = coalesce(last_active_at, ?)
        WHERE id = ?`,
      ).run(
        JSON.stringify(shareLastSeen),
        new Date(Date.now() - minutesAgo * 60 * 1000).toISOString(),
        id,
      );
      remember(lastSeenKey, id);
    }
    if (!db.prepare('SELECT 1 FROM profiles WHERE user_id = ?').get(id)) {
      profiles.update(id, user, {
        ...travelerProfiles[person.key],
        avatarUrl: null,
        coverUrl: null,
      });
    }
    if (!record(`profile-facts:${person.key}`)) {
      const languages: Record<string, string[]> = {
        maya: ['English', 'Mandarin'],
        aarav: ['English', 'Hindi'],
        sam: ['English', 'Spanish'],
        noor: ['English', 'Arabic'],
        noah: ['English', 'French'],
        iris: ['English', 'Dutch'],
        ethan: ['English', 'German'],
        lina: ['English', 'Portuguese'],
        simran: ['Punjabi', 'English'],
        harleen: ['Punjabi', 'English'],
      };
      db.prepare(
        'UPDATE profiles SET languages = ?, identity_verified = 1, demo_identity = 1 WHERE user_id = ?',
      ).run(
        JSON.stringify(languages[person.key] ?? ['English', 'Spanish']),
        id,
      );
      remember(`profile-facts:${person.key}`, id);
    }
    if (!db.prepare('SELECT 1 FROM user_locations WHERE user_id = ?').get(id))
      await community.saveLocation(user, person);
  }
  const date = (offset: number) => {
    const value = new Date();
    value.setUTCHours(0, 0, 0, 0);
    value.setUTCDate(value.getUTCDate() + offset);
    return value.toISOString().slice(0, 10);
  };
  for (const plan of trips) {
    const existing = record(`trip:${plan.key}`);
    if (existing) {
      tripIds.set(plan.key, existing);
      continue;
    }
    const host = users.get(plan.host)!;
    const photos: string[] = [];
    for (const [index, photo] of [plan.photo, plan.extraPhoto, plan.localPhoto]
      .filter((value): value is string => Boolean(value))
      .entries()) {
      const key = `photo:${plan.key}:${index}`;
      let url = record(key);
      if (!url) {
        const buffer = await readFile(
          resolve(
            __dirname,
            '../../images',
            photo === plan.localPhoto
              ? `demo/${photo}`
              : plan.key === 'bali'
                ? 'island-escape.jpg'
                : 'alpine-lake.jpg',
          ),
        );
        url = (await community.upload(host, { buffer })).url;
        remember(key, url);
        addedPhotos++;
      }
      photos.push(url);
    }
    const published = community.publish(
      {
        title: plan.title,
        origin: plan.origin,
        location: plan.location,
        organizer: host.name,
        photos,
        description: plan.description,
        startDate: date(plan.offset),
        endDate: date(plan.offset + plan.days - 1),
        budget: plan.budget,
        currency: plan.currency,
        groupSize: plan.groupSize,
        initialMembers: plan.initialMembers,
        style: plan.style,
        accommodation: plan.accommodation,
        itinerary: plan.itinerary,
        transport: plan.transport,
        meetingPoint:
          'A central public station or cafe; the group will agree on the exact spot in Messages.',
        languages: 'English; other languages welcome',
        included:
          'Estimated shared accommodation, planned local transport, and group activities.',
        excluded:
          'International flights, insurance, visas, and personal purchases. All costs are estimates.',
        requirements:
          'Demo plan for previewing Earth. Photos are illustrative. Discuss accessibility, pace, dietary needs, and arrangements before confirming.',
      },
      host,
    );
    remember(`trip:${plan.key}`, published.id);
    tripIds.set(plan.key, published.id);
    addedTrips++;
    process.stdout.write(`Added demo trip: ${plan.title}\n`);
  }
  const request = (
    key: string,
    plan: string,
    traveler: string,
    seats: number,
    text: string,
    status: 'pending' | 'accepted' | 'declined',
  ) => {
    if (record(`request:${key}`)) return;
    const user = users.get(traveler)!;
    const id = tripIds.get(plan)!;
    // Resume safely if a previous seed run stopped after creating the request.
    const old = db
      .prepare(
        'SELECT travel_requests.id, travel_requests.thread_id, travel_requests.status FROM travel_requests JOIN threads ON threads.id = thread_id WHERE threads.trip_id = ? AND traveler_id = ?',
      )
      .get(id, user.id) as
      { id: string; thread_id: string; status: string } | undefined;
    const threadId =
      old?.thread_id ?? community.request(id, user, { seats, text }).threadId;
    const row = db
      .prepare('SELECT id, status FROM travel_requests WHERE thread_id = ?')
      .get(threadId) as { id: string; status: string };
    if (status !== 'pending' && row.status === 'pending')
      community.decide(
        row.id,
        users.get(trips.find((trip) => trip.key === plan)!.host)!,
        {
          status,
          text:
            status === 'accepted'
              ? 'Lovely to meet you! Let’s sort out the little details here.'
              : 'Thanks for reaching out. This particular plan is not the right fit, but I hope you find a great crew.',
        },
      );
    remember(`request:${key}`, row.id);
  };
  for (const [plan, traveler, status, text] of [
    [
      'privacy-group',
      'sam',
      'pending',
      'Could I join the waterfront photo walk?',
    ],
    [
      'privacy-group',
      'mila',
      'accepted',
      'I would love to take photos of the piers.',
    ],
    [
      'privacy-group',
      'noah',
      'accepted',
      'I can bring a spare camera battery.',
    ],
    [
      'privacy-group',
      'iris',
      'declined',
      'Would there be room for me on the walk?',
    ],
    [
      'privacy-pair',
      'sam',
      'pending',
      'Is the sketchbook afternoon still open?',
    ],
    [
      'privacy-pair',
      'iris',
      'declined',
      'Would you have time for an afternoon sketch?',
    ],
    [
      'privacy-pair',
      'lina',
      'accepted',
      'I would love to sketch the waterfront with you.',
    ],
  ] as const) {
    request(`${plan}-${traveler}`, plan, traveler, 1, text, status);
  }
  if (!record('privacy-left:group')) {
    const traveler = users.get('lina')!;
    const activity = tripIds.get('privacy-group')!;
    request(
      'privacy-group-lina',
      'privacy-group',
      'lina',
      1,
      'I would like to join the photo walk.',
      'accepted',
    );
    if (tripStore.get(activity, traveler.id).joined)
      community.leave(activity, traveler);
    remember('privacy-left:group', activity);
  }

  const mila = users.get('mila')!;
  const noah = users.get('noah')!;
  if (!record('privacy-direct:waterfront')) {
    const existing = db
      .prepare(
        `
      SELECT id FROM direct_threads WHERE (sender_id = ? AND recipient_id = ?)
        OR (sender_id = ? AND recipient_id = ?)
    `,
      )
      .get(mila.id, noah.id, noah.id, mila.id);
    if (!existing && profiles.messageContact(noah.id, mila)?.privateChat) {
      const { threadId } = profiles.openPrivateChat(noah.id, mila);
      profiles.send(
        threadId,
        mila,
        'Hi Noah! Could you share the name of that camera shop you mentioned?',
      );
      remember('privacy-direct:waterfront', threadId);
    }
  }

  request(
    'sam-tokyo',
    'tokyo',
    'sam',
    1,
    'Hi Maya! I am also heading to Tokyo. I love slow neighborhood walks and would be happy to join. Is there room for one more?',
    'pending',
  );
  request(
    'noor-tokyo',
    'tokyo',
    'noor',
    1,
    'Your Tokyo plan sounds lovely. I would love to join for the full week and share the food adventures.',
    'accepted',
  );
  request(
    'maya-bali',
    'bali',
    'maya',
    1,
    'Hi Aarav, this slower week is exactly what I had in mind. I am happy to share the apartment and help plan a cooking class.',
    'accepted',
  );
  request(
    'maya-lisbon',
    'lisbon',
    'maya',
    1,
    'Hi Lina! I would love to see the city with your little group. The coastal day sounds especially good.',
    'pending',
  );
  request(
    'ethan-iceland',
    'iceland',
    'ethan',
    1,
    'Your flexible road trip sounds fantastic. I would like to join if our pace and dates match.',
    'declined',
  );
  for (const membership of joinedTravelers) {
    const key = `group-${membership.plan}-${membership.traveler}`;
    if (record(`request:${key}`)) continue;
    const id = tripIds.get(membership.plan)!;
    const traveler = users.get(membership.traveler)!;
    const existing = db
      .prepare(
        'SELECT id FROM travel_requests WHERE trip_id = ? AND user_id = ?',
      )
      .get(id, traveler.id) as { id: string } | undefined;
    // Preserve manual decisions and previously created conversations.
    if (existing) {
      remember(`request:${key}`, existing.id);
      continue;
    }
    const plan = tripStore.get(id);
    if (
      plan.startDate < new Date().toISOString().slice(0, 10) ||
      plan.spotsLeft < 2
    ) {
      process.stdout.write(
        `Skipped additional member for ${membership.plan}: trip started or fewer than two places remain.\n`,
      );
      continue;
    }
    request(
      key,
      membership.plan,
      membership.traveler,
      1,
      'Fictional preview request: I would love to join this trip and meet the group.',
      'accepted',
    );
    addedMembers++;
  }
  if (!record('message:lina-yosemite')) {
    const result = community.startThread(
      tripIds.get('yosemite')!,
      users.get('lina')!,
      'Hi Maya! Before I send a request, could you share more about the hiking pace? I am comfortable with easy trails.',
    );
    community.sendMessage(
      result.threadId,
      users.get('maya')!,
      'Absolutely. We are planning easy to moderate walks and will choose the route together. A cabin day is always an option.',
    );
    remember('message:lina-yosemite', result.threadId);
  }
  const quickies = app.get(QuickiesService);
  const maya = users.get('maya')!;
  const verification = app.get(PrivateVerifications);
  verification.seedApprovalMessage(maya.id, 'demo-verification:maya');
  const moderatorKey = 'verification-admin-account'; // Preserve the original demo account ID.
  let moderatorId = record(moderatorKey);
  if (!moderatorId) {
    const session = await auth.register({
      email: 'moderator@demo.earth.test',
      password,
      name: 'Earth Demo Moderator',
      city: 'San Francisco',
    });
    moderatorId = session.user.id;
    remember(moderatorKey, moderatorId);
    auth.revokeSeedSession(session.token);
  }
  for (const id of [maya.id, moderatorId]) {
    const key = `demo-moderator:${id}`;
    if (record(key)) continue;
    db.prepare(
      "UPDATE user_roles SET role = 'moderator' WHERE user_id = ?",
    ).run(id);
    remember(key, id);
  }
  db.prepare(
    "UPDATE users SET name = 'Earth Demo Moderator' WHERE id = ? AND name = 'Earth Demo Admin'",
  ).run(moderatorId);
  db.prepare(
    "UPDATE earth_auth_user SET name = 'Earth Demo Moderator' WHERE id = ? AND name = 'Earth Demo Admin'",
  ).run(moderatorId);
  for (const traveler of travelers.filter(({ key }) =>
    ['noor', 'iris', 'lina'].includes(key),
  )) {
    const key = `private-verification:${traveler.key}`;
    if (record(key) || !traveler.portrait) continue;
    const selfie = await sharp(
      resolve(__dirname, '../../images/demo', traveler.portrait),
    )
      .jpeg()
      .toBuffer();
    const applicant = users.get(traveler.key)!;
    const requestId = verification.enqueue(applicant.id, selfie);
    remember(key, requestId ?? applicant.id);
  }
  const quickiePhoto = tripStore.get(tripIds.get('privacy-group')!).photos?.[0];
  for (const [key, title, groupSize, cases] of [
    [
      'privacy-waterfront',
      'Waterfront coffee and cameras',
      5,
      [
        ['sam', 'pending'],
        ['mila', 'accepted'],
        ['noah', 'accepted'],
        ['iris', 'declined'],
      ],
    ],
    [
      'privacy-coffee',
      'Weekend coffee for two',
      undefined,
      [
        ['sam', 'pending'],
        ['lina', 'accepted'],
        ['iris', 'declined'],
      ],
    ],
  ] as const) {
    let id = record(`quickie:${key}`);
    if (!id) {
      id = quickies.create(
        {
          title,
          description:
            'Meet for coffee near the waterfront and talk about favorite photo spots.',
          city: maya.city,
          tags: ['Cafe Hopping'],
          groupSize,
          photos: quickiePhoto ? [quickiePhoto] : [],
        },
        maya,
      ).id;
      remember(`quickie:${key}`, id);
    }
    for (const [traveler, decision] of cases) {
      const requestKey = `privacy-quickie-request:${key}:${traveler}`;
      if (record(requestKey)) continue;
      const user = users.get(traveler)!;
      const current = quickies.detail(id, user, user.id);
      const threadId =
        current.threadId ??
        quickies.contact(id, user, 'Could I join you for coffee?').id;
      if (
        decision !== 'pending' &&
        (!current.requestStatus || current.requestStatus === 'pending')
      )
        quickies.decide(
          threadId,
          maya,
          decision,
          decision === 'declined'
            ? 'Thanks for asking! I can’t make this plan work for both of us.'
            : undefined,
        );
      remember(requestKey, threadId);
    }
  }

  for (const [index, person] of travelers.entries()) {
    const user = users.get(person.key)!;
    const plan = trips.find((candidate) => candidate.host !== person.key)!;
    const key = `preview-conversation:${person.key}`;
    if (!record(key)) {
      const thread = community.startThread(
        tripIds.get(plan.key)!,
        user,
        'Hi! What should I bring, and where will we meet the group?',
      );
      community.sendMessage(
        thread.threadId,
        users.get(plan.host)!,
        'Bring comfortable shoes and a light layer. We will meet at the central station café. Looking forward to it!',
      );
      remember(key, thread.threadId);
    }
    const activity = db
      .prepare(
        'SELECT id, publisher_id FROM quickies WHERE city = ? ORDER BY title LIMIT 1',
      )
      .get(person.city) as { id: string; publisher_id: string } | undefined;
    const quickieKey = `preview-quickie-conversation:${person.key}`;
    if (activity && !record(quickieKey)) {
      quickies.detail(activity.id, user, user.id);
      const thread = quickies.contact(
        activity.id,
        user,
        'Hi! I would love to come along. Is this suitable for someone joining on their own?',
      );
      const host = db
        .prepare('SELECT id, name, city FROM users WHERE id = ?')
        .get(activity.publisher_id) as User;
      const activityDetails = quickies.preview(activity.id);
      if (
        activityDetails.publisherType === 'individual' &&
        (activityDetails.groupSize ?? 0) > 2
      )
        quickies.send(
          thread.id,
          host,
          'Absolutely! Most of us are meeting for the first time. See you at the entrance.',
        );
      remember(quickieKey, thread.id);
    }
    const photoKey = `preview-profile-photos:${person.key}`;
    if (!record(photoKey)) {
      const photo = await community.upload(user, {
        buffer: await readFile(
          resolve(
            __dirname,
            '../../images',
            index % 2 ? 'island-escape.jpg' : 'alpine-lake.jpg',
          ),
        ),
      });
      db.prepare(
        'UPDATE profiles SET cover_url = coalesce(cover_url, ?) WHERE user_id = ?',
      ).run(photo.url, user.id);
      remember(photoKey, photo.url);
    }
    if (person.portrait)
      await seedDemoAvatar(
        db,
        community,
        user,
        person.portrait,
        record(photoKey),
      );
  }
  for (const [index, plan] of trips.entries()) {
    const id = tripIds.get(plan.key)!;
    const viewers = travelers
      .filter((person) => person.key !== plan.host)
      .slice(0, 3 + (index % 5));
    for (const person of viewers) {
      const user = users.get(person.key)!;
      if (!record(`view:${plan.key}:${person.key}`)) {
        community.detail(id, user, user.id);
        remember(`view:${plan.key}:${person.key}`, user.id);
      }
      if (!record(`like:${plan.key}:${person.key}`)) {
        if (
          !db
            .prepare(
              'SELECT 1 FROM trip_likes WHERE trip_id = ? AND user_id = ?',
            )
            .get(id, user.id)
        )
          community.like(id, user);
        remember(`like:${plan.key}:${person.key}`, user.id);
      }
    }
  }
  for (const [historyIndex, history] of completedDemoPlans.entries()) {
    const host = users.get(history.host)!;
    const historyKey = `history-trip:${history.key}`;
    let id = record(historyKey);
    if (!id) {
      const source = tripStore.get(tripIds.get(history.source)!);
      const plan = community.publish(
        {
          title: history.title,
          origin: host.city,
          location: source.location,
          organizer: host.name,
          description:
            'Fictional completed preview trip. A small group shared local walks, relaxed meals, and a few scenic detours.',
          itinerary:
            'Day 1: Meet the crew\nArrival, introductions, and a shared dinner.\nDay 2: The scenic route\nA relaxed day exploring together.\nDay 3: One last coffee\nBreakfast, goodbyes, and plans for the next adventure.',
          photos: source.photos ?? [],
          startDate: date(365),
          endDate: date(367),
          budget: source.budget,
          currency: source.currency,
          groupSize: history.members.length + 1,
          initialMembers: 1,
          style: source.style,
          accommodation: source.accommodation,
          transport: source.transport,
          meetingPoint: 'A central public station agreed by the demo group',
          languages: 'English',
          requirements:
            'Fictional historical trip for previewing completed plans, badges, and companion reviews.',
          included: 'Shared accommodation and agreed local transport',
          excluded: 'Travel to the meeting point and personal expenses',
        },
        host,
      );
      id = plan.id;
      remember(historyKey, id);
      addedHistoricalTrips++;
    }
    if (!record(`history-finished:${history.key}`)) {
      for (const key of history.members) {
        const member = users.get(key)!;
        const old = db
          .prepare(
            'SELECT id,thread_id,status FROM travel_requests WHERE trip_id=? AND user_id=?',
          )
          .get(id, member.id) as
          { id: string; thread_id: string; status: string } | undefined;
        const threadId =
          old?.thread_id ??
          community.request(id, member, {
            seats: 1,
            text: 'Fictional historical preview: happy to join the shared adventure.',
          }).threadId;
        const request = db
          .prepare('SELECT id,status FROM travel_requests WHERE thread_id=?')
          .get(threadId) as { id: string; status: string };
        if (request.status === 'pending')
          community.decide(request.id, host, { status: 'accepted' });
      }
      // Only these new, explicitly fictional historical fixtures move into the past.
      db.prepare(
        "UPDATE trips SET details=json_set(details,'$.startDate',?,'$.endDate',?) WHERE id=?",
      ).run(date(-history.daysAgo - 2), date(-history.daysAgo), id);
      remember(`history-finished:${history.key}`, id);
    }
    const party = [history.host, ...history.members].map((key) =>
      users.get(key)!,
    );
    const actualMember = (person: User) =>
      Boolean(
        db
          .prepare(
            'SELECT 1 FROM participants WHERE trip_id=? AND traveler_key=?',
          )
          .get(id, digest(person.id)),
      );
    for (const [authorIndex, author] of party.entries()) {
      for (const offset of [1, 2]) {
        const subject = party[(authorIndex + offset) % party.length]!;
        const key = `history-review:${history.key}:${author.id}:${subject.id}`;
        if (record(key) || !actualMember(author) || !actualMember(subject))
          continue;
        const existing = db
          .prepare(
            'SELECT id FROM profile_reviews WHERE author_id=? AND subject_id=? AND trip_id=?',
          )
          .get(author.id, subject.id, id) as { id: string } | undefined;
        if (existing) {
          remember(key, existing.id);
          continue;
        }
        const texts =
          subject.id === host.id ? sampleHostReviews : sampleTravelerReviews;
        profiles.review(subject.id, author, {
          tripId: id,
          rating: (historyIndex + authorIndex + offset) % 3 === 0 ? 4 : 5,
          text: `Sample review — ${texts[(historyIndex + authorIndex + offset) % texts.length]}`,
        });
        const review = db
          .prepare(
            'SELECT id FROM profile_reviews WHERE author_id=? AND subject_id=? AND trip_id=?',
          )
          .get(author.id, subject.id, id) as { id: string };
        remember(key, review.id);
        addedReviews++;
      }
    }
  }
  seedDemoReports(db);
  let addedPulls = 0;
  withScheduleWrite(db, () => {
    const findPair =
      db.prepare(`SELECT 1 FROM magnet_pulls WHERE a = ? AND b = ?
      UNION ALL SELECT 1 FROM direct_threads WHERE min(sender_id, recipient_id) = ? AND max(sender_id, recipient_id) = ?`);
    const enableMagnet =
      db.prepare(`UPDATE users SET preferences = json_set(preferences,
      '$.magnetMode', json(CASE WHEN json_type(preferences, '$.magnetMode') = 'false' THEN 'false' ELSE 'true' END),
      '$.magnetRelease', coalesce(json_extract(preferences, '$.magnetRelease'), 'never')) WHERE id = ?`);
    const addPull =
      db.prepare(`INSERT INTO magnet_pulls (id, a, b, appeared_at, sender_id, text, sent_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const now = Date.now();
    for (const [from, to, text] of [
      [
        'noor',
        'maya',
        'Hi! I know a quiet coffee spot near the waterfront. Would you like to check it out sometime?',
      ],
      [
        'iris',
        'maya',
        'Hello! I’m looking for someone to join a photo walk this weekend. Are you interested?',
      ],
      [
        'maya',
        'lina',
        'Hi! Would you like to swap favorite spots for a slow afternoon walk?',
      ],
      ['maya', 'mila', null],
      [
        'sam',
        'aarav',
        'Hey! Would you be up for coffee and a bookstore visit?',
      ],
    ] as const) {
      const key = `magnet-pull:${from}:${to}`;
      if (record(key)) continue;
      const sender = users.get(from)!;
      const recipient = users.get(to)!;
      const pair = [sender.id, recipient.id].sort();
      if (findPair.get(...pair, ...pair)) continue;
      for (const id of pair) enableMagnet.run(id);
      const id = randomUUID();
      const appeared = now - (addedPulls + 1) * 60_000;
      // These fictional encounters already happened. Keep real device coordinates out of the seed.
      addPull.run(
        id,
        ...pair,
        appeared,
        text ? sender.id : null,
        text,
        text ? new Date(appeared).toISOString() : null,
      );
      remember(key, id);
      addedPulls++;
    }
  });
  process.stdout.write(
    `\nDemo seed complete: ${addedUsers} travelers, ${addedTrips} trips, ${addedPhotos} photos, ${addedMembers} joined travelers, ${addedHistoricalTrips} completed demo trips, ${addedReviews} sample reviews, ${addedPulls} Magnet pulls added. Existing records were preserved.\n`,
  );
  if (password === demoPassword)
    process.stdout.write(
      `Database: ${resolve(config.get<string>('TRIPS_DATABASE_PATH') ?? 'data/trips.sqlite')}\nPreview login: maya@demo.earth.test or aarav@demo.earth.test\nModerators: maya@demo.earth.test and the demo moderator account\nPassword: ${demoPassword}\n`,
    );
}
