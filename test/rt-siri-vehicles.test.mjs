// SIRI-Lite (11.10) i v1/vehicles (11.9): ta sama treść co kanały GTFS-RT, identyfikatory
// w jednej postaci, daty po północy, granice zapytań; v1/vehicles pole po polu z ramką
// zdekodowaną niezależnym dekoderem (protobufjs) i z wydaniem.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forbidNetwork } from '../src/lib/nonet.mjs';
import { createRtEngine } from '../src/rt/engine.mjs';
import { siriResponse, SiriError, MAX_STOP_VISITS, DEFAULT_STOP_VISITS } from '../src/rt/siri.mjs';
import { SLUG, at, decodeFeed, profile, schedule, testAdapter, tripRegister, veh } from './rt-helpers.mjs';

forbidNetwork('testy RT');

const D = '2026-12-08';
const NEXT = '2026-12-09';
const T800 = 'Z1-R-1-01-0-0800';
const ref = (type, id) => `${SLUG}:${type}:${id}`;
const hms = (s) => [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, '0')).join(':');

function engineWith(vehicles, tMs) {
  const engine = createRtEngine({ profile, rtDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rt-siri-')), adapter: testAdapter });
  engine.setSchedule(schedule, { tripRegister: tripRegister(), carrierCalendar: null });
  engine.onSnapshot({ v: 1, operator: SLUG, attempt: { t_ms: tMs, result: 'ok' }, vehicles: { t_ms: tMs, sha: `s${tMs}`, body: vehicles }, messages: null, last_ok_ms: tMs }, tMs);
  return engine;
}

const morning = () => {
  const t = at(`${D} 08:05:05`);
  return { t, engine: engineWith([
    veh({ side: '7', task: '600', read: t - 5000, next: '002-01', delay: 90 }),
    veh({ side: '9', line: '9', variant: '9_1_0', task: 'z', read: t - 5000, next: '001-01', delay: 0 }),
  ], t) };
};

const vm = (engine, q, now) => engine.siri('vehicle-monitoring', new URLSearchParams(q), now).Siri.ServiceDelivery.VehicleMonitoringDelivery[0].VehicleActivity;
const sm = (engine, q, now) => engine.siri('stop-monitoring', new URLSearchParams(q), now).Siri.ServiceDelivery.StopMonitoringDelivery[0].MonitoredStopVisit;

test('11.10: vehicle-monitoring — tylko związane pojazdy, identyfikatory 6.5, Delay w ISO 8601, poziom wiązania', () => {
  const { t, engine } = morning();
  const acts = vm(engine, '', t + 1000);
  assert.equal(acts.length, 1);
  const routeId = schedule.trips.get(T800).route_id;
  const mvj = acts[0].MonitoredVehicleJourney;
  assert.equal(mvj.LineRef, ref('Line', routeId));
  assert.deepEqual(mvj.FramedVehicleJourneyRef, { DataFrameRef: D, DatedVehicleJourneyRef: ref('ServiceJourney', T800) });
  assert.equal(mvj.VehicleRef, ref('Vehicle', '7'));
  assert.equal(acts[0].ItemIdentifier, ref('Vehicle', '7'));
  assert.equal(mvj.Delay, 'PT1M30S');
  assert.deepEqual(mvj.Extensions, { BindingLevel: 2, BindingMethod: 'key' });
  assert.equal(mvj.MonitoredCall.StopPointRef, ref('ScheduledStopPoint', '002-01'));
  assert.equal(Date.parse(mvj.MonitoredCall.ExpectedArrivalTime) - Date.parse(mvj.MonitoredCall.AimedArrivalTime), 90_000);
  assert.match(acts[0].RecordedAtTime, /^2026-12-08T08:05:00\+01:00$/);
});

test('11.10: filtr LineRef dokładny (tylko postać 6.5); dotychczasowy parametr „linia” po numerze linii', () => {
  const { t, engine } = morning();
  const routeId = schedule.trips.get(T800).route_id;
  assert.equal(vm(engine, `LineRef=${ref('Line', routeId)}`, t).length, 1);
  assert.equal(vm(engine, `LineRef=${routeId}`, t).length, 0);
  assert.equal(vm(engine, 'LineRef=1', t).length, 0);
  assert.equal(vm(engine, `LineRef=${SLUG}:Line:1`, t).length, routeId === '1' ? 1 : 0);
  assert.equal(vm(engine, 'linia=1', t).length, 1);
  assert.equal(vm(engine, 'linia=2', t).length, 0);
});

test('11.10: stop-monitoring — te same identyfikatory co vehicle-monitoring; oczekiwany = rozkładowy + odchyłka co do sekundy', () => {
  const { t, engine } = morning();
  const now = t + 1000;
  const fromVm = vm(engine, '', now)[0].MonitoredVehicleJourney;
  for (const q of [`MonitoringRef=${ref('ScheduledStopPoint', '003-01')}`, 'MonitoringRef=003-01']) {
    const visits = sm(engine, q, now);
    const v = visits.find((x) => x.MonitoredVehicleJourney.FramedVehicleJourneyRef.DatedVehicleJourneyRef === ref('ServiceJourney', T800));
    assert.ok(v, q);
    assert.equal(v.MonitoringRef, ref('ScheduledStopPoint', '003-01'));
    const mvj = v.MonitoredVehicleJourney;
    for (const k of ['LineRef', 'FramedVehicleJourneyRef', 'VehicleRef', 'Delay', 'Extensions', 'DirectionRef', 'PublishedLineName']) assert.deepEqual(mvj[k], fromVm[k], k);
    assert.equal(mvj.Monitored, true);
    assert.equal(Date.parse(mvj.MonitoredCall.ExpectedDepartureTime) - Date.parse(mvj.MonitoredCall.AimedDepartureTime), 90_000);
    assert.match(mvj.MonitoredCall.ExpectedDepartureTime, /^2026-12-08T\d\d:\d\d:\d\d\+01:00$/);
  }
  // Słupek, który związany pojazd już minął — bez tego kursu.
  assert.ok(!sm(engine, 'MonitoringRef=001-01', now).some((x) => x.MonitoredVehicleJourney.VehicleRef === ref('Vehicle', '7')));
});

test('11.10: po północy właściwa data w czasach, a DataFrameRef = doba obsługi', () => {
  const t = at(`${NEXT} 00:31:05`);
  const engine = engineWith([veh({ side: '4', task: '700', start: '00:30:00', read: at(`${NEXT} 00:31:00`), next: '002-01', delay: 60 })], t);
  const act = vm(engine, '', t)[0].MonitoredVehicleJourney;
  assert.deepEqual(act.FramedVehicleJourneyRef, { DataFrameRef: D, DatedVehicleJourneyRef: ref('ServiceJourney', 'Z1-R-1-01-0-2430') });
  const visit = sm(engine, 'MonitoringRef=002-01', t).find((x) => x.MonitoredVehicleJourney.VehicleRef === ref('Vehicle', '4'));
  assert.equal(visit.MonitoredVehicleJourney.FramedVehicleJourneyRef.DataFrameRef, D);
  const dep = schedule.trips.get('Z1-R-1-01-0-2430').stops.find((s) => s.stop_id === '002-01').dep;
  assert.ok(dep >= 24 * 3600, 'odjazd w czasie doby obsługi po 24:00');
  assert.equal(visit.MonitoredVehicleJourney.MonitoredCall.AimedDepartureTime, `${NEXT}T${hms(dep - 24 * 3600)}+01:00`);
  assert.equal(visit.MonitoredVehicleJourney.MonitoredCall.ExpectedDepartureTime, `${NEXT}T${hms(dep - 24 * 3600 + 60)}+01:00`);
  assert.equal(visit.MonitoredVehicleJourney.Delay, 'PT1M');
});

test('11.10: błędy zapytań i limit MaximumStopVisits', () => {
  const t = at(`${D} 04:00:05`);
  const engine = engineWith([], t);
  const status = (fn) => { try { fn(); return 200; } catch (e) { assert.ok(e instanceof SiriError); return e.status; } };
  assert.equal(status(() => engine.siri('stop-monitoring', new URLSearchParams(''), t)), 400);
  assert.equal(status(() => engine.siri('stop-monitoring', new URLSearchParams('MonitoringRef=999-99'), t)), 404);
  assert.equal(status(() => engine.siri('situation-exchange', new URLSearchParams(''), t)), 404);
  assert.equal(status(() => siriResponse('stop-monitoring', new URLSearchParams('MonitoringRef=005-01'), { feeds: { bound: [], tripUpdates: null }, schedule: null, profile, nowMs: t })), 503);
  assert.ok(schedule.stopDepartures('005-01').length >= 60);
  assert.equal(sm(engine, 'MonitoringRef=005-01&MaximumStopVisits=500', t).length, MAX_STOP_VISITS);
  assert.equal(sm(engine, 'MonitoringRef=005-01', t).length, DEFAULT_STOP_VISITS);
  assert.equal(sm(engine, 'MonitoringRef=005-01&MaximumStopVisits=3', t).length, 3);
  const times = sm(engine, 'MonitoringRef=005-01&MaximumStopVisits=50', t).map((v) => Date.parse(v.MonitoredVehicleJourney.MonitoredCall.AimedDepartureTime));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.ok(sm(engine, 'MonitoringRef=005-01', t).every((v) => v.MonitoredVehicleJourney.Monitored === false && !('VehicleRef' in v.MonitoredVehicleJourney)));
});

test('11.9: v1/vehicles pole po polu = VehiclePositions i TripUpdates (protobufjs) + wydanie', () => {
  const { t, engine } = morning();
  const now = t + 1000;
  const cur = engine.current(now);
  const vp = decodeFeed(cur.vehiclePositions.pb);
  const tu = decodeFeed(cur.tripUpdates.pb);
  const view = cur.vehicles;
  assert.equal(view.count, vp.entity.length);
  assert.equal(view.vehicles.length, 2);
  assert.equal(view.timestamp, vp.header.timestamp);
  // Porządek: linia, potem numer; pojazd bez wiązania (bez linii) na początku.
  assert.deepEqual(view.vehicles.map((v) => v.vehicle_id), ['9', '7']);
  for (const v of view.vehicles) {
    const e = vp.entity.find((x) => x.vehicle.vehicle.id === v.vehicle_id).vehicle;
    assert.equal(Math.fround(v.latitude), e.position.latitude, `${v.vehicle_id}.latitude`);
    assert.equal(Math.fround(v.longitude), e.position.longitude, `${v.vehicle_id}.longitude`);
    assert.equal(v.timestamp, e.timestamp, `${v.vehicle_id}.timestamp`);
    assert.equal(v.in_service, true);
    assert.equal(v.stop_id, e.stop_id || null);
    assert.equal(v.stop_name, e.stop_id ? schedule.stops.get(e.stop_id).stop_name : null);
    const trip = e.trip?.trip_id ? e.trip : null;
    assert.equal(v.trip_id, trip?.trip_id ?? null);
    assert.equal(v.route_id, trip?.route_id ?? null);
    assert.equal(v.direction_id, trip?.direction_id ?? null);
    assert.equal(v.start_date, trip?.start_date ?? null);
    assert.equal(v.start_time, trip?.start_time ?? null);
    assert.equal(v.trip_source, trip ? 'schedule' : null);
    const st = trip ? schedule.trips.get(trip.trip_id) : null;
    assert.equal(v.route_short_name, st ? schedule.routes.get(st.route_id).route_short_name : null);
    assert.equal(v.trip_headsign, st ? st.headsign : null);
    assert.equal(v.end_time, st ? hms(st.end) : null);
    const tue = tu.entity.find((x) => x.trip_update.vehicle?.id === v.vehicle_id)?.trip_update ?? null;
    assert.equal(v.delay, tue ? tue.stop_time_update[0].departure.delay : null);
  }
  const v7 = view.vehicles.find((v) => v.vehicle_id === '7');
  assert.deepEqual([v7.trip_id, v7.delay, v7.start_time, v7.start_date], [T800, 90, '08:00:00', '20261208']);
  const v9 = view.vehicles.find((v) => v.vehicle_id === '9');
  assert.deepEqual([v9.trip_id, v9.delay, v9.trip_headsign, v9.route_short_name], [null, null, null, null]);
});
