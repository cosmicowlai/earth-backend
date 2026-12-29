import { Logger } from '@nestjs/common';
import type { DatabaseSync } from 'node:sqlite';
import { resolveLocation, type ResolvedLocation } from './location-lookup';
import type { Coordinates } from './recommendations';

const logger = new Logger('SignupLocation');

function readCoordinates(value: unknown): Coordinates | null {
  if (!value || typeof value !== 'object') return null;
  const { latitude, longitude } = value as Partial<Coordinates>;
  if (
    typeof latitude !== 'number' ||
    typeof longitude !== 'number' ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 180
  )
    return null;
  return { latitude, longitude };
}

export async function signupLocation(
  browserLocation: unknown,
  legacyCity: string,
) {
  const coordinates = readCoordinates(browserLocation);
  let location: ResolvedLocation | null = null;
  if (coordinates) {
    try {
      location = await resolveLocation(coordinates);
    } catch (error) {
      logger.warn('Offline location lookup failed during signup.', error);
    }
  }
  return { city: legacyCity || location?.city || '', coordinates, location };
}

export function saveUserLocation(
  db: DatabaseSync,
  userId: string,
  { latitude, longitude }: Coordinates,
  location: ResolvedLocation | null = null,
) {
  db.prepare(
    `
    INSERT INTO user_locations (user_id, latitude, longitude, resolved_location)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET latitude = excluded.latitude,
      longitude = excluded.longitude, resolved_location = excluded.resolved_location
  `,
  ).run(
    userId,
    Math.round(latitude * 10) / 10,
    Math.round(longitude * 10) / 10,
    location ? JSON.stringify(location) : null,
  );
}
