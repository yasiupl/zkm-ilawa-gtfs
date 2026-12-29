// Wspólne fikstury testów RT: mała paczka GTFS składana w teście, migawka kursów, pojazdy
// w kształcie kontraktu (CONTRACTS 6) i niezależny dekoder GTFS-RT (protobufjs + oficjalne .proto).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import protobuf from 'protobufjs';
import { loadOperator } from '../src/config.mjs';
import { toCsv } from '../src/lib/csv.mjs';
import { parseLocalDateTime } from '../src/lib/time.mjs';
import { writeZip } from '../src/lib/zip.mjs';
import { loadSchedule } from '../src/rt/schedule.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const profile = loadOperator('zkm-ilawa');
export const SLUG = profile.slug;

/** Chwila z czasu lokalnego przewoźnika (`2026-12-08 08:03:00`). */
export const at = (local) => parseLocalDateTime(local, profile.tz);

const STOPS = [
  ['001-01', 'Pierwszy', 53.59, 19.56],
  ['002-01', 'Drugi', 53.591, 19.561],
  ['003-01', 'Trzeci', 53.592, 19.562],
  ['004-01', 'Czwarty', 53.593, 19.563],
  ['005-01', 'Piąty', 53.594, 19.564],
  ['006-01', 'Szósty', 53.595, 19.565],
];

