// Budowa (SPEC 7, 10.1, 13.1): archiwum stron + rejestry → paczka → bramka → wydanie.
//
// `ztm budowa [--operator <slug>] [--day RRRR-MM-DD] [--today RRRR-MM-DD] [--no-publish]`
//
// Budowa nie wychodzi do sieci (NF1) — `forbidNetwork` zamienia każdą próbę połączenia w błąd.
// Czyta rejestry, nigdy ich nie zmienia (F9). Kolejność publikacji (10.1 pkt 5): pliki pochodne
// do `derived/<wydanie>/` → dopisanie wydania i zmiana `aktualne` jednym zapisem indeksu →
// raport. Przed bramką nic nie wychodzi do odbiorców; odrzucona paczka trafia z powodem do
// `rejected/`, a pliki wydania zostają bajt w bajt te same. Raport i stan dla metryk powstają
// przy każdej budowie — także odrzuconej i przerwanej (F6, 10.1 pkt 4).
import fs from 'node:fs';
import path from 'node:path';
import { operatorDirs } from '../config.mjs';
import { PROGRAM } from '../version.mjs';
import { archiveFor } from '../archive/raw.mjs';
import { acquireLock, LockError, writeFileAtomic, writeJsonAtomic } from '../lib/atomic.mjs';
import { shortHash, sha256 } from '../lib/hash.mjs';
import { Registry, processRegistry, writeState } from '../lib/metrics.mjs';
import { forbidNetwork } from '../lib/nonet.mjs';
import { isoLocal, localParts } from '../lib/time.mjs';
import { loadRegisters } from '../registers/load.mjs';
import { runGate, rejectionReason } from '../gate/index.mjs';
import { openReleases, ReleaseConflictError } from '../releases/store.mjs';
import { buildGtfs } from './gtfs.mjs';
import { buildNetex, netexZip } from './netex.mjs';
import { buildGeojson, geojsonText } from './geojson.mjs';
import { diffAgainstRelease, groupFindings, severityCounts, timepointZero, writeBuildReport, REPORT_FILE } from './report.mjs';

export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_REJECTED = 3;
export const EXIT_LOCKED = 75;

export const PAGES_SOURCE = 'rozklad7xp';
export const STATE_FILE = path.join('state', 'nightly.json');
export const LOCK_FILE = '.blokada-budowa';

export class UsageError extends Error {}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseArgs(args) {
  const opts = { operators: [], day: null, today: null, publish: true };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`Opcja ${a} wymaga wartości`);
      return v;
    };
    if (a === '--operator') opts.operators.push(value());
    else if (a === '--day') opts.day = value();
    else if (a === '--today') opts.today = value();
    else if (a === '--no-publish') opts.publish = false;
    else throw new UsageError(`Nieznana opcja: ${a} (dozwolone: --operator <slug>, --day RRRR-MM-DD, --today RRRR-MM-DD, --no-publish)`);
  }
  for (const [k, v] of [['--day', opts.day], ['--today', opts.today]]) {
    if (v !== null && !DATE_RE.test(v)) throw new UsageError(`${k} wymaga daty RRRR-MM-DD`);
  }
  return opts;
}

/** Ostatnia doba archiwum, w której są strony Rozkładu7xp. */
export function lastPagesDay(documents) {
  for (const day of [...documents.days()].reverse()) {
    if (documents.records(day).records.some((r) => r.zrodlo === PAGES_SOURCE && r.sha)) return day;
  }
  return null;
}

async function defaultAssemble() {
  try {
    const mod = await import('./assemble.mjs');
    return mod.assemble;
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND') return null;
    throw e;
  }
}

/**
 * Odjazdy z rozkładów przystankowych tej budowy (adapter Rozkładu7xp, ten sam licznik co kontrola
 * zewnętrzna) — tylko do przyczyn różnic w raporcie; brak adaptera nie zatrzymuje budowy.
 */
async function pageDeparturesOf(documents, profile, log) {
  try {
    const mod = await import('../adapters/rozklad7xp/control.mjs');
    return mod.stopPageDepartures(documents, profile).departures;
  } catch (e) {
    log.error('report-pages', e);
    return null;
  }
}

/** Znacznik odrzuconej paczki: `RRRRMMDDTHHMMSSZ` w UTC — niezależny od strefy procesu. */
export const rejectedStamp = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll('-', '').replaceAll(':', '');

