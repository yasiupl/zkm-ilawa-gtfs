// Odbiór kroków 6–8 na kopii archiwum (GTFS_TEST_DATA): pełna budowa z prawdziwym składaniem
// i kontrolą zewnętrzną, wydania przejęte z 14-200.pl jako baza regresji. Bez sieci.
//
// Ręcznie (te same kroki poleceniami):
//   GTFS_TEST_DATA=… node --test test/package-acceptance.test.mjs
// Liczby z pomiaru wypisuje `t.diagnostic` (widać je w wyniku testu).
//
// Kryteria zależne od składania (SKŁADANIE: timepoint=0 przy 4 wstawionych + 1 dołożonym słupku,
// zero urwanych odjazdów) są w osobnym teście oznaczonym `todo` — ich niespełnienie widać w wyniku,
// ale nie zatrzymuje całego zestawu, dopóki moduł składania jest w budowie.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadInstance, REPO_ROOT } from '../src/config.mjs';
import { importReleases } from '../src/releases/import.mjs';
import { runBuild, STATE_FILE } from '../src/build/index.mjs';
import { validateGtfs } from '../src/gate/validate.mjs';
import { loadRegisters } from '../src/registers/load.mjs';
import { readZip } from '../src/lib/zip.mjs';
import { parseCsv } from '../src/lib/csv.mjs';
import { sha256 } from '../src/lib/hash.mjs';
import { createLogger } from '../src/lib/log.mjs';
import { tmpDir } from './fixtures/package/synthetic.mjs';

// Ścieżka bezwzględna: instancja w katalogu tymczasowym liczy ścieżki względne od siebie (np. GTFS_TEST_DATA=../dane-testowe).
const DATA = process.env.GTFS_TEST_DATA ? path.resolve(process.env.GTFS_TEST_DATA) : null;
const SLUG = 'zkm-ilawa';
const DAY = '2026-12-08';
const TODAY = '2026-12-09';
const REF = '2026-09-01-74ef2fe432';
const has = (rel) => fs.existsSync(path.join(REPO_ROOT, rel));
const skip = !DATA ? 'brak GTFS_TEST_DATA'
  : !has('src/build/assemble.mjs') ? 'brak src/build/assemble.mjs (SKŁADANIE)'
    : !has('src/gate/external-control.mjs') ? 'brak src/gate/external-control.mjs (SKŁADANIE)' : false;
const quiet = createLogger('odbior', { quiet: true, sink: () => {} });

let env = null;

/** Instancja: kopia archiwum surowego (tylko odczyt), wydania przejęte z 14-200.pl, reszta w katalogu tymczasowym. */
function instance() {
  const dir = tmpDir('gtfs-odbior-');
  fs.copyFileSync(path.join(REPO_ROOT, 'examples', 'przyklad', 'brand.json'), path.join(dir, 'brand.json'));
  fs.writeFileSync(path.join(dir, 'instance.json'), JSON.stringify({
    public_url: 'http://localhost:8742',
    brand: 'brand.json',
    operators: [SLUG],
    default_operator: SLUG,
    dirs: { raw: path.join(DATA, 'surowe'), releases: 'wydania', rt: 'rt', out: 'wyniki' },
    modules: { siri: true, netex: true },
    sunset: '2027-06-30',
    listen: { host: '127.0.0.1', port: 8742 },
  }, null, 2));
  return { dir, file: path.join(dir, 'instance.json'), cfg: loadInstance(path.join(dir, 'instance.json')) };
}

before(async () => {
  if (skip) return;
  const inst = instance();
  const imported = importReleases({ from: path.join(DATA, 'wydania-14-200'), to: path.join(inst.cfg.dirs.releases, SLUG) });
  const rawBefore = fs.readdirSync(path.join(DATA, 'surowe', SLUG, 'surowe-rozklad', 'dni')).length;
  const build = await runBuild({ cfg: inst.cfg, slug: SLUG, day: DAY, today: TODAY, log: quiet });
  env = { ...inst, imported, build, report: build.report, rawBefore };
});

