import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  type OnModuleDestroy,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CreateTripDto, TripFiltersDto } from './trip.dto';

export const TRIPS_DATABASE = 'TRIPS_DATABASE';
type TripDetails = Omit<
  Required<CreateTripDto>,
  'travelerKey' | 'budget' | 'currency' | 'included' | 'excluded' | 'endDate'
> & {
  endDate: string | null;
  budget: number | null;
  currency: string;
  included: string;
  excluded: string;
};
type TripRow = {
  id: string;
  details: string;
  created_at: string;
  organizer_key: string;
  cancellation: string | null;
};
export type Trip = TripDetails & {
  id: string;
  createdAt: string;
  durationDays: number | null;
  participants: number;
  spotsLeft: number;
  joined: boolean;
  isOrganizer: boolean;
  cancelled: boolean;
};

/** Strict UTC date parsing avoids local timezone and daylight-saving surprises. */
export function parseDate(value: string): number {
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (
    !Number.isFinite(timestamp) ||
    new Date(timestamp).toISOString().slice(0, 10) !== value
  ) {
    throw new BadRequestException('Use a valid calendar date (YYYY-MM-DD).');
  }
  return timestamp;
}
import { dayAt, registerCalendar } from '../community/calendar';
const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

@Injectable()
export class TripsService implements OnModuleDestroy {
  constructor(@Inject(TRIPS_DATABASE) private readonly db: DatabaseSync) {
    registerCalendar(db);
    db.exec(`PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS trips (
        id TEXT PRIMARY KEY, details TEXT NOT NULL, organizer_key TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS participants (
        trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
        traveler_key TEXT NOT NULL, name TEXT NOT NULL,
        PRIMARY KEY (trip_id, traveler_key)
      );`);
    if (
      !db
        .prepare(
          "SELECT 1 FROM pragma_table_info('trips') WHERE name = 'cancellation'",
        )
        .get()
    )
      db.exec('ALTER TABLE trips ADD COLUMN cancellation TEXT');
    const columns = db.prepare('PRAGMA table_info(participants)').all() as {
      name: string;
    }[];
    if (!columns.some((column) => column.name === 'seats'))
      db.exec(
        'ALTER TABLE participants ADD COLUMN seats INTEGER NOT NULL DEFAULT 1',
      );
  }

  onModuleDestroy() {
    this.db.close();
  }

  create(input: CreateTripDto, editingId?: string): Trip {
    const start = parseDate(input.startDate);
    const end = input.endDate ? parseDate(input.endDate) : null;
    if (input.startDate < dayAt(input.location))
      throw new BadRequestException('The trip must start today or later.');
    if (end != null && (end < start || end - start > 365 * 86400000))
      throw new BadRequestException(
        'Trip dates must be in order and span no more than 366 days.',
      );
    const costs = [
      input.costAccommodation,
      input.costTransport,
      input.costFood,
    ];
    if (costs.some((cost) => cost != null)) {
      if (input.budget == null)
        throw new BadRequestException(
          'Add a total estimate before entering its cost breakdown.',
        );
      const costCents = costs.reduce<number>(
        (sum, cost) => sum + Math.round((cost ?? 0) * 100),
        0,
      );
      if (costCents > Math.round(input.budget * 100))
        throw new BadRequestException(
          'The cost breakdown cannot exceed the total estimate.',
        );
    }
    const { travelerKey, ...submitted } = input;
    const details = {
      ...submitted,
      endDate: input.endDate ?? null,
      meetingPoint: input.meetingPoint ?? '',
      transport: input.transport ?? '',
      languages: input.languages ?? '',
      description: input.description ?? '',
      itinerary: input.itinerary ?? '',
      requirements: input.requirements ?? '',
      style: input.style ?? '',
      accommodation: input.accommodation ?? '',
      groupSize: input.groupSize ?? 4,
      budget: input.budget ?? null,
      costAccommodation: input.costAccommodation ?? null,
      costTransport: input.costTransport ?? null,
      costFood: input.costFood ?? null,
      tags: [...new Set(input.tags ?? [])],
      currency: input.currency ?? 'USD',
      included: input.included?.trim() || 'To be agreed with the group.',
      excluded: input.excluded?.trim() || 'To be agreed with the group.',
    };
    const id = editingId ?? randomUUID();
    const key = hashKey(travelerKey ?? '');
    const initialMembers = input.initialMembers ?? 1;
    if (initialMembers >= details.groupSize)
      throw new BadRequestException(
        'Group size must leave at least one place for a new traveler.',
      );
    const nestedTransaction = this.db.isTransaction;
    this.db.exec(
      nestedTransaction ? 'SAVEPOINT earth_nested_write' : 'BEGIN IMMEDIATE',
    );
    try {
      if (editingId)
        this.db
          .prepare('UPDATE trips SET details = ? WHERE id = ?')
          .run(JSON.stringify(details), id);
      else
        this.db
          .prepare(
            'INSERT INTO trips (id, details, organizer_key, created_at) VALUES (?, ?, ?, ?)',
          )
          .run(id, JSON.stringify(details), key, new Date().toISOString());
      this.db
        .prepare(
          'INSERT INTO participants (trip_id, traveler_key, name, seats) VALUES (?, ?, ?, ?) ON CONFLICT(trip_id, traveler_key) DO UPDATE SET name = excluded.name, seats = excluded.seats',
        )
        .run(id, key, input.organizer, initialMembers);
      this.db.exec(nestedTransaction ? 'RELEASE earth_nested_write' : 'COMMIT');
    } catch (error) {
      this.db.exec(
        nestedTransaction
          ? 'ROLLBACK TO earth_nested_write; RELEASE earth_nested_write'
          : 'ROLLBACK',
      );
      throw error;
    }
    return this.get(id, travelerKey);
  }

