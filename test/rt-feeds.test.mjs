// Kanały GTFS-RT (11.2–11.6): dekodowanie niezależnym dekoderem z oficjalnego .proto,
// nagłówek, TripUpdate z ≥ 1 StopTimeUpdate, trip_id z wydania, czas życia ramki, alerty.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { encodeFeed, ProtobufError } from '../src/lib/protobuf.mjs';
import { buildFeeds, encodeFeeds } from '../src/rt/feeds.mjs';
import { createRtEngine } from '../src/rt/engine.mjs';
import { Registry } from '../src/lib/metrics.mjs';
import { ROOT, at, decodeFeed, profile, schedule, snap, testAdapter, tripRegister, veh } from './rt-helpers.mjs';
import os from 'node:os';

const TUE = '2026-12-08';
const READ = at(`${TUE} 08:02:00`);
const FETCH = READ + 5000;
const fleet = () => [
  veh({ side: '7', task: '600', delay: 90, read: READ, next: '002-01' }), // poziom 2, następny słupek na kursie
  veh({ side: '8', task: 'x', line: '2', variant: '2_3_0', start: '10:00:30', read: READ, next: '004-01', delay: -20 }), // remis na poziomie 3 — bez wiązania
  veh({ side: '9', task: '500', variant: '1_1_1', start: '09:00:00', read: READ, next: null, delay: 10 }), // poziom 1 bez następnego słupka
];
const feedsAt = (nowMs, vehicles = fleet(), messages = []) => buildFeeds({
  snapshot: snap(vehicles, FETCH, { messages }), schedule, tripRegister: tripRegister(), carrierCalendar: null, nowMs, profile, adapter: testAdapter,
});
const near = (a, b) => Math.fround(a) === Math.fround(b);

test('11.6: każdy kanał dekoduje protobufjs z oficjalnego gtfs-realtime.proto; JSON to ta sama wiadomość', () => {
  const enc = encodeFeeds(feedsAt(FETCH));
  for (const name of ['vehiclePositions', 'tripUpdates', 'alerts']) {
    const d = decodeFeed(enc[name].pb);
    assert.equal(d.header.gtfs_realtime_version, '2.0');
    assert.equal(d.header.incrementality, 'FULL_DATASET');
    assert.equal(d.header.timestamp, Math.floor(FETCH / 1000), 'timestamp = czas pobrania migawki');
    assert.equal(d.header.feed_version, '2026-12-01-test');
    assert.deepEqual(d.header, enc[name].json.header);
    assert.equal((d.entity ?? []).length, enc[name].json.entity.length);
  }
  const vp = decodeFeed(enc.vehiclePositions.pb);
  const json = enc.vehiclePositions.json;
  vp.entity.forEach((e, i) => {
    const j = json.entity[i];
    assert.equal(e.id, j.id);
    assert.ok(near(e.vehicle.position.latitude, j.vehicle.position.latitude));
    assert.deepEqual({ ...e.vehicle, position: null }, { ...j.vehicle, position: null });
  });
});

test('11.3: VehiclePositions — numer boczny jako id i label, opis kursu, następny słupek, czas odczytu', () => {
  const vp = decodeFeed(encodeFeeds(feedsAt(FETCH)).vehiclePositions.pb);
  const byId = Object.fromEntries(vp.entity.map((e) => [e.id, e.vehicle]));
  assert.deepEqual(Object.keys(byId).sort(), ['7', '8', '9']);
  assert.deepEqual(byId['7'].vehicle, { id: '7', label: '7' });
  assert.deepEqual(byId['7'].trip, { trip_id: 'Z1-R-1-01-0-0800', route_id: 'L1', direction_id: 0, start_time: '08:00:00', start_date: '20261208', schedule_relationship: 'SCHEDULED' });
  assert.equal(byId['7'].stop_id, '002-01');
  assert.equal(byId['7'].current_stop_sequence, 2);
  assert.equal(byId['7'].current_status, 'IN_TRANSIT_TO');
  assert.equal(byId['7'].timestamp, Math.floor(READ / 1000));
  assert.equal(byId['7'].position.bearing, undefined);
  assert.equal(byId['7'].position.speed, undefined);
  assert.equal(byId['9'].stop_id, undefined, 'słupek tylko, gdy leży na związanym kursie');
  assert.deepEqual(byId['8'].trip, { route_id: 'L2', direction_id: 0 });
});

