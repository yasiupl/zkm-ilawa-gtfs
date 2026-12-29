// Krok 4: rejestry 1.0.0 — fakty z pochodzeniem, bez wartości wyliczonych (zasada 2, 8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadRegisters, validateRegister, RegisterError, effectiveStops, REGISTER_FILES } from '../src/registers/load.mjs';
import { holidayName, easter, withoutStopNumber, main as migrateMain } from '../src/registers/migrate-legacy.mjs';
import { loadOperator } from '../src/config.mjs';

const root = new URL('..', import.meta.url).pathname;
const REG = path.join(root, 'operators/zkm-ilawa/registers');
const profile = loadOperator('zkm-ilawa');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-reg-'));
const copyRegisters = () => {
  const dir = tmp();
  for (const f of REGISTER_FILES) fs.copyFileSync(path.join(REG, f), path.join(dir, f));
  return dir;
};

test('przystanki: 102 słupki z pozycją, 2 sporne, 090-01 jako poprawka ręczna', () => {
  const r = loadRegisters(REG);
  assert.equal(r.stops.size, 102);
  assert.equal([...r.stops.values()].filter((s) => Number.isFinite(s.stop_lat) && Number.isFinite(s.stop_lon)).length, 102);
  assert.deepEqual([...r.stops.values()].filter((s) => s.status === 'sporny').map((s) => s.stop_id), ['002-00', '003-02']);
  assert.deepEqual(r.corrections.map((c) => [c.target, c.id]), [['stop', '090-01']]);
  for (const c of r.corrections) assert.ok(c.reason && c.source && c.date, 'poprawka ma powód, źródło i datę');
  const eff = effectiveStops(r).get('090-01');
  assert.equal(eff.stop_lat, 53.5897514);
  assert.equal(eff.corrections.length, 1);
  // pozycje w prostokącie przewoźnika po naniesieniu poprawek
  const { bbox } = profile;
  for (const s of effectiveStops(r).values()) {
    assert.ok(s.stop_lat >= bbox.min_lat && s.stop_lat <= bbox.max_lat && s.stop_lon >= bbox.min_lon && s.stop_lon <= bbox.max_lon, s.stop_id);
  }
});

test('warianty: 27 przewoźnika z kierunkiem i flagą podstawowego (11), zakres własny pusty', () => {
  const r = loadRegisters(REG);
  const variants = [...r.variants.values()];
  assert.equal(variants.length, 27);
  const byLine = {};
  for (const v of variants) byLine[v.line] = (byLine[v.line] ?? 0) + 1;
  assert.deepEqual(byLine, { 1: 5, 2: 3, 3: 7, 4: 2, 5: 7, 7: 3 });
  for (const v of variants) {
    assert.ok(v.direction === 0 || v.direction === 1, v.id);
    assert.equal(String(v.direction), v.id.split('_').at(-1), `kierunek z identyfikatora wariantu ${v.id}`);
    assert.equal(typeof v.basic, 'boolean');
    assert.match(v.basic_note, /nasza, nie przewoźnika/);
    assert.ok(!/\d{2}$/.test(v.destination), `cel bez numeru słupka: ${v.destination}`);
  }
  assert.equal(variants.filter((v) => v.basic).length, 11);
  const [from, to] = profile.key.own_variant_range;
  assert.deepEqual(variants.filter((v) => v.variant_no >= from && v.variant_no <= to), []);
  // powtórzony słupek zostaje w ciągu (7.2 reguła 9): 3_4_0 i 3_5_0 różnią się tylko nim
  const v340 = r.variants.get('3_4_0').stops;
  const v350 = r.variants.get('3_5_0').stops;
  assert.equal(v350.length, v340.length + 1);
  assert.ok(v350.some((s, i) => s === v350[i + 1] && s === '020-02'));
  // nazwy linii nie pochodzą z systemu tablic (Załącznik D)
  for (const l of r.lines.values()) assert.ok(!l.name.includes(' - '), `nazwa linii ${l.line} nie jest nazwą z systemu tablic`);
});

test('przebiegi z odciskiem wejścia, kalendarz ze stałym oknem, świętami i feriami ze źródłem, migawka kursów', () => {
  const r = loadRegisters(REG);
  assert.equal(r.shapes.size, 27);
  for (const s of r.shapes.values()) {
    assert.ok(s.fingerprint.osm_extract.date && s.fingerprint.osm_extract.sha256 && s.fingerprint.router && s.fingerprint.computed_at);
    assert.ok(r.variants.has(s.variant));
  }
  const c = r.calendar;
  assert.deepEqual([c.window.start, c.window.end], ['2026-09-01', '2027-12-31']);
  assert.deepEqual(c.services.map((s) => s.id), ['ROBOCZY', 'ROBOCZY_SZKOLNY', 'SOBOTA', 'NIEDZIELA']);
  assert.equal(c.holidays.length, 20);
  // Święta inne niż zwykła niedziela: skrócone godziny albo dzień bez kursów (null), każde ze źródłem.
  assert.deepEqual(c.holidays.filter((h) => h.timetable !== 'N' || h.from || h.until).map((h) => [h.date, h.timetable, h.from ?? null, h.until ?? null]), [
    ['2026-12-24', 'N', null, '19:00'],
    ['2026-12-25', null, null, null],
    ['2026-12-31', 'S', null, '19:00'],
    ['2027-01-01', 'N', '14:00', null],
    ['2027-03-28', null, null, null],
    ['2027-05-27', 'N', '14:00', null],
    ['2027-12-24', 'N', null, '19:00'],
    ['2027-12-25', null, null, null],
  ]);
  for (const h of c.holidays) assert.ok(h.source, `święto ${h.date} ma źródło`);
  assert.ok(c.winter_holidays.length >= 1);
  for (const w of c.winter_holidays) assert.ok(w.source.length > 10 && w.voivodeship === profile.voivodeship);
  assert.equal(r.trips.size, 347);
  assert.equal([...r.trips.values()].filter((t) => t.operator_trip_id).length, 21);
  assert.equal(Object.keys(r.hashes).length, 6);
  for (const h of Object.values(r.hashes)) assert.match(h, /^[0-9a-f]{64}$/);
});

