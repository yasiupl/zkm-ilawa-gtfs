// Zasada 13 i SPEC 12: w kodzie nie ma nazw ani adresów wydawcy ani przewoźnika.
// Lista zakazanych napisów pochodzi z profili przewoźników i marek w repozytorium.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = new URL('..', import.meta.url).pathname;

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

function forbiddenStrings() {
  const words = new Set(['ilawa', 'iława', '14-200', 'epasazer.pl', 'rozklad.com', 'ILAWA_ZKM', 'ZKM']);
  for (const slug of fs.readdirSync(path.join(root, 'operators'))) {
    const p = JSON.parse(fs.readFileSync(path.join(root, 'operators', slug, 'operator.json'), 'utf8'));
    words.add(p.slug);
    words.add(p.agency.name);
    words.add(new URL(p.agency.url).hostname);
    for (const src of Object.values(p.sources)) {
      words.add(new URL(src.base_url).hostname);
      if (src.client_id) words.add(src.client_id);
    }
  }
  for (const f of walk(path.join(root, 'examples')).filter((f) => f.endsWith('brand.json'))) {
    const b = JSON.parse(fs.readFileSync(f, 'utf8'));
    words.add(b.name);
    words.add(new URL(b.url).hostname);
  }
  return [...words].filter((w) => w.length >= 3);
}

test('src/ nie zawiera nazw wydawców ani przewoźników', () => {
  const words = forbiddenStrings();
  const hits = [];
  for (const f of walk(path.join(root, 'src'))) {
    if (!/\.(mjs|js|json|yaml|html|css|txt|svg)$/.test(f)) continue;
    const text = fs.readFileSync(f, 'utf8');
    for (const w of words) {
      const re = new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      const m = re.exec(text);
      if (m) hits.push(`${path.relative(root, f)}: „${w}” (…${text.slice(Math.max(0, m.index - 30), m.index + 30).replace(/\n/g, ' ')}…)`);
    }
  }
  assert.deepEqual(hits, []);
});
