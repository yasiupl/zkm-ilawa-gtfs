// Instancja testowa serwera w katalogu tymczasowym: profile i rejestry (kopie z repozytorium),
// marka, cztery klasy danych z małym wydaniem, plikami pochodnymi, paczką TIDES zamkniętej
// doby, archiwum RT, raportami, stanami procesów i migawką pobieracza.
//
// Wydanie składamy tu z rejestrów (kilka kursów o znanych kluczach), żeby testy znały liczby:
// wariant 3_4_0 ma R 3, S 1, N 0; wariant 3_5_0 — żadnego kursu (zera).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, loadInstance } from '../../../src/config.mjs';
import { writeZip } from '../../../src/lib/zip.mjs';
import { toCsv } from '../../../src/lib/csv.mjs';
import { formatHms } from '../../../src/lib/time.mjs';
import { openReleases } from '../../../src/releases/store.mjs';
import { PUNCTUALITY_VERSION } from '../../../src/rt/punctuality.mjs';
import { loadRegisters } from '../../../src/registers/load.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const SLUG = 'zkm-ilawa';
export const CLOSED_DAY = '2026-12-07';
export const OPEN_DAY = '2026-12-08';
/** Chwila pobrania migawki (8.12.2026 13:27:11 czasu przewoźnika). */
export const SNAPSHOT_MS = Date.parse('2026-12-08T12:27:11Z');
/** Chwila „teraz” testów: migawka świeża (wiek 5 s). */
export const NOW_MS = SNAPSHOT_MS + 5000;
export const FEED_VERSION = 'fv-test-1';
export const LEGACY_OPENAPI = path.join(HERE, 'legacy-openapi.yaml');
/** Klucz zastąpiony, dopisany do kopii rejestru kursów: ten sam numer przewoźnika co klucz aktywny. */
export const REPLACED_KEY = 'Z1-R-1-01-1-0504';
export const ACTIVE_KEY = 'Z1-R-1-01-1-0505';
export const ACTIVE_NUMBER = '1998';

/** Kursy wydania testowego: klucz → [usługa]. */
const TRIPS = [
  ['Z1-R-3-04-0-0600', 'ROBOCZY'],
  ['Z1-R-3-04-0-0700', 'ROBOCZY'],
  ['Z1-R-3-04-0-1400', 'ROBOCZY'],
  ['Z1-S-3-04-0-0800', 'SOBOTA'],
  [ACTIVE_KEY, 'ROBOCZY'],
];

export const EXAMPLE_BRAND = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'examples', 'przyklad', 'brand.json'), 'utf8'));

/** Druga marka — do testu, że portal, opis interfejsu i nagłówki niosą markę z konfiguracji. */
export const OTHER_BRAND = {
  name: 'Inny Wydawca Testowy',
  full_name: 'Inny Wydawca Testowy sp. z o.o.',
  url: 'https://inny-wydawca.test/',
  contact_url: 'https://inny-wydawca.test/kontakt',
  user_agent_contact: 'https://inny-wydawca.test/kontakt',
  official: true,
  feed_publisher_name: 'Inny Wydawca Testowy',
  license: { id: 'ODbL-1.0', name: 'Open Database License 1.0', url: 'https://opendatacommons.org/licenses/odbl/1-0/' },
  lang: 'pl',
  texts: { unofficial_note: 'nieużywany dopisek', attribution: '{publisher} publikuje dane {operator}.' },
  portal: {
    title: 'Portal Innego Wydawcy',
    description: 'Opis portalu innego wydawcy.',
    colors: { background: '#102030', accent: '#a0b0c0', paper: '#fafafa', text: '#111111' },
    logo: { file: null, text_before: 'Inny', text_after: 'Wydawca', alt: 'Inny Wydawca' },
    links: [{ label: 'Strona innego wydawcy', url: 'https://inny-wydawca.test/' }],
  },
};

