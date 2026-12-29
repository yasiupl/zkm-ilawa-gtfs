// Indeks bieżącego wydania GTFS dla danych bieżących (CONTRACTS 10).
//
// Serwer wiąże pojazdy z kursami wyłącznie po tym, co jest w wydaniu, które sam publikuje
// (N6): `trip_id` w kanałach RT musi istnieć w `gtfs/static.zip`. Dlatego wszystko, czego
// potrzebuje wiązanie (6.7) — klucze, usługi aktywne w dobie obsługi, typ dnia doby, kursy
// linii i kierunku ze startem, słupki kursu — liczymy z paczki, a nie z rejestrów.
//
// Typ dnia doby bierzemy z kluczy kursów usług aktywnych w tej dobie: klucz niesie typ dnia
// przewoźnika (6.3, 6.4), a usługa GTFS rozbija dzień roboczy na zwykły i szkolny, więc
// nazwa usługi typu dnia nie mówi.
import { readZip } from '../lib/zip.mjs';
import { parseCsv } from '../lib/csv.mjs';
import { parseHms, expandDate, weekday } from '../lib/time.mjs';
import { parseKey, KeyError, SEPARATOR } from '../key.mjs';

export class ScheduleError extends Error {}

const WEEKDAY_COLUMNS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

/** Linia w postaci, w jakiej wchodzi do klucza (bez separatora pól klucza). */
export const keyLine = (line) => String(line ?? '').replaceAll(SEPARATOR, '');

const blank = (v) => v === undefined || v === null || String(v).trim() === '';
const orNull = (v) => (blank(v) ? null : String(v).trim());

// Kolumna numeru kursu przewoźnika: `operator_trip_id` (1.0.0). Wydania pierwszej implementacji
// mają ją pod nazwą `<skrót przewoźnika>_course_id`; przyjmujemy jedyną kolumnę tej postaci
// (adapter zgodności, 13.2). Nazwy nie wpisujemy w kod — biała marka; dwie takie kolumny to
// niejasność, więc wtedy numeru nie bierzemy wcale (zasada 4: nie zgadujemy).
const LEGACY_TRIP_NUMBER = /^[a-z0-9]+_course_id$/;
function operatorTripColumn(rows) {
  const columns = rows.length ? Object.keys(rows[0]) : [];
  if (columns.includes('operator_trip_id')) return 'operator_trip_id';
  const legacy = columns.filter((c) => LEGACY_TRIP_NUMBER.test(c));
  return legacy.length === 1 ? legacy[0] : null;
}

function table(files, name, { required = false } = {}) {
  const buf = files.get(name);
  if (!buf) {
    if (required) throw new ScheduleError(`Wydanie bez pliku ${name}`);
    return [];
  }
  return parseCsv(buf.toString('utf8'));
}

/**
 * @param {Buffer} zipBuf  paczka GTFS (bieżące wydanie)
 * @param {object} profile profil przewoźnika (zakres wariantów własnych)
 */
