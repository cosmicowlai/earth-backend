import { demoPassword } from './demo-data';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { AuthService, type User } from '../community/auth.service';
import type { CommunityService } from '../community/community.service';
import { demoPhoto, seedDemoAvatar } from './demo-photos';
import { QuickiesService } from '../community/quickies.service';

export async function seedQuickies(
  db: DatabaseSync,
  auth: AuthService,
  quickies: QuickiesService,
  community: CommunityService,
  password = demoPassword,
) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS demo_seed_records (key TEXT PRIMARY KEY, entity_id TEXT NOT NULL)',
  );
  const cities = [
    'San Francisco',
    'Bengaluru',
    'Mumbai',
    'Delhi',
    'Hyderabad',
    'London',
    'New York',
    'Lisbon',
    'Amritsar',
  ];
  for (const row of db
    .prepare(
      "SELECT DISTINCT city FROM users WHERE trim(city) != '' AND city NOT IN ('All', 'Other') AND email NOT LIKE '%@demo.earth.test' ORDER BY city",
    )
    .all() as { city: string }[]) {
    if (!cities.some((city) => city.toLowerCase() === row.city.toLowerCase()))
      cities.push(row.city);
  }
  const activities = [
    {
      title: 'Slow Sunday coffee club',
      type: 'Cafe Hopping',
      time: '10:00',
      price: 'Pay for what you order',
      business: true,
      description:
        'Meet at the corner café for a relaxed coffee, a pastry, and a few new faces. We’ll explore two nearby coffee spots on foot.',
    },
    {
      title: 'Sketch, stroll & a little inspiration',
      type: 'Art',
      time: '15:00',
      price: 'Free',
      business: false,
      description:
        'Bring a sketchbook for an easy afternoon of drawing around the arts district. All skill levels welcome; we’ll finish with a café stop.',
    },
    {
      title: 'An evening of acoustic sounds',
      type: 'Music',
      time: '19:00',
      price: 'Free entry',
      business: true,
      description:
        'Settle in for an intimate acoustic set by local musicians. Meet at the venue entrance and enjoy a relaxed evening together.',
    },
    {
      title: 'Big screen, small crew',
      type: 'Movies',
      time: '18:30',
      business: false,
      description:
        'A movie night with a few fellow film lovers. We’ll choose the film in chat, meet in the cinema lobby, and grab a bite afterward. Tickets bought individually.',
    },
    {
      title: 'A friendly game before sunset',
      type: 'Sports',
      time: '17:00',
      price: 'Free',
      business: false,
      description:
        'Join a casual badminton session at the community courts. Beginners are welcome. Bring water and your racket if you have one.',
    },
    {
      title: 'Friday rooftop social',
      type: 'Party',
      time: '20:00',
      price: 'Cover charge at the venue',
      business: true,
      description:
        'Good music, skyline views, and a relaxed rooftop gathering. Message for the venue details and come meet a few new people.',
    },
    {
      title: 'A weekend of books & good company',
      type: 'Others',
      price: 'Free',
      business: false,
      description:
        'Bring a book you’ve enjoyed to a small book swap at the neighborhood park. Browse, trade recommendations, and stay for a leisurely chat.',
    },
  ];
  const photoFiles = [
    'coffee',
    'sketching',
    'acoustic',
    'cinema',
    'badminton',
    'rooftop',
    'book-swap',
  ];
  let added = 0;
  let refreshed = 0;
  for (const [cityIndex, city] of cities.entries()) {
    const cityKey = createHash('sha256')
      .update(city.toLowerCase())
      .digest('hex')
      .slice(0, 16);
    for (const [index, activity] of activities.entries()) {
      const key = `quickie:${city}:${index}`;
      const date = new Date();
      date.setUTCDate(date.getUTCDate() + index + 2);
      const activityDate =
        index === activities.length - 1
          ? undefined
          : date.toISOString().slice(0, 10);
      const groupSize = [4, 6, 12, 4, 8, 16, null][index] ?? undefined;
      const existing = db
        .prepare(
          'SELECT q.id, q.photos, u.id AS publisher_id, u.name, u.city FROM demo_seed_records d JOIN quickies q ON q.id = d.entity_id JOIN users u ON u.id = q.publisher_id WHERE d.key = ?',
        )
        .get(key) as
        | {
            id: string;
            photos: string;
            publisher_id: string;
            name: string;
            city: string;
          }
        | undefined;
      const role = activity.business ? 'cafe' : 'host';
      const legacyEmail = `quickies-${cityIndex}-${role}@demo.earth.test`;
      const email = `quickies-${cityKey}-${role}@demo.earth.test`;
      let user = existing
        ? {
            id: existing.publisher_id,
            name: existing.name,
            city: existing.city,
          }
        : (db
            .prepare(
              'SELECT id,name,city FROM users WHERE email IN (?, ?) AND city = ? COLLATE NOCASE',
            )
            .get(email, legacyEmail, city) as User | undefined);
      if (!user) {
        const session = await auth.register({
          email,
          password,
          name: activity.business ? 'The Sunday Social' : 'Alex Morgan',
          city,
        });
        user = session.user;
        auth.revokeSeedSession(session.token);
      }
      await seedDemoAvatar(
        db,
        community,
        user,
        activity.business
          ? 'coffee.webp'
          : `portrait-${((cityIndex + 8) % 9) + 1}.webp`,
      );
      const photos =
        existing && existing.photos !== '[]'
          ? (JSON.parse(existing.photos) as string[])
          : [await demoPhoto(db, community, user, `${photoFiles[index]}.webp`)];
      if (existing) {
        db.prepare(
          'UPDATE quickies SET date = ?, time = ?, price = ?, group_size = ?, photos = ? WHERE id = ?',
        ).run(
          activityDate ?? '',
          activity.time ?? null,
          activity.price ?? null,
          groupSize ?? null,
          JSON.stringify(photos),
          existing.id,
        );
        refreshed++;
        continue;
      }
      // Only fictional demo businesses are marked here; public posting cannot set account type.
      db.prepare('UPDATE users SET publisher_type = ? WHERE id = ?').run(
        activity.business ? 'business' : 'individual',
        user.id,
      );
      const result = quickies.create(
        {
          title: activity.title,
          description: `${activity.description}\n\nFictional sample activity for the Earth preview.`,
          date: activityDate,
          groupSize,
          type: activity.type,
          time: activity.time,
          price: activity.price,
          city,
          photos,
        },
        user,
      );
      db.prepare(
        'INSERT INTO demo_seed_records VALUES (?,?) ON CONFLICT(key) DO UPDATE SET entity_id = excluded.entity_id',
      ).run(key, result.id);
      added++;
    }
  }
  process.stdout.write(
    `Added ${added} sample Quickies and refreshed ${refreshed} existing samples across ${cities.length} cities. Non-demo activities preserved.\n`,
  );
}
