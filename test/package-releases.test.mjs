// Krok 8: wydania i archiwum wydań — nazwa `<początek ważności>-<skrót>`, ta sama treść bez
// nowego wpisu, wydanie niezmienne, skasowanie katalogu wyników nie rusza wydań ani bazy progu
// regresji; przejęcie wydań pierwszej implementacji (13.2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openReleases, releaseName, writeOnce, ReleaseConflictError } from '../src/releases/store.mjs';
import { importReleases } from '../src/releases/import.mjs';
import { runBuild } from '../src/build/index.mjs';
import { loadRegisters } from '../src/registers/load.mjs';
import { REPO_ROOT } from '../src/config.mjs';
import { sha256, shortHash } from '../src/lib/hash.mjs';
import { writeZip } from '../src/lib/zip.mjs';
import { createLogger } from '../src/lib/log.mjs';
import * as S from './fixtures/package/synthetic.mjs';

const registers = loadRegisters(path.join(REPO_ROOT, 'operators', S.SLUG, 'registers'));
const quiet = createLogger('test', { quiet: true, sink: () => {} });
const zipOf = (text) => writeZip([{ name: 'a.txt', data: text }], { date: '2026-09-01' });

test('archiwum wydań: nazwa z początku ważności i skrótu paczki, ta sama treść bez drugiego wpisu, wskaźnik jednym zapisem', () => {
  const dir = S.tmpDir();
  const store = openReleases(dir);
  assert.equal(store.current(), null);
  const a = zipOf('a');
  const b = zipOf('b');
  const ra = store.add(a, { validFrom: '2026-09-01', feedVersion: 'fa', liczby: { kursow: 1 }, publishedAt: '2026-12-09T01:00:00.000Z' });
  assert.deepEqual([ra.name, ra.created], [`2026-09-01-${shortHash(a)}`, true]);
  assert.equal(ra.name, releaseName('2026-09-01', a));
  const again = store.add(a, { validFrom: '2026-09-01', feedVersion: 'fa' });
  assert.equal(again.created, false);
  assert.equal(store.index().wydania.length, 1);
  const rb = store.add(b, { validFrom: '2026-09-01', feedVersion: 'fb' });
  const idx = JSON.parse(fs.readFileSync(path.join(dir, 'releases.json'), 'utf8'));
  assert.deepEqual(Object.keys(idx), ['_opis', 'aktualne', 'wydan', 'wydania']);
  assert.equal(idx.aktualne, rb.name);
  assert.equal(idx.wydan, 2);
  const entry = idx.wydania[0];
  assert.deepEqual(Object.keys(entry).slice(0, 8), ['wersja', 'plik', 'bajtow', 'skrotTresci', 'opublikowane', 'liczby', 'manifest', 'bramka']);
  assert.equal(entry.plik, `releases/${ra.name}.zip`);
  assert.equal(entry.skrotTresci, sha256(a));
  assert.equal(entry.bajtow, a.length);
  assert.equal(store.current().name, rb.name);
  assert.equal(store.current().feedVersion, 'fb');
  // Ponowne dodanie starszej treści nie tworzy wpisu — przestawia tylko wskaźnik (powrót).
  assert.equal(store.add(a, { validFrom: '2026-09-01' }).created, false);
  assert.equal(store.current().name, ra.name);
  assert.equal(store.index().wydania.length, 2);
  store.setCurrent(rb.name);
  assert.equal(store.current().name, rb.name);
  assert.throws(() => store.setCurrent('2026-09-01-nieistnieje'));
  assert.ok(store.read(ra.name).equals(a));
});

test('wydanie niezmienne: istniejąca nazwa z inną treścią to wyjątek, nie nadpisanie (N21)', () => {
  const dir = S.tmpDir();
  const store = openReleases(dir);
  const a = zipOf('a');
  const name = releaseName('2026-09-01', a);
  const file = path.join(dir, 'releases', `${name}.zip`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'nadpisane wcześniej');
  assert.throws(() => store.add(a, { validFrom: '2026-09-01' }), ReleaseConflictError);
  assert.equal(fs.readFileSync(file, 'utf8'), 'nadpisane wcześniej');
  assert.ok(!fs.existsSync(path.join(dir, 'releases.json')), 'indeks nietknięty');
  // writeOnce: ta sama treść — nic się nie dzieje; inna — wyjątek; brak plików tymczasowych.
  const f2 = path.join(dir, 'x', 'y.zip');
  assert.equal(writeOnce(f2, a), true);
  assert.equal(writeOnce(f2, a), false);
  assert.throws(() => writeOnce(f2, zipOf('c')), ReleaseConflictError);
  assert.deepEqual(fs.readdirSync(path.dirname(f2)), ['y.zip']);
});

