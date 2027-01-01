// Pobieracz systemu tablic — polecenie `pobieracz` (13.1).
//
// Jedyny proces, który odpytuje system tablic, i jedyny, który pisze do archiwum strumienia
// (zasada 9, sekcja 5, N20): pojazdy co `vehicles_interval_s`, komunikaty co
// `messages_interval_s`, raz na dobę o `daily_at` rejestry i odjazdy. Serwer czyta migawkę
// z dysku i sam źródła nie odpytuje. Pobieracz nie interpretuje danych ponad to, co potrzebne
// do listy adresów (warianty z listy linii, słupki z rejestru słupków) — nie importuje budowy,
// serwera, rejestrów ani bramki (test grafu importów).
//
// Rytm i obciążenie. Cykl trwa tyle, co odstęp strumienia (profil; `--interval` tylko rzadziej):
// na początku cyklu pojazdy, w połowie — jedno inne zapytanie: komunikaty, gdy minął ich
// odstęp, a inaczej jedno zapytanie dobowe. Zapytania idą więc sekwencyjnie, co najmniej pół
// odstępu strumienia od siebie, a źródło dostaje najwyżej dwa zapytania na cykl — także w czasie
// pobrania dobowego. To ~145 zapytań (typy dni, linie, słupki, 6 list wariantów, 27 ciągów
// słupków wariantów, odjazdy dziś ze 102 słupków, po jednym słupku na każdą z 7 kolejnych dób —
// liczby z archiwum 8.12.2026); część połówek cykli zajmują komunikaty (raz na ich odstęp),
// więc przy 8 s całość trwa ~22 min, przy 15 s na podglądzie ~50 min, i nie przerywa strumienia
// ani na jeden cykl.
// Pierwsza implementacja pytała o to samo co 6 h, czterema równoległymi zapytaniami, z drugiego
// procesu.
//
// Każda odpowiedź, także nieudana i każde ponowienie, trafia do archiwum, zanim cokolwiek z nią
// zrobimy: strumień (pojazdy, komunikaty) do pliku doby, zapytania dobowe do magazynu dokumentów.
// Migawka po każdej próbie pobrania pojazdów, atomowo: treść wyłącznie z udanego pobrania,
// nieudana próba zmienia tylko `attempt` — nigdy stara treść jako świeża (4.2, 11.1).
//
// Zatrzymanie sygnałem: bieżące zapytanie i jego zapis się kończą, ponowień już nie ma, blokada
// wraca, kod 0. Restart niczego nie traci (migawka z dysku, plan dobowy odtworzony ze spisu
// dokumentów doby) i nie dubluje (pobrane dziś adresy nie są pytane drugi raz).
import path from 'node:path';
import { acquireLock, LockError } from '../lib/atomic.mjs';
import { sha256 } from '../lib/hash.mjs';
import { Registry, processRegistry, writeState } from '../lib/metrics.mjs';
import { addDays, localParts, parseHms } from '../lib/time.mjs';
import { operatorDirs } from '../config.mjs';
import { archiveFor } from '../archive/raw.mjs';
import { SNAPSHOT_FILE, emptySnapshot, readSnapshot, writeSnapshot } from '../archive/snapshot.mjs';
import { useLastKnownAddress } from '../adapters/address.mjs';
import { CONTENT_TYPE, epasazerPaths, epasazerUrl, fetchEpasazer } from '../adapters/epasazer/fetch.mjs';
import { SOURCE, parseDeparturesDate, parseLines, parseStopPoints, parseVariants, sourceProfile } from '../adapters/epasazer/parse.mjs';

export const LOCK_FILE = `.blokada-${SOURCE}`;
export const STATE_FILE = path.join('stan', `pobieracz-${SOURCE}.json`);

/** Ostatni znany adres źródła; nazwa spoza `pobieracz-*`, bo te pliki czytają metryki. */
export const ADDRESS_FILE = path.join('stan', `adres-${SOURCE}.json`);

export const EXIT_USAGE = 2;
/** EX_TEMPFAIL: blokada zajęta przez żywego pisarza — drugi nie startuje. */
export const EXIT_LOCKED = 75;

