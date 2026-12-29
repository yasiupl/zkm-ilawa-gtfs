// Archiwum RT (11.7): wiersz JSONL na każdy nowy odczyt pojazdu w służbie.
//
// „Nowy odczyt” to para pojazd + czas odczytu podany przez źródło: migawka pobierana co kilka
// sekund powtarza ten sam odczyt, a wiersz powstaje tylko raz. Plik obejmuje dobę obsługi
// chwili **odczytu** (nie pobrania) — wtedy para pojazd + czas odczytu zawsze trafia do tego
// samego pliku, więc powtórzenie rozpoznajemy w obrębie jednego pliku, także po restarcie
// (zbiór par odtwarzamy z otwartego pliku) i w odtwarzaczu.
//
// Po końcu doby (z zapasem na spóźnione odczyty) plik jest pakowany do `.jsonl.gz` i od tej
// chwili niezmienny: nic tu nie dopisuje do zamkniętej doby i nic nie kasuje danych (NF8) —
// zamknięcie to zapis `.gz` obok i dopiero po nim usunięcie postaci niespakowanej.
//
// Kształt wiersza jest nadzbiorem dotychczasowego (`t`, `pojazdy: [...]`), schemat:
// `schemas/rt-archive.schema.json`.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { qualify } from '../key.mjs';
import { serviceDayOf } from '../lib/time.mjs';

export const ROW_VERSION = 1;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/;

const seconds = (ms) => Math.floor(ms / 1000);
const orNull = (v) => (v === undefined ? null : v);

/**
 * Wiersz archiwum z wyniku wiązania jednego pojazdu.
 * @param {{vehicle: object, binding: object, next: object|null}} entry  `next` — wizyta następnego słupka na kursie
 * @param {{fetchedMs: number, slug: string}} ctx
 */
export function archiveRow({ vehicle: v, binding: b, next }, { fetchedMs, slug }) {
  const bound = b.level !== null;
  return {
    v: ROW_VERSION,
    service_date: b.serviceDate,
    trip: bound ? qualify(slug, b.tripId) : null,
    level: b.level,
    reason: b.reason,
    vehicle: v.side,
    line: orNull(v.line),
    variant: orNull(v.variantId),
    task: orNull(v.task),
    brigade: orNull(v.brigade),
    lat: Number.isFinite(v.lat) ? v.lat : null,
    lon: Number.isFinite(v.lon) ? v.lon : null,
    delay: Number.isInteger(v.delaySec) ? v.delaySec : null,
    delay_rejected: Boolean(v.delayRejected),
    next_stop: orNull(v.nextStopId),
    next_stop_seq: next ? next.seq : null,
    planned_start: b.plannedStart,
    start_time: bound ? b.startTime : null,
    read_ms: v.readMs,
    fetched_ms: fetchedMs,
    // Zgodność z dotychczasowym archiwum: jeden pojazd w tablicy `pojazdy`.
    t: seconds(fetchedMs),
    pojazdy: [{
      pojazd: v.side,
      linia: orNull(v.line),
      wariant: orNull(v.variantId),
      zadanie: orNull(v.task),
      brygada: orNull(v.brigade),
      kurs: bound ? b.tripId : null,
      poziomWiazania: b.level,
      zrodloKursu: bound ? 'schedule' : null,
      lat: Number.isFinite(v.lat) ? v.lat : null,
      lon: Number.isFinite(v.lon) ? v.lon : null,
      odchylka: Number.isInteger(v.delaySec) ? v.delaySec : null,
      nastepny: orNull(v.nextStopId),
      wRuchu: true,
      odczyt: seconds(v.readMs),
    }],
  };
}

/** Klucz powtórzenia: ten sam pojazd i ten sam czas odczytu. */
export const readingKey = (row) => `${row.vehicle}|${row.read_ms}`;

/** Wiersze z treści pliku archiwum (`.jsonl` albo `.jsonl.gz`). */
export function parseArchive(buf, { gz = false } = {}) {
  const text = (gz ? zlib.gunzipSync(buf) : buf).toString('utf8');
  const rows = [];
  for (const line of text.split('\n')) if (line) rows.push(JSON.parse(line));
  return rows;
}

/** Pakowanie dnia: ta sama treść daje te same bajty (odtwarzacz porównuje pliki). */
export const packDay = (buf) => zlib.gzipSync(buf, { level: 9 });

/**
 * Archiwum RT jednego przewoźnika (`<rt>/<slug>/archive`). Jedyny pisarz: silnik RT serwera
 * (albo odtwarzacz we własnym katalogu).
 */