const sourceStopId = (canonical) => canonical.replace('-', '');

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (e.isDirectory()) copyDir(path.join(from, e.name), path.join(to, e.name));
    else fs.copyFileSync(path.join(from, e.name), path.join(to, e.name));
  }
}

/** Kopia profilu i rejestrów; do rejestru kursów dochodzi wpis zastąpiony (6.6). */
function makeOperators(dir, { extraOperator }) {
  const src = path.join(REPO_ROOT, 'operators', SLUG);
  const dst = path.join(dir, SLUG);
  copyDir(src, dst);
  const tripsFile = path.join(dst, 'registers', 'trips.json');
  const trips = JSON.parse(fs.readFileSync(tripsFile, 'utf8'));
  trips.trips.push({
    key: REPLACED_KEY,
    operator_trip_id: ACTIVE_NUMBER,
    block_id: null,
    status: 'zastąpiony',
    successor: ACTIVE_KEY,
    replaced_on: '2026-12-01',
    source: 'fikstura testu serwera',
    confirmations: 2,
    checked_at: '2026-12-01',
    note: '',
  });
  trips.trips.sort((a, b) => a.key.localeCompare(b.key));
  fs.writeFileSync(tripsFile, `${JSON.stringify(trips, null, 1)}\n`);
  if (extraOperator) {
    const other = path.join(dir, 'drugi');
    copyDir(src, other);
    const p = JSON.parse(fs.readFileSync(path.join(other, 'operator.json'), 'utf8'));
    p.slug = 'drugi';
    p.agency = { ...p.agency, id: 'DRUGI', name: 'Druga Komunikacja', full_name: 'Druga Komunikacja Testowa', url: 'https://druga.test/' };
    p.attribution = { name: 'Druga Komunikacja', url: 'https://druga.test/' };
    fs.writeFileSync(path.join(other, 'operator.json'), `${JSON.stringify(p, null, 2)}\n`);
  }
}

/** Paczka GTFS z kilku kursów rejestru: słupki wariantu co 2 minuty od startu z klucza. */
export function fixtureRelease(registers, profile, brand = EXAMPLE_BRAND) {
  const used = new Map();
  const tripRows = [];
  const stopTimes = [];
  const routes = new Map();
  for (const [key, service] of TRIPS) {
    const [, , line, variant, direction, start] = key.split('-');
    const v = registers.variants.get(`${line}_${Number(variant)}_${direction}`);
    const l = registers.lines.get(line);
    routes.set(l.route_id, l);
    tripRows.push({
      route_id: l.route_id, service_id: service, trip_id: key, trip_headsign: v.destination, direction_id: direction,
      block_id: '', shape_id: '', operator_trip_id: registers.trips.get(key)?.operator_trip_id ?? '',
    });
    const startSecs = Number(start.slice(0, 2)) * 3600 + Number(start.slice(2)) * 60;
    const stops = v.stops.filter((s, i) => i === 0 || v.stops[i - 1] !== s);
    stops.forEach((s, i) => {
      used.set(s, registers.stops.get(s));
      const t = formatHms(startSecs + i * 120);
      stopTimes.push({ trip_id: key, arrival_time: t, departure_time: t, stop_id: s, stop_sequence: i + 1, pickup_type: i === stops.length - 1 ? 1 : 0, drop_off_type: i === 0 ? 1 : 0, timepoint: 1 });
    });
  }
  const files = [
    { name: 'agency.txt', data: toCsv([{ agency_id: profile.agency.id, agency_name: profile.agency.name, agency_url: profile.agency.url, agency_timezone: profile.agency.timezone, agency_lang: profile.agency.lang }], ['agency_id', 'agency_name', 'agency_url', 'agency_timezone', 'agency_lang']) },
    { name: 'stops.txt', data: toCsv([...used.values()].sort((a, b) => a.stop_id.localeCompare(b.stop_id)), ['stop_id', 'stop_code', 'stop_name', 'stop_lat', 'stop_lon']) },
    { name: 'routes.txt', data: toCsv([...routes.values()].map((l) => ({ route_id: l.route_id, agency_id: profile.agency.id, route_short_name: l.line, route_long_name: '', route_type: 3, route_color: l.color, route_text_color: l.text_color })), ['route_id', 'agency_id', 'route_short_name', 'route_long_name', 'route_type', 'route_color', 'route_text_color']) },
    { name: 'trips.txt', data: toCsv(tripRows, ['route_id', 'service_id', 'trip_id', 'trip_headsign', 'direction_id', 'block_id', 'shape_id', 'operator_trip_id']) },
    { name: 'stop_times.txt', data: toCsv(stopTimes, ['trip_id', 'arrival_time', 'departure_time', 'stop_id', 'stop_sequence', 'pickup_type', 'drop_off_type', 'timepoint']) },
    { name: 'calendar.txt', data: toCsv([
      { service_id: 'ROBOCZY', monday: 1, tuesday: 1, wednesday: 1, thursday: 1, friday: 1, saturday: 0, sunday: 0, start_date: '20260901', end_date: '20271231' },
      { service_id: 'SOBOTA', monday: 0, tuesday: 0, wednesday: 0, thursday: 0, friday: 0, saturday: 1, sunday: 0, start_date: '20260901', end_date: '20271231' },
      { service_id: 'NIEDZIELA', monday: 0, tuesday: 0, wednesday: 0, thursday: 0, friday: 0, saturday: 0, sunday: 1, start_date: '20260901', end_date: '20271231' },
    ], ['service_id', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'start_date', 'end_date']) },
    { name: 'feed_info.txt', data: toCsv([{ feed_publisher_name: brand.feed_publisher_name, feed_publisher_url: brand.url, feed_lang: 'pl', feed_start_date: '20260901', feed_end_date: '20271231', feed_version: FEED_VERSION }], ['feed_publisher_name', 'feed_publisher_url', 'feed_lang', 'feed_start_date', 'feed_end_date', 'feed_version']) },
  ];
  return writeZip(files, { date: '2026-09-01' });
}