  list(
    filters: TripFiltersDto,
    travelerKey?: string,
    vixenMode = false,
    peersMode = false,
    ids?: Iterable<string>,
  ): Trip[] {
    if (filters.from) parseDate(filters.from);
    if (filters.to) parseDate(filters.to);
    if (filters.from && filters.to && filters.from > filters.to)
      throw new BadRequestException('The date range is reversed.');
    if (
      (filters.minBudget !== undefined || filters.maxBudget !== undefined) &&
      !filters.currency
    )
      throw new BadRequestException(
        'Choose a currency when filtering by budget.',
      );
    if (
      filters.minBudget !== undefined &&
      filters.maxBudget !== undefined &&
      filters.minBudget > filters.maxBudget
    )
      throw new BadRequestException('The budget range is reversed.');
    // Filter before limiting so a narrow search can still find older matching posts.
    const conditions = [
      "json_extract(details, '$.startDate') >= plan_day(json_extract(details,'$.location'))",
      'cancellation IS NULL',
    ];
    const params: (string | number)[] = [];
    if (peersMode)
      conditions.push(
        "EXISTS (SELECT 1 FROM trip_owners JOIN users ON users.id = trip_owners.user_id WHERE trip_owners.trip_id = trips.id AND users.publisher_type = 'individual')",
      );
    if (vixenMode)
      conditions.push(
        "json_extract(details, '$.womenOnly') = 1 AND EXISTS (SELECT 1 FROM trip_owners JOIN users ON users.id = trip_owners.user_id WHERE trip_owners.trip_id = trips.id AND json_extract(users.preferences, '$.gender') = 'woman')",
      );
    const add = (condition: string, value: string | number) => {
      conditions.push(condition);
      params.push(value);
    };
    if (filters.location)
      add(
        "instr(lower(json_extract(details, '$.location') || ' ' || json_extract(details, '$.title') || ' ' || json_extract(details, '$.organizer')), lower(?)) > 0",
        filters.location,
      );
    if (filters.currency)
      add("json_extract(details, '$.currency') = ?", filters.currency);
    if (filters.maxBudget !== undefined)
      add("json_extract(details, '$.budget') <= ?", filters.maxBudget);
    if (filters.minBudget !== undefined)
      add("json_extract(details, '$.budget') >= ?", filters.minBudget);
    for (const field of ['origin', 'destination'] as const) {
      const value = filters[field];
      if (value)
        add(
          `instr(lower(json_extract(details, '$.${field === 'destination' ? 'location' : 'origin'}')), lower(?)) > 0`,
          value,
        );
    }
    if (filters.maxPeople !== undefined)
      add("json_extract(details, '$.groupSize') <= ?", filters.maxPeople);
    if (filters.categories?.length) {
      conditions.push(
        `(json_extract(details, '$.style') IN (${filters.categories.map(() => '?').join(',')}) OR EXISTS (SELECT 1 FROM json_each(json_extract(details, '$.tags')) WHERE value IN (${filters.categories.map(() => '?').join(',')})))`,
      );
      params.push(...filters.categories, ...filters.categories);
    }
    if (filters.mode) {
      const aliases: Record<string, string[]> = {
        Car: ['car', 'road', 'drive', 'rental', 'taxi', 'van'],
        Flight: ['flight', 'fly', 'plane', 'air travel'],
        Bike: ['bike', 'cycle', 'cycling'],
        Bus: ['bus', 'coach'],
        Train: ['train', 'rail'],
      };
      const words = aliases[filters.mode]!;
      conditions.push(
        `(${words.map(() => "instr(lower(json_extract(details, '$.transport')), ?) > 0").join(' OR ')})`,
      );
      params.push(...words);
    }
    if (filters.minRating !== undefined)
      add(
        '(SELECT avg(rating) FROM profile_reviews WHERE subject_id = (SELECT user_id FROM trip_owners WHERE trip_id = trips.id)) >= ?',
        filters.minRating,
      );
    if (filters.from)
      add("json_extract(details, '$.startDate') >= ?", filters.from);
    if (filters.to) add("json_extract(details, '$.endDate') <= ?", filters.to);
    if (filters.maxDays)
      add(
        "julianday(json_extract(details, '$.endDate')) - julianday(json_extract(details, '$.startDate')) + 1 <= ?",
        filters.maxDays,
      );
    if (filters.style)
      add("json_extract(details, '$.style') = ?", filters.style);
    if (filters.accommodation)
      add(
        "json_extract(details, '$.accommodation') = ?",
        filters.accommodation,
      );
    if (filters.members !== undefined)
      add(
        "json_extract(details, '$.groupSize') - (SELECT coalesce(sum(seats), 0) FROM participants WHERE trip_id = trips.id) >= ?",
        filters.members,
      );
    if (filters.openOnly === 'true')
      conditions.push(
        "(SELECT coalesce(sum(seats), 0) FROM participants WHERE trip_id = trips.id) < json_extract(details, '$.groupSize')",
      );
    const candidates = ids
      ? 'JOIN json_each(?) AS geo ON geo.value = trips.id'
      : '';
    const order = ids ? 'geo.key, ' : '';
    if (ids) params.unshift(JSON.stringify([...ids]));
    const byPublisherDistance =
      filters.aroundYou ||
      filters.originCity !== undefined ||
      filters.latitude !== undefined ||
      filters.radiusKm !== undefined;
    const featured = filters.featured && !byPublisherDistance;
    const rank = featured
      ? `(SELECT expires_at FROM plan_boosts WHERE kind='trip' AND plan_id=trips.id AND expires_at>?) DESC,
      (SELECT rowid FROM plan_boosts WHERE kind='trip' AND plan_id=trips.id AND expires_at>?) DESC,
      (SELECT count(*) FROM travel_requests WHERE trip_id=trips.id) DESC,`
      : '';
    if (featured) {
      conditions.push(
        'EXISTS(SELECT 1 FROM trip_owners WHERE trip_id=trips.id)',
      );
      const now = Date.now();
      params.push(now, now);
    }
    const limit = byPublisherDistance ? '' : 'LIMIT ? OFFSET ?';
    if (limit) params.push(100, filters.offset ?? 0);
    const rows = this.db
      .prepare(
        `SELECT trips.* FROM trips ${candidates} WHERE ${conditions.join(' AND ')} ORDER BY ${rank}${order}created_at DESC, trips.id DESC ${limit}`,
      )
      .all(...params) as TripRow[];
    return rows.map((row) => this.present(row, travelerKey));
  }

