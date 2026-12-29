// Pobieracz stron Rozkładu7xp (4.2, zadanie nocne; polecenie `pobierz-rozklad`).
//
// Lista stron jest **pełna i wyliczona z wykazów**, nie z potrzeb algorytmu składania: wykaz
// słupków źródła, wzorce tras i rejestr wariantów (krańce są tylko w nim). Pierwsza implementacja
// pytała o strony, których akurat szukał algorytm, więc budowa z archiwum nie miała stron, o które
// nie zapytano. Dla każdego słupka i typu dnia pobieramy całą dobę odjazdów (`rozQR`, po sześć na
// stronę, okno przesuwane po ostatniej godzinie), a dla każdej pary słupek–linia — rozkład
// przystankowy (`r7xp`).
//
// Zapytania idą po kolei, z odstępem z profilu, z limitem czasu i ponowieniami; każda próba —
// także nieudana — trafia do archiwum, zanim cokolwiek z nią zrobimy. Jeden błąd nie przerywa
// pobierania: strona, która nie przyszła, jest w spisie jako nieudana i w podsumowaniu.
//
// Pobieracz nie importuje budowy, serwera, rejestrów ani bramki (13.1): rejestr wariantów dostaje
// od wywołującego, a polecenie czyta sam plik `lines.json` — awaria kodu rejestrów nie zatrzymuje
// archiwum.
import fs from 'node:fs';
import path from 'node:path';
import { acquireLock, LockError } from '../lib/atomic.mjs';
import { operatorDirs } from '../config.mjs';
import { archiveFor } from '../archive/raw.mjs';
import { SOURCE, CONTENT_TYPE, pages as pageList, fetchPage } from '../adapters/rozklad7xp/fetch.mjs';
import { stopsLatLng, linie, rozQR, sourceOf } from '../adapters/rozklad7xp/parse.mjs';

export const LOCK_FILE = `.blokada-${SOURCE}`;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
/** EX_TEMPFAIL: blokada zajęta przez żywego pisarza — drugi nie startuje. */
export const EXIT_LOCKED = 75;

const DAY_MIN = 24 * 60;
// Bezpiecznik obchodu doby jednego słupka: strona, która mimo przesuwania okna zwracałaby wciąż
// to samo, nie zapętli pobierania (doba ma najwyżej 1440 minut, a strona pokazuje sześć odjazdów).
const MAX_WALK_PAGES = 400;

class UsageError extends Error {}

const byCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opcje polecenia (CONTRACTS §3): `--operator <slug>`, `--max-pages <n>`. */
export function parseArgs(args) {
  const opts = { operators: [], maxPages: Infinity };
  const value = (i, name) => {
    if (args[i] === undefined || String(args[i]).startsWith('--')) throw new UsageError(`Opcja ${name} wymaga wartości`);
    return args[i];
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--operator') opts.operators.push(value(++i, a));
    else if (a.startsWith('--operator=')) opts.operators.push(a.slice('--operator='.length));
    else if (a === '--max-pages') opts.maxPages = Number(value(++i, a));
    else if (a.startsWith('--max-pages=')) opts.maxPages = Number(a.slice('--max-pages='.length));
    else throw new UsageError(`Nieznana opcja: ${a} (dozwolone: --operator <slug>, --max-pages <n>)`);
  }
  if (!(opts.maxPages === Infinity || (Number.isInteger(opts.maxPages) && opts.maxPages > 0))) {
    throw new UsageError('--max-pages wymaga liczby całkowitej większej od zera');
  }
  return opts;
}

/** Warianty z rejestru: przyjmujemy wczytane rejestry (`variants: Map`) albo surowy `lines.json`. */
function variantsOf(registers) {
  const v = registers?.variants;
  if (v instanceof Map) return [...v.values()];
  return Array.isArray(v) ? v : [];
}

/**
 * Pobiera pełną listę stron doby do archiwum.
 *
 * @param {object} p
 * @param {{documents: {put: Function}}} [p.archive] archiwum surowe przewoźnika (domyślnie z `rawDir`)
 * @param {object} p.profile  profil przewoźnika
 * @param {object} p.brand    wydawca — kontakt do `User-Agent`
 * @param {object} [p.registers] rejestry albo `lines.json` — warianty z ciągami słupków
 * @param {object} p.log
 * @param {string} [p.rawDir] katalog `<raw>/<slug>` — blokada jednego pisarza `.blokada-rozklad7xp`
 * @param {number} [p.maxPages] najwyżej tyle stron (polecenie `--max-pages`)
 * @returns {Promise<{pages: number, ok: number, failed: number, attempts: number, stops: number,
 *   pairs: number, walks: number, failures: {url, status, error}[], truncated: boolean}>}
 */
