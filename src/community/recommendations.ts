import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { DatabaseSync } from 'node:sqlite';
import { TRIPS_DATABASE } from '../trips/trips.service';
import type { User } from './auth.service';
import cityCatalog from './city-catalog.json';
import type {
  NearbyDto,
  PublisherDistanceQueryDto,
  SelectedCityDto,
} from './dto';
import { findCityCenter } from './location-lookup';

export type Coordinates = { latitude: number; longitude: number };
type Candidate = {
  location: string;
  tags: readonly string[];
  distanceKm?: number | null;
  publisher?: { id: string; averageRating: number | null } | null;
};
type FactorContext = {
  distance: number | undefined;
  rating: number | null | undefined;
  viewerInterests: ReadonlySet<string>;
  activityInterests: ReadonlySet<string>;
  publisherInterests: ReadonlySet<string>;
};
type RecommendationFactor = (context: FactorContext) => number;

const normalize = (value: string) =>
  value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
const cities = new Map(
  cityCatalog.flatMap((city) =>
    [city.name, ...(city.aliases ?? [])].map(
      (alias) => [normalize(alias), city] as const,
    ),
  ),
);
export const findCity = (value: string | undefined) =>
  cities.get(normalize(value?.split(',')[0] ?? ''));

export function aerialDistanceKm(from: Coordinates, to: Coordinates) {
  const radians = (degrees: number) => (degrees * Math.PI) / 180;
  const a =
    Math.sin(radians(to.latitude - from.latitude) / 2) ** 2 +
    Math.cos(radians(from.latitude)) *
      Math.cos(radians(to.latitude)) *
      Math.sin(radians(to.longitude - from.longitude) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, a)));
}

export function roundDistance(distance: number | null | undefined) {
  return distance == null ? distance : Math.round(distance / 5) * 5;
}

export function sortByDistance(
  a: { distanceKm?: number | null },
  b: { distanceKm?: number | null },
) {
  return (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity);
}

// Activity categories and profile interests use different vocabularies.
const relatedInterests = new Map<string, readonly string[]>(
  Object.entries({
    adventure: ['Hiking', 'Camping', 'Diving'],
    art: ['Art & museums'],
    'cafe hopping': ['Coffee'],
    'city break': [
      'Architecture',
      'Art & museums',
      'Local history',
      'Street food',
    ],
    culture: ['Art & museums', 'Architecture', 'Local history'],
    nature: ['Wildlife', 'Beaches', 'Stargazing'],
    relaxed: ['Slow travel'],
    'road trip': ['Road trips'],
  }),
);

const overlap = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  [...a].filter((interest) => b.has(interest)).length;

// Higher scores win. Move or add a factor here to change the order of comparison.
const recommendationFactors: readonly RecommendationFactor[] = [
  ({ distance }) => -(distance ?? Number.POSITIVE_INFINITY),
  ({ rating }) => (rating != null && rating >= 4 ? rating : 0),
  ({ viewerInterests, activityInterests }) =>
    overlap(viewerInterests, activityInterests),
  ({ viewerInterests, publisherInterests }) =>
    overlap(viewerInterests, publisherInterests),
];
const emptyInterests: ReadonlySet<string> = new Set();

@Injectable()
export class RecommendationService {
  constructor(@Inject(TRIPS_DATABASE) private readonly db: DatabaseSync) {}

  saveSelectedCity(user: User, { city, countryCode }: SelectedCityDto) {
    this.db
      .prepare(
        `
      INSERT INTO user_selected_cities (user_id, city, country_code)
      VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET city = excluded.city,
        country_code = excluded.country_code
    `,
      )
      .run(user.id, city, countryCode ?? null);
    return { saved: true };
  }

  async byPublisherDistance<T extends { publisher?: { id: string } | null }>(
    items: T[],
    viewer: User | null,
    query: PublisherDistanceQueryDto,
    device: Coordinates | null,
  ) {
    const selected =
      viewer &&
      (this.db
        .prepare(
          'SELECT city, country_code FROM user_selected_cities WHERE user_id = ?',
        )
        .get(viewer.id) as
        { city: string; country_code: string | null } | undefined);
    const origin =
      device ??
      (await this.selectedCityCenter(query.originCity, query.originCountry)) ??
      (viewer && this.savedLocation(viewer.id)) ??
      (await this.selectedCityCenter(
        selected?.city ?? viewer?.city,
        selected?.country_code ?? undefined,
      ));
    const radius = query.radiusKm ?? (query.aroundYou ? 50 : 0);
    if (!origin) return radius || query.aroundYou ? [] : items;

    const ids = [
      ...new Set(
        items.flatMap(({ publisher }) => (publisher ? [publisher.id] : [])),
      ),
    ];
    const rows = this.db
      .prepare(
        `
      SELECT u.id, coalesce(s.city, u.city) AS city, s.country_code,
        l.latitude, l.longitude
      FROM users u
      LEFT JOIN user_selected_cities s ON s.user_id = u.id
      LEFT JOIN user_locations l ON l.user_id = u.id
      WHERE u.id IN (SELECT value FROM json_each(?))
        AND coalesce(json_extract(u.preferences, '$.location'), 1) = 1
    `,
      )
      .all(JSON.stringify(ids)) as {
      id: string;
      city: string;
      country_code: string | null;
      latitude: number | null;
      longitude: number | null;
    }[];
    const distances = new Map(
      await Promise.all(
        rows.map(async (row) => {
          const point =
            row.latitude !== null && row.longitude !== null
              ? { latitude: row.latitude, longitude: row.longitude }
              : await this.selectedCityCenter(
                  row.city,
                  row.country_code ?? undefined,
                );
          return [
            row.id,
            point ? aerialDistanceKm(origin, point) : null,
          ] as const;
        }),
      ),
    );
    return items
      .filter(
        (item) =>
          !query.aroundYou ||
          (item.publisher && item.publisher.id !== viewer?.id),
      )
      .map((item) => ({
        ...item,
        distanceKm: distances.get(item.publisher?.id ?? '') ?? null,
      }))
      .filter(({ distanceKm }) =>
        distanceKm === null
          ? !radius && !query.aroundYou
          : !radius || distanceKm <= radius,
      )
      .sort(sortByDistance)
      .map((item) => ({
        ...item,
        distanceKm: roundDistance(item.distanceKm),
      }));
  }

