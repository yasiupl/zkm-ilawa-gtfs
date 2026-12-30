// Generator fikstur uzgadniacza: zmyślone miasteczko na siatce ulic, bez danych przewoźnika.
// Uruchamiany ręcznie (`node test/fixtures/reconcile/generate.mjs`); wynik leży w repozytorium,
// a testy go tylko czytają. Odcisk wycinka w `shapes.json` to skrót `osm-old.osm`, więc oba
// pliki trzeba generować razem.
//
// Siatka: trzy ulice wschód–zachód (50.000, 50.002, 50.004) i cztery północ–południe
// (20.000, 20.003, 20.006, 20.009). W `osm-new.osm` nie ma mostu na ulicy południowej
// między 20.003 a 20.006 — linia 1 musiałaby objechać go ulicą środkową.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../../src/lib/hash.mjs';
import { serialize } from '../../../src/registers/migrate-legacy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const write = (rel, text) => {
  const file = path.join(here, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const ROWS = [50.0, 50.002, 50.004];
const COLS = [20.0, 20.003, 20.006, 20.009];
const ROW_TAGS = [
  { highway: 'secondary', name: 'Południowa' },
  { highway: 'residential', name: 'Środkowa' },
  { highway: 'residential', name: 'Północna' },
];
const node = (r, c) => 1000 + r * 10 + c;
const mid = (r, c) => 2000 + r * 10 + c;

// Słupki: [id, nazwa, lat, lon]; po stronie jazdy (~7 m od osi ulicy).
const STOPS = [
  ['001-01', 'Testowo Zachodnia', 50.00006, 20.0005],
  ['001-02', 'Testowo Zachodnia', 49.99994, 20.0007],
  ['002-01', 'Rynek', 50.00006, 20.0025],
  ['002-02', 'Rynek', 49.99994, 20.0027],
  ['003-01', 'Most', 50.00006, 20.0065],
  ['003-02', 'Most', 49.99994, 20.0063],
  ['004-01', 'Wschodnia', 50.00006, 20.0088],
  ['004-02', 'Wschodnia', 49.99994, 20.0086],
  ['011-01', 'Szkoła', 50.00206, 20.0005],
  ['012-01', 'Rynek', 50.00206, 20.0035],
  ['013-01', 'Park', 50.00206, 20.0085],
];

function osmXml({ withBridge, base }) {
  const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<osm version="0.6" generator="zkm-ilawa-gtfs fikstura">', `  <meta osm_base="${base}"/>`];
  ROWS.forEach((lat, r) => COLS.forEach((lon, c) => out.push(`  <node id="${node(r, c)}" lat="${lat}" lon="${lon}"/>`)));
  ROWS.forEach((lat, r) => COLS.slice(0, -1).forEach((lon, c) => out.push(`  <node id="${mid(r, c)}" lat="${lat}" lon="${(lon + COLS[c + 1]) / 2}"/>`)));
  // Obiekty przystankowe: większość jako peron przy słupku i pozycja zatrzymania na jezdni.
  let id = 5000;
  const stopNode = (ref, lat, lon, kind = 'platform') => {
    id++;
    const tags = kind === 'platform' ? '<tag k="highway" v="bus_stop"/><tag k="public_transport" v="platform"/>' : '<tag k="public_transport" v="stop_position"/><tag k="bus" v="yes"/>';
    out.push(`  <node id="${id}" lat="${lat}" lon="${lon}">${tags}<tag k="ref" v="${ref}"/></node>`);
  };
  for (const [ref, , lat, lon] of STOPS) {
    if (ref === '004-02') continue; // brak w OSM
    if (ref === '011-01') {
      stopNode(ref, Number((lat + 0.00135).toFixed(6)), lon); // 150 m od pozycji w rejestrze
      continue;
    }
    if (ref === '001-01') {
      stopNode('001-01;001-02', lat, lon); // kilka numerów w jednym obiekcie
      continue;
    }
    stopNode(ref, lat, lon);
    stopNode(ref, Number((lat > 50.001 ? 50.002 : 50.0).toFixed(6)), lon, 'stop_position');
  }
  stopNode('013-01', 50.0042, 20.0085, 'stop_position'); // ten sam numer ~240 m dalej
  stopNode('099-01', 50.0042, 20.0015); // numer spoza rejestru
  ROWS.forEach((_, r) => COLS.slice(0, -1).forEach((__, c) => {
    if (!withBridge && r === 0 && c === 1) return;
    const tags = { ...ROW_TAGS[r], ...(r === 0 && c === 1 ? { bridge: 'yes', layer: '1' } : {}) };
    out.push(`  <way id="${100 + r * 10 + c}"><nd ref="${node(r, c)}"/><nd ref="${mid(r, c)}"/><nd ref="${node(r, c + 1)}"/>${Object.entries(tags).map(([k, v]) => `<tag k="${k}" v="${v}"/>`).join('')}</way>`);
  }));
  COLS.forEach((_, c) => out.push(`  <way id="${200 + c}"><nd ref="${node(0, c)}"/><nd ref="${node(1, c)}"/><nd ref="${node(2, c)}"/><tag k="highway" v="tertiary"/><tag k="name" v="Poprzeczna ${c + 1}"/></way>`));
  out.push('</osm>', '');
  return out.join('\n');
}

const oldXml = osmXml({ withBridge: true, base: '2026-11-01T00:00:00Z' });
const newXml = osmXml({ withBridge: false, base: '2026-12-01T00:00:00Z' });
write('osm-old.osm', oldXml);
write('osm-new.osm', newXml);

// ------------------------------------------------------------------ profil
const profile = {
  $schema: '../../../../../schemas/operator.schema.json',
  slug: 'test-op',
  agency: { id: 'TEST_OP', name: 'Przewoźnik Testowy', full_name: 'Przewoźnik Testowy — fikstura', url: 'https://przewoznik.example/', timezone: 'Europe/Warsaw', lang: 'pl' },
  service_day_start: '03:00:00',
  bbox: { min_lat: 49.98, max_lat: 50.02, min_lon: 19.98, max_lon: 20.03 },
  voivodeship: 'mazowieckie',
  key: { scheme: 'Z1', own_variant_range: [32, 63] },
  day_types: ['R', 'S', 'N'],
  sources: {
    rozklad7xp: {
      base_url: 'https://rozklad.example/maps',
      client_id: 'TEST_CLIENT',
      interval_ms: 300,
      http: { timeout_ms: 20000, retries: 3, backoff_ms: 2000 },
      day_type_labels: { Roboczy: 'R', Sobota: 'S', Niedziela: 'N' },
      lp_day: { R: 1, S: 2, N: 3 },
      legend_rules: [{ pattern: 'dni nauki szkolnej', meaning: 'school' }],
    },
    epasazer: {
      base_url: 'https://tablice.example/pass',
      carrier: '1',
      vehicles_interval_s: 8,
      messages_interval_s: 60,
      daily_at: '02:40',
      departures_days_ahead: 7,
      http: { timeout_ms: 10000, retries: 2, backoff_ms: 1000 },
      empty_value: ' - ',
      stop_id: { pattern: '^(\\d{3})(\\d{2})$', format: '$1-$2' },
      variant_id: { pattern: '^(?<line>[^_]+)_(?<variant>\\d+)_(?<direction>[01])$' },
      max_delay_s: 7200,
    },
  },
  names: { strip: ['^Testowo,?\\s+'], replace: [] },
  vehicles: { frame_ttl_s: 120, side_number: 'strip_leading_zeros', publish_plates: false },
  service_hours: { from: '04:30', to: '23:30' },
  thresholds: { stop_dispute_m: 100, control_tolerance_min: 1, approx_match_s: 150, regression_ratio: 0.15, confidence_days: 2, level3_alarm_ratio: 0.2, new_stop_max_track_m: 60 },
  attribution: { name: 'Przewoźnik Testowy', url: 'https://przewoznik.example/' },
};
write('operators/test-op/operator.json', `${JSON.stringify(profile, null, 2)}\n`);

// ------------------------------------------------------------------ rejestry
const R = 'operators/test-op/registers';
const stopsRows = STOPS.map(([id, name, lat, lon]) => ({
  stop_id: id, stop_code: id, stop_name: name, stop_lat: lat.toFixed(6), stop_lon: lon.toFixed(6), location_type: '0', parent_station: '',
  status: id === '012-01' ? 'sporny' : 'ok', source: 'fikstura', confirmations: '1', checked_at: '2026-11-15', note: id === '012-01' ? 'dwa źródła różnią się o 150 m' : '',
}));
write(`${R}/stops.csv`, serialize('stops.csv', stopsRows));

const variant = (id, line, no, dir, destination, stops) => ({
  id, line, variant_no: no, direction: dir, destination, stops, basic: true, basic_note: 'Flaga nasza, nie przewoźnika (fikstura).', status: 'przewoźnik', source: 'fikstura', confirmations: 1, checked_at: '2026-11-15', note: '',
});
const lines = {
  lines: [
    { line: '1', route_id: 'L1', name: '', carrier_name: '1 - Zachodnia - Wschodnia', color: 'C0392B', text_color: 'FFFFFF', route_type: 3, source: 'fikstura', confirmations: 1, checked_at: '2026-11-15', note: '' },
    { line: '2', route_id: 'L2', name: '', carrier_name: '2 - Szkoła - >Ogrodowa', color: '1F6AA5', text_color: 'FFFFFF', route_type: 3, source: 'fikstura', confirmations: 1, checked_at: '2026-11-15', note: '' },
  ],
  variants: [
    variant('1_1_0', '1', 1, 0, 'Wschodnia', ['001-01', '002-01', '003-01', '004-01']),
    variant('1_1_1', '1', 1, 1, 'Testowo Zachodnia', ['004-02', '003-02', '002-02', '001-02']),
    variant('2_1_0', '2', 1, 0, 'Park', ['011-01', '012-01', '012-01', '013-01']),
  ],
};
write(`${R}/lines.json`, serialize('lines.json', lines));

const fingerprint = { osm_extract: { file: 'osm-old.osm', date: '2026-11-01', sha256: sha256(Buffer.from(oldXml)), bytes: Buffer.byteLength(oldXml) }, router: 'fikstura', computed_at: '2026-11-15', passes: 0 };
const along = (lat, lons) => lons.map((lon) => [lat, lon]);
const shapes = {
  shapes: [
    { variant: '1_1_0', shape_id: 'S1', points: along(50.0, [20.0005, 20.0015, 20.003, 20.0045, 20.006, 20.0075, 20.0088]), source: 'routing', fingerprint, note: '' },
    { variant: '1_1_1', shape_id: 'S2', points: along(50.0, [20.0086, 20.0075, 20.006, 20.0045, 20.003, 20.0015, 20.0007]), source: 'routing', fingerprint, note: '' },
    { variant: '2_1_0', shape_id: 'S3', points: along(50.002, [20.0005, 20.0015, 20.003, 20.0045, 20.006, 20.0075, 20.0085]), source: 'routing', fingerprint, note: '' },
  ],
};
write(`${R}/shapes.json`, serialize('shapes.json', shapes));

const calendar = {
  window: { start: '2026-09-01', end: '2027-08-31' },
  services: [
    { id: 'ROBOCZY', day_type: 'R', weekdays: [1, 2, 3, 4, 5], school_only: false },
    { id: 'SOBOTA', day_type: 'S', weekdays: [6], school_only: false },
    { id: 'NIEDZIELA', day_type: 'N', weekdays: [7], school_only: false },
  ],
  holidays: [],
  school_breaks: [],
  winter_holidays: [],
  exceptions: [],
  source: 'fikstura',
  checked_at: '2026-11-15',
};
write(`${R}/calendar.json`, serialize('calendar.json', calendar));

const trip = (key, extra = {}) => ({ key, operator_trip_id: null, block_id: null, status: 'aktywny', successor: null, replaced_on: null, source: 'fikstura', confirmations: 0, checked_at: '2026-11-15', note: '', ...extra });
const trips = {
  trips: [
    trip('Z1-R-1-01-0-0600'),
    trip('Z1-R-1-01-0-0700'),
    trip('Z1-R-1-01-0-0800'),
    trip('Z1-R-1-01-0-0900', { operator_trip_id: '104' }),
    trip('Z1-R-1-01-1-0630'),
    trip('Z1-R-1-01-1-0730'),
    trip('Z1-R-1-01-1-0830', { block_id: '1A', confirmations: 2 }),
    trip('Z1-R-2-01-0-0615'),
    trip('Z1-S-1-01-0-0800'),
  ].sort((a, b) => (a.key < b.key ? -1 : 1)),
};
write(`${R}/trips.json`, serialize('trips.json', trips));
write(`${R}/corrections.json`, serialize('corrections.json', { corrections: [] }));

// ------------------------------------------------------------------ dzienniki obserwacji
const journey = (variant, start, brigades, tasks, { bound = true, dayType = 'R', vehicles = ['15'] } = {}) => {
  const [line, no, dir] = variant.split('_');
  const key = `Z1-${dayType}-${line}-${no.padStart(2, '0')}-${dir}-${start.replace(':', '')}`;
  return {
    trip_id: bound ? key : null, route_id: `L${line}`, route_short_name: line, variant_id: variant, start_time: `${start}:00`,
    first_ms: 0, last_ms: 0, readings: 30, vehicle_ids: vehicles, block_ids: brigades, operator_trip_ids: tasks, levels: bound ? [2] : [],
    reported_start_times: [`${start}:00`],
  };
};
const log = (date, dayType, journeys) => ({ v: 2, operator: 'test-op', service_date: date, day_type: dayType, closed: true, feed_version: '2026-09-01-fikstura-Z1', journeys });
write('observations/2026-12-01.json', `${JSON.stringify(log('2026-12-01', 'R', [
  journey('1_1_0', '06:00', ['1A'], ['101']),
  journey('1_1_0', '07:00', ['1A'], ['102']),
  journey('1_1_0', '08:00', ['2B'], ['103']),
  journey('1_1_0', '09:01', ['4D'], ['104'], { bound: false }),
  journey('1_1_1', '06:30', ['1A'], ['201']),
  journey('1_1_1', '08:30', ['1A'], ['202']),
  journey('2_1_0', '06:15', ['3C'], ['301']),
]), null, 2)}\n`);
write('observations/2026-12-02.json', `${JSON.stringify(log('2026-12-02', 'R', [
  journey('1_1_0', '06:00', ['1A'], ['101']),
  journey('1_1_0', '07:00', ['1B'], ['102']),
  journey('1_1_0', '09:01', ['4D'], ['104'], { bound: false }),
  journey('1_1_1', '06:30', ['1A'], ['201']),
  journey('1_1_1', '08:30', ['1A'], ['202']),
  journey('2_1_0', '06:15', ['3C', '3D'], ['301']),
]), null, 2)}\n`);
write('observations/2026-12-05.json', `${JSON.stringify(log('2026-12-05', 'S', [
  journey('1_1_0', '08:00', ['2B'], ['103'], { dayType: 'S' }),
]), null, 2)}\n`);
process.stdout.write('fikstury uzgadniacza zapisane\n');
