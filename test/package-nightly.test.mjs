// Zadanie nocne (13.1): budowa → bramka → wydanie → pliki pochodne, kalendarz przewoźnika,
// TIDES i punktualność zamkniętych dób; stan dla metryk; NF8 — cykl nie zmniejsza liczby plików
// w klasach A–C.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { releaseForDay } from '../src/releases/store.mjs';
import { runNightly, parseArgs as nightlyArgs, CARRIER_CALENDAR_FILE } from '../src/nightly.mjs';
import { parseArgs as buildArgs, lastPagesDay, rejectedStamp, UsageError, STATE_FILE } from '../src/build/index.mjs';
import { loadRegisters } from '../src/registers/load.mjs';
import { loadOperator, REPO_ROOT } from '../src/config.mjs';
import { openRawArchive } from '../src/archive/raw.mjs';
import { createLogger } from '../src/lib/log.mjs';
import * as S from './fixtures/package/synthetic.mjs';

const registers = loadRegisters(path.join(REPO_ROOT, 'operators', S.SLUG, 'registers'));
const profile = loadOperator(S.SLUG);
const quiet = createLogger('test', { quiet: true, sink: () => {} });

const countFiles = (dir) => Object.keys(S.treeDigest(dir)).length;

test('zadanie nocne: wydanie, kalendarz przewoźnika z rozbieżnością wobec rejestru, TIDES i punktualność zamkniętej doby, stan dla metryk', async () => {
  const cfg = S.makeInstance(S.tmpDir());
  S.seedPages(cfg);
  const rtArchive = path.join(cfg.dirs.rt, S.SLUG, 'archive');
  fs.mkdirSync(rtArchive, { recursive: true });
  fs.writeFileSync(path.join(rtArchive, '2026-12-07.jsonl.gz'), zlib.gzipSync(''));
  fs.writeFileSync(path.join(rtArchive, '2026-12-08.jsonl.gz'), zlib.gzipSync(''));
  fs.writeFileSync(path.join(rtArchive, '2026-12-09.jsonl'), '');
  const classes = ['raw', 'releases', 'rt'].map((k) => cfg.dirs[k]);
  const before = classes.map(countFiles);
  const model = S.syntheticModel(registers);
  const calls = { tides: [], punctuality: [] };
  const deps = {
    assemble: async () => model,
    externalControl: S.stubExternalControl(S.departuresOf(model)),
    tides: { buildTidesDay: async ({ day, releaseZip, release }) => { calls.tides.push([day, release, !!releaseZip]); return Buffer.from(`tides ${day}`); } },
    punctuality: { punctualityOfDay: async ({ day }) => { calls.punctuality.push(day); return { day, ratio: 1 }; } },
    carrierCalendarModule: { carrierCalendar: () => ({ days: { '2026-12-09': 'R', '2026-12-24': 'R' }, sources: [], findings: [], missing: [], stats: { responses: 2 } }) },
  };
  const r = await runNightly({ cfg, slug: S.SLUG, today: '2026-12-09', log: quiet, deps });
  assert.equal(r.code, 0);
  assert.deepEqual(r.steps.map((s) => [s.step, s.status]), [['build', 'published'], ['carrier_calendar', 'ok'], ['closed_days', 'ok']]);
  const out = path.join(cfg.dirs.out, S.SLUG);
  const cal = JSON.parse(fs.readFileSync(path.join(out, CARRIER_CALENDAR_FILE), 'utf8'));
  assert.deepEqual(cal.days, { '2026-12-09': 'R', '2026-12-24': 'R' });
  assert.deepEqual(cal.mismatches, [{ date: '2026-12-24', carrier: 'R', register: 'N' }]);
  // Doby zamknięte przed dniem zadania; doba bieżąca (.jsonl) nie.
  assert.deepEqual(calls.punctuality, ['2026-12-07', '2026-12-08']);
  assert.ok(fs.existsSync(path.join(out, 'history', '2026-12-07', 'tides.zip')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'history', '2026-12-08', 'punctuality.json'), 'utf8')), { day: '2026-12-08', ratio: 1 });
  const state = JSON.parse(fs.readFileSync(path.join(out, STATE_FILE), 'utf8'));
  assert.equal(state.gate_passed, true);
  assert.equal(state.release, r.steps[0].data.release.name);
  assert.deepEqual(state.nightly.steps.map((s) => s.step), ['build', 'carrier_calendar', 'closed_days']);
  assert.ok(state.families.some((f) => f.name === 'gtfs_gate_passed'));
  // Drugie zadanie: zamknięte doby już są — nie liczy ich od nowa; wydanie bez zmian.
  const r2 = await runNightly({ cfg, slug: S.SLUG, today: '2026-12-09', log: quiet, deps });
  assert.equal(r2.steps[0].status, 'unchanged');
  assert.equal(calls.punctuality.length, 2);
  // NF8: pełny cykl nie zmniejsza liczby plików w klasach A–C.
  classes.forEach((dir, i) => assert.ok(countFiles(dir) >= before[i], dir));
});

