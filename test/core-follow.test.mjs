// Podążanie za archiwum dotychczasowego pobieracza (13.1): migawka z ogona doby, bez sieci,
// treść tylko z udanych pobrań, niedokończony wiersz czeka na kolejny odczyt,
// `bezZmian` starego formatu sięgające poprzedniej doby.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFollower, applyEvents } from '../src/fetchers/follow.mjs';
import { emptySnapshot } from '../src/archive/snapshot.mjs';

const TZ = 'Europe/Warsaw';
const kindOf = (p) => (p === 'moving_vehicles/1' ? 'vehicles' : p === 'msgs/1' ? 'messages' : null);
const DATA = process.env.GTFS_TEST_DATA;

test('migawka z ogona doby: pełna treść, bezZmian, błąd i niedokończony wiersz', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-follow-'));
  const file = path.join(dir, '2026-12-08.jsonl');
  const now = Date.parse('2026-12-08T15:00:00Z');
  const f = createFollower({ dir, tz: TZ, kindOf });
  const snap = emptySnapshot('test');
  fs.writeFileSync(file, `${JSON.stringify({ t: 1796742600, zrodlo: 'x', sciezka: 'moving_vehicles/1', sha: 'a', tresc: [{ v: 1 }] })}\n`);
  assert.equal(applyEvents(snap, await f.poll(now)), true);
  assert.deepEqual(snap.vehicles.body, [{ v: 1 }]);
  fs.appendFileSync(file, `${JSON.stringify({ t: 1796742608, zrodlo: 'x', sciezka: 'moving_vehicles/1', bezZmian: 'a' })}\n`);
  fs.appendFileSync(file, `${JSON.stringify({ t: 1796742616, zrodlo: 'x', sciezka: 'moving_vehicles/1', blad: 'HTTP 503' })}\n{"t":179674`);
  applyEvents(snap, await f.poll(now));
  assert.equal(snap.attempt.result, 'error');
  assert.equal(snap.vehicles.t_ms, 1796742608000, 'treść z ostatniego udanego pobrania, nie podstawiona jako świeża');
  fs.appendFileSync(file, `2624,"zrodlo":"x","sciezka":"msgs/1","sha":"m","tresc":["k"]}\n`);
  applyEvents(snap, await f.poll(now));
  assert.deepEqual(snap.messages.body, ['k']);
});

test('stare archiwum 8.12: bezZmian z 7.12 rozwinięte, pozycje i komunikaty w migawce', { skip: !DATA && 'brak GTFS_TEST_DATA' }, async () => {
  const dir = path.join(DATA, 'surowe/zkm-ilawa/surowe-zywe');
  const f = createFollower({ dir, tz: TZ, kindOf, aliases: { ilsip: 'epasazer' } });
  const snap = emptySnapshot('zkm-ilawa');
  const events = await f.poll(Date.parse('2026-12-08T12:00:00Z'));
  applyEvents(snap, events);
  const first = events.find((e) => e.kind === 'vehicles');
  assert.ok(first, 'pierwszy odczyt pozycji rozwinięty z poprzedniej doby');
  assert.ok(events.filter((e) => e.kind === 'vehicles').length > 9000);
  assert.ok(Array.isArray(snap.vehicles.body));
  assert.ok(snap.messages, 'komunikaty w migawce');
});

test('stary zapis błędu {blad, tresc} to nieudana próba, nie świeża treść w migawce', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-follow-'));
  const file = path.join(dir, '2026-12-08.jsonl');
  const now = Date.parse('2026-12-08T15:00:00Z');
  const f = createFollower({ dir, tz: TZ, kindOf });
  const snap = emptySnapshot('test');
  fs.writeFileSync(file, [
    { t: 1796742600, sciezka: 'moving_vehicles/1', sha: 'a', tresc: [{ v: 1 }] },
    { t: 1796742608, sciezka: 'moving_vehicles/1', sha: 'e', tresc: { blad: 500, tresc: '<html>' } },
    { t: 1796742616, sciezka: 'moving_vehicles/1', bezZmian: 'e' },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  applyEvents(snap, await f.poll(now));
  assert.equal(snap.attempt.result, 'error');
  assert.equal(snap.attempt.error, 'HTTP 500');
  assert.deepEqual(snap.vehicles.body, [{ v: 1 }], 'treść z ostatniego udanego pobrania');
  assert.equal(snap.vehicles.t_ms, 1796742600000);
});
