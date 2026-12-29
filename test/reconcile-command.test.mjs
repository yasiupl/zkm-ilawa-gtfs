// Uzgadniacz jako polecenie (SPEC 8.5, 15 krok 12): propozycje bez zmiany rejestrów,
// `--apply` na kopii rejestrów, a po nim brygada w `block_id` paczki i deterministyczna budowa.
// Bez sieci: wycinek OSM to plik fikstury, archiwum surowe powstaje w katalogu tymczasowym.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forbidNetwork } from '../src/lib/nonet.mjs';
import { loadInstance, loadOperator, loadBrand, REPO_ROOT } from '../src/config.mjs';
import { createLogger } from '../src/lib/log.mjs';
import { sha256 } from '../src/lib/hash.mjs';
import { parseCsv } from '../src/lib/csv.mjs';
import { archiveFor } from '../src/archive/raw.mjs';
import { parseKey } from '../src/key.mjs';
import { loadRegisters, REGISTER_FILES } from '../src/registers/load.mjs';
import { serialize } from '../src/registers/migrate-legacy.mjs';
import { main } from '../src/reconcile/index.mjs';

forbidNetwork('uzgadniacz (test)');

const F = new URL('./fixtures/reconcile/', import.meta.url).pathname;
const REG = path.join(F, 'operators/test-op/registers');
const profile = loadOperator('test-op', path.join(F, 'operators'));
const brandFile = path.join(REPO_ROOT, 'examples/przyklad/brand.json');
const log = createLogger('test', { sink: () => {} });
const NOW = () => Date.parse('2026-12-09T08:00:00+01:00');

function hashDir(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = sha256(fs.readFileSync(p));
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

const copyRegisters = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-uzg-rej-'));
  for (const f of REGISTER_FILES) fs.copyFileSync(path.join(REG, f), path.join(dir, f));
  return dir;
};

/** Archiwum surowe w formacie CONTRACTS 5: odjazdy na dobę, rejestr słupków, pozycje pojazdu. */
function writeArchive(rawDir) {
  const a = archiveFor(path.join(rawDir, 'test-op'), profile);
  const put = (p, body, iso) => a.documents.put({ source: 'epasazer', url: `https://tablice.example/pass/${p}`, type: 'application/json', status: 200, body: JSON.stringify(body), tMs: Date.parse(iso) });
  const dep = (time, course) => ({ stop_point_id: '00402', line_variant_id: '1_1_1', course_id: course, dep_time: time, day_type_id: 'R', line_name: '1', direction: 'Zachodnia' });
  put('departures/date/1/00402/20261201', [dep('06:30:00', '201'), dep('07:30:00', '205'), dep('08:30:00', '202')], '2026-11-30T12:00:00+01:00');
  const reg = loadRegisters(REG);
  const board = [...reg.stops.values()].map((s) => ({
    id: s.stop_id.replace('-', ''), symbol: s.stop_id.replace('-', ''), name: `${s.stop_name} 0${s.stop_id.slice(-1)}`,
    // 003-01: szerokość z błędem jak w Załączniku D (system tablic o 33 km na północ).
    lat: s.stop_id === '003-01' ? 50.30006 : s.stop_lat, lon: s.stop_lon, lines: [s.stop_id < '010' ? '1' : '2'],
  }));
  board.push({ id: '00501', symbol: '00501', name: 'Nowy 01', lat: 50.0001, lon: 20.0089, lines: ['1'] });
  put('stop_points/1', board, '2026-12-01T02:40:00+01:00');
  for (let i = 0; i <= 8; i++) {
    a.stream.append({
      source: 'epasazer', path: 'moving_vehicles/1', status: 200, tMs: Date.parse(`2026-12-01T06:0${i}:05+01:00`),
      body: [{ vehicle_side_number: '015', registration_number: 'TEST 00000', task_number: '101', brigade_number: '1A', line_number: '1', start_course: '06:00:00', end_course: '06:10:00', position: { lat: 50.0, lon: 20.0005 + i * 0.001 }, last_time: `2026-12-01 06:0${i}:00`, line_variant_id: '1_1_0', correction: 0 }],
    });
  }
}

