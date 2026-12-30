// Przeliczenie danych RT z poprzedniego kształtu (`v: 1`) na bieżący: archiwum, dziennik
// obserwacji, zestawienia punktualności.
//
// Zmieniają się nazwy pól, nie treść: jedna rzecz ma wszędzie tę samą nazwę co w GTFS i GTFS-RT.
// Wiązań nie liczymy od nowa (odtworzenie z archiwum surowego mogłoby dać inne niż w dniu
// zapisu). Dochodzi jedno pole, `route_id`, z wydania obowiązującego w danej dobie.
//
// Uruchamia je serwer przed silnikiem RT, bo jest jedynym pisarzem klasy C (11.7). Oryginał
// każdego pliku zostaje w `<rt>/<slug>/{archive,observations,punctuality}-v1/` (NF8), zapis jest
// atomowy, a drugie uruchomienie nic nie zmienia — przerwane dokończy się przy następnym starcie.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { readJson, writeFileAtomic, writeJsonAtomic } from '../lib/atomic.mjs';
import { localKey } from '../key.mjs';
import { openRtArchive, packDay, ROW_VERSION, routeIdOf } from './archive.mjs';
import { releaseForDay } from '../releases/store.mjs';
import { LOG_VERSION } from './observations.mjs';
import { builtMsOf, daySummary, PUNCTUALITY_VERSION } from './punctuality.mjs';

const PEEK_BYTES = 65536;
const LOG_FILE = /^(\d{4}-\d{2}-\d{2})\.json$/;

const localTrip = (trip) => (trip === null || trip === undefined ? null : localKey(trip));

/** `route_id` wiersza; kurs spoza wydania tej doby (podmiana w ciągu dnia) — po numerze linii. */
const routeOf = (schedule, tripId, line) => routeIdOf(schedule, { tripId, line }) ?? routeIdOf(schedule, { tripId: null, line });

/** Wiersz archiwum `v: 1` → bieżący. Pomija `t` (to samo co `fetched_ms`) i dawny blok `pojazdy`. */
export function upgradeRow(row, schedule) {
  if (row.v === ROW_VERSION) return row;
  if (row.v !== 1) throw new Error(`nieznany kształt wiersza archiwum: v${row.v}`);
  if (row.read_ms % 1000 !== 0) throw new Error(`czas odczytu ${row.read_ms} nie jest pełną sekundą`);
  const tripId = localTrip(row.trip);
  return {
    v: ROW_VERSION,
    service_date: row.service_date,
    trip_id: tripId,
    level: row.level,
    reason: row.reason,
    vehicle_id: row.vehicle,
    route_id: routeOf(schedule, tripId, row.line),
    route_short_name: row.line,
    variant_id: row.variant,
    operator_trip_id: row.task,
    block_id: row.brigade,
    latitude: row.lat,
    longitude: row.lon,
    delay: row.delay,
    delay_rejected: row.delay_rejected,
    stop_id: row.next_stop,
    current_stop_sequence: row.next_stop_seq,
    reported_start_time: row.planned_start,
    start_time: row.start_time,
    timestamp: row.read_ms / 1000,
    fetched_ms: row.fetched_ms,
  };
}

/** Dziennik obserwacji `v: 1` → bieżący. */
export function upgradeLog(doc, schedule) {
  if (doc.v === LOG_VERSION) return doc;
  if (doc.v !== 1) throw new Error(`nieznany kształt dziennika obserwacji: v${doc.v}`);
  return {
    ...doc,
    v: LOG_VERSION,
    journeys: doc.journeys.map((j) => {
      const tripId = j.key ?? localTrip(j.trip);
      return {
        trip_id: tripId,
        route_id: routeOf(schedule, tripId, j.line),
        route_short_name: j.line,
        variant_id: j.variant,
        start_time: j.planned_start,
        first_ms: j.first_ms,
        last_ms: j.last_ms,
        readings: j.readings,
        vehicle_ids: j.vehicles,
        block_ids: j.brigades,
        operator_trip_ids: j.tasks,
        levels: j.levels,
        reported_start_times: j.reported_starts ?? [],
      };
    }),
  };
}

