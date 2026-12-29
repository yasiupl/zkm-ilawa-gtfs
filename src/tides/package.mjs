// Paczka TIDES zamkniętej doby (11.9) z archiwum RT i wydania obowiązującego w tej dobie.
//
// TIDES (MobilityData) to otwarty format archiwalnych danych operacyjnych. Wypełniamy tabele,
// na które mamy dane — `vehicle_locations` (wiersz archiwum RT), `trips_performed` (wykonanie
// kursu przez pojazd), `stop_visits` (przejazdy przez słupki, ta sama definicja co punktualność),
// `vehicles`, `devices`; pozostałe wychodzą z samym nagłówkiem. Kolumny i ich kolejność biorą
// się wprost z przypiętych schematów (`schemas/tides/`), nigdy z kodu. Paczka jest
// odtwarzalna co do bajtu: bez chwili budowy, stała kolejność, ZIP z datą doby.
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMAS_DIR } from '../config.mjs';
import { toCsv } from '../lib/csv.mjs';
import { isoLocal, serviceTimeToEpochMs } from '../lib/time.mjs';
import { writeZip } from '../lib/zip.mjs';
import { localKey } from '../key.mjs';
import { passagesOf } from '../rt/punctuality.mjs';
import { keyLine } from '../rt/schedule.mjs';

const TIDES_DIR = path.join(SCHEMAS_DIR, 'tides');
const readJsonFile = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

