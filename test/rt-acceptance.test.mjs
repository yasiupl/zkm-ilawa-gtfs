// Test odbiorczy RT na archiwum 7–8.12.2026 (`GTFS_TEST_DATA`, tylko do odczytu): odtworzenie
// doby 8.12 z wydaniem obowiązującym i rejestrami z repozytorium. Kryteria: 100% trip_id z
// TripUpdates w wydaniu, każdy TripUpdate ma odjazd/przyjazd na słupku, wiązanie na każdym
// poziomie, wiersze archiwum i dziennik zgodne ze schematami, przybliżone wiązanie kursów
// spoza rejestru widoczne w dzienniku (start pojazdu obok startu z wydania).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { forbidNetwork } from '../src/lib/nonet.mjs';
import { loadInstance, loadSchema, REPO_ROOT } from '../src/config.mjs';
import { createLogger } from '../src/lib/log.mjs';
import { validate } from '../src/lib/jsonschema.mjs';
import { main, EXIT_EXISTS } from '../src/replay/index.mjs';

forbidNetwork('test odbiorczy RT');

const DATA = process.env.GTFS_TEST_DATA;
const SLUG = 'zkm-ilawa';
const D = '2026-12-08';
const RAW = DATA ? path.join(DATA, 'surowe') : null;
const RELEASE = DATA ? path.join(DATA, 'wydania-14-200', 'releases', '2026-09-01-74ef2fe432.zip') : null;
const ready = Boolean(RAW && fs.existsSync(path.join(RAW, SLUG)) && fs.existsSync(RELEASE));

function instance() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-rt-odb-'));
  const dirs = { raw: RAW, releases: path.join(root, 'wydania'), rt: path.join(root, 'rt'), out: path.join(root, 'wyniki') };
  for (const d of [dirs.releases, dirs.rt, dirs.out]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'instance.json'), JSON.stringify({
    public_url: 'http://127.0.0.1:8742', brand: path.join(REPO_ROOT, 'examples/przyklad/brand.json'), operators: [SLUG], default_operator: SLUG,
    dirs, modules: { siri: true, netex: false }, sunset: '2027-06-30', listen: { host: '127.0.0.1', port: 8742 },
  }));
  return { root, cfg: loadInstance(path.join(root, 'instance.json')) };
}

test('odbiór RT: odtworzenie 8.12 — TripUpdates w wydaniu, wiązanie na trzech poziomach, schematy, kursy spoza rejestru', { skip: !ready && 'brak GTFS_TEST_DATA z archiwum 7–8.12 i wydaniem 2026-09-01-74ef2fe432', timeout: 600_000 }, async () => {
  const env = instance();
  const out = path.join(env.root, 'odtworzenie');
  const args = ['--operator', SLUG, '--day', D, '--out', out, '--release', RELEASE];
  const log = createLogger('test', { sink: () => {} });
  assert.equal(await main(args, { cfg: env.cfg, log, out: () => {} }), 0);
  const rep = JSON.parse(fs.readFileSync(path.join(out, SLUG, 'replay', `${D}.json`), 'utf8'));

  // 100% trip_id z TripUpdates w wydaniu; każdy TripUpdate ze StopTimeUpdate.
  assert.ok(rep.feeds.tu_entities > 1000);
  assert.equal(rep.feeds.tu_trip_ids_in_release, rep.feeds.tu_entities);
  assert.equal(rep.feeds.tu_without_stu, 0);
  // Wiązanie: każdy poziom użyty, typ dnia przewoźnika zgodny z wydaniem.
  for (const level of ['1', '2', '3']) assert.ok(rep.archive.levels[level] > 0, `poziom ${level}`);
  assert.equal(Object.values(rep.archive.levels).reduce((a, b) => a + b, 0), rep.archive.rows);
  assert.equal(rep.conflicts, 0);
  assert.equal(rep.release.feed_version.length > 0, true);

  // Archiwum RT: wiersze zgodne ze schematem (co setny), doba spakowana.
  const rows = zlib.gunzipSync(fs.readFileSync(path.join(out, SLUG, 'archive', `${D}.jsonl.gz`))).toString('utf8').split('\n').filter(Boolean);
  assert.equal(rows.length, rep.archive.rows);
  const rowSchema = loadSchema('rt-archive.schema.json');
  for (let i = 0; i < rows.length; i += 100) assert.deepEqual(validate(rowSchema, JSON.parse(rows[i])), [], `wiersz ${i}`);

  // Dziennik obserwacji: schemat; kurs 17:09 spoza rejestru (Załącznik D) związany przybliżonym
  // poziomem z kursem 17:08 — w dzienniku oba starty.
  const obs = JSON.parse(fs.readFileSync(path.join(out, SLUG, 'observations', `${D}.json`), 'utf8'));
  assert.deepEqual(validate(loadSchema('observation-log.schema.json'), obs), []);
  assert.equal(obs.closed, true);
  const j1709 = obs.journeys.find((j) => j.route_short_name === '3' && j.levels.includes(3) && j.reported_start_times.includes('17:09:00'));
  assert.ok(j1709, 'kurs linii 3 ze startem pojazdu 17:09');
  assert.equal(j1709.start_time, '17:08:00');

  // Odtwarzacz niczego nie nadpisuje.
  assert.equal(await main(args, { cfg: env.cfg, log, out: () => {} }), EXIT_EXISTS);
});
