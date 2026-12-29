// Adapter Rozkładu7xp — pobieranie (4.2). Adres bazowy, identyfikator klienta, numery typów dni
// (`LpDay`), odstęp między zapytaniami, limit czasu i ponowienia pochodzą z profilu przewoźnika;
// w kodzie nie ma wartości przewoźnika, także jako domyślnych.
//
// Adres strony jest jej tożsamością w archiwum (spis dokumentów, „ostatni udany wygrywa”), więc
// składamy go zawsze tak samo: `IDKlienta` pierwszy, dalej parametry w stałej kolejności — tak
// jak w archiwum pierwszej implementacji, które budowa czyta bez tłumaczenia.
import { fetchWithRetry, userAgent } from '../http.mjs';
import { formatHm } from '../../lib/time.mjs';
import { sourceOf } from './parse.mjs';

export const SOURCE = 'rozklad7xp';
/** Strony są HTML-em albo JSON-em podanym jako HTML — w spisie zapisujemy typ tak jak dotąd. */
export const CONTENT_TYPE = 'text/html';

function pageUrl(profile, file, params) {
  const src = sourceOf(profile);
  const q = new URLSearchParams({ IDKlienta: src.client_id });
  for (const [k, v] of params) q.append(k, String(v));
  return `${String(src.base_url).replace(/\/+$/, '')}/${file}?${q}`;
}

/**
 * Strony Rozkładu7xp z parametrami do spisu (`parametry` w rekordzie archiwum).
 * @returns {{stops, patterns, departures: (stopId, lpDay, minuteOfDay) => page, timetable: (stopId, line) => page}}
 *   gdzie `page = {url, params}`
 */
export function pages(profile) {
  const page = (file, params) => ({ url: pageUrl(profile, file, params), params: Object.fromEntries(params) });
  return {
    stops: () => page('data2json.php', [['co', 'stopsLatLng']]),
    patterns: () => page('data2json.php', [['co', 'linie']]),
    departures: (stopId, lpDay, minute) => page('rozQR.php', [['nrStop', stopId], ['LpDay', lpDay], ['Time', formatHm(minute * 60)]]),
    timetable: (stopId, line) => page('r7xp.php', [['cmd', 'rozID'], ['ID', stopId], ['IDLinii', line]]),
  };
}

/**
 * Jedno pobranie strony z ponowieniami według profilu; każda próba (także nieudana) idzie do
 * `onAttempt` — wywołujący zapisuje ją w archiwum, zanim cokolwiek z nią zrobi.
 * @returns {Promise<{ok, kind, status, body: Buffer|null, headers, error, durationMs, tMs}>}
 */
export function fetchPage(profile, brand, url, { onAttempt = () => {}, fetchImpl, sleep, now } = {}) {
  const http = sourceOf(profile).http;
  return fetchWithRetry(url, {
    timeoutMs: http.timeout_ms,
    retries: http.retries,
    backoffMs: http.backoff_ms,
    userAgent: userAgent(brand),
    onAttempt,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(sleep ? { sleep } : {}),
    ...(now ? { now } : {}),
  });
}
