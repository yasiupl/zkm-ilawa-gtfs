// Angielskie nazwy pól w odpowiedziach (9.2, N17).
//
// Zasada nazw: jedna rzecz ma jedną nazwę, tę z GTFS (potem GTFS-RT, potem TIDES); własną tylko
// wtedy, gdy żaden z nich jej nie ma. Ta sama nazwa to wszędzie to samo pole i ten sam typ danych:
// lista rzeczy to `trips`, ich liczba `trip_count`, rozbicie `trips_by_route`. Indeks wydań i raport uzgadniacza mają na dysku nazwy
// wewnętrzne (czytają je też zadanie nocne i odtwarzanie), więc zamieniamy je przy wydawaniu
// odpowiedzi. Dawny kształt mają tylko ścieżki wycofywane (9.4).
import { compactDate } from '../lib/time.mjs';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const target = (rule) => (Array.isArray(rule) ? rule : [rule, null]);
const convert = (value, inner) => (typeof inner === 'function' ? inner(value) : inner ? english(value, inner) : value);

/**
 * Obiekt (albo lista obiektów) z samymi angielskimi nazwami.
 * @param {object} names `{ polska: 'english' }` albo `{ polska: ['english', słownik wnętrza | funkcja] }`;
 *   pole, którego angielski odpowiednik już jest w obiekcie, nie jest powtarzane
 */
export function english(value, names) {
  if (Array.isArray(value)) return value.map((v) => english(v, names));
  if (!isObject(value)) return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (!Object.hasOwn(names, key)) { out[key] = v; continue; }
    const [name, inner] = target(names[key]);
    if (name === key || !Object.hasOwn(value, name)) out[name] = convert(v, inner);
  }
  return out;
}

/** Stan wpisu w rejestrze kursów → wartość w odpowiedzi. */
export const REGISTER_STATUS = { aktywny: 'active', 'zastąpiony': 'replaced' };

/** Opis indeksu w odpowiedzi: ten z pliku na dysku wymienia nazwy pól z pliku. */
export const RELEASES_DESCRIPTION = 'Archiwum wydań GTFS: co i kiedy opublikowaliśmy. Nazwa wydania to początek ważności rozkładu i skrót treści paczki. Pole "current" wskazuje bieżące wydanie, "url" podaje adres paczki. Wydania nie są usuwane ani nadpisywane.';

/** Manifest wydania; pierwsza implementacja zapisywała go polskimi nazwami. */
const MANIFEST = {
  valid_from: ['feed_start_date', compactDate],
  valid_to: ['feed_end_date', compactDate],
  waznyOd: ['feed_start_date', compactDate],
  pobrano: 'fetched_at',
  kursow: 'trip_count',
  rejestrPrzystankow: 'registered_stop_count',
  rejestrKursow: 'registered_trip_count',
  zArchiwum: 'from_archive',
  profile: 'profile_hash',
  brand: 'brand_hash',
};

/** `gtfs/releases.json` */
export const RELEASES = {
  _opis: 'description',
  aktualne: 'current',
  wydan: 'count',
  wydania: ['releases', {
    wersja: 'release',
    plik: 'file',
    bajtow: 'bytes',
    skrotTresci: 'content_hash',
    opublikowane: 'published_at',
    liczby: ['counts', { przystankow: 'stop_count', linii: 'route_count', kursow: 'trip_count', odjazdow: 'stop_time_count', uslug: 'service_count', ksztaltow: 'shape_count' }],
    manifest: ['manifest', MANIFEST],
    bramka: ['gate', {
      publikuj: 'publish',
      bledow: 'error_count',
      ostrzezen: 'warning_count',
      kontrola_zewnetrzna: ['external_check', { odjazdow: 'departure_count', zgodnych: 'matched_count', urwanych: 'broken_count' }],
    }],
    przejete: ['imported', { z: 'source', kiedy: 'at', plik_skrot: 'file_hash', plik_bajtow: 'file_bytes', zgodny_z_plikiem: 'matches_file', uwaga: 'note' }],
  }],
};

const stringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
/** Lista napisów to identyfikatory, lista obiektów to co innego — zostaje. */
const ids = (name, own) => (v) => (stringList(v) ? name : own);

