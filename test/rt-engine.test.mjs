// Silnik RT (CONTRACTS 10): archiwum RT, dziennik obserwacji, zamknięcie doby, punktualność,
// metryki — oraz odtwarzacz (krok 13): wynik równy zapisowi „na bieżąco” i dwa przebiegi
// identyczne co do bajtu. Cały plik działa z odciętą siecią (krok 9: RT nie otwiera połączeń).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { forbidNetwork } from '../src/lib/nonet.mjs';
import { loadSchema } from '../src/config.mjs';
import { validate } from '../src/lib/jsonschema.mjs';
import { Registry } from '../src/lib/metrics.mjs';
import { openRawArchive } from '../src/archive/raw.mjs';
import { emptySnapshot } from '../src/archive/snapshot.mjs';
import { applyEvents } from '../src/fetchers/follow.mjs';
import { createRtEngine, snapshotClockMs } from '../src/rt/engine.mjs';
import { replayDay } from '../src/replay/index.mjs';
import { ROOT, SLUG, at, profile, schedule, testAdapter, tripRegister, veh } from './rt-helpers.mjs';

forbidNetwork('testy RT');

const D = '2026-12-08';
const NEXT = '2026-12-09';
const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `rt-${name}-`));

/** Zdarzenia pobieracza jednej doby: odczyty co 20 s, pobrania co 10 s (każdy odczyt dwa razy). */
function scenario() {
  const ev = [];
  const t0 = at(`${D} 08:00:00`);
  ev.push({ kind: 'messages', tMs: t0 - 1000, ok: true, body: [], sha: 'm0', error: null });
  for (let t = t0; t <= at(`${D} 08:12:00`); t += 10_000) {
    if (t === at(`${D} 08:05:10`)) {
      ev.push({ kind: 'vehicles', tMs: t, ok: false, body: undefined, sha: null, error: 'timeout' });
      continue;
    }
    const read = t - 2000 - ((t - t0) % 20_000); // nowy odczyt co 20 s
    const next = read < at(`${D} 08:01`) ? '001-01' : read < at(`${D} 08:06`) ? '002-01' : read < at(`${D} 08:11`) ? '003-01' : null;
    const delay = 30 + (Math.floor((read - t0) / 60_000) % 4) * 15;
    ev.push({ kind: 'vehicles', tMs: t, ok: true, body: [
      veh({ side: '7', task: '600', read, next, delay }),
      veh({ side: '9', line: '9', variant: '9_1_0', task: 'z', read, next: '001-01', delay: 0 }),
    ] });
  }
  // Kurs po północy (24:30) — doba obsługi 8.12, plik doby 8.12 (odczyt przed 03:00).
  ev.push({ kind: 'vehicles', tMs: at(`${NEXT} 00:31:05`), ok: true, body: [veh({ side: '4', task: '700', start: '00:30:00', read: at(`${NEXT} 00:31:00`), next: '002-01', delay: 60 })] });
  ev.push({ kind: 'vehicles', tMs: at(`${NEXT} 00:36:05`), ok: true, body: [veh({ side: '4', task: '700', start: '00:30:00', read: at(`${NEXT} 00:36:00`), next: '003-01', delay: 75 })] });
  // Pierwsza próba po końcu doby z zapasem — serwer zamyka 8.12.
  ev.push({ kind: 'vehicles', tMs: at(`${NEXT} 03:06:00`), ok: false, body: undefined, sha: null, error: 'timeout' });
  return ev.map((e) => ({ sha: e.ok ? `sha-${e.tMs}` : null, error: null, ...e }));
}

/** Serwer „na bieżąco”: migawka składana regułą pobieracza i podawana silnikowi po każdej zmianie. */
function runLive(rtDir, events, registry = new Registry()) {
  const engine = createRtEngine({ profile, rtDir, registry, adapter: testAdapter });
  engine.setSchedule(schedule, { tripRegister: tripRegister(), carrierCalendar: null });
  const s = emptySnapshot(SLUG);
  for (const e of events) {
    if (applyEvents(s, [e])) engine.onSnapshot(structuredClone(s), snapshotClockMs(s));
  }
  return engine;
}

