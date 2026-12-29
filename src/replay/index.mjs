// Odtwarzacz historii (SPEC 11.7, 15 krok 13): `ztm odtworz --operator <slug> --day RRRR-MM-DD
// --out <katalog> [--release <zip>] [--registers <katalog>] [--carrier-calendar <plik>|none]
// [--no-close]`.
//
// Przelicza dowolną dobę z archiwum surowego bez sieci: składa migawki tak, jak pobieracz
// (treść tylko z udanych pobrań, CONTRACTS 5), i podaje je temu samemu silnikowi RT, którego
// używa serwer — do **własnego** katalogu (`<out>/<slug>/{archive,observations,punctuality}`),
// nigdy do klasy C serwera. Ten sam silnik i ta sama sekwencja migawek dają te same pliki co do
// bajtu, a dwa przebiegi — identyczny wynik.
//
// Okno migawek: od północy doby (minus 10 min zapasu na zegar pojazdu) do końca doby obsługi
// z zapasem silnika. Odczyt z planowym startem po północy może należeć do doby poprzedniej
// (6.7), więc dziennik doby zbiera też odczyty sprzed 03:00. Wydanie: `--release` albo
// obowiązujące w dobie według archiwum wydań (ostatnie opublikowane przed końcem doby, jak w
// zadaniu nocnym). Kalendarz przewoźnika: plik, `none` albo policzony z archiwum surowego.
import fs from 'node:fs';
import path from 'node:path';
import { archiveFor } from '../archive/raw.mjs';
import { emptySnapshot } from '../archive/snapshot.mjs';
import { carrierCalendar as computeCarrierCalendar, streamDayTypeObservations } from '../carrier-calendar.mjs';
import { operatorDirs } from '../config.mjs';
import { applyEvents } from '../fetchers/follow.mjs';
import { sha256 } from '../lib/hash.mjs';
import { forbidNetwork } from '../lib/nonet.mjs';
import { Registry } from '../lib/metrics.mjs';
import { addDays, isoLocal, localToEpochMs } from '../lib/time.mjs';
import { loadRegisters } from '../registers/load.mjs';
import { openReleases } from '../releases/store.mjs';
import { parseArchive } from '../rt/archive.mjs';
import { CLOSE_GRACE_MS, createRtEngine, serviceDayEndMs, snapshotClockMs } from '../rt/engine.mjs';
import { dayTypeFor } from '../rt/bind.mjs';
import { loadSchedule } from '../rt/schedule.mjs';
import { defaultAdapter } from '../rt/source.mjs';

export const EXIT_USAGE = 2;
export const EXIT_EXISTS = 73;
/** Zapas przed północą doby: zegar pojazdu bywa przed zegarem pobieracza. */
export const WARMUP_MS = 10 * 60_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class UsageError extends Error {}

export function parseArgs(args) {
  const o = { operator: null, day: null, out: null, release: null, registers: null, carrierCalendar: null, close: true };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new UsageError(`Brak wartości opcji ${a}`);
      return v;
    };
    if (a === '--operator') o.operator = value();
    else if (a === '--day') o.day = value();
    else if (a === '--out') o.out = value();
    else if (a === '--release') o.release = value();
    else if (a === '--registers') o.registers = value();
    else if (a === '--carrier-calendar') o.carrierCalendar = value();
    else if (a === '--no-close') o.close = false;
    else throw new UsageError(`Nieznana opcja: ${a}`);
  }
  if (!o.day || !DATE_RE.test(o.day)) throw new UsageError('Podaj --day RRRR-MM-DD');
  if (!o.out) throw new UsageError('Podaj --out <katalog> — odtwarzacz pisze tylko do własnego katalogu');
  return o;
}

/** Okno migawek doby `day`: [północ − zapas, koniec doby obsługi + zapas silnika). */
export function replayWindow(day, profile) {
  return { fromMs: localToEpochMs(day, 0, profile.tz) - WARMUP_MS, toMs: serviceDayEndMs(day, profile) + CLOSE_GRACE_MS };
}

/** Wydanie obowiązujące w dobie: ostatnie opublikowane przed końcem doby obsługi (jak zadanie nocne). */
export function releaseForDay(index, day, profile) {
  const end = serviceDayEndMs(day, profile);
  return (index?.wydania ?? []).filter((w) => Date.parse(w.opublikowane) < end).at(-1) ?? null;
}