// Zapytanie dobowe, które nie przeszło (każda runda to pełny zestaw ponowień z profilu), wraca
// na koniec kolejki; po trzech rundach odpuszczamy do następnej doby — brak typu dnia albo
// numerów kursów z jednej doby nie psuje niczego, a źródło nie dostaje pętli zapytań.
const DAILY_MAX_ROUNDS = 3;
// Typ dnia kolejnych dób pytamy na słupku z największą liczbą odjazdów dziś; gdy tam na daną
// dobę nic nie ma (słupek obsługiwany tylko w dni robocze), próbujemy dwóch następnych.
const PROBE_CANDIDATES = 3;
// Gdy dziś nie udało się pobrać listy linii albo słupków, plan bierze ostatnią udaną z tylu dób.
const PLAN_FALLBACK_DAYS = 7;

class UsageError extends Error {}
class StopRequested extends Error {}

/** Opcje polecenia (CONTRACTS §3). */
export function parseArgs(args) {
  const opts = { operators: [], interval: null, once: false };
  const value = (i, name) => {
    if (args[i] === undefined || String(args[i]).startsWith('--')) throw new UsageError(`Opcja ${name} wymaga wartości`);
    return args[i];
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--once') opts.once = true;
    else if (a === '--operator') opts.operators.push(value(++i, a));
    else if (a.startsWith('--operator=')) opts.operators.push(a.slice('--operator='.length));
    else if (a === '--interval') opts.interval = Number(value(++i, a));
    else if (a.startsWith('--interval=')) opts.interval = Number(a.slice('--interval='.length));
    else throw new UsageError(`Nieznana opcja: ${a} (dozwolone: --operator <slug>, --interval <s>, --once)`);
  }
  if (opts.interval !== null && !(Number.isFinite(opts.interval) && opts.interval > 0)) {
    throw new UsageError('--interval wymaga liczby sekund większej od zera');
  }
  return opts;
}

/** Przerwa przerywana sygnałem zatrzymania. */
export function sleepFor(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || !(ms > 0)) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Plan dobowy: kolejne adresy do pobrania, wyliczane ze spisu dokumentów doby — po restarcie
 * plan odtwarza się sam, a adres pobrany dziś z sukcesem nie jest pytany drugi raz. Nieudane
 * rundy też liczymy ze spisu: proces restartowany w kółko nie zaczyna ponowień od zera.
 */