/** Archiwum surowe strumienia (format pobieracza) z tych samych zdarzeń. */
function writeRaw(rawDir, events) {
  const raw = openRawArchive(rawDir, { tz: profile.tz, operator: SLUG });
  for (const e of events) {
    const p = e.kind === 'vehicles' ? 'moving_vehicles/1' : 'msgs/1';
    raw.stream.append({ source: 'epasazer', path: p, status: e.ok ? 200 : null, body: e.ok ? e.body : undefined, error: e.ok ? null : e.error, tMs: e.tMs });
  }
  return openRawArchive(rawDir, { tz: profile.tz, operator: SLUG });
}

const readGz = (f) => zlib.gunzipSync(fs.readFileSync(f)).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('11.7: archiwum RT — wiersz na nowy odczyt, bez powtórzeń, poziom wiązania, schemat; doba spakowana po końcu', () => {
  const dir = tmp('live');
  const registry = new Registry();
  const engine = runLive(dir, scenario(), registry);
  const gz = path.join(dir, 'archive', `${D}.jsonl.gz`);
  assert.ok(fs.existsSync(gz), 'doba zamknięta i spakowana');
  assert.ok(!fs.existsSync(path.join(dir, 'archive', `${D}.jsonl`)));
  assert.equal(engine.archiveFile(D), gz);
  const rows = readGz(gz);
  const keys = rows.map((r) => `${r.vehicle_id}|${r.timestamp}`);
  assert.equal(new Set(keys).size, rows.length, 'ten sam pojazd i czas odczytu — jeden wiersz');
  assert.equal(rows.filter((r) => r.vehicle_id === '7').length, 37);
  const schema = loadSchema('rt-archive.schema.json');
  for (const r of rows) assert.deepEqual(validate(schema, r), []);
  const v7 = rows.find((r) => r.vehicle_id === '7');
  assert.equal(v7.level, 2);
  assert.deepEqual([v7.trip_id, v7.route_id, v7.route_short_name, v7.operator_trip_id, v7.block_id], ['Z1-R-1-01-0-0800', 'L1', '1', '600', '1A']);
  assert.ok(rows.filter((r) => r.vehicle_id === '9').every((r) => r.level === null && r.trip_id === null && r.reason === 'no_match'));
  const night = rows.filter((r) => r.vehicle_id === '4');
  assert.deepEqual(night.map((r) => [r.service_date, r.level, r.start_time]), [[D, 1, '24:30:00'], [D, 1, '24:30:00']]);
  assert.deepEqual(engine.archiveDays().map((d) => [d.date, d.closed]), [[D, true]]);
});

test('11.7: dziennik obserwacji — wpis na wykonanie, zamknięty z dobą, zgodny ze schematem', () => {
  const dir = tmp('obs');
  runLive(dir, scenario());
  const log = JSON.parse(fs.readFileSync(path.join(dir, 'observations', `${D}.json`), 'utf8'));
  assert.deepEqual(validate(loadSchema('observation-log.schema.json'), log), []);
  assert.equal(log.closed, true);
  assert.equal(log.day_type, 'R');
  assert.equal(log.feed_version, '2026-12-01-test');
  const byKey = Object.fromEntries(log.journeys.map((j) => [j.trip_id ?? `${j.route_short_name}|${j.variant_id}|${j.start_time}`, j]));
  assert.deepEqual(Object.keys(byKey).sort(), ['9|9_1_0|08:00:00', 'Z1-R-1-01-0-0800', 'Z1-R-1-01-0-2430']);
  const j = byKey['Z1-R-1-01-0-0800'];
  assert.equal(j.route_id, 'L1');
  assert.deepEqual([j.vehicle_ids, j.operator_trip_ids, j.block_ids, j.levels, j.readings], [['7'], ['600'], ['1A'], [2], 37]);
  assert.deepEqual(j.reported_start_times, ['08:00:00']);
  assert.deepEqual(byKey['Z1-R-1-01-0-2430'].reported_start_times, ['24:30:00']);
  assert.equal(byKey['Z1-R-1-01-0-2430'].start_time, '24:30:00');
  assert.deepEqual(byKey['Z1-R-1-01-0-2430'].levels, [1]);
  assert.equal(byKey['9|9_1_0|08:00:00'].trip_id, null);
  assert.deepEqual(byKey['9|9_1_0|08:00:00'].levels, []);
});