test('odbiór kroku 6: 347 kursów (R 204, S 89, N 54) zgodnych co do słupka z wariantem, trip_id jak w wydaniu referencyjnym i dwa nowe, każda różnica z przyczyną', { skip }, (t) => {
  const r = env.report;
  assert.ok(['published', 'rejected'].includes(r.result), `${r.result}: ${r.reason}`);
  assert.equal(r.counts.trips, 347);
  assert.deepEqual(r.counts.trips_by_day_type, { N: 54, R: 204, S: 89 });
  // Paczka (opublikowana albo odrzucona) — ta sama treść, sprawdzamy to, co wyszłoby do odbiorców.
  const zipFile = r.result === 'published'
    ? path.join(env.cfg.dirs.releases, SLUG, 'releases', `${r.release.name}.zip`)
    : path.join(env.cfg.dirs.out, SLUG, r.rejected.zip);
  const files = readZip(fs.readFileSync(zipFile));
  const registers = loadRegisters(env.cfg.operators.get(SLUG).registersDir);
  const trips = parseCsv(files.get('trips.txt').toString('utf8'));
  const st = parseCsv(files.get('stop_times.txt').toString('utf8'));
  const seq = new Map();
  for (const x of st) (seq.get(x.trip_id) ?? seq.set(x.trip_id, []).get(x.trip_id)).push(x.stop_id);
  const variantOfShape = new Map([...registers.shapes.values()].map((s) => [s.shape_id, s.variant]));
  const perVariant = {};
  const offVariant = [];
  for (const trip of trips) {
    const v = registers.variants.get(variantOfShape.get(trip.shape_id));
    perVariant[v.id] = (perVariant[v.id] ?? 0) + 1;
    const expected = v.stops.filter((s, i) => s !== v.stops[i - 1]);
    if (seq.get(trip.trip_id).join('>') !== expected.join('>')) offVariant.push(trip.trip_id);
  }
  assert.deepEqual(offVariant, [], 'każdy kurs słupek po słupku jak jego wariant');
  assert.equal(perVariant['3_4_0'], 21);
  assert.equal(perVariant['3_5_0'], 9);
  // Żaden trip_id z wydania referencyjnego (bieżącego po przejęciu) nie znika ani się nie zmienia;
  // dochodzą dwa autobusy, których tamta paczka nie miała.
  assert.equal(r.diff.previous, REF);
  assert.deepEqual(r.diff.trip_ids, { identical: false, added: ['Z1-R-3-02-0-0816-2', 'Z1-R-3-04-0-0722'], removed: [], common: 345 });
  // Każda różnica w stop_times.txt wobec wydania wypisana z przyczyną.
  assert.equal(r.diff.stop_times.truncated, false);
  const unexplained = r.diff.stop_times.differences.filter((d) => d.cause.includes('nieustalona'));
  assert.deepEqual(unexplained, [], 'różnice bez przyczyny');
  t.diagnostic(`różnice stop_times wobec ${REF}: ${r.diff.stop_times.differences_total} w ${r.diff.stop_times.trips_changed} kursach; przyczyny: ${JSON.stringify(r.diff.stop_times.by_cause)}`);
  for (const d of r.diff.stop_times.differences) t.diagnostic(`  ${d.trip} ${d.stop_id ?? ''} ${JSON.stringify(d.fields ?? { old: d.old, new: d.new })} ← ${d.cause.join(' + ')}`);
  t.diagnostic(`timepoint=0: ${r.timepoint_zero.length} — ${r.timepoint_zero.map((x) => `${x.trip}/${x.stop_id} (${x.how})`).join(', ')}`);
  // Usługa szkolna nie jeździ w 70 dniach powszednich bez nauki.
  assert.equal(r.counts.calendar_exceptions.no_school_weekdays, 70);
});

