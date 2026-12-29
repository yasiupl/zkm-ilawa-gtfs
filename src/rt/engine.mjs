// Silnik RT — interfejs między RT a serwerem (CONTRACTS 10).
//
// Serwer czyta migawkę pobieracza i woła `onSnapshot`; silnik wiąże pojazdy (6.7), dopisuje
// nowe odczyty do archiwum RT, prowadzi dziennik obserwacji i zamyka minione doby. Kanały,
// SIRI-Lite i `v1/vehicles` liczy na żądanie z ostatniego wiązania i chwili bieżącej
// (`current(nowMs)`, wynik w pamięci najwyżej 1 s). Silnik jest jedynym pisarzem klasy C
// w procesie serwera; blokady i metryki wieku migawki prowadzi serwer.
//
// Wszystkie decyzje o zapisie (która doba, czy odczyt nowy, kiedy zamknąć dobę) zależą tylko
// od treści i czasów migawek, nigdy od zegara procesu — dlatego odtwarzacz, który podaje te
// same migawki, dostaje te same pliki co do bajtu (11.7).
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic } from '../lib/atomic.mjs';
import { Registry } from '../lib/metrics.mjs';
import { addDays, localToEpochMs, serviceDayOf } from '../lib/time.mjs';
import { archiveRow, openRtArchive } from './archive.mjs';
import { bindVehicles, dayTypeFor, nextStopOf } from './bind.mjs';
import { encodeFeeds, feedsFromBinding } from './feeds.mjs';
import { openObservationLogs } from './observations.mjs';
import { builtMsOf, daySummary, passagesOf, rangeSummary } from './punctuality.mjs';
import { siriResponse } from './siri.mjs';
import { defaultAdapter, parseSnapshot } from './source.mjs';
import { vehiclesView } from './vehicles.mjs';

/** Zapas po końcu doby obsługi na spóźnione odczyty (p99,9 wieku odczytu to 90 s, maks. 130 s — 11.2). */
export const CLOSE_GRACE_MS = 300_000;
const CURRENT_CACHE_MS = 1000;
const HISTORY_REFRESH_MS = 60_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Chwila migawki — zegar silnika zamiast zegara procesu: ostatnia próba pobrania pojazdów albo
 * ostatnie udane pobranie. Komunikatów nie liczymy: ich próby nie trafiają do archiwum surowego
 * w tej samej postaci, a odtwarzacz musi widzieć tę samą chwilę co serwer.
 */
export function snapshotClockMs(s) {
  const t = [s?.attempt?.t_ms, s?.vehicles?.t_ms].filter(Number.isFinite);
  return t.length ? Math.max(...t) : null;
}

/** Koniec doby obsługi `date` — początek następnej (03:00 z profilu), ms epoki. */
export const serviceDayEndMs = (date, profile) => localToEpochMs(addDays(date, 1), profile.dayStartSecs, profile.tz);

const emptyBinding = () => ({ vehicles: [], conflicts: [], calendar: null });

/** Wiersz archiwum w postaci potrzebnej punktualności (dla doby otwartej trzymany w pamięci). */
const passageRow = (r) => ({
  trip: r.trip, vehicle: r.vehicle, service_date: r.service_date, line: r.line,
  next_stop: r.next_stop, next_stop_seq: r.next_stop_seq, delay: r.delay, read_ms: r.read_ms, fetched_ms: r.fetched_ms,
});

/**
 * @param {object} p
 * @param {object} p.profile   profil przewoźnika (`loadOperator`)
 * @param {string} p.rtDir     `<rt>/<slug>`
 * @param {object} [p.log]     `createLogger(...)`
 * @param {Registry} [p.registry]
 * @param {object} [p.adapter] parser adaptera (domyślnie z `source.mjs`)
 * @param {{archive?: (d: string) => boolean, observations?: (d: string) => boolean}} [p.dayFilter]
 *   tylko dla odtwarzacza: które doby zapisywać (pozostałe służą wyłącznie rozpoznawaniu powtórzeń)
 */
