import { TRIPS_DATABASE } from '../trips/trips.service';
import type { DatabaseSync } from 'node:sqlite';
import {
  Controller,
  Get,
  Inject,
  ServiceUnavailableException,
} from '@nestjs/common';

@Controller('health')
export class HealthController {
  constructor(@Inject(TRIPS_DATABASE) private readonly db: DatabaseSync) {}
  @Get('ready')
  ready() {
    try {
      this.db.prepare('SELECT id FROM trips LIMIT 1').get();
      this.db.prepare('SELECT id FROM users LIMIT 1').get();
      this.db.exec('BEGIN IMMEDIATE;ROLLBACK;');
      if (this.db.prepare('PRAGMA query_only').get()?.query_only)
        throw new Error();
      return { status: 'ready' };
    } catch {
      throw new ServiceUnavailableException('Storage unavailable.');
    }
  }
  @Get('live') live() {
    return this.getHealth();
  }
  @Get()
  getHealth() {
    return { status: 'ok' as const };
  }
}
