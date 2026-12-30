// Dziennik obserwacji (8.4, 11.7; CONTRACTS 10): wpis na wykonanie kursu (klucz + data
// obsługi) — pierwszy i ostatni odczyt, pojazdy, brygady, numery zadań, poziomy wiązania.
//
// Wejściem są wiersze archiwum RT w chwili zapisu (nowe odczyty), więc dziennik jest funkcją
// archiwum i odtwarza się z niego co do bajtu. Plik doby `<rt>/<slug>/observations/<doba>.json`
// zapisujemy atomowo najwyżej co 10 s (czasem pobrania migawki, nie zegarem procesu) i przy
// zamknięciu doby. Wykonanie bez wiązania rozpoznajemy po linii, wariancie i planowym starcie
// — z tego uzgadniacz wie o kursach jadących spoza rejestru (Załącznik D); pojazd bez planowego
// startu nie wskazuje wykonania, więc do dziennika nie trafia.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic } from '../lib/atomic.mjs';

export const LOG_VERSION = 2;
export const WRITE_EVERY_MS = 10_000;

const byText = (a, b) => String(a).localeCompare(String(b), 'pl', { numeric: true });

/** Identyfikator wykonania w obrębie doby albo `null` (brak planowego startu). */
export function journeyIdOf(row) {
  if (row.trip_id) return `k|${row.trip_id}`;
  if (!row.reported_start_time) return null;
  return `u|${row.route_short_name ?? ''}|${row.variant_id ?? ''}|${row.reported_start_time}`;
}

function newJourney(row) {
  return {
    trip_id: row.trip_id,
    route_id: row.route_id,
    route_short_name: row.route_short_name,
    variant_id: row.variant_id,
    // Start kursu z wydania, a bez wiązania — start podany przez pojazd.
    start_time: row.trip_id ? row.start_time : row.reported_start_time,
    first_ms: row.timestamp * 1000,
    last_ms: row.timestamp * 1000,
    readings: 0,
    vehicle_ids: [],
    block_ids: [],
    operator_trip_ids: [],
    levels: [],
    // Dopisek: planowe starty podane przez pojazdy — przy poziomie 3 różnią się od startu kursu,
    // a to jest ślad kursu jadącego spoza rejestru (Załącznik D).
    reported_start_times: [],
  };
}

const addSorted = (list, value, cmp) => {
  if (value === null || value === undefined || list.includes(value)) return;
  list.push(value);
  list.sort(cmp);
};

/** Dopisuje odczyt do wpisu wykonania (listy bez powtórzeń, posortowane — zapis deterministyczny). */
export function addReading(journey, row) {
  journey.first_ms = Math.min(journey.first_ms, row.timestamp * 1000);
  journey.last_ms = Math.max(journey.last_ms, row.timestamp * 1000);
  journey.readings++;
  addSorted(journey.vehicle_ids, row.vehicle_id, byText);
  addSorted(journey.block_ids, row.block_id, byText);
  addSorted(journey.operator_trip_ids, row.operator_trip_id, byText);
  addSorted(journey.levels, row.level, (a, b) => a - b);
  addSorted(journey.reported_start_times, row.reported_start_time, byText);
}

const journeyOrder = (a, b) => byText(a.start_time, b.start_time)
  || byText(a.route_short_name ?? '', b.route_short_name ?? '')
  || byText(a.trip_id ?? '', b.trip_id ?? '')
  || byText(a.variant_id ?? '', b.variant_id ?? '');

/** Postać pliku (CONTRACTS 10) z dziennika w pamięci. */
export function logDocument(log) {
  const doc = {
    v: LOG_VERSION,
    operator: log.operator,
    service_date: log.service_date,
    day_type: log.day_type,
    closed: log.closed,
    feed_version: log.feed_version,
    journeys: [...log.journeys.values()].sort(journeyOrder),
  };
  return doc;
}

/**
 * Dzienniki obserwacji jednego przewoźnika (`<rt>/<slug>/observations`).
 * @param {string} dir
 * @param {{slug: string}} opts
 */
