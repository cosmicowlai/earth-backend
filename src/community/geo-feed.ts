import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { DatabaseSync } from 'node:sqlite';
import { Pool } from 'pg';
import { TRIPS_DATABASE } from '../trips/trips.service';
import type { NearbyDto } from './dto';
import {
  aerialDistanceKm,
  findCity,
  type Coordinates,
} from './recommendations';

type ActivityKind = 'trip' | 'quickie';
type Change = { seq: number; kind: ActivityKind; id: string };
const radiusKm = 100;

export function feedOrigin(query: NearbyDto): Coordinates | null {
  if (query.latitude === undefined && query.longitude === undefined)
    return null;
  if (query.latitude === undefined || query.longitude === undefined)
    throw new BadRequestException(
      'Latitude and longitude must be provided together.',
    );
  return { latitude: query.latitude, longitude: query.longitude };
}

export function activityDistance(place: string, origin: Coordinates) {
  const point = findCity(place);
  return point ? aerialDistanceKm(origin, point) : null;
}

@Injectable()
export class GeoFeed implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly pool: Pool | null;
  private readonly logger = new Logger(GeoFeed.name);
  private sync: Promise<void> | null = null;

  constructor(
    @Inject(TRIPS_DATABASE) private readonly db: DatabaseSync,
    @Inject(ConfigService) config: ConfigService,
  ) {
    const connectionString = config.get<string>('POSTGIS_URL');
    this.pool = connectionString
      ? new Pool({
          connectionString,
          max: 4,
          connectionTimeoutMillis: 3000,
          statement_timeout: 10000,
        })
      : null;
    this.pool?.on('error', () =>
      this.logger.warn('An idle PostGIS connection was lost.'),
    );
  }

  async onApplicationBootstrap() {
    if (!this.pool) return;
    this.sync = this.initialize(this.pool)
      .catch(() => {
        this.logger.warn('PostGIS unavailable. Serving local distances.');
      })
      .finally(() => {
        this.sync = null;
      });
    await Promise.race([
      this.sync,
      new Promise((resolve) => setTimeout(resolve, 250).unref()),
    ]);
  }
  private initialized = false;
  private async initialize(pool: Pool) {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS earth_activity_locations (
        kind text NOT NULL,
        id text NOT NULL,
        point geography(Point, 4326) NOT NULL,
        PRIMARY KEY (kind, id)
      );
      CREATE INDEX IF NOT EXISTS earth_activity_locations_point
        ON earth_activity_locations USING GIST (point);
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS geo_feed_changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        UNIQUE (kind, id) ON CONFLICT REPLACE
      );
      CREATE TRIGGER IF NOT EXISTS geo_trip_insert AFTER INSERT ON trips BEGIN
        INSERT INTO geo_feed_changes (kind, id) VALUES ('trip', new.id);
      END;
      CREATE TRIGGER IF NOT EXISTS geo_trip_update AFTER UPDATE OF details ON trips BEGIN
        INSERT INTO geo_feed_changes (kind, id) VALUES ('trip', new.id);
      END;
      CREATE TRIGGER IF NOT EXISTS geo_trip_delete AFTER DELETE ON trips BEGIN
        INSERT INTO geo_feed_changes (kind, id) VALUES ('trip', old.id);
      END;
      CREATE TRIGGER IF NOT EXISTS geo_quickie_insert AFTER INSERT ON quickies BEGIN
        INSERT INTO geo_feed_changes (kind, id) VALUES ('quickie', new.id);
      END;
      CREATE TRIGGER IF NOT EXISTS geo_quickie_update AFTER UPDATE OF city ON quickies BEGIN
        INSERT INTO geo_feed_changes (kind, id) VALUES ('quickie', new.id);
      END;
      CREATE TRIGGER IF NOT EXISTS geo_quickie_delete AFTER DELETE ON quickies BEGIN
        INSERT INTO geo_feed_changes (kind, id) VALUES ('quickie', old.id);
      END;
      INSERT INTO geo_feed_changes (kind, id) SELECT 'trip', id FROM trips;
      INSERT INTO geo_feed_changes (kind, id) SELECT 'quickie', id FROM quickies;
    `);
    this.initialized = true;
    await this.flush(pool);
  }

  async onApplicationShutdown() {
    await this.sync?.catch(() => undefined);
    await this.pool?.end();
  }

  private async flush(pool: Pool) {
    const changed = this.db.prepare(
      'SELECT seq, kind, id FROM geo_feed_changes ORDER BY seq LIMIT 500',
    );
    const trip = this.db.prepare(
      "SELECT json_extract(details, '$.location') AS place FROM trips WHERE id = ?",
    );
    const quickie = this.db.prepare(
      'SELECT city AS place FROM quickies WHERE id = ?',
    );
    const acknowledge = this.db.prepare(
      'DELETE FROM geo_feed_changes WHERE seq IN (SELECT value FROM json_each(?))',
    );
    for (;;) {
      const batch = changed.all() as Change[];
      if (!batch.length) return;
      const records = batch.map(({ kind, id }) => {
        const row = (kind === 'trip' ? trip : quickie).get(id) as
          { place: string } | undefined;
        const point = findCity(row?.place);
        return {
          kind,
          id,
          latitude: point?.latitude ?? null,
          longitude: point?.longitude ?? null,
        };
      });
      await pool.query(
        `
        WITH changes AS (
          SELECT * FROM jsonb_to_recordset($1::jsonb)
            AS t(kind text, id text, latitude double precision, longitude double precision)
        ), removed AS (
          DELETE FROM earth_activity_locations location USING changes
          WHERE changes.latitude IS NULL AND location.kind = changes.kind AND location.id = changes.id
        )
        INSERT INTO earth_activity_locations (kind, id, point)
        SELECT kind, id, ST_SetSRID(ST_MakePoint(longitude, latitude), 4326)::geography
        FROM changes WHERE latitude IS NOT NULL
        ON CONFLICT (kind, id) DO UPDATE SET point = excluded.point
      `,
        [JSON.stringify(records)],
      );
      // A concurrent change replaces the outbox row with a new sequence and survives this acknowledgement.
      acknowledge.run(JSON.stringify(batch.map(({ seq }) => seq)));
    }
  }

  async select<T extends { id: string }>(
    kind: ActivityKind,
    origin: Coordinates | null,
    list: (ids?: Iterable<string>) => T[],
    place: (item: T) => string,
  ) {
    const indexed = origin
      ? await this.nearby(kind, origin).catch(() => {
          this.logger.warn(
            'PostGIS lookup failed. Using local activity distances.',
          );
          return null;
        })
      : null;
    const matches = indexed?.size ? list(indexed.keys()) : [];
    const items = (matches.length ? matches : list()).map((item) => ({
      ...item,
      distanceKm: origin
        ? (indexed?.get(item.id) ?? activityDistance(place(item), origin))
        : undefined,
    }));
    const local = items.filter(
      ({ distanceKm }) => distanceKm != null && distanceKm <= radiusKm,
    );
    return { items: local.length ? local : items, nearby: local.length > 0 };
  }

  private async nearby(kind: ActivityKind, origin: Coordinates) {
    const pool = this.pool;
    if (!pool) return null;
    const pending = (this.sync ??= (
      this.initialized ? this.flush(pool) : this.initialize(pool)
    ).finally(() => {
      this.sync = null;
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Geo index busy')), 250);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!this.initialized) return null;
    const { rows } = await pool.query<{ id: string; km: number }>(
      `
      SELECT id, ST_Distance(point, origin, false) / 1000 AS km
      FROM earth_activity_locations
      CROSS JOIN (SELECT ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography AS origin) query
      WHERE kind = $3 AND ST_DWithin(point, origin, $4, false)
      ORDER BY km, id
    `,
      [origin.longitude, origin.latitude, kind, radiusKm * 1000],
    );
    return new Map(rows.map(({ id, km }) => [id, km]));
  }
}
