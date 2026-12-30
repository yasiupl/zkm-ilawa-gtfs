// Archiwum wydań (SPEC 10.3, klasa B): `releases.json` + `releases/<początek>-<skrót>.zip`.
//
// To zapis tego, co odbiorca naprawdę pobierał, i baza progu regresji — nieodtwarzalne, więc nie
// leży w katalogu wyników budowy i nic go nie kasuje (zasada 7). Reguły N21:
// - nazwa = początek ważności + skrót **gotowej paczki** (nie wejść) — ta sama treść, ta sama nazwa;
// - ta sama treść nie tworzy drugiego wpisu;
// - zapis nigdy nie nadpisuje pliku: istniejąca nazwa z inną treścią to wyjątek. W pierwszej
//   implementacji późniejsza budowa nadpisała wydanie `2026-09-01-62b38ce967` inną treścią.
//
// `releases.json` zachowuje kształt dotychczasowy (`aktualne`, `wydan`, `wydania[]`), a pole
// `aktualne` jest atomowym wskaźnikiem bieżącego wydania: dopisanie wydania i zmiana wskaźnika
// to jeden zapis indeksu (plik tymczasowy + zmiana nazwy). Serwer obserwuje ten plik.
import fs from 'node:fs';
import path from 'node:path';
import { sha256, shortHash } from '../lib/hash.mjs';
import { readJson, writeFileAtomic } from '../lib/atomic.mjs';
import { addDays, localToEpochMs } from '../lib/time.mjs';

export const INDEX_FILE = 'releases.json';
export const RELEASES_SUBDIR = 'releases';

export const INDEX_DESCRIPTION = 'Archiwum wydań GTFS: co i kiedy faktycznie opublikowaliśmy. Nazwa wydania to początek ważności rozkładu i skrót treści gotowej paczki; '
  + 'pole "aktualne" wskazuje bieżące wydanie. Pole "plik" jest względne do katalogu tego indeksu. Nic nie jest tu usuwane ani nadpisywane — '
  + 'to nie jest wynik budowy, tylko baza progu regresji i zapis tego, co pobierali odbiorcy.';

export class ReleaseConflictError extends Error {}

/** Wydanie obowiązujące w dobie: ostatnie opublikowane przed końcem tej doby obsługi (11.9). */
export function releaseForDay(index, day, profile) {
  const end = localToEpochMs(addDays(day, 1), profile.dayStartSecs, profile.tz);
  return (index?.wydania ?? []).filter((w) => Date.parse(w.opublikowane) < end).at(-1) ?? null;
}

/** Nazwa wydania: `<początek ważności>-<skrót paczki>`. */
export const releaseName = (validFrom, zip) => `${validFrom}-${shortHash(zip)}`;

/**
 * Zapis pliku, który nigdy niczego nie nadpisuje: treść trafia do pliku tymczasowego (fsync),
 * a pod docelową nazwę dowiązaniem twardym — to się nie uda, gdy nazwa już istnieje, także przy
 * wyścigu dwóch zapisów. Istniejący plik z tą samą treścią to nie błąd; z inną — wyjątek.
 * @returns {boolean} `true`, gdy plik powstał
 */
export function writeOnce(file, data) {
  if (fs.existsSync(file)) {
    if (sha256(fs.readFileSync(file)) === sha256(data)) return false;
    throw new ReleaseConflictError(`${path.basename(file)} już istnieje z inną treścią — zapis nigdy nie nadpisuje wydania (N21)`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, file);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (sha256(fs.readFileSync(file)) !== sha256(data)) {
      throw new ReleaseConflictError(`${path.basename(file)} powstał równolegle z inną treścią — zapis nigdy nie nadpisuje wydania (N21)`);
    }
    return false;
  } finally {
    // Plik tymczasowy to nasza kopia robocza, nie dane archiwum — po dowiązaniu jest zbędny.
    fs.unlinkSync(tmp);
  }
  return true;
}

const emptyIndex = () => ({ _opis: INDEX_DESCRIPTION, aktualne: null, wydan: 0, wydania: [] });

/**
 * @param {string} dir  `<releases>/<slug>`
 */