/** Migawka pobieracza w formacie źródła (tablice rejestracyjne zastąpione `TEST 00000`). */
export function fixtureSnapshot(registers, slug = SLUG) {
  const firstStop = registers.variants.get('3_4_0').stops[1];
  const base = {
    registration_number: 'TEST 00000', description: '', status: 0, speed: 0, type: 0, direction: 'Dworcowa',
  };
  const body = [
    { ...base, vehicle_side_number: '03', task_number: '1969', brigade_number: '2BA', line_number: '3 - A - B', correction: 120, start_course: '14:00:00', end_course: '14:30:00', course_symbol: '1969', position: { lat: 53.583083, lon: 19.573162 }, last_time: '2026-12-08 13:27:00', line_variant_id: '3_4_0', next_stop_id: sourceStopId(firstStop) },
    { ...base, vehicle_side_number: '04', task_number: '2199', brigade_number: 'O1A', line_number: '1 - A - B', correction: 0, start_course: '13:30:00', end_course: '14:03:00', course_symbol: '2199', position: { lat: 53.579352, lon: 19.569407 }, last_time: '2026-12-08 13:27:03', line_variant_id: '1_4_1', next_stop_id: '00501' },
    { ...base, vehicle_side_number: '15', task_number: ' - ', brigade_number: ' - ', line_number: ' - ', correction: 0, start_course: ' - ', end_course: ' - ', course_symbol: ' - ', position: { lat: 53.5801, lon: 19.5702 }, last_time: '2026-12-08 13:26:58', line_variant_id: ' - ', next_stop_id: ' - ' },
  ];
  return {
    v: 1,
    operator: slug,
    attempt: { t_ms: SNAPSHOT_MS, result: 'ok', status: 200, error: null },
    vehicles: { t_ms: SNAPSHOT_MS, sha: 'a'.repeat(64), body },
    messages: { t_ms: SNAPSHOT_MS - 30000, sha: 'b'.repeat(64), body: [] },
    last_ok_ms: SNAPSHOT_MS,
  };
}