/** Kształt zamkniętej doby z jej pierwszego wiersza — bez rozpakowania całego pliku. */
function packedVersion(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(PEEK_BYTES);
    const head = buf.subarray(0, fs.readSync(fd, buf, 0, PEEK_BYTES, 0));
    const text = zlib.gunzipSync(head, { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString('utf8');
    return JSON.parse(text.slice(0, text.indexOf('\n'))).v;
  } finally {
    fs.closeSync(fd);
  }
}

/** Kopia oryginału obok; inna treść pod tą samą nazwą nie nadpisuje wcześniejszej kopii. */
function keepOriginal(file, dir) {
  const data = fs.readFileSync(file);
  let to = path.join(dir, path.basename(file));
  if (fs.existsSync(to)) {
    if (fs.readFileSync(to).equals(data)) return;
    to = `${to}.${crypto.createHash('sha256').update(data).digest('hex').slice(0, 8)}`;
  }
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(to, data);
}

/**
 * Przelicza wszystko, co w `<rt>/<slug>` ma poprzedni kształt.
 * @param {object} p
 * @param {object} p.profile
 * @param {string} p.rtDir
 * @param {{index: () => object, read: (version: string) => Buffer}} p.releases archiwum wydań
 * @param {Function} p.loadSchedule
 * @param {object} [p.log]
 * @returns {{archive: number, rows: number, rows_without_route: number, observations: number, punctuality: number, failed: number}}
 */
export function upgradeRtData({ profile, rtDir, releases, loadSchedule, log = null }) {
  const scheduleOf = scheduleByDay({ releases, loadSchedule, profile });
  const out = { archive: 0, rows: 0, rows_without_route: 0, observations: 0, punctuality: 0, failed: 0 };
  const dirOf = (what) => path.join(rtDir, what);
  const archive = openRtArchive(dirOf('archive'), { profile });
  // Jeden nieczytelny plik nie może zatrzymać pozostałych; zostaje w starym kształcie, a jego
  // czytanie jest jawnym błędem.
  const each = (what, name, fn) => {
    try {
      fn();
    } catch (e) {
      out.failed++;
      log?.error?.('upgrade', e, { what, file: name });
    }
  };

  for (const { date, closed } of archive.dayInfo()) {
    each('archive', date, () => {
      const file = closed ? archive.fileOf(date) : archive.plainFileOf(date);
      if (closed && packedVersion(file) === ROW_VERSION) return;
      const old = archive.readAnyRows(date);
      if (old.every((r) => r.v === ROW_VERSION)) return;
      const schedule = scheduleOf(date);
      const rows = old.map((r) => upgradeRow(r, schedule));
      const text = Buffer.from(rows.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
      keepOriginal(file, dirOf('archive-v1'));
      writeFileAtomic(file, closed ? packDay(text) : text);
      out.archive++;
      out.rows += rows.length;
      out.rows_without_route += rows.filter((r) => r.route_id === null).length;
    });
  }

  const names = (what) => {
    try {
      return fs.readdirSync(dirOf(what)).filter((n) => LOG_FILE.test(n)).sort();
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  };
  for (const name of names('observations')) {
    each('observations', name, () => {
      const file = path.join(dirOf('observations'), name);
      const doc = readJson(file);
      if (doc.v === LOG_VERSION) return;
      const next = upgradeLog(doc, scheduleOf(LOG_FILE.exec(name)[1]));
      keepOriginal(file, dirOf('observations-v1'));
      writeJsonAtomic(file, next);
      out.observations++;
    });
  }
  // Zestawienie jest funkcją archiwum, więc liczymy je z przeliczonych wierszy.
  for (const name of names('punctuality')) {
    each('punctuality', name, () => {
      const file = path.join(dirOf('punctuality'), name);
      const date = LOG_FILE.exec(name)[1];
      if (readJson(file).v === PUNCTUALITY_VERSION || !archive.isClosed(date)) return;
      const rows = archive.readRows(date);
      const next = daySummary(date, rows, { profile, builtMs: builtMsOf(rows), closed: true });
      keepOriginal(file, dirOf('punctuality-v1'));
      writeJsonAtomic(file, next);
      out.punctuality++;
    });
  }
  return out;
}

/**
 * Rozkład doby z archiwum wydań: ostatnie wydanie opublikowane przed jej końcem, a dla dób
 * sprzed pierwszego wydania — pierwsze (potrzebujemy tylko `route_id` linii).
 */
function scheduleByDay({ releases, loadSchedule, profile }) {
  const loaded = new Map();
  let index = null;
  return (day) => {
    index ??= releases.index();
    const entry = releaseForDay(index, day, profile) ?? index?.wydania?.[0] ?? null;
    if (!entry) return null;
    if (!loaded.has(entry.wersja)) loaded.set(entry.wersja, loadSchedule(releases.read(entry.wersja), profile));
    return loaded.get(entry.wersja);
  };
}
