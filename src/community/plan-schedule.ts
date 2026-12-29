import { ConflictException } from '@nestjs/common';
import type { DatabaseSync } from 'node:sqlite';
import { digest } from './auth.service';

export function assertPlanAvailable(
  db: DatabaseSync,
  userId: string,
  start: string | null | undefined,
  end = start,
  excludeId?: string,
  time?: string | null,
) {
  if (!start) return;
  const tables = new Set(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE name IN ('trip_owners', 'quickies')",
      )
      .all()
      .map(({ name }) => name),
  );
  const tripConflict =
    tables.has('trip_owners') &&
    db
      .prepare(
        `
    SELECT 1 FROM trips AS trip
    WHERE trip.id != :excludeId AND trip.cancellation IS NULL
      AND json_extract(trip.details, '$.startDate') <= :end
      AND coalesce(json_extract(trip.details, '$.endDate'), json_extract(trip.details, '$.startDate')) >= :start
      AND (
        EXISTS (SELECT 1 FROM trip_owners WHERE trip_id = trip.id AND user_id = :userId)
        OR EXISTS (SELECT 1 FROM participants WHERE trip_id = trip.id AND traveler_key = :traveler)
      )
    LIMIT 1
  `,
      )
      .get({
        userId,
        traveler: digest(userId),
        start,
        end: end ?? start,
        excludeId: excludeId ?? '',
      });
  const quickieConflict =
    tables.has('quickies') &&
    db
      .prepare(
        `
    SELECT 1 FROM quickies AS activity
    WHERE activity.id != :excludeId AND activity.cancellation IS NULL AND date BETWEEN :start AND :end AND (:time IS NULL OR activity.time IS NULL OR activity.time=:time)
      AND (
        publisher_id = :userId
        OR EXISTS (SELECT 1 FROM quickie_members WHERE activity_id = activity.id AND user_id = :userId)
        OR EXISTS (SELECT 1 FROM quickie_threads WHERE activity_id = activity.id AND traveler_id = :userId AND status = 'accepted')
      )
    LIMIT 1
  `,
      )
      .get({
        userId,
        start,
        time: time ?? null,
        end: end ?? start,
        excludeId: excludeId ?? '',
      });
  if (tripConflict || quickieConflict)
    throw new ConflictException(
      'These dates overlap an existing trip or activity.',
    );
}

export function withScheduleWrite<T>(db: DatabaseSync, write: () => T) {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT plan_schedule' : 'BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec(nested ? 'RELEASE plan_schedule' : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(
      nested ? 'ROLLBACK TO plan_schedule; RELEASE plan_schedule' : 'ROLLBACK',
    );
    throw error;
  }
}
