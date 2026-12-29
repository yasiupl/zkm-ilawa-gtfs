// Pomiar strumienia systemu tablic z archiwum — bez sieci (sekcja 0 pkt 4, Załącznik C, 11.2).
//
//   node src/adapters/epasazer/measure.mjs --raw <katalog przewoźnika w klasie A> --day RRRR-MM-DD \
//     [--operator <slug>] [--operators-dir <katalog profili>] [--calendar] \
//     [--compare <drugi katalog przewoźnika>] [--sign <paczka GTFS.zip> [--day-type R]]
//
// Liczy na zapisanych odpowiedziach `moving_vehicles` parserem adaptera (to samo, co zobaczy
// serwer): ramki, odczyty, odczyty w służbie, kursy (linia + wariant + planowy start) z brygadą
// i numerem zadania, kursy z więcej niż jedną brygadą, wiek odczytu w chwili pobrania, odstęp
// kolejnych odczytów pojazdu. Ramka `bezZmian` to kolejne pobranie tej samej odpowiedzi — liczy
// się jako pobranie (wiek rośnie), ale jej wpisy nie są nowymi odczytami; stąd trzy liczby
// odczytów: we wpisach z pełną treścią, we wszystkich pobraniach i różnych (pojazd + czas).
//
// `--sign` sprawdza znak odchyłki na rozkładzie z paczki: pojazd jadący do słupka k odjechał
// z k−1 i nie dojechał do k, więc odchyłka d spełnia T − P(k) ≤ d ≤ T − P(k−1).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { archiveFor } from '../../archive/raw.mjs';
import { loadOperator, DEFAULT_OPERATORS_DIR } from '../../config.mjs';
import { parseCsv } from '../../lib/csv.mjs';
import { readZip } from '../../lib/zip.mjs';
import { parseHms, serviceDayForPlannedStart, serviceTimeToEpochMs } from '../../lib/time.mjs';
import { makeKey } from '../../key.mjs';
import { carrierCalendar, streamDayTypeObservations } from '../../carrier-calendar.mjs';
import { epasazerPaths } from './fetch.mjs';
import { legacyErrorOf, parseVehicles } from './parse.mjs';

/** Percentyl metodą najbliższej rangi (ta sama, którą liczono Załącznik C). */
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

const byNumber = (a, b) => a - b;

/**
 * Pomiar jednej doby archiwum strumienia.
 * @returns {Promise<object>} liczby; `readings` (gdy `keep`) — `Map(pojazd|czas → odczyt)` do porównań
 */