test('skasowanie katalogu wyników nie rusza wydań ani bazy progu regresji; pliki pochodne wracają te same', async () => {
  const cfg = S.makeInstance(S.tmpDir());
  S.seedPages(cfg);
  const model = S.syntheticModel(registers);
  const deps = { assemble: async () => model, externalControl: S.stubExternalControl(S.departuresOf(model)) };
  const first = await runBuild({ cfg, slug: S.SLUG, today: '2026-12-09', log: quiet, deps });
  assert.equal(first.report.result, 'published');
  const releasesBefore = S.treeDigest(path.join(cfg.dirs.releases, S.SLUG));
  const derivedBefore = S.treeDigest(path.join(cfg.dirs.out, S.SLUG, 'derived'));
  fs.rmSync(path.join(cfg.dirs.out, S.SLUG), { recursive: true, force: true });
  const second = await runBuild({ cfg, slug: S.SLUG, today: '2026-12-09', log: quiet, deps });
  assert.equal(second.report.result, 'unchanged');
  assert.equal(second.report.release.name, first.report.release.name);
  assert.deepEqual(S.treeDigest(path.join(cfg.dirs.releases, S.SLUG)), releasesBefore);
  assert.deepEqual(S.treeDigest(path.join(cfg.dirs.out, S.SLUG, 'derived')), derivedBefore);
  // Baza regresji jest: zamiast ostrzeżenia „brak bieżącego wydania” — porównanie z wydaniem.
  assert.equal(second.report.gate.regression.baseline.release, first.report.release.name);
  assert.ok(!second.report.gate.findings.some((f) => f.check === 'regression'));
  // Zepsuta budowa po skasowaniu wyników dalej ma z czym porównać — i jest odrzucona.
  const fewer = S.syntheticModel(registers);
  fewer.trips = fewer.trips.slice(0, 200);
  const third = await runBuild({ cfg, slug: S.SLUG, today: '2026-12-09', log: quiet, deps: { assemble: async () => fewer, externalControl: S.stubExternalControl(S.departuresOf(fewer)) } });
  assert.equal(third.report.result, 'rejected');
  assert.ok(third.report.gate.findings.some((f) => f.check === 'regression' && f.severity === 'error'));
  assert.deepEqual(S.treeDigest(path.join(cfg.dirs.releases, S.SLUG)), releasesBefore);
});

/** Źródło w kształcie pierwszej implementacji: trzy wpisy, w tym powtórzona nazwa niezgodna z plikiem. */
function legacySource() {
  const from = S.tmpDir('gtfs-legacy-');
  fs.mkdirSync(path.join(from, 'releases'));
  const z1 = zipOf('pierwsze');
  const z2old = zipOf('drugie — pierwsza treść');
  const z2 = zipOf('drugie — nadpisane');
  fs.writeFileSync(path.join(from, 'releases', '2026-09-01-aaaaaaaaaa.zip'), z1);
  fs.writeFileSync(path.join(from, 'releases', '2026-09-01-bbbbbbbbbb.zip'), z2);
  const entry = (wersja, z, t) => ({ wersja, plik: `releases/${wersja}.zip`, bajtow: z.length, skrotTresci: sha256(z), opublikowane: t, liczby: { kursow: 345 }, manifest: { waznyOd: '2026-09-01' }, bramka: { publikuj: true, bledow: 0, ostrzezen: 0 } });
  const index = {
    _opis: 'Archiwum wydań GTFS (stare)',
    aktualne: '2026-09-01-bbbbbbbbbb',
    wydan: 3,
    wydania: [entry('2026-09-01-aaaaaaaaaa', z1, '2026-12-08T16:00:00.000Z'), entry('2026-09-01-bbbbbbbbbb', z2old, '2026-12-08T17:00:00.000Z'), entry('2026-09-01-bbbbbbbbbb', z2, '2026-12-08T17:01:00.000Z')],
  };
  fs.writeFileSync(path.join(from, 'releases.json'), `${JSON.stringify(index, null, 1)}\n`);
  return { from, z1, z2 };
}