/**
 * Zdarzenia strumienia (pojazdy, komunikaty) z dób archiwum w kolejności zapisu. Treść
 * w starym formacie błędu (`{blad, tresc}`) to nieudane pobranie, nie odpowiedź.
 */
export async function* streamEvents(stream, days, profile, adapter = defaultAdapter, counts = {}, counted = () => true) {
  const paths = adapter.streamPaths(profile);
  const kindOf = (p) => (p === paths.vehicles ? 'vehicles' : p === paths.messages ? 'messages' : null);
  const available = new Set(stream.days());
  for (const d of days) {
    if (!available.has(d)) continue;
    for await (const r of stream.read(d, { paths: [paths.vehicles, paths.messages] })) {
      const kind = kindOf(r.path);
      if (!kind) continue;
      const legacy = r.ok ? adapter.legacyErrorOf(r.body) : null;
      // Liczniki raportu tylko z okna odtwarzanej doby — sąsiednie doby czytamy dla stanu migawki.
      if (counted(r.tMs)) {
        counts[`${kind}_${r.ok && !legacy ? 'ok' : 'error'}`] = (counts[`${kind}_${r.ok && !legacy ? 'ok' : 'error'}`] ?? 0) + 1;
        if (legacy) counts.legacy_errors = (counts.legacy_errors ?? 0) + 1;
      }
      yield legacy || !r.ok
        ? { kind, tMs: r.tMs, ok: false, body: undefined, sha: null, error: legacy ? legacy.error : r.error }
        : { kind, tMs: r.tMs, ok: true, body: r.body, sha: r.sha, error: null };
    }
  }
}

const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
const sortedObject = (map) => Object.fromEntries([...map].sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'pl', { numeric: true })));

/**
 * Odtworzenie doby do katalogu `outRtDir` (`<out>/<slug>`).
 * @returns {Promise<object>} raport (deterministyczny — bez czasu uruchomienia)
 */
