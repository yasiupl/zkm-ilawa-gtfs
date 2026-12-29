// Podążanie za archiwum dotychczasowego pobieracza — adapter zgodności na równoległy przebieg
// (SPEC 13.1): w całej infrastrukturze system tablic ma jednego pytającego, więc nowa instancja
// nie uruchamia wtedy własnego pobieracza, tylko czyta ogon bieżącej doby z archiwum
// strumienia, które pisze dotychczasowy pobieracz, i z niego składa migawkę dla serwera.
//
// Nie łączy się z siecią i nie pisze do cudzego archiwum (montowanego tylko do odczytu).
// Pisze wyłącznie migawkę w klasie A nowej instancji — pod tą samą blokadą co pobieracz,
// więc oba nie mogą działać jednocześnie.
import fs from 'node:fs';
import path from 'node:path';
import { operatorDirs } from '../config.mjs';
import { acquireLock } from '../lib/atomic.mjs';
import { sha256 } from '../lib/hash.mjs';
import { writeState } from '../lib/metrics.mjs';
import { forbidNetwork } from '../lib/nonet.mjs';
import { localParts } from '../lib/time.mjs';
import { openStreamStore, legacyError } from '../archive/raw.mjs';
import { emptySnapshot, readSnapshot, writeSnapshot, SNAPSHOT_FILE } from '../archive/snapshot.mjs';

/**
 * Stan podążania za plikiem bieżącej doby: przesunięcie w pliku i ostatnia treść każdej ścieżki
 * (do rozwijania `bezZmian`). `kindOf(sciezka)` → 'vehicles' | 'messages' | null.
 * Stary format odsyła `bezZmian` do treści z poprzedniej doby — wtedy raz czytamy poprzednią dobę.
 */
