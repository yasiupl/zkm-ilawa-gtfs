// Pobieracz nie importuje budowy, serwera, rejestrów ani bramki (zasada 9, 13.1): statyczny graf
// importów od `src/fetchers/stream.mjs`. Awaria budowy albo rejestru nie może zatrzymać
// archiwum — pierwsza implementacja trzymała pobieranie i budowę w jednym procesie.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');

// Statyczne `import … from '…'`, `export … from '…'`, `import '…'` i dynamiczne `import('…')` z napisem.
const SPECIFIER = /(?:\bimport\s*(?:[\w*{}\s,$]+\s*from\s*)?|\bexport\s*[\w*{}\s,$]+\s*from\s*|\bimport\s*\(\s*)(['"])([^'"]+)\1/g;

function importsOf(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return [...text.matchAll(SPECIFIER)].map((m) => m[2]);
}

/** Pliki osiągalne od `entry` przez importy względne; moduły wbudowane osobno. */
function graph(entry) {
  const files = new Set();
  const builtins = new Set();
  const queue = [entry];
  while (queue.length) {
    const f = queue.pop();
    if (files.has(f)) continue;
    files.add(f);
    for (const spec of importsOf(f)) {
      if (spec.startsWith('.')) queue.push(path.resolve(path.dirname(f), spec));
      else builtins.add(spec);
    }
  }
  return { files: [...files].map((f) => path.relative(ROOT, f).split(path.sep).join('/')).sort(), builtins: [...builtins].sort() };
}

const FORBIDDEN = ['src/build/', 'src/server/', 'src/registers/', 'src/gate/', 'src/releases/', 'src/reconcile/', 'src/rt/', 'src/tides/', 'src/replay/'];

test('rozpoznawanie importów (żeby test grafu nie przechodził na pusto)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-importy-'));
  try {
    const f = path.join(dir, 'a.mjs');
    fs.writeFileSync(f, [
      "import fs from 'node:fs';",
      "import { a,\n  b } from './b.mjs';",
      "export { c } from './c.mjs';",
      "import './d.mjs';",
      "const e = await import('./e.mjs');",
      "// import x from './komentarz.mjs';",
    ].join('\n'));
    assert.deepEqual(importsOf(f), ['node:fs', './b.mjs', './c.mjs', './d.mjs', './e.mjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pobieracz nie sięga do budowy, serwera, rejestrów ani bramki', () => {
  const { files, builtins } = graph(path.join(SRC, 'fetchers', 'stream.mjs'));
  for (const f of files) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `import do nieistniejącego pliku: ${f}`);
    assert.ok(!FORBIDDEN.some((p) => f.startsWith(p)), `pobieracz importuje ${f}`);
  }
  // Graf zawiera to, co powinien: archiwum, adapter źródła, klienta HTTP.
  for (const f of ['src/archive/raw.mjs', 'src/archive/snapshot.mjs', 'src/adapters/epasazer/fetch.mjs', 'src/adapters/epasazer/parse.mjs', 'src/adapters/http.mjs']) {
    assert.ok(files.includes(f), `brak ${f} w grafie`);
  }
  assert.ok(!builtins.some((b) => !b.startsWith('node:')), `zależność spoza Node: ${builtins}`);
});

test('parser i kalendarz przewoźnika bez budowy, serwera i rejestrów; parser bez sieci i dysku', () => {
  for (const entry of ['adapters/epasazer/parse.mjs', 'adapters/epasazer/fetch.mjs', 'carrier-calendar.mjs']) {
    const { files, builtins } = graph(path.join(SRC, entry));
    for (const f of files) assert.ok(!FORBIDDEN.some((p) => f.startsWith(p)), `${entry} importuje ${f}`);
    assert.ok(!builtins.some((b) => !b.startsWith('node:')), `${entry}: zależność spoza Node: ${builtins}`);
  }
  const parse = graph(path.join(SRC, 'adapters', 'epasazer', 'parse.mjs'));
  assert.ok(!parse.files.includes('src/adapters/http.mjs'), 'parser nie zna klienta HTTP');
  assert.ok(!parse.builtins.some((b) => /^node:(fs|http|https|net)$/.test(b)), `parser: ${parse.builtins}`);
});