  private async selectedCityCenter(
    city: string | undefined,
    countryCode?: string,
  ) {
    return (await findCityCenter(city, countryCode)) ?? findCity(city);
  }

  rank<T>(
    items: readonly T[],
    candidateFor: (item: T) => Candidate,
    viewer: User | null,
    query: NearbyDto,
  ) {
    const { latitude, longitude } = query;
    if ((latitude === undefined) !== (longitude === undefined))
      throw new BadRequestException(
        'Latitude and longitude must be provided together.',
      );
    const candidates = items.map((item) => ({
      item,
      candidate: candidateFor(item),
    }));
    const visible = this.withoutBlocked(
      candidates,
      viewer,
      ({ candidate }) => candidate.publisher?.id,
    );
    const origin =
      latitude !== undefined && longitude !== undefined
        ? { latitude, longitude }
        : (viewer && this.savedLocation(viewer.id)) ||
          findCity(viewer?.city) ||
          findCity(query.city);

    const ids = [
      ...new Set(
        [
          viewer?.id,
          ...visible.map(({ candidate }) => candidate.publisher?.id),
        ].filter((id): id is string => Boolean(id)),
      ),
    ];
    const interests = viewer
      ? this.profileInterests(ids)
      : new Map<string, ReadonlySet<string>>();
    const viewerInterests = interests.get(viewer?.id ?? '') ?? emptyInterests;

    return visible
      .map(({ item, candidate: { location, tags, publisher, distanceKm } }) => {
        const destination = findCity(location);
        const activityInterests = new Set(
          tags.flatMap((tag) => {
            const normalized = normalize(tag);
            return [
              normalized,
              ...(relatedInterests.get(normalized) ?? []).map(normalize),
            ];
          }),
        );
        const context: FactorContext = {
          distance:
            distanceKm === undefined
              ? origin && destination
                ? aerialDistanceKm(origin, destination)
                : undefined
              : (distanceKm ?? undefined),
          rating: publisher?.averageRating,
          viewerInterests,
          activityInterests,
          publisherInterests:
            interests.get(publisher?.id ?? '') ?? emptyInterests,
        };
        return {
          item,
          scores: recommendationFactors.map((score) => score(context)),
        };
      })
      .sort((a, b) => {
        for (const [index, left] of a.scores.entries()) {
          const right = b.scores[index]!;
          if (left !== right) return left > right ? -1 : 1;
        }
        return 0;
      })
      .map(({ item }) => item);
  }

  withoutBlocked<T>(
    items: T[],
    viewer: User | null,
    publisherId: (item: T) => string | undefined,
  ) {
    if (!viewer) return items;
    const blocked = this.blockedPublishers(viewer.id);
    return items.filter((item) => !blocked.has(publisherId(item) ?? ''));
  }

  private blockedPublishers(viewerId: string) {
    const rows = this.db
      .prepare(
        'SELECT blocked_id AS id FROM account_blocks WHERE user_id = ? UNION ALL SELECT user_id AS id FROM account_blocks WHERE blocked_id = ?',
      )
      .all(viewerId, viewerId) as { id: string }[];
    return new Set(rows.map(({ id }) => id));
  }

  private savedLocation(id: string) {
    return this.db
      .prepare(
        'SELECT latitude, longitude FROM user_locations WHERE user_id = ?',
      )
      .get(id) as Coordinates | undefined;
  }

  private profileInterests(ids: string[]) {
    const rows = this.db
      .prepare(
        'SELECT user_id, interests FROM profiles WHERE user_id IN (SELECT value FROM json_each(?))',
      )
      .all(JSON.stringify(ids)) as { user_id: string; interests: string }[];
    return new Map(
      rows.map(({ user_id, interests }) => [
        user_id,
        new Set((JSON.parse(interests) as string[]).map(normalize)),
      ]),
    );
  }
}