/** Nazwy wewnętrzne raportów diagnostycznych → nazwy w odpowiedzi; na każdym poziomie raportu. */
const REPORT_NAMES = {
  line: 'route_short_name',
  lines: ids('route_short_names', 'routes'),
  destination: 'trip_headsign',
  trips_by_line: 'trips_by_route',
  by_line: 'trips_by_route',
  by_variant: 'trips_by_variant',
  by_day_type: 'trips_by_day_type',
  by_direction: 'trips_by_direction',
  variant: 'variant_id',
  key: 'trip_id',
  trip: 'trip_id',
  old_key: 'old_trip_id',
  new_key: 'new_trip_id',
  bound: 'bound_trip_id',
  bound_keys: 'bound_trip_ids',
  trips: ids('trip_ids', 'trips'),
  keys: ids('trip_ids', 'trips'),
  stop: 'stop_id',
  stopId: 'stop_id',
  stops: ids('stop_ids', 'stops'),
  added_stops: 'added_stop_ids',
  removed_stops: 'removed_stop_ids',
  unused_stops: 'unused_stop_ids',
  first_stop: 'first_stop_id',
  board_at: 'board_stop_id',
  register_at: 'register_stop_id',
  points_at_stop: 'points_at_stop_id',
  direction: 'direction_id',
  expected_direction: 'expected_direction_id',
  kierAB: 'carrier_direction',
  dayType: 'day_type',
  day: 'source_day',
  date: 'osm_extract_date',
  days: ids('service_dates', 'days'),
  planned_start: 'start_time',
  vehicle_start: 'vehicle_start_time',
  last_start: 'last_start_time',
  timetable_starts_near: 'nearest_start_times',
  arr: 'arrival_time',
  dep: 'departure_time',
  brigades: 'block_ids',
  tasks: 'operator_trip_ids',
  vehicles: ids('vehicle_ids', 'vehicles'),
  offByOne: 'off_by_one',
  onTwin: 'on_twin',
  blockId: 'element_id',
  disputed: 'disputed_stops',
  journeys_without_key: 'journeys_without_trip_id',
  departures_without_key: 'departures_without_trip_id',
  nearest_register_keys: 'nearest_in_register',
  several_brigades: 'several_block_ids',
  several_tasks: 'several_operator_trip_ids',
  several_vehicles: 'several_vehicle_ids',
  task_on_several_keys: 'operator_trip_id_on_several_trips',
  started: 'started_at',
  ended: 'ended_at',
  proposals: 'proposal_counts',
  // licznik propozycji według pewności
  wysoka: 'high',
  niska: 'low',
  'tylko-człowiek': 'human_only',
  informacja: 'information',
};

/**
 * Liczba rzeczy ma nazwę `<rzecz>_count`, bo `trips` to lista, a nie liczba. Reguła działa tylko dla
 * wartości liczbowych; `count` obok `examples` to długość listy.
 */