/**
 * Pliki pochodne wydania (9.1): NeTEx (gdy moduł włączony), GeoJSON słupków i przebiegów.
 * Wyprowadzone z plików paczki — wyłączenie modułu nie zmienia rdzenia.
 */
export function derivedFiles({ gtfs, registers, profile, brand, modules = {} }) {
  const out = [];
  const info = {};
  if (modules.netex !== false) {
    const netex = buildNetex({ files: gtfs.files, profile, brand, registers });
    const zip = netexZip(netex, gtfs.validFrom);
    out.push({ name: 'netex.zip', data: zip });
    info['netex.zip'] = { bytes: zip.length, sha256: sha256(zip), counts: netex.counts };
  }
  const geo = buildGeojson({ files: gtfs.files, registers });
  for (const [name, fc] of [['stops.geojson', geo.stops], ['routes.geojson', geo.routes]]) {
    const data = Buffer.from(geojsonText(fc), 'utf8');
    out.push({ name, data });
    info[name] = { bytes: data.length, sha256: sha256(data), features: fc.features.length };
  }
  return { files: out, info };
}

/** Stan zadania dla `/metrics` (13.5) — rodziny metryk + pola opisowe (CONTRACTS 9). */
export function stateOf({ slug, brand, report, endedMs }) {
  const reg = new Registry();
  const op = { operator: slug };
  // Liczba problemów, nie rodzajów: wpis bramki niesie licznik wystąpień (`data.count`).
  const count = (severity) => (report.gate?.findings ?? []).filter((f) => f.severity === severity).reduce((n, f) => n + (Number.isFinite(f.data?.count) ? f.data.count : 1), 0);
  const errors = count('error');
  const warnings = count('warning');
  const passed = report.gate ? (report.gate.passed ? 1 : 0) : 0;
  reg.gauge('ztm_gate_passed', '1 — ostatnia budowa przeszła bramkę, 0 — odrzucona albo przerwana').set(op, passed);
  const f = reg.gauge('ztm_gate_findings', 'Błędy i ostrzeżenia bramki ostatniej budowy');
  f.set({ ...op, severity: 'error' }, errors);
  f.set({ ...op, severity: 'warning' }, warnings);
  if (report.feed_version) reg.gauge('ztm_build_info', 'Wersja feedu ostatniej budowy (stała 1)').set({ ...op, feed_version: report.feed_version, publisher: brand.name }, 1);
  if (report.release?.current) reg.gauge('ztm_release_info', 'Bieżące wydanie (stała 1)').set({ ...op, release: report.release.current }, 1);
  const families = [...reg.toFamilies(), ...processRegistry.toFamilies()];
  return {
    families,
    operator: slug,
    build_end_ms: endedMs,
    gate_passed: report.gate ? report.gate.passed : false,
    findings: { error: errors, warning: warnings },
    feed_version: report.feed_version ?? null,
    release: report.release?.current ?? null,
    result: report.result,
  };
}

/**
 * Jedna budowa jednego przewoźnika.
 * @param {object} p
 * @param {object} p.cfg           wynik `loadInstance`
 * @param {string} p.slug
 * @param {string|null} [p.day]    doba archiwum stron (domyślnie ostatnia ze stronami)
 * @param {string|null} [p.today]  data bramki (domyślnie dziś w strefie przewoźnika)
 * @param {boolean} [p.publish]
 * @param {object} p.log
 * @param {{assemble?: Function, externalControl?: Function}} [p.deps]  wstrzyknięcia (testy)
 * @param {() => number} [p.now]
 * @returns {Promise<{code: number, report: object, reportFile: string}>}
 */