test('przejęcie wydań: wpisy bez poprawiania, niezgodny z plikiem z adnotacją, drugi import nic nie dubluje', () => {
  const { from, z2 } = legacySource();
  const to = S.tmpDir();
  const sourceBefore = S.treeDigest(from);
  const r = importReleases({ from, to });
  assert.equal(r.imported, 3);
  assert.equal(r.files_copied, 2);
  assert.deepEqual(r.mismatched, ['2026-09-01-bbbbbbbbbb']);
  const store = openReleases(to);
  const idx = store.index();
  assert.equal(idx.wydan, 3);
  assert.equal(idx.aktualne, '2026-09-01-bbbbbbbbbb');
  assert.deepEqual(idx.wydania.map((w) => w.przejete.zgodny_z_plikiem), [true, false, true]);
  assert.match(idx.wydania[1].przejete.uwaga, /niezgodny z plikiem/);
  assert.equal(idx.wydania[1].skrotTresci, sha256(zipOf('drugie — pierwsza treść')), 'wpis nie jest poprawiany');
  // Bieżące wydanie to ostatni wpis o tej nazwie — zgodny z plikiem, baza regresji z pliku.
  assert.ok(fs.readFileSync(store.current().file).equals(z2));
  const again = importReleases({ from, to });
  assert.deepEqual([again.imported, again.skipped, again.files_copied], [0, 3, 0]);
  assert.equal(store.index().wydania.length, 3);
  assert.deepEqual(S.treeDigest(from), sourceBefore, 'źródło tylko do odczytu');
});

test('przejęcie wydań: plik o tej nazwie z inną treścią w archiwum zatrzymuje import przed zapisem indeksu', () => {
  const { from } = legacySource();
  const to = S.tmpDir();
  fs.mkdirSync(path.join(to, 'releases'), { recursive: true });
  fs.writeFileSync(path.join(to, 'releases', '2026-09-01-bbbbbbbbbb.zip'), 'coś innego');
  assert.throws(() => importReleases({ from, to }), ReleaseConflictError);
  assert.ok(!fs.existsSync(path.join(to, 'releases.json')));
  assert.equal(fs.readFileSync(path.join(to, 'releases', '2026-09-01-bbbbbbbbbb.zip'), 'utf8'), 'coś innego');
});

const DATA = process.env.GTFS_TEST_DATA;
test('odbiór: przejęcie 6 plików i 7 wpisów z 14-200.pl — wpis 2026-09-01-62b38ce967 z adnotacją, bieżące 74ef2fe432', { skip: !DATA && 'brak GTFS_TEST_DATA' }, () => {
  const from = path.join(DATA, 'wydania-14-200');
  const to = S.tmpDir();
  const r = importReleases({ from, to });
  assert.equal(r.imported, 7);
  assert.equal(r.files_copied, 6);
  assert.deepEqual(r.mismatched, ['2026-09-01-62b38ce967']);
  const store = openReleases(to);
  const idx = store.index();
  assert.equal(idx.wydania.filter((w) => !w.przejete.zgodny_z_plikiem).length, 1);
  assert.equal(idx.wydania.findIndex((w) => !w.przejete.zgodny_z_plikiem), 2, 'pierwszy z dwóch wpisów 62b38ce967');
  const cur = store.current();
  assert.equal(cur.name, '2026-09-01-74ef2fe432');
  assert.equal(sha256(fs.readFileSync(cur.file)), '9ea899f41553e0894dbc91ca643d8d3a7d761fde3d5ea5eaa82c49d320672dfc');
  assert.equal(fs.readdirSync(path.join(to, 'releases')).length, 6);
  assert.equal(importReleases({ from, to }).imported, 0);
});