test('dziennik obserwacji: przy poziomie 3 obok startu z wydania jest start podany przez pojazd', () => {
  const dir = tmp('obs3');
  const engine = createRtEngine({ profile, rtDir: dir, adapter: testAdapter });
  engine.setSchedule(schedule, { tripRegister: tripRegister(), carrierCalendar: null });
  const t = at(`${D} 11:02:05`);
  engine.onSnapshot({ v: 1, operator: SLUG, attempt: { t_ms: t, result: 'ok' }, vehicles: { t_ms: t, sha: 'p3', body: [veh({ side: '8', task: 'x', line: '2', variant: '2_3_0', start: '11:01:00', read: t - 5000, next: '004-01', delay: -20 })] }, messages: null, last_ok_ms: t }, t);
  engine.closeThrough(D);
  const log = JSON.parse(fs.readFileSync(path.join(dir, 'observations', `${D}.json`), 'utf8'));
  assert.deepEqual(validate(loadSchema('observation-log.schema.json'), log), []);
  const j = log.journeys.find((x) => x.vehicle_ids.includes('8'));
  assert.deepEqual([j.levels, j.start_time, j.reported_start_times], [[3], '11:00:00', ['11:01:00']]);
  assert.equal(j.trip_id, 'Z1-R-2-01-0-1100');
});

test('11.8: punktualność — przejazd przez słupek, mediana i udział punktualnych; zestawienie zakresu', () => {
  const dir = tmp('punct');
  const engine = runLive(dir, scenario());
  const day = engine.history.day(D);
  assert.equal(day.punctuality.observation_count, 3); // 7: 001-01, 002-01; 4: 002-01
  assert.deepEqual(Object.keys(day.punctuality_by_route), ['L1']);
  assert.equal(day.closed, true);
  assert.equal(day.punctuality.punctual_percent, 100);
  const file = JSON.parse(fs.readFileSync(path.join(dir, 'punctuality', `${D}.json`), 'utf8'));
  assert.deepEqual(file, day);
  const sum = engine.history.summary(D, D);
  assert.equal(sum.observation_count, 3);
  assert.equal(sum.punctuality_by_route.L1.median, day.punctuality_by_route.L1.median);
  assert.deepEqual(engine.history.summary(D, D, { routeId: 'L1' }).punctuality, day.punctuality_by_route.L1);
  assert.equal(engine.history.summary(D, D, { routeId: 'L9' }).observation_count, 0);
  assert.deepEqual(engine.history.days().service_dates, [D]);
  assert.equal(engine.history.journeys(D).journeys.length, 3);
});

