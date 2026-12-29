// Uzgadniacz (SPEC 8.4, 8.5, 8.2, 8.1; CONTRACTS 3): jedyny program, który proponuje zmiany
// rejestrów. Dwa kroki:
//
//   ztm uzgadniacz [--operator <slug>] [--osm <wycinek> [--osm-date RRRR-MM-DD]]
//                  [--observations <katalog>] [--registers <katalog>] [--from RRRR-MM-DD] [--to RRRR-MM-DD] [--no-gps]
//     propozycje — tam, gdzie leży archiwum: czyta archiwum surowe (A, tylko odczyt), dzienniki
//     obserwacji (C), rejestry i wycinek OSM; pisze wyłącznie `<out>/<slug>/reports/proposals.json`
//     i `reconciliation.json`. Żaden plik rejestru się nie zmienia.
//
//   ztm uzgadniacz --apply <propozycje.json> --registers <katalog>
//                  [--confidence wysoka[,niska]] [--only <id>[,<id>…]] [--dry-run]
//     naniesienie — na rejestry w kopii roboczej repozytorium; zmiana wchodzi commitem.
//
// Wyników budowy uzgadniacz nie czyta nigdy (8.5): ani paczek z archiwum wydań, ani plików
// pochodnych, ani raportu budowy — rejestry nie mogą być pochodną poprzedniej budowy.
// Sieci też nie używa: wycinek OSM jest plikiem, a trasowanie liczy się na nim lokalnie.
import fs from 'node:fs';
import path from 'node:path';
import { operatorDirs } from '../config.mjs';
import { PROGRAM } from '../version.mjs';
import { archiveFor } from '../archive/raw.mjs';
import { writeJsonAtomic } from '../lib/atomic.mjs';
import { addDays, isoLocal, localParts } from '../lib/time.mjs';
import { effectiveStops, loadRegisters, RegisterError } from '../registers/load.mjs';
import { loadBoardParser, readArchive, readObservationLogs, timetableIndex } from './sources.mjs';
import { CONFIDENCE, tripProposals } from './trips.mjs';
import { readOsmExtract } from './osm.mjs';
import { checkStopRefs, compareShapes } from './shapes.mjs';
import { buildReconciliation } from './report.mjs';
import { APPLICABLE, ApplyError, applyProposals } from './apply.mjs';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const PROPOSALS_FILE = 'proposals.json';
export const REPORT_FILE = 'reconciliation.json';
/** Bez dzienników i bez `--from` patrzymy na tyle ostatnich dób archiwum. */
const DEFAULT_DAYS = 7;

export class UsageError extends Error {}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const USAGE = [
  'propozycje: --operator <slug> --osm <wycinek> --osm-date RRRR-MM-DD --observations <katalog> --registers <katalog> --from RRRR-MM-DD --to RRRR-MM-DD --no-gps',
  'naniesienie: --apply <propozycje.json> --registers <katalog> --confidence wysoka[,niska] --only <id>[,<id>…] --dry-run',
].join('; ');

export function parseArgs(args) {
  const opts = { operators: [], osm: null, osmDate: null, observations: null, registers: null, from: null, to: null, gps: true, apply: null, confidence: ['wysoka'], only: null, dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`Opcja ${a} wymaga wartości`);
      return v;
    };
    if (a === '--operator') opts.operators.push(value());
    else if (a === '--osm') opts.osm = value();
    else if (a === '--osm-date') opts.osmDate = value();
    else if (a === '--observations') opts.observations = value();
    else if (a === '--registers') opts.registers = value();
    else if (a === '--from') opts.from = value();
    else if (a === '--to') opts.to = value();
    else if (a === '--no-gps') opts.gps = false;
    else if (a === '--apply') opts.apply = value();
    else if (a === '--confidence') opts.confidence = value().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--only') opts.only = value().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--dry-run') opts.dryRun = true;
    else throw new UsageError(`Nieznana opcja: ${a} (${USAGE})`);
  }
  for (const [k, v] of [['--from', opts.from], ['--to', opts.to], ['--osm-date', opts.osmDate]]) {
    if (v !== null && !DATE_RE.test(v)) throw new UsageError(`${k} wymaga daty RRRR-MM-DD`);
  }
  if (opts.from && opts.to && opts.from > opts.to) throw new UsageError('--from po --to');
  for (const c of opts.confidence) if (!APPLICABLE.includes(c)) throw new UsageError(`--confidence: „${c}” nie zmienia rejestrów (dozwolone: ${APPLICABLE.join(', ')})`);
  if (opts.apply && !opts.registers) throw new UsageError('--apply wymaga --registers <katalog> (kopia robocza rejestrów)');
  if (!opts.apply && (opts.only || opts.dryRun)) throw new UsageError('--only i --dry-run działają tylko z --apply');
  if (opts.apply && opts.osm) throw new UsageError('--osm liczy propozycje; z --apply nanosi się gotowy plik propozycji');
  return opts;
}

