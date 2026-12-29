// Uzgadniacz — przebiegi pod wycinkiem OSM (8.2) i słupki po numerze (8.1); krok 12.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOperator } from '../src/config.mjs';
import { loadRegisters, effectiveStops } from '../src/registers/load.mjs';
import { readOsmExtract, buildRoadGraph, route, sameExtract, stopsByRef } from '../src/reconcile/osm.mjs';
import { compareShapes, checkStopRefs } from '../src/reconcile/shapes.mjs';

const F = new URL('./fixtures/reconcile/', import.meta.url).pathname;
const profile = loadOperator('test-op', path.join(F, 'operators'));
const registers = loadRegisters(path.join(F, 'operators/test-op/registers'));
const stops = effectiveStops(registers);
const oldExtract = readOsmExtract(path.join(F, 'osm-old.osm'));
const newExtract = readOsmExtract(path.join(F, 'osm-new.osm'));
const compare = (extract) => compareShapes({ registers, stops, extract, today: '2026-12-09', programVersion: 'zkm-ilawa-gtfs/test' });

test('wycinek: odcisk z treści pliku (skrót, data stanu mapy), JSON z Overpassa i XML', () => {
  assert.equal(oldExtract.format, 'osm-xml');
  assert.equal(oldExtract.fingerprint.date, '2026-11-01', 'data z <meta osm_base>, nie z czasu pliku');
  assert.equal(oldExtract.fingerprint.sha256.length, 64);
  assert.equal(oldExtract.dateSource, 'osm_base');
  assert.ok(sameExtract(registers.shapes.get('1_1_0').fingerprint, oldExtract));
  assert.ok(!sameExtract(registers.shapes.get('1_1_0').fingerprint, newExtract));
  // Pierwsza implementacja zapisywała 16 znaków skrótu — to ten sam wycinek.
  assert.ok(sameExtract({ osm_extract: { sha256: oldExtract.fingerprint.sha256.slice(0, 16) } }, oldExtract));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-osm-'));
  const file = path.join(dir, 'wycinek.json');
  fs.writeFileSync(file, JSON.stringify({ osm3s: { timestamp_osm_base: '2026-12-07T22:57:30Z' }, elements: [
    { type: 'node', id: 1, lat: 50.0001, lon: 20.0005, tags: { highway: 'bus_stop', ref: '00101' } },
  ] }));
  const j = readOsmExtract(file);
  assert.equal(j.format, 'overpass-json');
  assert.equal(j.fingerprint.date, '2026-12-07');
  assert.deepEqual([...stopsByRef(j, profile, new Set(stops.keys())).keys()], ['001-01'], 'numer w postaci źródła → postać rejestru');
  fs.writeFileSync(file, Buffer.from([0x1f, 0x8b, 0, 0]));
  assert.throws(() => readOsmExtract(file), /PBF przepisz do XML|Nieznana postać/);
});

test('trasowanie lokalne: najszybsza droga po wycinku, kierunek jazdy, brak przejazdu', () => {
  const g = buildRoadGraph(oldExtract);
  const direct = route(g, [50.0, 20.0025], [50.0, 20.0065], { fromBearing: 90, toBearing: 90 });
  assert.ok(Math.abs(direct.lengthM - 286) < 3, `prosto ulicą południową: ${direct.lengthM}`);
  const detour = route(buildRoadGraph(newExtract), [50.0, 20.0025], [50.0, 20.0065], { fromBearing: 90, toBearing: 90 });
  assert.ok(detour.lengthM > 700, 'bez mostu objazd ulicą środkową');
  // Bez dróg obok punktu — nie ma do czego dociągnąć.
  assert.deepEqual(route(g, [50.1, 20.5], [50.0, 20.0065]), { failed: 'snap' });
  // Ulica południowa odcięta od reszty sieci — przejazdu nie ma.
  const cut = { ...newExtract, ways: newExtract.ways.filter((w) => !['200', '201', '202', '203'].includes(w.id)) };
  assert.deepEqual(route(buildRoadGraph(cut), [50.0, 20.0025], [50.0, 20.0065], { fromBearing: 90, toBearing: 90 }), { failed: 'path' });
});

test('ten sam wycinek: nic do porównania, żadnej propozycji', () => {
  const r = compare(oldExtract);
  assert.equal(r.summary.same_extract, 3);
  assert.equal(r.proposals.length, 0);
});

