// Adapter systemu tablic przystankowych — pobieranie (4.2).
//
// Adres bazowy i identyfikator przewoźnika w systemie tablic pochodzą z profilu; limit czasu,
// liczba ponowień i odstęp między nimi — też. Każda próba (także ponowienie) wychodzi do
// wywołującego już sklasyfikowana, żeby trafiła do archiwum, zanim cokolwiek z nią zrobimy
// (zasada 5): status, nagłówki, a przy porażce pierwsze bajty treści.
//
// Odpowiedź 200, która nie jest JSON-em (strona błędu pośrednika, portal logowania), jest
// nieudanym pobraniem, nie pustą listą. Ponawia ją dopiero kolejny cykl — klient HTTP ponawia
// tylko błędy sieci i statusy ≠ 200.
import { fetchWithRetry, userAgent } from '../http.mjs';
import { compactDate } from '../../lib/time.mjs';
import { SOURCE, sourceProfile } from './parse.mjs';

export { SOURCE };

const HEAD_BYTES = 512;
export const CONTENT_TYPE = 'application/json';

const seg = (v) => encodeURIComponent(String(v));

/**
 * Ścieżki systemu tablic dla przewoźnika z profilu (bez adresu bazowego) — te same, pod którymi
 * strumień leży w archiwum (`moving_vehicles/<c>`, `msgs/<c>`).
 */
export function epasazerPaths(profile) {
  const c = seg(sourceProfile(profile).carrier);
  return {
    vehicles: () => `moving_vehicles/${c}`,
    messages: () => `msgs/${c}`,
    stopPoints: () => `stop_points/${c}`,
    stopPointsByVariant: (variantId) => `stop_points/${c}/by_variant/${seg(variantId)}`,
    lines: () => `lines/${c}`,
    variants: (lineId) => `variants/${c}/line_id/${seg(lineId)}`,
    dayTypes: () => `day_types/${c}`,
    /** @param {string} stopRaw identyfikator słupka w postaci źródła (`00501`) @param {string} date `YYYY-MM-DD` */
    departuresDate: (stopRaw, date) => `departures/date/${c}/${seg(stopRaw)}/${compactDate(date)}`,
  };
}

/** Pełny adres ścieżki — tak zapisujemy go w archiwum (rekord niesie pełny adres, 4.2). */
export function epasazerUrl(profile, path) {
  return `${sourceProfile(profile).base_url.replace(/\/+$/, '')}/${path}`;
}

/** Ścieżka z pełnego adresu (do odczytu archiwum dokumentów); `null`, gdy adres jest spoza źródła. */
export function epasazerPathOf(profile, url) {
  const base = `${sourceProfile(profile).base_url.replace(/\/+$/, '')}/`;
  return typeof url === 'string' && url.startsWith(base) ? url.slice(base.length) : null;
}

/**
 * Jedno pobranie ścieżki z ponowieniami według profilu.
 *
 * `onAttempt` dostaje każdą próbę: `{path, url, attempt, ok, kind: 'ok'|'error'|'timeout',
 * status, raw: Buffer|null, body, error, head, headers, durationMs, tMs}` — `body` to odczytany
 * JSON tylko przy udanej próbie. Wynik to ostatnia próba w tej samej postaci.
 *
 * @param {object} profile profil przewoźnika
 * @param {object} brand  wydawca — kontakt do nagłówka `User-Agent` (4.2)
 * @param {string} path   ścieżka z `epasazerPaths`
 * @param {{expect?: 'array'|null, onAttempt?: Function, fetchImpl?: Function, sleep?: Function, now?: Function}} [opts]
 *   `expect: 'array'` — odpowiedź innego kształtu jest nieudanym pobraniem (pojazdy: migawka
 *   nie może dostać śmieci w miejsce listy)
 */
export async function fetchEpasazer(profile, brand, path, { expect = null, onAttempt = () => {}, fetchImpl, sleep, now } = {}) {
  const src = sourceProfile(profile);
  const url = epasazerUrl(profile, path);
  let last = null;
  const classify = (a) => {
    let { ok, kind, error } = a;
    let body;
    if (ok) {
      try {
        body = JSON.parse(a.body.toString('utf8'));
      } catch {
        ok = false;
        kind = 'error';
        error = 'odpowiedź nie jest JSON-em';
      }
      if (ok && expect === 'array' && !Array.isArray(body)) {
        ok = false;
        kind = 'error';
        error = 'odpowiedź nie jest listą';
      }
    }
    return {
      path,
      url,
      attempt: a.attempt,
      ok,
      kind,
      status: a.status,
      raw: a.body,
      body: ok ? body : undefined,
      error: ok ? null : error,
      head: !ok && a.body && a.body.length ? a.body.subarray(0, HEAD_BYTES).toString('utf8') : null,
      headers: a.headers,
      durationMs: a.durationMs,
      tMs: a.tMs,
    };
  };
  await fetchWithRetry(url, {
    timeoutMs: src.http.timeout_ms,
    retries: src.http.retries,
    backoffMs: src.http.backoff_ms,
    userAgent: userAgent(brand),
    fetchImpl,
    sleep,
    now,
    onAttempt: (a) => {
      last = classify(a);
      onAttempt(last);
    },
  });
  return last;
}