export function openRtArchive(dir, { profile }) {
  const plain = (d) => path.join(dir, `${d}.jsonl`);
  const packed = (d) => path.join(dir, `${d}.jsonl.gz`);
  const open = new Map(); // doba → {seen: Set, rows: number}
  const recentlyClosed = new Map(); // doba → Set — powtórzenia tuż po zamknięciu nie są „spóźnione”
  const closedHere = new Set(); // doby zamknięte w tym procesie (także te bez pliku — bez wierszy)
  const counters = { written: 0, duplicates: 0, late: 0 };

  const isClosed = (d) => fs.existsSync(packed(d));
  /** Doba zamknięta: spakowana na dysku albo zamknięta w tym procesie (doba bez wierszy nie ma pliku). */
  const wasClosed = (d) => closedHere.has(d) || isClosed(d);

  function days() {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    return [...new Set(names.map((n) => DAY_FILE.exec(n)?.[1]).filter(Boolean))].sort();
  }

  /**
   * Plik otwartej doby urwany w pół wiersza (zabity proces, brak miejsca) nie może blokować startu
   * ani sklejać się z następnym dopisanym wierszem. Niepełny ogon przenosimy do
   * `<doba>.jsonl.fragment` (nic nie ginie — NF8) i skracamy plik do ostatniego pełnego wiersza.
   */
  const repaired = new Set();
  function plainBuffer(d) {
    const buf = fs.readFileSync(plain(d));
    if (repaired.has(d) || !buf.length || buf[buf.length - 1] === 0x0a) {
      repaired.add(d);
      return buf;
    }
    const keep = buf.lastIndexOf(0x0a) + 1;
    fs.appendFileSync(path.join(dir, `${d}.jsonl.fragment`), Buffer.concat([buf.subarray(keep), Buffer.from('\n')]));
    fs.truncateSync(plain(d), keep);
    repaired.add(d);
    return buf.subarray(0, keep);
  }

  /** Stan otwartej doby; po restarcie zbiór odczytów wraca z pliku. */
  function state(d) {
    let s = open.get(d);
    if (s) return s;
    s = { seen: new Set(), rows: 0 };
    if (fs.existsSync(plain(d))) {
      for (const row of parseArchive(plainBuffer(d))) {
        s.seen.add(readingKey(row));
        s.rows++;
      }
    }
    open.set(d, s);
    return s;
  }

  const dayOfRow = (row) => serviceDayOf(row.read_ms, profile.tz, profile.dayStartSecs);

  /**
   * Dopisuje nowe odczyty (jeden zapis na dobę). Powtórzenia pomija; odczytów doby już
   * zamkniętej nie dopisuje (liczone jako spóźnione).
   * @param {{filter?: (d: string) => boolean}} [opts] odtwarzacz: doby do zapisu (pozostałe
   *   tylko rozpoznają powtórzenia)
   * @returns {{fresh: object[], written: object[]}} nowe odczyty i wiersze faktycznie zapisane
   */
  function append(rows, { filter = null } = {}) {
    const byDay = new Map();
    const fresh = [];
    const written = [];
    for (const row of rows) {
      const d = dayOfRow(row);
      const k = readingKey(row);
      if (recentlyClosed.get(d)?.has(k)) {
        counters.duplicates++;
        continue;
      }
      if (!open.has(d) && wasClosed(d)) {
        counters.late++;
        continue;
      }
      const s = state(d);
      if (s.seen.has(k)) {
        counters.duplicates++;
        continue;
      }
      s.seen.add(k);
      fresh.push(row);
      if (filter && !filter(d)) continue;
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(row);
    }
    for (const [d, list] of byDay) {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(plain(d), list.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
      open.get(d).rows += list.length;
      counters.written += list.length;
      written.push(...list);
    }
    return { fresh, written };
  }

  /** Doby otwarte (w pamięci albo z plikiem `.jsonl` bez `.gz`). */
  function openDays() {
    const set = new Set(open.keys());
    for (const d of days()) if (!isClosed(d)) set.add(d);
    return [...set].sort();
  }

  /**
   * Zamyka dobę: `.jsonl` → `.jsonl.gz` (zapis tymczasowy, `fsync`, zmiana nazwy), potem
   * usunięcie `.jsonl`. Doba bez wierszy nie dostaje pliku.
   * @returns {{date: string, closed: boolean, bytes: number, rows: number}}
   */
  function closeDay(d) {
    const s = open.get(d);
    open.delete(d);
    closedHere.add(d);
    if (s) {
      recentlyClosed.set(d, s.seen);
      for (const old of [...recentlyClosed.keys()].sort().slice(0, -2)) recentlyClosed.delete(old);
    }
    if (isClosed(d)) {
      // Pozostałość po przerwanym zamknięciu zostaje na dysku nietknięta (NF8) — `.gz` jest pełny.
      return { date: d, closed: true, bytes: fs.statSync(packed(d)).size, rows: s?.rows ?? null };
    }
    if (!fs.existsSync(plain(d))) return { date: d, closed: false, bytes: 0, rows: 0 };
    const gz = packDay(plainBuffer(d));
    const tmp = `${packed(d)}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, gz);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, packed(d));
    fs.unlinkSync(plain(d));
    return { date: d, closed: true, bytes: gz.length, rows: s?.rows ?? null };
  }

  /** Wiersze doby (zamkniętej albo otwartej); brak pliku — pusta lista. */
  function readRows(d) {
    if (isClosed(d)) return parseArchive(fs.readFileSync(packed(d)), { gz: true });
    if (fs.existsSync(plain(d))) return parseArchive(plainBuffer(d));
    return [];
  }

  /** `[{date, closed, bytes}]` — rozmiar pliku na dysku (spakowanego po zamknięciu). */
  function dayInfo() {
    return days().map((d) => {
      const closed = isClosed(d);
      let bytes = 0;
      try {
        bytes = fs.statSync(closed ? packed(d) : plain(d)).size;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      return { date: d, closed, bytes };
    });
  }

  return {
    dir,
    days,
    openDays,
    isClosed,
    wasClosed,
    append,
    closeDay,
    readRows,
    dayInfo,
    dayOfRow,
    fileOf: (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d)) && isClosed(d) ? packed(d) : null),
    plainFileOf: (d) => plain(d),
    counters,
  };
}
