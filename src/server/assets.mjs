// Pliki statyczne portalu i dokumentacji (`/assets/…`), wczytane raz przy starcie.
// Serwer wydaje tylko to, co leży w `public/` — nazwa z żądania jest kluczem mapy, nie ścieżką.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shortHash } from '../lib/hash.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2' };

/** nazwa → {buf, type, hash} */
export const ASSETS = new Map(fs.readdirSync(DIR)
  .filter((name) => TYPES[path.extname(name)])
  .map((name) => {
    const buf = fs.readFileSync(path.join(DIR, name));
    return [name, { buf, type: TYPES[path.extname(name)], hash: shortHash(buf) }];
  }));

/** Adres ze skrótem treści — po wdrożeniu przeglądarka nie zostaje przy starym stylu. */
export const assetUrl = (name) => `/assets/${name}?v=${ASSETS.get(name).hash}`;