test('zadanie nocne: brak modułów innych właścicieli to krok „niedostępny”, nie awaria; odrzucenie daje kod 3', async () => {
  const cfg = S.makeInstance(S.tmpDir());
  S.seedPages(cfg);
  const model = S.syntheticModel(registers);
  model.trips.pop();
  const r = await runNightly({
    cfg, slug: S.SLUG, today: '2026-12-09', log: quiet,
    deps: { assemble: async () => model, externalControl: S.stubExternalControl(S.departuresOf(S.syntheticModel(registers))), tides: {}, punctuality: {}, carrierCalendarModule: {} },
  });
  assert.equal(r.code, 3);
  assert.equal(r.steps[0].status, 'rejected');
  assert.equal(r.steps.find((s) => s.step === 'closed_days').status, 'unavailable');
});

test('wydanie obowiązujące w dobie: ostatnie opublikowane przed końcem doby obsługi', () => {
  const index = { wydania: [
    { wersja: 'a', opublikowane: '2026-12-07T10:00:00.000Z' },
    { wersja: 'b', opublikowane: '2026-12-08T01:30:00.000Z' }, // 02:30 czasu lokalnego 8.12 — jeszcze doba 7.12
    { wersja: 'c', opublikowane: '2026-12-08T12:00:00.000Z' },
  ] };
  assert.equal(releaseForDay(index, '2026-12-06', profile), null);
  assert.equal(releaseForDay(index, '2026-12-07', profile).wersja, 'b');
  assert.equal(releaseForDay(index, '2026-12-08', profile).wersja, 'c');
});

test('polecenia: opcje budowy i zadania nocnego, doba stron, znacznik odrzuconej paczki w UTC', () => {
  assert.deepEqual(buildArgs(['--operator', 'x', '--day', '2026-12-08', '--today', '2026-12-09', '--no-publish']), { operators: ['x'], day: '2026-12-08', today: '2026-12-09', publish: false });
  assert.throws(() => buildArgs(['--day', '8.12.2026']), UsageError);
  assert.throws(() => buildArgs(['--nieznana']), UsageError);
  assert.deepEqual(nightlyArgs(['--skip-fetch']), { operators: [], skipFetch: true, day: null });
  assert.throws(() => nightlyArgs(['--day']), UsageError);
  assert.equal(rejectedStamp(Date.parse('2026-12-09T01:02:03.456Z')), '20261209T010203Z');
  const dir = S.tmpDir();
  const { documents } = openRawArchive(dir, { tz: profile.tz, operator: S.SLUG });
  assert.equal(lastPagesDay(documents), null);
  documents.put({ source: 'rozklad7xp', url: 'u1', status: 200, body: 'a', tMs: Date.parse('2026-12-07T10:00:00Z') });
  documents.put({ source: 'epasazer', url: 'u2', status: 200, body: 'b', tMs: Date.parse('2026-12-08T10:00:00Z') });
  assert.equal(lastPagesDay(documents), '2026-12-07', 'doba ze stronami, nie ostatnia w ogóle');
});
