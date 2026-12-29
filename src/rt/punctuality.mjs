// Punktualność (11.8) z archiwum RT.
//
// Jednostką jest **przejazd przez słupek**: zmiana następnego słupka związanego pojazdu to
// przejazd poprzedniego, z odchyłką z chwili tej zmiany. Punktualny przejazd mieści się
// w oknie [−60 s, +300 s] (jak w pierwszej implementacji). Zestawienie zakresu dób liczy
// medianę ze wszystkich przejazdów — z histogramów dób zapisanych przy zestawieniu doby —
// a nie średnią median (pierwsza implementacja uśredniała mediany dób).
//
// Kształty odpowiedzi `v1/history/*` są dotychczasowe (polskie pola), z dopiskami po angielsku.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { isoLocal, localParts } from '../lib/time.mjs';
import { describeHistogram } from './stats.mjs';

export const PUNCTUAL_MIN_S = -60;
export const PUNCTUAL_MAX_S = 300;

const byText = (a, b) => String(a).localeCompare(String(b), 'pl', { numeric: true });
const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Przejazdy przez słupki z wierszy archiwum RT jednej doby (w kolejności pliku).
 * Łańcuch to pojazd na jednym wykonaniu (kurs + data obsługi); słupek liczy się raz na łańcuch
 * i tylko przy ruchu naprzód po kursie (`next_stop_seq` rośnie) — skok wstecz albo słupek spoza
 * kursu nie jest przejazdem.
 */
export function passagesOf(rows, profile) {
  const chains = new Map();
  const out = [];
  for (const r of rows) {
    if (!r.trip) continue;
    const k = `${r.vehicle}|${r.trip}|${r.service_date}`;
    const c = chains.get(k);
    if (!c) {
      chains.set(k, { seq: r.next_stop_seq, stop: r.next_stop, passed: new Set() });
      continue;
    }
    if (r.next_stop_seq === c.seq) continue;
    const forward = Number.isInteger(c.seq) && Number.isInteger(r.next_stop_seq) && r.next_stop_seq > c.seq;
    if (forward && !c.passed.has(c.seq) && Number.isInteger(r.delay)) {
      c.passed.add(c.seq);
      out.push({
        vehicle: r.vehicle,
        trip: r.trip,
        service_date: r.service_date,
        line: r.line,
        stop: c.stop,
        seq: c.seq,
        delay: r.delay,
        read_ms: r.read_ms,
        hour: pad2(localParts(r.read_ms, profile.tz).hour),
      });
    }
    c.seq = r.next_stop_seq;
    c.stop = r.next_stop;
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

/** Statystyki w dotychczasowym kształcie (`obserwacji, mediana, srednia, p90, min, max, punktualnosc` w %) + dopiski. */
export function statsOfHistogram(h) {
  const d = describeHistogram(h);
  let punctual = 0;
  for (const [v, n] of h) if (isPunctual(v)) punctual += n;
  const ratio = d.count ? punctual / d.count : null;
  return {
    obserwacji: d.count,
    mediana: d.median === null ? null : Math.round(d.median),
    srednia: d.mean === null ? null : Math.round(d.mean),
    p90: d.p90,
    min: d.min,
    max: d.max,
    punktualnosc: ratio === null ? null : Math.round(ratio * 100),
    punctual,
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
 * Zestawienie doby (dotychczasowy kształt `v1/history/days/<doba>`).
 * @param {string} date doba archiwum
 * @param {object[]} rows wiersze archiwum RT tej doby
 * @param {{profile: object, builtMs: number|null, closed: boolean}} opts
 */
export function daySummary(date, rows, { profile, builtMs, closed }) {
  const passages = passagesOf(rows, profile);
  const delays = passages.map((p) => p.delay);
  const lines = new Map();
  for (const p of passages) {
    if (p.line === null || p.line === undefined) continue;
    if (!lines.has(p.line)) lines.set(p.line, []);
    lines.get(p.line).push(p.delay);
  }
  const times = passages.map((p) => p.read_ms);
  return {
    dzien: date,
    zbudowano: builtMs === null ? null : isoLocal(builtMs, profile.tz),
    zakres: times.length
      ? { od: isoLocal(minOf(times), profile.tz), do: isoLocal(maxOf(times), profile.tz) }
      : { od: null, do: null },
    razem: statsOf(delays),
    pojazdow: new Set(passages.map((p) => p.vehicle)).size,
    kursow: new Set(passages.map((p) => `${p.trip}|${p.service_date}`)).size,
    linie: groupStats(passages, (p) => p.line),
    godziny: groupStats(passages, (p) => p.hour),
    przystanki: groupStats(passages, (p) => p.stop),
    // ——— dopiski 1.0.0 ———
    service_date: date,
    closed,
    unit: 'stop_passage',
    punctual_window_s: [PUNCTUAL_MIN_S, PUNCTUAL_MAX_S],
    archive_rows: rows.length,
    histograms: {
      all: histogramJson(histogramOf(delays)),
      lines: Object.fromEntries([...lines].sort((a, b) => byText(a[0], b[0])).map(([k, v]) => [k, histogramJson(histogramOf(v))])),
    },
  };
}

/**
 * Zestawienie zakresu dób (dotychczasowy kształt `v1/history/summary`): mediana i udział
 * punktualnych ze wszystkich przejazdów zakresu (histogramy dób), nie ze średniej median.
 * @param {object[]} days zestawienia dób (`daySummary`) w zakresie
 */
export function rangeSummary(days, { from, to, line = null }) {
  const all = new Map();
  const byLine = new Map();
  const merge = (target, h) => { for (const [k, n] of h) target.set(k, (target.get(k) ?? 0) + n); };
  for (const d of days) {
    for (const [l, h] of Object.entries(d.histograms?.lines ?? {})) {
      if (line !== null && String(l) !== String(line)) continue;
      if (!byLine.has(l)) byLine.set(l, new Map());
      const hist = histogramFromJson(h);
      merge(byLine.get(l), hist);
      merge(all, hist);
    }
  }
  const total = statsOfHistogram(all);
  return {
    od: from,
    do: to,
    dni: days.length,
    obserwacji: total.obserwacji,
    linie: Object.fromEntries([...byLine].sort((a, b) => byText(a[0], b[0])).map(([l, h]) => {
      const s = statsOfHistogram(h);
      return [l, { obserwacji: s.obserwacji, mediana: s.mediana, punktualnosc: s.punktualnosc, p90: s.p90, punctual_ratio: s.punctual_ratio }];
    })),
    dniSzczegolowo: days.map((d) => {
      const s = line === null ? d.razem : statsOfHistogram(histogramFromJson(d.histograms?.lines?.[line]));
      return { dzien: d.dzien, obserwacji: s.obserwacji, mediana: s.mediana, punktualnosc: s.punktualnosc };
    }),
    // ——— dopiski 1.0.0 ———
    line,
    razem: total,
  };
}

/** Wiersze zamkniętej doby z archiwum `<rtDir>/archive/<doba>.jsonl.gz` albo `null`. */
export function readClosedDay(rtDir, day) {
  const file = path.join(rtDir, 'archive', `${day}.jsonl.gz`);
  if (!fs.existsSync(file)) return null;
  const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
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