function createDailyPlan({ profile, documents, paths, log }) {
  const src = sourceProfile(profile);
  const tz = profile.tz;
  const dailyAtSecs = parseHms(src.daily_at);
  const ahead = src.departures_days_ahead ?? 0;
  const attemptsPerRound = (src.http.retries ?? 0) + 1;
  const urlOf = (p) => epasazerUrl(profile, p);
  let day = null;
  let finished = null;
  let okToday = new Map(); // adres → skrót udanej odpowiedzi z tej doby
  let bodies = new Map(); // adres → odczytany JSON (do planu)
  let rounds = new Map(); // adres → nieudane rundy
  let counts = { ok: 0, failed: 0, gave_up: 0 };

  const dueDay = (t) => {
    const p = localParts(t, tz);
    return p.secOfDay >= dailyAtSecs ? p.date : null;
  };

  function startDay(d) {
    day = d;
    finished = null;
    bodies = new Map();
    rounds = new Map();
    counts = { ok: 0, failed: 0, gave_up: 0 };
    okToday = new Map();
    const failedAttempts = new Map();
    for (const r of documents.records(d).records) {
      if (r.zrodlo !== SOURCE) continue;
      const ok = r.sha && !r.blad && (r.status === undefined || r.status === null || r.status === 200);
      if (ok) okToday.set(r.url, r.sha);
      else failedAttempts.set(r.url, (failedAttempts.get(r.url) ?? 0) + 1);
    }
    for (const [url, n] of failedAttempts) {
      if (!okToday.has(url) && n >= attemptsPerRound) rounds.set(url, Math.floor(n / attemptsPerRound));
    }
  }

  const status = (url) => (okToday.has(url) ? 'ok' : (rounds.get(url) ?? 0) >= DAILY_MAX_ROUNDS ? 'gave_up' : 'pending');

  function readContent(sha) {
    try {
      return JSON.parse(documents.content(sha).toString('utf8'));
    } catch {
      return undefined;
    }
  }

  function bodyOf(url) {
    if (bodies.has(url)) return bodies.get(url);
    const sha = okToday.get(url);
    if (!sha) return undefined;
    const body = readContent(sha);
    bodies.set(url, body);
    return body;
  }

  /** Dzisiejsza odpowiedź, a gdy dziś odpuściliśmy — ostatnia udana z poprzednich dób. */
  function latestBody(url) {
    const today = bodyOf(url);
    if (today !== undefined || status(url) !== 'gave_up') return today;
    for (const d of documents.days().filter((x) => x < day).slice(-PLAN_FALLBACK_DAYS).reverse()) {
      const r = documents.records(d).records
        .filter((x) => x.url === url && x.sha && !x.blad && (x.status === undefined || x.status === null || x.status === 200))
        .at(-1);
      const body = r ? readContent(r.sha) : undefined;
      if (body !== undefined) {
        bodies.set(url, body);
        log.warn('plan dobowy na odpowiedzi z poprzedniej doby', { url, day: d });
        return body;
      }
    }
    return undefined;
  }

  // Najpierw adresy jeszcze nie pytane, potem ponowienia nieudanych — nieudany wraca na koniec
  // kolejki, więc chwilowa awaria źródła nie zjada wszystkich rund jednego adresu pod rząd.
  const plan = () => scan(false) ?? scan(true);

  function scan(retry) {
    const pending = (url) => status(url) === 'pending' && (retry || !rounds.has(url));
    const want = (p) => (pending(urlOf(p)) ? { path: p, url: urlOf(p) } : null);
    // 1. Rejestry bez zależności.
    for (const p of [paths.dayTypes(), paths.lines(), paths.stopPoints()]) {
      const w = want(p);
      if (w) return w;
    }
    // 2. Warianty każdej linii, 3. ciąg słupków każdego wariantu (krańce są tylko w nim, 4.2).
    const lines = parseLines(latestBody(urlOf(paths.lines())), profile);
    for (const l of lines) {
      const w = want(paths.variants(l.id));
      if (w) return w;
    }
    for (const l of lines) {
      for (const v of parseVariants(latestBody(urlOf(paths.variants(l.id))), profile)) {
        const w = want(paths.stopPointsByVariant(v.id));
        if (w) return w;
      }
    }
    // 4. Odjazdy doby ze wszystkich słupków — numery kursów przewoźnika.
    const stops = [...new Set(parseStopPoints(latestBody(urlOf(paths.stopPoints())), profile).map((s) => s.idRaw))].sort();
    for (const s of stops) {
      const w = want(paths.departuresDate(s, day));
      if (w) return w;
    }
    // 5. Typ dnia kolejnych dób (kalendarz przewoźnika, 8.3) — jeden słupek na dobę.
    const departuresToday = (s) => parseDeparturesDate(bodyOf(urlOf(paths.departuresDate(s, day))), profile).departures.length;
    const ranked = stops.map((s) => [s, departuresToday(s)]).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([s]) => s);
    for (let k = 1; k <= ahead; k++) {
      const date = addDays(day, k);
      for (const s of ranked.slice(0, PROBE_CANDIDATES)) {
        const p = paths.departuresDate(s, date);
        const st = status(urlOf(p));
        // Kandydat czekający na ponowienie blokuje następnych: pytamy dalej tylko wtedy, gdy na
        // tym słupku tej doby naprawdę nic nie ma albo odpuściliśmy.
        if (st === 'pending') {
          if (pending(urlOf(p))) return { path: p, url: urlOf(p) };
          break;
        }
        if (st === 'ok' && parseDeparturesDate(bodyOf(urlOf(p)), profile).dayTypes.length) break;
      }
    }
    return null;
  }

  return {
    /** Następne zapytanie dobowe albo `null` (nie pora, albo plan doby wykonany). */
    next(t) {
      const d = dueDay(t);
      if (d === null) return null;
      if (d !== day) startDay(d);
      if (finished === d) return null;
      const item = plan();
      if (!item) {
        finished = d;
        log.info('pobranie dobowe zakończone', { day: d, ...counts });
      }
      return item;
    },
    record(item, result) {
      if (result?.ok) {
        okToday.set(item.url, sha256(result.raw));
        bodies.set(item.url, result.body);
        counts.ok++;
      } else {
        const n = (rounds.get(item.url) ?? 0) + 1;
        rounds.set(item.url, n);
        counts.failed++;
        if (n >= DAILY_MAX_ROUNDS) {
          counts.gave_up++;
          log.warn('zapytanie dobowe odłożone do następnej doby', { url: item.url, error: result?.error ?? null });
        }
      }
    },
    summary: () => ({ day, finished: day !== null && finished === day, ...counts }),
  };
}