export async function replayDay({ profile, raw, day, outRtDir, schedule, tripRegister, carrierCalendar, adapter = defaultAdapter, close = true, log = null }) {
  const { fromMs, toMs } = replayWindow(day, profile);
  const dayStartMs = localToEpochMs(day, profile.dayStartSecs, profile.tz);
  const dayEndMs = serviceDayEndMs(day, profile);
  const only = (d) => d === day;
  const engine = createRtEngine({ profile, rtDir: outRtDir, log, registry: new Registry(), adapter, dayFilter: { archive: only, observations: only } });
  engine.setSchedule(schedule, { tripRegister, carrierCalendar });

  const snapshot = emptySnapshot(profile.slug);
  const streamCounts = {};
  const feeds = { frames: 0, vp_entities: 0, tu_entities: 0, tu_trip_ids_in_release: 0, tu_without_stu: 0, max_vehicles: 0 };
  let lastVehiclesKey = null;
  const inWindow = (tMs) => tMs >= fromMs && tMs < toMs;
  for await (const e of streamEvents(raw.stream, [addDays(day, -1), day, addDays(day, 1)], profile, adapter, streamCounts, inWindow)) {
    const changed = applyEvents(snapshot, [e]);
    if (!changed || e.tMs < fromMs || e.tMs >= toMs) continue;
    const clockMs = snapshotClockMs(snapshot);
    engine.onSnapshot({ ...snapshot }, clockMs);
    // Kanały w chwili pobrania każdej nowej treści pojazdów w dobie obsługi (miara 100% trip_id).
    const key = snapshot.vehicles ? `${snapshot.vehicles.t_ms}|${snapshot.vehicles.sha}` : null;
    if (e.kind === 'vehicles' && key !== lastVehiclesKey && e.tMs >= dayStartMs && e.tMs < dayEndMs) {
      const cur = engine.current(clockMs);
      feeds.frames++;
      feeds.vp_entities += cur.vehiclePositions.json.entity.length;
      feeds.max_vehicles = Math.max(feeds.max_vehicles, cur.vehiclePositions.json.entity.length);
      for (const t of cur.tripUpdates.json.entity) {
        feeds.tu_entities++;
        if (schedule.trips.has(t.trip_update.trip.trip_id)) feeds.tu_trip_ids_in_release++;
        if (!t.trip_update.stop_time_update?.length) feeds.tu_without_stu++;
      }
    }
    lastVehiclesKey = key;
  }
  if (close) engine.closeThrough(day);
  engine.close();

  const stats = engine.stats(dayEndMs);
  const archiveFile = close ? engine.archiveFile(day) : null;
  const rows = [];
  const archiveDir = path.join(outRtDir, 'archive');
  for (const name of [`${day}.jsonl.gz`, `${day}.jsonl`]) {
    const f = path.join(archiveDir, name);
    if (!fs.existsSync(f)) continue;
    rows.push(...parseArchive(fs.readFileSync(f), { gz: name.endsWith('.gz') }));
    break;
  }
  const levels = new Map();
  const reasons = new Map();
  const vehicles = new Set();
  const unboundVehicles = new Set();
  let rawBytes = 0;
  for (const r of rows) {
    count(levels, r.level === null ? 'none' : String(r.level));
    count(reasons, r.reason);
    vehicles.add(r.vehicle);
    if (r.level === null) unboundVehicles.add(r.vehicle);
    rawBytes += Buffer.byteLength(JSON.stringify(r)) + 1;
  }
  const log2 = engine.history.journeys(day);
  const journeys = log2?.journeys ?? [];
  const byLevel = new Map();
  const keysByType = new Map();
  for (const j of journeys) {
    if (!j.key) {
      count(byLevel, 'none');
      continue;
    }
    count(byLevel, String(Math.min(...j.levels)));
    count(keysByType, j.key.split('-')[1]);
  }
  const releaseByType = new Map();
  for (const t of schedule.trips.values()) if (t.key) count(releaseByType, t.key.dayType);
  const reasonsOf = new Map();
  for (const r of rows) {
    if (r.level !== null || !r.planned_start) continue;
    const k = `${r.line ?? ''}|${r.variant ?? ''}|${r.planned_start}`;
    if (!reasonsOf.has(k)) reasonsOf.set(k, new Map());
    count(reasonsOf.get(k), r.reason);
  }
  const punct = engine.history.day(day);
  const day1 = dayTypeFor(day, schedule, carrierCalendar);
  return {
    v: 1,
    operator: profile.slug,
    day,
    window: { from: isoLocal(fromMs, profile.tz), to: isoLocal(toMs, profile.tz) },
    feed_version: schedule.feedVersion,
    day_type: { carrier: day1.carrier, release: day1.release, used: day1.dayType, mismatch: day1.mismatch },
    stream: sortedObject(new Map(Object.entries(streamCounts))),
    archive: {
      file: archiveFile ? path.basename(archiveFile) : null,
      rows: rows.length,
      bytes_gz: archiveFile ? fs.statSync(archiveFile).size : null,
      bytes_jsonl: rawBytes,
      levels: sortedObject(levels),
      reasons: sortedObject(reasons),
      vehicles: vehicles.size,
      vehicles_with_unbound_readings: unboundVehicles.size,
      late_readings: stats.archive.late,
    },
    observations: {
      closed: log2?.closed ?? null,
      journeys: journeys.length,
      by_first_level: sortedObject(byLevel),
      bound_keys_by_day_type: sortedObject(keysByType),
      release_keys_by_day_type: sortedObject(releaseByType),
      unbound: journeys.filter((j) => !j.key).map((j) => ({
        line: j.line, variant: j.variant, planned_start: j.planned_start, readings: j.readings,
        vehicles: j.vehicles, brigades: j.brigades, tasks: j.tasks,
        reasons: sortedObject(reasonsOf.get(`${j.line ?? ''}|${j.variant ?? ''}|${j.planned_start}`) ?? new Map()),
      })),
      late: stats.observations.late,
      without_start: stats.observations.without_start,
    },
    conflicts: stats.conflicts_total,
    feeds,
    punctuality: punct ? {
      passages: punct.razem.obserwacji,
      median_s: punct.razem.mediana,
      p90_s: punct.razem.p90,
      min_s: punct.razem.min,
      max_s: punct.razem.max,
      punctual_ratio: punct.razem.punctual_ratio,
    } : null,
  };
}

