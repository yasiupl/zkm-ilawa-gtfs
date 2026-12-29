// Pobieracz stron Rozkładu7xp (4.2, `pobierz-rozklad`) — wyłącznie na lokalnym serwerze HTTP
// uruchamianym w teście. Kryteria: pełna lista stron z wykazów i rejestru wariantów (krańce),
// cała doba odjazdów słupka przy przesuwanym oknie, każda próba w archiwum (także nieudana),
// User-Agent z marki, odstęp z profilu, drugi pisarz nie startuje, pobieracz nie importuje
// budowy, rejestrów, bramki ani serwera.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOperator } from '../src/config.mjs';
import { localParts } from '../src/lib/time.mjs';
import { acquireLock, LockError } from '../src/lib/atomic.mjs';
import { archiveFor } from '../src/archive/raw.mjs';
import { userAgent } from '../src/adapters/http.mjs';
import { EXIT_LOCKED, LOCK_FILE, fetchPages, parseArgs } from '../src/fetchers/pages.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRAND = { user_agent_contact: 'https://example.invalid/kontakt' };
const base = loadOperator('zkm-ilawa');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-rozklad-'));
const quiet = { info() {}, warn() {}, error() {}, child() { return quiet; } };

// --- lokalne źródło --------------------------------------------------------------------------
const STOPS = [
  { ID: '001-01', Nazwa: 'Pierwszy', Lat: '53.5', Lng: '19.5', Linie: '1' },
  { ID: '001-02', Nazwa: 'Drugi', Lat: '53.5', Lng: '19.6', Linie: '1' },
];
const PATTERNS = [
  { IDLinii: '1', KierAB: 'A', Opis: 'Drugi', IDKursu: 'P-A-1', ID: '001-01', Nazwa: 'Pierwszy', X: '1', Y: '1' },
  { IDLinii: '1', KierAB: 'A', Opis: 'Drugi', IDKursu: 'P-A-1', ID: '001-02', Nazwa: 'Drugi', X: '2', Y: '2' },
];
// Kraniec 001-09 jest tylko w rejestrze wariantów — źródło go nie wymienia.
const REGISTERS = { variants: [{ line: '1', stops: ['001-01', '001-02', '001-09'] }] };
// Odjazdy słupka 001-01 w dni robocze: osiem — więcej niż sześć na stronę.
const DEPARTURES = ['05:00', '06:00', '07:00', '08:00', '09:00', '10:00', '11:00', '12:00'];

/** Strona odjazdów w układzie rozQR: wiersz z odnośnikiem `#collapseBusN`, „o HH:MM” i kierunkiem. */
function rozQrPage(times) {
  const rows = times.map((t, i) => `<tr><td>${i + 1}</td><td><a class="btn" href="#collapseBus${i + 1}">1</a></td><td>o ${t} <span class="text-danger">Drugi</span></td></tr>`).join('\n');
  return `<html><body><div>Przystanek: <span>Pierwszy</span></div>
<a class="btn btn-primary" href="rozQR.php?LpDay=1">Roboczy</a><table>${rows}</table></body></html>`;
}

let server;
let baseUrl;
const requests = [];
const failOnce = new Set(['/m/r7xp.php?IDKlienta=TEST&cmd=rozID&ID=001-02&IDLinii=1']);

