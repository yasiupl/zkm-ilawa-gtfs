// Stan jednego przewoźnika w serwerze: bieżące wydanie, rejestry, kalendarz przewoźnika,
// migawka pobieracza i silnik RT.
//
// Serwer czyta wyłącznie z dysku (13.1): migawkę (A) po zmianie czasu modyfikacji,
// `releases.json` (B) po zmianie, pliki pochodne i stany procesów (D). Pisze tylko klasę C
// — przez silnik RT, który jest jedynym pisarzem archiwum RT i dziennika obserwacji.
// Źródeł nie odpytuje (N3): gdy pobieracz stoi, migawka się starzeje i kanały pustoszeją
// po czasie życia ramki (11.2).
//
// Zmiana wydania jest jednym przypisaniem stanu po wczytaniu całości: żądania w trakcie
// przeładowania widzą stare wydanie albo nowe, nigdy mieszankę (10.1 pkt 5).
import fs from 'node:fs';
import path from 'node:path';
import { operatorDirs } from '../config.mjs';
import { readSnapshot, snapshotMtime, SNAPSHOT_FILE } from '../archive/snapshot.mjs';
import { openRawArchive } from '../archive/raw.mjs';
import { Registry } from '../lib/metrics.mjs';
import { serviceDayOf } from '../lib/time.mjs';
import { buildGtfsIndex } from './gtfs-index.mjs';
import { etagOf } from './http.mjs';
import { JsonFileCache, mtimeOf } from './files.mjs';

const SNAPSHOT_POLL_MS = 1000;
const RELEASES_POLL_MS = 5000;
const CALENDAR_POLL_MS = 30000;
const RAW_STATS_TTL_MS = 60000;
/** Po nieudanym wczytaniu wydania kolejna próba najwcześniej po minucie — bez zalewu dziennika co 5 s. */
const RELEASE_RETRY_MS = 60000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * @param {object} p
 * @param {object} p.cfg      wynik `loadInstance`
 * @param {string} p.slug
 * @param {object} p.deps     { createRtEngine, loadSchedule, openReleases, loadRegisters, upgradeRtData? }
 * @param {object} p.log
 * @param {{now: () => number}} p.clock
 */