test('11.4: TripUpdate — każdy trip_id istnieje w wydaniu, każdy ma ≥ 1 StopTimeUpdate z odchyłką', () => {
  const tu = decodeFeed(encodeFeeds(feedsAt(FETCH)).tripUpdates.pb);
  assert.equal(tu.entity.length, 1, 'pojazd bez wiązania i pojazd bez słupka na kursie nie mają TripUpdate');
  for (const e of tu.entity) {
    assert.ok(schedule.trips.has(e.trip_update.trip.trip_id));
    assert.ok(e.trip_update.stop_time_update.length >= 1);
    const stu = e.trip_update.stop_time_update[0];
    assert.deepEqual(stu, { stop_sequence: 2, stop_id: '002-01', arrival: { delay: 90 }, departure: { delay: 90 }, schedule_relationship: 'SCHEDULED' });
    assert.deepEqual(e.trip_update.vehicle, { id: '7', label: '7' });
    assert.equal(e.trip_update.timestamp, Math.floor(READ / 1000));
  }
});

test('11.4: odchyłka odrzucona (> 2 h) — pojazd ma tylko pozycję', () => {
  const v = veh({ side: '7', task: '600', delay: null, read: READ });
  v.delayRejected = true;
  const f = feedsAt(FETCH, [v]);
  assert.equal(f.vehiclePositions.entity.length, 1);
  assert.equal(f.tripUpdates.entity.length, 0);
});

test('11.2: pojazd znika 120 s po SWOIM odczycie (nie po pobraniu)', () => {
  assert.equal(feedsAt(READ + 120_000).vehiclePositions.entity.length, 3);
  const later = feedsAt(READ + 120_001);
  assert.equal(later.vehiclePositions.entity.length, 0);
  assert.equal(later.tripUpdates.entity.length, 0);
  assert.equal(later.stats.stale, 3);
  // Starszy odczyt w tej samej migawce znika wcześniej.
  const mixed = feedsAt(READ + 100_000, [veh({ side: '1', read: READ - 30_000 }), veh({ side: '2', task: 'q', read: READ })]);
  assert.deepEqual(mixed.vehiclePositions.entity.map((e) => e.id), ['2']);
});