function setup({ archive = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-uzg-'));
  const dirs = { raw: path.join(root, 'surowe'), releases: path.join(root, 'wydania'), rt: path.join(root, 'rt'), out: path.join(root, 'wyniki') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  const obs = path.join(dirs.rt, 'test-op', 'observations');
  fs.mkdirSync(obs, { recursive: true });
  for (const f of fs.readdirSync(path.join(F, 'observations'))) fs.copyFileSync(path.join(F, 'observations', f), path.join(obs, f));
  if (archive) writeArchive(dirs.raw);
  const instance = {
    public_url: 'http://127.0.0.1:8742', brand: brandFile, operators: ['test-op'], default_operator: 'test-op',
    operators_dir: path.join(F, 'operators'), dirs, modules: { siri: false, netex: false }, sunset: '2027-06-30', listen: { host: '127.0.0.1', port: 8742 },
  };
  fs.writeFileSync(path.join(root, 'instance.json'), JSON.stringify(instance));
  return { root, dirs, cfg: loadInstance(path.join(root, 'instance.json')) };
}

async function run(cfg, args) {
  const lines = [];
  const code = await main(args, { cfg, log, out: (s) => lines.push(s), now: NOW });
  return { code, text: lines.join('\n') };
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

let proposalsFile;
test('bez --apply żaden plik rejestru się nie zmienia; powstają tylko dwa pliki wyników', async () => {
  const env = setup();
  const regBefore = hashDir(REG);
  const rawBefore = hashDir(env.dirs.raw);
  const { code, text } = await run(env.cfg, ['--operator', 'test-op', '--osm', path.join(F, 'osm-new.osm')]);
  assert.equal(code, 0, text);
  assert.deepEqual(hashDir(REG), regBefore, 'rejestry bajt w bajt te same');
  assert.deepEqual(hashDir(env.dirs.raw), rawBefore, 'archiwum surowe tylko do odczytu');
  assert.deepEqual(Object.keys(hashDir(env.dirs.out)).sort(), ['test-op/reports/proposals.json', 'test-op/reports/reconciliation.json']);
  assert.deepEqual(Object.keys(hashDir(env.dirs.releases)), []);

  proposalsFile = path.join(env.dirs.out, 'test-op/reports/proposals.json');
  const doc = readJson(proposalsFile);
  assert.equal(doc.v, 1);
  assert.equal(doc.operator, 'test-op');
  assert.equal(doc.generated_at, '2026-12-09T08:00:00+01:00');
  // 7 × wysoka, 5 × niska z dzienników, numer 205 tylko z odjazdów (informacja), 2 przebiegi (niska).
  assert.deepEqual(doc.stats.proposals, { wysoka: 7, niska: 7, 'tylko-człowiek': 2, informacja: 1 });
  for (const p of doc.proposals) {
    assert.ok(['wysoka', 'niska', 'tylko-człowiek', 'informacja'].includes(p.confidence), p.id);
    assert.ok(p.basis && p.reason, `propozycja ${p.id} ma podstawę i powód`);
  }
  assert.equal(doc.proposals.find((p) => p.id === 'trips:Z1-R-1-01-1-0730:operator_trip_id').confidence, 'informacja');

  const report = readJson(path.join(env.dirs.out, 'test-op/reports/reconciliation.json'));
  assert.deepEqual(report.stops.board_far_from_register.examples.map((e) => [e.stop_id, e.outside_bbox ?? false]), [['003-01', true]]);
  assert.deepEqual(report.stops.board_not_in_register.examples.map((e) => [e.stop_id, e.safety_check]), [['005-01', 'spełniony']]);
  assert.deepEqual(report.trips.outside_register.examples.map((e) => e.key), ['Z1-R-1-01-0-0901']);
  assert.equal(report.inputs.gps.journeys, 1);
  assert.equal(report.stops.gps_far_from_stop.count, 0);
  assert.equal(report.stops.gps_far_from_stop.stops_checked, 4);
  assert.deepEqual(report.variants.repeated_stop.examples.map((e) => [e.variant, e.stop_id, e.kind]), [['2_1_0', '012-01', 'pod rząd']]);
  assert.deepEqual(report.lines.names_with_unknown_places.examples.map((e) => e.unknown_places), [['Ogrodowa']]);
  assert.equal(report.osm.stops.same_ref_in_several_places.count, 1);
  assert.equal(report.osm.shapes.summary.changed, 2);
  for (const [k, s] of Object.entries(report.summary)) assert.ok(s === null || Number.isInteger(s), k);
  // Raport jest publiczny: bez ścieżek na dysku.
  const all = JSON.stringify(report) + JSON.stringify(doc);
  assert.ok(!all.includes(env.root) && !all.includes(F), 'bez ścieżek katalogów');
});

test('--apply nanosi domyślnie tylko „wysoka”; po nim brygada w block_id paczki, dwie budowy identyczne', async () => {
  const env = setup({ archive: false });
  if (!proposalsFile) {
    await run(env.cfg, ['--operator', 'test-op']);
    proposalsFile = path.join(env.dirs.out, 'test-op/reports/proposals.json');
  }
  const copy = copyRegisters();
  const { code, text } = await run(env.cfg, ['--apply', proposalsFile, '--registers', copy]);
  assert.equal(code, 0, text);
  assert.match(text, /naniesione 7, pominięte 0, pliki: trips\.json/);
  const reg = loadRegisters(copy); // schematy i spójność po zmianie
  const t = (k) => reg.trips.get(k);
  assert.deepEqual([t('Z1-R-1-01-0-0600').block_id, t('Z1-R-1-01-0-0600').operator_trip_id], ['1A', '101']);
  assert.equal(t('Z1-R-1-01-0-0600').confirmations, 2);
  assert.equal(t('Z1-R-1-01-0-0600').checked_at, '2026-12-02');
  assert.match(t('Z1-R-1-01-0-0600').source, /^fikstura; brygada: dziennik obserwacji: 2026-12-01, 2026-12-02; numer kursu: dziennik obserwacji/);
  assert.deepEqual([t('Z1-R-1-01-0-0700').block_id, t('Z1-R-1-01-0-0700').operator_trip_id], [null, '102'], 'sprzeczna brygada zostaje pusta');
  assert.equal(t('Z1-R-1-01-0-0800').block_id, null, 'jedna doba — poniżej progu');
  assert.equal(t('Z1-R-1-01-0-0900').status, 'aktywny', 'zastąpienie „niska” nie wchodzi domyślnie');
  assert.equal(t('Z1-R-1-01-1-0730').operator_trip_id, null, '„informacja” nie zmienia rejestru');
  assert.deepEqual(fs.readFileSync(path.join(copy, 'shapes.json')), fs.readFileSync(path.join(REG, 'shapes.json')));

  // Ponowne naniesienie niczego nie zmienia: rejestr ma już te wartości.
  const before = hashDir(copy);
  const again = await run(env.cfg, ['--apply', proposalsFile, '--registers', copy]);
  assert.match(again.text, /naniesione 0, pominięte 7/);
  assert.deepEqual(hashDir(copy), before);

  // Budowa (PACZKA) na kopii rejestrów: każdy kurs z potwierdzoną brygadą ma ją w block_id.
  const { buildGtfs } = await import('../src/build/gtfs.mjs');
  const model = {
    day: '2026-12-01',
    inputs: [],
    trips: [...reg.trips.values()].map((row) => {
      const k = parseKey(row.key);
      const v = [...reg.variants.values()].find((x) => x.line === k.line && x.variant_no === k.variantNo && x.direction === k.direction);
      return {
        key: row.key, line: k.line, dayType: k.dayType, school: false, variantId: v.id, ownVariant: false, direction: k.direction, headsign: v.destination,
        stops: v.stops.map((s, i) => ({ stopId: s, arr: k.startMin * 60 + i * 120, dep: k.startMin * 60 + i * 120, timepoint: 1 })),
      };
    }),
  };
  const brand = loadBrand(brandFile);
  const a = buildGtfs({ model, registers: reg, profile, brand, programVersion: 'zkm-ilawa-gtfs/test' });
  const b = buildGtfs({ model, registers: loadRegisters(copy), profile, brand, programVersion: 'zkm-ilawa-gtfs/test' });
  assert.ok(a.zip.equals(b.zip), 'dwie budowy z tych samych rejestrów dają identyczny plik');
  const rows = parseCsv(a.files.find((f) => f.name === 'trips.txt').data);
  const confirmed = [...reg.trips.values()].filter((r) => r.status === 'aktywny' && r.block_id);
  assert.ok(confirmed.length >= 3);
  for (const r of confirmed) assert.equal(rows.find((x) => x.trip_id === r.key).block_id, r.block_id, r.key);
  assert.equal(rows.find((x) => x.trip_id === 'Z1-R-1-01-0-0700').block_id, '');
});

test('--apply z --confidence niska: zastąpienie klucza (6.6) z następcą w rejestrze', async () => {
  const env = setup({ archive: false });
  await run(env.cfg, ['--operator', 'test-op']);
  const file = path.join(env.dirs.out, 'test-op/reports/proposals.json');
  const copy = copyRegisters();
  const { code } = await run(env.cfg, ['--apply', file, '--registers', copy, '--confidence', 'wysoka,niska']);
  assert.equal(code, 0);
  const reg = loadRegisters(copy);
  const old = reg.trips.get('Z1-R-1-01-0-0900');
  assert.deepEqual([old.status, old.successor, old.replaced_on], ['zastąpiony', 'Z1-R-1-01-0-0901', '2026-12-01']);
  const next = reg.trips.get('Z1-R-1-01-0-0901');
  assert.deepEqual([next.status, next.operator_trip_id, next.block_id], ['aktywny', '104', '4D']);
  assert.equal(reg.trips.get('Z1-R-1-01-0-0800').block_id, '2B');
  const keys = JSON.parse(fs.readFileSync(path.join(copy, 'trips.json'), 'utf8')).trips.map((r) => r.key);
  assert.deepEqual(keys, [...keys].sort(), 'wiersze w porządku klucza');
});

test('--apply: tylko-człowiek nie zmienia niczego, rejestr zmieniony ręcznie wygrywa, --dry-run nie pisze', async () => {
  const env = setup({ archive: false });
  await run(env.cfg, ['--operator', 'test-op']);
  const file = path.join(env.dirs.out, 'test-op/reports/proposals.json');

  const copy = copyRegisters();
  const before = hashDir(copy);
  const human = await run(env.cfg, ['--apply', file, '--registers', copy, '--only', 'trips:Z1-R-1-01-0-0700:block_id']);
  assert.equal(human.code, 0);
  assert.match(human.text, /pominięte 1/);
  assert.match(human.text, /tylko-człowiek/);
  assert.deepEqual(hashDir(copy), before);

  const dry = await run(env.cfg, ['--apply', file, '--registers', copy, '--dry-run']);
  assert.match(dry.text, /bez zapisu\): naniesione 7/);
  assert.deepEqual(hashDir(copy), before);

  // Człowiek wpisał brygadę ręcznie — propozycja liczona przy pustym polu nie nadpisuje jej.
  const trips = JSON.parse(fs.readFileSync(path.join(copy, 'trips.json'), 'utf8'));
  trips.trips.find((r) => r.key === 'Z1-R-1-01-0-0600').block_id = 'X9';
  fs.writeFileSync(path.join(copy, 'trips.json'), serialize('trips.json', trips));
  const res = await run(env.cfg, ['--apply', file, '--registers', copy]);
  assert.match(res.text, /trips:Z1-R-1-01-0-0600:block_id: rejestr zmienił się od propozycji/);
  assert.equal(loadRegisters(copy).trips.get('Z1-R-1-01-0-0600').block_id, 'X9');

  const usage = await run(env.cfg, ['--apply', file]);
  assert.equal(usage.code, 2, '--apply bez --registers to błąd użycia');
  const bad = await run(env.cfg, ['--apply', file, '--registers', copy, '--confidence', 'tylko-człowiek']);
  assert.equal(bad.code, 2);
});

test('--apply przebiegu: geometria z wersją mapy, która ją spowodowała (8.2)', async () => {
  const env = setup({ archive: false });
  await run(env.cfg, ['--operator', 'test-op', '--osm', path.join(F, 'osm-new.osm')]);
  const file = path.join(env.dirs.out, 'test-op/reports/proposals.json');
  const copy = copyRegisters();
  const { code, text } = await run(env.cfg, ['--apply', file, '--registers', copy, '--only', 'shapes:1_1_0:points']);
  assert.equal(code, 0, text);
  const reg = loadRegisters(copy);
  const s = reg.shapes.get('1_1_0');
  assert.equal(s.fingerprint.osm_extract.file, 'osm-new.osm');
  assert.equal(s.fingerprint.osm_extract.date, '2026-12-01');
  assert.equal(s.fingerprint.computed_at, '2026-12-09');
  assert.match(s.note, /1 z 3 odcinków przeliczonych/);
  assert.deepEqual(reg.shapes.get('2_1_0'), loadRegisters(REG).shapes.get('2_1_0'), 'inne przebiegi bez zmian');
  assert.deepEqual(fs.readFileSync(path.join(copy, 'trips.json')), fs.readFileSync(path.join(REG, 'trips.json')));
});