function tidesZip() {
  const vehicleLocations = [
    { location_ping_id: '1', service_date: CLOSED_DAY, event_timestamp: '2026-12-07T08:00:10+01:00', trip_id_performed: 'P1', trip_id_scheduled: 'Z1-R-3-04-0-0800', vehicle_id: '03', stop_id: '020-02', latitude: '53.5831', longitude: '19.5731', schedule_deviation: '45' },
    { location_ping_id: '2', service_date: CLOSED_DAY, event_timestamp: '2026-12-07T08:02:10+01:00', trip_id_performed: 'P1', trip_id_scheduled: 'Z1-R-3-04-0-0800', vehicle_id: '03', stop_id: '021-01', latitude: '53.5840', longitude: '19.5740', schedule_deviation: '60' },
    { location_ping_id: '3', service_date: CLOSED_DAY, event_timestamp: '2026-12-07T09:00:00', trip_id_performed: 'P2', trip_id_scheduled: '', vehicle_id: '04', stop_id: '005-01', latitude: '53.5793', longitude: '19.5694', schedule_deviation: '' },
  ];
  const tripsPerformed = [
    { service_date: CLOSED_DAY, trip_id_performed: 'P1', vehicle_id: '03', trip_id_scheduled: 'Z1-R-3-04-0-0800', route_id: 'L3' },
    { service_date: CLOSED_DAY, trip_id_performed: 'P2', vehicle_id: '04', trip_id_scheduled: '', route_id: '' },
  ];
  const stopVisits = [
    { service_date: CLOSED_DAY, trip_id_performed: 'P1', trip_stop_sequence: '1', stop_id: '020-02', vehicle_id: '03', schedule_departure_time: '2026-12-07T08:00:00+01:00', actual_departure_time: '2026-12-07T08:00:45+01:00' },
  ];
  const cols = (rows) => Object.keys(rows[0]);
  return writeZip([
    { name: 'datapackage.json', data: JSON.stringify({ profile: 'tabular-data-package', name: 'tides', resources: [] }) },
    { name: 'stop_visits.csv', data: toCsv(stopVisits, cols(stopVisits)) },
    { name: 'trips_performed.csv', data: toCsv(tripsPerformed, cols(tripsPerformed)) },
    { name: 'vehicle_locations.csv', data: toCsv(vehicleLocations, cols(vehicleLocations)) },
  ], { date: CLOSED_DAY });
}

const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
};

/**
 * Katalogi danych (cztery klasy) dla jednego przewoźnika. Wspólne dla kilku instancji
 * (dwie marki, nakładki włączone i wyłączone) — wtedy porównujemy bajty tych samych danych.
 */
