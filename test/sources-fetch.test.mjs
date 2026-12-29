// Pobieracz systemu tablic (krok 2) — wyłącznie na lokalnym serwerze HTTP uruchamianym w teście.
// Kryteria: każda odpowiedź w archiwum (także 500, strona błędu, limit czasu, zerwane połączenie),
// błąd źródła nie daje migawki ze starą treścią jako świeżą, drugi pisarz nie startuje, sygnał
// zatrzymania kończy bieżący zapis i zwalnia blokadę, restart niczego nie gubi ani nie dubluje.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadInstance, loadOperator } from '../src/config.mjs';
import { createLogger } from '../src/lib/log.mjs';
import { addDays, localToEpochMs, weekday } from '../src/lib/time.mjs';
import { archiveFor } from '../src/archive/raw.mjs';
import { readSnapshot } from '../src/archive/snapshot.mjs';
import { EXIT_LOCKED, EXIT_USAGE, LOCK_FILE, STATE_FILE, createStreamFetcher, main, parseArgs } from '../src/fetchers/stream.mjs';
import { carrierCalendar } from '../src/carrier-calendar.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SLUG = 'przewoznik-testowy';
const BRAND = { user_agent_contact: 'https://example.invalid/kontakt' };
const base = loadOperator('zkm-ilawa');
const TZ = base.tz;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-zrodla-'));
const local = (date, hms) => localToEpochMs(date, hms.split(':').reduce((a, x) => a * 60 + Number(x), 0), TZ);

/** Profil testowy: źródło na lokalnym serwerze, krótki limit czasu, bez ponowień (chyba że test chce). */
function testProfile(baseUrl, patch = {}) {
  return {
    ...base,
    slug: SLUG,
    sources: {
      ...base.sources,
      epasazer: { ...base.sources.epasazer, base_url: baseUrl, http: { timeout_ms: 300, retries: 0, backoff_ms: 0 }, ...patch },
    },
  };
}

/** Zegar umowny: przerwy przesuwają czas zamiast czekać. */
function fakeClock(startMs) {
  let t = startMs;
  return {
    now: () => t,
    sleep: async (ms, signal) => {
      if (!signal?.aborted && ms > 0) t += ms;
    },
    set: (ms) => { t = ms; },
    advance: (ms) => { t += ms; },
  };
}

/**
 * Lokalny serwer źródła. `route(path, n)` → `{status, body, type}` | `{hang: true}` | `{reset: true}`
 * | `{delayMs, ...}`; `n` — numer zapytania o tę ścieżkę (od 0).
 */
