// Punktualność (11.8) z archiwum RT.
//
// Jednostką jest **przejazd przez słupek**: zmiana następnego słupka związanego pojazdu to
// przejazd poprzedniego, z odchyłką z chwili tej zmiany. Punktualny przejazd mieści się
// w oknie [−60 s, +300 s] (jak w pierwszej implementacji). Zestawienie zakresu dób liczy
// medianę ze wszystkich przejazdów — z histogramów dób zapisanych przy zestawieniu doby —
// a nie średnią median (pierwsza implementacja uśredniała mediany dób).
//
// Plik doby i odpowiedzi `v1/history/*` mają ten sam kształt; linia to `route_id` z GTFS.
import fs from 'node:fs';
import path from 'node:path';
import { isoLocal, localParts } from '../lib/time.mjs';
import { currentRows, parseArchive } from './archive.mjs';
import { describeHistogram } from './stats.mjs';

/** Wersja kształtu zestawienia doby. */
export const PUNCTUALITY_VERSION = 3;

export const PUNCTUAL_MIN_S = -60;
export const PUNCTUAL_MAX_S = 300;

const byText = (a, b) => String(a).localeCompare(String(b), 'pl', { numeric: true });
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Przejazdy przez słupki z wierszy archiwum RT jednej doby (w kolejności pliku).
 * Łańcuch to pojazd na jednym wykonaniu (kurs + data obsługi); słupek liczy się raz na łańcuch
 * i tylko przy ruchu naprzód po kursie (`current_stop_sequence` rośnie) — skok wstecz albo słupek spoza
 * kursu nie jest przejazdem.
 */
export function passagesOf(rows, profile) {
  const chains = new Map();
  const out = [];
  for (const r of rows) {
    if (!r.trip_id) continue;
    const k = `${r.vehicle_id}|${r.trip_id}|${r.service_date}`;
    const seq = r.current_stop_sequence;
    const c = chains.get(k);
    if (!c) {
      chains.set(k, { seq, stop: r.stop_id, passed: new Set() });
      continue;
    }
    if (seq === c.seq) continue;
    const forward = Number.isInteger(c.seq) && Number.isInteger(seq) && seq > c.seq;
    if (forward && !c.passed.has(c.seq) && Number.isInteger(r.delay)) {
      c.passed.add(c.seq);
      out.push({
        vehicle_id: r.vehicle_id,
        trip_id: r.trip_id,
        service_date: r.service_date,
        route_id: r.route_id,
        stop_id: c.stop,
        stop_sequence: c.seq,
        delay: r.delay,
        timestamp: r.timestamp,
        hour: pad2(localParts(r.timestamp * 1000, profile.tz).hour),
      });
    }
    c.seq = seq;
    c.stop = r.stop_id;
  }
  return out;
}

const histogramOf = (delays) => {
  const h = new Map();
  for (const d of delays) h.set(d, (h.get(d) ?? 0) + 1);
  return h;
};
const histogramJson = (h) => Object.fromEntries([...h].sort((a, b) => a[0] - b[0]).map(([k, v]) => [String(k), v]));
const histogramFromJson = (o) => new Map(Object.entries(o ?? {}).map(([k, v]) => [Number(k), v]));
const isPunctual = (d) => d >= PUNCTUAL_MIN_S && d <= PUNCTUAL_MAX_S;
const minOf = (xs) => xs.reduce((m, x) => (x < m ? x : m), Infinity);
const maxOf = (xs) => xs.reduce((m, x) => (x > m ? x : m), -Infinity);

/** Statystyki przejazdów: czasy w sekundach, `punctual_percent` w procentach. */
export function statsOfHistogram(h) {
  const d = describeHistogram(h);
  let punctual = 0;
  for (const [v, n] of h) if (isPunctual(v)) punctual += n;
  const ratio = d.count ? punctual / d.count : null;
  return {
    observation_count: d.count,
    median: d.median === null ? null : Math.round(d.median),
    mean: d.mean === null ? null : Math.round(d.mean),
    p90: d.p90,
    min: d.min,
    max: d.max,
    punctual_percent: ratio === null ? null : Math.round(ratio * 100),
    punctual_count: punctual,
    punctual_ratio: ratio === null ? null : Math.round(ratio * 10000) / 10000,
  };
}
export const statsOf = (delays) => statsOfHistogram(histogramOf(delays));

function groupStats(passages, keyOf) {
  const groups = new Map();
  for (const p of passages) {
    const k = keyOf(p);
    if (k === null || k === undefined) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p.delay);
  }
  return Object.fromEntries([...groups].sort((a, b) => byText(a[0], b[0])).map(([k, v]) => [k, statsOf(v)]));
}