export async function createOperator({ cfg, slug, deps, log, clock }) {
  const profile = cfg.operators.get(slug);
  const dirs = operatorDirs(cfg, slug);
  const registry = new Registry();
  const releases = await deps.openReleases(dirs.releases);
  // Przed silnikiem: silnik przy starcie czyta otwarte doby i dzienniki już w bieżącym kształcie.
  if (deps.upgradeRtData) {
    const startedMs = Date.now();
    const done = deps.upgradeRtData({ profile, rtDir: dirs.rt, releases, loadSchedule: deps.loadSchedule, log });
    if (Object.values(done).some(Boolean)) log.info('dane RT przeliczone na bieżący kształt', { ...done, ms: Date.now() - startedMs });
  }
  const engine = await deps.createRtEngine({ profile, rtDir: dirs.rt, log, registry });
  const files = {
    snapshot: path.join(dirs.raw, SNAPSHOT_FILE),
    releasesIndex: path.join(dirs.releases, 'releases.json'),
    carrierCalendar: path.join(dirs.out, 'carrier-calendar.json'),
    nightly: path.join(dirs.out, 'state', 'nightly.json'),
    fetcherStates: path.join(dirs.raw, 'stan'),
  };
  const jsonFiles = new JsonFileCache();
  const raw = openRawArchive(dirs.raw, { tz: profile.tz, operator: slug, aliases: profile.legacy?.archive_source_aliases ?? {} });
  const seen = { releases: undefined, snapshot: undefined, calendar: undefined };
  const timers = [];
  let memo = new Map();
  let rawStats = null;
  let loading = null;
  let failedAtMs = null;
  let indexCache = { mtimeMs: undefined, value: null };

  const op = {
    slug,
    profile,
    dirs,
    engine,
    registry,
    /** Rośnie przy każdej zmianie wydania, rejestrów albo kalendarza — klucz pamięci widoków. */
    version: 0,
    release: null,
    gtfs: null,
    schedule: null,
    registers: null,
    carrierCalendar: null,
    snapshot: null,
    snapshotReadMs: null,

    /** Wynik liczony raz na wersję stanu (wydanie + rejestry), nie na żądanie (NF7). */
    memo(key, fn) {
      if (!memo.has(key)) memo.set(key, fn());
      return memo.get(key);
    },

    /** Wiek ostatniego udanego pobrania strumienia (s) albo `null`, gdy migawki nie ma. */
    snapshotAgeS(nowMs) {
      const ok = op.snapshot?.last_ok_ms ?? op.snapshot?.vehicles?.t_ms ?? null;
      return ok === null ? null : Math.max(0, (nowMs - ok) / 1000);
    },

    /** Gotowość (13.4): wczytane wydanie i świeża migawka (w czasie życia ramki z profilu). */
    ready(nowMs) {
      const age = op.snapshotAgeS(nowMs);
      return !!op.release && age !== null && age <= profile.vehicles.frame_ttl_s;
    },

    /** Doba obsługi chwili `nowMs` w strefie przewoźnika (6.7). */
    serviceDay(nowMs) {
      return serviceDayOf(nowMs, profile.tz, profile.dayStartSecs);
    },

    /** Typ dnia przewoźnika: kalendarz przewoźnika, a dla doby spoza niego — bieżące wydanie (6.7). */
    dayTypeOf(date) {
      const fromCarrier = op.carrierCalendar?.days?.[date];
      if (fromCarrier) return fromCarrier;
      try {
        return op.schedule?.dayTypeOf?.(date) ?? null;
      } catch (e) {
        log.error('rt-daytype', e);
        return null;
      }
    },

    nightly() {
      return readJson(files.nightly, 'nightly-state');
    },

    /** Pliki stanu pobieraczy `<raw>/<slug>/stan/pobieracz-*.json` (13.5). */
    fetcherStates() {
      let names = [];
      try {
        names = fs.readdirSync(files.fetcherStates).filter((n) => /^pobieracz-[^/]+\.json$/.test(n)).sort();
      } catch {
        return [];
      }
      return names.map((n) => ({ name: n.slice('pobieracz-'.length, -'.json'.length), value: readJson(path.join(files.fetcherStates, n), 'fetcher-state') }))
        .filter((s) => s.value);
    },

    /** Rozmiar i ostatni zapis archiwum surowego — `stat` katalogu A, najwyżej raz na minutę. */
    rawArchiveStats(nowMs) {
      if (!rawStats || nowMs - rawStats.atMs > RAW_STATS_TTL_MS) {
        try {
          rawStats = { atMs: nowMs, stream: raw.stream.stats(), documents: raw.documents.stats() };
        } catch (e) {
          log.error('raw-stats', e);
          rawStats = { atMs: nowMs, stream: null, documents: null };
        }
      }
      return rawStats;
    },

    /** Plik pochodny bieżącego wydania (`<out>/<slug>/derived/<wydanie>/<nazwa>`), ścieżka albo null. */
    derivedPath(name) {
      return op.release ? path.join(dirs.out, 'derived', op.release.name, name) : null;
    },

    /** Plik zamkniętej doby z zadania nocnego (`<out>/<slug>/history/<doba>/<nazwa>`). */
    historyPath(date, name) {
      return DATE_RE.test(date) ? path.join(dirs.out, 'history', date, name) : null;
    },

    /** Raport w klasie D (`<out>/<slug>/reports/<nazwa>`). */
    reportPath(name) {
      return path.join(dirs.out, 'reports', name);
    },

    /** Plik doby archiwum RT, którą silnik jeszcze pisze (CONTRACTS 4: `<rt>/<slug>/archive/<doba>.jsonl`). */
    openArchivePath(date) {
      return DATE_RE.test(date) ? path.join(dirs.rt, 'archive', `${date}.jsonl`) : null;
    },

    /** Indeks wydań (kształt dotychczasowy), czytany ponownie tylko po zmianie pliku. */
    releasesIndex() {
      const m = mtimeOf(files.releasesIndex);
      if (m !== indexCache.mtimeMs) {
        try {
          indexCache = { mtimeMs: m, value: releases.index() };
        } catch (e) {
          log.error('release-index', e);
          indexCache = { mtimeMs: m, value: null };
        }
      }
      return indexCache.value;
    },

    /** Chwila zmiany indeksu wydań (`Last-Modified` dla `gtfs/releases.json`). */
    releasesIndexMtime() {
      return Number.isFinite(indexCache.mtimeMs) ? indexCache.mtimeMs : null;
    },

    /** Plik wydania o nazwie `name` (bez `.zip`) — z indeksu, a gdy go tam nie ma, z katalogu wydań. */
    releaseFile(name) {
      const idx = op.releasesIndex();
      const entry = idx?.wydania?.findLast?.((w) => w.wersja === name) ?? null;
      const candidates = [];
      if (entry?.plik) candidates.push(path.resolve(dirs.releases, entry.plik));
      candidates.push(path.resolve(dirs.releases, 'releases', `${name}.zip`));
      for (const file of candidates) {
        // Wpis indeksu wskazuje plik względnie; nic spoza katalogu wydań nie wychodzi na zewnątrz.
        const rel = path.relative(dirs.releases, file);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        if (mtimeOf(file) !== null) return file;
      }
      return null;
    },

    /** Przeładowanie na żądanie administratora albo po zmianie `releases.json`. */
    reload({ force = true } = {}) {
      return loadRelease({ force });
    },

    /** Jeden obieg obserwacji plików: najpierw wydanie, żeby silnik wiązał pierwszą migawkę z rozkładem. */
    async pollOnce() {
      if (!op.registers) op.registers = await loadRegistersSafe();
      await loadRelease({ force: false });
      pollCalendar();
      pollSnapshot();
    },

    start() {
      const every = (ms, fn) => {
        const t = setInterval(() => {
          try {
            const r = fn();
            if (r && typeof r.catch === 'function') r.catch((e) => log.error('poll', e));
          } catch (e) {
            log.error('poll', e);
          }
        }, ms);
        t.unref?.();
        timers.push(t);
      };
      every(SNAPSHOT_POLL_MS, pollSnapshot);
      every(RELEASES_POLL_MS, () => loadRelease({ force: false }));
      every(CALENDAR_POLL_MS, pollCalendar);
    },

    async close() {
      for (const t of timers) clearInterval(t);
      timers.length = 0;
      if (loading) await loading.catch(() => {});
      await engine.close?.();
    },
  };

  function readJson(file, kind) {
    const e = jsonFiles.read(file);
    if (!e) return null;
    if (e.error) {
      if (e.fresh) log.error(kind, new Error(`nieczytelny plik stanu (${path.basename(file)})`));
      e.fresh = false;
      return null;
    }
    return e.value;
  }

  function readCarrierCalendar() {
    const value = readJson(files.carrierCalendar, 'carrier-calendar');
    return value && typeof value === 'object' && value.days ? value : null;
  }

  function pollSnapshot() {
    const m = snapshotMtime(files.snapshot);
    if (m === null || m === seen.snapshot) return;
    seen.snapshot = m;
    const s = readSnapshot(files.snapshot);
    if (!s) {
      log.error('snapshot-read', new Error('migawka pobieracza nieczytelna'));
      return;
    }
    if (s.operator && s.operator !== slug) {
      log.error('snapshot-operator', new Error(`migawka innego przewoźnika: ${s.operator}`));
      return;
    }
    op.snapshot = s;
    const now = clock.now();
    op.snapshotReadMs = now;
    try {
      engine.onSnapshot(s, now);
    } catch (e) {
      log.error('rt-snapshot', e);
    }
  }

  function pollCalendar() {
    const m = mtimeOf(files.carrierCalendar);
    if (m === seen.calendar) return;
    seen.calendar = m;
    const cal = readCarrierCalendar();
    op.carrierCalendar = cal;
    if (op.schedule) {
      try {
        engine.setSchedule(op.schedule, { tripRegister: op.registers?.trips ?? new Map(), carrierCalendar: cal });
      } catch (e) {
        log.error('rt-schedule', e);
      }
    }
    memo = new Map();
    op.version++;
  }

  async function loadRegistersSafe() {
    try {
      return await deps.loadRegisters(profile.registersDir);
    } catch (e) {
      log.error('registers', e);
      return op.registers; // zostają poprzednie — brak rejestru nie może wyłączyć rozkładu
    }
  }

  function loadRelease({ force }) {
    if (loading) return loading;
    loading = (async () => {
      const m = mtimeOf(files.releasesIndex);
      if (!force && m === seen.releases) return false;
      if (!force && failedAtMs !== null && clock.now() - failedAtMs < RELEASE_RETRY_MS) return false;
      seen.releases = m;
      let cur;
      try {
        cur = await releases.current();
      } catch (e) {
        log.error('release-index', e);
        return false;
      }
      if (!cur) {
        if (force) {
          op.registers = await loadRegistersSafe();
          memo = new Map();
          op.version++;
        }
        return false;
      }
      const file = path.isAbsolute(cur.file) ? cur.file : path.join(dirs.releases, cur.file);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        log.error('release-file', new Error(`brak pliku bieżącego wydania ${cur.name}`));
        failed();
        return false;
      }
      if (!force && op.release && op.release.name === cur.name && op.release.mtimeMs === st.mtimeMs && op.release.size === st.size) {
        return false;
      }
      try {
        const zip = fs.readFileSync(file);
        const gtfs = buildGtfsIndex(zip);
        const schedule = await deps.loadSchedule(zip, profile);
        const registers = await loadRegistersSafe();
        const carrierCalendar = readCarrierCalendar();
        seen.calendar = mtimeOf(files.carrierCalendar);
        await engine.setSchedule(schedule, { tripRegister: registers?.trips ?? new Map(), carrierCalendar });
        const feedVersion = cur.feedVersion ?? gtfs.feedInfo?.feed_version ?? schedule?.feedVersion ?? null;
        Object.assign(op, {
          release: { name: cur.name, feedVersion, mtimeMs: st.mtimeMs, size: st.size, zip, etag: etagOf(zip), loadedMs: clock.now() },
          gtfs,
          schedule,
          registers,
          carrierCalendar,
        });
        memo = new Map();
        op.version++;
        failedAtMs = null;
        log.info('wydanie wczytane', { release: cur.name, feed_version: feedVersion, trips: gtfs.trips.size });
        return true;
      } catch (e) {
        // Zostaje poprzednie wydanie: paczka i kanały RT dalej pasują do siebie (N6).
        log.error('release-load', e, { release: cur.name });
        failed();
        return false;
      }
    })();
    return loading.finally(() => { loading = null; });
  }

  /** Nieudane wczytanie: kolejna próba przy następnej zmianie indeksu albo po `RELEASE_RETRY_MS`. */
  function failed() {
    failedAtMs = clock.now();
    seen.releases = undefined;
  }

  return op;
}