const COUNT_NAMES = {
  trips: 'trip_count',
  keys: 'trip_count',
  stops: 'stop_count',
  routes: 'route_count',
  lines: 'route_count',
  variants: 'variant_count',
  services: 'service_count',
  calendar_dates: 'calendar_date_count',
  shapes: 'shape_count',
  shape_points: 'shape_point_count',
  stop_times: 'stop_time_count',
  timepoint0: 'timepoint_zero_count',
  pages: 'page_count',
  pages_used: 'used_page_count',
  features: 'feature_count',
  departures: 'departure_count',
  school: 'school_trip_count',
  observations: 'observation_count',
  unique_observations: 'unique_observation_count',
  runs: 'run_count',
  patterns: 'pattern_count',
  duplicates: 'duplicate_count',
  journeys: 'journey_count',
  readings: 'reading_count',
  logs: 'log_count',
  differs: 'differing_count',
  total: 'total_count',
  first_stop: 'at_first_stop_count',
  conflicts: 'conflict_count',
  replacements: 'replacement_count',
  problems: 'problem_count',
  trip_conflicts: 'trip_conflict_count',
  disputed_stops: 'disputed_stop_count',
  shared_names: 'shared_name_count',
  kierab_contradictions: 'kierab_contradiction_count',
  shapes_changed: 'changed_shape_count',
  shapes_no_path: 'shape_without_path_count',
  stops_checked: 'checked_stop_count',
  passes: 'pass_count',
  journeys_without_key: 'journeys_without_trip_id_count',
  keys_observed: 'observed_trip_count',
  keys_in_register: 'trips_in_register_count',
  keys_outside_register: 'trips_outside_register_count',
  without_key: 'without_trip_id_count',
  line_names_with_unknown_places: 'route_names_with_unknown_places_count',
  offByOne: 'off_by_one_count',
  onTwin: 'on_twin_count',
  road_edges: 'road_edge_count',
  segments: 'segment_count',
  segments_changed: 'changed_segment_count',
  segments_no_path: 'segment_without_path_count',
  segments_outside_extract: 'segments_outside_extract_count',
  stops_off_shape: 'stops_off_shape_count',
  osm_refs: 'osm_ref_count',
  board_stops: 'board_stop_count',
  register_stops: 'register_stop_count',
  common: 'common_count',
  trips_changed: 'changed_trip_count',
  differences_total: 'difference_count',
  dangling_refs: 'dangling_ref_count',
};
for (const name of ['with_operator_trip_id', 'with_block_id', 'matched', 'unmatched', 'ambiguous', 'off_by_one', 'on_twin', 'broken', 'unrecognized',
  'compared', 'unchanged', 'changed', 'no_path', 'same_extract', 'outside_extract', 'both', 'any', 'block_id', 'operator_trip_id',
  'trips_outside_register', 'binding_mismatch', 'board_far_from_register', 'board_not_in_register', 'rozklad7xp_far_from_register', 'gps_far_from_stop',
  'repeated_stop', 'osm_same_ref_in_several_places', 'osm_far_from_register', 'osm_missing']) COUNT_NAMES[name] = `${name}_count`;

/** Godzina w odpowiedzi ma postać z GTFS (`HH:MM:SS`); raporty na dysku mają ją też do minuty. */
const reportValue = (v) => (typeof v === 'string' && /^\d{1,2}:\d\d$/.test(v) ? `${v.padStart(5, '0')}:00` : v);

function reportName(key, v) {
  if (typeof v === 'number' && Object.hasOwn(COUNT_NAMES, key)) return COUNT_NAMES[key];
  const rule = Object.hasOwn(REPORT_NAMES, key) ? REPORT_NAMES[key] : key;
  return typeof rule === 'function' ? rule(v) : rule;
}

function reportNames(value) {
  if (Array.isArray(value)) return value.map(reportNames);
  if (!isObject(value)) return reportValue(value);
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    let inner;
    if (key === 'status' && Object.hasOwn(REGISTER_STATUS, v)) inner = REGISTER_STATUS[v];
    else if (key === 'levels' && Array.isArray(v)) inner = v.map(Number);
    else inner = reportNames(v);
    out[reportName(key, v)] = inner;
  }
  return out;
}

/** Zmiana nazwy pól obiektu na miejscu w kolejności; pola bez reguły zostają. */
const rename = (o, names) => (isObject(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [names[k] ?? k, v])) : o);
const renameField = (list, from, to) => list?.map(({ [from]: v, ...rest }) => (v === undefined ? rest : { [to]: v, ...rest }));
const section = (sections, from, to) => Object.fromEntries(Object.entries(sections)
  .map(([k, s]) => [k, Array.isArray(s?.examples) ? { ...s, examples: renameField(s.examples, from, to) } : s]));

/** `reports/reconciliation.json` — sekcje ustaleń to `…_checks`: `trips`, `stops` i `routes` są w API listami. */
export function reconciliationKeys(report) {
  const { inputs, trips, stops, variants, lines, osm, summary, ...rest } = report;
  const out = reportNames(rest);
  if (inputs) {
    const { observations, ...others } = inputs;
    out.inputs = { ...reportNames(others), ...(observations ? { observation_logs: reportNames(observations) } : {}) };
  }
  if (trips) {
    out.trip_checks = reportNames(trips);
    if (out.trip_checks.stats) out.trip_checks.stats = rename(out.trip_checks.stats, { departures: 'departure_counts' });
  }
  if (stops) out.stop_checks = section(reportNames(stops), 'name', 'stop_name');
  if (variants) out.variant_checks = reportNames(variants);
  if (lines) out.route_checks = section(reportNames(lines), 'name', 'route_long_name');
  if (osm !== undefined) {
    const { stops: osmStops, shapes, ...others } = osm ?? {};
    out.osm = osm === null ? null : {
      ...reportNames(others),
      ...(osmStops ? { stop_checks: section(reportNames(osmStops), 'name', 'stop_name') } : {}),
      ...(shapes ? { shape_checks: reportNames(shapes) } : {}),
    };
  }
  // Kontrola, której nie było z czego policzyć, ma `null` pod tą samą nazwą co liczba.
  if (summary) out.summary = Object.fromEntries(Object.entries(summary).map(([k, v]) => [COUNT_NAMES[k] ?? `${k}_count`, v]));
  return out;
}