test('schemat nie dopuszcza wartości wyliczonych (zasada 2)', () => {
  const lines = JSON.parse(fs.readFileSync(path.join(REG, 'lines.json'), 'utf8'));
  assert.deepEqual(validateRegister('lines.json', lines), []);
  const withCount = structuredClone(lines);
  withCount.variants.find((v) => v.id === '3_4_0').trips = 20;
  assert.ok(validateRegister('lines.json', withCount).some((e) => /nieznane pole „trips”/.test(e)), 'liczba kursów wariantu odrzucona');
  const legacyCount = structuredClone(lines);
  legacyCount.variants[0].kursow = 6;
  assert.ok(validateRegister('lines.json', legacyCount).length > 0);

  const trips = JSON.parse(fs.readFileSync(path.join(REG, 'trips.json'), 'utf8'));
  trips.trips[0].stop_count = 19;
  assert.ok(validateRegister('trips.json', trips).length > 0, 'liczba słupków kursu odrzucona');

  const shapes = JSON.parse(fs.readFileSync(path.join(REG, 'shapes.json'), 'utf8'));
  shapes.shapes[0].point_count = shapes.shapes[0].points.length;
  assert.ok(validateRegister('shapes.json', shapes).length > 0, 'liczba punktów przebiegu odrzucona');

  const dir = copyRegisters();
  const csv = fs.readFileSync(path.join(dir, 'stops.csv'), 'utf8').split('\n');
  csv[0] += ',departures';
  fs.writeFileSync(path.join(dir, 'stops.csv'), csv.map((l, i) => (i > 0 && l ? `${l},12` : l)).join('\n'));
  assert.throws(() => loadRegisters(dir), (e) => e instanceof RegisterError && /nagłówek/.test(e.message));
});

test('święto bez kursów nie ma godzin, a godziny idą po kolei', () => {
  const broken = (change) => {
    const dir = copyRegisters();
    const cal = JSON.parse(fs.readFileSync(path.join(dir, 'calendar.json'), 'utf8'));
    change(cal.holidays.find((h) => h.date === '2026-12-24'));
    fs.writeFileSync(path.join(dir, 'calendar.json'), JSON.stringify(cal));
    return () => loadRegisters(dir);
  };
  assert.doesNotThrow(broken((h) => { h.from = '08:00'; }));
  assert.throws(broken((h) => { h.timetable = null; }), RegisterError);
  assert.throws(broken((h) => { h.from = '20:00'; }), RegisterError);
  assert.throws(broken((h) => { h.until = '7 rano'; }), RegisterError);
  assert.throws(broken((h) => { h.timetable = 7; }), RegisterError);
});

test('odczyt wykrywa niespójność między plikami', () => {
  const dir = copyRegisters();
  const lines = JSON.parse(fs.readFileSync(path.join(dir, 'lines.json'), 'utf8'));
  lines.variants[0].stops.push('999-99');
  fs.writeFileSync(path.join(dir, 'lines.json'), JSON.stringify(lines));
  assert.throws(() => loadRegisters(dir), (e) => e instanceof RegisterError && /999-99/.test(e.message));

  const dir2 = copyRegisters();
  const stops = fs.readFileSync(path.join(dir2, 'stops.csv'), 'utf8').replace('53.580899', '');
  fs.writeFileSync(path.join(dir2, 'stops.csv'), stops);
  assert.throws(() => loadRegisters(dir2), (e) => e instanceof RegisterError && /002-00/.test(e.message), 'słupek bez pozycji odrzucony');
});

test('święta liczone bez strefy procesu: Wielkanoc i ruchome święta', () => {
  assert.equal(easter(2027), '2027-03-28');
  assert.equal(holidayName('2027-03-29'), 'Poniedziałek Wielkanocny');
  assert.equal(holidayName('2027-05-27'), 'Boże Ciało');
  assert.equal(holidayName('2027-05-16'), 'Zesłanie Ducha Świętego');
  assert.equal(holidayName('2027-05-02'), null);
  assert.equal(withoutStopNumber('Nowa Wieś P 8'), 'Nowa Wieś');
  assert.equal(withoutStopNumber('Iława ul. Lipowy Dwór (ogrody) 08'), 'Iława ul. Lipowy Dwór (ogrody)');
});

test('przeniesienie rejestrów: bez --apply nic nie zapisuje, z --apply daje pliki z repozytorium', async (t) => {
  const legacy = process.env.GTFS_LEGACY_DIR;
  if (!legacy || !fs.existsSync(path.join(legacy, 'rejestry'))) {
    t.skip('brak GTFS_LEGACY_DIR (katalog automatyzacji pierwszej implementacji)');
    return;
  }
  const out = tmp();
  const lines = [];
  assert.equal(await migrateMain(['--from', legacy, '--operator', 'zkm-ilawa', '--to', out], (s) => lines.push(s)), 0);
  assert.deepEqual(fs.readdirSync(out), []);
  assert.equal(await migrateMain(['--from', legacy, '--operator', 'zkm-ilawa', '--to', out, '--apply'], (s) => lines.push(s)), 0);
  for (const f of REGISTER_FILES) {
    assert.equal(fs.readFileSync(path.join(out, f), 'utf8'), fs.readFileSync(path.join(REG, f), 'utf8'), `${f} jak w repozytorium`);
  }
});