const hms = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}:00`;

/** Kursy fikstury: `[trip_id, route_id, service, direction, headsign, [[stop, minuta doby]…]]`. */
export const TRIPS = [
  ['Z1-R-1-01-0-0800', 'L1', 'ROBOCZY', 0, 'Trzeci', [['001-01', 480], ['002-01', 485], ['003-01', 490]]],
  ['Z1-R-1-01-1-0900', 'L1', 'ROBOCZY', 1, 'Pierwszy', [['003-01', 540], ['002-01', 545], ['001-01', 550]]],
  // Kurs po północy: należy do doby, w której wyruszył (24:30 = 00:30 następnego dnia kalendarzowego).
  ['Z1-R-1-01-0-2430', 'L1', 'ROBOCZY', 0, 'Trzeci', [['001-01', 1470], ['002-01', 1475], ['003-01', 1480]]],
  ['Z1-S-1-01-0-0800', 'L1', 'SOBOTA', 0, 'Trzeci', [['001-01', 480], ['002-01', 485], ['003-01', 490]]],
  // Dwa kursy linii 2 ze startem różnym o minutę — remis na poziomie 3.
  ['Z1-R-2-01-0-1000', 'L2', 'ROBOCZY', 0, 'Czwarty', [['001-01', 600], ['004-01', 606]]],
  ['Z1-R-2-02-0-1001', 'L2', 'ROBOCZY', 0, 'Czwarty', [['001-01', 601], ['004-01', 607]]],
  ['Z1-R-2-01-0-1100', 'L2', 'ROBOCZY', 0, 'Czwarty', [['001-01', 660], ['004-01', 666]]],
  // Wariant własny (32–63): wiąże się wyłącznie przez numer zadania (6.4).
  ['Z1-R-2-32-0-1200', 'L2', 'ROBOCZY', 0, 'Czwarty', [['001-01', 720], ['004-01', 726]]],
];
// 60 kursów linii 3 przez słupek 005-01 — do limitu `MaximumStopVisits`.
for (let i = 0; i < 60; i++) {
  const start = 300 + i * 10;
  TRIPS.push([`Z1-R-3-01-0-${hms(start).slice(0, 5).replace(':', '')}`, 'L3', 'ROBOCZY', 0, 'Szósty', [['005-01', start], ['006-01', start + 5]]]);
}

/** Paczka GTFS fikstury (ZIP) — taka, jaką wydaje budowa, w miniaturze. */
export function buildRelease({ feedVersion = '2026-12-01-test', legacyColumn = false } = {}) {
  const numberCol = legacyColumn ? 'abc_course_id' : 'operator_trip_id';
  const files = [
    { name: 'agency.txt', data: toCsv([{ agency_id: 'AG_TEST', agency_name: 'Przewoźnik testowy', agency_url: 'https://example.org/', agency_timezone: profile.tz, agency_lang: 'pl' }], ['agency_id', 'agency_name', 'agency_url', 'agency_timezone', 'agency_lang']) },
    { name: 'feed_info.txt', data: toCsv([{ feed_publisher_name: 'Test', feed_publisher_url: 'https://example.org/', feed_lang: 'pl', feed_start_date: '20260901', feed_end_date: '20271231', feed_version: feedVersion }], ['feed_publisher_name', 'feed_publisher_url', 'feed_lang', 'feed_start_date', 'feed_end_date', 'feed_version']) },
    { name: 'stops.txt', data: toCsv(STOPS.map(([id, name, lat, lon]) => ({ stop_id: id, stop_name: name, stop_lat: lat, stop_lon: lon })), ['stop_id', 'stop_name', 'stop_lat', 'stop_lon']) },
    { name: 'routes.txt', data: toCsv(['1', '2', '3'].map((l) => ({ route_id: `L${l}`, agency_id: 'AG_TEST', route_short_name: l, route_type: 3 })), ['route_id', 'agency_id', 'route_short_name', 'route_type']) },
    { name: 'calendar.txt', data: toCsv([
      { service_id: 'ROBOCZY', monday: 1, tuesday: 1, wednesday: 1, thursday: 1, friday: 1, saturday: 0, sunday: 0, start_date: '20260901', end_date: '20271231' },
      { service_id: 'SOBOTA', monday: 0, tuesday: 0, wednesday: 0, thursday: 0, friday: 0, saturday: 1, sunday: 0, start_date: '20260901', end_date: '20271231' },
    ], ['service_id', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'start_date', 'end_date']) },
    { name: 'trips.txt', data: toCsv(TRIPS.map(([id, route, service, dir, headsign], i) => ({ route_id: route, service_id: service, trip_id: id, trip_headsign: headsign, direction_id: dir, shape_id: `S${route}`, [numberCol]: i === 1 ? '500' : '' })), ['route_id', 'service_id', 'trip_id', 'trip_headsign', 'direction_id', 'shape_id', numberCol]) },
    { name: 'stop_times.txt', data: toCsv(TRIPS.flatMap(([id, , , , , stops]) => stops.map(([stop, min], i) => ({ trip_id: id, arrival_time: hms(min), departure_time: hms(min), stop_id: stop, stop_sequence: i + 1 }))), ['trip_id', 'arrival_time', 'departure_time', 'stop_id', 'stop_sequence']) },
  ];
  return writeZip(files, { date: '2026-12-01' });
}

export const schedule = loadSchedule(buildRelease(), profile);

const entry = (key, operatorTripId, status = 'aktywny') => [key, { key, operator_trip_id: operatorTripId, block_id: null, status, successor: null, replaced_on: null, source: 'test', confirmations: 1, checked_at: null, note: '' }];

/** Migawka kursów (`registers.trips`): numer zadania → klucz. */
export function tripRegister() {
  return new Map([
    entry('Z1-R-1-01-1-0900', '500'),
    // Powtórzony numer zadania w tym samym typie dnia — poziom 1 nie wybiera (6.7).
    entry('Z1-R-1-01-0-0800', '600'),
    entry('Z1-R-2-01-0-1100', '600'),
    entry('Z1-R-1-01-0-2430', '700'),
    entry('Z1-S-1-01-0-0800', '801', 'zastąpiony'),
    entry('Z1-R-2-32-0-1200', '900'),
  ]);
}

/** Pojazd w kształcie kontraktu parsera (CONTRACTS 6). */
export function veh({ side = '7', line = '1', variant = '1_1_0', task = '1000', brigade = '1A', start = '08:00:00', read, delay = 30, next = '002-01', lat = 53.5905, lon = 19.5605, plate = null }) {
  const m = variant ? /^([^_]+)_(\d+)_([01])$/.exec(variant) : null;
  return {
    side,
    sideRaw: side,
    plate,
    line,
    variantId: variant,
    variantNo: m ? Number(m[2]) : null,
    direction: m ? Number(m[3]) : null,
    task,
    brigade,
    plannedStart: start,
    plannedEnd: null,
    delaySec: delay,
    delayRejected: false,
    lat,
    lon,
    nextStopId: next,
    destination: null,
    readMs: read,
    inService: Boolean(line && variant && task),
  };
}

/** Adapter testowy: treść migawki to już lista pojazdów z kontraktu (bez drugiego parsera). */
export const testAdapter = Object.freeze({
  parseVehicles: (body) => (Array.isArray(body) ? body : []),
  parseMessages: (body) => (Array.isArray(body) ? body : []),
  canonicalStopId: (s) => String(s).replace(/^(\d{3})(\d{2})$/, '$1-$2'),
  legacyErrorOf: () => null,
  streamPaths: () => ({ vehicles: 'moving_vehicles/1', messages: 'msgs/1' }),
});

/** Migawka pobieracza (CONTRACTS 5) z pojazdami i komunikatami. */
export function snap(vehicles, tMs, { messages = [], messagesMs = tMs } = {}) {
  return {
    v: 1,
    operator: SLUG,
    attempt: { t_ms: tMs, result: 'ok', status: 200, error: null },
    vehicles: { t_ms: tMs, sha: `sha-${tMs}-${vehicles.length}`, body: vehicles },
    messages: { t_ms: messagesMs, sha: `m-${messages.length}`, body: messages },
    last_ok_ms: tMs,
  };
}

let feedType = null;
/** Niezależny dekoder: protobufjs z oficjalnego `proto/gtfs-realtime.proto`. */
export function decodeFeed(buf) {
  if (!feedType) {
    const root = new protobuf.Root();
    root.loadSync(path.join(ROOT, 'proto', 'gtfs-realtime.proto'), { keepCase: true });
    feedType = root.lookupType('transit_realtime.FeedMessage');
  }
  return feedType.toObject(feedType.decode(buf), { longs: Number, enums: String });
}