before(async () => {
  server = http.createServer((req, res) => {
    requests.push({ url: req.url, ua: req.headers['user-agent'] });
    const u = new URL(req.url, 'http://x');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    };
    if (failOnce.has(req.url)) {
      failOnce.delete(req.url);
      return send(500, 'chwilowy błąd');
    }
    if (u.pathname === '/m/data2json.php') return send(200, JSON.stringify(u.searchParams.get('co') === 'linie' ? PATTERNS : STOPS));
    if (u.pathname === '/m/r7xp.php') return send(200, `Brak rozkładu dla tego przystanku: ${u.searchParams.get('ID')}`);
    if (u.pathname === '/m/rozQR.php') {
      const stop = u.searchParams.get('nrStop');
      const lp = u.searchParams.get('LpDay');
      const time = u.searchParams.get('Time');
      if (stop === '001-09' && lp === '2') return send(503, 'awaria'); // stale — strona nie przyjdzie
      if (stop === '001-01' && lp === '1') return send(200, rozQrPage(DEPARTURES.filter((t) => t >= time).slice(0, 6)));
      // „uparta” strona: ta sama pozycja niezależnie od okna — obchód nie może się zapętlić
      if (stop === '001-02' && lp === '1') return send(200, rozQrPage(['05:00']));
      return send(200, rozQrPage([]));
    }
    return send(404, 'nie ma');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}/m`;
});
after(() => new Promise((r) => server.close(r)));

function testProfile(patch = {}) {
  const src = base.sources.rozklad7xp;
  return {
    ...base,
    slug: 'przewoznik-testowy',
    sources: { ...base.sources, rozklad7xp: { ...src, base_url: baseUrl, client_id: 'TEST', interval_ms: 0, http: { timeout_ms: 2000, retries: 1, backoff_ms: 0 }, ...patch } },
  };
}

test('pełna lista stron, cała doba słupka, każda próba w archiwum, User-Agent z marki', async () => {
  requests.length = 0;
  const dir = tmp();
  try {
    const puts = [];
    const archive = { documents: { put: (r) => puts.push(r) } };
    const stats = await fetchPages({ archive, profile: testProfile(), brand: BRAND, registers: REGISTERS, log: quiet, rawDir: dir });
    const paths = requests.map((r) => r.url);
    // wykazy, potem r7xp dla każdej pary słupek–linia (z krańcem z rejestru), potem odjazdy
    assert.deepEqual(paths.slice(0, 2), ['/m/data2json.php?IDKlienta=TEST&co=stopsLatLng', '/m/data2json.php?IDKlienta=TEST&co=linie']);
    const r7 = paths.filter((p) => p.includes('r7xp.php'));
    assert.deepEqual([...new Set(r7)], ['001-01', '001-02', '001-09'].map((id) => `/m/r7xp.php?IDKlienta=TEST&cmd=rozID&ID=${id}&IDLinii=1`));
    assert.equal(r7.length, 4); // 500 i ponowienie
    // doba 001-01 (R): okno 00:00 → 10:00 (ostatnia godzina strony) → 12:00 → 12:01 (pusta)
    const walk = paths.filter((p) => p.includes('nrStop=001-01&LpDay=1&')).map((p) => new URL(p, 'http://x').searchParams.get('Time'));
    assert.deepEqual(walk, ['00:00', '10:00', '12:00', '12:01']);
    // uparta strona: koniec obchodu, gdy okno nie idzie naprzód
    assert.deepEqual(paths.filter((p) => p.includes('nrStop=001-02&LpDay=1&')).map((p) => new URL(p, 'http://x').searchParams.get('Time')), ['00:00', '05:00', '05:01']);
    // każdy słupek × każdy typ dnia z profilu
    assert.equal(stats.walks, 3 * 3);
    assert.deepEqual({ stops: stats.stops, pairs: stats.pairs }, { stops: 3, pairs: 3 });
    // każda próba w archiwum, także 500 i 503
    assert.equal(puts.length, requests.length);
    assert.equal(stats.attempts, requests.length);
    assert.deepEqual(puts.map((p) => p.status).filter((s) => s !== 200).sort(), [500, 503, 503]);
    assert.ok(puts.every((p) => p.source === 'rozklad7xp' && p.type === 'text/html' && p.url.startsWith(baseUrl)));
    assert.equal(stats.failed, 1);
    assert.deepEqual(stats.failures.map((f) => [new URL(f.url).searchParams.get('nrStop'), f.status]), [['001-09', 503]]);
    assert.equal(stats.pages, stats.ok + stats.failed);
    assert.equal(stats.truncated, false);
    // User-Agent z marki wydawcy, nie z kodu
    assert.ok(requests.every((r) => r.ua === userAgent(BRAND)));
    assert.ok(userAgent(BRAND).includes(BRAND.user_agent_contact));
    // blokada zwolniona
    assert.equal(fs.existsSync(path.join(dir, LOCK_FILE)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('strony trafiają do surowego archiwum przewoźnika i są czytelne jako dokumenty doby', async () => {
  const dir = tmp();
  try {
    const profile = testProfile();
    const stats = await fetchPages({ profile, brand: BRAND, registers: REGISTERS, log: quiet, rawDir: dir });
    const day = localParts(Date.now(), profile.tz).date;
    const docs = archiveFor(dir, profile).documents.documentsOfDay(day, { source: 'rozklad7xp' });
    // udane strony (różne adresy) — strona, która nie przyszła, nie udaje świeżej
    assert.equal(docs.size, stats.ok);
    assert.ok([...docs.keys()].every((u) => !u.includes('nrStop=001-09&LpDay=2')));
    assert.ok(docs.get(`${baseUrl}/data2json.php?IDKlienta=TEST&co=stopsLatLng`).text.includes('001-02'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('samo archiwum (jak w zadaniu nocnym): blokada w katalogu przewoźnika archiwum', async () => {
  const dir = tmp();
  const profile = testProfile();
  const held = acquireLock(path.join(dir, LOCK_FILE), { what: 'test' });
  try {
    await assert.rejects(fetchPages({ archive: archiveFor(dir, profile), profile, brand: BRAND, registers: REGISTERS, log: quiet }), LockError);
  } finally {
    held.release();
  }
  try {
    await fetchPages({ archive: archiveFor(dir, profile), profile, brand: BRAND, registers: REGISTERS, log: quiet, maxPages: 2 });
    assert.equal(fs.existsSync(path.join(dir, LOCK_FILE)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('odstęp między zapytaniami z profilu', async () => {
  const delays = [];
  const stats = await fetchPages({
    archive: { documents: { put() {} } }, profile: testProfile({ interval_ms: 10000 }), brand: BRAND, registers: REGISTERS, log: quiet,
    sleep: async (ms) => delays.push(ms), // bez czekania: liczy się, o ile pobieracz chciał czekać
  });
  assert.equal(delays.filter((ms) => ms > 9000).length, stats.pages - 1);
});

test('limit stron (--max-pages) i opcje polecenia', async () => {
  const stats = await fetchPages({ archive: { documents: { put() {} } }, profile: testProfile(), brand: BRAND, registers: REGISTERS, log: quiet, maxPages: 3 });
  assert.equal(stats.pages, 3);
  assert.equal(stats.truncated, true);
  assert.deepEqual(parseArgs(['--operator', 'a', '--max-pages=5']), { operators: ['a'], maxPages: 5 });
  assert.throws(() => parseArgs(['--max-pages', '0']));
  assert.throws(() => parseArgs(['--cos']));
});

test('drugi pisarz nie startuje: blokada .blokada-rozklad7xp zajęta', async () => {
  const dir = tmp();
  const held = acquireLock(path.join(dir, LOCK_FILE), { what: 'test' });
  try {
    requests.length = 0;
    await assert.rejects(fetchPages({ profile: testProfile(), brand: BRAND, registers: REGISTERS, log: quiet, rawDir: dir }), LockError);
    assert.equal(requests.length, 0);
    assert.equal(EXIT_LOCKED, 75);
  } finally {
    held.release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Statyczny graf importów od pobieracza (jak test pobieracza tablic): awaria budowy, rejestrów
// czy bramki nie może zatrzymać archiwum.
const SPECIFIER = /(?:\bimport\s*(?:[\w*{}\s,$]+\s*from\s*)?|\bexport\s*[\w*{}\s,$]+\s*from\s*|\bimport\s*\(\s*)(['"])([^'"]+)\1/g;
function reachable(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const text = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const m of text.matchAll(SPECIFIER)) if (m[2].startsWith('.')) queue.push(path.resolve(path.dirname(f), m[2]));
  }
  return [...seen].map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
}

test('pobieracz stron nie sięga do budowy, serwera, rejestrów ani bramki', () => {
  const files = reachable(path.join(ROOT, 'src', 'fetchers', 'pages.mjs'));
  assert.ok(files.includes('src/adapters/rozklad7xp/fetch.mjs'));
  const forbidden = ['src/build/', 'src/server/', 'src/registers/', 'src/gate/', 'src/releases/', 'src/reconcile/', 'src/rt/', 'src/tides/', 'src/replay/'];
  assert.deepEqual(files.filter((f) => forbidden.some((p) => f.startsWith(p))), []);
});
