// Zadanie nocne (SPEC 13.1): pobranie Rozkładu7xp → budowa → bramka → wydanie → pliki pochodne
// (NeTEx i GeoJSON w budowie; TIDES i punktualność zamkniętych dób; kalendarz przewoźnika).
//
// `ztm nocne [--operator <slug>] [--skip-fetch] [--day RRRR-MM-DD]`
//
// Sieć wolno otworzyć tylko w kroku pobrania; przed budową `forbidNetwork` odcina ją dla całego
// procesu (budowa: żadnej sieci, 13.1). Dlatego najpierw pobierają wszyscy przewoźnicy, potem
// buduje każdy z nich. Błąd jednego kroku nie przerywa pozostałych (NF1: brak danych degraduje
// wynik) — trafia do stanu zadania i do licznika błędów (NF5).
//
// Pisze A (strony — przez pobieracz stron), B (wydanie — przez budowę) i D (reszta).
import fs from 'node:fs';
import path from 'node:path';
import { operatorDirs } from './config.mjs';
import { archiveFor } from './archive/raw.mjs';
import { acquireLock, LockError, readJson, writeFileAtomic, writeJsonAtomic } from './lib/atomic.mjs';
import { forbidNetwork } from './lib/nonet.mjs';
import { addDays, localParts, localToEpochMs } from './lib/time.mjs';
import { processRegistry, writeState } from './lib/metrics.mjs';
import { loadRegisters } from './registers/load.mjs';
import { dayTypeOn } from './build/calendar.mjs';
import { runBuild, EXIT_FAILED, EXIT_LOCKED, EXIT_USAGE, STATE_FILE, UsageError } from './build/index.mjs';
import { openReleases } from './releases/store.mjs';

export const CARRIER_CALENDAR_FILE = 'carrier-calendar.json';
export const LOCK_FILE = '.blokada-nocne';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseArgs(args) {
  const opts = { operators: [], skipFetch: false, day: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`Opcja ${a} wymaga wartości`);
      return v;
    };
    if (a === '--operator') opts.operators.push(value());
    else if (a === '--skip-fetch') opts.skipFetch = true;
    else if (a === '--day') opts.day = value();
    else throw new UsageError(`Nieznana opcja: ${a} (dozwolone: --operator <slug>, --skip-fetch, --day RRRR-MM-DD)`);
  }
  if (opts.day !== null && !DATE_RE.test(opts.day)) throw new UsageError('--day wymaga daty RRRR-MM-DD');
  return opts;
}

/** Moduł innego właściciela, ładowany leniwie; brak modułu to krok „niedostępny”, nie awaria. */
async function optionalImport(spec) {
  try {
    return await import(spec);
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw e;
  }
}

/** Krok zadania: wynik do stanu; wyjątek liczony w `ztm_errors_total` (NF5). */
async function step(steps, name, log, fn) {
  const t0 = Date.now();
  try {
    const result = await fn();
    steps.push({ step: name, status: result?.status ?? 'ok', ...(result?.data ? { data: result.data } : {}), duration_s: (Date.now() - t0) / 1000 });
    return result;
  } catch (e) {
    log.error(`nightly-${name}`, e);
    steps.push({ step: name, status: 'error', error: e.message, duration_s: (Date.now() - t0) / 1000 });
    return { status: 'error', error: e };
  }
}

/**
 * Kalendarz przewoźnika (8.3) do `<out>/<slug>/carrier-calendar.json`. Doby od `scanFrom`
 * liczymy od nowa z archiwum; starsze bierzemy z poprzedniego pliku (o nie nikt już nie pyta,
 * więc się nie zmienią). Pierwsze uruchomienie przegląda całe archiwum. Rozbieżność z rejestrem
 * kalendarza idzie do pliku (8.3: „do raportu i do metryki”) — metrykę liczy serwer.
 */