export function openReleases(dir) {
  const indexFile = path.join(dir, INDEX_FILE);
  const fileOf = (entry) => path.join(dir, entry.plik);

  function index() {
    const idx = readJson(indexFile, null);
    if (!idx) return emptyIndex();
    return { ...idx, wydania: idx.wydania ?? [] };
  }

  function write(idx) {
    // Jeden zapis atomowy: czytelnik widzi stary albo nowy indeks, nigdy połowę.
    writeFileAtomic(indexFile, `${JSON.stringify({ ...idx, wydan: idx.wydania.length }, null, 1)}\n`);
  }

  /** Ostatni wpis o tej nazwie (w indeksie pierwszej implementacji nazwa bywa powtórzona). */
  const entryOf = (idx, name) => idx.wydania.findLast((w) => w.wersja === name) ?? null;

  /** Bieżące wydanie albo `null`. */
  function current() {
    const idx = index();
    if (!idx.aktualne) return null;
    const entry = entryOf(idx, idx.aktualne);
    if (!entry) return null;
    return { name: entry.wersja, file: fileOf(entry), feedVersion: entry.feed_version ?? null, entry };
  }

  /**
   * Sprawdza, czy paczkę da się zapisać pod jej nazwą — przed zapisem czegokolwiek innego.
   * @returns {{name: string, sha: string, existing: object|null}}
   */
  function check(zip, validFrom) {
    const name = releaseName(validFrom, zip);
    const sha = sha256(zip);
    const idx = index();
    // Ta sama treść nie tworzy drugiego wpisu — nawet gdy plik wpisu ktoś usunął (wtedy wraca).
    const same = idx.wydania.findLast((w) => w.skrotTresci === sha && fs.existsSync(fileOf(w)))
      ?? idx.wydania.findLast((w) => w.skrotTresci === sha) ?? null;
    if (same) return { name: same.wersja, sha, existing: same };
    const file = path.join(dir, RELEASES_SUBDIR, `${name}.zip`);
    if (fs.existsSync(file) && sha256(fs.readFileSync(file)) !== sha) {
      throw new ReleaseConflictError(`wydanie ${name} już istnieje z inną treścią — zapis nigdy nie nadpisuje wydania (N21)`);
    }
    const byName = entryOf(idx, name);
    if (byName && byName.skrotTresci !== sha) {
      throw new ReleaseConflictError(`wpis ${name} w indeksie wydań ma inną treść (${byName.skrotTresci}) — zapis nigdy nie nadpisuje wydania (N21)`);
    }
    return { name, sha, existing: null };
  }

  /**
   * Dopisuje wydanie (i domyślnie ustawia je jako bieżące) jednym zapisem indeksu.
   * @param {Buffer} zip
   * @param {{validFrom: string, feedVersion?: string, liczby?: object, manifest?: object, bramka?: object, publishedAt?: string, extra?: object}} meta
   * @returns {{name: string, created: boolean, file: string}}
   */
  function add(zip, meta, { makeCurrent = true } = {}) {
    const { name, sha, existing } = check(zip, meta.validFrom);
    const idx = index();
    if (existing) {
      writeOnce(fileOf(existing), zip);
      if (makeCurrent && idx.aktualne !== existing.wersja) write({ ...idx, aktualne: existing.wersja });
      return { name: existing.wersja, created: false, file: fileOf(existing) };
    }
    const rel = `${RELEASES_SUBDIR}/${name}.zip`;
    const file = path.join(dir, rel);
    writeOnce(file, zip);
    const entry = {
      wersja: name,
      plik: rel,
      bajtow: zip.length,
      skrotTresci: sha,
      opublikowane: meta.publishedAt ?? new Date().toISOString(),
      liczby: meta.liczby ?? {},
      manifest: meta.manifest ?? {},
      bramka: meta.bramka ?? null,
      feed_version: meta.feedVersion ?? null,
      ...(meta.extra ?? {}),
    };
    write({ ...idx, _opis: idx._opis ?? INDEX_DESCRIPTION, wydania: [...idx.wydania, entry], aktualne: makeCurrent ? name : idx.aktualne });
    return { name, created: true, file };
  }

  /** Zmienia wskaźnik bieżącego wydania (np. powrót do poprzedniego) — wydanie musi istnieć. */
  function setCurrent(name) {
    const idx = index();
    const entry = entryOf(idx, name);
    if (!entry || !fs.existsSync(fileOf(entry))) throw new Error(`nie ma wydania ${name}`);
    write({ ...idx, aktualne: name });
  }

  /** Paczka wydania jako bufor. */
  const read = (name) => {
    const entry = entryOf(index(), name);
    return entry ? fs.readFileSync(fileOf(entry)) : null;
  };

  return { dir, indexFile, index, current, check, add, setCurrent, read };
}
