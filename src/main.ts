import 'reflect-metadata';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { seedDemoData } from './demo/seed';
import { configureApp } from './configure-app';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, {
    bodyParser: true,
    logger: new ConsoleLogger({ json: true }),
    abortOnError: false,
  });
  configureApp(app);
  if (app.get(ConfigService).get<boolean>('SEED_DEMO_DATA')) {
    await seedDemoData(app);
  }
  await app.listen(app.get(ConfigService).getOrThrow<number>('PORT'));
}

bootstrap().catch((error: unknown) => {
  Logger.error(
    {
      event: 'bootstrap.failed',
      reason:
        error instanceof Error &&
        /^(?:AUTH_|BETTER_AUTH_|FRONTEND_ORIGIN|NODE_ENV|PORT|Demo seeding|Production cannot)/.test(
          error.message,
        )
          ? error.message
          : 'Application initialization failed.',
    },
    'Bootstrap',
  );
  process.exitCode = 1;
});
