import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TRIPS_DATABASE, TripsService } from './trips.service';

@Module({
  exports: [TRIPS_DATABASE, TripsService],
  providers: [
    TripsService,
    {
      provide: TRIPS_DATABASE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const path = resolve(
          config.get<string>('TRIPS_DATABASE_PATH') ?? 'data/trips.sqlite',
        );
        if (
          config.get('NODE_ENV') === 'production' &&
          process.env.EARTH_REQUIRE_EXISTING_DB === 'true'
        ) {
          closeSync(openSync(path, 'r+'));
        }
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        closeSync(openSync(path, 'a', 0o600));
        const db = new DatabaseSync(path, {
          allowExtension: false,
          enableDoubleQuotedStringLiterals: false,
          defensive: true,
        });
        db.exec(
          'PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF; PRAGMA secure_delete = ON;',
        );
        return db;
      },
    },
  ],
})
export class TripsModule {}