const FILE_DIFF = { identyczny: 'identical', zmieniony: 'changed', nowy: 'added', brak: 'removed' };
/** Liczniki pakietu NeTEx → nazwy obiektów w NeTEx. */
const NETEX_TYPES = {
  stop_places: 'StopPlace', lines: 'Line', routes: 'Route', journey_patterns: 'ServiceJourneyPattern', day_types: 'DayType', service_journeys: 'ServiceJourney', blocks: 'Block',
};

function derivedKeys(derived) {
  return Object.fromEntries(Object.entries(derived).map(([file, info]) => {
    if (!isObject(info?.counts)) return [file, reportNames(info)];
    const { counts: { dangling_refs: dangling, ...types }, ...rest } = info;
    return [file, { ...reportNames(rest), objects_by_type: rename(types, NETEX_TYPES), ...(dangling === undefined ? {} : { dangling_ref_count: dangling }) }];
  }));
}

/** Różnice wobec poprzedniego wydania: `trip_ids` i `stop_times` są gdzie indziej listami. */
function diffKeys(diff) {
  if (!isObject(diff)) return diff ?? null;
  const { files, trip_ids: tripIds, stop_times: stopTimes, ...rest } = diff;
  const out = reportNames(rest);
  if (files) out.files = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, FILE_DIFF[v] ?? v]));
  if (tripIds) out.trip_id_changes = reportNames(tripIds);
  if (stopTimes) {
    const { differences, ...others } = stopTimes;
    out.stop_time_changes = {
      ...rename(reportNames(others), { by_cause: 'differences_by_cause' }),
      ...(differences ? {
        differences: differences.map(({ old: before, new: after, fields, ...d }) => ({
          ...reportNames(d),
          ...(before === undefined ? {} : { old_stop_ids: before, new_stop_ids: after }),
          ...(fields ? { fields: Object.entries(fields).map(([field, v]) => ({ field, old: v.old, new: v.new })) } : {}),
        })),
      } : {}),
    };
  }
  return out;
}

const DROP = { was: 'previous_value', now: 'current_value' };
const dropKeys = (d) => ({ ...rename(reportNames(d), DROP), field: COUNT_NAMES[d.field] ?? d.field });

function gateKeys(gate) {
  if (!isObject(gate)) return gate ?? null;
  const out = reportNames(gate);
  if (gate.findings) out.findings = gate.findings.map((f) => ({ ...reportNames(f), ...(isObject(f.data) && 'was' in f.data ? { data: dropKeys(f.data) } : {}) }));
  if (gate.regression?.drops) out.regression.drops = gate.regression.drops.map(dropKeys);
  return out;
}

/** `reports/build.json` — liczby pakietu NeTEx zostają pod nazwami obiektów NeTEx. */
export function buildReportKeys(report) {
  const { valid, manifest, derived, release, package: pkg, counts, gate, diff, ...rest } = report;
  const out = reportNames(rest);
  if (release) Object.assign(out, { release: release.name ?? null, release_created: !!release.created, current: release.current ?? null });
  if (pkg) out.package = rename(reportNames(pkg), { name: 'release' });
  if (counts) out.counts = rename(reportNames(counts), { registers: 'register_counts' });
  if (gate !== undefined) out.gate = gateKeys(gate);
  if (diff !== undefined) out.diff = diffKeys(diff);
  if (valid) Object.assign(out, { feed_start_date: compactDate(valid.from), feed_end_date: compactDate(valid.to) });
  if (manifest) out.manifest = english(manifest, MANIFEST);
  if (derived) out.derived = derivedKeys(derived);
  return out;
}
