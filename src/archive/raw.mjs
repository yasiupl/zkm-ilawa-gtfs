// Archiwum surowe (klasa A) — każda odpowiedź źródła, także nieudana, zanim cokolwiek z nią
// zrobimy (zasada 5). Nic tu się nie kasuje (zasada 7, NF8).
//
// Dwa magazyny w katalogu przewoźnika `<raw>/<slug>/`:
//
//   surowe-rozklad/dni/RRRR-MM-DD.jsonl     spis dokumentów pobranych danego dnia
//   surowe-rozklad/tresci/ab/<sha256>.gz    treść adresowana zawartością (ta sama treść raz)
//   surowe-zywe/RRRR-MM-DD.jsonl[.gz]       strumień: każda odpowiedź po kolei, doba w pliku
//
// Format jest nadzbiorem formatu pierwszej implementacji (te same nazwy katalogów i pól
// `t`, `zrodlo`, `url`/`sciezka`, `sha`, `tresc`, `bezZmian`), więc jej archiwum czyta się
// bez konwersji, a jej czytnik — przy odwrocie — czyta nasze pliki. Różnica, która jest
// regułą 1.0.0: **plik doby strumienia jest samowystarczalny** — pierwszy wpis każdej ścieżki
// w dobie ma pełną treść, a `bezZmian` odwołuje się wyłącznie do treści z tej samej doby.
// Stary format sięgał po treść do poprzedniej doby; czytnik obsługuje to zgodnie wstecz.
//
// Doba pliku = data kalendarzowa w strefie przewoźnika chwili pobrania.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { sha256 } from '../lib/hash.mjs';
import { localParts } from '../lib/time.mjs';

/** Nazwy źródeł w archiwum pierwszej implementacji → identyfikatory adapterów (z profilu: `legacy.archive_source_aliases`). */
const normalizer = (aliases = {}) => (s) => aliases[s] ?? s;

const DAY_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/;
const HEAD_BYTES = 512;

/**
 * Pierwsza implementacja zapisywała nieudaną odpowiedź strumienia jako treść
 * `{blad: <status>, tresc: <początek odpowiedzi>}`. Czytnik oddaje ją jako nieudaną próbę,
 * nie jako udane pobranie z dziwną treścią (8.12.2026: jedna taka ramka pojazdów, 500).
 */
export const legacyError = (body) => body !== null && typeof body === 'object' && !Array.isArray(body)
  && 'blad' in body && Object.keys(body).every((k) => k === 'blad' || k === 'tresc');

const toBuffer = (body) => (body === null || body === undefined ? null
  : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));

function parseLines(text, broken) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { broken.count++; }
  }
  return out;
}

/**
 * Magazyn dokumentów: strony Rozkładu7xp i dobowe zapytania systemu tablic (rejestry, odjazdy).
 * @param {string} dir  `<raw>/<slug>/surowe-rozklad`
 */
export function openDocumentStore(dir, { tz, operator, aliases = {} }) {
  const normalizeSource = normalizer(aliases);
  const contentsDir = path.join(dir, 'tresci');
  const daysDir = path.join(dir, 'dni');
  const contentPath = (sha) => path.join(contentsDir, sha.slice(0, 2), `${sha}.gz`);
  const dayPath = (day) => path.join(daysDir, `${day}.jsonl`);
  const seen = new Map(); // dzień → Set(url|sha) — ten sam dokument raz na dobę

  function seenOf(day) {
    if (!seen.has(day)) {
      const s = new Set();
      for (const r of records(day).records) if (r.sha) s.add(`${r.url}|${r.sha}`);
      seen.set(day, s);
    }
    return seen.get(day);
  }

  /**
   * Zapisuje odpowiedź. Nieudana (błąd sieci, status ≠ 200) trafia do spisu zawsze,
   * z pierwszymi bajtami treści; udana — raz na dobę dla tej samej treści pod tym adresem.
   * @returns {string|null} skrót treści
   */
  function put({ source, url, params = null, type = 'text/html', status = null, body = null, error = null, headers = null, durationMs = null, tMs = Date.now() }) {
    const buf = toBuffer(body);
    const sha = buf ? sha256(buf) : null;
    const ok = !error && status === 200 && buf !== null;
    if (buf) {
      const file = contentPath(sha);
      if (!fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, zlib.gzipSync(buf, { level: 9 }));
        fs.renameSync(tmp, file);
      }
    }
    const day = localParts(tMs, tz).date;
    if (ok && seenOf(day).has(`${url}|${sha}`)) return sha;
    const record = {
      t: Math.floor(tMs / 1000),
      t_ms: tMs,
      zrodlo: source,
      przewoznik: operator,
      url,
      parametry: params,
      typ: type,
      status,
      bajtow: buf ? buf.length : 0,
      sha,
      czas_ms: durationMs,
      ...(error ? { blad: String(error) } : {}),
      ...(headers ? { naglowki: headers } : {}),
      ...(!ok && buf ? { poczatek: buf.subarray(0, HEAD_BYTES).toString('utf8') } : {}),
    };
    fs.mkdirSync(daysDir, { recursive: true });
    fs.appendFileSync(dayPath(day), `${JSON.stringify(record)}\n`, 'utf8');
    if (ok) seenOf(day).add(`${url}|${sha}`);
    return sha;
  }

  function days() {
    try {
      return fs.readdirSync(daysDir).map((f) => DAY_RE.exec(f)?.[1]).filter(Boolean).sort();
    } catch {
      return [];
    }
  }

  /** Wpisy spisu doby; `broken` — liczba wierszy, których nie dało się odczytać. */
  function records(day) {
    const broken = { count: 0 };
    let text = '';
    try { text = fs.readFileSync(dayPath(day), 'utf8'); } catch { /* brak doby */ }
    const list = parseLines(text, broken).map((r) => ({ ...r, zrodlo: normalizeSource(r.zrodlo) }));
    return { records: list, broken: broken.count };
  }

  function content(sha) {
    try {
      return zlib.gunzipSync(fs.readFileSync(contentPath(sha)));
    } catch {
      return null;
    }
  }

  /**
   * Komplet udanych dokumentów doby: `Map(url → {record, text})`, ostatni udany zapis
   * wygrywa. Wpis bez pola `status` pochodzi ze starego formatu, który zapisywał tylko
   * udane odpowiedzi.
   */
  function documentsOfDay(day, { source = null } = {}) {
    const out = new Map();
    for (const r of records(day).records) {
      if (source && r.zrodlo !== source) continue;
      const ok = r.sha && !r.blad && (r.status === undefined || r.status === null || r.status === 200);
      if (!ok) continue;
      const buf = content(r.sha);
      if (buf) out.set(r.url, { record: r, text: buf.toString('utf8') });
    }
    return out;
  }

  function stats() {
    let bytes = 0;
    let lastWriteMs = null;
    const walk = (d) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else {
          const st = fs.statSync(p);
          bytes += st.size;
          if (lastWriteMs === null || st.mtimeMs > lastWriteMs) lastWriteMs = st.mtimeMs;
        }
      }
    };
    walk(dir);
    return { bytes, lastWriteMs, days: days().length };
  }

  return { dir, put, days, records, content, documentsOfDay, stats };
}