export async function updateCarrierCalendar({ cfg, slug, today, registers, deps = {} }) {
  const profile = cfg.operators.get(slug);
  const dirs = operatorDirs(cfg, slug);
  const mod = deps.carrierCalendar ? deps : await optionalImport('./carrier-calendar.mjs');
  if (!mod?.carrierCalendar) return { status: 'unavailable', data: { reason: 'brak modułu kalendarza przewoźnika' } };
  const file = path.join(dirs.out, CARRIER_CALENDAR_FILE);
  const previous = readJson(file, null);
  const ahead = profile.sources?.epasazer?.departures_days_ahead ?? 0;
  const { documents, stream } = archiveFor(dirs.raw, profile);
  const firstDay = [documents.days()[0], stream.days()[0]].filter(Boolean).sort()[0] ?? today;
  // Doby od `from` liczymy od nowa; o dobę `d` pytano najwcześniej `ahead + 1` dni przed nią,
  // więc spisy czytamy od `from − (ahead + 1)` — wtedy każda doba od `from` ma komplet odpowiedzi.
  const from = previous?.days ? addDays(today, -(ahead + 1)) : firstDay;
  const scanFrom = addDays(from, -(ahead + 1));
  const to = addDays(today, ahead);
  // Adapter zgodności: odpowiedzi `departures/date` pierwszej implementacji leżą w strumieniu.
  const streamDays = stream.days().filter((d) => d >= scanFrom && d <= today);
  const observations = mod.streamDayTypeObservations
    ? await mod.streamDayTypeObservations(stream, { days: streamDays, from, to }, profile)
    : [];
  const cal = mod.carrierCalendar(documents, { from, to, scanFrom, observations }, profile);
  const days = {};
  for (const [d, t] of Object.entries(previous?.days ?? {})) if (d < from) days[d] = t;
  Object.assign(days, cal.days);
  const sorted = Object.fromEntries(Object.keys(days).sort().map((d) => [d, days[d]]));
  const mismatches = [];
  if (registers) {
    for (const [d, t] of Object.entries(sorted)) {
      const reg = dayTypeOn(registers.calendar, d);
      if (reg && reg !== t) mismatches.push({ date: d, carrier: t, register: reg });
    }
  }
  const sources = [...(previous?.sources ?? []).filter((s) => s.day < from), ...cal.sources];
  const value = {
    v: 1,
    operator: slug,
    updated_day: today,
    range: { from: Object.keys(sorted)[0] ?? null, to: Object.keys(sorted).at(-1) ?? null, recomputed_from: from, scanned_from: scanFrom },
    days: sorted,
    sources,
    findings: cal.findings,
    missing: cal.missing,
    mismatches,
    stats: cal.stats,
  };
  writeJsonAtomic(file, value);
  return { status: 'ok', data: { days: Object.keys(sorted).length, mismatches: mismatches.length, findings: cal.findings.length, missing: cal.missing.length } };
}

/** Wydanie obowiązujące w dobie: ostatnie opublikowane przed końcem tej doby obsługi (11.9). */
export function releaseForDay(index, day, profile) {
  const end = localToEpochMs(addDays(day, 1), profile.dayStartSecs, profile.tz);
  const candidates = (index.wydania ?? []).filter((w) => Date.parse(w.opublikowane) < end);
  return candidates.at(-1) ?? null;
}

/**
 * Zamknięte doby archiwum RT bez paczki w `history/` → TIDES i punktualność (11.8, 11.9).
 * Liczy moduł RT; tu tylko wybór dób, wydania obowiązującego i zapis do klasy D.
 */
