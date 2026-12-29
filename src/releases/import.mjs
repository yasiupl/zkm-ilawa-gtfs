// Przejęcie wydań pierwszej implementacji do archiwum wydań (SPEC 13.2) — przed pierwszą budową,
// inaczej próg regresji nie ma bazy i pierwsza budowa opublikowałaby cokolwiek (10.3).
//
// `ztm wydania-import --operator <slug> --from <katalog z releases.json>`
//
// Zasady:
// - wpisy przejmujemy w kolejności i kształcie źródła, bez poprawiania; pliki kopiujemy bez
//   nadpisywania (N21) — istniejący plik z inną treścią zatrzymuje import przed zapisem indeksu;
// - wpis niezgodny z plikiem (skrót albo rozmiar wpisu nie odpowiada plikowi — w pierwszej
//   implementacji późniejsza budowa nadpisała plik `2026-09-01-62b38ce967`) przejmujemy
//   z adnotacją, nie poprawiamy;
// - drugi import tego samego źródła niczego nie dubluje;
// - `aktualne` przejmujemy tylko wtedy, gdy archiwum nie ma jeszcze bieżącego wydania;
// - indeks zapisujemy raz, atomowo, po skopiowaniu wszystkich plików.
import fs from 'node:fs';
import path from 'node:path';
import { sha256 } from '../lib/hash.mjs';
import { readJson, writeFileAtomic } from '../lib/atomic.mjs';
import { operatorDirs } from '../config.mjs';
import { openReleases, writeOnce, ReleaseConflictError, INDEX_FILE, INDEX_DESCRIPTION, RELEASES_SUBDIR } from './store.mjs';

export const EXIT_USAGE = 2;
export const EXIT_CONFLICT = 3;

class UsageError extends Error {}

export function parseArgs(args) {
  const opts = { operator: null, from: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`Opcja ${a} wymaga wartości`);
      return v;
    };
    if (a === '--operator') opts.operator = value();
    else if (a === '--from') opts.from = value();
    else throw new UsageError(`Nieznana opcja: ${a} (dozwolone: --operator <slug>, --from <katalog z releases.json>)`);
  }
  if (!opts.from) throw new UsageError('Brak --from <katalog z releases.json>');
  return opts;
}

/** Ten sam wpis źródła = ta sama nazwa, treść i chwila publikacji. */
const sameEntry = (a, b) => a.wersja === b.wersja && a.skrotTresci === b.skrotTresci && a.opublikowane === b.opublikowane;

/**
 * @param {{from: string, to: string, now?: () => number}} p  `from` — katalog źródłowy, `to` — `<releases>/<slug>`
 * @returns {{imported: number, skipped: number, files_copied: number, mismatched: string[], current: string|null, entries: object[]}}
 */
export function importReleases({ from, to, now = () => Date.now() }) {
  const sourceIndex = readJson(path.join(from, INDEX_FILE), null);
  if (!sourceIndex || !Array.isArray(sourceIndex.wydania)) throw new UsageError(`${path.join(from, INDEX_FILE)}: brak indeksu wydań w dotychczasowym kształcie`);
  const store = openReleases(to);
  const idx = store.index();
  const importedAt = new Date(now()).toISOString();
  const added = [];
  const mismatched = [];
  let skipped = 0;
  let copied = 0;

  // Najpierw wszystkie pliki: konflikt zatrzymuje import, zanim indeks się zmieni.
  const plan = [];
  for (const entry of sourceIndex.wydania) {
    if (idx.wydania.some((w) => sameEntry(w, entry))) {
      skipped++;
      continue;
    }
    const src = path.join(from, entry.plik);
    let data = null;
    try {
      data = fs.readFileSync(src);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const fileSha = data ? sha256(data) : null;
    const matches = !!data && fileSha === entry.skrotTresci && data.length === entry.bajtow;
    if (!matches) mismatched.push(entry.wersja);
    plan.push({ entry, data, fileSha, matches });
  }
  for (const p of plan) {
    if (!p.data) continue;
    // Plik ląduje pod tą samą ścieżką względną co w źródle (`releases/<nazwa>.zip`).
    const rel = p.entry.plik.startsWith(`${RELEASES_SUBDIR}/`) ? p.entry.plik : `${RELEASES_SUBDIR}/${path.basename(p.entry.plik)}`;
    p.rel = rel;
    if (writeOnce(path.join(to, rel), p.data)) copied++;
  }
  for (const p of plan) {
    added.push({
      ...p.entry,
      plik: p.rel ?? p.entry.plik,
      przejete: {
        z: 'archiwum wydań pierwszej implementacji',
        kiedy: importedAt,
        plik_skrot: p.fileSha,
        plik_bajtow: p.data ? p.data.length : null,
        zgodny_z_plikiem: p.matches,
        ...(p.matches ? {} : {
          uwaga: p.data
            ? 'wpis niezgodny z plikiem: skrót albo rozmiar wpisu nie odpowiada plikowi (plik nadpisany później inną treścią) — przejęty bez poprawiania'
            : 'brak pliku wydania w źródle — wpis przejęty bez pliku',
        }),
      },
    });
  }
  const current = idx.aktualne ?? sourceIndex.aktualne ?? null;
  if (added.length || current !== idx.aktualne) {
    const next = {
      _opis: idx._opis ?? INDEX_DESCRIPTION,
      aktualne: current,
      wydan: 0,
      wydania: [...idx.wydania, ...added],
    };
    writeFileAtomic(path.join(to, INDEX_FILE), `${JSON.stringify({ ...next, wydan: next.wydania.length }, null, 1)}\n`);
  }
  return { imported: added.length, skipped, files_copied: copied, mismatched, current, entries: added.map((e) => e.wersja) };
}

/** `ztm wydania-import --operator <slug> --from <katalog>` */
export async function main(args, { cfg, log }) {
  let opts;
  try {
    opts = parseArgs(args);
  } catch (e) {
    if (e instanceof UsageError) {
      log.error('usage', e);
      return EXIT_USAGE;
    }
    throw e;
  }
  const slug = opts.operator ?? cfg.instance.default_operator;
  if (!cfg.operators.has(slug)) {
    log.error('usage', new Error(`Przewoźnika ${slug} nie ma w instancji`));
    return EXIT_USAGE;
  }
  const to = operatorDirs(cfg, slug).releases;
  try {
    const r = importReleases({ from: path.resolve(opts.from), to });
    log.info('wydania przejęte', { operator: slug, ...r });
    process.stdout.write(`${JSON.stringify({ operator: slug, ...r }, null, 2)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      log.error('usage', e);
      return EXIT_USAGE;
    }
    if (e instanceof ReleaseConflictError) {
      log.error('release-conflict', e);
      return EXIT_CONFLICT;
    }
    throw e;
  }
}