test('metryki RT: poziom wiązania, pojazdy, konflikty, kalendarz, odchyłka, punktualność ostatniej zamkniętej doby', () => {
  const dir = tmp('metrics');
  const registry = new Registry();
  const events = scenario();
  const engine = runLive(dir, events.slice(0, 20), registry);
  const now = events[19].tMs + 1000;
  const st = engine.stats(now);
  assert.deepEqual(st.levels, { 1: 0, 2: 1, 3: 0, none: 1 });
  assert.deepEqual(st.vehicles, { bound: 1, unbound: 1 });
  assert.equal(st.calendar_mismatch, 0);
  assert.equal(st.conflicts_total, 0);
  const text = registry.render();
  assert.match(text, /gtfs_binding_vehicles\{level="2",operator="zkm-ilawa"\} 1/);
  assert.match(text, /gtfs_vehicles\{operator="zkm-ilawa",state="unbound"\} 1/);
  assert.match(text, /gtfs_delay_seconds\{operator="zkm-ilawa",stat="median"\} \d+/);
  assert.match(text, /gtfs_binding_conflicts_total\{operator="zkm-ilawa"\} 0/);
  // Konflikt: drugi pojazd na tym samym wykonaniu.
  const t = now + 5000;
  engine.onSnapshot({ v: 1, operator: SLUG, attempt: { t_ms: t, result: 'ok' }, vehicles: { t_ms: t, sha: 'k', body: [veh({ side: '7', task: '600', read: t - 1000 }), veh({ side: '3', task: 'q', read: t - 2000 })] }, messages: null, last_ok_ms: t }, t);
  assert.equal(engine.stats(t).conflicts_total, 1);
  assert.match(registry.render(), /gtfs_binding_conflicts_total\{operator="zkm-ilawa"\} 1/);
  // Po zamknięciu doby: udział punktualnych ostatniej zamkniętej doby.
  const closed = runLive(tmp('metrics2'), events, registry);
  closed.stats(at(`${NEXT} 03:07`));
  assert.match(registry.render(), /gtfs_punctuality_ratio\{operator="zkm-ilawa"\} 1/);
});

test('restart po urwanym zapisie: niepełny ostatni wiersz do .fragment, start bez błędu, archiwum doby jak bez przerwy', () => {
  const events = scenario();
  const whole = tmp('whole');
  runLive(whole, events);
  const dir = tmp('restart');
  const first = createRtEngine({ profile, rtDir: dir, adapter: testAdapter });
  first.setSchedule(schedule, { tripRegister: tripRegister(), carrierCalendar: null });
  const s = emptySnapshot(SLUG);
  const feed = (engine, list) => { for (const e of list) if (applyEvents(s, [e])) engine.onSnapshot(structuredClone(s), snapshotClockMs(s)); };
  feed(first, events.slice(0, 30));
  const plain = path.join(dir, 'archive', `${D}.jsonl`);
  fs.appendFileSync(plain, '{"v":1,"service_da'); // proces zabity w pół wiersza
  const second = createRtEngine({ profile, rtDir: dir, adapter: testAdapter });
  second.setSchedule(schedule, { tripRegister: tripRegister(), carrierCalendar: null });
  assert.equal(fs.readFileSync(path.join(dir, 'archive', `${D}.jsonl.fragment`), 'utf8'), '{"v":1,"service_da\n');
  assert.ok(fs.readFileSync(plain, 'utf8').endsWith('}\n'));
  feed(second, events.slice(30));
  const rel = `archive/${D}.jsonl.gz`;
  assert.equal(Buffer.compare(fs.readFileSync(path.join(dir, rel)), fs.readFileSync(path.join(whole, rel))), 0);
});

test('odczyt doby już zamkniętej jest spóźniony: nie zmienia spakowanego pliku', () => {
  const dir = tmp('late');
  const engine = runLive(dir, scenario());
  const gz = path.join(dir, 'archive', `${D}.jsonl.gz`);
  const before = fs.readFileSync(gz);
  const t = at(`${NEXT} 03:07:00`);
  engine.onSnapshot({ v: 1, operator: SLUG, attempt: { t_ms: t, result: 'ok' }, vehicles: { t_ms: t, sha: 'late', body: [veh({ side: '5', task: 'q', start: '02:40:00', read: at(`${NEXT} 02:59:00`) })] }, messages: null, last_ok_ms: t }, t);
  assert.equal(Buffer.compare(fs.readFileSync(gz), before), 0);
  assert.ok(engine.stats(t).archive.late >= 1);
});

