import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import booleanPointInPolygon from '@turf/boolean-point-in-polygon';
import { countries, getEmojiFlag, type TCountryCode } from 'countries-list';
import type { Position } from 'geojson';
import { around } from 'geokdbush';
import KDBush from 'kdbush';
import cityCatalog from './city-catalog.json';
import {
  indianExplorerOrder,
  indianTravelPlaces,
  populationTier,
  travelCities,
  type CityListMode,
} from './travel-city-order';
import { displayCityName } from './display-city';
import type { Coordinates } from './recommendations';

type City = [
  id: number,
  name: string,
  longitude: number,
  latitude: number,
  countryCode: string,
  admin1Code: string,
  population: number,
];
type CountryPolygon = [
  code: string,
  bounds: [west: number, south: number, east: number, north: number],
  rings: Position[][],
];

export type ResolvedLocation = {
  countryCode: string | null;
  countryName: string | null;
  flag: string | null;
  currencies: string[];
  callingCodes: number[];
  timezone: string | null;
  city: string | null;
  cityId: number | null;
  admin1Code: string | null;
};

const decompress = promisify(gunzip);

function countryDetails(code: string | null) {
  return code && Object.hasOwn(countries, code)
    ? countries[code as TCountryCode]
    : null;
}

function normalizeCityText(value: string) {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function citySuggestion([id, name, , , countryCode, admin1Code]: City) {
  const country = countryDetails(countryCode)?.name ?? countryCode;
  return {
    id,
    name: displayCityName(name, countryCode),
    country,
    countryCode,
    admin1Code,
  };
}

function citySearchEntry(suggestion: ReturnType<typeof citySuggestion>) {
  const { name, country, countryCode } = suggestion;
  return {
    suggestion,
    normalizedName: normalizeCityText(name),
    searchText: normalizeCityText(`${name} ${country} ${countryCode}`),
  };
}

async function readSnapshot<T>(file: string): Promise<T> {
  const compressed = await readFile(join(__dirname, 'location-data', file));
  return JSON.parse((await decompress(compressed)).toString('utf8')) as T;
}

let cities: Promise<{ rows: City[]; index: KDBush }> | undefined;
let searchEntries: ReturnType<typeof citySearchEntry>[] | undefined;
let polygons: Promise<CountryPolygon[]> | undefined;

let admin1Names: Promise<Record<string, string>> | undefined;

function stateNames() {
  return (admin1Names ??= readSnapshot<Record<string, string>>(
    'admin1.json.gz',
  ).catch((error: unknown) => {
    admin1Names = undefined;
    throw error;
  }));
}

function cityIndex() {
  return (cities ??= readSnapshot<City[]>('cities.json.gz')
    .then((rows) => {
      const index = new KDBush(rows.length);
      for (const [, , longitude, latitude] of rows)
        index.add(longitude, latitude);
      index.finish();
      return { rows, index };
    })
    .catch((error: unknown) => {
      cities = undefined;
      throw error;
    }));
}

export async function searchLocationCities(query: string) {
  const { rows } = await cityIndex();
  searchEntries ??= [...rows.map(citySuggestion), ...indianTravelPlaces].map(
    citySearchEntry,
  );
  const normalized = normalizeCityText(query);
  const words = normalized.split(/[\s,]+/).filter(Boolean);
  if (!words.length) return [];
  const matches = [];
  for (const entry of searchEntries) {
    if (!words.every((word) => entry.searchText.includes(word))) continue;
    const name = entry.normalizedName;
    const rank = name === normalized ? 0 : name.startsWith(words[0]!) ? 1 : 2;
    matches.push({ ...entry, rank });
  }
  matches.sort(
    (a, b) =>
      a.rank - b.rank || a.normalizedName.localeCompare(b.normalizedName),
  );
  return matches.slice(0, 12).map(({ suggestion }) => suggestion);
}

let cityCenters: Map<string, City> | undefined;

// Use Panjim and Srinagar as representative points for the regional choices.
const travelPlaceCenters = new Map<string, Coordinates>([
  ['goa', { latitude: 15.49574, longitude: 73.82624 }],
  ['kashmir', { latitude: 34.08565, longitude: 74.80555 }],
  // Village coordinates from the Ministry of Environment's Kasol forest notification.
  ['kasol', { latitude: 32.0097614, longitude: 77.3129686 }],
]);

export async function findCityCenter(
  name: string | undefined,
  countryCode?: string,
) {
  if (!name || /^(all|other)$/i.test(name.trim())) return undefined;
  const key = normalizeCityText(name.trim());
  if (!countryCode || countryCode === 'IN') {
    const travelPlace = travelPlaceCenters.get(key);
    if (travelPlace) return travelPlace;
  }
  const { rows } = await cityIndex();
  if (!cityCenters) {
    const centers = new Map<string, City>();
    for (const row of rows) {
      const [, name, , , country] = row;
      for (const label of new Set([name, displayCityName(name, country)])) {
        const key = normalizeCityText(label.trim());
        for (const lookup of [key, `${key},${country}`]) {
          if ((centers.get(lookup)?.[6] ?? -1) < row[6])
            centers.set(lookup, row);
        }
      }
    }
    cityCenters = centers;
  }
  const row = cityCenters.get(countryCode ? `${key},${countryCode}` : key);
  return row && { latitude: row[3], longitude: row[2] };
}

type RankedCity = ReturnType<typeof citySuggestion> & {
  population: number;
  tier: number;
};

const travelCountryOrder = new Map(
  Object.keys(travelCities).map((code, rank) => [code, rank]),
);
const curatedNames = new Map(
  cityCatalog.flatMap((city) =>
    [city.name, ...(city.aliases ?? [])].map(
      (alias) =>
        [normalizeCityText(`${city.country}:${alias}`), city.name] as const,
    ),
  ),
);
let rankedCountries: Map<CityListMode, Map<string, RankedCity[]>> | undefined;

function rankCountries(rows: City[], mode: CityListMode) {
  const countries = new Map<string, RankedCity[]>();
  const seen = new Set<string>();
  for (const row of [...rows].sort((a, b) => b[6] - a[6] || a[0] - b[0])) {
    const city = citySuggestion(row);
    const name =
      curatedNames.get(normalizeCityText(`${city.country}:${city.name}`)) ??
      city.name;
    const key = normalizeCityText(`${city.countryCode}:${name}`);
    if (seen.has(key)) continue;
    seen.add(key);
    const candidate = {
      ...city,
      name,
      population: row[6],
      tier: populationTier(row[6]),
    };
    const cities = countries.get(city.countryCode);
    if (cities) cities.push(candidate);
    else countries.set(city.countryCode, [candidate]);
  }
  if (mode === 'discover') {
    for (const [code, cities] of countries) {
      const order = travelCities[code];
      if (!order) continue;
      const ranking = new Map(
        order.map((name, index) => {
          const country = cities[0]!.country;
          const canonical =
            curatedNames.get(normalizeCityText(`${country}:${name}`)) ?? name;
          return [normalizeCityText(canonical), index] as const;
        }),
      );
      const rank = (city: RankedCity) =>
        ranking.get(normalizeCityText(city.name)) ?? Infinity;
      cities.sort((a, b) => rank(a) - rank(b) || b.population - a.population);
    }
  }
  return countries;
}

let explorerCities: RankedCity[] | undefined;

function rankIndianExplorerCities(rows: City[]) {
  const byId = new Map([
    ...rows
      .filter((row) => indianExplorerOrder.includes(row[0]))
      .map(
        (row) =>
          [
            row[0],
            {
              ...citySuggestion(row),
              population: row[6],
              tier: populationTier(row[6]),
            },
          ] as const,
      ),
    ...indianTravelPlaces.map(
      (place) => [place.id, { ...place, population: 0, tier: 3 }] as const,
    ),
  ]);
  return indianExplorerOrder.flatMap((id) => {
    const city = byId.get(id);
    return city ? [city] : [];
  });
}

export async function cityLists(
  countryCode?: string,
  mode: CityListMode = 'discover',
  selectedCity?: string,
  selectedCountry?: string,
) {
  const [{ rows }, states] = await Promise.all([cityIndex(), stateNames()]);
  rankedCountries ??= new Map();
  let countries = rankedCountries.get(mode);
  if (!countries) {
    countries = rankCountries(rows, mode);
    rankedCountries.set(mode, countries);
  }

  const isSelected = (city: RankedCity) => {
    if (
      !selectedCity ||
      (selectedCountry && city.countryCode !== selectedCountry)
    )
      return false;
    const name =
      curatedNames.get(normalizeCityText(`${city.country}:${selectedCity}`)) ??
      selectedCity;
    return normalizeCityText(city.name) === normalizeCityText(name);
  };
  const countryCities = countryCode ? (countries.get(countryCode) ?? []) : [];
  const domesticCities =
    mode === 'discover' && countryCode === 'IN'
      ? (explorerCities ??= rankIndianExplorerCities(rows))
      : countryCities;
  const topCities = domesticCities
    .filter((city) => !isSelected(city))
    .slice(0, 10);

  const countryRank = (code: string) =>
    travelCountryOrder.get(code) ?? Infinity;
  const compareTier = (a: RankedCity, b: RankedCity) =>
    a.tier - b.tier || b.population - a.population;
  const groups = [...countries.values()].sort(([a], [b]) => {
    if (!a || !b) return 0;
    return (
      countryRank(a.countryCode) - countryRank(b.countryCode) ||
      compareTier(a, b)
    );
  });
  const worldCities = [];
  for (const cities of groups) {
    if (cities[0]?.countryCode === countryCode) continue;
    const city = cities.find((entry) => !isSelected(entry));
    if (!city) continue;
    worldCities.push(city);
    if (worldCities.length === 20) break;
  }
  if (mode === 'quickies') worldCities.sort(compareTier);

  const publicCity = ({ population, ...city }: RankedCity) => {
    void population;
    return city;
  };
  return {
    topCities: topCities.map((city) => {
      const state = states[`${city.countryCode}.${city.admin1Code}`];
      return {
        ...publicCity(city),
        stateName: state ? displayCityName(state, city.countryCode) : null,
      };
    }),
    worldCities: worldCities.map(publicCity),
  };
}

async function containingCountry({ longitude, latitude }: Coordinates) {
  polygons ??= readSnapshot<CountryPolygon[]>('countries.json.gz').catch(
    (error: unknown) => {
      polygons = undefined;
      throw error;
    },
  );
  let countryCode: string | null = null;
  for (const [code, [west, south, east, north], rings] of await polygons) {
    if (
      code === countryCode ||
      longitude < west ||
      longitude > east ||
      latitude < south ||
      latitude > north ||
      !booleanPointInPolygon([longitude, latitude], {
        type: 'Polygon',
        coordinates: rings,
      })
    )
      continue;
    if (countryCode) return null;
    countryCode = code;
  }
  return countryCode;
}

async function timezoneAt({ latitude, longitude }: Coordinates) {
  const { find } = await import('geo-tz');
  const zones = find(latitude, longitude);
  const zone = zones.length === 1 ? zones[0] : undefined;
  return zone && !zone.startsWith('Etc/GMT') ? zone : null;
}

export async function resolveLocation(
  point: Coordinates,
): Promise<ResolvedLocation> {
  const [countryCode, timezone, { rows, index }] = await Promise.all([
    containingCountry(point),
    timezoneAt(point),
    cityIndex(),
  ]);
  const [nearest] = countryCode
    ? around(
        index,
        point.longitude,
        point.latitude,
        1,
        50,
        (id) => rows[id]?.[4] === countryCode,
      )
    : [];
  const city = nearest === undefined ? undefined : rows[nearest];
  const code = countryCode as TCountryCode | null;
  const country = countryDetails(code);
  return {
    countryCode,
    countryName: country?.name ?? null,
    flag: country && code ? getEmojiFlag(code) : null,
    currencies: country?.currency ?? [],
    callingCodes: country?.phone ?? [],
    timezone,
    city: city ? displayCityName(city[1], countryCode) : null,
    cityId: city?.[0] ?? null,
    admin1Code: city?.[5] || null,
  };
}
