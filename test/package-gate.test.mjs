// Krok 7: bramka jakości — walidator, próg regresji, kontrola zewnętrzna, kolizje kluczy, metryki.
// Paczki celowo zepsute są odrzucane z właściwym powodem, odrzucenie widać w stanie dla `/metrics`,
// a publiczne pliki wydania zostają bajt w bajt te same co przed budową.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadRegisters } from '../src/registers/load.mjs';
import { loadOperator, REPO_ROOT } from '../src/config.mjs';
import { runBuild, EXIT_REJECTED, STATE_FILE } from '../src/build/index.mjs';
import { runGate, externalFindings } from '../src/gate/index.mjs';
import { validateGtfs } from '../src/gate/validate.mjs';
import { regressionCheck, countsOfZip } from '../src/gate/regression.mjs';
import { buildGtfs } from '../src/build/gtfs.mjs';
import { releaseName } from '../src/releases/store.mjs';
import { renderFamilies } from '../src/lib/metrics.mjs';
import { readZip } from '../src/lib/zip.mjs';
import { parseCsv, toCsv } from '../src/lib/csv.mjs';
import { createLogger } from '../src/lib/log.mjs';
import * as S from './fixtures/package/synthetic.mjs';

const registers = loadRegisters(path.join(REPO_ROOT, 'operators', S.SLUG, 'registers'));
const profile = loadOperator(S.SLUG);
const quiet = createLogger('test', { quiet: true, sink: () => {} });
const TODAY = '2026-12-09';

/** Instancja z opublikowanym dobrym wydaniem — baza progu regresji i stan „przed budową”. */
async function publishedInstance() {
  const cfg = S.makeInstance(S.tmpDir());
  S.seedPages(cfg);
  const model = S.syntheticModel(registers);
  const r = await runBuild({ cfg, slug: S.SLUG, today: TODAY, log: quiet, deps: { assemble: async () => model, externalControl: S.stubExternalControl(S.departuresOf(model)) } });
  assert.equal(r.report.result, 'published');
  return { cfg, model, good: r };
}

/** Publiczne pliki wydania: archiwum wydań (B) i pliki pochodne (D). */
const publicFiles = (cfg) => ({
  releases: S.treeDigest(path.join(cfg.dirs.releases, S.SLUG)),
  derived: S.treeDigest(path.join(cfg.dirs.out, S.SLUG, 'derived')),
});

/**
 * Budowa z zepsutym wejściem: odrzucona z powodem `check`, paczka w `rejected/` z powodem,
 * wydanie i pliki pochodne bez zmian, stan dla metryk z `gtfs_gate_passed 0`.
 */
async function expectRejected(env, { model, external, today = TODAY, checks }) {
  const before = publicFiles(env.cfg);
  const r = await runBuild({ cfg: env.cfg, slug: S.SLUG, today, log: quiet, deps: { assemble: async () => model, externalControl: external ?? S.stubExternalControl(S.departuresOf(env.model)) } });
  assert.equal(r.code, EXIT_REJECTED, r.report.reason);
  assert.equal(r.report.result, 'rejected');
  for (const c of checks) assert.ok(r.report.gate.findings.some((f) => f.check === c && f.severity === 'error'), `powód ${c}: ${r.report.reason}`);
  assert.deepEqual(publicFiles(env.cfg), before, 'pliki wydania bajt w bajt te same co przed budową');
  const rej = path.join(env.cfg.dirs.out, S.SLUG, r.report.rejected.json);
  const saved = JSON.parse(fs.readFileSync(rej, 'utf8'));
  assert.equal(saved.reason, r.report.reason);
  assert.ok(fs.existsSync(rej.replace(/\.json$/, '.zip')));
  const state = JSON.parse(fs.readFileSync(path.join(env.cfg.dirs.out, S.SLUG, STATE_FILE), 'utf8'));
  assert.equal(state.gate_passed, false);
  assert.ok(state.findings.error >= 1);
  assert.equal(state.release, env.good.report.release.name, 'bieżące wydanie bez zmian');
  const metrics = renderFamilies(state.families);
  assert.match(metrics, /^gtfs_gate_passed\{operator="zkm-ilawa"\} 0$/m);
  assert.match(metrics, /^gtfs_gate_findings\{operator="zkm-ilawa",severity="error"\} [1-9]/m);
  assert.match(metrics, new RegExp(`^gtfs_release_info\\{operator="zkm-ilawa",release="${env.good.report.release.name}"\\} 1$`, 'm'));
  const report = JSON.parse(fs.readFileSync(r.reportFile, 'utf8'));
  assert.equal(report.result, 'rejected', 'raport budowy także po odrzuceniu');
  return r;
}