export function createFollower({ dir, tz, kindOf, operator = 'nieznany', aliases = {} }) {
  const store = openStreamStore(dir, { tz, operator, aliases });
  let day = null;
  let offset = 0;
  let rest = '';
  let previousLoaded = null; // doba, dla której wczytano już treści z poprzedniej
  const last = new Map(); // ścieżka → {sha, body}

  /** Czyta nowe wiersze; zwraca zdarzenia `{kind, tMs, ok, body, sha, error}` w kolejności zapisu. */
  async function poll(nowMs) {
    const today = localParts(nowMs, tz).date;
    const events = [];
    if (day !== today) {
      // Nowa doba: dokończ poprzedni plik (mógł dostać ostatnie wiersze po naszym odczycie).
      if (day) events.push(...(await readNew(day)));
      day = today;
      offset = 0;
      rest = '';
    }
    events.push(...(await readNew(day)));
    return events;
  }

  async function resolveFromPrevious(d, sciezka, sha) {
    if (previousLoaded !== d) {
      previousLoaded = d;
      for (const [p, v] of await store.lastContents(store.prevDayOf(d))) if (!last.has(p)) last.set(p, v);
    }
    const hit = last.get(sciezka);
    return hit && hit.sha === sha ? hit : null;
  }

  async function readNew(d) {
    const file = path.join(dir, `${d}.jsonl`);
    let fd;
    try {
      fd = fs.openSync(file, 'r');
    } catch {
      return [];
    }
    let text;
    try {
      const size = fs.fstatSync(fd).size;
      if (size < offset) { offset = 0; rest = ''; } // plik zastąpiony — czytamy od nowa
      if (size === offset) return [];
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      offset = size;
      text = rest + buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split('\n');
    rest = lines.pop(); // niedokończony wiersz czeka na kolejny odczyt
    const out = [];
    for (const line of lines) {
      if (!line) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      const kind = kindOf(r.sciezka);
      if (!kind) continue;
      const tMs = r.t_ms ?? r.t * 1000;
      // Pierwsza implementacja zapisywała nieudaną odpowiedź jako treść `{blad, tresc}` —
      // to nieudana próba, a nie świeża treść dla migawki.
      const failed = (body) => ({ kind, tMs, ok: false, body: undefined, sha: null, error: Number.isInteger(body.blad) ? `HTTP ${body.blad}` : String(body.blad) });
      if (r.tresc !== undefined) {
        const sha = r.sha ?? sha256(JSON.stringify(r.tresc));
        last.set(r.sciezka, { sha, body: r.tresc });
        out.push(legacyError(r.tresc) ? failed(r.tresc) : { kind, tMs, ok: true, body: r.tresc, sha, error: null });
      } else if (r.bezZmian) {
        let hit = last.get(r.sciezka);
        if (!hit || hit.sha !== r.bezZmian) hit = await resolveFromPrevious(d, r.sciezka, r.bezZmian);
        if (hit) out.push(legacyError(hit.body) ? failed(hit.body) : { kind, tMs, ok: true, body: hit.body, sha: hit.sha, error: null });
      } else {
        out.push({ kind, tMs, ok: false, body: undefined, sha: null, error: r.blad ?? 'brak treści' });
      }
    }
    return out;
  }

  return { poll };
}

/** Nanosi zdarzenia na migawkę według reguł pobieracza (treść tylko z udanych pobrań). */
export function applyEvents(snapshot, events) {
  let changed = false;
  for (const e of events) {
    if (e.kind === 'vehicles') {
      snapshot.attempt = { t_ms: e.tMs, result: e.ok ? 'ok' : 'error', status: e.ok ? 200 : null, error: e.error };
      if (e.ok) {
        snapshot.vehicles = { t_ms: e.tMs, sha: e.sha, body: e.body };
        snapshot.last_ok_ms = e.tMs;
      }
      changed = true;
    } else if (e.kind === 'messages' && e.ok) {
      snapshot.messages = { t_ms: e.tMs, sha: e.sha, body: e.body };
      changed = true;
    }
  }
  return changed;
}

function parseArgs(args) {
  const o = { operator: null, from: null, interval: null, once: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--operator') o.operator = args[++i];
    else if (args[i] === '--from') o.from = args[++i];
    else if (args[i] === '--interval') o.interval = Number(args[++i]);
    else if (args[i] === '--once') o.once = true;
    else throw new Error(`Nieznana opcja: ${args[i]}`);
  }
  return o;
}

export async function main(args, { cfg, log }) {
  const opts = parseArgs(args);
  const slug = opts.operator ?? cfg.instance.default_operator;
  const profile = cfg.operators.get(slug);
  if (!profile) throw new Error(`Nieznany przewoźnik: ${slug}`);
  if (!opts.from) throw new Error('Podaj --from <katalog surowe-zywe dotychczasowego pobieracza>');
  forbidNetwork('podążanie');
  const dirs = operatorDirs(cfg, slug);
  const src = profile.sources.epasazer;
  const carrier = src.carrier;
  const kindOf = (p) => (p === `moving_vehicles/${carrier}` ? 'vehicles' : p === `msgs/${carrier}` ? 'messages' : null);
  const lock = acquireLock(path.join(dirs.raw, '.blokada-epasazer'), { what: 'podążanie za archiwum' });
  const snapFile = path.join(dirs.raw, SNAPSHOT_FILE);
  const snapshot = readSnapshot(snapFile) ?? emptySnapshot(slug);
  const follower = createFollower({
    dir: path.resolve(opts.from),
    tz: profile.tz,
    kindOf,
    operator: slug,
    aliases: profile.legacy?.archive_source_aliases ?? {},
  });
  const interval = Math.max(1, opts.interval ?? src.vehicles_interval_s) * 1000;
  let stop = false;
  let wake = null;
  const onSignal = () => { stop = true; wake?.(); };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  log.info('podążanie za archiwum dotychczasowego pobieracza', { operator: slug });
  try {
    while (!stop) {
      const events = await follower.poll(Date.now());
      if (applyEvents(snapshot, events)) writeSnapshot(snapFile, snapshot);
      lock.touch();
      writeState(path.join(dirs.raw, 'stan', 'podazanie.json'), { families: [], mode: 'follow', last_ok_ms: snapshot.last_ok_ms });
      if (opts.once) break;
      await new Promise((r) => { wake = r; setTimeout(r, interval); });
    }
  } finally {
    lock.release();
  }
  return 0;
}
