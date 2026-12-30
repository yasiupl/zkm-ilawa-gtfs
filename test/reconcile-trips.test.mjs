// Uzgadniacz — migawka kursów z dziennika obserwacji (SPEC 8.4, 6.6, 7.1; krok 12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadOperator } from '../src/config.mjs';
import { loadRegisters } from '../src/registers/load.mjs';
import { journeyKey, tripProposals, departureEvidence } from '../src/reconcile/trips.mjs';
import { readObservationLogs } from '../src/reconcile/sources.mjs';

const F = new URL('./fixtures/reconcile/', import.meta.url).pathname;
const profile = loadOperator('test-op', path.join(F, 'operators'));
const registers = loadRegisters(path.join(F, 'operators/test-op/registers'));
const logOf = (date) => JSON.parse(fs.readFileSync(path.join(F, 'observations', `${date}.json`), 'utf8'));
const allLogs = () => ['2026-12-01', '2026-12-02', '2026-12-05'].map(logOf);
const byId = (res) => new Map(res.proposals.map((p) => [p.id, p]));

test('dzienniki z fikstur przechodzą odczyt (schemat albo kształt z kontraktu)', () => {
  const r = readObservationLogs(path.join(F, 'observations'), { operator: 'test-op' });
  assert.equal(r.logs.length, 3);
  assert.deepEqual(r.files.map((f) => [f.file, f.used]), [['2026-12-01.json', true], ['2026-12-02.json', true], ['2026-12-05.json', true]]);
  const other = readObservationLogs(path.join(F, 'observations'), { operator: 'inny' });
  assert.equal(other.logs.length, 0, 'dziennik innego przewoźnika nie wchodzi');
  assert.ok(other.problems.some((p) => p.includes('oczekiwany inny')));
});

test('klucz wykonania liczony z danych pojazdu, także po północy (6.4, 6.7)', () => {
  const log = { day_type: 'R' };
  assert.equal(journeyKey({ trip_id: null, route_short_name: '1', variant_id: '1_1_0', start_time: '06:00:00' }, log, profile).key, 'Z1-R-1-01-0-0600');
  // Start przed początkiem doby obsługi należy do doby poprzedniej: 00:30 → 2430.
  assert.equal(journeyKey({ trip_id: null, route_short_name: '1', variant_id: '1_1_1', start_time: '00:30:00' }, log, profile).key, 'Z1-R-1-01-1-2430');
  assert.match(journeyKey({ trip_id: null, route_short_name: '1', variant_id: 'zły', start_time: '06:00:00' }, log, profile).problem, /nie pasuje/);
  assert.match(journeyKey({ trip_id: null, route_short_name: '2', variant_id: '1_1_0', start_time: '06:00:00' }, log, profile).problem, /niezgodna/);
});

test('brygada i numer wchodzą z pewnością „wysoka” dopiero po progu 2 dób tego samego typu (8.4)', () => {
  const one = byId(tripProposals({ logs: [logOf('2026-12-01')], registers, profile }));
  assert.equal(one.get('trips:Z1-R-1-01-0-0600:block_id').confidence, 'niska', 'jedna doba — poniżej progu');
  assert.equal(one.get('trips:Z1-R-1-01-0-0600:operator_trip_id').confidence, 'niska');
  assert.equal([...one.values()].filter((p) => p.confidence === 'wysoka').length, 0);

  const res = tripProposals({ logs: allLogs(), registers, profile });
  const two = byId(res);
  const p = two.get('trips:Z1-R-1-01-0-0600:block_id');
  assert.equal(p.confidence, 'wysoka');
  assert.equal(p.proposed, '1A');
  assert.deepEqual(p.change, { key: 'Z1-R-1-01-0-0600', set: { block_id: '1A' }, confirmations: 2, checked_at: '2026-12-02', source: 'dziennik obserwacji: 2026-12-01, 2026-12-02' });
  assert.deepEqual(p.basis.observed, { '1A': ['2026-12-01', '2026-12-02'] }, 'podstawa: doby i wartości');
  assert.equal(p.basis.days.length, 2);
  // Kurs widziany raz (R) i raz w sobotę pod kluczem sobotnim — dwie różne migawki, obie poniżej progu.
  assert.equal(two.get('trips:Z1-R-1-01-0-0800:block_id').confidence, 'niska');
  assert.equal(two.get('trips:Z1-S-1-01-0-0800:block_id').confidence, 'niska');
  // Wartość już w rejestrze: bez propozycji (inaczej feed_version zmieniałby się bez zmiany danych).
  assert.equal(two.has('trips:Z1-R-1-01-1-0830:block_id'), false);
  assert.equal(two.get('trips:Z1-R-1-01-1-0830:operator_trip_id').confidence, 'wysoka');
  // Brygada: 0600, 1-0630, 1-0830; numer: te trzy oraz 0700 i 2-0615.
  assert.deepEqual(res.stats.passed_threshold, { block_id: 3, operator_trip_id: 5, both: 3, any: 5 });
  assert.equal(res.stats.already_in_register.block_id, 1);
  assert.deepEqual(res.stats.proposals, { wysoka: 7, niska: 5, 'tylko-człowiek': 2, informacja: 0 });
});

