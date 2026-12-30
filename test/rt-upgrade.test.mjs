// RT — przeliczenie dób zapisanych w poprzednim kształcie (`v: 1`) na nazwy z GTFS i GTFS-RT:
// bez utraty treści, z kopią oryginału, raz.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { loadDeps } from '../src/server/index.mjs';
import { upgradeRtData, upgradeRow } from '../src/rt/upgrade.mjs';
import { PUNCTUALITY_VERSION } from '../src/rt/punctuality.mjs';
import { validate } from '../src/lib/jsonschema.mjs';
import { SCHEMAS_DIR } from '../src/config.mjs';
import { startFixtureServer } from './fixtures/server/harness.mjs';
import { makeInstance, cleanup, SLUG, CLOSED_DAY, OPEN_DAY, SNAPSHOT_MS } from './fixtures/server/setup.mjs';

const KEY = 'Z1-R-3-04-0-0800';
const day0 = Date.parse(`${CLOSED_DAY}T07:00:00Z`);

const oldRow = (date, readMs, o = {}) => ({
  v: 1, service_date: date, trip: `${SLUG}:${KEY}`, level: 1, reason: 'task', vehicle: '03', line: '3', variant: '3_4_0', task: '1969', brigade: '2BA',
  lat: 53.58, lon: 19.57, delay: 30, delay_rejected: false, next_stop: '020-02', next_stop_seq: 2, planned_start: '08:00:00', start_time: '08:00:00',
  read_ms: readMs, fetched_ms: readMs + 4000, t: Math.floor(readMs / 1000) + 4, pojazdy: [{ pojazd: '03' }], ...o,
});
const unbound = { trip: null, level: null, reason: 'no_match', vehicle: '04', start_time: null, delay: null };
const oldLog = (date, closed) => ({
  v: 1, operator: SLUG, service_date: date, day_type: 'R', closed, feed_version: 'fv-test-1',
  journeys: [
    { key: KEY, trip: `${SLUG}:${KEY}`, line: '3', variant: '3_4_0', planned_start: '08:00:00', first_ms: day0, last_ms: day0 + 20000, readings: 2, vehicles: ['03'], brigades: ['2BA'], tasks: ['1969'], levels: [1], reported_starts: ['08:00:00'] },
    { key: null, trip: null, line: '3', variant: '3_4_0', planned_start: '09:00:00', first_ms: day0, last_ms: day0, readings: 1, vehicles: ['04'], brigades: [], tasks: [], levels: [] },
  ],
});
const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const CLOSED_ROWS = [oldRow(CLOSED_DAY, day0), oldRow(CLOSED_DAY, day0 + 20000, { delay: 45, next_stop: '021-01', next_stop_seq: 3 }), oldRow(CLOSED_DAY, day0, unbound)];
const OPEN_ROWS = [oldRow(OPEN_DAY, SNAPSHOT_MS - 60000)];

/** Dane RT przewoźnika w poprzednim kształcie. */
function writeOldData(rt) {
  fs.rmSync(rt, { recursive: true, force: true });
  for (const d of ['archive', 'observations', 'punctuality']) fs.mkdirSync(path.join(rt, d), { recursive: true });
  fs.writeFileSync(path.join(rt, 'archive', `${CLOSED_DAY}.jsonl.gz`), zlib.gzipSync(jsonl(CLOSED_ROWS)));
  fs.writeFileSync(path.join(rt, 'archive', `${OPEN_DAY}.jsonl`), jsonl(OPEN_ROWS));
  fs.writeFileSync(path.join(rt, 'observations', `${CLOSED_DAY}.json`), JSON.stringify(oldLog(CLOSED_DAY, true)));
  fs.writeFileSync(path.join(rt, 'observations', `${OPEN_DAY}.json`), JSON.stringify(oldLog(OPEN_DAY, false)));
  fs.writeFileSync(path.join(rt, 'punctuality', `${CLOSED_DAY}.json`), JSON.stringify({ dzien: CLOSED_DAY, razem: { obserwacji: 2 } }));
}
/** Ścieżka względna → treść wszystkich plików katalogu. */
function tree(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name)).sort().map((f) => [path.relative(dir, f), fs.readFileSync(f).toString('base64')]));
}
const rowsOf = (rt, day) => zlib.gunzipSync(fs.readFileSync(path.join(rt, 'archive', `${day}.jsonl.gz`))).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
const jsonOf = (...p) => JSON.parse(fs.readFileSync(path.join(...p), 'utf8'));
const schemaOf = (name) => jsonOf(SCHEMAS_DIR, `${name}.schema.json`);

let deps;
const made = [];
before(async () => { deps = await loadDeps(); });
after(() => made.forEach(cleanup));

function setup() {
  const inst = makeInstance();
  made.push(inst.root);
  const rt = path.join(inst.dataRoot, 'rt', SLUG);
  writeOldData(rt);
  const profile = inst.cfg.operators.get(SLUG);
  const errors = [];
  const run = () => upgradeRtData({
    profile, rtDir: rt, releases: deps.openReleases(path.join(inst.dataRoot, 'wydania', SLUG)), loadSchedule: deps.loadSchedule,
    log: { error: (what, e, ctx) => errors.push(ctx) },
  });
  return { rt, run, errors };
}