export function loadSchedule(zipBuf, profile) {
  const files = readZip(zipBuf);
  const ownRange = profile?.key?.own_variant_range ?? [32, 63];

  const agencies = table(files, 'agency.txt', { required: true });
  const feedInfo = table(files, 'feed_info.txt')[0] ?? {};

  const stops = new Map();
  for (const r of table(files, 'stops.txt', { required: true })) {
    stops.set(r.stop_id, { ...r, stop_lat: blank(r.stop_lat) ? null : Number(r.stop_lat), stop_lon: blank(r.stop_lon) ? null : Number(r.stop_lon) });
  }

  const routes = new Map();
  for (const r of table(files, 'routes.txt', { required: true })) routes.set(r.route_id, r);

  const services = new Map();
  for (const r of table(files, 'calendar.txt')) {
    services.set(r.service_id, {
      id: r.service_id,
      weekdays: WEEKDAY_COLUMNS.map((c) => r[c] === '1'),
      start: expandDate(r.start_date),
      end: expandDate(r.end_date),
      exceptions: new Map(),
    });
  }
  for (const r of table(files, 'calendar_dates.txt')) {
    if (!services.has(r.service_id)) services.set(r.service_id, { id: r.service_id, weekdays: Array(7).fill(false), start: null, end: null, exceptions: new Map() });
    services.get(r.service_id).exceptions.set(expandDate(r.date), r.exception_type === '1' ? 'add' : 'remove');
  }
  if (!services.size) throw new ScheduleError('Wydanie bez calendar.txt i calendar_dates.txt');

  const trips = new Map();
  const unkeyed = [];
  const tripRows = table(files, 'trips.txt', { required: true });
  const numberColumn = operatorTripColumn(tripRows);
  for (const r of tripRows) {
    let parsed = null;
    try {
      parsed = parseKey(r.trip_id, { ownVariantRange: ownRange });
    } catch (e) {
      if (!(e instanceof KeyError)) throw e;
      // Kurs bez klucza nie zwiąże się na żadnym poziomie (6.4); liczba trafia do statystyk silnika.
      unkeyed.push(r.trip_id);
    }
    trips.set(r.trip_id, {
      trip_id: r.trip_id,
      route_id: r.route_id,
      service_id: r.service_id,
      direction_id: blank(r.direction_id) ? null : Number(r.direction_id),
      headsign: orNull(r.trip_headsign),
      block_id: orNull(r.block_id),
      operator_trip_id: numberColumn ? orNull(r[numberColumn]) : null,
      shape_id: orNull(r.shape_id),
      key: parsed,
      stops: [],
    });
  }

  for (const r of table(files, 'stop_times.txt', { required: true })) {
    const trip = trips.get(r.trip_id);
    if (!trip) continue;
    const arr = parseHms(r.arrival_time);
    const dep = parseHms(r.departure_time);
    trip.stops.push({ stop_id: r.stop_id, seq: Number(r.stop_sequence), arr: arr ?? dep, dep: dep ?? arr });
  }

  const routeByLine = new Map();
  const byLineDir = new Map();
  const serviceDayTypes = new Map();
  for (const trip of trips.values()) {
    trip.stops.sort((a, b) => a.seq - b.seq);
    trip.start = trip.stops[0]?.dep ?? null;
    trip.end = trip.stops.at(-1)?.arr ?? null;
    // Słupek może wystąpić w kursie więcej niż raz (pętla) — trzymamy wszystkie pozycje.
    trip.stopSeqs = new Map();
    for (const s of trip.stops) {
      if (!trip.stopSeqs.has(s.stop_id)) trip.stopSeqs.set(s.stop_id, []);
      trip.stopSeqs.get(s.stop_id).push(s);
    }
    if (!trip.key) continue;
    if (!routeByLine.has(trip.key.line)) routeByLine.set(trip.key.line, trip.route_id);
    const k = `${trip.key.line}|${trip.key.direction}`;
    if (!byLineDir.has(k)) byLineDir.set(k, []);
    byLineDir.get(k).push(trip);
    if (!serviceDayTypes.has(trip.service_id)) serviceDayTypes.set(trip.service_id, new Set());
    serviceDayTypes.get(trip.service_id).add(trip.key.dayType);
  }
  for (const list of byLineDir.values()) list.sort((a, b) => a.start - b.start || a.trip_id.localeCompare(b.trip_id));
  // Linia bez kursów z kluczem (np. paczka obca) — po `route_short_name`.
  for (const r of routes.values()) {
    const line = keyLine(r.route_short_name);
    if (line && !routeByLine.has(line)) routeByLine.set(line, r.route_id);
  }

  const activeCache = new Map();
  /** Usługi aktywne w dobie obsługi `date` (`calendar.txt` + wyjątki `calendar_dates.txt`). */
  function servicesOn(date) {
    let set = activeCache.get(date);
    if (set) return set;
    set = new Set();
    const wd = weekday(date) - 1;
    for (const s of services.values()) {
      const ex = s.exceptions.get(date);
      if (ex === 'remove') continue;
      if (ex === 'add' || (s.start && s.end && date >= s.start && date <= s.end && s.weekdays[wd])) set.add(s.id);
    }
    activeCache.set(date, set);
    return set;
  }

  /** Typ dnia przewoźnika doby według wydania; `null`, gdy żadna usługa nie jeździ albo typy są sprzeczne. */
  function dayTypeOf(date) {
    const types = new Set();
    for (const id of servicesOn(date)) for (const t of serviceDayTypes.get(id) ?? []) types.add(t);
    return types.size === 1 ? [...types][0] : null;
  }

  let departures = null;
  /** Odjazdy słupka ze wszystkich kursów wydania (dla SIRI stop-monitoring), liczone raz. */
  function stopDepartures(stopId) {
    if (!departures) {
      departures = new Map();
      for (const trip of trips.values()) {
        for (const s of trip.stops) {
          if (!departures.has(s.stop_id)) departures.set(s.stop_id, []);
          departures.get(s.stop_id).push({ trip, stop: s });
        }
      }
      for (const list of departures.values()) list.sort((a, b) => a.stop.dep - b.stop.dep || a.trip.trip_id.localeCompare(b.trip.trip_id));
    }
    return departures.get(stopId) ?? [];
  }

  return {
    feedVersion: orNull(feedInfo.feed_version),
    feedStartDate: blank(feedInfo.feed_start_date) ? null : expandDate(feedInfo.feed_start_date),
    feedEndDate: blank(feedInfo.feed_end_date) ? null : expandDate(feedInfo.feed_end_date),
    agencyId: orNull(agencies[0]?.agency_id),
    unkeyedTrips: unkeyed,
    routes,
    stops,
    trips,
    services,
    routeByLine,
    byLineDir,
    servicesOn,
    dayTypeOf,
    stopDepartures,
  };
}

/** Kurs aktywny w dobie obsługi `date` według wydania. */
export const isActive = (schedule, trip, date) => schedule.servicesOn(date).has(trip.service_id);
