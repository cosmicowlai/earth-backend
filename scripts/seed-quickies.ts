import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../src/app.module';
import { AuthService } from '../src/community/auth.service';
import { CommunityService } from '../src/community/community.service';
import { QuickiesService } from '../src/community/quickies.service';
import { TRIPS_DATABASE } from '../src/trips/trips.service';

export { seedQuickies } from '../src/demo/seed-quickies';
import { seedQuickies } from '../src/demo/seed-quickies';

async function main() {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Demo seeding is disabled in production.');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    if (app.get(ConfigService).get('NODE_ENV') === 'production')
      throw new Error('Demo seeding is disabled in production.');
    await seedQuickies(
      app.get(TRIPS_DATABASE),
      app.get(AuthService),
      app.get(QuickiesService),
      app.get(CommunityService),
    );
  } finally {
    await app.close();
  }
}
if (process.argv[1]?.endsWith('seed-quickies.ts'))
  void main().catch((error: unknown) => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  });