  get(id: string, travelerKey?: string): Trip {
    const row = this.db.prepare('SELECT * FROM trips WHERE id = ?').get(id) as
      TripRow | undefined;
    if (!row) throw new NotFoundException('Trip not found.');
    return this.present(row, travelerKey);
  }

  join(id: string, travelerKey: string, name: string): Trip {
    // A transaction makes checking capacity and adding a traveler one atomic operation.
    const nestedTransaction = this.db.isTransaction;
    this.db.exec(
      nestedTransaction ? 'SAVEPOINT earth_nested_write' : 'BEGIN IMMEDIATE',
    );
    try {
      const trip = this.get(id, travelerKey);
      if (trip.startDate < dayAt(trip.location))
        throw new ConflictException('This trip has already started.');
      if (trip.joined)
        throw new ConflictException('You have already joined this trip.');
      if (trip.spotsLeft === 0)
        throw new ConflictException('This trip is full.');
      this.db
        .prepare(
          'INSERT INTO participants (trip_id, traveler_key, name, seats) VALUES (?, ?, ?, 1)',
        )
        .run(id, hashKey(travelerKey), name);
      this.db.exec(nestedTransaction ? 'RELEASE earth_nested_write' : 'COMMIT');
    } catch (error) {
      this.db.exec(
        nestedTransaction
          ? 'ROLLBACK TO earth_nested_write; RELEASE earth_nested_write'
          : 'ROLLBACK',
      );
      throw error;
    }
    return this.get(id, travelerKey);
  }

  leave(id: string, travelerKey: string): Trip {
    const trip = this.get(id, travelerKey);
    if (trip.isOrganizer)
      throw new ConflictException('The organizer cannot leave their own trip.');
    this.db
      .prepare(
        'DELETE FROM participants WHERE trip_id = ? AND traveler_key = ?',
      )
      .run(id, hashKey(travelerKey));
    return this.get(id, travelerKey);
  }

  private present(row: TripRow, travelerKey?: string): Trip {
    const details = JSON.parse(row.details) as TripDetails;
    const key = travelerKey ? hashKey(travelerKey) : '';
    const { count } = this.db
      .prepare(
        'SELECT coalesce(sum(seats), 0) AS count FROM participants WHERE trip_id = ?',
      )
      .get(row.id) as { count: number };
    return {
      ...details,
      cancelled: row.cancellation != null,
      budget: details.budget ?? null,
      currency: details.currency ?? 'USD',
      id: row.id,
      createdAt: row.created_at,
      durationDays: details.endDate
        ? (parseDate(details.endDate) - parseDate(details.startDate)) /
            86400000 +
          1
        : null,
      participants: count,
      spotsLeft: details.groupSize - count,
      joined: Boolean(
        key &&
        this.db
          .prepare(
            'SELECT 1 FROM participants WHERE trip_id = ? AND traveler_key = ?',
          )
          .get(row.id, key),
      ),
      isOrganizer: key === row.organizer_key,
    };
  }
}