test('sprzeczność (dwie brygady dla klucza) → „tylko-człowiek”, dane bez zmian (8.4)', () => {
  const res = tripProposals({ logs: allLogs(), registers, profile });
  const m = byId(res);
  const across = m.get('trips:Z1-R-1-01-0-0700:block_id');
  assert.equal(across.confidence, 'tylko-człowiek');
  assert.equal(across.change, null);
  assert.match(across.reason, /1A — 2026-12-01; 1B — 2026-12-02/);
  const sameDay = m.get('trips:Z1-R-2-01-0-0615:block_id');
  assert.equal(sameDay.confidence, 'tylko-człowiek');
  assert.match(sameDay.reason, /kilka wartości w jednej dobie/);
  // Numer kursu tego samego klucza jest zgodny — sprzeczność brygady go nie blokuje.
  assert.equal(m.get('trips:Z1-R-1-01-0-0700:operator_trip_id').confidence, 'wysoka');
  assert.equal(res.conflicts.length, 2);
});

test('kurs spoza rejestru: najbliższy klucz rejestru i propozycja zastąpienia (6.6, Załącznik D)', () => {
  const res = tripProposals({ logs: allLogs(), registers, profile });
  assert.deepEqual(res.outside.map((o) => o.key), ['Z1-R-1-01-0-0901']);
  const o = res.outside[0];
  assert.equal(o.planned_start, '09:01');
  assert.deepEqual(o.nearest_register_keys.map((k) => [k.key, k.start_difference_min, k.operator_trip_id]), [['Z1-R-1-01-0-0900', -1, '104']]);
  const rep = byId(res).get('trips:Z1-R-1-01-0-0900:replace');
  assert.equal(rep.confidence, 'niska', 'bez rozkładu przystankowego nie wiadomo, czy zmienił się rozkład');
  assert.deepEqual(rep.proposed, { status: 'zastąpiony', successor: 'Z1-R-1-01-0-0901', replaced_on: '2026-12-01' });
  assert.equal(rep.change.add.operator_trip_id, '104');
  assert.equal(rep.change.add.block_id, '4D', 'brygada następcy po progu');

  // Rozkład przystankowy ma nowy start, a nie ma starego — zmiana rozkładu potwierdzona.
  const confirmed = { startsNear: (line, stop, dayType, secs) => ({ exact: secs === 9 * 3600 + 60, near: [] }) };
  assert.equal(byId(tripProposals({ logs: allLogs(), registers, profile, timetable: confirmed })).get('trips:Z1-R-1-01-0-0900:replace').confidence, 'wysoka');
  // Rozkład ma nadal stary start — rozbieżność systemu tablic, nie zmiana rozkładu.
  const old = { startsNear: (line, stop, dayType, secs) => ({ exact: secs === 9 * 3600, near: [] }) };
  const human = byId(tripProposals({ logs: allLogs(), registers, profile, timetable: old })).get('trips:Z1-R-1-01-0-0900:replace');
  assert.equal(human.confidence, 'tylko-człowiek');
  assert.equal(human.change, null);
});