export function openObservationLogs(dir, { slug }) {
  const logs = new Map(); // doba → dziennik w pamięci
  const file = (d) => path.join(dir, `${d}.json`);

  /** Dziennik z dysku; poprzedni kształt przelicza `upgrade.mjs`, tu jest błędem. */
  function read(d) {
    const doc = readJson(file(d), null);
    if (doc && doc.v !== LOG_VERSION) throw new Error(`dziennik obserwacji ${d}: kształt v${doc.v}, czytamy v${LOG_VERSION} (doby przelicza serwer przy starcie)`);
    return doc;
  }

  function load(d) {
    let log = logs.get(d);
    if (log) return log;
    const doc = read(d);
    log = {
      operator: slug,
      service_date: d,
      day_type: doc?.day_type ?? null,
      closed: Boolean(doc?.closed),
      feed_version: doc?.feed_version ?? null,
      journeys: new Map((doc?.journeys ?? []).map((j) => [journeyIdOf({ ...j, reported_start_time: j.start_time }), j])),
      dirty: false,
      lastWriteMs: null,
    };
    logs.set(d, log);
    return log;
  }

  /**
   * Nowe wiersze archiwum → wpisy wykonań ich dób obsługi.
   * @param {object[]} rows
   * @param {(date: string) => {dayType: string|null, feedVersion: string|null}} metaOf
   * @param {{filter?: (date: string) => boolean, isClosedDate?: (date: string) => boolean}} [opts]
   *   `isClosedDate` — doba już zamknięta (archiwum spakowane): odczyt jest spóźniony, nie otwiera dziennika na nowo
   */
  function add(rows, metaOf, { filter = null, isClosedDate = null } = {}) {
    const stats = { added: 0, late: 0, without_start: 0 };
    for (const row of rows) {
      const d = row.service_date;
      if (filter && !filter(d)) continue;
      const id = journeyIdOf(row);
      if (!id) {
        stats.without_start++;
        continue;
      }
      if (!logs.has(d) && isClosedDate?.(d)) {
        stats.late++;
        continue;
      }
      const log = load(d);
      if (log.closed) {
        stats.late++;
        continue;
      }
      const meta = metaOf(d);
      log.day_type = meta.dayType;
      log.feed_version = meta.feedVersion;
      if (!log.journeys.has(id)) log.journeys.set(id, newJourney(row));
      addReading(log.journeys.get(id), row);
      log.dirty = true;
      stats.added++;
    }
    return stats;
  }

  function write(log) {
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(file(log.service_date), logDocument(log));
    log.dirty = false;
  }

  /** Zapis zmienionych dzienników, najwyżej co 10 s na dziennik (chwila: czas migawki). */
  function flush(clockMs, { force = false } = {}) {
    for (const log of logs.values()) {
      if (!log.dirty) continue;
      if (!force && log.lastWriteMs !== null && clockMs - log.lastWriteMs < WRITE_EVERY_MS) continue;
      write(log);
      log.lastWriteMs = clockMs;
    }
  }

  /** Zamknięcie doby: ostatni zapis z `closed: true`; dziennik zostaje w pamięci tylko do odczytu. */
  function close(d, meta = null) {
    const log = load(d);
    if (log.closed && !log.dirty) return logDocument(log);
    if (meta) {
      log.day_type = meta.dayType ?? log.day_type;
      log.feed_version = meta.feedVersion ?? log.feed_version;
    }
    log.closed = true;
    write(log);
    // Zamknięte doby nie są potrzebne w pamięci — odczyt idzie z pliku.
    logs.delete(d);
    return read(d);
  }

  /** Dziennik doby w postaci pliku albo `null`. */
  function get(d) {
    if (logs.has(d)) return logDocument(logs.get(d));
    return read(d);
  }

  const openDates = () => [...logs.values()].filter((l) => !l.closed).map((l) => l.service_date).sort();

  /** Po restarcie: dzienniki niezamknięte z poprzedniego uruchomienia wracają do pamięci (do zamknięcia). */
  function loadOpen(filter = null) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    for (const n of names.sort()) {
      const d = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(n)?.[1];
      if (!d || logs.has(d) || (filter && !filter(d))) continue;
      const doc = read(d);
      if (doc && doc.closed === false) load(d);
    }
  }

  return { dir, add, flush, close, get, openDates, loadOpen, fileOf: file };
}