test('krok 13: odtworzenie z archiwum surowego = zapis na bieżąco (co do bajtu); dwa przebiegi identyczne', async () => {
  const events = scenario();
  const live = tmp('live13');
  runLive(live, events);
  const raw = writeRaw(tmp('raw13'), events);
  const outs = [tmp('replay-a'), tmp('replay-b')];
  const reports = [];
  for (const out of outs) {
    reports.push(await replayDay({ profile, raw, day: D, outRtDir: out, schedule, tripRegister: tripRegister(), carrierCalendar: null, adapter: testAdapter }));
  }
  for (const rel of [`archive/${D}.jsonl.gz`, `observations/${D}.json`, `punctuality/${D}.json`]) {
    const want = fs.readFileSync(path.join(live, rel));
    for (const out of outs) assert.equal(Buffer.compare(fs.readFileSync(path.join(out, rel)), want), 0, `${rel}: odtworzenie ≠ zapis na bieżąco`);
  }
  assert.deepEqual(reports[0], reports[1]);
  assert.equal(reports[0].feeds.tu_trip_ids_in_release, reports[0].feeds.tu_entities);
  assert.equal(reports[0].feeds.tu_without_stu, 0);
  assert.deepEqual(reports[0].archive.levels, { 1: 2, 2: 37, none: 37 });
  // Odtwarzacz nie zostawia plików innych dób.
  assert.deepEqual(fs.readdirSync(path.join(outs[0], 'archive')), [`${D}.jsonl.gz`]);
});

test('odtworzenie doby nie dotyka plików innej doby w tym samym katalogu (dwa odtworzenia naraz)', async () => {
  const out = tmp('replay-shared');
  const prev = '2026-12-07';
  fs.mkdirSync(path.join(out, 'archive'), { recursive: true });
  fs.mkdirSync(path.join(out, 'observations'), { recursive: true });
  const foreignRows = path.join(out, 'archive', `${prev}.jsonl`);
  const foreignLog = path.join(out, 'observations', `${prev}.json`);
  fs.writeFileSync(foreignRows, `${JSON.stringify({ v: 2, service_date: prev, vehicle_id: '1', timestamp: at(`${prev} 22:00`) / 1000 })}\n`);
  fs.writeFileSync(foreignLog, `${JSON.stringify({ v: 2, service_date: prev, closed: false, journeys: [] })}\n`);
  const before = [fs.readFileSync(foreignRows), fs.readFileSync(foreignLog)];
  const raw = writeRaw(tmp('raw-shared'), scenario());
  await replayDay({ profile, raw, day: D, outRtDir: out, schedule, tripRegister: tripRegister(), carrierCalendar: null, adapter: testAdapter });
  assert.equal(Buffer.compare(fs.readFileSync(foreignRows), before[0]), 0);
  assert.equal(Buffer.compare(fs.readFileSync(foreignLog), before[1]), 0);
  assert.deepEqual(fs.readdirSync(path.join(out, 'archive')).sort(), [`${prev}.jsonl`, `${D}.jsonl.gz`]);
});

test('krok 9: moduły RT, odtwarzacz i serwer nie otwierają połączeń wychodzących (przegląd źródeł)', () => {
  const dirs = ['src/rt', 'src/tides', 'src/replay', 'src/server'].map((d) => path.join(ROOT, d)).filter((d) => fs.existsSync(d));
  const forbidden = /\b(?:fetch\s*\(|https?\.(?:request|get)\s*\(|net\.(?:connect|createConnection)\s*\(|dns\.lookup|new\s+WebSocket|tls\.connect)/;
  const hits = [];
  for (const d of dirs) {
    for (const f of fs.readdirSync(d).filter((n) => n.endsWith('.mjs'))) {
      const text = fs.readFileSync(path.join(d, f), 'utf8');
      if (forbidden.test(text)) hits.push(`${path.basename(d)}/${f}`);
    }
  }
  assert.deepEqual(hits, []);
});