test('odjazdy systemu tablic: dodatkowy dowód numeru, sprzeczność zatrzymuje propozycję (7.1)', () => {
  const dep = (time, number, stop = '004-02', variant = '1_1_1') => ({ date: '2026-12-01', dayType: 'R', stopId: stop, line: '1', variantId: variant, operatorTripId: number, time });
  const ev = departureEvidence([dep('07:30:00', '205'), dep('07:30:00', '205'), dep('06:31:00', '201', '003-02')], registers.variants, profile);
  assert.equal(ev.total, 2, 'ta sama odpowiedź pobrana dwa razy to jedno świadectwo');
  assert.deepEqual([...ev.exact.keys()], ['Z1-R-1-01-1-0730'], 'klucz wprost tylko z pierwszego słupka wariantu');

  const res = byId(tripProposals({ logs: allLogs(), registers, profile, departures: [dep('07:30:00', '205'), dep('06:30:00', '999')] }));
  const info = res.get('trips:Z1-R-1-01-1-0730:operator_trip_id');
  assert.equal(info.confidence, 'informacja', 'bez obserwacji numer nie wchodzi do migawki');
  const clash = res.get('trips:Z1-R-1-01-1-0630:operator_trip_id');
  assert.equal(clash.confidence, 'tylko-człowiek');
  assert.match(clash.reason, /odjazdy systemu tablic podają numer 999, obserwowano 201/);
});

test('numer przewoźnika zajęty przez inny aktywny klucz tego typu dnia → „tylko-człowiek”', () => {
  const log = { v: 2, operator: 'test-op', service_date: '2026-12-03', day_type: 'R', closed: true, journeys: [
    { trip_id: 'Z1-R-1-01-0-0800', route_id: 'L1', route_short_name: '1', variant_id: '1_1_0', start_time: '08:00:00', vehicle_ids: ['7'], block_ids: ['2B'], operator_trip_ids: ['104'], levels: [2] },
  ] };
  const p = byId(tripProposals({ logs: [log], registers, profile })).get('trips:Z1-R-1-01-0-0800:operator_trip_id');
  assert.equal(p.confidence, 'tylko-człowiek');
  assert.match(p.reason, /numer 104 ma w rejestrze inny aktywny kurs: Z1-R-1-01-0-0900/);
});

test('kurs związany w przybliżeniu (poziom 3): tożsamość ze startu według pojazdu z archiwum, nie z wydania', () => {
  // Dziennik przy wiązaniu podaje start z wydania (09:00), pojazd jedzie ze startem 09:01.
  const log = { v: 2, operator: 'test-op', service_date: '2026-12-03', day_type: 'R', closed: true, journeys: [
    { trip_id: 'Z1-R-1-01-0-0900', route_id: 'L1', route_short_name: '1', variant_id: '1_1_0', start_time: '09:00:00', first_ms: 1000, last_ms: 5000, readings: 5, vehicle_ids: ['15'], block_ids: ['4D'], operator_trip_ids: ['104'], levels: [3] },
  ] };
  const vehicles = [
    { serviceDate: '2026-12-03', variantId: '1_1_0', side: '15', startSecs: 9 * 3600 + 60, tMin: 900, tMax: 5100 },
    { serviceDate: '2026-12-03', variantId: '1_1_0', side: '15', startSecs: 11 * 3600, tMin: 90000, tMax: 95000 }, // inny przejazd tego pojazdu
  ];
  const res = tripProposals({ logs: [log], registers, profile, vehicles });
  assert.deepEqual(res.outside.map((o) => o.key), ['Z1-R-1-01-0-0901']);
  assert.deepEqual(res.anomalies.binding_mismatch.map((s) => [s.bound, s.key, s.vehicle_start]), [['Z1-R-1-01-0-0900', 'Z1-R-1-01-0-0901', '09:01:00']]);
  assert.deepEqual(res.stats.vehicle_starts, { matched: 1, differs: 1, ambiguous: 0 });
  // Bez przejazdów z archiwum zostaje start z dziennika.
  assert.deepEqual(tripProposals({ logs: [log], registers, profile }).outside, []);
});