test('odbiór kroku 7: walidator 0 błędów, NeTEx bez odwołań niezdefiniowanych, decyzja bramki zgodna z kontrolą zewnętrzną, raport i stan dla metryk', { skip }, (t) => {
  const r = env.report;
  const e = r.gate.external;
  t.diagnostic(`kontrola zewnętrzna: ${e.pages} stron, ${e.departures} odjazdów, ${e.matched} zgodnych, ${e.offByOne.count} o ±1 min, ${e.onTwin.count} na bliźniaku, ${e.broken.count} urwanych, ${e.unrecognized.count} nierozpoznanych`);
  t.diagnostic(`bramka: ${r.gate.passed ? 'przepuściła' : `odrzuciła — ${r.reason}`}; wydanie ${r.release?.name ?? '—'}; feed_version ${r.feed_version}`);
  const validatorErrors = r.gate.findings.filter((f) => f.severity === 'error' && !String(f.check).startsWith('external') && !['assembly', 'regression', 'release_name'].includes(f.check));
  assert.deepEqual(validatorErrors, [], 'walidator: 0 błędów');
  assert.ok(!r.gate.findings.some((f) => f.check === 'regression' && f.severity === 'error'), 'bez spadku wobec wydania referencyjnego');
  assert.equal(r.gate.regression.baseline.release, REF);
  // Decyzja bramki wynika z kontroli: urwany albo nierozpoznany odjazd → odrzucenie.
  assert.equal(r.gate.passed, e.broken.count === 0 && e.unrecognized.count === 0 && !r.gate.findings.some((f) => f.check === 'assembly'));
  const report = JSON.parse(fs.readFileSync(env.build.reportFile, 'utf8'));
  assert.equal(report.result, r.result);
  const state = JSON.parse(fs.readFileSync(path.join(env.cfg.dirs.out, SLUG, STATE_FILE), 'utf8'));
  assert.equal(state.gate_passed, r.gate.passed);
  if (r.result === 'published') {
    assert.equal(r.derived['netex.zip'].counts.dangling_refs, 0);
    assert.equal(r.derived['netex.zip'].counts.service_journeys, 347);
    assert.equal(r.derived['stops.geojson'].features, 102);
    t.diagnostic(`NeTEx: ${JSON.stringify(r.derived['netex.zip'].counts)}`);
  } else {
    // Po odrzuceniu: bieżące wydanie bez zmian, paczka z powodem w rejected/.
    assert.equal(r.release.current, REF);
    assert.ok(fs.existsSync(path.join(env.cfg.dirs.out, SLUG, r.rejected.json)));
  }
  // Archiwum surowe tylko czytane (NF8, A tylko do odczytu w budowie).
  assert.equal(fs.readdirSync(path.join(DATA, 'surowe', SLUG, 'surowe-rozklad', 'dni')).length, env.rawBefore);
});

test('odbiór kroku 6: dwie budowy z tych samych wejść — także w innej strefie procesu — dają identyczną paczkę', { skip }, () => {
  const sha = env.report.package.sha256;
  const child = (tz) => {
    const p = spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'zkm.mjs'), 'budowa', '--day', DAY, '--today', TODAY, '--no-publish'], {
      env: { ...process.env, TZ: tz, GTFS_CONFIG: env.file },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // 0 — przeszła bramkę, 3 — odrzucona; paczka powstaje w obu przypadkach.
    assert.ok([0, 3].includes(p.status), `kod wyjścia ${p.status}`);
    return JSON.parse(fs.readFileSync(env.build.reportFile, 'utf8')).package.sha256;
  };
  assert.equal(child('UTC'), sha);
  assert.equal(child('America/New_York'), sha);
  assert.equal(sha256(fs.readFileSync(path.join(env.cfg.dirs.out, SLUG, 'reports', 'build.json'))).length, 64);
});

test('odbiór kroku 8: przejęte 7 wpisów i 6 plików, a wydanie nowej budowy ma nazwę z początku ważności i skrótu paczki', { skip }, () => {
  assert.deepEqual([env.imported.imported, env.imported.files_copied], [7, 6]);
  assert.deepEqual(env.imported.mismatched, ['2026-09-01-62b38ce967']);
  const r = env.report;
  assert.equal(r.package.name, `2026-09-01-${r.package.sha256.slice(0, 10)}`);
  if (r.result === 'published') {
    assert.equal(r.release.current, r.release.name);
    const idx = JSON.parse(fs.readFileSync(path.join(env.cfg.dirs.releases, SLUG, 'releases.json'), 'utf8'));
    assert.equal(idx.wydan, 8);
    assert.equal(idx.aktualne, r.release.name);
  }
});

test('odbiór (SKŁADANIE): timepoint=0 dokładnie przy 4 wstawionych + 1 dołożonym słupku, zero urwanych odjazdów — bramka przepuszcza', { skip, todo: 'zależy od modułu składania w budowie' }, () => {
  const r = env.report;
  assert.equal(r.timepoint_zero.length, 5);
  assert.equal(r.gate.external.broken.count, 0);
  assert.equal(r.gate.external.unrecognized.count, 0);
  assert.equal(r.result, 'published');
});