export function createRtEngine({ profile, rtDir, log = null, registry = null, adapter = defaultAdapter, dayFilter = null }) {
  const slug = profile.slug;
  const reg = registry ?? new Registry();
  const labels = { operator: slug };
  const m = {
    vehicles: reg.gauge('gtfs_vehicles', 'Pojazdy w kanałach (w czasie życia ramki): bound, unbound'),
    levels: reg.gauge('gtfs_binding_vehicles', 'Pojazdy w kanałach według poziomu wiązania (6.7): 1, 2, 3, none'),
    conflicts: reg.counter('gtfs_binding_conflicts_total', 'Dwa pojazdy na jednym wykonaniu kursu (para wykonanie + pojazd bez kursu)'),
    mismatch: reg.gauge('gtfs_calendar_mismatch', '1 — typ dnia przewoźnika inny niż w wydaniu dla doby bieżącej'),
    delay: reg.gauge('gtfs_delay_seconds', 'Odchyłka floty związanej z kursem (s): median, p90, min, max'),
    punctuality: reg.gauge('gtfs_punctuality_ratio', 'Udział punktualnych przejazdów ostatniej zamkniętej doby'),
  };
  m.conflicts.inc(labels, 0);

  const archive = openRtArchive(path.join(rtDir, 'archive'), { profile });
  const observations = openObservationLogs(path.join(rtDir, 'observations'), { slug });
  const punctualityDir = path.join(rtDir, 'punctuality');

  let schedule = null;
  let tripRegister = null;
  let carrierCalendar = null;
  let snapshot = null;
  let parsed = { vehicles: [], messages: [], fetchedMs: null };
  let binding = emptyBinding();
  let version = 0; // rośnie przy każdej zmianie wejść kanałów
  let lastVehiclesKey = null;
  let lastClock = null;
  let cache = null;
  let conflictsTotal = 0;
  const conflictKeys = new Map(); // doba obsługi → Set(wykonanie|pojazd)
  const openRows = new Map(); // doba archiwum → wiersze do punktualności doby otwartej
  const currentDay = { date: null, atMs: null, doc: null };
  const closedDocs = new Map(); // doba → zestawienie (ostatnio używane)
  const counters = { late_observations: 0, without_start: 0, snapshots: 0 };
  let lastClosedRatio = null;

  // Start: dzienniki otwarte z poprzedniego uruchomienia i wiersze otwartych dób archiwum.
  for (const d of archive.openDays()) {
    if (dayFilter?.archive && !dayFilter.archive(d)) continue;
    openRows.set(d, archive.readRows(d).map(passageRow));
  }
  // Z filtrem dób (odtwarzacz) cudzych dób w katalogu nie dotykamy: może je właśnie pisać
  // inne odtworzenie (dwie doby naraz do jednego --out).
  observations.loadOpen?.(dayFilter?.observations ?? null);

  const metaOf = (date) => ({ dayType: dayTypeFor(date, schedule, carrierCalendar).dayType, feedVersion: schedule?.feedVersion ?? null });

  function rebind(nowMs) {
    parsed = parseSnapshot(snapshot, profile, adapter);
    binding = bindVehicles({ vehicles: parsed.vehicles, schedule, tripRegister, carrierCalendar, nowMs, profile });
    version++;
    cache = null;
  }

  function countConflicts() {
    for (const c of binding.conflicts) {
      if (!conflictKeys.has(c.serviceDate)) conflictKeys.set(c.serviceDate, new Set());
      const seen = conflictKeys.get(c.serviceDate);
      for (const loser of c.losers) {
        const k = `${c.tripId}|${loser}`;
        if (seen.has(k)) continue;
        seen.add(k);
        conflictsTotal++;
        m.conflicts.inc(labels, 1);
      }
    }
  }

  function writePunctuality(date, rows) {
    if (!rows.length) return null;
    const doc = daySummary(date, rows, { profile, builtMs: builtMsOf(rows), closed: true });
    fs.mkdirSync(punctualityDir, { recursive: true });
    writeJsonAtomic(path.join(punctualityDir, `${date}.json`), doc);
    closedDocs.set(date, doc);
    return doc;
  }

  /** Zamyka doby, których koniec (z zapasem) minął w chwili migawki `clockMs`, albo do `through` włącznie. */
  function closeDays(clockMs, { through = null } = {}) {
    const due = (d) => (through !== null ? d <= through : clockMs !== null && clockMs >= serviceDayEndMs(d, profile) + CLOSE_GRACE_MS);
    for (const d of archive.openDays()) {
      if (!due(d) || (dayFilter?.archive && !dayFilter.archive(d))) continue;
      const rows = openRows.get(d) ?? [];
      const info = archive.closeDay(d);
      openRows.delete(d);
      if (info.closed) {
        const doc = writePunctuality(d, rows.length ? rows : archive.readRows(d));
        if (doc) lastClosedRatio = { date: d, ratio: doc.razem.punctual_ratio };
      }
      log?.info?.('doba archiwum RT zamknięta', { date: d, bytes: info.bytes, rows: info.rows });
    }
    for (const d of observations.openDates()) {
      if (due(d) && !(dayFilter?.observations && !dayFilter.observations(d))) observations.close(d, metaOf(d));
    }
    for (const d of [...conflictKeys.keys()]) if (due(d)) conflictKeys.delete(d);
  }

  function ingest(fetchedMs, clockMs) {
    // Doba, której koniec (z zapasem) minął w chwili migawki, jest zamknięta — bez względu na to,
    // czy ten proces ją zamykał (reguła bez stanu: tak samo w serwerze po restarcie i w odtwarzaczu).
    const past = (d) => clockMs !== null && clockMs >= serviceDayEndMs(d, profile) + CLOSE_GRACE_MS;
    const rows = [];
    for (const r of binding.vehicles) {
      const row = archiveRow({ ...r, next: nextStopOf(r, profile) }, { fetchedMs, slug });
      if (past(archive.dayOfRow(row))) archive.counters.late++;
      else rows.push(row);
    }
    const { fresh, written } = archive.append(rows, { filter: dayFilter?.archive ?? null });
    for (const r of written) {
      const d = archive.dayOfRow(r);
      if (!openRows.has(d)) openRows.set(d, []);
      openRows.get(d).push(passageRow(r));
    }
    const s = observations.add(fresh, metaOf, { filter: dayFilter?.observations ?? null, isClosedDate: (d) => past(d) || archive.wasClosed(d) });
    counters.late_observations += s.late;
    counters.without_start += s.without_start;
    if (written.length) currentDay.atMs = null; // zestawienie doby bieżącej do odświeżenia (≤ 1/min)
  }

  const engine = {
    setSchedule(next, { tripRegister: reg2 = null, carrierCalendar: cal = null } = {}) {
      schedule = next;
      tripRegister = reg2;
      carrierCalendar = cal;
      rebind(lastClock ?? Date.now());
    },

    onSnapshot(snap, nowMs) {
      if (!snap) return;
      snapshot = snap;
      counters.snapshots++;
      const clockMs = snapshotClockMs(snap);
      if (clockMs !== null) lastClock = clockMs;
      // Najpierw zamknięcie minionych dób: odczyty tej migawki dla doby już zamkniętej są
      // spóźnione — tak samo w serwerze i w odtwarzaczu, który kończy na tej granicy.
      closeDays(clockMs);
      const key = snap.vehicles ? `${snap.vehicles.t_ms}|${snap.vehicles.sha}` : null;
      const vehiclesChanged = key !== lastVehiclesKey;
      lastVehiclesKey = key;
      rebind(nowMs ?? clockMs);
      if (vehiclesChanged && snap.vehicles) {
        countConflicts();
        ingest(snap.vehicles.t_ms, clockMs);
      }
      if (clockMs !== null) observations.flush(clockMs);
    },

    /** Kanały, `v1/vehicles` i statystyki w chwili `nowMs` (w pamięci najwyżej 1 s). */
    current(nowMs) {
      return currentState(nowMs).value;
    },

    siri(kind, query, nowMs) {
      const { feeds } = currentState(nowMs);
      return siriResponse(kind, query, { feeds, schedule, profile, nowMs, adapter });
    },

    history: {
      days() {
        const days = archive.days();
        return {
          days,
          from: days[0] ?? null,
          to: days.at(-1) ?? null,
          dni: days.length,
          od: days[0] ?? null,
          do: days.at(-1) ?? null,
          zapisanychObserwacji: archive.counters.written,
          pominietych: archive.counters.duplicates,
          dniSurowych: null,
          blad: null,
        };
      },
      day(date) {
        return dayDoc(date, lastClock);
      },
      journeys(date) {
        if (!DAY_RE.test(String(date))) return null;
        return observations.get(date);
      },
      summary(from, to, { line = null } = {}) {
        const days = archive.days().filter((d) => (!from || d >= from) && (!to || d <= to));
        const docs = days.map((d) => dayDoc(d, lastClock)).filter(Boolean);
        return rangeSummary(docs, { from: from ?? days[0] ?? null, to: to ?? days.at(-1) ?? null, line });
      },
      /** Przejazdy doby w kształcie zbliżonym do dotychczasowych `observations` (dopisek). */
      observations(date, { line = null, trip = null, stop = null, limit = 5000 } = {}) {
        if (!DAY_RE.test(String(date))) return null;
        const rows = openRows.get(date) ?? archive.readRows(date);
        const list = passagesOf(rows, profile)
          .filter((p) => (!line || String(p.line) === String(line)) && (!trip || p.trip === trip || p.trip.endsWith(`:${trip}`)) && (!stop || p.stop === stop))
          .slice(0, Math.max(0, Math.min(Number(limit) || 5000, 50000)))
          .map((p) => ({ t: Math.floor(p.read_ms / 1000), pojazd: p.vehicle, linia: p.line, kurs: p.trip, przystanek: p.stop, odchylka: p.delay, service_date: p.service_date, stop_sequence: p.seq }));
        return { day: date, observations: list };
      },
    },

    archiveDays() {
      return archive.dayInfo();
    },

    archiveFile(date) {
      return archive.fileOf(date);
    },

    stats(nowMs) {
      const { feeds } = currentState(nowMs);
      const today = serviceDayOf(nowMs, profile.tz, profile.dayStartSecs);
      const cal = dayTypeFor(today, schedule, carrierCalendar);
      const mismatch = cal.mismatch ? 1 : 0;
      m.mismatch.set(labels, mismatch);
      const ratio = lastClosedPunctuality();
      m.punctuality.set(labels, ratio === null ? NaN : ratio);
      const okMs = snapshot?.last_ok_ms ?? snapshot?.vehicles?.t_ms ?? null;
      return {
        vehicles: feeds.stats.vehicles,
        levels: feeds.stats.levels,
        conflicts_total: conflictsTotal,
        calendar_mismatch: mismatch,
        delay: feeds.stats.delay,
        snapshot_age_s: okMs === null ? null : Math.max(0, (nowMs - okMs) / 1000),
        // ——— dopiski ———
        stale: feeds.stats.stale,
        service_date: today,
        day_type: cal.dayType,
        day_type_carrier: cal.carrier,
        day_type_release: cal.release,
        trip_updates: feeds.stats.trip_updates,
        alerts: feeds.stats.alerts,
        archive: { ...archive.counters },
        observations: { late: counters.late_observations, without_start: counters.without_start },
        punctuality_last_closed: lastClosedRatio,
        feed_version: schedule?.feedVersion ?? null,
      };
    },

    /** Odtwarzacz: zamknięcie dób do `date` włącznie (serwer zamyka je sam przy migawkach). */
    closeThrough(date) {
      closeDays(null, { through: date });
    },

    close() {
      if (lastClock !== null) observations.flush(lastClock, { force: true });
    },

    // do testów i odtwarzacza
    get binding() { return binding; },
  };

  function currentState(nowMs) {
    if (cache && cache.version === version && nowMs >= cache.atMs && nowMs - cache.atMs < CURRENT_CACHE_MS) return cache;
    const feeds = feedsFromBinding({ binding, messages: parsed.messages, snapshot, schedule, nowMs, profile });
    const enc = encodeFeeds(feeds);
    const value = {
      vehiclePositions: enc.vehiclePositions,
      tripUpdates: enc.tripUpdates,
      alerts: enc.alerts,
      vehicles: vehiclesView({ vehiclePositions: enc.vehiclePositions.json, tripUpdates: enc.tripUpdates.json, schedule }),
      header_ms: snapshot?.vehicles?.t_ms ?? null,
    };
    const st = feeds.stats;
    m.vehicles.set({ ...labels, state: 'bound' }, st.vehicles.bound);
    m.vehicles.set({ ...labels, state: 'unbound' }, st.vehicles.unbound);
    for (const level of ['1', '2', '3', 'none']) m.levels.set({ ...labels, level }, st.levels[level]);
    for (const stat of ['median', 'p90', 'min', 'max']) m.delay.set({ ...labels, stat }, st.delay[stat] ?? NaN);
    cache = { atMs: nowMs, version, feeds, value };
    return cache;
  }

  /** Zestawienie punktualności doby: otwarta — z pamięci (≤ 1/min), zamknięta — z pliku C albo z archiwum. */
  function dayDoc(date, clockMs) {
    if (!DAY_RE.test(String(date))) return null;
    if (openRows.has(date)) {
      if (currentDay.date !== date || currentDay.atMs === null || clockMs === null || clockMs - currentDay.atMs >= HISTORY_REFRESH_MS) {
        currentDay.date = date;
        currentDay.atMs = clockMs;
        currentDay.doc = daySummary(date, openRows.get(date), { profile, builtMs: clockMs, closed: false });
      }
      return currentDay.doc;
    }
    if (closedDocs.has(date)) return closedDocs.get(date);
    if (!archive.isClosed(date)) return null;
    let doc = readJson(path.join(punctualityDir, `${date}.json`), null);
    if (!doc) doc = writePunctuality(date, archive.readRows(date));
    if (doc) {
      closedDocs.set(date, doc);
      if (closedDocs.size > 62) closedDocs.delete(closedDocs.keys().next().value);
    }
    return doc;
  }

  function lastClosedPunctuality() {
    if (lastClosedRatio) return lastClosedRatio.ratio;
    const closed = archive.days().filter((d) => archive.isClosed(d));
    const last = closed.at(-1);
    if (!last) return null;
    const doc = dayDoc(last, lastClock);
    lastClosedRatio = { date: last, ratio: doc?.razem?.punctual_ratio ?? null };
    return lastClosedRatio.ratio;
  }

  return engine;
}
