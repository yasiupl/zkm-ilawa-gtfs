import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openRawArchive } from '../src/archive/raw.mjs';
import { writeSnapshot, readSnapshot } from '../src/archive/snapshot.mjs';
import { acquireLock, LockError } from '../src/lib/atomic.mjs';
import { writeZip, readZip } from '../src/lib/zip.mjs';
import { toCsv, parseCsv } from '../src/lib/csv.mjs';
import { validate } from '../src/lib/jsonschema.mjs';
import { loadInstance, loadOperator, ConfigError } from '../src/config.mjs';
import { forbidNetwork } from '../src/lib/nonet.mjs';

const TZ = 'Europe/Warsaw';
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-core-'));
const at = (s) => Date.parse(s);

test('archiwum strumienia: doba samowystarczalna, bezZmian tylko w obrębie doby', async () => {
  const dir = tmp();
  const { stream } = openRawArchive(dir, { tz: TZ, operator: 'test' });
  const body = [{ a: 1 }];
  stream.append({ source: 'epasazer', path: 'moving_vehicles/1', status: 200, body, tMs: at('2026-12-08T22:50:00Z') });
  stream.append({ source: 'epasazer', path: 'moving_vehicles/1', status: 200, body, tMs: at('2026-12-08T22:55:00Z') });
  stream.append({ source: 'epasazer', path: 'moving_vehicles/1', status: 200, body, tMs: at('2026-12-08T23:05:00Z') }); // 00:05 lokalnie — nowa doba
  stream.append({ source: 'epasazer', path: 'moving_vehicles/1', status: 503, error: 'HTTP 503', head: '<html>', tMs: at('2026-12-08T23:06:00Z') });
  const day1 = fs.readFileSync(path.join(dir, 'surowe-zywe', '2026-12-08.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const day2 = fs.readFileSync(path.join(dir, 'surowe-zywe', '2026-12-09.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(day1[0].tresc && day1[1].bezZmian);
  assert.ok(day2[0].tresc, 'pierwszy wpis nowej doby ma pełną treść');
  assert.equal(day2[1].blad, 'HTTP 503');
  const read = [];
  for await (const r of stream.read('2026-12-09')) read.push(r);
  assert.deepEqual(read.map((r) => r.ok), [true, false]);
  assert.equal(stream.closeDays('2026-12-09'), 1);
  const again = [];
  for await (const r of stream.read('2026-12-08')) again.push(r.body);
  assert.deepEqual(again, [body, body]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'surowe-zywe')).sort(), ['2026-12-08.jsonl.gz', '2026-12-09.jsonl']);
});

test('archiwum strumienia czyta stary format z bezZmian sięgającym poprzedniej doby', async () => {
  const dir = tmp();
  const z = path.join(dir, 'surowe-zywe');
  fs.mkdirSync(z, { recursive: true });
  fs.writeFileSync(path.join(z, '2026-12-07.jsonl'), `${JSON.stringify({ t: 1, zrodlo: 'ilsip', sciezka: 'msgs/1', sha: 'abc', tresc: ['x'] })}\n`);
  fs.writeFileSync(path.join(z, '2026-12-08.jsonl'), `${JSON.stringify({ t: 2, zrodlo: 'ilsip', sciezka: 'msgs/1', bezZmian: 'abc' })}\n`);
  const { stream } = openRawArchive(dir, { tz: TZ, operator: 'test', aliases: { ilsip: 'epasazer' } });
  const out = [];
  const stats = {};
  for await (const r of stream.read('2026-12-08', { stats })) out.push(r);
  assert.equal(out.length, 1);
  assert.equal(out[0].source, 'epasazer');
  assert.deepEqual(out[0].body, ['x']);
  assert.equal(stats.unresolved, 0);
});

test('magazyn dokumentów: treść raz, nieudane odpowiedzi w spisie', () => {
  const dir = tmp();
  const { documents } = openRawArchive(dir, { tz: TZ, operator: 'test' });
  const tMs = at('2026-12-08T12:00:00Z');
  const sha = documents.put({ source: 'rozklad7xp', url: 'https://x/a', status: 200, body: '<p>a</p>', tMs });
  documents.put({ source: 'rozklad7xp', url: 'https://x/a', status: 200, body: '<p>a</p>', tMs });
  documents.put({ source: 'rozklad7xp', url: 'https://x/b', status: 500, body: 'błąd serwera', tMs });
  documents.put({ source: 'rozklad7xp', url: 'https://x/c', error: 'ECONNRESET', tMs });
  const { records } = documents.records('2026-12-08');
  assert.equal(records.length, 3);
  assert.equal(records[1].poczatek, 'błąd serwera');
  assert.equal(documents.content(sha).toString(), '<p>a</p>');
  assert.deepEqual([...documents.documentsOfDay('2026-12-08').keys()], ['https://x/a']);
});