test('przeliczenie nie gubi treści, a wynik zgadza się ze schematami', () => {
  const { rt, run } = setup();
  assert.deepEqual(run(), { archive: 2, rows: 4, rows_without_route: 0, observations: 2, punctuality: 1, failed: 0 });

  const rows = rowsOf(rt, CLOSED_DAY);
  assert.deepEqual(rows[0], {
    v: 2, service_date: CLOSED_DAY, trip_id: KEY, level: 1, reason: 'task', vehicle_id: '03', route_id: 'L3', route_short_name: '3', variant_id: '3_4_0',
    operator_trip_id: '1969', block_id: '2BA', latitude: 53.58, longitude: 19.57, delay: 30, delay_rejected: false, stop_id: '020-02', current_stop_sequence: 2,
    reported_start_time: '08:00:00', start_time: '08:00:00', timestamp: day0 / 1000, fetched_ms: day0 + 4000,
  });
  assert.equal(rows.length, CLOSED_ROWS.length);
  assert.equal(rows[2].trip_id, null);
  assert.equal(rows[2].route_id, 'L3', 'linia znana także bez wiązania');
  for (const r of rows) assert.deepEqual(validate(schemaOf('rt-archive'), r), []);

  const log = jsonOf(rt, 'observations', `${CLOSED_DAY}.json`);
  assert.deepEqual(validate(schemaOf('observation-log'), log), []);
  assert.deepEqual(log.journeys[0], {
    trip_id: KEY, route_id: 'L3', route_short_name: '3', variant_id: '3_4_0', start_time: '08:00:00', first_ms: day0, last_ms: day0 + 20000, readings: 2,
    vehicle_ids: ['03'], block_ids: ['2BA'], operator_trip_ids: ['1969'], levels: [1], reported_start_times: ['08:00:00'],
  });
  assert.deepEqual([log.journeys[1].trip_id, log.journeys[1].start_time], [null, '09:00:00']);

  const stats = jsonOf(rt, 'punctuality', `${CLOSED_DAY}.json`);
  assert.equal(stats.v, PUNCTUALITY_VERSION);
  assert.equal(stats.service_date, CLOSED_DAY);
  assert.deepEqual(Object.keys(stats.punctuality_by_route), ['L3']);
});

test('oryginały zostają bajt w bajt, drugie uruchomienie nic nie zmienia', () => {
  const { rt, run } = setup();
  const old = tree(rt);
  run();
  const done = tree(rt);
  for (const [file, data] of Object.entries(old)) assert.equal(done[file.replace(/^([a-z]+)\//, '$1-v1/')], data, file);
  assert.deepEqual(run(), { archive: 0, rows: 0, rows_without_route: 0, observations: 0, punctuality: 0, failed: 0 });
  assert.deepEqual(tree(rt), done);
});

test('nieczytelny plik zostaje na miejscu i nie zatrzymuje pozostałych', () => {
  const { rt, run, errors } = setup();
  const broken = path.join(rt, 'archive', '2026-12-06.jsonl.gz');
  fs.writeFileSync(broken, 'to nie jest gzip');
  const r = run();
  assert.deepEqual([r.archive, r.observations, r.punctuality, r.failed], [2, 2, 1, 1]);
  assert.deepEqual(errors, [{ what: 'archive', file: '2026-12-06' }]);
  assert.equal(fs.readFileSync(broken, 'utf8'), 'to nie jest gzip');
});

test('nieznany kształt i niepełna sekunda są błędem, a nie domysłem', () => {
  assert.throws(() => upgradeRow({ ...CLOSED_ROWS[0], v: 7 }, null), /v7/);
  assert.throws(() => upgradeRow({ ...CLOSED_ROWS[0], read_ms: day0 + 1 }, null), /pełną sekundą/);
});

test('serwer przelicza dane przy starcie i wydaje je pod nowymi nazwami', async () => {
  const inst = makeInstance();
  made.push(inst.root);
  writeOldData(path.join(inst.dataRoot, 'rt', SLUG));
  const s = await startFixtureServer({ mode: 'real', instance: { dataRoot: inst.dataRoot } });
  try {
    for (const day of [CLOSED_DAY, OPEN_DAY]) {
      const res = await s.get(`/${SLUG}/gtfs-rt/archive/${day}.jsonl.gz`);
      const rows = zlib.gunzipSync(res.body).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(rows.length && rows.every((r) => r.v === 2 && r.trip_id !== undefined && !('trip' in r)), day);
    }
    const day = (await s.get(`/${SLUG}/v1/history/days/${CLOSED_DAY}`)).json();
    assert.ok('L3' in day.punctuality_by_route);
    const { journeys } = (await s.get(`/${SLUG}/v1/history/days/${CLOSED_DAY}/journeys`)).json();
    assert.equal(journeys[0].trip_id, KEY);
    assert.ok(s.lines.some((l) => l.includes('dane RT przeliczone')));
  } finally {
    await s.close();
  }
});