test('paczka poprawna: 0 błędów walidatora, przechodzi bramkę, stan dla metryk z gtfs_gate_passed 1', async () => {
  const env = await publishedInstance();
  assert.equal(env.good.report.gate.passed, true);
  assert.equal(env.good.report.gate.findings.filter((f) => f.severity === 'error').length, 0);
  const g = buildGtfs({ model: env.model, registers, profile, brand: env.cfg.brand, programVersion: 'x' });
  assert.deepEqual(validateGtfs(g.files, { profile, registers, today: TODAY }).findings.filter((f) => f.severity === 'error'), []);
  const state = JSON.parse(fs.readFileSync(path.join(env.cfg.dirs.out, S.SLUG, STATE_FILE), 'utf8'));
  assert.equal(state.gate_passed, true);
  assert.equal(typeof state.build_end_ms, 'number');
  assert.equal(state.feed_version, env.good.report.feed_version);
  assert.match(renderFamilies(state.families), /^gtfs_gate_passed\{operator="zkm-ilawa"\} 1$/m);
  assert.match(renderFamilies(state.families), /^gtfs_build_info\{feed_version="2026-09-01-[0-9a-f]{10}-Z1",operator="zkm-ilawa",publisher="[^"]+"\} 1$/m);
});

test('usunięty kurs: odjazd ze strony bez odpowiednika („urwany”) blokuje wydanie', async () => {
  const env = await publishedInstance();
  const model = S.syntheticModel(registers);
  model.trips.splice(100, 1);
  const r = await expectRejected(env, { model, checks: ['external_broken'] });
  assert.ok(r.report.gate.external.broken.count > 0);
  assert.deepEqual(r.report.diff.trip_ids.removed, [env.model.trips[100].key]);
});

test('−20% kursów: próg regresji wobec bieżącego wydania blokuje wydanie', async () => {
  const env = await publishedInstance();
  const model = S.syntheticModel(registers);
  model.trips = model.trips.filter((_, i) => i % 5 !== 0);
  // Kontrola zewnętrzna liczona dla stron tej budowy (tu: tych samych kursów) — zostaje tylko regresja.
  const r = await expectRejected(env, { model, external: S.stubExternalControl(S.departuresOf(model)), checks: ['regression'] });
  assert.ok(r.report.gate.findings.some((f) => f.check === 'regression' && f.data.field === 'trips'));
});

test('kolizja kluczy: dwa kursy z jednym kluczem odrzucone', async () => {
  const env = await publishedInstance();
  const model = S.syntheticModel(registers);
  model.trips.splice(11, 0, { ...model.trips[10], stops: model.trips[10].stops.map((s) => ({ ...s })) });
  await expectRejected(env, { model, checks: ['key_collision'] });
});

test('strona błędu z kodem 200: błąd składania i nierozpoznane odjazdy blokują wydanie', async () => {
  const env = await publishedInstance();
  const model = S.syntheticModel(registers);
  model.findings = [{ rule: '4.2', severity: 'error', message: 'strona r7xp bez tabeli odjazdów (strona błędu z kodem 200)', data: { url: 'test://strona/1' } }];
  const external = S.stubExternalControl(S.departuresOf(model), { unrecognized: [{ url: 'test://strona/1', reason: 'strona błędu' }] });
  await expectRejected(env, { model, external, checks: ['assembly', 'external_unrecognized'] });
});

test('feed nieważny w dniu bramki: odrzucony; mniej niż 30 dni ważności — ostrzeżenie', async () => {
  const env = await publishedInstance();
  await expectRejected(env, { model: S.syntheticModel(registers), today: '2028-01-05', checks: ['feed_validity'] });
  const g = buildGtfs({ model: env.model, registers, profile, brand: env.cfg.brand, programVersion: 'x' });
  const f = validateGtfs(g.files, { profile, registers, today: '2027-12-10' }).findings;
  assert.ok(f.some((x) => x.check === 'feed_expiring' && x.severity === 'warning'));
  assert.ok(!f.some((x) => x.severity === 'error'));
});

test('istniejąca nazwa wydania z inną treścią: odrzucenie, plik pod tą nazwą nietknięty (N21)', async () => {
  const cfg = S.makeInstance(S.tmpDir());
  S.seedPages(cfg);
  const model = S.syntheticModel(registers);
  const g = buildGtfs({ model, registers, profile, brand: cfg.brand, programVersion: (await import('../src/version.mjs')).PROGRAM });
  const name = releaseName(g.validFrom, g.zip);
  const planted = path.join(cfg.dirs.releases, S.SLUG, 'releases', `${name}.zip`);
  fs.mkdirSync(path.dirname(planted), { recursive: true });
  fs.writeFileSync(planted, 'inna treść');
  const r = await runBuild({ cfg, slug: S.SLUG, today: TODAY, log: quiet, deps: { assemble: async () => model, externalControl: S.stubExternalControl(S.departuresOf(model)) } });
  assert.equal(r.report.result, 'rejected');
  assert.ok(r.report.gate.findings.some((f) => f.check === 'release_name' && f.severity === 'error'), r.report.reason);
  assert.equal(fs.readFileSync(planted, 'utf8'), 'inna treść');
  assert.ok(!fs.existsSync(path.join(cfg.dirs.releases, S.SLUG, 'releases.json')));
});

test('walidator: powtórzony słupek, czas cofa się, słupek poza prostokątem, kurs z jednym odjazdem, okno inne niż w rejestrze', () => {
  const g = buildGtfs({ model: S.syntheticModel(registers), registers, profile, brand: { name: 'W', url: 'https://w.example/', contact_url: 'https://w.example/k', feed_publisher_name: 'W', official: true, texts: {} }, programVersion: 'x' });
  const files = new Map(g.files.map((f) => [f.name, String(f.data)]));
  const edit = (name, fn) => {
    const rows = parseCsv(files.get(name));
    const header = files.get(name).split('\n')[0].split(',');
    const out = new Map(files);
    out.set(name, toCsv(fn(rows), header));
    return out;
  };
  const checksOf = (f) => new Set(validateGtfs(f, { profile, registers, today: TODAY }).findings.filter((x) => x.severity === 'error').map((x) => x.check));
  assert.deepEqual([...checksOf(files)], []);
  const trip = parseCsv(files.get('trips.txt'))[0].trip_id;
  // powtórzony słupek: drugi wiersz kursu ma słupek pierwszego
  const repeated = edit('stop_times.txt', (rows) => {
    const own = rows.filter((r) => r.trip_id === trip);
    own[1].stop_id = own[0].stop_id;
    return rows;
  });
  assert.ok(checksOf(repeated).has('repeated_stop'));
  const backwards = edit('stop_times.txt', (rows) => {
    const own = rows.filter((r) => r.trip_id === trip);
    own[2].arrival_time = '00:00:01';
    return rows;
  });
  assert.ok(checksOf(backwards).has('times'));
  const far = edit('stops.txt', (rows) => {
    rows[0].stop_lat = '53.9';
    return rows;
  });
  assert.ok(checksOf(far).has('bbox'));
  const short = edit('stop_times.txt', (rows) => rows.filter((r) => r.trip_id !== trip || r.stop_sequence === '1'));
  assert.ok(checksOf(short).has('short_trip'));
  const window = edit('calendar.txt', (rows) => rows.map((r) => ({ ...r, end_date: '20271130' })));
  assert.ok(checksOf(window).has('calendar_window'));
  const noInfo = new Map(files);
  noInfo.delete('feed_info.txt');
  assert.ok(checksOf(noInfo).has('required_files'));
  const badKey = edit('trips.txt', (rows) => rows.map((r, i) => (i === 0 ? { ...r, direction_id: r.direction_id === '0' ? '1' : '0' } : r)));
  assert.ok(checksOf(badKey).has('key'));
});

test('kontrola zewnętrzna: urwane i nierozpoznane — błędy; ±1 min i bliźniak — ostrzeżenia z słupkiem i godziną', async () => {
  const f = externalFindings({ pages: 3, departures: 10, matched: 7, offByOne: [{ stop: '083-01', time: '07:15:00' }], onTwin: [{ stop: '083-02', time: '07:20:00' }], broken: [], unrecognized: [] });
  assert.deepEqual(f.map((x) => [x.check, x.severity]), [['external_off_by_one', 'warning'], ['external_on_twin', 'warning']]);
  assert.deepEqual(f[0].data.examples, [{ stop: '083-01', time: '07:15:00' }]);
  const g = buildGtfs({ model: S.syntheticModel(registers), registers, profile, brand: { name: 'W', url: 'https://w.example/', contact_url: 'https://w.example/k', feed_publisher_name: 'W', official: true, texts: {} }, programVersion: 'x' });
  const ok = await runGate({ files: g.files, zip: g.zip, previous: null, registers, profile, today: TODAY, externalControl: async () => ({ pages: 3, departures: 10, matched: 8, offByOne: [{}], onTwin: [{}], broken: [], unrecognized: [] }) });
  assert.equal(ok.passed, true);
  assert.equal(ok.external.offByOne.count, 1);
  const empty = await runGate({ files: g.files, zip: g.zip, previous: null, registers, profile, today: TODAY, externalControl: async () => ({ pages: 0, departures: 0, matched: 0, offByOne: [], onTwin: [], broken: [], unrecognized: [] }) });
  assert.equal(empty.passed, false, 'bez odjazdów ze stron nie ma czym potwierdzić paczki');
});

test('próg regresji: spadek > 15% kursów, odjazdów albo słupków blokuje; 15% równo przechodzi', () => {
  const prev = { name: 'p', counts: { trips: 100, stop_times: 1000, stops: 50 } };
  assert.deepEqual(regressionCheck({ trips: 85, stop_times: 850, stops: 43 }, prev, { ratio: 0.15 }).findings.filter((f) => f.severity === 'error'), []);
  const r = regressionCheck({ trips: 84, stop_times: 1000, stops: 50 }, prev, { ratio: 0.15 });
  assert.equal(r.findings.filter((f) => f.severity === 'error').length, 1);
  assert.ok(regressionCheck({ trips: 100, stop_times: 1000, stops: 42 }, prev, { ratio: 0.15 }).findings.some((f) => f.severity === 'error'));
  assert.ok(regressionCheck({ trips: 1, stop_times: 1, stops: 1 }, null, { ratio: 0.15 }).findings.every((f) => f.severity === 'warning'));
});

// --- odbiór na danych testowych: wydanie referencyjne przez walidator i jako baza regresji
const DATA = process.env.GTFS_TEST_DATA;
test('odbiór: paczka referencyjna 2026-09-01-74ef2fe432 i paczka z jej kursów — 0 błędów walidatora', { skip: !DATA && 'brak GTFS_TEST_DATA' }, async () => {
  const zip = fs.readFileSync(path.join(DATA, 'wydania-14-200', 'releases', '2026-09-01-74ef2fe432.zip'));
  const files = readZip(zip);
  const ref = validateGtfs(files, { profile, registers, today: TODAY }).findings;
  assert.deepEqual(ref.filter((f) => f.severity === 'error'), []);
  // Wydanie pierwszej implementacji nie miało attributions.txt (12) — ostrzeżenie, nie błąd.
  assert.deepEqual(ref.filter((f) => f.severity === 'warning').map((e) => e.check), ['attributions']);
  assert.deepEqual(countsOfZip(zip), { trips: 345, stop_times: 5424, stops: 102, routes: 6, services: 4, shapes: 27 });
  const { modelFromRelease } = await import('./fixtures/package/model-from-release.mjs');
  const g = buildGtfs({ model: modelFromRelease(zip, profile, registers), registers, profile, brand: S.makeInstance(S.tmpDir()).brand, programVersion: 'x' });
  const ours = validateGtfs(g.files, { profile, registers, today: TODAY }).findings;
  assert.deepEqual(ours.filter((f) => f.severity !== 'info'), []);
  // Ta sama paczka wobec wydania referencyjnego jako bazy: bez spadku.
  assert.deepEqual(regressionCheck(countsOfZip(g.zip), { name: 'ref', zip }, { ratio: profile.thresholds.regression_ratio }).findings, []);
});