test('migawka: zapis atomowy i odczyt', () => {
  const f = path.join(tmp(), 'migawka.json');
  writeSnapshot(f, { v: 1, operator: 't', attempt: { t_ms: 1, result: 'ok' }, vehicles: { t_ms: 1, sha: 's', body: [] }, messages: null, last_ok_ms: 1 });
  assert.equal(readSnapshot(f).vehicles.t_ms, 1);
  assert.equal(readSnapshot(path.join(tmp(), 'brak.json')), null);
});

test('blokada: drugi pisarz nie startuje, zwolniona blokada wraca', () => {
  const f = path.join(tmp(), '.blokada-test');
  const a = acquireLock(f, { what: 'pobieracz' });
  assert.throws(() => acquireLock(f, { what: 'drugi' }), LockError);
  a.release();
  acquireLock(f, { what: 'trzeci' }).release();
});

test('blokada martwego procesu jest przejmowana', () => {
  const f = path.join(tmp(), '.blokada-test');
  fs.writeFileSync(f, JSON.stringify({ pid: 2 ** 22 + 7, host: os.hostname(), what: 'martwy' }));
  acquireLock(f, { what: 'nowy' }).release();
});

test('zip deterministyczny i czytelny', () => {
  const files = [{ name: 'a.txt', data: 'x\n' }, { name: 'b.txt', data: Buffer.from('ż') }];
  const one = writeZip(files, { date: '2026-09-01' });
  assert.deepEqual(one, writeZip(files, { date: '2026-09-01' }));
  assert.equal(readZip(one).get('b.txt').toString(), 'ż');
  assert.throws(() => writeZip([...files, files[0]], { date: '2026-09-01' }));
});

test('csv w obie strony', () => {
  const rows = [{ a: 'x,y', b: 'z"w' }, { a: '', b: 'q' }];
  assert.deepEqual(parseCsv(toCsv(rows, ['a', 'b'])), rows);
  assert.deepEqual(parseCsv('﻿a,b\r\n1,2\r\n'), [{ a: '1', b: '2' }]);
});

test('walidator schematów odrzuca nieobsługiwane słowa zamiast je ignorować', () => {
  assert.deepEqual(validate({ type: 'object', required: ['a'], properties: { a: { type: 'integer', minimum: 1 } } }, { a: 2 }), []);
  assert.equal(validate({ type: 'object', additionalProperties: false }, { x: 1 }).length, 1);
  assert.throws(() => validate({ dependentSchemas: {} }, {}));
});

test('konfiguracja: przykład i profil zkm-ilawa przechodzą schemat', () => {
  const cfg = loadInstance(new URL('../examples/przyklad/instance.json', import.meta.url).pathname);
  assert.equal(cfg.operators.get('zkm-ilawa').dayStartSecs, 10800);
  assert.equal(cfg.brand.official, false);
});

test('błędna konfiguracja zatrzymuje start z komunikatem', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'instance.json'), JSON.stringify({ public_url: 'x' }));
  assert.throws(() => loadInstance(path.join(dir, 'instance.json')), (e) => e instanceof ConfigError && /schematu/.test(e.message));
  fs.mkdirSync(path.join(dir, 'ops', 'zly'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'ops', 'zly', 'operator.json'), '{ nie json');
  assert.throws(() => loadOperator('zly', path.join(dir, 'ops')), ConfigError);
  assert.throws(() => loadInstance(path.join(dir, 'brak.json')), ConfigError);
});

test('polecenie z błędną konfiguracją kończy się kodem 78 i komunikatem', async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'instance.json'), '{}');
  const r = spawnSync(process.execPath, [new URL('../bin/zkm.mjs', import.meta.url).pathname, 'konfiguracja'], { env: { ...process.env, GTFS_CONFIG: path.join(dir, 'instance.json') } });
  assert.equal(r.status, 78);
  assert.match(r.stderr.toString(), /Błąd konfiguracji/);
});

test('bezpiecznik sieci: każda próba połączenia jest błędem', async () => {
  const { spawnSync } = await import('node:child_process');
  const code = 'import {forbidNetwork} from "./src/lib/nonet.mjs"; forbidNetwork("test"); try { await fetch("http://127.0.0.1:9/"); } catch (e) { process.stdout.write(e.name + ":" + e.constructor.name); }';
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url).pathname });
  assert.match(r.stdout.toString(), /NetworkForbidden/);
  assert.equal(typeof forbidNetwork, 'function');
});
