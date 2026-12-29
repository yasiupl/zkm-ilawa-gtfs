// Kalendarz przewoźnika (8.3) z odpowiedzi `departures/date` zapisanych w archiwum: magazyn
// dokumentów (pobieracz) i archiwum strumienia pierwszej implementacji (adapter zgodności).
// Sprzeczne odpowiedzi dla jednej doby to ustalenie, nie zgadywanie.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOperator } from '../src/config.mjs';
import { archiveFor } from '../src/archive/raw.mjs';
import { carrierCalendar, departuresDateOf, streamDayTypeObservations } from '../src/carrier-calendar.mjs';
import { epasazerUrl } from '../src/adapters/epasazer/fetch.mjs';

const profile = loadOperator('zkm-ilawa');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-kalendarz-'));
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/sources/${name}`, import.meta.url), 'utf8'));
const dd = fixture('departures_date.json');
const entry = (type, stop = '08202') => ({ ...dd['2026-12-12'][0], stop_point_id: stop, day_type_id: type });
const pathOf = (stop, date) => `departures/date/1/${stop}/${date.replaceAll('-', '')}`;
const at = (iso) => Date.parse(iso);

test('doba zapytania z adresu: tylko departures/date tego przewoźnika', () => {
  assert.equal(departuresDateOf('departures/date/1/00501/20261208', '1'), '2026-12-08');
  assert.equal(departuresDateOf(epasazerUrl(profile, 'departures/date/1/00501/20261208'), '1'), '2026-12-08');
  assert.equal(departuresDateOf('departures/date/2/00501/20261208', '1'), null, 'inny przewoźnik');
  assert.equal(departuresDateOf('departures/nearest/1/00501', '1'), null);
  assert.equal(departuresDateOf('departures/date/1/00501/20261399', '1'), null, 'nie ma takiej doby');
  assert.equal(departuresDateOf(null, '1'), null);
});

test('magazyn dokumentów: zgodne odpowiedzi, sprzeczność, odpowiedź mieszana, typ spoza profilu, brak danych', () => {
  const dir = tmp();
  const { documents } = archiveFor(dir, profile);
  const put = (p, body, { tMs = at('2026-12-08T02:00:00Z'), status = 200, error = null } = {}) => documents.put({
    source: 'epasazer', url: epasazerUrl(profile, p), params: { path: p }, type: 'application/json', status, error,
    body: JSON.stringify(body), tMs,
  });
  put(pathOf('08202', '2026-12-08'), dd['2026-12-08']);
  put(pathOf('00200', '2026-12-08'), [entry('R', '00200')]);
  put(pathOf('08202', '2026-12-09'), [entry('R')]);
  put(pathOf('00200', '2026-12-09'), [entry('S', '00200')]); // sprzeczność
  put(pathOf('08202', '2026-12-10'), [entry('R'), entry('N')]); // odpowiedź mieszana
  put(pathOf('08202', '2026-12-11'), [entry('X')]); // typ spoza profilu
  put(pathOf('08202', '2026-12-12'), dd['2026-12-12']);
  put(pathOf('08202', '2026-12-12'), dd['2026-12-12'], { tMs: at('2026-12-09T02:00:00Z') }); // ta sama treść następnego dnia
  put(pathOf('08202', '2026-12-13'), []); // pusto — doba bez typu
  put(pathOf('08202', '2026-12-14'), [entry('S')], { status: 500, error: 'HTTP 500' }); // nieudana nie jest dowodem
  put('departures/date/2/08202/20261214', [entry('R')]); // inny przewoźnik
  documents.put({ source: 'rozklad7xp', url: 'http://127.0.0.1/departures/date/1/08202/20261214', status: 200, body: JSON.stringify([entry('R')]), tMs: at('2026-12-08T02:00:00Z') });

  const cal = carrierCalendar(documents, { from: '2026-12-08', to: '2026-12-14' }, profile);
  assert.deepEqual(cal.days, { '2026-12-08': 'R', '2026-12-11': 'X', '2026-12-12': 'S' });
  assert.deepEqual(cal.missing, ['2026-12-09', '2026-12-10', '2026-12-13', '2026-12-14']);
  const kinds = cal.findings.map((f) => `${f.kind}:${f.day}`).sort();
  assert.deepEqual(kinds, ['conflict:2026-12-09', 'mixed_response:2026-12-10', 'unknown_day_type:2026-12-11']);
  const conflict = cal.findings.find((f) => f.kind === 'conflict');
  assert.deepEqual(conflict.observations.map((o) => o.day_type), ['R', 'S']);
  assert.ok(conflict.observations.every((o) => o.sources.length === 1 && o.sources[0].sha));
  assert.deepEqual(cal.sources.filter((s) => s.day === '2026-12-08').map((s) => s.url), [
    epasazerUrl(profile, pathOf('00200', '2026-12-08')), epasazerUrl(profile, pathOf('08202', '2026-12-08')),
  ]);
  assert.equal(cal.sources.filter((s) => s.day === '2026-12-12').length, 1, 'ta sama treść pod tym samym adresem to jeden dowód');
  assert.deepEqual(cal.stats, { responses: 8, with_day_type: 7, empty: 1, unreadable: 0 });

  // Doby spoza zakresu i spisy sprzed `scanFrom` nie wchodzą.
  const narrow = carrierCalendar(documents, { from: '2026-12-12', to: '2026-12-12', scanFrom: '2026-12-09' }, profile);
  assert.deepEqual(narrow.days, { '2026-12-12': 'S' });
  assert.equal(narrow.stats.responses, 1);
});

test('adapter zgodności: departures/date ze strumienia pierwszej implementacji, z błędami po staremu', async () => {
  const dir = tmp();
  const zywe = path.join(dir, 'surowe-zywe');
  fs.mkdirSync(zywe, { recursive: true });
  const rec = (t, sciezka, extra) => JSON.stringify({ t, zrodlo: 'ilsip', przewoznik: 'zkm-ilawa', sciezka, ...extra });
  fs.writeFileSync(path.join(zywe, '2026-12-08.jsonl'), [
    rec(1796702908, pathOf('08202', '2026-12-12'), { sha: 'a', tresc: dd['2026-12-12'] }),
    rec(1796702916, pathOf('08202', '2026-12-12'), { bezZmian: 'a' }),
    rec(1796702924, pathOf('08202', '2026-12-13'), { sha: 'b', tresc: dd['2026-12-13'] }),
    rec(1796702932, pathOf('08202', '2026-12-14'), { sha: 'c', tresc: { blad: 500, tresc: '<html>' } }),
    rec(1796702940, pathOf('08202', '2026-12-15'), { blad: 'HTTP 502' }),
    rec(1796702948, 'moving_vehicles/1', { sha: 'd', tresc: [] }),
    '',
  ].join('\n'));
  const { stream } = archiveFor(dir, profile);
  const obs = await streamDayTypeObservations(stream, {}, profile);
  assert.deepEqual(obs.map((o) => [o.date, o.dayType, o.archive]), [
    ['2026-12-12', 'S', 'stream'], ['2026-12-12', 'S', 'stream'], ['2026-12-13', 'N', 'stream'],
  ]);
  const cal = carrierCalendar(null, { from: '2026-12-12', to: '2026-12-15', observations: obs }, profile);
  assert.deepEqual(cal.days, { '2026-12-12': 'S', '2026-12-13': 'N' });
  assert.deepEqual(cal.missing, ['2026-12-14', '2026-12-15']);
  assert.deepEqual(cal.sources.map((s) => s.archive), ['stream', 'stream']);
  assert.equal(cal.stats.responses, 2);

  // Strumień i magazyn dokumentów mówią co innego o tej samej dobie — ustalenie, bez typu.
  const { documents } = archiveFor(dir, profile);
  documents.put({ source: 'epasazer', url: epasazerUrl(profile, pathOf('00200', '2026-12-13')), status: 200, body: JSON.stringify([entry('R', '00200')]), tMs: at('2026-12-12T02:00:00Z') });
  const both = carrierCalendar(documents, { from: '2026-12-12', to: '2026-12-13', observations: obs }, profile);
  assert.deepEqual(both.days, { '2026-12-12': 'S' });
  assert.equal(both.findings[0].kind, 'conflict');
  assert.equal(both.findings[0].day, '2026-12-13');
});