test('zmiana wycinka daje raport różnic odcinków, nie nową geometrię w rejestrze (8.2)', () => {
  const regDir = path.join(F, 'operators/test-op/registers');
  const before = fs.readFileSync(path.join(regDir, 'shapes.json'));
  const r = compare(newExtract);
  assert.deepEqual([r.summary.compared, r.summary.unchanged, r.summary.changed, r.summary.no_path], [3, 1, 2, 0]);
  const v = Object.fromEntries(r.variants.map((x) => [x.variant, x]));
  assert.equal(v['2_1_0'].status, 'bez zmian');
  assert.equal(v['1_1_0'].status, 'inaczej');
  assert.deepEqual(v['1_1_0'].changed.map((s) => [s.from, s.to]), [['002-01', '003-01']], 'tylko odcinek przez most');
  const seg = v['1_1_0'].changed[0];
  assert.ok(seg.deviation_m > 200 && seg.deviation_m < 240, `odejście ${seg.deviation_m} m`);
  assert.ok(seg.length_diff_m > 400, `dłużej o ${seg.length_diff_m} m`);

  // Propozycja z pewnością „niska” niesie nową geometrię i odcisk nowego wycinka — rejestr bez zmian.
  const p = r.proposals.find((x) => x.id === 'shapes:1_1_0:points');
  assert.equal(p.confidence, 'niska');
  assert.equal(p.change.fingerprint.osm_extract.sha256, newExtract.fingerprint.sha256);
  assert.equal(p.change.fingerprint.osm_extract.date, '2026-12-01');
  const old = registers.shapes.get('1_1_0').points;
  assert.deepEqual(p.change.points[0], old[0], 'odcinki bez zmian przeniesione z rejestru');
  assert.deepEqual(p.change.points.at(-1), old.at(-1));
  assert.ok(p.change.points.some(([lat]) => lat === 50.002), 'objazd ulicą środkową');
  assert.deepEqual(fs.readFileSync(path.join(regDir, 'shapes.json')), before, 'porównanie nie pisze rejestru');
});

test('brak przejazdu w nowym wycinku → „tylko-człowiek” bez geometrii', () => {
  const cut = { ...newExtract, ways: newExtract.ways.filter((w) => !['200', '201', '202', '203'].includes(w.id)) };
  const r = compare(cut);
  const p = r.proposals.find((x) => x.id === 'shapes:1_1_0:points');
  assert.equal(p.confidence, 'tylko-człowiek');
  assert.equal(p.change, null);
  assert.equal(r.variants.find((x) => x.variant === '1_1_0').status, 'brak przejazdu');
});

test('wycinek bez dróg: przebiegów nie porównujemy, kontrola słupków działa', () => {
  const onlyStops = { ...oldExtract, fingerprint: { ...oldExtract.fingerprint, sha256: 'f'.repeat(64) }, ways: [] };
  const r = compare(onlyStops);
  assert.equal(r.summary.compared, 0);
  assert.match(r.summary.note, /nie ma dróg/);
  assert.equal(checkStopRefs({ stops, registers, extract: onlyStops, profile }).same_ref_in_several_places.count, 1);
});

test('słupki po numerze w OSM: wskazówki do sprawdzenia, bez współrzędnych (8.1, ODbL)', () => {
  const r = checkStopRefs({ stops, registers, extract: oldExtract, profile });
  assert.deepEqual(r.missing_in_osm.examples.map((e) => e.stop_id), ['004-02']);
  assert.deepEqual(r.far_from_register.examples.map((e) => [e.stop_id, e.distance_m]), [['011-01', 150]]);
  assert.deepEqual(r.same_ref_in_several_places.examples.map((e) => e.stop_id), ['013-01'], 'peron i pozycja zatrzymania obok siebie to jeden słupek');
  assert.deepEqual(r.ref_not_in_register.examples.map((e) => e.ref), ['099-01']);
  assert.deepEqual(r.ref_non_canonical.examples.map((e) => e.ref), ['001-01;001-02']);
  assert.deepEqual(r.disputed_stops.examples.map((e) => e.stop_id), ['012-01']);
  const keys = new Set();
  JSON.stringify(r, (k, v) => { keys.add(k); return v; });
  for (const k of ['lat', 'lon', 'stop_lat', 'stop_lon', 'position', 'source_position', 'register_position']) assert.ok(!keys.has(k), `bez współrzędnych: ${k}`);
});
