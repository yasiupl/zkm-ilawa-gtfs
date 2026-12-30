// Angielskie nazwy pól w odpowiedziach (9.2, N17).
//
// Zasada nazw: jedna rzecz ma jedną nazwę, tę z GTFS (potem GTFS-RT, potem TIDES); własną tylko
// wtedy, gdy żaden z nich jej nie ma. Indeks wydań i raport uzgadniacza mają na dysku nazwy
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
  kursow: 'trips',
  rejestrPrzystankow: 'stop_register',
  rejestrKursow: 'trip_register',
  zArchiwum: 'from_archive',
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
    liczby: ['counts', { przystankow: 'stops', linii: 'routes', kursow: 'trips', odjazdow: 'stop_times', uslug: 'services', ksztaltow: 'shapes' }],
    manifest: ['manifest', MANIFEST],
    bramka: ['gate', {
      publikuj: 'publish',
      bledow: 'errors',
      ostrzezen: 'warnings',
      kontrola_zewnetrzna: ['external_check', { odjazdow: 'departures', zgodnych: 'matched', urwanych: 'broken' }],
    }],
    przejete: ['imported', { z: 'source', kiedy: 'at', plik_skrot: 'file_hash', plik_bajtow: 'file_bytes', zgodny_z_plikiem: 'matches_file', uwaga: 'note' }],
  }],
};

const stringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
/** Lista napisów to identyfikatory, liczba i lista obiektów to co innego — zostają. */
const ids = (name, own) => (v) => (stringList(v) ? name : own);

/** Nazwy wewnętrzne raportów diagnostycznych → nazwy w odpowiedzi; na każdym poziomie raportu. */
const REPORT_NAMES = {
  line: 'route_short_name',
  trips_by_line: 'trips_by_route',
  by_line: 'by_route',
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
  direction: 'direction_id',
  expected_direction: 'expected_direction_id',
  dayType: 'day_type',
  planned_start: 'start_time',
  brigades: 'block_ids',
  tasks: 'operator_trip_ids',
  vehicles: ids('vehicle_ids', 'vehicles'),
  offByOne: 'off_by_one',
  onTwin: 'on_twin',
  blockId: 'element_id',
  journeys_without_key: 'journeys_without_trip_id',
  keys_observed: 'trips_observed',
  keys_in_register: 'trips_in_register',
  keys_outside_register: 'trips_outside_register',
  without_key: 'without_trip_id',
  departures_without_key: 'departures_without_trip_id',
  nearest_register_keys: 'nearest_in_register',
  several_brigades: 'several_block_ids',
  several_tasks: 'several_operator_trip_ids',
  several_vehicles: 'several_vehicle_ids',
  task_on_several_keys: 'operator_trip_id_on_several_trips',
  line_names_with_unknown_places: 'route_names_with_unknown_places',
  // licznik propozycji według pewności
  wysoka: 'high',
  niska: 'low',
  'tylko-człowiek': 'human_only',
  informacja: 'information',
};

function reportNames(value) {
  if (Array.isArray(value)) return value.map(reportNames);
  if (!isObject(value)) return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    const rule = Object.hasOwn(REPORT_NAMES, key) ? REPORT_NAMES[key] : key;
    out[typeof rule === 'function' ? rule(v) : rule] = key === 'status' && Object.hasOwn(REGISTER_STATUS, v) ? REGISTER_STATUS[v] : reportNames(v);
  }
  return out;
}

const renameField = (list, from, to) => list?.map(({ [from]: v, ...rest }) => (v === undefined ? rest : { [to]: v, ...rest }));
const section = (sections, from, to) => Object.fromEntries(Object.entries(sections)
  .map(([k, s]) => [k, Array.isArray(s?.examples) ? { ...s, examples: renameField(s.examples, from, to) } : s]));

/** `reports/reconciliation.json` */
export function reconciliationKeys(report) {
  const { lines, stops, ...rest } = report;
  return {
    ...reportNames(rest),
    ...(stops ? { stops: section(reportNames(stops), 'name', 'stop_name') } : {}),
    ...(lines ? { routes: section(reportNames(lines), 'name', 'route_long_name') } : {}),
  };
}

const FILE_DIFF = { identyczny: 'identical', zmieniony: 'changed', nowy: 'added', brak: 'removed' };

/** `reports/build.json` — liczby pakietu NeTEx zostają w nazwach NeTEx. */
export function buildReportKeys(report) {
  const { valid, manifest, derived, ...rest } = report;
  const out = reportNames(rest);
  if (valid) Object.assign(out, { feed_start_date: compactDate(valid.from), feed_end_date: compactDate(valid.to) });
  if (manifest) out.manifest = english(manifest, MANIFEST);
  if (out.diff?.files) out.diff.files = Object.fromEntries(Object.entries(out.diff.files).map(([k, v]) => [k, FILE_DIFF[v] ?? v]));
  if (derived) out.derived = derived;
  return out;
}