export function makeData(dataRoot, { registers, profile, slug = SLUG, withRelease = true, brand = EXAMPLE_BRAND }) {
  const dirs = {
    raw: path.join(dataRoot, 'surowe'),
    releases: path.join(dataRoot, 'wydania'),
    rt: path.join(dataRoot, 'rt'),
    out: path.join(dataRoot, 'wyniki'),
  };
  const raw = path.join(dirs.raw, slug);
  const out = path.join(dirs.out, slug);
  const rt = path.join(dirs.rt, slug);
  let releaseName = null;
  if (withRelease) {
    const zip = fixtureRelease(registers, profile, brand);
    releaseName = openReleases(path.join(dirs.releases, slug)).add(zip, { validFrom: '2026-09-01', feedVersion: FEED_VERSION, publishedAt: '2026-12-08T02:00:00Z' }).name;
    const derived = path.join(out, 'derived', releaseName);
    write(path.join(derived, 'netex.zip'), writeZip([{ name: 'netex.xml', data: '<?xml version="1.0" encoding="UTF-8"?>\n<PublicationDelivery version="1.1"><!-- test --></PublicationDelivery>\n' }], { date: '2026-09-01' }));
    const stopFeatures = [...registers.variants.get('3_4_0').stops.slice(0, 3)].map((id) => ({ type: 'Feature', id, geometry: { type: 'Point', coordinates: [registers.stops.get(id).stop_lon, registers.stops.get(id).stop_lat] }, properties: { stop_id: id, stop_name: registers.stops.get(id).stop_name, route_ids: ['L3'], route_short_names: ['3'] } }));
    write(path.join(derived, 'stops.geojson'), `${JSON.stringify({ type: 'FeatureCollection', properties: { feed_version: FEED_VERSION }, features: stopFeatures })}\n`);
    const line = (variant, lineId, coords, trips) => ({ type: 'Feature', id: variant, geometry: { type: 'LineString', coordinates: coords }, properties: { route_id: `L${lineId}`, route_short_name: lineId, route_long_name: null, route_color: '123456', variant_id: variant, direction_id: 0, shape_id: `S-${variant}`, trip_headsigns: ['Dworcowa'], variant_count: 1, trip_count: trips, geometry_source: 'routing' } });
    write(path.join(derived, 'routes.geojson'), `${JSON.stringify({ type: 'FeatureCollection', properties: { feed_version: FEED_VERSION, split: 'variant' }, features: [
      line('3_4_0', '3', [[19.57, 53.58], [19.58, 53.59]], 4),
      line('3_5_0', '3', [[19.56, 53.57], [19.57, 53.58]], 0),
      line('1_1_1', '1', [[19.55, 53.56], [19.56, 53.57]], 1),
    ] })}\n`);
  }
  write(path.join(out, 'history', CLOSED_DAY, 'tides.zip'), tidesZip());
  write(path.join(out, 'history', CLOSED_DAY, 'punctuality.json'), JSON.stringify({ v: PUNCTUALITY_VERSION, service_date: CLOSED_DAY, punctuality: { observation_count: 2, punctual_percent: 50, punctual_ratio: 0.5 } }));
  write(path.join(out, 'reports', 'build.json'), JSON.stringify({ operator: slug, gate: { passed: true }, counts: { trips: TRIPS.length } }));
  write(path.join(out, 'reports', 'reconciliation.json'), JSON.stringify({ operator: slug, findings: [] }));
  write(path.join(out, 'state', 'nightly.json'), JSON.stringify({ build_end_ms: NOW_MS - 3600000, gate_passed: true, findings: { error: 0, warning: 2 }, feed_version: FEED_VERSION, release: releaseName }));
  write(path.join(out, 'carrier-calendar.json'), JSON.stringify({ days: { [CLOSED_DAY]: 'R', [OPEN_DAY]: 'R' }, sources: [] }));
  // Archiwum RT (wiersze w kształcie `archiveRow`): doba zamknięta (gz) i bieżąca (pełne wiersze;
  // test urwanego wiersza dopisuje go po starcie serwera — silnik czyta doby otwarte przy starcie).
  const row = (date, vehicle, readMs, trip) => JSON.stringify({
    v: 2, service_date: date, trip_id: trip, level: trip ? 1 : null, reason: null, vehicle_id: vehicle, route_id: 'L3', route_short_name: '3', variant_id: '3_4_0',
    operator_trip_id: null, block_id: null, latitude: 53.58, longitude: 19.57, delay: 30, delay_rejected: false, stop_id: '020-02', current_stop_sequence: 2,
    reported_start_time: null, start_time: null, timestamp: Math.floor(readMs / 1000), fetched_ms: readMs,
  });
  const day0 = Date.parse(`${CLOSED_DAY}T07:00:00Z`);
  write(path.join(rt, 'archive', `${CLOSED_DAY}.jsonl.gz`), zlib.gzipSync(`${row(CLOSED_DAY, '03', day0, 'Z1-R-3-04-0-0800')}\n${row(CLOSED_DAY, '04', day0 + 1000, null)}\n`));
  write(path.join(rt, 'observations', `${CLOSED_DAY}.json`), JSON.stringify({
    v: 2, operator: slug, service_date: CLOSED_DAY, day_type: 'R', closed: true, feed_version: FEED_VERSION,
    journeys: [{ trip_id: 'Z1-R-3-04-0-0800', route_id: 'L3', route_short_name: '3', variant_id: '3_4_0', start_time: '08:00:00', first_ms: day0, last_ms: day0, readings: 1, vehicle_ids: ['03'], block_ids: [], operator_trip_ids: [], levels: [1], reported_start_times: [] }],
  }));
  write(path.join(rt, 'archive', `${OPEN_DAY}.jsonl`), `${row(OPEN_DAY, '03', SNAPSHOT_MS - 60000, null)}\n`);
  write(path.join(raw, 'surowe-zywe', `${OPEN_DAY}.jsonl`), '{"t":"2026-12-08T12:27:11Z","zrodlo":"epasazer","sciezka":"moving_vehicles/1","status":200}\n');
  write(path.join(raw, 'stan', 'pobieracz-epasazer.json'), JSON.stringify({
    updated_ms: NOW_MS - 2000,
    families: [
      { name: 'gtfs_source_requests_total', help: 'Zapytania pobieraczy', type: 'counter', samples: [{ labels: { source: 'epasazer', result: 'ok' }, value: 41 }, { labels: { source: 'epasazer', result: 'timeout' }, value: 2 }] },
      { name: 'gtfs_errors_total', help: 'Przechwycone błędy przetwarzania', type: 'counter', samples: [{ labels: { component: 'pobieracz', kind: 'fetch' }, value: 2 }] },
    ],
  }));
  write(path.join(raw, 'migawka.json'), JSON.stringify(fixtureSnapshot(registers, slug)));
  return { dirs, releaseName };
}