test('11.2: pobieracz stoi — kanały pustoszeją w ≤ 120 s, a snapshot_age_s rośnie', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-feeds-'));
  const engine = createRtEngine({ profile, rtDir: dir, registry: new Registry(), adapter: testAdapter });
  engine.setSchedule(schedule, { tripRegister: tripRegister(), carrierCalendar: null });
  engine.onSnapshot(snap(fleet(), FETCH), FETCH);
  const a = engine.stats(FETCH + 10_000);
  assert.equal(a.vehicles.bound + a.vehicles.unbound, 3);
  assert.equal(engine.current(FETCH + 10_000).vehiclePositions.json.entity.length, 3);
  // Brak nowych migawek: po 120 s od odczytów nie ma pojazdów, wiek migawki rośnie.
  const b = engine.stats(READ + 120_001);
  assert.equal(b.vehicles.bound + b.vehicles.unbound, 0);
  assert.equal(decodeFeed(engine.current(READ + 120_001).vehiclePositions.pb).entity, undefined);
  assert.ok(b.snapshot_age_s > a.snapshot_age_s);
  assert.equal(engine.stats(FETCH + 600_000).snapshot_age_s, 600);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('11.5: alerty — TranslatedString z językiem, agency_id z wydania, linia/słupek gdy wskazane; pusty kanał poprawny', () => {
  const empty = encodeFeeds(feedsAt(FETCH, fleet(), []));
  assert.equal(decodeFeed(empty.alerts.pb).entity, undefined);
  assert.deepEqual(empty.alerts.json.entity, []);
  const msgs = [
    { id: 'a1', text: 'Utrudnienia w ruchu\nObjazd ulicą Testową', title: null, lang: null, start_ms: at(`${TUE} 06:00`), end_ms: null, lines: [], stops: [] },
    { id: 'a2', text: 'Linia 2 bez zmian', title: 'Zmiana', lang: 'pl', start_ms: null, end_ms: null, lines: ['2'], stops: ['004-01', '999-99'] },
  ];
  const d = decodeFeed(encodeFeeds(feedsAt(FETCH, fleet(), msgs)).alerts.pb);
  const [a1, a2] = d.entity;
  assert.equal(a1.id, 'alert-a1');
  assert.deepEqual(a1.alert.informed_entity, [{ agency_id: 'AG_TEST' }]);
  assert.deepEqual(a1.alert.header_text, { translation: [{ text: 'Utrudnienia w ruchu', language: profile.agency.lang }] });
  assert.equal(a1.alert.description_text.translation[0].text, 'Utrudnienia w ruchu\nObjazd ulicą Testową');
  assert.equal(a1.alert.cause, 'UNKNOWN_CAUSE');
  assert.equal(a1.alert.effect, 'UNKNOWN_EFFECT');
  assert.deepEqual(a1.alert.communication_period, [{ start: Math.floor(at(`${TUE} 06:00`) / 1000) }]);
  assert.deepEqual(a2.alert.informed_entity, [{ route_id: 'L2' }, { stop_id: '004-01' }]);
  assert.equal(a2.alert.header_text.translation[0].text, 'Zmiana');
  assert.ok(!JSON.stringify(d).includes('[object Object]'));
});

test('koder: napis jako obiekt, nieznane pole i brak pola wymaganego to wyjątek (nie „[object Object]”)', () => {
  const header = { gtfs_realtime_version: '2.0', incrementality: 'FULL_DATASET', timestamp: 1 };
  assert.throws(() => encodeFeed({ header, entity: [{ id: 'x', alert: { header_text: { pl: 'x' } } }] }), ProtobufError);
  assert.throws(() => encodeFeed({ header: { ...header, bogus: 1 }, entity: [] }), ProtobufError);
  assert.throws(() => encodeFeed({ header: { incrementality: 'FULL_DATASET' }, entity: [] }), ProtobufError);
  assert.throws(() => encodeFeed({ header: { ...header, incrementality: 'NOPE' }, entity: [] }), ProtobufError);
});

test('kanały są funkcją (migawka, wydanie, chwila): te same wejścia — te same bajty', () => {
  const a = encodeFeeds(feedsAt(FETCH + 1000));
  const b = encodeFeeds(feedsAt(FETCH + 1000));
  for (const k of ['vehiclePositions', 'tripUpdates', 'alerts']) assert.equal(Buffer.compare(a[k].pb, b[k].pb), 0);
});

test('parser adaptera (ŹRÓDŁA) na fiksturze moving_vehicles: pojazdy w służbie trafiają do VP', () => {
  const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/sources/moving_vehicles.json'), 'utf8'));
  const f = buildFeeds({ snapshot: snap(fx.body, fx.t_ms), schedule: null, tripRegister: null, carrierCalendar: null, nowMs: fx.t_ms, profile });
  assert.ok(f.vehiclePositions.entity.length > 0);
  const d = decodeFeed(encodeFeeds(f).vehiclePositions.pb);
  const ids = d.entity.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, 'identyfikator encji unikalny w wiadomości');
  assert.ok(ids.every((id) => !/^0\d/.test(id)), 'numer boczny w postaci kanonicznej');
  assert.ok(!JSON.stringify(d).includes('TEST 00000'), 'tablice tylko za zgodą profilu');
});