export async function measureStreamDay(stream, day, profile, { keep = false } = {}) {
  const vehiclesPath = epasazerPaths(profile).vehicles();
  const ttl = profile.vehicles.frame_ttl_s;
  const readStats = {};
  const frames = { records: 0, ok: 0, unchanged: 0, errors: 0, legacy_errors: 0, non_list: 0 };
  const readings = { in_full_frames: 0, all_frames: 0 };
  const inService = { in_full_frames: 0, all_frames: 0 };
  const unique = new Map();
  const uniqueInService = new Set();
  const ages = [];
  const perVehicle = new Map(); // pojazd → Set(czas odczytu) — w służbie
  const trips = new Map(); // linia|wariant|start → {brigades, tasks, serviceDays}
  const tripsByServiceDay = new Set();
  let delayRejected = 0;
  for await (const r of stream.read(day, { paths: [vehiclesPath], stats: readStats })) {
    frames.records++;
    if (!r.ok) {
      frames.errors++;
      continue;
    }
    if (legacyErrorOf(r.body)) {
      frames.legacy_errors++;
      continue;
    }
    if (!Array.isArray(r.body)) {
      frames.non_list++;
      continue;
    }
    frames.ok++;
    if (r.unchanged) frames.unchanged++;
    for (const v of parseVehicles(r.body, profile)) {
      readings.all_frames++;
      if (!r.unchanged) readings.in_full_frames++;
      const id = `${v.side}|${v.readMs}`;
      if (!unique.has(id)) unique.set(id, v);
      if (!v.inService) continue;
      inService.all_frames++;
      if (!r.unchanged) inService.in_full_frames++;
      if (v.readMs !== null) ages.push((r.tMs - v.readMs) / 1000);
      if (uniqueInService.has(id)) continue;
      uniqueInService.add(id);
      if (v.delayRejected) delayRejected++;
      if (v.readMs !== null) {
        if (!perVehicle.has(v.side)) perVehicle.set(v.side, new Set());
        perVehicle.get(v.side).add(v.readMs);
      }
      const key = `${v.line}|${v.variantId}|${v.plannedStart}`;
      if (!trips.has(key)) trips.set(key, { brigades: new Set(), tasks: new Set() });
      const t = trips.get(key);
      if (v.brigade) t.brigades.add(v.brigade);
      if (v.task) t.tasks.add(v.task);
      const sd = v.readMs !== null && v.plannedStart ? serviceDayForPlannedStart(v.readMs, v.plannedStart, profile.tz, profile.dayStartSecs) : null;
      tripsByServiceDay.add(`${sd?.serviceDate ?? '?'}|${key}`);
    }
  }
  ages.sort(byNumber);
  const gaps = [];
  for (const set of perVehicle.values()) {
    const ts = [...set].sort(byNumber);
    for (let i = 1; i < ts.length; i++) gaps.push((ts[i] - ts[i - 1]) / 1000);
  }
  gaps.sort(byNumber);
  const list = [...trips.entries()];
  const result = {
    day,
    stream: { lines: readStats.lines ?? 0, broken: readStats.broken ?? 0, unresolved: readStats.unresolved ?? 0 },
    frames,
    readings: { ...readings, unique: unique.size },
    in_service: { ...inService, unique: uniqueInService.size },
    trips: {
      count: list.length,
      by_service_day: tripsByServiceDay.size,
      with_brigade: list.filter(([, t]) => t.brigades.size).length,
      with_task: list.filter(([, t]) => t.tasks.size).length,
      with_both: list.filter(([, t]) => t.brigades.size && t.tasks.size).length,
      multi_brigade: list.filter(([, t]) => t.brigades.size > 1).map(([k, t]) => ({ trip: k, brigades: [...t.brigades] })),
      multi_task: list.filter(([, t]) => t.tasks.size > 1).map(([k, t]) => ({ trip: k, tasks: [...t.tasks] })),
    },
    age_s: {
      n: ages.length,
      median: percentile(ages, 0.5),
      p99: percentile(ages, 0.99),
      p999: percentile(ages, 0.999),
      max: ages.at(-1) ?? null,
      ttl,
      over_ttl: ages.filter((a) => a > ttl).length,
    },
    interval_s: { n: gaps.length, median: percentile(gaps, 0.5), p90: percentile(gaps, 0.9), p99: percentile(gaps, 0.99), max: gaps.at(-1) ?? null },
    delay_rejected: delayRejected,
  };
  if (keep) Object.defineProperty(result, 'readingsMap', { value: unique, enumerable: false });
  return result;
}

/**
 * Dowód znaku odchyłki na rozkładzie z paczki GTFS (klucz kursu `trip_id` z 6.3): dla każdego
 * różnego odczytu w służbie z następnym słupkiem na kursie — czy odchyłka mieści się w przedziale
 * [T − P(k), T − P(k−1)] z dodatnim czy z ujemnym znakiem, i znak przy odczytach jednoznacznych
 * (pojazd ≥ 180 s po planowym przyjeździe na k albo ≥ 180 s przed planowym odjazdem z k−1).
 */
