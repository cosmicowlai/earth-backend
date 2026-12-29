import { find } from 'geo-tz';
import catalog from './city-catalog.json';
import type { DatabaseSync } from 'node:sqlite';

const cities = new Map(
  catalog.flatMap((city) =>
    [city.name, ...(city.aliases ?? [])].map(
      (name) => [name.toLowerCase(), city] as const,
    ),
  ),
);
const formats = new Map<string, Intl.DateTimeFormat>();
// Free-form locations outside the catalog retain the original UTC calendar.
export function localMinute(place: string, now = Date.now()) {
  const city = cities.get(place.split(',')[0]!.trim().toLowerCase());
  if (!city) return new Date(now).toISOString().slice(0, 16);
  let format = formats.get(city.name);
  if (!format) {
    const zones = find(city.latitude, city.longitude);
    format = new Intl.DateTimeFormat('sv-SE', {
      timeZone: zones.length === 1 ? zones[0] : 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formats.set(city.name, format);
  }
  return format.format(now).replace(' ', 'T');
}
export const dayAt = (city: string) => localMinute(city).slice(0, 10);
export function openActivity(
  city: string,
  date?: string | null,
  time?: string | null,
) {
  return !date || date + 'T' + (time || '23:59') >= localMinute(city);
}
export function registerCalendar(db: DatabaseSync) {
  db.function('plan_day', (city) => dayAt(String(city)));
  db.function('activity_open', (city, date, time) =>
    Number(openActivity(String(city), String(date ?? ''), String(time ?? ''))),
  );
}