/** Kalendarz przewoźnika do odtworzenia: plik, `none` albo z archiwum surowego (doby D−1…D+1). */
async function carrierCalendarFor(opt, raw, day, profile) {
  if (opt === 'none') return null;
  if (opt) return JSON.parse(fs.readFileSync(opt, 'utf8'));
  const from = addDays(day, -1);
  const to = addDays(day, 1);
  const days = raw.stream.days().filter((d) => d >= addDays(day, -2) && d <= to);
  const observations = await streamDayTypeObservations(raw.stream, { days, from, to }, profile);
  return computeCarrierCalendar(raw.documents, { from, to, observations }, profile);
}

const inside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export async function main(args, { cfg, log, out = (s) => process.stdout.write(s) }) {
  let o;
  try {
    o = parseArgs(args);
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`${e.message}\nUżycie: ztm odtworz --operator <slug> --day RRRR-MM-DD --out <katalog> [--release <zip>] [--registers <katalog>] [--carrier-calendar <plik>|none] [--no-close]\n`);
      return EXIT_USAGE;
    }
    throw e;
  }
  forbidNetwork('odtwarzacz');
  const slug = o.operator ?? cfg.instance.default_operator;
  const profile = cfg.operators.get(slug);
  if (!profile) {
    process.stderr.write(`Nieznany przewoźnik: ${slug}\n`);
    return EXIT_USAGE;
  }
  const dirs = operatorDirs(cfg, slug);
  if (inside(o.out, cfg.dirs.rt) || inside(cfg.dirs.rt, o.out)) {
    process.stderr.write('Odtwarzacz nie pisze do archiwum RT serwera (klasa C) — podaj osobny --out\n');
    return EXIT_USAGE;
  }
  const outRtDir = path.join(path.resolve(o.out), slug);
  const existing = [`archive/${o.day}.jsonl`, `archive/${o.day}.jsonl.gz`, `observations/${o.day}.json`].filter((f) => fs.existsSync(path.join(outRtDir, f)));
  if (existing.length) {
    process.stderr.write(`W ${outRtDir} jest już wynik doby ${o.day} (${existing.join(', ')}) — odtwarzacz niczego nie nadpisuje; podaj pusty katalog\n`);
    return EXIT_EXISTS;
  }

  let releaseZip;
  let releaseName;
  if (o.release) {
    releaseZip = fs.readFileSync(o.release);
    releaseName = path.basename(o.release).replace(/\.zip$/, '');
  } else {
    const store = openReleases(dirs.releases);
    const entry = releaseForDay(store.index(), o.day, profile);
    if (!entry) {
      process.stderr.write(`Brak wydania opublikowanego przed końcem doby ${o.day} — podaj --release <zip>\n`);
      return EXIT_USAGE;
    }
    releaseZip = store.read(entry.wersja);
    releaseName = entry.wersja;
  }
  const schedule = loadSchedule(releaseZip, profile);
  const registers = loadRegisters(o.registers ?? profile.registersDir);
  const raw = archiveFor(dirs.raw, profile);
  const calendar = await carrierCalendarFor(o.carrierCalendar, raw, o.day, profile);

  log.info('odtwarzanie doby', { operator: slug, day: o.day, release: releaseName });
  const report = await replayDay({ profile, raw, day: o.day, outRtDir, schedule, tripRegister: registers.trips, carrierCalendar: calendar, close: o.close, log });
  report.release = { name: releaseName, sha256: sha256(releaseZip), feed_version: schedule.feedVersion };
  report.carrier_calendar = calendar ? { days: Object.fromEntries(Object.entries(calendar.days ?? {}).filter(([d]) => d >= addDays(o.day, -1) && d <= addDays(o.day, 1))), source: o.carrierCalendar ?? 'archiwum surowe' } : null;
  report.registers = { trips: registers.trips.size, with_operator_trip_id: [...registers.trips.values()].filter((t) => t.operator_trip_id).length };
  fs.mkdirSync(path.join(outRtDir, 'replay'), { recursive: true });
  fs.writeFileSync(path.join(outRtDir, 'replay', `${o.day}.json`), `${JSON.stringify(report, null, 2)}\n`);
  out(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}
