import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as t from '../src/lib/time.mjs';
import { makeKey, parseKey, qualify, localKey, netexId, KeyError } from '../src/key.mjs';

const TZ = 'Europe/Warsaw';
const START = 3 * 3600;

test('czas lokalny nie zależy od strefy procesu', () => {
  assert.equal(t.isoLocal(Date.UTC(2026, 11, 8, 15, 10, 10), TZ), '2026-12-08T16:10:10+01:00');
  assert.equal(t.parseLocalDateTime('2026-12-08 16:10:10', TZ), Date.UTC(2026, 11, 8, 15, 10, 10));
  assert.equal(t.isoLocal(Date.UTC(2027, 6, 1, 10, 0, 0), TZ), '2027-07-01T12:00:00+02:00');
});

test('zmiana czasu: luka wiosną do przodu, podwójna godzina jesienią — wcześniejsza', () => {
  assert.equal(t.isoLocal(t.localToEpochMs('2027-03-28', 2.5 * 3600, TZ), TZ), '2027-03-28T03:30:00+02:00');
  assert.equal(t.isoLocal(t.localToEpochMs('2027-10-31', 2.5 * 3600, TZ), TZ), '2027-10-31T02:30:00+02:00');
  // doba obsługi liczona od „południa minus 12 h” — w dniu zmiany to 23:00 poprzedniego dnia
  assert.equal(t.isoLocal(t.serviceDayReferenceMs('2027-03-28', TZ), TZ), '2027-03-27T23:00:00+01:00');
});

test('doba obsługi zaczyna się o początku z profilu', () => {
  assert.equal(t.serviceDayOf(t.parseLocalDateTime('2026-12-09 02:59:59', TZ), TZ, START), '2026-12-08');
  assert.equal(t.serviceDayOf(t.parseLocalDateTime('2026-12-09 03:00:00', TZ), TZ, START), '2026-12-09');
});

test('6.7: start po północy należy do doby, w której leży bliżej chwili odczytu', () => {
  const at = (s) => t.parseLocalDateTime(s, TZ);
  assert.deepEqual(t.serviceDayForPlannedStart(at('2026-12-09 00:40:00'), '00:30:00', TZ, START), { serviceDate: '2026-12-08', startSecs: 24 * 3600 + 1800 });
  assert.deepEqual(t.serviceDayForPlannedStart(at('2026-12-08 22:20:00'), '22:15:00', TZ, START), { serviceDate: '2026-12-08', startSecs: 22 * 3600 + 900 });
  assert.deepEqual(t.serviceDayForPlannedStart(at('2026-12-09 02:55:00'), '03:10:00', TZ, START), { serviceDate: '2026-12-09', startSecs: 3 * 3600 + 600 });
  assert.deepEqual(t.serviceDayForPlannedStart(at('2026-12-09 03:05:00'), '02:58:00', TZ, START), { serviceDate: '2026-12-08', startSecs: 26 * 3600 + 58 * 60 });
  assert.equal(t.serviceDayForPlannedStart(at('2026-12-09 03:05:00'), 'zła', TZ, START), null);
});

test('daty i godziny GTFS', () => {
  assert.equal(t.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(t.weekday('2026-12-08'), 2);
  assert.equal(t.daysBetween('2026-09-01', '2027-12-31'), 486);
  assert.equal(t.formatHms(24 * 3600 + 30 * 60), '24:30:00');
  assert.equal(t.parseHms('24:30'), 88200);
  assert.equal(t.compactDate('2026-09-01'), '20260901');
  assert.equal(t.isoDuration(125), 'PT2M5S');
  assert.equal(t.isoDuration(-30), '-PT30S');
  assert.equal(t.isoDuration(0), 'PT0S');
});

test('klucz kursu: postać Z1 bajt w bajt jak w dotychczasowej implementacji, odwracalny bez tabeli', () => {
  const k = makeKey({ scheme: 'Z1', dayType: 'R', line: '3', variantNo: 3, direction: 1, startSecs: 22 * 3600 + 15 * 60 + 40 });
  assert.equal(k, 'Z1-R-3-03-1-2215');
  assert.deepEqual(parseKey(k), { scheme: 'Z1', dayType: 'R', line: '3', variantNo: 3, direction: 1, startMin: 1335, ordinal: 1, ownVariant: false });
  assert.equal(makeKey({ scheme: 'Z1', dayType: 'N', line: '1', variantNo: 3, direction: 0, startSecs: 88200 }), 'Z1-N-1-03-0-2430');
  assert.equal(parseKey('Z1-R-5-33-0-0610').ownVariant, true);
  assert.equal(qualify('zkm-ilawa', k), 'zkm-ilawa:Z1-R-3-03-1-2215');
  assert.equal(localKey('zkm-ilawa:Z1-R-3-03-1-2215'), k);
  assert.equal(netexId('zkm-ilawa', 'ServiceJourney', k), 'zkm-ilawa:ServiceJourney:Z1-R-3-03-1-2215');
  assert.throws(() => makeKey({ scheme: 'Z1', dayType: 'R', line: '3', variantNo: 3, direction: 2, startSecs: 0 }), KeyError);
  assert.throws(() => parseKey('Z1-R-3-3-1-2215'), KeyError);
  // Drugi kurs o tych samych cechach: numer od 2 na końcu, pierwszy zostaje bez numeru.
  const second = makeKey({ scheme: 'Z1', dayType: 'R', line: '3', variantNo: 2, direction: 0, startSecs: 8 * 3600 + 16 * 60, ordinal: 2 });
  assert.equal(second, 'Z1-R-3-02-0-0816-2');
  assert.equal(parseKey(second).ordinal, 2);
  assert.equal(localKey(qualify('zkm-ilawa', second)), second);
  for (const bad of ['Z1-R-3-02-0-0816-1', 'Z1-R-3-02-0-0816-02', 'Z1-R-3-02-0-0816-', 'Z1-R-3-02-0-0816-2-2']) assert.throws(() => parseKey(bad), KeyError, bad);
});

test('wynik nie zależy od TZ procesu (podproces z TZ=UTC i TZ=America/New_York)', async () => {
  const { execFileSync } = await import('node:child_process');
  const code = 'import * as t from "./src/lib/time.mjs"; process.stdout.write(JSON.stringify([t.isoLocal(1796742610000,"Europe/Warsaw"), t.parseLocalDateTime("2026-12-08 16:10:10","Europe/Warsaw"), t.serviceDayForPlannedStart(1796775600000,"00:30:00","Europe/Warsaw",10800)]))';
  const run = (TZ) => execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, TZ }, cwd: new URL('..', import.meta.url) }).toString();
  assert.equal(run('UTC'), run('America/New_York'));
  assert.equal(run('UTC'), run('Europe/Warsaw'));
});