/**
 * Pobieracz jednego przewoźnika. `fetchImpl`, `now` i `sleep` są wstrzykiwane w testach
 * (lokalny serwer HTTP, zegar umowny); w działaniu — `fetch`, zegar systemowy i `setTimeout`.
 */
export function createStreamFetcher({ profile, brand, rawDir, log, intervalS = null, fetchImpl, now = () => Date.now(), sleep = sleepFor }) {
  const src = sourceProfile(profile);
  const slug = profile.slug;
  const tz = profile.tz;
  const paths = epasazerPaths(profile);
  const intervalMs = Math.round((intervalS ?? src.vehicles_interval_s) * 1000);
  const messagesMs = Math.max(src.messages_interval_s * 1000, intervalMs);
  const { documents, stream } = archiveFor(rawDir, profile);
  const lockFile = path.join(rawDir, LOCK_FILE);
  const snapshotFile = path.join(rawDir, SNAPSHOT_FILE);
  const stateFile = path.join(rawDir, STATE_FILE);
  // Blokadę odświeżamy przy każdej próbie i w każdym cyklu; za martwą uchodzi (gdy pisarz jest
  // na innym hoście) dopiero po czterech najdłuższych możliwych przerwach.
  const staleMs = Math.max(60000, 4 * (intervalMs + src.http.timeout_ms + src.http.backoff_ms * src.http.retries));

  // W pliku stanu z metryk tylko liczniki zapytań. Rozmiar archiwum i wiek ostatniego zapisu
  // serwer liczy sam z dysku przy każdym odczycie metryk — miernik wieku zapisany przez
  // pobieracza zamarłby razem z nim i alarm „archiwum surowe stoi” nigdy by nie zadziałał.
  // Te same liczby zostają w pliku stanu jako pola opisowe (`archive`).
  const registry = new Registry();
  const requests = registry.counter('gtfs_source_requests_total', 'Zapytania pobieraczy do źródeł: ok, error, timeout');
  const labels = { operator: slug, source: SOURCE };

  let lock = null;
  let stopSignal = null;
  let currentDay = null;
  const startedMs = now();
  const loaded = readSnapshot(snapshotFile);
  const snapshot = loaded && loaded.operator === slug ? loaded : emptySnapshot(slug);
  const lastOk = { vehicles: snapshot.vehicles?.t_ms ?? null, messages: snapshot.messages?.t_ms ?? null, daily: null };
  const lastAttempt = { vehicles: snapshot.attempt ?? null, messages: snapshot.messages_attempt ?? null, daily: null };
  const archive = { bytes: 0, lastWriteMs: null };
  const failing = { vehicles: false, messages: false };
  const daily = createDailyPlan({ profile, documents, paths, log });

  const attemptInfo = (a) => ({ t_ms: a.tMs, result: a.kind, status: a.status, error: a.error });

  function noteAttempt(a) {
    lock?.touch();
    requests.inc({ ...labels, result: a.kind });
  }

  /** Strumień: pojazdy i komunikaty — zapis do pliku doby, potem migawka. */
  const onStreamAttempt = (kind) => (a) => {
    noteAttempt(a);
    const rec = stream.append({
      source: SOURCE, path: a.path, url: a.url, status: a.status,
      body: a.ok ? a.body : undefined, error: a.ok ? null : a.error,
      durationMs: a.durationMs, tMs: a.tMs, head: a.head,
    });
    archive.bytes += Buffer.byteLength(JSON.stringify(rec)) + 1;
    archive.lastWriteMs = a.tMs;
    lastAttempt[kind] = attemptInfo(a);
    const content = a.ok ? { t_ms: a.tMs, sha: rec.sha ?? rec.bezZmian, body: a.body } : null;
    if (kind === 'vehicles') {
      snapshot.attempt = attemptInfo(a);
      if (content) {
        snapshot.vehicles = content;
        snapshot.last_ok_ms = a.tMs;
      }
    } else {
      snapshot.messages_attempt = attemptInfo(a);
      if (content) snapshot.messages = content;
    }
    if (a.ok) lastOk[kind] = a.tMs;
    writeSnapshot(snapshotFile, snapshot);
  };

  /** Zapytania dobowe: magazyn dokumentów, pełny adres, także odpowiedź nieudana. */
  function onDocumentAttempt(a) {
    noteAttempt(a);
    documents.put({
      source: SOURCE, url: a.url, params: { path: a.path }, type: CONTENT_TYPE, status: a.status,
      body: a.raw, error: a.ok ? null : a.error, headers: a.headers, durationMs: a.durationMs, tMs: a.tMs,
    });
    lastAttempt.daily = attemptInfo(a);
    if (a.ok) lastOk.daily = a.tMs;
  }

  // Ponowienie nie startuje po sygnale zatrzymania — bieżąca próba jest już w archiwum.
  async function retrySleep(ms) {
    if (stopSignal?.aborted) throw new StopRequested();
    await sleep(ms, stopSignal);
    if (stopSignal?.aborted) throw new StopRequested();
  }

  const get = (p, opts) => fetchEpasazer(profile, brand, p, { ...opts, fetchImpl, sleep: retrySleep, now });

  function transition(kind, r) {
    if (!r) return;
    if (!r.ok && !failing[kind]) {
      failing[kind] = true;
      log.warn('źródło nie odpowiada', { what: kind, result: r.kind, status: r.status, error: r.error });
    } else if (r.ok && failing[kind]) {
      failing[kind] = false;
      log.info('źródło znów odpowiada', { what: kind });
    }
  }

  async function pollVehicles() {
    const r = await get(paths.vehicles(), { expect: 'array', onAttempt: onStreamAttempt('vehicles') });
    transition('vehicles', r);
    return r;
  }

  async function pollMessages() {
    const r = await get(paths.messages(), { onAttempt: onStreamAttempt('messages') });
    transition('messages', r);
    return r;
  }

  function refreshArchiveStats() {
    try {
      const s = stream.stats();
      archive.bytes = s.bytes;
      if (s.lastWriteMs !== null && (archive.lastWriteMs === null || s.lastWriteMs > archive.lastWriteMs)) archive.lastWriteMs = s.lastWriteMs;
    } catch (e) {
      log.error('archive_stats', e);
    }
  }

  /** Zmiana doby: zamknięte doby strumienia idą do `.jsonl.gz` (liczba plików ta sama, NF8). */
  function rollDay(t) {
    const today = localParts(t, tz).date;
    if (today === currentDay) return;
    currentDay = today;
    try {
      const n = stream.closeDays(today);
      if (n) log.info('spakowane zamknięte doby strumienia', { days: n, before: today });
    } catch (e) {
      log.error('close_days', e);
    }
    refreshArchiveStats();
  }

  function writeStateFile() {
    // Błędy przetwarzania tego przewoźnika (`gtfs_errors_total`, komponent `…/<slug>`), żeby dwa
    // pliki stanu jednego procesu nie dawały serwerowi tych samych serii.
    const own = processRegistry.toFamilies()
      .map((f) => ({ ...f, samples: f.samples.filter((s) => String(s.labels?.component ?? '').split('/').includes(slug)) }))
      .filter((f) => f.samples.length);
    try {
      writeState(stateFile, {
        families: [...registry.toFamilies(), ...own],
        operator: slug,
        source: SOURCE,
        pid: process.pid,
        started_ms: startedMs,
        interval_s: intervalMs / 1000,
        // Czas ostatniego udanego pobrania każdego rodzaju — serwer liczy z niego wiek (13.5).
        last_ok_ms: { ...lastOk },
        last_attempt: { ...lastAttempt },
        archive: { bytes: archive.bytes, last_write_ms: archive.lastWriteMs },
        daily: daily.summary(),
      });
    } catch (e) {
      log.error('state_write', e);
    }
  }

  return {
    intervalMs,
    files: { lock: lockFile, snapshot: snapshotFile, state: stateFile },

    /** Zapas na czas awarii DNS; zwraca funkcję, która go wyłącza. */
    useLastKnownAddress: () => useLastKnownAddress({ url: src.base_url, file: path.join(rawDir, ADDRESS_FILE), log }),

    /** Blokada jednego pisarza; `LockError`, gdy żywy pisarz już ją ma. */
    acquire() {
      lock = acquireLock(lockFile, { what: `pobieracz ${SOURCE} ${slug}`, staleMs });
      return lock;
    },

    release() {
      lock?.release();
      lock = null;
    },

    /**
     * Pętla pobierania do sygnału (`signal`) albo po `maxCycles` cyklach (testy). `once` — jedno
     * pobranie pojazdów i komunikatów, bez zadań dobowych; kod 1, gdy pojazdów nie udało się pobrać.
     */
    async run({ signal = null, once = false, maxCycles = Infinity } = {}) {
      stopSignal = signal;
      rollDay(now());
      if (once) {
        let r = null;
        try {
          r = await pollVehicles();
          await pollMessages();
        } catch (e) {
          if (!(e instanceof StopRequested)) log.error('cycle', e);
        }
        writeStateFile();
        return r?.ok ? 0 : 1;
      }
      log.info('pobieracz startuje', { interval_s: intervalMs / 1000, messages_interval_s: messagesMs / 1000, daily_at: src.daily_at });
      let nextCycle = now();
      let nextMessages = now();
      for (let i = 0; i < maxCycles && !signal?.aborted; i++) {
        await sleep(nextCycle - now(), signal);
        if (signal?.aborted) break;
        const t0 = now();
        let stop = false;
        try {
          lock?.touch();
          rollDay(t0);
          await pollVehicles();
          await sleep(t0 + intervalMs / 2 - now(), signal);
          if (signal?.aborted) {
            stop = true;
          } else {
            const t1 = now();
            rollDay(t1);
            if (t1 >= nextMessages) {
              nextMessages = t1 + messagesMs;
              await pollMessages();
            } else {
              const item = daily.next(t1);
              if (item) daily.record(item, await get(item.path, { onAttempt: onDocumentAttempt }));
            }
          }
        } catch (e) {
          if (e instanceof StopRequested) stop = true;
          else log.error('cycle', e);
        }
        writeStateFile();
        if (stop) break;
        nextCycle = Math.max(nextCycle + intervalMs, now());
      }
      writeStateFile();
      const counts = registry.toFamilies().find((f) => f.name === 'gtfs_source_requests_total')?.samples ?? [];
      log.info('pobieracz zatrzymany', { requests: Object.fromEntries(counts.map((s) => [s.labels.result, s.value])) });
      return 0;
    },
  };
}

