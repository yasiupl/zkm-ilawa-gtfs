// Odczyt plików z katalogów danych (wydania, pliki pochodne, raporty, doby zamknięte).
//
// Serwer tylko czyta te katalogi; pliki zmieniają inne procesy (zadanie nocne, pobieracz),
// zawsze atomowo. Dlatego przy każdym żądaniu sprawdzamy `stat` (tani), a treść i jej skrót
// (ETag) trzymamy w pamięci, dopóki czas modyfikacji i rozmiar się nie zmienią. Pamięć ma
// granicę w bajtach — serwer mieści się w 1 GiB (13.4).
import fs from 'node:fs';
import { etagOf } from './http.mjs';

export class FileCache {
  constructor({ maxBytes = 128 * 1024 * 1024, maxFileBytes = 256 * 1024 * 1024 } = {}) {
    this.maxBytes = maxBytes;
    this.maxFileBytes = maxFileBytes;
    this.bytes = 0;
    this.map = new Map();
  }

  /** `{buf, mtimeMs, size, etag}` albo `null`, gdy pliku nie ma (albo to nie plik). */
  read(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size > this.maxFileBytes) return null;
    const hit = this.map.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      this.map.delete(file);
      this.map.set(file, hit);
      return hit;
    }
    if (hit) this.#drop(file);
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return null;
    }
    const entry = { buf, mtimeMs: st.mtimeMs, size: buf.length, etag: etagOf(buf) };
    this.map.set(file, entry);
    this.bytes += buf.length;
    while (this.bytes > this.maxBytes && this.map.size > 1) this.#drop(this.map.keys().next().value);
    return entry;
  }

  #drop(file) {
    const e = this.map.get(file);
    if (!e) return;
    this.map.delete(file);
    this.bytes -= e.size;
  }
}

/** JSON z pliku z pamięcią po czasie modyfikacji; błąd składni → `{error}` (liczy go wołający). */
export class JsonFileCache {
  constructor() {
    this.map = new Map();
  }

  read(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      this.map.delete(file);
      return null;
    }
    const hit = this.map.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
    let entry;
    try {
      entry = { value: JSON.parse(fs.readFileSync(file, 'utf8')), mtimeMs: st.mtimeMs, size: st.size, error: null, fresh: true };
    } catch (e) {
      entry = { value: null, mtimeMs: st.mtimeMs, size: st.size, error: e, fresh: true };
    }
    this.map.set(file, entry);
    return entry;
  }
}

/** Mała pamięć „ostatnio używane” o stałej liczbie wpisów — wyniki zależne od zapytania nie rosną bez granic. */
export class Lru {
  constructor(max) {
    this.max = max;
    this.map = new Map();
  }

  get(key, make) {
    if (this.map.has(key)) {
      const v = this.map.get(key);
      this.map.delete(key);
      this.map.set(key, v);
      return v;
    }
    const v = make();
    this.map.set(key, v);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
    return v;
  }
}

export function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}
