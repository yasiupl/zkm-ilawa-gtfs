// Warstwa zgodności z dotychczasową produkcją (9.4): ścieżki wycofywane, wycofane i aliasy.
//
// Adresy raz opublikowane nie znikają bez zapowiedzi (N12). Ścieżka wycofywana odpowiada
// tak jak dotąd i mówi, czym ją zastąpić (`Deprecation`, `Sunset`, `Link`), ścieżka wycofana
// odpowiada 410 z `Link` do następcy, alias przekierowuje 308 do ścieżki kanonicznej.
// Treści dotychczasowe wyprowadzamy z rdzenia w pamięci — żadna nie ma własnego stanu.
import { httpDate } from './http.mjs';

/**
 * Data wycofania w nagłówku `Deprecation` (RFC 9745): dzień specyfikacji 1.0.0, która ogłasza
 * wycofanie ścieżek z tabeli 9.4. Jedna data dla wszystkich — pytanie w `.praca/pytania-SERWER.md`.
 */
export const DEPRECATED_SINCE = '2026-12-08';

export const deprecationValue = () => `@${Math.floor(Date.parse(`${DEPRECATED_SINCE}T00:00:00Z`) / 1000)}`;

/** `Sunset` (RFC 8594) z daty w konfiguracji instancji — koniec dnia ogłoszenia w UTC, jak dotąd. */
export const sunsetValue = (cfg) => httpDate(Date.parse(`${cfg.instance.sunset}T00:00:00Z`));

/** Nagłówki ścieżki wycofywanej. `successorUrl` — pełny adres następcy. Bez `Warning` (RFC 9111). */
export function deprecationHeaders(cfg, successorUrl) {
  return {
    Deprecation: deprecationValue(),
    Sunset: sunsetValue(cfg),
    Link: `<${successorUrl}>; rel="successor-version"`,
  };
}

/**
 * Następcy podścieżek `/ilsip/pass/*` — naśladowanie API przewoźnika znika od razu (N14),
 * a odbiorca dostaje wskazanie, gdzie jest ta sama informacja w standardzie.
 */
export function passSuccessor(rest) {
  const first = String(rest ?? '').split('/')[0];
  return {
    moving_vehicles: 'gtfs-rt/vehicle-positions.pb',
    stop_points: 'stops.geojson',
    lines: 'v1/variants',
    variants: 'v1/variants',
    day_types: 'gtfs/static.zip',
    msgs: 'gtfs-rt/alerts.pb',
    departures: 'siri/stop-monitoring',
  }[first] ?? 'docs/';
}

/**
 * Ścieżki wycofane (410). Wzorce względem prefiksu przewoźnika (albo korzenia dla przewoźnika
 * domyślnego); `successor` — ścieżka następcy względem prefiksu.
 */
export const GONE = [
  { re: /^\/gtfs\/compare\.json$/, successor: () => 'reports/build.json', why: 'porównanie z rozkładem „wyuczonym”, którego w tej wersji nie ma' },
  { re: /^\/ilsip\/pass(?:\/(?<rest>.*))?$/, successor: (p) => passSuccessor(p.rest), why: 'naśladowanie API przewoźnika z wartościami innymi niż oryginał' },
  { re: /^\/gtfs\/learned\.zip$/, successor: () => 'gtfs/static.zip', why: 'rozkład „wyuczony” z obserwacji nie jest publikowany — tylko wydanie po bramce' },
  { re: /^\/gtfs\/report\.json$/, successor: () => 'reports/build.json', why: 'raport zastąpiony raportem budowy' },
  { re: /^\/stops\.json$/, successor: () => 'stops.geojson', why: 'lista słupków jest w GTFS i w GeoJSON' },
  { re: /^\/stops\.csv$/, successor: () => 'gtfs/static.zip', why: 'lista słupków jest w GTFS' },
  { re: /^\/api(?:\/(?<rest>.*))$/, successor: () => 'docs/', why: 'surowe odpowiedzi źródła nie są udostępniane' },
];

/**
 * Aliasy → 308 do ścieżki kanonicznej. Pierwsze siedem wymienia tabela 9.4; pozostałe to
 * aliasy z kodu pierwszej implementacji, których tabela nie wymienia (pytanie w `.praca`).
 */
export const ALIASES = [
  { re: /^\/live\.json$/, target: () => 'v1/vehicles' },
  { re: /^\/trasy\.geojson$/, target: () => 'routes.geojson' },
  { re: /^\/gtfs\/wydania\.json$/, target: () => 'gtfs/releases.json' },
  { re: /^\/gtfs-rt\/archiwum$/, target: () => 'gtfs-rt/archive' },
  { re: /^\/gtfs-rt\/archiwum\/(?<file>[^/]+)$/, target: (p) => `gtfs-rt/archive/${p.file}` },
  { re: /^\/v1\/courses$/, target: () => 'v1/kursy' },
  { re: /^\/gtfs\.zip$/, target: () => 'gtfs/static.zip' },
  { re: /^\/pass(?:\/(?<rest>.*))?$/, target: (p) => `ilsip/pass${p.rest ? `/${p.rest}` : ''}` },
  // z kodu pierwszej implementacji
  { re: /^\/gtfs-rt\/(?<feed>vehicle-positions|trip-updates|alerts)$/, target: (p) => `gtfs-rt/${p.feed}.pb` },
  { re: /^\/siri\/(?<kind>vehicle-monitoring|stop-monitoring)\.json$/, target: (p) => `siri/${p.kind}` },
  { re: /^\/netex$/, target: () => 'netex.xml' },
  { re: /^\/health$/, target: () => 'status' },
  { re: /^\/index\.html$/, target: () => '' },
  { re: /^\/openapi\.yml$/, target: () => 'openapi.yaml' },
  { re: /^\/api$/, target: () => 'docs/' },
  { re: /^\/gtfs-rt\/archive\/(?<date>\d{4}-\d{2}-\d{2})(?:\.jsonl)?$/, target: (p) => `gtfs-rt/archive/${p.date}.jsonl.gz` },
];

/** Dopasowanie ścieżki do listy wzorców: `{entry, params}` albo `null`. */
export function matchList(list, p) {
  for (const entry of list) {
    const m = entry.re.exec(p);
    if (m) return { entry, params: m.groups ?? {} };
  }
  return null;
}
