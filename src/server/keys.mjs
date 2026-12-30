// Angielskie nazwy pól w odpowiedziach (9.2, N17).
//
// Pliki na dysku (indeks wydań, zestawienia dób) mają polskie nazwy i zostają w swoim
// kształcie: czytają je też zadanie nocne i odtwarzanie. Nazwy zamieniamy przy wydawaniu
// odpowiedzi; polskich odpowiedź nie zawiera. Własny kształt mają tylko ścieżki wycofywane (9.4).

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Ten sam słownik dla każdej wartości obiektu, którego klucze są danymi (linia, godzina, słupek). */
const eachValue = (names) => (o) => (isObject(o) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, english(v, names)])) : o);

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

/** Opis indeksu w odpowiedzi: ten z pliku na dysku wymienia nazwy pól z pliku. */
export const RELEASES_DESCRIPTION = 'Archiwum wydań GTFS: co i kiedy opublikowaliśmy. Nazwa wydania to początek ważności rozkładu i skrót treści paczki. Pole "current" wskazuje bieżące wydanie, "url" podaje adres paczki. Wydania nie są usuwane ani nadpisywane.';

/** `gtfs/releases.json` */
export const RELEASES = {
  _opis: 'description',
  aktualne: 'current',
  wydan: 'count',
  wydania: ['releases', {
    wersja: 'version',
    plik: 'file',
    bajtow: 'bytes',
    skrotTresci: 'content_hash',
    opublikowane: 'published_at',
    liczby: ['counts', { przystankow: 'stops', linii: 'routes', kursow: 'trips', odjazdow: 'stop_times', uslug: 'services', ksztaltow: 'shapes' }],
    manifest: ['manifest', {
      waznyOd: 'valid_from',
      pobrano: 'fetched_at',
      kursow: 'trips',
      rejestrPrzystankow: 'stop_register',
      rejestrKursow: 'trip_register',
      zArchiwum: 'from_archive',
    }],
    bramka: ['gate', {
      publikuj: 'publish',
      bledow: 'errors',
      ostrzezen: 'warnings',
      kontrola_zewnetrzna: ['external_check', { odjazdow: 'departures', zgodnych: 'matched', urwanych: 'broken' }],
    }],
    przejete: ['imported', { z: 'source', kiedy: 'at', plik_skrot: 'file_hash', plik_bajtow: 'file_bytes', zgodny_z_plikiem: 'matches_file', uwaga: 'note' }],
  }],
};

/** `gtfs-rt/archive` — obok listy `days[]`, która jest po angielsku od początku. */
export const ARCHIVE = {
  wlaczone: 'enabled',
  dni: 'dates',
  od: 'from',
  do: 'to',
  bajtow: 'bytes',
  zapisanychWTymUruchomieniu: 'written_this_run',
  blad: 'error',
};

/** `v1/history/days` */
export const HISTORY_DAYS = {
  dni: 'day_count',
  od: 'from',
  do: 'to',
  zapisanychObserwacji: 'observations_written',
  pominietych: 'duplicates_skipped',
  dniSurowych: 'raw_days',
  blad: 'error',
};

/** Statystyki punktualności: czasy w sekundach, `punctual_percent` w procentach. */
const STATS = { obserwacji: 'observations', mediana: 'median', srednia: 'mean', punktualnosc: 'punctual_percent' };

/** `v1/history/days/<data>` */
export const HISTORY_DAY = {
  dzien: 'service_date',
  zbudowano: 'built_at',
  zakres: ['range', { od: 'from', do: 'to' }],
  razem: ['total', STATS],
  pojazdow: 'vehicles',
  kursow: 'trips',
  linie: ['lines', eachValue(STATS)],
  godziny: ['hours', eachValue(STATS)],
  przystanki: ['stops', eachValue(STATS)],
};

/** `v1/history/summary` */
export const HISTORY_SUMMARY = {
  od: 'from',
  do: 'to',
  dni: 'day_count',
  obserwacji: 'observations',
  linie: ['lines', eachValue(STATS)],
  dniSzczegolowo: ['days', { dzien: 'service_date', ...STATS }],
  razem: ['total', STATS],
};

const MODULE = { wlaczone: 'enabled', profil: 'profile', sciezki: 'paths', sciezka: 'path', wlasnyStan: 'own_state' };

/** `/status`: nazwy do zamiany są tylko wewnątrz czterech bloków. */
export function statusKeys(status) {
  const out = { ...status };
  for (const [block, names] of [['matched', { poziomy: 'levels' }], ['releases', { wydan: 'count', aktualne: 'current' }], ['siri', MODULE], ['netex', MODULE]]) {
    if (Object.hasOwn(out, block)) out[block] = english(out[block], names);
  }
  return out;
}

/** `reports/reconciliation.json`: licznik propozycji według pewności. */
export function reconciliationKeys(report) {
  const stats = report?.trips?.stats;
  if (!stats?.proposals) return report;
  const proposals = english(stats.proposals, { wysoka: 'high', niska: 'low', 'tylko-człowiek': 'human_only', informacja: 'information' });
  return { ...report, trips: { ...report.trips, stats: { ...stats, proposals } } };
}