export async function delaySignEvidence(stream, day, profile, zipBuffer, { dayType, toleranceS = 60, clearS = 180 } = {}) {
  const files = readZip(zipBuffer);
  const times = new Map();
  for (const r of parseCsv(files.get('stop_times.txt').toString('utf8'))) {
    if (!times.has(r.trip_id)) times.set(r.trip_id, []);
    times.get(r.trip_id).push({ seq: Number(r.stop_sequence), stop: r.stop_id, arr: parseHms(r.arrival_time), dep: parseHms(r.departure_time) });
  }
  for (const l of times.values()) l.sort((a, b) => a.seq - b.seq);
  const out = { readings: 0, no_trip: 0, no_stop: 0, compared: 0, fits_positive: 0, fits_negative: 0, fits_both: 0, fits_none: 0, late_clear: { positive: 0, negative: 0, zero: 0 }, early_clear: { positive: 0, negative: 0, zero: 0 } };
  const seen = new Set();
  const sign = (d) => (d > 0 ? 'positive' : d < 0 ? 'negative' : 'zero');
  for await (const r of stream.read(day, { paths: [epasazerPaths(profile).vehicles()] })) {
    if (!r.ok || !Array.isArray(r.body)) continue;
    for (const v of parseVehicles(r.body, profile)) {
      if (!v.inService || v.delaySec === null || !v.nextStopId || v.readMs === null || v.variantNo === null) continue;
      const id = `${v.side}|${v.readMs}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.readings++;
      const sd = serviceDayForPlannedStart(v.readMs, v.plannedStart, profile.tz, profile.dayStartSecs);
      let key;
      try {
        key = makeKey({ scheme: profile.key.scheme, dayType, line: v.line, variantNo: v.variantNo, direction: v.direction, startSecs: sd.startSecs });
      } catch {
        out.no_trip++;
        continue;
      }
      const trip = times.get(key);
      if (!trip) {
        out.no_trip++;
        continue;
      }
      const k = trip.findIndex((s, i) => i > 0 && s.stop === v.nextStopId);
      if (k < 0) {
        out.no_stop++;
        continue;
      }
      out.compared++;
      const pk = serviceTimeToEpochMs(sd.serviceDate, trip[k].arr, profile.tz);
      const pk1 = serviceTimeToEpochMs(sd.serviceDate, trip[k - 1].dep, profile.tz);
      const lo = (v.readMs - pk) / 1000 - toleranceS;
      const hi = (v.readMs - pk1) / 1000 + toleranceS;
      const plus = v.delaySec >= lo && v.delaySec <= hi;
      const minus = -v.delaySec >= lo && -v.delaySec <= hi;
      if (plus && minus) out.fits_both++;
      else if (plus) out.fits_positive++;
      else if (minus) out.fits_negative++;
      else out.fits_none++;
      if ((v.readMs - pk) / 1000 > clearS) out.late_clear[sign(v.delaySec)]++;
      if ((v.readMs - pk1) / 1000 < -clearS) out.early_clear[sign(v.delaySec)]++;
    }
  }
  return out;
}

function argsOf(argv) {
  const o = { operator: null, operatorsDir: DEFAULT_OPERATORS_DIR, raw: null, day: null, calendar: false, compare: null, sign: null, dayType: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--operator') o.operator = argv[++i];
    else if (a === '--operators-dir') o.operatorsDir = path.resolve(argv[++i]);
    else if (a === '--raw') o.raw = path.resolve(argv[++i]);
    else if (a === '--day') o.day = argv[++i];
    else if (a === '--calendar') o.calendar = true;
    else if (a === '--compare') o.compare = path.resolve(argv[++i]);
    else if (a === '--sign') o.sign = path.resolve(argv[++i]);
    else if (a === '--day-type') o.dayType = argv[++i];
    else throw new Error(`Nieznana opcja: ${a}`);
  }
  if (!o.raw || !o.day) throw new Error('Wymagane: --raw <katalog przewoźnika w klasie A> --day RRRR-MM-DD');
  o.operator ??= path.basename(o.raw);
  return o;
}

async function cli(argv) {
  const o = argsOf(argv);
  const profile = loadOperator(o.operator, o.operatorsDir);
  const { stream, documents } = archiveFor(o.raw, profile);
  const first = await measureStreamDay(stream, o.day, profile, { keep: Boolean(o.compare) });
  const report = { measured_on: o.raw, ...first };
  let calendar = null;
  if (o.calendar || (o.sign && !o.dayType)) {
    const observations = await streamDayTypeObservations(stream, { days: [o.day] }, profile);
    const dates = observations.map((x) => x.date).sort();
    calendar = carrierCalendar(documents, { from: dates[0] ?? o.day, to: dates.at(-1) ?? o.day, observations }, profile);
    if (o.calendar) report.carrier_calendar = { days: calendar.days, findings: calendar.findings, missing: calendar.missing, stats: calendar.stats, sources: calendar.sources.length };
  }
  if (o.compare) {
    const other = archiveFor(o.compare, profile).stream;
    const b = await measureStreamDay(other, o.day, profile, { keep: true });
    const a = first.readingsMap;
    const bm = b.readingsMap;
    let both = 0;
    for (const id of a.keys()) if (bm.has(id)) both++;
    report.compare = { measured_on: o.compare, ...b, overlap: { both, only_first: a.size - both, only_second: bm.size - both } };
  }
  if (o.sign) {
    const dayType = o.dayType ?? calendar?.days?.[o.day];
    if (!dayType) throw new Error('Nie znam typu dnia doby — podaj --day-type');
    report.delay_sign = { gtfs: o.sign, day_type: dayType, ...(await delaySignEvidence(stream, o.day, profile, fs.readFileSync(o.sign), { dayType })) };
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cli(process.argv.slice(2)).catch((e) => {
    process.stderr.write(`${e.stack || e}\n`);
    process.exitCode = 1;
  });
}