/** `pobieracz [--operator <slug>] [--interval <s>] [--once]` */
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
  const fetchers = [];
  try {
    if (!slugs.length) throw new UsageError(`Żaden przewoźnik instancji nie ma źródła ${SOURCE}`);
    for (const slug of slugs) {
      const profile = cfg.operators.get(slug);
      if (!profile) throw new UsageError(`Przewoźnika ${slug} nie ma w instancji`);
      if (!profile.sources?.[SOURCE]) throw new UsageError(`Profil ${slug} nie ma źródła ${SOURCE}`);
      const min = profile.sources[SOURCE].vehicles_interval_s;
      if (opts.interval !== null && opts.interval < min) {
        throw new UsageError(`--interval ${opts.interval} s jest częstszy niż odstęp z profilu ${slug} (${min} s) — wolno tylko rzadziej`);
      }
      fetchers.push(createStreamFetcher({ profile, brand: cfg.brand, rawDir: operatorDirs(cfg, slug).raw, log: log.child(slug), intervalS: opts.interval }));
    }
  } catch (e) {
    if (e instanceof UsageError) {
      log.error('usage', e);
      return EXIT_USAGE;
    }
    throw e;
  }

  // Blokady przed pierwszym zapytaniem: drugi pisarz nie startuje i niczego nie zapisuje.
  const held = [];
  try {
    for (const f of fetchers) {
      f.acquire();
      held.push(f);
    }
  } catch (e) {
    for (const f of held) f.release();
    if (e instanceof LockError) {
      log.error('lock', e);
      return EXIT_LOCKED;
    }
    throw e;
  }

  const restoreLookup = fetchers.map((f) => f.useLastKnownAddress());
  const stop = new AbortController();
  const onSignal = (sig) => {
    if (stop.signal.aborted) return;
    log.info('sygnał zatrzymania — kończę bieżący zapis', { signal: sig });
    stop.abort();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  try {
    const results = await Promise.allSettled(fetchers.map((f) => f.run({ signal: stop.signal, once: opts.once }).catch((e) => {
      stop.abort();
      throw e;
    })));
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    return results.map((r) => r.value).find((c) => c !== 0) ?? 0;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    for (const restore of restoreLookup.reverse()) restore();
    for (const f of fetchers) f.release();
  }
}
