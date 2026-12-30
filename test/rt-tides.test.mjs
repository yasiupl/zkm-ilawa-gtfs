// Paczka TIDES zamkniętej doby (11.9) i punktualność doby — wejścia zadania nocnego:
// powtarzalna co do bajtu, tabele zgodne z przypiętymi schematami, profil pakietu danych.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forbidNetwork } from '../src/lib/nonet.mjs';
import { readZip } from '../src/lib/zip.mjs';
import { parseCsv } from '../src/lib/csv.mjs';
import { createRtEngine } from '../src/rt/engine.mjs';
import { punctualityOfDay, readClosedDay } from '../src/rt/punctuality.mjs';
import { buildTidesDay, buildTidesPackage, tidesSpec, validateTable } from '../src/tides/index.mjs';
import { ROOT, SLUG, at, buildRelease, profile, schedule, testAdapter, tripRegister, veh } from './rt-helpers.mjs';

forbidNetwork('testy RT');

const D = '2026-12-08';
const PIN_DIR = path.join(ROOT, 'schemas', 'tides');
const BRAND = { name: 'Wydawca testowy', url: 'https://example.invalid/', license: { id: 'CC-BY-4.0', name: 'Creative Commons Uznanie autorstwa 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' } };

/** Zamknięta doba w katalogu RT: pojazd związany przejeżdża kurs 08:00 (trzy słupki), drugi bez wiązania. */
function closedDay() {
  const rtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-tides-'));
  const engine = createRtEngine({ profile, rtDir, adapter: testAdapter });
  engine.setSchedule(schedule, { tripRegister: tripRegister(), carrierCalendar: null });
  for (let t = at(`${D} 07:59:05`); t <= at(`${D} 08:14:05`); t += 20_000) {
    const read = t - 5000;
    const next = read < at(`${D} 08:01`) ? '001-01' : read < at(`${D} 08:06`) ? '002-01' : read < at(`${D} 08:11`) ? '003-01' : '004-01';
    engine.onSnapshot({ v: 1, operator: SLUG, attempt: { t_ms: t, result: 'ok' }, vehicles: { t_ms: t, sha: `s${t}`, body: [
      veh({ side: '7', task: '600', read, next, delay: 40 }),
      veh({ side: '9', line: '9', variant: '9_1_0', task: 'z', read, next: '001-01', delay: 0 }),
    ] }, messages: null, last_ok_ms: t }, t);
  }
  engine.closeThrough(D);
  return { rtDir, engine };
}

const headerOf = (text) => text.replace(/^﻿/, '').split('\n')[0].replace(/\r$/, '').split(',');

test('schematy TIDES przypięte: treść plików = suma kontrolna z PIN.json', () => {
  const pin = JSON.parse(fs.readFileSync(path.join(PIN_DIR, 'PIN.json'), 'utf8'));
  const names = Object.keys(pin.sha256);
  assert.ok(names.length >= 12);
  for (const name of names) {
    const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(PIN_DIR, name))).digest('hex');
    assert.equal(sha, pin.sha256[name], name);
  }
});

test('11.9: paczka TIDES doby — powtarzalna co do bajtu, pakiet danych z przypiętymi schematami, tabele zgodne', () => {
  const { rtDir } = closedDay();
  const args = { day: D, rtDir, releaseZip: buildRelease(), release: '2026-12-01-test', profile, brand: BRAND };
  const a = buildTidesDay(args);
  const b = buildTidesDay(args);
  assert.ok(Buffer.isBuffer(a.zip));
  assert.equal(Buffer.compare(a.zip, b.zip), 0, 'dwa przebiegi — ten sam plik');
  const entries = readZip(a.zip);
  const pkg = JSON.parse(entries.get('datapackage.json').toString('utf8'));
  const spec = tidesSpec();
  assert.equal(pkg.profile, spec.profile);
  assert.equal(pkg.tides.service_date, D);
  assert.equal(pkg.tides.gtfs_feed_version, '2026-12-01-test');
  assert.equal(pkg.licenses[0].name, 'CC-BY-4.0');
  assert.deepEqual(pkg.resources.map((r) => r.name), spec.tables.map((t) => t.name));
  for (const r of pkg.resources) {
    const pinned = JSON.parse(fs.readFileSync(path.join(PIN_DIR, `${r.name}.schema.json`), 'utf8'));
    assert.deepEqual(r.schema, pinned, `${r.name}: schemat w paczce = przypięty`);
    const text = entries.get(r.path).toString('utf8');
    const rows = parseCsv(text);
    assert.equal(rows.length, r.rows, r.name);
    assert.deepEqual(validateTable(pinned, rows, headerOf(text)), [], r.name);
  }
  assert.equal(a.counts.vehicle_locations, readClosedDay(rtDir, D).length);
  assert.equal(a.counts.trips_performed, 2);
  assert.equal(a.counts.vehicles, 2);
  assert.equal(a.counts.stop_visits, 2); // 001-01, 002-01; ostatni słupek kursu nie ma „następnego”
  const visits = parseCsv(entries.get('stop_visits.csv').toString('utf8'));
  assert.deepEqual(visits.map((v) => [v.service_date, v.trip_id_performed, v.stop_id, v.vehicle_id]), [
    [D, 'Z1-R-1-01-0-0800@7', '001-01', '7'],
    [D, 'Z1-R-1-01-0-0800@7', '002-01', '7'],
  ]);
});

test('walidator tabel TIDES odrzuca złe wiersze (typ, wymagane, nagłówek)', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(PIN_DIR, 'vehicles.schema.json'), 'utf8'));
  const header = schema.fields.map((f) => f.name);
  const required = schema.fields.find((f) => f.constraints?.required);
  assert.ok(required);
  const row = Object.fromEntries(header.map((h) => [h, '']));
  assert.notDeepEqual(validateTable(schema, [row], header), []);
  assert.notDeepEqual(validateTable(schema, [], [...header].reverse()), []);
});

test('zadanie nocne: doba niezamknięta — brak paczki; punktualność doby = plik silnika', () => {
  const { rtDir } = closedDay();
  assert.equal(buildTidesDay({ day: '2026-12-07', rtDir, releaseZip: null, profile }), null);
  const p = punctualityOfDay({ day: D, rtDir, releaseZip: null, profile });
  const file = JSON.parse(fs.readFileSync(path.join(rtDir, 'punctuality', `${D}.json`), 'utf8'));
  assert.deepEqual(p, file);
  assert.equal(p.punctuality.observation_count, 2);
  assert.equal(p.punctuality.median, 40);
  assert.equal(punctualityOfDay({ day: '2026-12-07', rtDir, profile }), null);
  // Bez wydania paczka też powstaje (rozkładowe pola puste), dalej zgodna ze schematami.
  const bare = buildTidesPackage({ day: D, rows: readClosedDay(rtDir, D), schedule: null, profile });
  for (const f of bare.files.filter((x) => x.name.endsWith('.csv'))) {
    const name = f.name.replace(/\.csv$/, '');
    const pinned = JSON.parse(fs.readFileSync(path.join(PIN_DIR, `${name}.schema.json`), 'utf8'));
    assert.deepEqual(validateTable(pinned, parseCsv(f.data), headerOf(f.data)), [], name);
  }
});
