// Test odbiorczy uzgadniacza na archiwum 7–8.12.2026 (`GTFS_TEST_DATA`, tylko do odczytu) i na
// dziennikach obserwacji z odtworzenia tych dób (moduł RT). Bez danych — pominięty.
// Bez sieci: wycinek OSM nie jest potrzebny, rejestry przewoźnika tylko czytamy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forbidNetwork } from '../src/lib/nonet.mjs';
import { loadInstance, REPO_ROOT } from '../src/config.mjs';
import { createLogger } from '../src/lib/log.mjs';
import { sha256 } from '../src/lib/hash.mjs';
import { loadRegisters, REGISTER_FILES } from '../src/registers/load.mjs';
import { main } from '../src/reconcile/index.mjs';

forbidNetwork('uzgadniacz (test odbiorczy)');

const DATA = process.env.GTFS_TEST_DATA;
const RAW = DATA ? path.join(DATA, 'surowe') : null;
const SLUG = 'zkm-ilawa';
const hasArchive = Boolean(RAW && fs.existsSync(path.join(RAW, SLUG)));
const REG = path.join(REPO_ROOT, 'operators', SLUG, 'registers');

/** Katalog dzienników z odtworzenia 7–8.12 (`GTFS_OBSERVATIONS_DIR` albo obok danych testowych). */
function observationsDir() {
  const candidates = [process.env.GTFS_OBSERVATIONS_DIR, DATA && path.join(DATA, '..', 'odtworzenie-7-8.12')].filter(Boolean);
  for (const base of candidates) {
    const queue = [[base, 0]];
    while (queue.length) {
      const [dir, depth] = queue.shift();
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; } // katalogu jeszcze nie ma
      if (entries.some((e) => e.isFile() && /^2026-12-0[78]\.json$/.test(e.name))) return dir;
      if (depth < 3) for (const e of entries) if (e.isDirectory()) queue.push([path.join(dir, e.name), depth + 1]);
    }
  }
  return null;
}
const OBS = hasArchive ? observationsDir() : null;

const hashRegisters = () => Object.fromEntries(REGISTER_FILES.map((f) => [f, sha256(fs.readFileSync(path.join(REG, f)))]));

function instance() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-uzg-odb-'));
  const dirs = { raw: RAW, releases: path.join(root, 'wydania'), rt: path.join(root, 'rt'), out: path.join(root, 'wyniki') };
  for (const d of [dirs.releases, dirs.rt, dirs.out]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'instance.json'), JSON.stringify({
    public_url: 'http://127.0.0.1:8742', brand: path.join(REPO_ROOT, 'examples/przyklad/brand.json'), operators: [SLUG], default_operator: SLUG,
    dirs, modules: { siri: false, netex: false }, sunset: '2027-06-30', listen: { host: '127.0.0.1', port: 8742 },
  }));
  return { root, dirs, cfg: loadInstance(path.join(root, 'instance.json')) };
}

async function run(cfg, args) {
  const lines = [];
  const code = await main(args, { cfg, log: createLogger('test', { sink: () => {} }), out: (s) => lines.push(s) });
  return { code, text: lines.join('\n') };
}