export async function fetchPages({ archive = null, profile, brand, registers = null, log, rawDir = null, maxPages = Infinity, fetchImpl, sleep = sleepMs, now = () => Date.now() }) {
  const src = sourceOf(profile);
  const lpDays = Object.entries(src.lp_day ?? {}).sort(([, a], [, b]) => a - b);
  if (!lpDays.length) throw new Error(`Profil ${profile.slug}: źródło ${SOURCE} bez numerów typów dni (lp_day)`);
  const store = (archive ?? (rawDir ? archiveFor(rawDir, profile) : null))?.documents;
  if (!store) throw new Error('fetchPages: brak archiwum (archive albo rawDir)');
  // Blokada leży w `<raw>/<slug>` (CONTRACTS §4); zadanie nocne podaje samo archiwum, więc
  // katalog bierzemy z magazynu stron (`<raw>/<slug>/surowe-rozklad`), gdy nie podano go wprost.
  const lockDir = rawDir ?? (typeof store.dir === 'string' ? path.dirname(store.dir) : null);
  const lock = lockDir
    ? acquireLock(path.join(lockDir, LOCK_FILE), { what: `pobieracz ${SOURCE} ${profile.slug}`, staleMs: Math.max(60000, 4 * (src.http.timeout_ms + src.http.backoff_ms * (src.http.retries + 1) + src.interval_ms)) })
    : null;
  if (!lock) log.warn?.('pobieracz rozkładu bez blokady jednego pisarza — wywołujący nie podał katalogu archiwum');

  const urls = pageList(profile);
  const stats = { pages: 0, ok: 0, failed: 0, attempts: 0, stops: 0, pairs: 0, walks: 0, failures: [], truncated: false };
  let lastRequest = null;

  /** Jedna strona: odstęp z profilu, próby do archiwum, wynik `{ok, text}`; `null` po limicie stron. */
  async function get(page) {
    if (stats.pages >= maxPages) {
      stats.truncated = true;
      return null;
    }
    if (lastRequest !== null) await sleep(Math.max(0, lastRequest + src.interval_ms - now()));
    stats.pages++;
    const res = await fetchPage(profile, brand, page.url, {
      fetchImpl,
      sleep,
      now,
      onAttempt: (a) => {
        stats.attempts++;
        lock?.touch();
        store.put({ source: SOURCE, url: page.url, params: page.params, type: CONTENT_TYPE, status: a.status, body: a.body, error: a.ok ? null : a.error, headers: a.headers, durationMs: a.durationMs, tMs: a.tMs });
      },
    });
    lastRequest = now();
    if (res.ok) {
      stats.ok++;
      return { ok: true, text: res.body.toString('utf8') };
    }
    stats.failed++;
    stats.failures.push({ url: page.url, status: res.status, error: res.error });
    log.warn?.('strona nie przyszła', { url: page.url, status: res.status, error: res.error });
    return { ok: false, text: null };
  }

  try {
    // 1. Wykazy źródła: słupki z liniami i wzorce tras.
    const sll = await get(urls.stops());
    const pat = await get(urls.patterns());
    const stopsList = sll?.ok ? stopsLatLng(sll.text) : { stops: [], problems: [] };
    const patternList = pat?.ok ? linie(pat.text) : { patterns: [], problems: [] };
    for (const p of [...stopsList.problems, ...patternList.problems]) if (p.severity === 'error') log.warn?.(p.message, p.data);

    // 2. Pełna lista: słupki i pary słupek–linia z wykazu, wzorców i rejestru wariantów.
    const stops = new Set();
    const pairs = new Set();
    for (const s of stopsList.stops) {
      stops.add(s.id);
      for (const line of s.lines) pairs.add(`${s.id}|${line}`);
    }
    for (const pt of patternList.patterns) for (const s of pt.stops) {
      stops.add(s.id);
      pairs.add(`${s.id}|${pt.line}`);
    }
    for (const v of variantsOf(registers)) for (const s of v.stops ?? []) {
      stops.add(s);
      pairs.add(`${s}|${v.line}`);
    }
    const stopIds = [...stops].sort(byCodeUnits);
    const pairList = [...pairs].sort(byCodeUnits).map((k) => k.split('|'));
    stats.stops = stopIds.length;
    stats.pairs = pairList.length;
    log.info?.('lista stron', { stops: stopIds.length, pairs: pairList.length, day_types: lpDays.length });

    // 3. Rozkłady przystankowe: każda para słupek–linia (strony krańców też — mają godziny przyjazdu).
    for (const [stopId, line] of pairList) {
      if ((await get(urls.timetable(stopId, line))) === null) break;
    }

    // 4. Odjazdy: cała doba każdego słupka w każdym typie dnia. Okno przesuwamy na ostatnią
    // godzinę strony (na niej mogą czekać kolejne odjazdy tej samej minuty), a gdy strona nie
    // wniosła nic nowego — minutę dalej; pusta strona kończy dobę.
    walks: for (const stopId of stopIds) {
      for (const [, lpDay] of lpDays) {
        stats.walks++;
        const seen = new Set();
        let minute = 0;
        for (let n = 0; minute < DAY_MIN && n < MAX_WALK_PAGES; n++) {
          const res = await get(urls.departures(stopId, lpDay, minute));
          if (res === null) break walks;
          if (!res.ok) break; // bez tej strony nie wiadomo, gdzie przesunąć okno — reszta doby w raporcie
          const listed = rozQR(res.text, profile).listed;
          if (!listed.length) break;
          const fresh = listed.filter((d) => !seen.has(`${d.line}|${d.clock}|${d.letters.join('')}|${d.direction}`));
          for (const d of fresh) seen.add(`${d.line}|${d.clock}|${d.letters.join('')}|${d.direction}`);
          const minutes = listed.map((d) => Number(d.clock.slice(0, 2)) * 60 + Number(d.clock.slice(3, 5)));
          const last = Math.max(...minutes);
          const next = fresh.length && last > minute ? last : last + 1;
          // Okno tylko do przodu: strona z samymi godzinami sprzed okna (np. odjazdy po północy
          // podane za ostatnim kursem doby) kończy obchód zamiast zawracać go na początek doby.
          if (next <= minute) break;
          minute = next;
        }
      }
    }
  } finally {
    lock?.release();
  }
  log.info?.('pobieranie stron zakończone', { pages: stats.pages, ok: stats.ok, failed: stats.failed, attempts: stats.attempts, truncated: stats.truncated });
  return stats;
}