const count = (proposals) => Object.fromEntries(CONFIDENCE.map((c) => [c, proposals.filter((p) => p.confidence === c).length]));

/** Opis reguł pewności w pliku propozycji — czytelnik pliku nie musi znać SPEC. */
const RULES = {
  wysoka: 'próg pewności spełniony i żadnej sprzeczności — nanoszona domyślnie',
  niska: 'poniżej progu albo bez potwierdzenia w drugim źródle — tylko z --confidence niska albo --only',
  'tylko-człowiek': 'sprzeczność — dane zostają bez zmian, decyzja człowieka',
  informacja: 'do wiadomości, nigdy nie zmienia rejestru',
};

async function propose(slug, opts, { cfg, log, out, now }) {
  const profile = cfg.operators.get(slug);
  const dirs = operatorDirs(cfg, slug);
  const registersDir = opts.registers ?? dirs.registers;
  const registers = loadRegisters(registersDir);
  const stops = effectiveStops(registers);
  const problems = [];

  const obsDir = opts.observations ?? path.join(dirs.rt, 'observations');
  const obs = readObservationLogs(obsDir, { from: opts.from, to: opts.to, operator: slug });
  problems.push(...obs.problems);
  const logDays = obs.logs.map((l) => l.service_date).sort();
  const archive = archiveFor(dirs.raw, profile);
  let to = opts.to ?? logDays.at(-1) ?? archive.stream.days().at(-1) ?? archive.documents.days().at(-1) ?? null;
  let from = opts.from ?? logDays[0] ?? (to ? addDays(to, -(DEFAULT_DAYS - 1)) : null);
  if (from && to && from > to) [from, to] = [to, from];

  const board = await loadBoardParser(log);
  if (!board) problems.push('parser systemu tablic niedostępny — odjazdy, rejestry systemu tablic i ślady GPS pominięte');
  const arch = await readArchive({ archive, profile, board, from, to, gps: opts.gps });
  problems.push(...arch.problems);

  const trips = tripProposals({ logs: obs.logs, registers, profile, departures: arch.departures, timetable: timetableIndex(arch.rozklad7xp), vehicles: arch.gps.journeys });
  const today = localParts(now(), profile.tz).date;
  const generatedAt = isoLocal(now(), profile.tz);

  let osm = null;
  let extract = null;
  if (opts.osm) {
    extract = readOsmExtract(opts.osm, { dateOverride: opts.osmDate });
    if (!extract.fingerprint.date) throw new UsageError(`Wycinek ${path.basename(opts.osm)} nie niesie daty stanu mapy — podaj --osm-date RRRR-MM-DD`);
    osm = {
      shapes: compareShapes({ registers, stops, extract, today, programVersion: PROGRAM }),
      stops: checkStopRefs({ stops, registers, extract, profile }),
    };
  }

  const inputs = {
    range: { from, to },
    registers: registers.hashes,
    observations: obs.files,
    archive: arch.inputs,
    gps: { journeys: arch.gps.journeys.length, readings: arch.gps.stats.readings },
    osm: extract ? { ...extract.fingerprint, format: extract.format, date_source: extract.dateSource } : null,
  };
  const proposals = [...trips.proposals, ...(osm?.shapes.proposals ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const doc = {
    v: 1,
    operator: slug,
    generated_at: generatedAt,
    program: PROGRAM,
    registers: registers.hashes,
    inputs,
    rules: { threshold_days: profile.thresholds.confidence_days, confidence: RULES },
    stats: { proposals: count(proposals), trips: trips.stats, shapes: osm?.shapes.summary ?? null },
    proposals,
  };
  const report = buildReconciliation({ operator: slug, generatedAt, programVersion: PROGRAM, registers, stops, profile, trips, archive: arch, osm, inputs, problems });

  const reportsDir = path.join(dirs.out, 'reports');
  writeJsonAtomic(path.join(reportsDir, PROPOSALS_FILE), doc);
  writeJsonAtomic(path.join(reportsDir, REPORT_FILE), report);

  const s = trips.stats;
  const c = doc.stats.proposals;
  out(`uzgadniacz ${slug}: doby ${from ?? '—'}…${to ?? '—'}, dzienniki ${s.logs}, wykonania ${s.journeys} (bez klucza ${s.journeys_without_key}), klucze ${s.keys_observed} (poza rejestrem ${s.keys_outside_register})`);
  out(`  próg ${s.threshold_days} dób: brygada ${s.passed_threshold.block_id}, numer kursu ${s.passed_threshold.operator_trip_id}, oba ${s.passed_threshold.both} kursów; już w rejestrze: brygada ${s.already_in_register.block_id}, numer ${s.already_in_register.operator_trip_id}`);
  out(`  propozycje: wysoka ${c.wysoka}, niska ${c.niska}, tylko-człowiek ${c['tylko-człowiek']}, informacja ${c.informacja}; sprzeczności ${s.conflicts}; zastąpienia ${s.replacements}`);
  out(`  odjazdy systemu tablic: ${s.departures.total} (z pierwszego słupka ${s.departures.first_stop}); ślady GPS: ${inputs.gps.journeys} przejazdów`);
  if (osm) {
    const sh = osm.shapes.summary;
    out(`  wycinek ${sh.extract.file} (${sh.extract.date}): przebiegi porównane ${sh.compared}, bez zmian ${sh.unchanged}, inaczej ${sh.changed}, brak przejazdu ${sh.no_path}, ten sam wycinek ${sh.same_extract}; słupki: numer w kilku miejscach ${osm.stops.same_ref_in_several_places.count}, daleko od rejestru ${osm.stops.far_from_register.count}, brak w OSM ${osm.stops.missing_in_osm.count}`);
  }
  if (problems.length) out(`  problemy (${problems.length}): ${problems.slice(0, 3).join(' | ')}${problems.length > 3 ? ' …' : ''}`);
  out(`  zapisano ${slug}/reports/${PROPOSALS_FILE} i ${REPORT_FILE}`);
  log.info('uzgadniacz: propozycje', { operator: slug, proposals: c, problems: problems.length });
  return EXIT_OK;
}


function apply(opts, { log, out }) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(opts.apply, 'utf8'));
  } catch (e) {
    throw new ApplyError(`Nie można odczytać pliku propozycji ${path.basename(opts.apply)} (${e.code || e.message})`);
  }
  if (opts.operators.length && !opts.operators.includes(doc?.operator)) {
    throw new ApplyError(`Plik propozycji dotyczy przewoźnika ${doc?.operator}, a podano --operator ${opts.operators.join(', ')}`);
  }
  const res = applyProposals({ doc, dir: opts.registers, confidence: opts.confidence, only: opts.only, dryRun: opts.dryRun });
  out(`uzgadniacz --apply (${doc.operator}${opts.dryRun ? ', bez zapisu' : ''}): naniesione ${res.applied.length}, pominięte ${res.skipped.length}, pliki: ${res.files.join(', ') || 'bez zmian'}`);
  for (const id of res.applied) out(`  + ${id}`);
  for (const s of res.skipped) out(`  − ${s.id}: ${s.reason}`);
  log.info('uzgadniacz: naniesienie', { operator: doc.operator, applied: res.applied.length, skipped: res.skipped.length, files: res.files, dry_run: opts.dryRun });
  return EXIT_OK;
}