test('archiwum 7–8.12: raport niezgodności wykrywa sprawy z Załącznika D', { skip: !hasArchive && 'brak GTFS_TEST_DATA z archiwum 7–8.12' }, async () => {
  const env = instance();
  const before = hashRegisters();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-uzg-bez-dziennikow-'));
  const { code, text } = await run(env.cfg, ['--operator', SLUG, '--from', '2026-12-07', '--to', '2026-12-08', '--observations', empty]);
  assert.equal(code, 0, text);
  assert.deepEqual(hashRegisters(), before, 'rejestry przewoźnika bez zmian');
  const r = JSON.parse(fs.readFileSync(path.join(env.dirs.out, SLUG, 'reports/reconciliation.json'), 'utf8'));
  const ex = (s) => Object.fromEntries((s?.examples ?? []).map((e) => [e.stop_id ?? e.pattern ?? e.name ?? e.line, e]));
  assert.deepEqual(r.problems.filter((x) => /parser|nieczyteln/.test(x)), [], 'parsery źródeł czytają archiwum');
  assert.ok(r.stops.board_far_from_register, 'rejestr słupków systemu tablic z archiwum (parser ŹRÓDŁA)');
  assert.ok(r.stops.rozklad7xp_far_from_register && r.variants.kierab, 'strony Rozkładu7xp z archiwum (parser SKŁADANIE)');
  const board = ex(r.stops.board_far_from_register);
  assert.ok(board['090-01'].distance_m > 30000 && board['090-01'].register_corrected, 'system tablic: 090-01 o 33 km, poprawka ręczna w rejestrze');
  const r7 = ex(r.stops.rozklad7xp_far_from_register);
  assert.ok(r7['087-01'].distance_m > 1000, 'Rozkład7xp: 087-01 o 1,1 km');
  assert.equal(r7['050-01'].points_at_stop, '095-01', 'pod 050-01 leży punkt 095-01');
  assert.equal(r7['050-02'].points_at_stop, '050-01', 'pod 050-02 leży punkt 050-01');
  assert.deepEqual(r.stops.disputed.examples.map((e) => e.stop_id), ['002-00', '003-02']);
  assert.ok(r.variants.repeated_stop.examples.some((e) => e.variant === '3_5_0' && e.stop_id === '020-02' && e.kind === 'pod rząd'));
  assert.ok(r.variants.kierab.contradictions.examples.length >= 1 && r.variants.kierab.contradictions.examples.every((e) => e.line === '5'), 'KierAB sprzeczny tylko w linii 5');
  const names = ex(r.stops.shared_names);
  assert.ok(names['Al. J. Pawła II'].spellings.length === 3 && names['Al. J. Pawła II'].spread_m > 1500);
  assert.ok(names['Nowa Wieś']);
  assert.ok(r.lines.names_with_unknown_places.examples.some((e) => e.line === '5' && e.unknown_places.includes('Sienkiewicza')));
  assert.ok(r.trips.stats.departures.total > 0, 'odjazdy systemu tablic z archiwum');
});

test('dzienniki obserwacji 7–8.12 z odtworzenia: próg, sprzeczności, kursy spoza rejestru', { skip: !OBS && 'brak dzienników obserwacji z odtworzenia 7–8.12 (moduł RT)' }, async () => {
  const env = instance();
  const before = hashRegisters();
  const { code, text } = await run(env.cfg, ['--operator', SLUG, '--from', '2026-12-07', '--to', '2026-12-08', '--observations', OBS]);
  assert.equal(code, 0, text);
  assert.deepEqual(hashRegisters(), before);
  const doc = JSON.parse(fs.readFileSync(path.join(env.dirs.out, SLUG, 'reports/proposals.json'), 'utf8'));
  const report = JSON.parse(fs.readFileSync(path.join(env.dirs.out, SLUG, 'reports/reconciliation.json'), 'utf8'));
  assert.ok(doc.stats.trips.logs >= 1);
  // Załącznik D: kursy jadące, których nie ma w rejestrze kursów (8.12).
  const outside = new Set(report.trips.outside_register.examples.map((e) => `${e.variant} ${e.planned_start}`));
  for (const k of ['3_2_0 17:09', '3_2_0 21:09', '1_1_1 21:05']) assert.ok(outside.has(k), `poza rejestrem: ${k}`);
  // Naniesienie na kopię rejestrów daje rejestry, które budowa przeczyta.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-uzg-odb-rej-'));
  for (const f of REGISTER_FILES) fs.copyFileSync(path.join(REG, f), path.join(copy, f));
  const applied = await run(env.cfg, ['--apply', path.join(env.dirs.out, SLUG, 'reports/proposals.json'), '--registers', copy]);
  assert.equal(applied.code, 0, applied.text);
  loadRegisters(copy);
  assert.deepEqual(hashRegisters(), before);
});