export async function runBuild({ cfg, slug, day = null, today = null, publish = true, log, deps = {}, now = () => Date.now() }) {
  const profile = cfg.operators.get(slug);
  if (!profile) throw new UsageError(`Przewoźnika ${slug} nie ma w instancji`);
  const brand = cfg.brand;
  const dirs = operatorDirs(cfg, slug);
  const startedMs = now();
  const gateDay = today ?? localParts(startedMs, profile.tz).date;
  const report = {
    v: 1,
    program: PROGRAM,
    operator: slug,
    publisher: brand.name,
    started: isoLocal(startedMs, profile.tz),
    ended: null,
    duration_s: null,
    pages_day: day,
    gate_day: gateDay,
    publish,
    result: null,
    reason: null,
    feed_version: null,
    release: null,
  };

  let lock;
  try {
    lock = acquireLock(path.join(dirs.out, LOCK_FILE), { what: 'budowa' });
  } catch (e) {
    if (e instanceof LockError) {
      log.error('lock', e);
      return { code: EXIT_LOCKED, report: null, reportFile: null };
    }
    throw e;
  }

  let code = EXIT_FAILED;
  const store = openReleases(dirs.releases);
  try {
    // --- wejścia: rejestry (tylko odczyt) i archiwum stron tej budowy
    const registers = loadRegisters(dirs.registers);
    report.inputs = { registers: registers.hashes };
    const { documents: archive } = archiveFor(dirs.raw, profile);
    const pagesDay = day ?? lastPagesDay(archive);
    report.pages_day = pagesDay;
    if (!pagesDay) throw new Error('archiwum stron jest puste — nie ma z czego budować');
    const documents = archive.documentsOfDay(pagesDay, { source: PAGES_SOURCE });
    if (!documents.size) throw new Error(`w archiwum doby ${pagesDay} nie ma stron Rozkładu7xp`);
    report.inputs.pages = documents.size;

    const assemble = deps.assemble ?? await defaultAssemble();
    if (!assemble) throw new Error('moduł składania (src/build/assemble.mjs) niedostępny — budowa nie ma kursów');
    const model = await assemble({ documents, registers, profile, day: pagesDay });
    report.inputs.pages_used = model.inputs?.length ?? null;
    report.inputs.pages_digest = shortHash(JSON.stringify(model.inputs ?? []), 16);

    // --- paczka
    const gtfs = buildGtfs({ model, registers, profile, brand, programVersion: PROGRAM });
    report.feed_version = gtfs.feedVersion;
    report.valid = { from: gtfs.validFrom, to: gtfs.validTo };
    report.package = { bytes: gtfs.zip.length, sha256: sha256(gtfs.zip), name: null };
    report.counts = gtfs.counts;
    report.manifest = gtfs.manifest;
    report.timepoint_zero = timepointZero(model);
    report.rules = groupFindings([...(model.findings ?? []), ...gtfs.findings]);

    // --- bramka: poprzednie wydanie z archiwum wydań jest bazą progu regresji
    const current = store.current();
    const previous = current && fs.existsSync(current.file) ? { name: current.name, zip: fs.readFileSync(current.file) } : null;
    if (current && !previous) log.error('release-file', new Error(`brak pliku bieżącego wydania ${current.name}`));
    const gate = await runGate({
      files: gtfs.files,
      zip: gtfs.zip,
      previous,
      documents,
      registers,
      profile,
      today: gateDay,
      modelFindings: [...(model.findings ?? []), ...gtfs.findings],
      externalControl: deps.externalControl ?? null,
    });
    // Istniejąca nazwa wydania z inną treścią to odrzucenie, nie nadpisanie (N21).
    let naming = null;
    try {
      naming = store.check(gtfs.zip, gtfs.validFrom);
      report.package.name = naming.name;
    } catch (e) {
      if (!(e instanceof ReleaseConflictError)) throw e;
      gate.findings.push({ check: 'release_name', severity: 'error', message: e.message, data: {} });
      gate.passed = false;
    }
    report.gate = { passed: gate.passed, findings: gate.findings, counts: gate.counts, regression: gate.regression, external: gate.external };
    report.diff = diffAgainstRelease({ files: gtfs.files, previous, model, pageDepartures: await pageDeparturesOf(documents, profile, log) });

    if (!gate.passed) {
      // --- odrzucenie: paczka z powodem do wglądu, wydanie bez zmian
      const reason = rejectionReason(gate.findings);
      const base = `${rejectedStamp(now())}-${shortHash(gtfs.zip)}`;
      const rejDir = path.join(dirs.out, 'rejected');
      writeFileAtomic(path.join(rejDir, `${base}.zip`), gtfs.zip);
      writeJsonAtomic(path.join(rejDir, `${base}.json`), {
        v: 1,
        operator: slug,
        rejected_at: isoLocal(now(), profile.tz),
        feed_version: gtfs.feedVersion,
        valid_from: gtfs.validFrom,
        bytes: gtfs.zip.length,
        sha256: sha256(gtfs.zip),
        reason,
        findings: gate.findings.filter((f) => f.severity !== 'info'),
        counts: gate.counts,
        previous_release: previous?.name ?? null,
      });
      report.result = 'rejected';
      report.reason = reason;
      report.rejected = { zip: `rejected/${base}.zip`, json: `rejected/${base}.json` };
      report.release = { name: null, created: false, current: current?.name ?? null };
      log.warn('bramka odrzuciła paczkę', { operator: slug, reason });
      code = EXIT_REJECTED;
    } else if (!publish) {
      report.result = 'not_published';
      report.reason = 'budowa bez publikacji (--no-publish)';
      report.release = { name: naming.name, created: false, current: current?.name ?? null };
      code = 0;
    } else {
      // --- publikacja: pliki pochodne → wydanie + wskaźnik (jeden zapis) → raport
      const derived = derivedFiles({ gtfs, registers, profile, brand, modules: cfg.instance.modules ?? {} });
      const derivedDir = path.join(dirs.out, 'derived', naming.name);
      for (const f of derived.files) writeFileAtomic(path.join(derivedDir, f.name), f.data);
      report.derived = derived.info;
      const added = store.add(gtfs.zip, {
        validFrom: gtfs.validFrom,
        feedVersion: gtfs.feedVersion,
        liczby: gtfs.release,
        manifest: gtfs.manifest,
        bramka: {
          publikuj: true,
          bledow: 0,
          ostrzezen: gate.findings.filter((f) => f.severity === 'warning').length,
          kontrola_zewnetrzna: gate.external ? { odjazdow: gate.external.departures, zgodnych: gate.external.matched, urwanych: gate.external.broken.count } : null,
        },
        publishedAt: new Date(now()).toISOString(),
      });
      report.result = added.created ? 'published' : 'unchanged';
      report.reason = added.created ? null : 'ta sama treść jest już w archiwum wydań — bez nowego wpisu';
      report.release = { name: added.name, created: added.created, current: store.current()?.name ?? null };
      log.info(added.created ? 'wydanie opublikowane' : 'wydanie bez zmian', { operator: slug, release: added.name, feed_version: gtfs.feedVersion });
      code = 0;
    }
  } catch (e) {
    log.error('build', e, { operator: slug });
    report.result = 'failed';
    report.reason = e.message;
    report.gate = report.gate ?? null;
    report.release = report.release ?? { name: null, created: false, current: safeCurrent(store, log) };
    code = e instanceof UsageError ? EXIT_USAGE : EXIT_FAILED;
  } finally {
    const endedMs = now();
    report.ended = isoLocal(endedMs, profile.tz);
    report.duration_s = Math.round((endedMs - startedMs) / 100) / 10;
    try {
      writeBuildReport(dirs.out, report);
      writeState(path.join(dirs.out, STATE_FILE), stateOf({ slug, brand, report, endedMs }));
    } catch (e) {
      log.error('build-report', e, { operator: slug });
      code = code || EXIT_FAILED;
    }
    lock.release();
  }
  return { code, report, reportFile: path.join(dirs.out, REPORT_FILE) };
}

function safeCurrent(store, log) {
  try {
    return store.current()?.name ?? null;
  } catch (e) {
    log.error('release-index', e);
    return null;
  }
}

/** `ztm budowa` — każdy przewoźnik osobno; kod wyjścia najgorszy z wyników. */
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
  forbidNetwork('budowa');
  const slugs = opts.operators.length ? opts.operators : [...cfg.operators.keys()];
  let worst = 0;
  for (const slug of slugs) {
    if (!cfg.operators.has(slug)) {
      log.error('usage', new Error(`Przewoźnika ${slug} nie ma w instancji`));
      worst = Math.max(worst, EXIT_USAGE);
      continue;
    }
    const r = await runBuild({ cfg, slug, day: opts.day, today: opts.today, publish: opts.publish, log: log.child(slug) });
    process.stdout.write(`${JSON.stringify({ operator: slug, result: r.report?.result ?? 'locked', release: r.report?.release ?? null, feed_version: r.report?.feed_version ?? null, reason: r.report?.reason ?? null })}\n`);
    worst = Math.max(worst, r.code);
  }
  return worst;
}
