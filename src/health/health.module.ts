import { TripsModule } from '../trips/trips.module';
import { Module } from '@nestjs/common';
import { HealthController } from './health.controller';

@Module({ imports: [TripsModule], controllers: [HealthController] })
export class HealthModule {}