/**
 * Pełna instancja: `{root, file, cfg, dirs, releaseName}`.
 * @param {object} [o]
 * @param {object} [o.brand]          zawartość brand.json
 * @param {object} [o.modules]        nakładki
 * @param {string} [o.dataRoot]       wspólne katalogi danych (gdy już są)
 * @param {boolean} [o.withRelease]
 * @param {boolean} [o.extraOperator] drugi przewoźnik (`drugi`) — prefiksy w jednym serwerze
 * @param {number} [o.port]
 * @param {string} [o.releasesRoot]  inny katalog wydań (np. dowiązanie do archiwum referencyjnego)
 */
export function makeInstance({ brand = EXAMPLE_BRAND, modules = { siri: true, netex: true }, dataRoot = null, withRelease = true, extraOperator = false, port = 18742, sunset = '2027-06-30', releasesRoot = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-serwer-'));
  makeOperators(path.join(root, 'operators'), { extraOperator });
  write(path.join(root, 'brand.json'), JSON.stringify(brand, null, 2));
  const data = dataRoot ?? path.join(root, 'dane');
  const operators = extraOperator ? [SLUG, 'drugi'] : [SLUG];
  const instance = {
    public_url: 'https://dane.example.test',
    brand: 'brand.json',
    operators_dir: 'operators',
    operators,
    default_operator: SLUG,
    dirs: { raw: path.join(data, 'surowe'), releases: releasesRoot ?? path.join(data, 'wydania'), rt: path.join(data, 'rt'), out: path.join(data, 'wyniki') },
    modules,
    sunset,
    listen: { host: '127.0.0.1', port },
  };
  const file = path.join(root, 'instance.json');
  write(file, JSON.stringify(instance, null, 2));
  const cfg = loadInstance(file);
  let releaseName = null;
  if (!dataRoot || !fs.existsSync(path.join(data, 'wydania'))) {
    for (const slug of operators) {
      const profile = cfg.operators.get(slug);
      const registers = loadRegisters(profile.registersDir);
      const r = makeData(data, { registers, profile, slug, withRelease, brand });
      if (slug === SLUG) releaseName = r.releaseName;
    }
  } else {
    releaseName = openReleases(path.join(data, 'wydania', SLUG)).current()?.name ?? null;
  }
  return { root, file, cfg, dataRoot: data, releaseName };
}

export const cleanup = (dir) => fs.rmSync(dir, { recursive: true, force: true });