/**
 * @param {string[]} args
 * @param {{cfg: object, log: object, out?: Function, now?: Function}} ctx
 */
export async function main(args, { cfg, log, out = (s) => process.stdout.write(`${s}\n`), now = () => Date.now() }) {
  let opts;
  try {
    opts = parseArgs(args);
    if (opts.apply) return apply(opts, { log, out });
    const slugs = opts.operators.length ? opts.operators : [...cfg.operators.keys()];
    for (const slug of slugs) if (!cfg.operators.has(slug)) throw new UsageError(`Przewoźnika ${slug} nie ma w instancji`);
    if (slugs.length > 1 && (opts.registers || opts.observations)) throw new UsageError('--registers i --observations wskazują katalog jednego przewoźnika — podaj --operator');
    let code = EXIT_OK;
    for (const slug of slugs) code = Math.max(code, await propose(slug, opts, { cfg, log, out, now }));
    return code;
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`uzgadniacz: ${e.message}\n`);
      return EXIT_USAGE;
    }
    if (e instanceof ApplyError || e instanceof RegisterError) {
      log.error(e instanceof ApplyError ? 'apply' : 'registers', e);
      process.stderr.write(`uzgadniacz: ${e.message}\n`);
      return EXIT_FAILED;
    }
    throw e;
  }
}
