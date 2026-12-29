// Wiązanie pojazdu z kursem — SPEC 6.7, każdy punkt osobnym przypadkiem.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindVehicles } from '../src/rt/bind.mjs';
import { loadSchedule } from '../src/rt/schedule.mjs';
import { buildFeeds } from '../src/rt/feeds.mjs';
import { at, buildRelease, profile, schedule, snap, testAdapter, tripRegister, veh } from './rt-helpers.mjs';

const TUE = '2026-12-08'; // wtorek — typ dnia R w wydaniu
const bind = (vehicles, { carrierCalendar = null, register = tripRegister(), nowMs = at(`${TUE} 12:00`) } = {}) =>
  bindVehicles({ vehicles, schedule, tripRegister: register, carrierCalendar, nowMs, profile });
const one = (v, opts) => bind([v], opts).vehicles[0].binding;

test('wydanie: indeks z kolumną numeru kursu przewoźnika pod starą nazwą (<skrót>_course_id)', () => {
  const s = loadSchedule(buildRelease({ legacyColumn: true }), profile);
  assert.equal(s.trips.get('Z1-R-1-01-1-0900').operator_trip_id, '500');
  assert.equal(schedule.trips.get('Z1-R-1-01-1-0900').operator_trip_id, '500');
  assert.equal(schedule.dayTypeOf(TUE), 'R');
  assert.equal(schedule.dayTypeOf('2026-12-12'), 'S');
  assert.deepEqual([...schedule.servicesOn(TUE)], ['ROBOCZY']);
});

test('6.7 doba obsługi: start 00:30 to 24:30 doby poprzedniej — klucz 2430, data obsługi wczorajsza', () => {
  const b = one(veh({ task: 'x1', start: '00:30:00', read: at('2026-12-09 00:33'), next: '002-01' }));
  assert.equal(b.level, 2);
  assert.equal(b.tripId, 'Z1-R-1-01-0-2430');
  assert.equal(b.serviceDate, TUE);
  assert.equal(b.startTime, '24:30:00');
  assert.equal(b.plannedStart, '24:30:00');
});

test('6.7 doba obsługi: start przed północą odczytany po północy zostaje w dobie startu', () => {
  const b = one(veh({ task: 'x1', start: '23:50:00', read: at('2026-12-09 00:10'), variant: '1_1_0' }));
  assert.equal(b.serviceDate, TUE);
  assert.equal(b.plannedStart, '23:50:00');
});

test('6.7 typ dnia: z kalendarza przewoźnika, dla doby spoza niego — z wydania', () => {
  const v = veh({ task: 'x1', read: at(`${TUE} 08:02`) });
  assert.equal(one(v).dayType, 'R');
  assert.equal(one(v, { carrierCalendar: { days: { '2026-12-01': 'S' } } }).dayType, 'R');
  assert.equal(one(v, { carrierCalendar: { days: { [TUE]: 'R' } } }).level, 2);
});

test('6.7 rozbieżny kalendarz: typ przewoźnika ≠ wydanie zrywa poziom 2 i podnosi wskaźnik doby bieżącej', () => {
  const r = bind([veh({ task: 'x1', read: at(`${TUE} 08:02`) })], { carrierCalendar: { days: { [TUE]: 'S' } }, nowMs: at(`${TUE} 08:03`) });
  const b = r.vehicles[0].binding;
  assert.equal(b.attempts[2], 'calendar_mismatch');
  assert.notEqual(b.level, 2);
  assert.equal(r.calendar.mismatch, true);
  assert.equal(r.calendar.date, TUE);
});

test('6.7 każdy poziom wymaga usługi aktywnej w dobie obsługi', () => {
  // Sobota: klucz R nie jeździ; klucz S istnieje, ale numer zadania wskazuje kurs R.
  const sat = '2026-12-12';
  const b = one(veh({ task: '500', variant: '1_1_1', start: '09:00:00', read: at(`${sat} 09:02`) }));
  assert.equal(b.level, null);
  assert.equal(b.dayType, 'S');
  assert.equal(b.attempts[1], 'not_found'); // dla typu S numer 500 nie ma klucza
  assert.equal(b.attempts[2], 'not_in_release'); // Z1-S-1-01-1-0900 nie istnieje
  // Kurs R wskazany numerem zadania przy kalendarzu mówiącym „R” w sobotę: usługa nieaktywna.
  const c = one(veh({ task: '500', variant: '1_1_1', start: '09:00:00', read: at(`${sat} 09:02`) }), { carrierCalendar: { days: { [sat]: 'R' } } });
  assert.equal(c.attempts[1], 'service_inactive');
  assert.equal(c.level, null);
});

test('6.7 poziom 1: numer zadania → dokładnie jeden aktywny klucz z linią pojazdu', () => {
  const b = one(veh({ task: '500', variant: '1_1_1', start: '09:00:00', read: at(`${TUE} 09:01`) }));
  assert.equal(b.level, 1);
  assert.equal(b.tripId, 'Z1-R-1-01-1-0900');
  assert.equal(b.reason, 'task');
});

test('6.7 poziom 1: powtórzony numer zadania nie wybiera kursu (wiązanie schodzi na poziom 2)', () => {
  const b = one(veh({ task: '600', start: '08:00:00', read: at(`${TUE} 08:01`) }));
  assert.equal(b.attempts[1], 'ambiguous');
  assert.equal(b.level, 2);
  assert.equal(b.tripId, 'Z1-R-1-01-0-0800');
});