async function startSource(route, { onRequest = () => {} } = {}) {
  const hits = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname.replace(/^\/pass\//, '');
    const n = hits.filter((h) => h.path === p).length;
    hits.push({ path: p, ua: req.headers['user-agent'] });
    onRequest(p, n);
    const a = route(p, n) ?? { status: 404, body: 'nie ma', type: 'text/plain' };
    if (a.hang) return;
    if (a.reset) {
      req.socket.destroy();
      return;
    }
    const send = () => {
      res.writeHead(a.status ?? 200, { 'content-type': a.type ?? 'application/json' });
      res.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? []));
    };
    if (a.delayMs) setTimeout(send, a.delayMs);
    else send();
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/pass`,
    hits,
    count: (p) => hits.filter((h) => h.path === p).length,
    close: () => new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(resolve);
    }),
  };
}

function captureLog() {
  const lines = [];
  return { lines, log: createLogger('pobieracz', { sink: (l) => lines.push(JSON.parse(l)) }) };
}

const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const counters = (state) => Object.fromEntries((state.families.find((f) => f.name === 'gtfs_source_requests_total')?.samples ?? [])
  .map((s) => [s.labels.result, s.value]));

test('opcje polecenia', () => {
  assert.deepEqual(parseArgs([]), { operators: [], interval: null, once: false });
  assert.deepEqual(parseArgs(['--operator', 'a', '--operator=b', '--interval', '15', '--once']), { operators: ['a', 'b'], interval: 15, once: true });
  assert.throws(() => parseArgs(['--interval', '0']), /większej od zera/);
  assert.throws(() => parseArgs(['--interval']), /wymaga wartości/);
  assert.throws(() => parseArgs(['--szybko']), /Nieznana opcja/);
});

test('każda odpowiedź w archiwum, także nieudana; migawka nigdy ze starą treścią jako świeżą', async (t) => {
  const A = [{ vehicle_side_number: '015', registration_number: 'TEST 00000', last_time: '2026-12-08 10:00:00' }];
  const B = [{ vehicle_side_number: '02', registration_number: 'TEST 00000', last_time: '2026-12-08 10:01:00' }];
  const steps = [
    { status: 200, body: A },
    { status: 500, body: 'Internal Server Error', type: 'text/plain' },
    { status: 200, body: '<html><body>Przerwa techniczna</body></html>', type: 'text/html' },
    { status: 200, body: { error: 'brak' } },
    { hang: true },
    { reset: true },
    { status: 404, body: 'nie ma', type: 'text/plain' },
    { status: 200, body: B },
  ];
  const expected = [
    { code: 0, result: 'ok', status: 200, error: null },
    { code: 1, result: 'error', status: 500, error: 'HTTP 500', head: 'Internal Server Error' },
    { code: 1, result: 'error', status: 200, error: 'odpowiedź nie jest JSON-em', head: '<html><body>Przerwa techniczna</body></html>' },
    { code: 1, result: 'error', status: 200, error: 'odpowiedź nie jest listą', head: '{"error":"brak"}' },
    { code: 1, result: 'timeout', status: null, error: 'limit czasu 300 ms' },
    { code: 1, result: 'error', status: null },
    { code: 1, result: 'error', status: 404, error: 'HTTP 404', head: 'nie ma' },
    { code: 0, result: 'ok', status: 200, error: null },
  ];
  const src = await startSource((p, n) => (p === 'moving_vehicles/1' ? steps[n] : p === 'msgs/1' ? { body: [] } : null));
  t.after(() => src.close());
  const rawDir = tmp();
  const clock = fakeClock(Date.parse('2026-12-08T09:00:00Z'));
  const { log } = captureLog();
  const f = createStreamFetcher({ profile: testProfile(src.url), brand: BRAND, rawDir, log, now: clock.now, sleep: clock.sleep });

  const times = [];
  for (const [i, want] of expected.entries()) {
    clock.advance(8000);
    times.push(clock.now());
    assert.equal(await f.run({ once: true }), want.code, `krok ${i}`);
    const snap = readSnapshot(f.files.snapshot);
    assert.equal(snap.operator, SLUG);
    assert.equal(snap.attempt.t_ms, clock.now(), `krok ${i}: próba zawsze zapisana`);
    assert.equal(snap.attempt.result, want.result, `krok ${i}`);
    assert.equal(snap.attempt.status, want.status, `krok ${i}`);
    if (i < 7) {
      // Treść i jej czas — z ostatniego udanego pobrania, nie z chwili nieudanej próby.
      assert.deepEqual(snap.vehicles.body, A, `krok ${i}`);
      assert.equal(snap.vehicles.t_ms, times[0], `krok ${i}`);
      assert.equal(snap.last_ok_ms, times[0], `krok ${i}`);
    } else {
      assert.deepEqual(snap.vehicles.body, B);
      assert.equal(snap.vehicles.t_ms, times[7]);
    }
  }
  assert.equal(src.count('moving_vehicles/1'), steps.length, 'bez ponowień w profilu — jedno zapytanie na próbę');
  assert.match(src.hits[0].ua, /example\.invalid\/kontakt/, 'kontakt wydawcy w User-Agent');

  // Archiwum strumienia: wszystkie próby, w kolejności, z pierwszymi bajtami nieudanych.
  const day = '2026-12-08';
  const file = path.join(rawDir, 'surowe-zywe', `${day}.jsonl`);
  const recs = readLines(file).filter((r) => r.sciezka === 'moving_vehicles/1');
  assert.equal(recs.length, steps.length);
  assert.deepEqual(recs.map((r) => r.t_ms), times);
  for (const [i, want] of expected.entries()) {
    if (want.result === 'ok') {
      assert.ok(recs[i].tresc, `wpis ${i} z treścią`);
      continue;
    }
    assert.ok(recs[i].blad, `wpis ${i} z błędem`);
    assert.equal(recs[i].tresc, undefined);
    assert.equal(recs[i].status, want.status);
    if (want.error) assert.equal(recs[i].blad, want.error);
    if (want.head) assert.equal(recs[i].poczatek, want.head);
  }
  assert.ok(recs[5].blad.length > 0, 'zerwane połączenie opisane');
  const { stream } = archiveFor(rawDir, testProfile(src.url));
  const read = [];
  for await (const r of stream.read(day, { paths: ['moving_vehicles/1'] })) read.push(r.ok);
  assert.deepEqual(read, [true, false, false, false, false, false, false, true]);

  // Plik stanu: liczniki zapytań, czasy ostatnich sukcesów, rozmiar archiwum.
  const state = JSON.parse(fs.readFileSync(path.join(rawDir, STATE_FILE), 'utf8'));
  assert.deepEqual(counters(state), { ok: 2 + steps.length, error: 5, timeout: 1 });
  const sample = state.families.find((f2) => f2.name === 'gtfs_source_requests_total').samples[0];
  assert.deepEqual(Object.keys(sample.labels).sort(), ['operator', 'result', 'source']);
  assert.equal(sample.labels.operator, SLUG);
  assert.equal(sample.labels.source, 'epasazer');
  assert.equal(state.last_ok_ms.vehicles, times[7]);
  assert.equal(state.last_ok_ms.messages, times[7]);
  assert.equal(state.archive.last_write_ms, times[7]);
  assert.equal(state.archive.bytes, fs.statSync(file).size);
  // Wiek zapisu i rozmiar archiwum serwer liczy z dysku — w pliku stanu nie ma ich mierników.
  assert.deepEqual(state.families.map((f2) => f2.name), ['gtfs_source_requests_total']);

  // Restart: migawka z dysku — nieudana próba nowego procesu też nie podmienia treści.
  const f2 = createStreamFetcher({ profile: testProfile(src.url), brand: BRAND, rawDir, log, now: clock.now, sleep: clock.sleep });
  steps.push({ status: 503, body: 'x', type: 'text/plain' });
  clock.advance(8000);
  assert.equal(await f2.run({ once: true }), 1);
  const after = readSnapshot(f2.files.snapshot);
  assert.deepEqual(after.vehicles.body, B);
  assert.equal(after.vehicles.t_ms, times[7]);
  assert.equal(after.attempt.status, 503);
});

test('ponowienia: każda próba w archiwum; pierwsza porażka nie tworzy treści; 4xx bez ponowień', async (t) => {
  const A = [{ vehicle_side_number: '7' }];
  const plan = { 'moving_vehicles/1': [500, 500, 500, 503, 200, 404], 'msgs/1': [200, 200, 200] };
  const src = await startSource((p, n) => {
    const s = plan[p]?.[n];
    if (s === undefined) return null;
    return s === 200 ? { body: p === 'msgs/1' ? [] : A } : { status: s, body: `status ${s}`, type: 'text/plain' };
  });
  t.after(() => src.close());
  const rawDir = tmp();
  const clock = fakeClock(Date.parse('2026-12-08T09:00:00Z'));
  const { log, lines } = captureLog();
  const profile = testProfile(src.url, { http: { timeout_ms: 300, retries: 2, backoff_ms: 1000 } });
  const f = createStreamFetcher({ profile, brand: BRAND, rawDir, log, now: clock.now, sleep: clock.sleep });

  const t0 = clock.now();
  assert.equal(await f.run({ once: true }), 1);
  let snap = readSnapshot(f.files.snapshot);
  assert.equal(snap.vehicles, null, 'bez udanego pobrania migawka nie ma treści');
  assert.equal(snap.last_ok_ms, null);
  assert.equal(snap.attempt.status, 500);
  assert.equal(clock.now() - t0, 1000 + 2000, 'odstęp ponowień z profilu, rosnący liniowo');
  assert.ok(lines.some((l) => l.level === 'warn' && l.msg === 'źródło nie odpowiada'));

  assert.equal(await f.run({ once: true }), 0, 'druga runda: 503, potem 200');
  snap = readSnapshot(f.files.snapshot);
  assert.deepEqual(snap.vehicles.body, A);
  assert.ok(lines.some((l) => l.msg === 'źródło znów odpowiada'));

  assert.equal(await f.run({ once: true }), 1, '404 nie poprawi się od ponowienia');
  assert.equal(src.count('moving_vehicles/1'), 6);

  const recs = readLines(path.join(rawDir, 'surowe-zywe', '2026-12-08.jsonl')).filter((r) => r.sciezka === 'moving_vehicles/1');
  assert.deepEqual(recs.map((r) => r.status), [500, 500, 500, 503, 200, 404]);
  assert.deepEqual(recs.map((r) => Boolean(r.tresc)), [false, false, false, false, true, false]);
  const state = JSON.parse(fs.readFileSync(path.join(rawDir, STATE_FILE), 'utf8'));
  assert.deepEqual(counters(state), { error: 5, ok: 4 });
});

test('pobranie dobowe o daily_at: kolejność, odstępy, ponowienia na końcu kolejki, restart bez dublowania', async (t) => {
  const today = '2026-12-08';
  const typeOf = (date) => (weekday(date) === 6 ? 'S' : weekday(date) === 7 ? 'N' : 'R');
  const dep = (stop, date, k) => ({ stop_point_id: stop, line_variant_id: '1_1_0', day_type_id: typeOf(date), course_id: `${stop}-${k}`, dep_time: `0${5 + k}:00:00`, time_as_string: `0${5 + k}:00` });
  const todayCounts = { '00101': 1, '00201': 3, '00301': 0 };
  const failing = 'stop_points/1/by_variant/3_1_0';
  const route = (p) => {
    if (p === 'moving_vehicles/1' || p === 'msgs/1') return { body: [] };
    if (p === 'day_types/1') return { body: [{ id: 'R' }, { id: 'S' }, { id: 'N' }] };
    if (p === 'lines/1') return { body: [{ id: '1', symbol: '1', name: '1 - A - B' }, { id: '3', symbol: '3', name: '3 - C - D' }] };
    if (p === 'variants/1/line_id/1') return { body: [{ id: '1_1_0', line_id: '1' }, { id: '1_1_1', line_id: '1' }] };
    if (p === 'variants/1/line_id/3') return { body: [{ id: '3_1_0', line_id: '3' }] };
    if (p === failing) return { status: 500, body: 'awaria', type: 'text/plain' };
    if (p.startsWith('stop_points/1/by_variant/')) return { body: [{ id: '00101', name: 'A 01' }, { id: '00201', name: 'B 01' }] };
    if (p === 'stop_points/1') return { body: [{ id: '00301', name: 'C 01' }, { id: '00101', name: 'A 01' }, { id: '00201', name: 'B 01' }] };
    const m = /^departures\/date\/1\/(\d+)\/(\d{4})(\d{2})(\d{2})$/.exec(p);
    if (m) {
      const date = `${m[2]}-${m[3]}-${m[4]}`;
      if (date === today) return { body: Array.from({ length: todayCounts[m[1]] }, (_, k) => dep(m[1], date, k)) };
      // Doba +2 na słupku z największą liczbą odjazdów jest pusta — typ dnia z następnego kandydata.
      if (date === addDays(today, 2) && m[1] === '00201') return { body: [] };
      return { body: [dep(m[1], date, 0)] };
    }
    return null;
  };
  const src = await startSource(route);
  t.after(() => src.close());
  const rawDir = tmp();
  const profile = testProfile(src.url);
  const clock = fakeClock(local(today, '02:39:00'));
  const { log, lines } = captureLog();
  const make = () => createStreamFetcher({ profile, brand: BRAND, rawDir, log, now: clock.now, sleep: clock.sleep });
  const dailyHits = () => src.hits.filter((h) => h.path !== 'moving_vehicles/1' && h.path !== 'msgs/1');

  // Restart w połowie planu: pierwszy proces robi kilka zapytań dobowych, drugi kończy.
  assert.equal(await make().run({ maxCycles: 14 }), 0);
  const firstPart = dailyHits().length;
  assert.ok(firstPart > 0 && firstPart < 10, `przed restartem ${firstPart} zapytań dobowych`);
  clock.advance(8000); // restart procesu też trwa
  assert.equal(await make().run({ maxCycles: 60 }), 0);

  const { documents, stream } = archiveFor(rawDir, profile);
  const recs = documents.records(today).records;
  const firstDaily = recs[0];
  assert.ok(firstDaily.t_ms >= local(today, '02:40:00'), 'nic dobowego przed daily_at');
  assert.equal(firstDaily.url, `${src.url}/day_types/1`);
  const okUrls = recs.filter((r) => !r.blad).map((r) => r.url.slice(src.url.length + 1));
  assert.equal(new Set(okUrls).size, okUrls.length, 'każdy adres pobrany z sukcesem raz — także przez restart');
  const ahead = profile.sources.epasazer.departures_days_ahead;
  const expectedOk = [
    'day_types/1', 'lines/1', 'stop_points/1', 'variants/1/line_id/1', 'variants/1/line_id/3',
    'stop_points/1/by_variant/1_1_0', 'stop_points/1/by_variant/1_1_1',
    'departures/date/1/00101/20261208', 'departures/date/1/00201/20261208', 'departures/date/1/00301/20261208',
  ];
  for (let k = 1; k <= ahead; k++) {
    const d = addDays(today, k).replaceAll('-', '');
    expectedOk.push(`departures/date/1/00201/${d}`);
    if (k === 2) expectedOk.push(`departures/date/1/00101/${d}`);
  }
  assert.deepEqual(okUrls, expectedOk);
  // Nieudany adres: trzy rundy, każda zapisana; ponowienia dopiero po adresach jeszcze nie pytanych.
  const failed = recs.filter((r) => r.blad);
  assert.equal(failed.length, 3);
  assert.ok(failed.every((r) => r.url === `${src.url}/${failing}` && r.status === 500 && r.poczatek === 'awaria'));
  assert.ok(failed[0].t_ms < recs.find((r) => r.url.endsWith('/00101/20261208')).t_ms);
  assert.ok(failed[1].t_ms > recs.filter((r) => !r.blad).at(-1).t_ms, 'ponowienia dopiero na końcu kolejki');
  assert.ok(lines.some((l) => l.msg === 'zapytanie dobowe odłożone do następnej doby'));
  assert.ok(lines.some((l) => l.msg === 'pobranie dobowe zakończone'));

  // Rytm: najwyżej jedno zapytanie na pół cyklu — źródło nie dostaje serii zapytań.
  const all = [...recs.map((r) => r.t_ms)];
  for await (const r of stream.read(today)) all.push(r.tMs);
  all.sort((a, b) => a - b);
  const gaps = all.slice(1).map((x, i) => x - all[i]);
  assert.ok(Math.min(...gaps) >= profile.sources.epasazer.vehicles_interval_s * 500, `najmniejszy odstęp ${Math.min(...gaps)} ms`);

  // Stan pobieracza: podsumowanie planu.
  const state = JSON.parse(fs.readFileSync(path.join(rawDir, STATE_FILE), 'utf8'));
  assert.deepEqual(state.daily, { day: today, finished: true, ok: state.daily.ok, failed: state.daily.failed, gave_up: 1 });
  assert.ok(state.last_ok_ms.daily > 0);

  // Kolejny restart tej samej doby: zero zapytań dobowych (także o odpuszczony adres).
  const before = dailyHits().length;
  assert.equal(await make().run({ maxCycles: 30 }), 0);
  assert.equal(dailyHits().length, before);

  // Kalendarz przewoźnika z magazynu dokumentów: typ dnia na każdą dobę planu.
  const cal = carrierCalendar(documents, { from: today, to: addDays(today, ahead) }, profile);
  assert.deepEqual(cal.findings, []);
  assert.deepEqual(cal.missing, []);
  for (let k = 0; k <= ahead; k++) assert.equal(cal.days[addDays(today, k)], typeOf(addDays(today, k)));
  assert.equal(cal.days['2026-12-12'], 'S');
  assert.equal(cal.days['2026-12-13'], 'N');

  // Następna doba: plan od nowa po daily_at.
  clock.set(local(addDays(today, 1), '02:45:00'));
  await make().run({ maxCycles: 4 });
  assert.ok(documents.records(addDays(today, 1)).records.some((r) => r.url.endsWith('/day_types/1')));
});

test('zmiana doby: zamknięte doby strumienia spakowane, treść ta sama, liczba plików ta sama', async (t) => {
  const src = await startSource((p) => (p === 'moving_vehicles/1' ? { body: [{ vehicle_side_number: '1' }] } : { body: [] }));
  t.after(() => src.close());
  const rawDir = tmp();
  const profile = testProfile(src.url);
  const clock = fakeClock(local('2026-12-08', '23:59:30'));
  const { log } = captureLog();
  const f = createStreamFetcher({ profile, brand: BRAND, rawDir, log, now: clock.now, sleep: clock.sleep });
  await f.run({ maxCycles: 8 });
  const dir = path.join(rawDir, 'surowe-zywe');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-12-08.jsonl.gz', '2026-12-09.jsonl']);
  const { stream } = archiveFor(rawDir, profile);
  const day1 = [];
  for await (const r of stream.read('2026-12-08')) day1.push(r);
  assert.ok(day1.length >= 4 && day1.every((r) => r.ok));
  assert.ok(day1.every((r) => r.tMs < local('2026-12-09', '00:00:00')));
  const day2 = readLines(path.join(dir, '2026-12-09.jsonl'));
  assert.ok(day2.find((r) => r.sciezka === 'moving_vehicles/1').tresc, 'pierwszy wpis nowej doby z pełną treścią');
  const state = JSON.parse(fs.readFileSync(path.join(rawDir, STATE_FILE), 'utf8'));
  const size = fs.readdirSync(dir).reduce((a, x) => a + fs.statSync(path.join(dir, x)).size, 0);
  assert.equal(state.archive.bytes, size);
});

/** Instancja z kopią profilu wskazującą lokalny serwer (dla `main` i procesu potomnego). */
function makeInstance(baseUrl, patch = {}) {
  const dir = tmp();
  const ops = path.join(dir, 'operators', SLUG);
  fs.mkdirSync(ops, { recursive: true });
  const profile = JSON.parse(fs.readFileSync(path.join(ROOT, 'operators', 'zkm-ilawa', 'operator.json'), 'utf8'));
  profile.slug = SLUG;
  Object.assign(profile.sources.epasazer, { base_url: baseUrl, http: { timeout_ms: 2000, retries: 0, backoff_ms: 0 }, ...patch });
  fs.writeFileSync(path.join(ops, 'operator.json'), JSON.stringify(profile, null, 2));
  const instance = {
    public_url: 'http://127.0.0.1:1',
    brand: path.join(ROOT, 'examples', 'przyklad', 'brand.json'),
    operators_dir: 'operators',
    operators: [SLUG],
    default_operator: SLUG,
    dirs: { raw: 'surowe', releases: 'wydania', rt: 'rt', out: 'wyniki' },
    modules: { siri: false, netex: false },
    sunset: '2027-06-30',
    listen: { host: '127.0.0.1', port: 1 },
  };
  const file = path.join(dir, 'instance.json');
  fs.writeFileSync(file, JSON.stringify(instance, null, 2));
  return { file, rawDir: path.join(dir, 'surowe', SLUG) };
}

test('main: odstęp tylko rzadszy niż w profilu, nieznany przewoźnik, zajęta blokada — drugi pisarz nie startuje', async (t) => {
  const src = await startSource(() => ({ body: [] }));
  t.after(() => src.close());
  const inst = makeInstance(src.url);
  const cfg = loadInstance(inst.file);
  const { log, lines } = captureLog();
  assert.equal(await main(['--interval', '5'], { cfg, log }), EXIT_USAGE);
  assert.ok(lines.some((l) => /wolno tylko rzadziej/.test(l.msg)));
  assert.equal(await main(['--operator', 'nie-ma-takiego'], { cfg, log }), EXIT_USAGE);
  assert.equal(await main(['--bez-sensu'], { cfg, log }), EXIT_USAGE);
  assert.equal(src.hits.length, 0);

  // Blokada w rękach żywego pisarza (ten proces): drugi nie pyta źródła i niczego nie zapisuje.
  const holder = createStreamFetcher({ profile: cfg.operators.get(SLUG), brand: cfg.brand, rawDir: inst.rawDir, log });
  holder.acquire();
  assert.equal(await main(['--once'], { cfg, log }), EXIT_LOCKED);
  assert.ok(lines.some((l) => l.kind === 'lock' && /drugi pisarz nie startuje/.test(l.msg)));
  assert.equal(src.hits.length, 0);
  assert.deepEqual(fs.readdirSync(inst.rawDir), [LOCK_FILE]);
  holder.release();

  // Po zwolnieniu: jedno pobranie, `--interval` rzadszy niż w profilu jest dozwolony.
  assert.equal(await main(['--once', '--interval', '15'], { cfg, log }), 0);
  assert.deepEqual(src.hits.map((h) => h.path), ['moving_vehicles/1', 'msgs/1']);
  assert.ok(!fs.existsSync(path.join(inst.rawDir, LOCK_FILE)), 'blokada zwolniona');
  assert.equal(createStreamFetcher({ profile: cfg.operators.get(SLUG), brand: cfg.brand, rawDir: inst.rawDir, log, intervalS: 15 }).intervalMs, 15000);
});

const waitFor = async (cond, ms, what) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`nie doczekano się: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