/** Warianty z pliku rejestru — bez kodu rejestrów (pobieracz go nie importuje); brak pliku nie zatrzymuje pobierania. */
export function readVariantsFile(registersDir, log) {
  const file = path.join(registersDir ?? '', 'lines.json');
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { variants: Array.isArray(json.variants) ? json.variants.map((v) => ({ line: String(v.line), stops: (v.stops ?? []).map(String) })) : [] };
  } catch (e) {
    log.error('registers', e, { file });
    return { variants: [] };
  }
}

/** `ztm pobierz-rozklad [--operator <slug>] [--max-pages <n>]` */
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
  const slugs = opts.operators.length ? opts.operators : [...cfg.operators.keys()].filter((s) => cfg.operators.get(s).sources?.[SOURCE]);
  if (!slugs.length) {
    log.error('usage', new Error(`Żaden przewoźnik instancji nie ma źródła ${SOURCE}`));
    return EXIT_USAGE;
  }
  let code = 0;
  for (const slug of slugs) {
    const profile = cfg.operators.get(slug);
    if (!profile?.sources?.[SOURCE]) {
      log.error('usage', new Error(`Przewoźnika ${slug} nie ma w instancji albo nie ma źródła ${SOURCE}`));
      return EXIT_USAGE;
    }
    const plog = log.child ? log.child(slug) : log;
    const rawDir = operatorDirs(cfg, slug).raw;
    try {
      const r = await fetchPages({ profile, brand: cfg.brand, registers: readVariantsFile(profile.registersDir, plog), log: plog, rawDir, maxPages: opts.maxPages });
      if (r.failed) code = Math.max(code, EXIT_FAILED);
    } catch (e) {
      if (e instanceof LockError) {
        plog.error('lock', e);
        return EXIT_LOCKED;
      }
      throw e;
    }
  }
  return code;
}