export async function closeDays({ cfg, slug, today, deps = {} }) {
  const profile = cfg.operators.get(slug);
  const dirs = operatorDirs(cfg, slug);
  const tides = deps.tides ?? await optionalImport('./tides/index.mjs');
  const punctuality = deps.punctuality ?? await optionalImport('./rt/punctuality.mjs');
  const buildTidesDay = tides?.buildTidesDay;
  const punctualityOfDay = punctuality?.punctualityOfDay;
  if (!buildTidesDay && !punctualityOfDay) return { status: 'unavailable', data: { reason: 'brak modułów TIDES i punktualności' } };
  const archiveDir = path.join(dirs.rt, 'archive');
  let closed = [];
  try {
    closed = fs.readdirSync(archiveDir).map((f) => /^(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/.exec(f)?.[1]).filter(Boolean).sort();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const store = openReleases(dirs.releases);
  const index = store.index();
  const done = [];
  for (const day of closed.filter((d) => d < today)) {
    const dir = path.join(dirs.out, 'history', day);
    const release = releaseForDay(index, day, profile);
    const releaseZip = release ? store.read(release.wersja) : null;
    if (buildTidesDay && !fs.existsSync(path.join(dir, 'tides.zip'))) {
      const r = await buildTidesDay({ day, rtDir: dirs.rt, releaseZip, release: release?.wersja ?? null, profile, brand: cfg.brand });
      const zip = Buffer.isBuffer(r) ? r : r?.zip;
      if (zip) writeFileAtomic(path.join(dir, 'tides.zip'), zip);
    }
    if (punctualityOfDay && !fs.existsSync(path.join(dir, 'punctuality.json'))) {
      const p = await punctualityOfDay({ day, rtDir: dirs.rt, releaseZip, profile });
      if (p) writeJsonAtomic(path.join(dir, 'punctuality.json'), p);
    }
    done.push(day);
  }
  return { status: 'ok', data: { closed_days: closed.length, processed: done } };
}

/**
 * Jedno zadanie nocne jednego przewoźnika (bez kroku pobrania — ten idzie dla wszystkich przed
 * odcięciem sieci, w `main`).
 */
export async function runNightly({ cfg, slug, day = null, today = null, log, deps = {}, now = () => Date.now(), steps = [] }) {
  const profile = cfg.operators.get(slug);
  const dirs = operatorDirs(cfg, slug);
  const gateDay = today ?? localParts(now(), profile.tz).date;
  let lock;
  try {
    lock = acquireLock(path.join(dirs.out, LOCK_FILE), { what: 'zadanie nocne' });
  } catch (e) {
    if (e instanceof LockError) {
      log.error('lock', e);
      return { code: EXIT_LOCKED, steps };
    }
    throw e;
  }
  let code = 0;
  try {
    let build = null;
    await step(steps, 'build', log, async () => {
      build = await runBuild({ cfg, slug, day, today: gateDay, publish: true, log, deps, now });
      return { status: build.report?.result ?? 'locked', data: { release: build.report?.release ?? null, feed_version: build.report?.feed_version ?? null, reason: build.report?.reason ?? null } };
    });
    code = build?.code ?? EXIT_FAILED;
    let registers = null;
    try {
      registers = loadRegisters(dirs.registers);
    } catch (e) {
      log.error('registers', e);
    }
    const cal = await step(steps, 'carrier_calendar', log, () => updateCarrierCalendar({ cfg, slug, today: gateDay, registers, deps: deps.carrierCalendarModule ?? {} }));
    const hist = await step(steps, 'closed_days', log, () => closeDays({ cfg, slug, today: gateDay, deps }));
    if ([cal, hist].some((r) => r?.status === 'error') && code === 0) code = EXIT_FAILED;
  } finally {
    // Stan dla metryk: ten z budowy, uzupełniony o kroki zadania.
    const file = path.join(dirs.out, STATE_FILE);
    try {
      const state = readJson(file, null) ?? {};
      const { updated_ms: _u, families = [], ...rest } = state;
      // Rodziny z budowy + bieżący licznik błędów procesu (kroki po budowie też liczą błędy, NF5).
      const own = families.filter((fam) => fam.name !== 'ztm_errors_total');
      writeState(file, { ...rest, families: [...own, ...processRegistry.toFamilies()], nightly: { end_ms: now(), steps } });
    } catch (e) {
      log.error('nightly-state', e);
    }
    lock.release();
  }
  return { code, steps };
}

/** Pobranie stron Rozkładu7xp do archiwum (SKŁADANIE: `src/fetchers/pages.mjs`). */
export async function fetchStep({ cfg, slug, log, deps = {} }) {
  const profile = cfg.operators.get(slug);
  const dirs = operatorDirs(cfg, slug);
  const mod = deps.fetchPages ? deps : await optionalImport('./fetchers/pages.mjs');
  if (!mod?.fetchPages) return { status: 'unavailable', data: { reason: 'brak modułu pobierania stron' } };
  const registers = loadRegisters(dirs.registers);
  const archive = archiveFor(dirs.raw, profile);
  const r = await mod.fetchPages({ archive, profile, brand: cfg.brand, registers, log });
  return { status: 'ok', data: r && typeof r === 'object' ? r : null };
}

/** `ztm nocne` */
export async function main(args, { cfg, log }) {
  let opts;
  try {
    opts = parseArgs(args);
  } catch (e) {
    if (e instanceof UsageError) {
      log.error('usage', e);
      return EXIT_USAGE;
    }
    throw e;
  }
  const slugs = opts.operators.length ? opts.operators : [...cfg.operators.keys()];
  for (const slug of slugs) {
    if (!cfg.operators.has(slug)) {
      log.error('usage', new Error(`Przewoźnika ${slug} nie ma w instancji`));
      return EXIT_USAGE;
    }
  }
  const stepsOf = new Map(slugs.map((s) => [s, []]));
  if (!opts.skipFetch && !opts.day) {
    for (const slug of slugs) await step(stepsOf.get(slug), 'fetch', log.child(slug), () => fetchStep({ cfg, slug, log: log.child(slug) }));
  } else {
    for (const slug of slugs) stepsOf.get(slug).push({ step: 'fetch', status: 'skipped' });
  }
  // Od tej chwili proces nie łączy się z siecią — budowa i pliki pochodne liczą się z archiwum.
  forbidNetwork('budowa');
  let worst = 0;
  for (const slug of slugs) {
    const r = await runNightly({ cfg, slug, day: opts.day, log: log.child(slug), steps: stepsOf.get(slug) });
    process.stdout.write(`${JSON.stringify({ operator: slug, code: r.code, steps: r.steps.map((s) => ({ step: s.step, status: s.status })) })}\n`);
    worst = Math.max(worst, r.code);
  }
  return worst;
}