const run = (args, env) => {
  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'zkm.mjs'), 'pobieracz', ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const done = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, stderr })));
  return { child, done };
};

test('proces: drugi pisarz kończy się kodem 75, SIGTERM kończy bieżący zapis, zwalnia blokadę, kod 0', { timeout: 30000 }, async (t) => {
  const A = [{ vehicle_side_number: '1', last_time: '2026-12-08 10:00:00' }];
  const B = [{ vehicle_side_number: '2', last_time: '2026-12-08 10:00:08' }];
  let first = null;
  let armed = false;
  let stopAt = null; // numer zapytania o pojazdy, w trakcie którego idzie SIGTERM
  const src = await startSource((p, n) => {
    if (p === 'moving_vehicles/1') return n === stopAt ? { body: B, delayMs: 600 } : { body: A };
    return { body: [] }; // komunikaty i zapytania dobowe, gdy test trafi po daily_at
  }, {
    onRequest: (p, n) => {
      // Sygnał w trakcie zapytania: odpowiedź przyjdzie dopiero po nim.
      if (p === 'moving_vehicles/1' && armed && stopAt === null) {
        stopAt = n;
        first.child.kill('SIGTERM');
      }
    },
  });
  t.after(() => src.close());
  const inst = makeInstance(src.url, { vehicles_interval_s: 1, messages_interval_s: 1 });
  first = run([], { GTFS_CONFIG: inst.file });
  t.after(() => first.child.kill('SIGKILL'));
  await waitFor(() => src.count('moving_vehicles/1') >= 1 && fs.existsSync(path.join(inst.rawDir, 'migawka.json')), 10000, 'pierwsze pobranie');

  const second = await run(['--once'], { GTFS_CONFIG: inst.file }).done;
  assert.equal(second.code, EXIT_LOCKED, second.stderr);
  assert.match(second.stderr, /drugi pisarz nie startuje/);
  armed = true;

  const end = await first.done;
  assert.equal(end.code, 0, end.stderr);
  assert.equal(end.signal, null);
  assert.ok(!fs.existsSync(path.join(inst.rawDir, LOCK_FILE)), 'blokada zwolniona');
  // Zapytanie w toku w chwili sygnału zostało dokończone i zapisane.
  const snap = readSnapshot(path.join(inst.rawDir, 'migawka.json'));
  assert.deepEqual(snap.vehicles.body, B);
  const dir = path.join(inst.rawDir, 'surowe-zywe');
  const recs = fs.readdirSync(dir).flatMap((f) => readLines(path.join(dir, f))).filter((r) => r.sciezka === 'moving_vehicles/1');
  assert.equal(recs.length, src.count('moving_vehicles/1'), 'każde zapytanie w archiwum');
  assert.deepEqual(recs.at(-1).tresc, B);
  const state = JSON.parse(fs.readFileSync(path.join(inst.rawDir, STATE_FILE), 'utf8'));
  assert.equal(state.last_ok_ms.vehicles, snap.vehicles.t_ms);
  assert.ok(counters(state).ok >= 3);
  assert.match(end.stderr, /sygnał zatrzymania/);
});