let specCache = null;
/** Przypięta specyfikacja: `{profile, profileVersion, tables: [{name, schema, columns}]}` w kolejności z `tides.spec.json`. */
export function tidesSpec() {
  if (specCache) return specCache;
  const main = readJsonFile(path.join(TIDES_DIR, 'tides.spec.json'));
  const tables = main.resources.map((r) => {
    const schema = readJsonFile(path.join(TIDES_DIR, String(r.schema).replace(/^.*\//, '')));
    return { name: r.name, title: r.title, description: r.description, schema, columns: schema.fields.map((f) => f.name) };
  });
  specCache = { profile: main.profile, profileVersion: main.profile_version, tables };
  return specCache;
}

// Typy tras GTFS → słownik TIDES (`route_type`).
const ROUTE_TYPES = { 0: 'Tram / Streetcar / Light rail', 1: 'Subway / Metro', 2: 'Rail', 3: 'Bus', 4: 'Ferry', 5: 'Cable tram', 6: 'Aerial lift', 7: 'Funicular', 11: 'Trolleybus', 12: 'Monorail' };

const byText = (a, b) => String(a).localeCompare(String(b), 'pl', { numeric: true });

/** Identyfikator wykonanego kursu: kurs (albo wariant i start) + pojazd; `null` bez planowego startu. */
export function performedTripId(row) {
  if (row.trip) return `${localKey(row.trip)}@${row.vehicle}`;
  if (!row.planned_start) return null;
  return `${row.variant ?? row.line ?? '?'}@${row.planned_start}@${row.vehicle}`;
}

/**
 * Tabele TIDES doby z wierszy archiwum RT.
 * @param {object[]} rows wiersze archiwum RT doby (kolejność pliku)
 * @param {{day: string, schedule: object|null, profile: object}} ctx
 * @returns {Object<string, object[]>}
 */
export function tidesTables(rows, { day, schedule, profile }) {
  const tz = profile.tz;
  const tripOf = (row) => (row.trip ? schedule?.trips.get(localKey(row.trip)) ?? null : null);
  const at = (date, secs) => (secs === null || secs === undefined ? null : isoLocal(serviceTimeToEpochMs(date, secs, tz), tz));
  const locations = [];
  const performed = new Map();
  const vehicles = new Set();
  rows.forEach((row, i) => {
    const trip = tripOf(row);
    const bound = Boolean(row.trip);
    const id = performedTripId(row);
    vehicles.add(row.vehicle);
    locations.push({
      location_ping_id: `${day}-${String(i + 1).padStart(6, '0')}`,
      service_date: row.service_date,
      event_timestamp: isoLocal(row.read_ms, tz),
      trip_id_performed: id,
      trip_id_scheduled: bound ? localKey(row.trip) : null,
      trip_stop_sequence: row.next_stop_seq,
      scheduled_stop_sequence: row.next_stop_seq,
      vehicle_id: row.vehicle,
      device_id: `AVL-${row.vehicle}`,
      pattern_id: trip?.shape_id ?? null,
      stop_id: row.next_stop,
      current_status: row.next_stop ? 'In transit to' : null,
      latitude: row.lat,
      longitude: row.lon,
      // TIDES: kurs spoza rozkładu nie ma odchyłki od rozkładu.
      schedule_deviation: bound ? row.delay : null,
      trip_type: 'In service',
      schedule_relationship: bound ? 'Scheduled' : 'Added',
    });
    if (!id) return;
    const key = `${row.service_date}|${id}`;
    let p = performed.get(key);
    if (!p) {
      const routeId = trip?.route_id ?? (row.line ? schedule?.routeByLine.get(keyLine(row.line)) ?? null : null);
      const route = routeId ? schedule?.routes.get(routeId) : null;
      p = {
        service_date: row.service_date,
        trip_id_performed: id,
        vehicle_id: row.vehicle,
        trip_id_scheduled: bound ? localKey(row.trip) : null,
        route_id: routeId,
        route_type: route ? ROUTE_TYPES[Number(route.route_type)] ?? null : null,
        shape_id: trip?.shape_id ?? null,
        pattern_id: trip?.shape_id ?? null,
        direction_id: trip?.direction_id ?? null,
        block_id: trip?.block_id ?? null,
        trip_start_stop_id: trip?.stops[0]?.stop_id ?? null,
        trip_end_stop_id: trip?.stops.at(-1)?.stop_id ?? null,
        schedule_trip_start: trip ? at(row.service_date, trip.start) : null,
        schedule_trip_end: trip ? at(row.service_date, trip.end) : null,
        first: row.read_ms,
        last: row.read_ms,
        trip_type: 'In service',
        // W TIDES „Unscheduled” to kurs bez rozkładu (inaczej niż w GTFS-RT, 6.7).
        schedule_relationship: bound ? 'Scheduled' : 'Unscheduled',
      };
      performed.set(key, p);
    }
    p.first = Math.min(p.first, row.read_ms);
    p.last = Math.max(p.last, row.read_ms);
  });

  const tripsPerformed = [...performed.values()]
    .sort((a, b) => byText(a.service_date, b.service_date) || byText(a.trip_id_performed, b.trip_id_performed))
    .map(({ first, last, ...t }) => ({ ...t, actual_trip_start: isoLocal(first, tz), actual_trip_end: isoLocal(last, tz) }));

  const visits = passagesOf(rows, profile).map((p) => {
    const trip = schedule?.trips.get(localKey(p.trip)) ?? null;
    const st = trip?.stops.find((s) => s.seq === p.seq) ?? null;
    return {
      service_date: p.service_date,
      trip_id_performed: `${localKey(p.trip)}@${p.vehicle}`,
      trip_stop_sequence: p.seq,
      scheduled_stop_sequence: p.seq,
      pattern_id: trip?.shape_id ?? null,
      vehicle_id: p.vehicle,
      stop_id: p.stop,
      schedule_arrival_time: st ? at(p.service_date, st.arr) : null,
      schedule_departure_time: st ? at(p.service_date, st.dep) : null,
      // Przejazd = chwila, w której pojazd wskazał następny słupek — przybliżenie odjazdu.
      actual_departure_time: isoLocal(p.read_ms, tz),
      schedule_relationship: 'Scheduled',
    };
  }).sort((a, b) => byText(a.service_date, b.service_date) || byText(a.trip_id_performed, b.trip_id_performed) || a.trip_stop_sequence - b.trip_stop_sequence);

  const vehicleIds = [...vehicles].sort(byText);
  return {
    vehicle_locations: locations,
    trips_performed: tripsPerformed,
    stop_visits: visits,
    vehicles: vehicleIds.map((v) => ({ vehicle_id: v })),
    devices: vehicleIds.map((v) => ({ device_id: `AVL-${v}`, vehicle_id: v, device_type: 'Vehicle location' })),
  };
}

/**
 * Paczka ZIP doby: `datapackage.json` + tabela CSV na każdy zasób specyfikacji.
 * @param {{day: string, rows: object[], schedule: object|null, profile: object, brand?: object|null, release?: string|null}} p
 * @returns {{zip: Buffer, files: {name: string, data: string}[], counts: Object<string, number>}}
 */
export function buildTidesPackage({ day, rows, schedule, profile, brand = null, release = null }) {
  const spec = tidesSpec();
  const data = tidesTables(rows, { day, schedule, profile });
  const files = spec.tables.map((t) => ({ name: `${t.name}.csv`, data: toCsv(data[t.name] ?? [], t.columns) }));
  const counts = Object.fromEntries(spec.tables.map((t) => [t.name, (data[t.name] ?? []).length]));
  const pkg = {
    profile: spec.profile,
    profile_version: spec.profileVersion,
    name: `${profile.slug}-tides-${day}`,
    title: `${profile.agency?.name ?? profile.slug} — dane operacyjne ${day} (TIDES)`,
    ...(brand?.license ? { licenses: [{ name: brand.license.id, path: brand.license.url, title: brand.license.name }] } : {}),
    ...(brand?.name ? { contributors: [{ title: brand.name, path: brand.url, role: 'publisher' }] } : {}),
    ...(brand?.url ? { homepage: brand.url } : {}),
    sources: [{ title: profile.agency?.name ?? profile.slug, ...(profile.agency?.url ? { path: profile.agency.url } : {}) }],
    tides: { service_date: day, gtfs_feed_version: schedule?.feedVersion ?? null, release },
    resources: spec.tables.map((t) => ({
      name: t.name,
      title: t.title,
      path: `${t.name}.csv`,
      profile: 'tabular-data-resource',
      format: 'csv',
      mediatype: 'text/csv',
      encoding: 'utf-8',
      dialect: { delimiter: ',', header: true },
      rows: counts[t.name],
      schema: t.schema,
    })),
  };
  const all = [{ name: 'datapackage.json', data: `${JSON.stringify(pkg, null, 1)}\n` }, ...files];
  return { zip: writeZip(all, { date: day }), files: all, counts };
}

// ── walidacja tabel schematem Frictionless (podzbiór używany przez TIDES) ─────────────────

const TYPE_CHECK = {
  string: () => true,
  integer: (s) => /^-?\d+$/.test(s),
  number: (s) => /^-?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(s),
  boolean: (s) => s === 'true' || s === 'false',
  date: (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)),
  datetime: (s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(s) && !Number.isNaN(Date.parse(s)),
  time: (s) => /^\d{2}:\d{2}:\d{2}$/.test(s),
};
const castFor = (type) => (type === 'integer' || type === 'number' ? Number : type === 'boolean' ? (s) => s === 'true' : String);

/**
 * Sprawdza tabelę CSV schematem TIDES: kolumny w kolejności pól, typy, `required`, `enum`,
 * `minimum`/`maximum`, `unique`, klucz główny. Zwraca listę błędów (pusta = zgodna).
 * @param {object} schema Table Schema z `schemas/tides/`
 * @param {object[]} rows wiersze z `parseCsv`
 * @param {string[]} header nagłówek pliku
 */
export function validateTable(schema, rows, header) {
  const errors = [];
  const fields = schema.fields;
  const names = fields.map((f) => f.name);
  if (JSON.stringify(header) !== JSON.stringify(names)) errors.push(`nagłówek ${header.join(',')} ≠ pola schematu`);
  const missing = new Set(schema.missingValues ?? ['']);
  const uniques = new Map(fields.filter((f) => f.constraints?.unique).map((f) => [f.name, new Set()]));
  const pk = schema.primaryKey ? [schema.primaryKey].flat() : null;
  const keys = new Set();
  rows.forEach((r, i) => {
    for (const f of fields) {
      const v = r[f.name] ?? '';
      const c = f.constraints ?? {};
      if (missing.has(v)) {
        if (c.required) errors.push(`[${i}] ${f.name}: brak wymaganej wartości`);
        continue;
      }
      const check = TYPE_CHECK[f.type];
      if (!check) {
        errors.push(`${f.name}: nieobsługiwany typ ${f.type}`);
        continue;
      }
      if (!check(v)) {
        errors.push(`[${i}] ${f.name}: „${v}” nie jest typu ${f.type}`);
        continue;
      }
      const value = castFor(f.type)(v);
      if (c.enum && !c.enum.some((e) => e === value || String(e) === v)) errors.push(`[${i}] ${f.name}: „${v}” spoza listy`);
      if (c.minimum !== undefined && value < c.minimum) errors.push(`[${i}] ${f.name}: ${v} < ${c.minimum}`);
      if (c.maximum !== undefined && value > c.maximum) errors.push(`[${i}] ${f.name}: ${v} > ${c.maximum}`);
      if (uniques.has(f.name)) {
        if (uniques.get(f.name).has(v)) errors.push(`[${i}] ${f.name}: powtórzona wartość ${v}`);
        uniques.get(f.name).add(v);
      }
    }
    if (pk) {
      const k = pk.map((n) => r[n]).join('\u0000');
      if (keys.has(k)) errors.push(`[${i}] powtórzony klucz główny ${pk.join('+')}`);
      keys.add(k);
    }
  });
  return errors;
}
