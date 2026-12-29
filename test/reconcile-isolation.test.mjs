// Uzgadniacz nie czyta wyników budowy (SPEC 8.5, Załącznik B): ani przez import modułów
// budowy, wydań i serwera, ani przez otwarcie plików z archiwum wydań i plików pochodnych.
// W pierwszej implementacji skrypty zasiewu czytały opublikowany model rozkładu, więc rejestry
// były pochodną poprzedniej budowy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { forbidNetwork } from '../src/lib/nonet.mjs';
import { loadInstance, REPO_ROOT } from '../src/config.mjs';
import { createLogger } from '../src/lib/log.mjs';

forbidNetwork('uzgadniacz (test)');

const SRC = path.join(REPO_ROOT, 'src');
const F = new URL('./fixtures/reconcile/', import.meta.url).pathname;

/** Moduły osiągalne z modułu wejściowego (importy statyczne i dynamiczne ze stałym napisem). */
function importGraph(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    const specs = [...text.matchAll(/(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/g), ...text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
    for (const s of specs) {
      if (!s.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), s);
      if (fs.existsSync(target)) stack.push(target);
    }
  }
  return [...seen].map((f) => path.relative(SRC, f)).sort();
}

test('graf importów uzgadniacza nie sięga do budowy, wydań, bramki, serwera ani silnika RT', () => {
  const graph = importGraph(path.join(SRC, 'reconcile/index.mjs'));
  assert.ok(graph.includes('reconcile/trips.mjs') && graph.includes('archive/raw.mjs'));
  const forbidden = graph.filter((f) => /^(build|releases|gate|server|rt|replay|tides|fetchers)\//.test(f) || f === 'nightly.mjs');
  assert.deepEqual(forbidden, []);
});

test('uzgadniacz nie otwiera plików z archiwum wydań ani plików pochodnych budowy', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-uzg-izol-'));
  const dirs = { raw: path.join(root, 'surowe'), releases: path.join(root, 'wydania'), rt: path.join(root, 'rt'), out: path.join(root, 'wyniki') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
  // Wyniki budowy obok: gdyby uzgadniacz je czytał, zobaczylibyśmy to w dzienniku otwarć.
  const decoys = [
    path.join(dirs.releases, 'test-op/releases.json'),
    path.join(dirs.releases, 'test-op/releases/2026-09-01-abc.zip'),
    path.join(dirs.out, 'test-op/reports/build.json'),
    path.join(dirs.out, 'test-op/derived/2026-09-01-abc/stops.geojson'),
    path.join(dirs.out, 'test-op/rejected/20261201T000000Z-abc.json'),
    path.join(dirs.out, 'test-op/history/2026-12-01/punctuality.json'),
  ];
  for (const f of decoys) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '{}');
  }
  fs.mkdirSync(path.join(dirs.rt, 'test-op/observations'), { recursive: true });
  for (const f of fs.readdirSync(path.join(F, 'observations'))) fs.copyFileSync(path.join(F, 'observations', f), path.join(dirs.rt, 'test-op/observations', f));
  fs.writeFileSync(path.join(root, 'instance.json'), JSON.stringify({
    public_url: 'http://127.0.0.1:8742', brand: path.join(REPO_ROOT, 'examples/przyklad/brand.json'), operators: ['test-op'], default_operator: 'test-op',
    operators_dir: path.join(F, 'operators'), dirs, modules: { siri: false, netex: false }, sunset: '2027-06-30', listen: { host: '127.0.0.1', port: 8742 },
  }));
  const cfg = loadInstance(path.join(root, 'instance.json'));

  const touched = [];
  const names = ['readFileSync', 'openSync', 'readdirSync', 'createReadStream', 'statSync', 'existsSync', 'readFile', 'open', 'opendirSync'];
  const original = Object.fromEntries(names.map((n) => [n, fs[n]]));
  for (const n of names) {
    fs[n] = function recorded(p, ...rest) {
      if (typeof p === 'string' || p instanceof URL) touched.push(path.resolve(String(p instanceof URL ? p.pathname : p)));
      return original[n].call(this, p, ...rest);
    };
  }
  syncBuiltinESMExports();
  let code;
  try {
    const { main } = await import('../src/reconcile/index.mjs');
    code = await main(['--operator', 'test-op', '--osm', path.join(F, 'osm-new.osm')], { cfg, log: createLogger('test', { sink: () => {} }), out: () => {} });
  } finally {
    Object.assign(fs, original);
    syncBuiltinESMExports();
  }
  assert.equal(code, 0);
  assert.ok(touched.some((p) => p.startsWith(path.join(dirs.rt, 'test-op/observations'))), 'dziennik otwarć działa: dzienniki obserwacji czytane');
  const bad = touched.filter((p) => p.startsWith(dirs.releases) || /\/(derived|rejected|history)(\/|$)/.test(path.relative(dirs.out, p)) || p.endsWith('build.json'));
  assert.deepEqual(bad, []);
});
