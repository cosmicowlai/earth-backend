import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { DatabaseSync } from 'node:sqlite';
import { AppModule } from '../src/app.module';
import { AuthService, type User } from '../src/community/auth.service';
import { CommunityService } from '../src/community/community.service';
import { QuickiesService } from '../src/community/quickies.service';
import { TRIPS_DATABASE } from '../src/trips/trips.service';
import { seedQuickies } from './seed-quickies';

async function main() {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Demo seeding is disabled in production.');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    if (app.get(ConfigService).get('NODE_ENV') === 'production')
      throw new Error('Demo seeding is disabled in production.');
    const db = app.get<DatabaseSync>(TRIPS_DATABASE);
    const auth = app.get(AuthService);
    const community = app.get(CommunityService);
    await seedQuickies(db, auth, app.get(QuickiesService), community);
    const email = 'cover-preview@demo.earth.test';
    let host = db
      .prepare('SELECT id,name,city FROM users WHERE email = ?')
      .get(email) as User | undefined;
    if (!host) {
      const session = await auth.register({
        email,
        password: 'EarthDemo2026!',
        name: 'Jamie Rivers',
        city: 'San Francisco',
      });
      host = session.user;
      auth.revokeSeedSession(session.token);
    }
    let added = 0;
    const samples = [
      {
        key: 'nature',
        title: 'Lakeside trails and a shared picnic',
        location: 'Lake Tahoe, USA',
        style: 'Nature',
        tags: ['Nature'],
      },
      {
        key: 'culture',
        title: 'A weekend of galleries and old streets',
        location: 'Lisbon, Portugal',
        style: 'Culture',
        tags: ['Culture'],
      },
      {
        key: 'road',
        title: 'A slow drive along the coast',
        location: 'California coast, USA',
        style: 'Relaxed',
        tags: ['Road trip'],
      },
    ];
    for (const [index, sample] of samples.entries()) {
      const key = `cover-preview-trip:${sample.key}`;
      if (db.prepare('SELECT 1 FROM demo_seed_records WHERE key = ?').get(key))
        continue;
      const start = new Date();
      start.setUTCDate(start.getUTCDate() + 7 + index);
      const end = new Date(start);
      end.setUTCDate(end.getUTCDate() + 2);
      const trip = community.publish(
        {
          title: sample.title,
          location: sample.location,
          origin: host.city,
          organizer: host.name,
          startDate: start.toISOString().slice(0, 10),
          endDate: end.toISOString().slice(0, 10),
          description:
            'Fictional UI sample showing the generated animated illustration used when no photo has been uploaded.',
          style: sample.style,
          tags: sample.tags,
          photos: [],
          groupSize: 5,
        },
        host,
      );
      db.prepare('INSERT INTO demo_seed_records VALUES (?,?)').run(
        key,
        trip.id,
      );
      added++;
    }
    console.log(
      `Added ${added} photo-free Discover samples. Existing posts preserved.`,
    );
  } finally {
    await app.close();
  }
}
void main().catch((error: unknown) => {
  console.error(String(error));
  process.exitCode = 1;
});