/**
 * Zestawienie doby (`v1/history/days/<doba>`).
 * @param {string} date doba archiwum
 * @param {object[]} rows wiersze archiwum RT tej doby
 * @param {{profile: object, builtMs: number|null, closed: boolean}} opts
 */
export function daySummary(date, rows, { profile, builtMs, closed }) {
  const passages = passagesOf(rows, profile);
  const delays = passages.map((p) => p.delay);
  const routes = new Map();
  for (const p of passages) {
    if (p.route_id === null || p.route_id === undefined) continue;
    if (!routes.has(p.route_id)) routes.set(p.route_id, []);
    routes.get(p.route_id).push(p.delay);
  }
  const times = passages.map((p) => p.timestamp * 1000);
  return {
    v: PUNCTUALITY_VERSION,
    service_date: date,
    built_at: builtMs === null ? null : isoLocal(builtMs, profile.tz),
    first_reading_at: times.length ? isoLocal(minOf(times), profile.tz) : null,
    last_reading_at: times.length ? isoLocal(maxOf(times), profile.tz) : null,
    punctuality: statsOf(delays),
    vehicle_count: new Set(passages.map((p) => p.vehicle_id)).size,
    trip_count: new Set(passages.map((p) => `${p.trip_id}|${p.service_date}`)).size,
    punctuality_by_route: groupStats(passages, (p) => p.route_id),
    punctuality_by_hour: groupStats(passages, (p) => p.hour),
    punctuality_by_stop: groupStats(passages, (p) => p.stop_id),
    closed,
    unit: 'stop_passage',
    punctual_window_s: [PUNCTUAL_MIN_S, PUNCTUAL_MAX_S],
    archive_row_count: rows.length,
    histogram: histogramJson(histogramOf(delays)),
    histogram_by_route: Object.fromEntries([...routes].sort((a, b) => byText(a[0], b[0])).map(([k, v]) => [k, histogramJson(histogramOf(v))])),
  };
}

/**
 * Zestawienie zakresu dób (`v1/history/summary`): mediana i udział
 * punktualnych ze wszystkich przejazdów zakresu (histogramy dób), nie ze średniej median.
 * @param {object[]} days zestawienia dób (`daySummary`) w zakresie
 */
export function rangeSummary(days, { from, to, routeId = null }) {
  const all = new Map();
  const byRoute = new Map();
  const merge = (target, h) => { for (const [k, n] of h) target.set(k, (target.get(k) ?? 0) + n); };
  for (const d of days) {
    for (const [r, h] of Object.entries(d.histogram_by_route)) {
      if (routeId !== null && r !== String(routeId)) continue;
      if (!byRoute.has(r)) byRoute.set(r, new Map());
      const hist = histogramFromJson(h);
      merge(byRoute.get(r), hist);
      merge(all, hist);
    }
  }
  const total = statsOfHistogram(all);
  return {
    from,
    to,
    day_count: days.length,
    observation_count: total.observation_count,
    route_id: routeId,
    punctuality: total,
    punctuality_by_route: Object.fromEntries([...byRoute].sort((a, b) => byText(a[0], b[0])).map(([r, h]) => {
      const s = statsOfHistogram(h);
      return [r, { observation_count: s.observation_count, median: s.median, punctual_percent: s.punctual_percent, p90: s.p90, punctual_ratio: s.punctual_ratio }];
    })),
    days: days.map((d) => {
      const s = routeId === null ? d.punctuality : statsOfHistogram(histogramFromJson(d.histogram_by_route[routeId]));
      return { service_date: d.service_date, observation_count: s.observation_count, median: s.median, punctual_percent: s.punctual_percent };
    }),
  };
}

/** Wiersze zamkniętej doby z archiwum `<rtDir>/archive/<doba>.jsonl.gz` albo `null`. */
export function readClosedDay(rtDir, day) {
  const file = path.join(rtDir, 'archive', `${day}.jsonl.gz`);
  if (!fs.existsSync(file)) return null;
  return currentRows(parseArchive(fs.readFileSync(file), { gz: true }), file);
}

/** Chwila zestawienia zamkniętej doby: ostatnie pobranie w archiwum (powtarzalne, nie zegar). */
export const builtMsOf = (rows) => (rows.length ? maxOf(rows.map((r) => r.fetched_ms)) : null);

/**
 * Dla zadania nocnego (`src/nightly.mjs`): zestawienie zamkniętej doby z archiwum RT.
 * Wydanie nie jest potrzebne — wiersz archiwum niesie pozycję słupka na kursie.
 */
export function punctualityOfDay({ day, rtDir, profile }) {
  const rows = readClosedDay(rtDir, day);
  if (!rows) return null;
  return daySummary(day, rows, { profile, builtMs: builtMsOf(rows), closed: true });
}