/**
 * Magazyn strumienia: odpowiedzi systemu tablic co kilka sekund, doba w jednym pliku.
 * @param {string} dir  `<raw>/<slug>/surowe-zywe`
 */
export function openStreamStore(dir, { tz, operator, aliases = {} }) {
  const normalizeSource = normalizer(aliases);
  const plain = (day) => path.join(dir, `${day}.jsonl`);
  const packed = (day) => path.join(dir, `${day}.jsonl.gz`);
  let currentDay = null;
  const lastSha = new Map(); // ścieżka → skrót ostatniej treści w bieżącej dobie

  /**
   * Dopisuje jedną odpowiedź. `body` — odczytana wartość JSON (undefined przy błędzie).
   * Jeden pisarz (blokada w pobieraczu): wiersz dłuższy niż 4 KiB nie jest dopisywany atomowo.
   */
  function append({ source, path: sciezka, url = null, status = null, body = undefined, error = null, durationMs = null, tMs = Date.now(), head = null }) {
    const day = localParts(tMs, tz).date;
    if (day !== currentDay) {
      currentDay = day;
      lastSha.clear(); // doba samowystarczalna: pierwszy wpis każdej ścieżki ma pełną treść
    }
    const base = { t: Math.floor(tMs / 1000), t_ms: tMs, zrodlo: source, przewoznik: operator, sciezka, url, status, czas_ms: durationMs };
    let record;
    if (body !== undefined && !error) {
      const sha = sha256(JSON.stringify(body));
      if (lastSha.get(sciezka) === sha) record = { ...base, bezZmian: sha };
      else {
        lastSha.set(sciezka, sha);
        record = { ...base, sha, tresc: body };
      }
    } else {
      record = { ...base, blad: String(error ?? `status ${status}`), ...(head ? { poczatek: String(head).slice(0, HEAD_BYTES) } : {}) };
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(plain(day), `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  function days() {
    try {
      return [...new Set(fs.readdirSync(dir).map((f) => DAY_RE.exec(f)?.[1]).filter(Boolean))].sort();
    } catch {
      return [];
    }
  }

  /**
   * Pakuje zamknięte doby (`dzień < beforeDay`): `.jsonl` → `.jsonl.gz`. Liczba plików się
   * nie zmienia, treść zostaje ta sama (NF8). Nie rusza istniejącego `.gz`.
   */
  function closeDays(beforeDay) {
    let n = 0;
    for (const day of days()) {
      if (day >= beforeDay || !fs.existsSync(plain(day)) || fs.existsSync(packed(day))) continue;
      const tmp = `${packed(day)}.${process.pid}.tmp`;
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeSync(fd, zlib.gzipSync(fs.readFileSync(plain(day)), { level: 6 }));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, packed(day));
      fs.unlinkSync(plain(day));
      n++;
    }
    return n;
  }

  function lineStream(day) {
    if (fs.existsSync(plain(day))) return fs.createReadStream(plain(day));
    if (fs.existsSync(packed(day))) return fs.createReadStream(packed(day)).pipe(zlib.createGunzip());
    return null;
  }

  /** Ostatnia pełna treść każdej ścieżki w dobie — dla starego formatu (bezZmian z doby wcześniej). */
  async function lastContents(day) {
    const out = new Map();
    const input = lineStream(day);
    if (!input) return out;
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      if (!line.includes('"tresc"')) continue;
      try {
        const r = JSON.parse(line);
        if (r.tresc !== undefined) out.set(r.sciezka, { sha: r.sha ?? sha256(JSON.stringify(r.tresc)), body: r.tresc });
      } catch { /* policzone przy właściwym odczycie */ }
    }
    return out;
  }

  /**
   * Odczyt doby po kolei. Zwraca obiekty:
   * `{tMs, source, path, status, ok, body, sha, error, unchanged}` — `body` rozwinięte także dla `bezZmian`.
   * `stats` (opcjonalnie) dostaje liczby wierszy: `lines`, `broken`, `unresolved`.
   * @param {{paths?: string[]|null, stats?: object}} opts
   */
  async function* read(day, { paths = null, stats = {} } = {}) {
    Object.assign(stats, { lines: 0, broken: 0, unresolved: 0 });
    const input = lineStream(day);
    if (!input) return;
    const want = paths ? new Set(paths) : null;
    const known = new Map(); // ścieżka → {sha, body}
    let previous = null;
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      if (!line) continue;
      stats.lines++;
      let r;
      try { r = JSON.parse(line); } catch { stats.broken++; continue; }
      const sciezka = r.sciezka ?? null;
      const tMs = r.t_ms ?? (r.t * 1000);
      const source = normalizeSource(r.zrodlo);
      if (r.tresc !== undefined) {
        const sha = r.sha ?? sha256(JSON.stringify(r.tresc));
        known.set(sciezka, { sha, body: r.tresc });
        if (want && !want.has(sciezka)) continue;
        yield legacyError(r.tresc)
          ? failedLegacy(tMs, source, sciezka, r.tresc)
          : { tMs, source, path: sciezka, status: r.status ?? 200, ok: true, body: r.tresc, sha, error: null, unchanged: false };
      } else if (r.bezZmian) {
        let hit = known.get(sciezka);
        if (!hit || hit.sha !== r.bezZmian) {
          // Stary format: treść z poprzedniej doby (adapter zgodności).
          previous ??= await lastContents(prevDayOf(day));
          const p = previous.get(sciezka);
          if (p && p.sha === r.bezZmian) {
            hit = p;
            known.set(sciezka, p);
          } else hit = null;
        }
        if (want && !want.has(sciezka)) continue;
        if (!hit) { stats.unresolved++; continue; }
        if (legacyError(hit.body)) { yield failedLegacy(tMs, source, sciezka, hit.body); continue; }
        yield { tMs, source, path: sciezka, status: r.status ?? 200, ok: true, body: hit.body, sha: hit.sha, error: null, unchanged: true };
      } else {
        if (want && !want.has(sciezka)) continue;
        yield { tMs, source, path: sciezka, status: r.status ?? null, ok: false, body: undefined, sha: null, error: r.blad ?? 'brak treści', unchanged: false };
      }
    }
  }

  function failedLegacy(tMs, source, sciezka, body) {
    const status = Number.isInteger(body.blad) ? body.blad : null;
    return {
      tMs, source, path: sciezka, status, ok: false, body: undefined, sha: null,
      error: status ? `HTTP ${status}` : String(body.blad), head: typeof body.tresc === 'string' ? body.tresc.slice(0, HEAD_BYTES) : null, unchanged: false,
    };
  }

  function prevDayOf(day) {
    const d = new Date(`${day}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  }

  function stats() {
    let bytes = 0;
    let lastWriteMs = null;
    for (const day of days()) {
      for (const p of [plain(day), packed(day)]) {
        try {
          const st = fs.statSync(p);
          bytes += st.size;
          if (lastWriteMs === null || st.mtimeMs > lastWriteMs) lastWriteMs = st.mtimeMs;
        } catch { /* tej odmiany nie ma */ }
      }
    }
    return { bytes, lastWriteMs, days: days().length };
  }

  return { dir, append, days, closeDays, read, lastContents, prevDayOf, stats };
}

/** Oba magazyny przewoźnika w katalogu klasy A. `aliases` — z profilu (`legacy.archive_source_aliases`). */
export const archiveFor = (rawOperatorDir, profile) => openRawArchive(rawOperatorDir, { tz: profile.tz, operator: profile.slug, aliases: profile.legacy?.archive_source_aliases ?? {} });

/** Oba magazyny przewoźnika w katalogu klasy A. */
export function openRawArchive(rawOperatorDir, { tz, operator, aliases = {} }) {
  return {
    documents: openDocumentStore(path.join(rawOperatorDir, 'surowe-rozklad'), { tz, operator, aliases }),
    stream: openStreamStore(path.join(rawOperatorDir, 'surowe-zywe'), { tz, operator, aliases }),
  };
}