test('6.7 poziom 1: linia klucza inna niż pojazdu — brak wiązania na poziomie 1', () => {
  const b = one(veh({ task: '700', line: '2', variant: '2_1_0', start: '10:30:00', read: at(`${TUE} 10:31`), next: '009-99' }));
  assert.equal(b.attempts[1], 'line_mismatch');
  assert.equal(b.level, null);
});

test('6.7 poziom 1: klucz „zastąpiony” nie odpowiada numerowi zadania', () => {
  const b = one(veh({ task: '801', start: '08:00:00', read: at('2026-12-12 08:01') }));
  assert.equal(b.attempts[1], 'not_found');
  assert.equal(b.level, 2); // Z1-S-1-01-0-0800 z klucza
});

test('6.7 poziom 1: wariant własny (32–63) wiąże się przez numer zadania', () => {
  const b = one(veh({ task: '900', line: '2', variant: '2_7_0', start: '12:00:00', read: at(`${TUE} 12:01`), next: '004-01' }));
  assert.equal(b.level, 1);
  assert.equal(b.tripId, 'Z1-R-2-32-0-1200');
});

test('6.7 poziom 2: klucz z danych pojazdu musi istnieć w wydaniu', () => {
  assert.equal(one(veh({ task: 'x', start: '08:00:00', read: at(`${TUE} 08:01`) })).tripId, 'Z1-R-1-01-0-0800');
  const b = one(veh({ task: 'x', start: '08:02:00', read: at(`${TUE} 08:03`), next: '009-99' }));
  assert.equal(b.attempts[2], 'not_in_release');
  assert.equal(b.level, null);
});

test('6.7 poziom 3: jeden kandydat (linia, kierunek, start ±150 s, następny słupek na kursie) — wiązanie', () => {
  const b = one(veh({ task: 'x', line: '2', variant: '2_3_0', start: '11:01:00', read: at(`${TUE} 11:02`), next: '004-01' }));
  assert.equal(b.level, 3);
  assert.equal(b.tripId, 'Z1-R-2-01-0-1100');
  assert.equal(b.reason, 'approx');
});

test('6.7 poziom 3: następny słupek spoza kursu — brak wiązania', () => {
  const b = one(veh({ task: 'x', line: '2', variant: '2_3_0', start: '11:01:00', read: at(`${TUE} 11:02`), next: '003-01' }));
  assert.equal(b.level, null);
  assert.equal(b.attempts[3], 'none');
});

test('6.7 poziom 3: remis dwóch kandydatów — brak wiązania, bez rozstrzygania', () => {
  const b = one(veh({ task: 'x', line: '2', variant: '2_3_0', start: '10:00:30', read: at(`${TUE} 10:01`), next: '004-01' }));
  assert.equal(b.level, null);
  assert.equal(b.attempts[3], 'ambiguous');
});

test('6.7 brak wiązania: w VP tylko route_id i direction_id, bez TripUpdate i bez UNSCHEDULED', () => {
  const read = at(`${TUE} 10:01`);
  const unboundV = veh({ side: '5', task: 'x', line: '2', variant: '2_3_0', start: '10:00:30', read, next: '004-01' });
  const foreign = veh({ side: '6', task: 'x', line: '9', variant: '9_1_0', start: '10:00:00', read });
  const f = buildFeeds({ snapshot: snap([unboundV, foreign], read), schedule, tripRegister: tripRegister(), carrierCalendar: null, nowMs: read, profile, adapter: testAdapter });
  const vp = Object.fromEntries(f.vehiclePositions.entity.map((e) => [e.id, e.vehicle]));
  assert.deepEqual(vp['5'].trip, { route_id: 'L2', direction_id: 0 });
  assert.equal(vp['6'].trip, null); // linii nie ma w wydaniu
  assert.equal(f.tripUpdates.entity.length, 0);
  assert.ok(!JSON.stringify(f).includes('UNSCHEDULED'));
});

test('6.7 jedno wykonanie — jeden pojazd: nowszy odczyt wygrywa, konflikt policzony', () => {
  const r = bind([
    veh({ side: '3', task: 'x', read: at(`${TUE} 08:02:10`) }),
    veh({ side: '4', task: 'y', read: at(`${TUE} 08:02:20`) }),
  ]);
  const bySide = Object.fromEntries(r.vehicles.map((x) => [x.vehicle.side, x.binding]));
  assert.equal(bySide['4'].tripId, 'Z1-R-1-01-0-0800');
  assert.equal(bySide['3'].level, null);
  assert.equal(bySide['3'].reason, 'conflict');
  assert.deepEqual(r.conflicts, [{ tripId: 'Z1-R-1-01-0-0800', serviceDate: TUE, winner: '4', losers: ['3'] }]);
});

test('6.7 jedno wykonanie: remis czasu odczytu — kurs bez pojazdu (żadnego zgadywania)', () => {
  const read = at(`${TUE} 08:02:10`);
  const r = bind([veh({ side: '3', task: 'x', read }), veh({ side: '4', task: 'y', read })]);
  assert.ok(r.vehicles.every((x) => x.binding.level === null));
  assert.equal(r.conflicts[0].winner, null);
});

test('6.7 pojazd w służbie: linia, wariant i numer zadania — pozostałe nie trafiają do kanałów', () => {
  const read = at(`${TUE} 08:02`);
  const f = buildFeeds({
    snapshot: snap([veh({ side: '1', task: null, read }), veh({ side: '2', variant: null, read }), veh({ side: '8', line: null, read }), veh({ side: '9', read })], read),
    schedule, tripRegister: tripRegister(), carrierCalendar: null, nowMs: read, profile, adapter: testAdapter,
  });
  assert.deepEqual(f.vehiclePositions.entity.map((e) => e.id), ['9']);
});
