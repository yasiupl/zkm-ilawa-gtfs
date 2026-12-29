// Składanie Modelu ze stron Rozkładu7xp (7.2, 7.1; kroki 5–6, część składania) i kontrola
// zewnętrzna (bramka). Bez danych: Model z kilku zapisanych stron i dopasowanie odjazdów stron
// słupków na danych syntetycznych. Odbiór (GTFS_TEST_DATA): liczby doby 2026-12-08 (i 12-07),
// zbiór kluczy i stop_times wobec wydania referencyjnego, kontrola zewnętrzna.
//   GTFS_TEST_DATA=… node --test test/assemble-model.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOperator } from '../src/config.mjs';
import { loadRegisters } from '../src/registers/load.mjs';
import { parseKey } from '../src/key.mjs';
import { formatHm, formatHms } from '../src/lib/time.mjs';
import { parseCsv } from '../src/lib/csv.mjs';
import { readZip } from '../src/lib/zip.mjs';
import { archiveFor } from '../src/archive/raw.mjs';
import { assemble } from '../src/build/assemble.mjs';
import { pages } from '../src/adapters/rozklad7xp/fetch.mjs';
import { eventIndex, matchDepartures } from '../src/adapters/rozklad7xp/control.mjs';
import { externalControl } from '../src/gate/external-control.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'assemble');
const profile = loadOperator('zkm-ilawa');
const registers = loadRegisters(profile.registersDir);
const ownVariantRange = profile.key.own_variant_range;
const count = (list, f) => {
  const o = {};
  for (const x of list) {
    const k = f(x);
    if (k !== null) o[k] = (o[k] ?? 0) + 1;
  }
  return o;
};
const finding = (model, kind) => model.findings.find((f) => f.data?.kind === kind);

/** Archiwum doby z zapisanych stron: adres jak u pobieracza, treść z `test/fixtures/assemble`. */
function fixtureDocuments() {
  const P = pages(profile);
  const docs = new Map();
  const add = (page, file) => docs.set(page.url, { record: { url: page.url, sha: `sha-${file}`, t_ms: 0 }, text: fs.readFileSync(path.join(FIX, file), 'utf8') });
  add(P.stops(), 'stopsLatLng.json');
  add(P.patterns(), 'linie.json');
  add(P.timetable('051-01', '1'), 'r7xp-051-01-1.html');
  add(P.timetable('005-01', '1'), 'r7xp-005-01-1.html');
  add(P.timetable('006-00', '5'), 'r7xp-006-00-5.html');
  add(P.timetable('029-01', '7'), 'r7xp-029-01-7.html');
  add(P.departures('005-01', 1, 7 * 60), 'rozQR-005-01-1-0700.html');
  return docs;
}

test('Model z zapisanych stron: kształt §8, kurs od pierwszego słupka z krańcem dołożonym (reguły 2, 11)', () => {
  const docs = fixtureDocuments();
  const model = assemble({ documents: docs, registers, profile, day: '2026-12-08' });
  assert.equal(model.operator, profile.slug);
  assert.equal(model.day, '2026-12-08');
  assert.deepEqual(model.inputs.map((i) => i.url), [...docs.keys()].sort());
  assert.ok(model.inputs.every((i) => i.sha === docs.get(i.url).record.sha));
  // sześć odjazdów strony odjazdów → sześć kursów, posortowanych po kluczu
  assert.deepEqual(model.trips.map((t) => t.key), [
    'Z1-R-1-05-1-0724', 'Z1-R-2-01-1-0700', 'Z1-R-2-01-1-0730', 'Z1-R-3-01-1-0745', 'Z1-R-3-03-1-0730', 'Z1-R-4-01-0-0730',
  ]);
  const t = model.trips[0];
  assert.deepEqual(
    { dayType: t.dayType, line: t.line, variantId: t.variantId, variantNo: t.variantNo, direction: t.direction, school: t.school, letters: t.letters, ownVariant: t.ownVariant },
    { dayType: 'R', line: '1', variantId: '1_5_1', variantNo: 5, direction: 1, school: true, letters: ['p', 's'], ownVariant: false },
  );
  assert.equal(t.headsign, registers.variants.get('1_5_1').destination);
  assert.deepEqual(t.stops.map((s) => s.stopId), registers.variants.get('1_5_1').stops);
  // ostatni słupek wariantu (kraniec spoza wykazu źródła) dołożony: odcinka nie ma w innych
  // kursach — minuta; wiersz przebiegu bez nazwy (07:44) bez potwierdzenia strony słupka nie rozstrzyga
  const last = t.stops.at(-1);
  assert.deepEqual({ stopId: last.stopId, at: formatHm(last.arr), how: last.how, timepoint: last.timepoint }, { stopId: '023-00', at: '07:43', how: 'terminal', timepoint: 0 });
  assert.ok(t.stops.slice(0, -1).every((s) => s.how === 'source' && s.timepoint === 1));
  assert.equal(formatHm(t.stops[0].dep), '07:24');
  // ustalenia o jednym kursie niosą jego klucz
  const added = finding(model, 'terminal_added');
  assert.equal(added.data.count, 1);
  assert.equal(added.data.examples[0].trip, 'Z1-R-1-05-1-0724');
  assert.equal(finding(model, 'terminal_vs_source').data.examples[0].row, '07:44');
  assert.ok(!model.findings.some((f) => f.severity === 'error'));
  // ten sam wynik przy drugim złożeniu
  assert.deepEqual(assemble({ documents: fixtureDocuments(), registers, profile, day: '2026-12-08' }), model);
});

test('Model bez stron: zero kursów, brak wykazów to ustalenie, nie wyjątek', () => {
  const model = assemble({ documents: new Map(), registers, profile, day: '2026-12-08' });
  assert.deepEqual(model.trips, []);
  assert.deepEqual(model.inputs, []);
});

test('dopasowanie odjazdów stron słupków: 1:1, ±1 min, dubel strony, bliźniak, urwany, postój wyrównawczy', () => {
  const ev = eventIndex();
  for (const t of [600, 1200, 2400, 2400]) ev.add('R', '1', 'A', t); // 2400 dwa razy: słupek dwa razy pod rząd (reguła 5)
  ev.add('R', '1', 'B', 3000);
  const dep = (time, letters = '') => ({ stopId: 'A', line: '1', dayType: 'R', time, letters: [...letters], terminal: false });
  const r = matchDepartures([dep(600), dep(600), dep(600, 's'), dep(1260), dep(2400), dep(2400), dep(3000), dep(4000)], ev, { tolS: 60, twinsOf: (id) => (id === 'A' ? ['B'] : []) });
  assert.equal(r.departures, 8);
  assert.equal(r.matched, 3); // 600 i oba 2400
  assert.deepEqual(r.offByOne.map((d) => [d.time, d.package_time]), [['00:21', '00:20']]);
  assert.deepEqual(r.duplicates.map((d) => [d.time, d.letters]), [['00:10', '']]);
  assert.deepEqual(r.onTwin.map((d) => [d.time, d.twin]), [['00:50', 'B']]);
  // ta sama minuta z literą „s” to drugi autobus, którego w paczce nie ma — nie „dubel strony”
  assert.deepEqual(r.broken.map((d) => [d.time, d.letters]), [['00:10', 's'], ['01:06', '']]);
});

// --- odbiór na archiwum i wydaniu referencyjnym -----------------------------------------------
const DATA = process.env.GTFS_TEST_DATA;
const skip = !DATA && 'brak GTFS_TEST_DATA';
const REF_ZIP = () => path.join(path.resolve(DATA), 'wydanie-swieta', '2026-09-01-6c8c69ed15.zip');
const cache = new Map();
function dayModel(day) {
  if (!cache.has(day)) {
    const arch = archiveFor(path.join(path.resolve(DATA), 'surowe', profile.slug), profile);
    const documents = arch.documents.documentsOfDay(day, { source: 'rozklad7xp' });
    cache.set(day, { documents, model: assemble({ documents, registers, profile, day }) });
  }
  return cache.get(day);
}

// Kursy, których stop_times różnią się od wydania referencyjnego — każdy z przyczyną po stronie
// pierwszej implementacji (godziny tego Modelu są godzinami źródła).
const STOP_TIMES_DIFFS = {
  'Z1-R-2-01-1-1650': '044-02 17:08 (przebieg i strona słupka) — stara budowa wzięła 17:09 ze strony bliźniaka przy poprawce numeru',
  'Z1-R-2-01-1-1746': '044-02 18:04 — j.w., stara 18:05',
  'Z1-R-2-03-0-0625': '062-02 06:44 z wiersza przebiegu potwierdzonego stroną słupka — stara interpolowała 06:45',
  'Z1-R-5-03-1-1555': '006-00 16:08 z przebiegu — stara wzięła 16:09 ze strony krańca',
  'Z1-R-7-01-0-0950': '029-02/030-02 z wierszy bez nazwy potwierdzonych stroną słupka — stary parser je gubił i interpolował',
  'Z1-R-7-01-0-1418': 'j.w.',
  'Z1-R-7-01-0-1622': 'j.w.',
};

test('odbiór 2026-12-08: liczby Modelu (kroki 5–6)', { skip }, () => {
  const { model, documents } = dayModel('2026-12-08');
  const trips = model.trips;
  assert.equal(model.inputs.length, documents.size);
  assert.equal(trips.length, 347);
  assert.deepEqual(count(trips, (t) => t.dayType), { N: 54, R: 204, S: 89 });
  assert.deepEqual(count(trips, (t) => t.line), { 1: 57, 2: 110, 3: 143, 4: 14, 5: 17, 7: 6 });
  assert.deepEqual(count(trips, (t) => t.direction), { 0: 178, 1: 169 });
  assert.equal(trips.filter((t) => t.school).length, 23);
  assert.deepEqual(count(trips, (t) => (t.variantId === '3_4_0' ? t.dayType : null)), { N: 3, R: 12, S: 6 });
  assert.deepEqual(count(trips, (t) => (t.variantId === '3_5_0' ? t.dayType : null)), { N: 2, R: 5, S: 2 });
  assert.deepEqual(count(trips, (t) => (t.line === '3' ? `${t.headsign}/${t.dayType}` : null)), {
    'Dworcowa/R': 38, 'Dworcowa/S': 21, 'Dworcowa/N': 13,
    'Księżnej Dobrawy/R': 20, 'Księżnej Dobrawy/S': 13, 'Księżnej Dobrawy/N': 8,
    'Nowa Wieś/R': 17, 'Nowa Wieś/S': 8, 'Nowa Wieś/N': 5,
  });
  // timepoint=0 tylko na dołożonym krańcu (023-00 w 1_5_1); słupki „wstawiane w środku” przez
  // pierwszą implementację mają tu godziny źródła potwierdzone stronami słupków
  const tp0 = trips.flatMap((t) => t.stops.filter((s) => s.timepoint === 0).map((s) => `${t.key} ${s.stopId} ${s.how}`));
  assert.deepEqual(tp0, ['Z1-R-1-05-1-0724 023-00 terminal']);
  assert.ok(!trips.some((t) => t.stops.some((s) => s.how === 'interpolated')));
  assert.ok(!trips.some((t) => t.ownVariant));

  // ustalenia (liczby — pytania-SKLADANIE.md)
  const n = (kind) => finding(model, kind)?.data.count ?? 0;
  assert.deepEqual(model.findings.filter((f) => f.severity === 'error'), []);
  assert.equal(n('kier_ab_mismatch'), 17);
  assert.deepEqual(finding(model, 'kier_ab_mismatch').data.by_line, { 5: 17 });
  assert.equal(n('school_letter_contradiction'), 1);
  assert.equal(finding(model, 'school_letter_contradiction').data.examples[0].trip, 'Z1-N-3-02-0-1410');
  assert.equal(n('terminal_added'), 1);
  assert.equal(n('repeated_stop'), 9);
  assert.equal(n('fragment'), 166);
  assert.equal(n('duplicate_departure'), 0);
  assert.equal(n('page_duplicate'), 0);
  // „08:16” i „08:16s” na tych samych słupkach: codzienny i szkolny, drugi z numerem w kluczu
  assert.deepEqual(finding(model, 'second_course').data.examples.map((e) => e.trip), ['Z1-R-3-02-0-0816-2']);
  assert.equal(n('twin_vs_pattern'), 11);
  assert.equal(n('twin_corrected'), 0);
  assert.equal(n('page_departure_without_course'), 0);
  assert.equal(n('letter_unrecognized'), 45);
  const page = model.findings.find((f) => f.rule === '10.1');
  assert.deepEqual(page.data, { departures: 5455, matched: 5392, off_by_one: 63, duplicates: 0, on_twin: 0, broken: 0 });
  // każde ustalenie o kursie wskazuje kurs Modelu
  const keys = new Set(trips.map((t) => t.key));
  for (const f of model.findings) for (const e of f.data?.examples ?? []) if (e?.trip !== undefined && e.trip !== null) assert.ok(keys.has(e.trip), `${f.data.kind}: ${e.trip}`);
});

test('odbiór 2026-12-08: klucze 347/347 różne i odwracalne, zbiór i stop_times wobec wydania referencyjnego', { skip }, () => {
  const { model } = dayModel('2026-12-08');
  const keys = model.trips.map((t) => t.key);
  assert.equal(new Set(keys).size, 347);
  for (const t of model.trips) {
    const k = parseKey(t.key, { ownVariantRange });
    assert.deepEqual(
      { dayType: k.dayType, line: k.line, variantNo: k.variantNo, direction: k.direction, startMin: k.startMin, ownVariant: k.ownVariant },
      { dayType: t.dayType, line: t.line, variantNo: t.variantNo, direction: t.direction, startMin: t.stops[0].dep / 60, ownVariant: t.ownVariant },
    );
  }
  const ref = readZip(fs.readFileSync(REF_ZIP()));
  const rtrips = parseCsv(ref.get('trips.txt').toString('utf8'));
  assert.deepEqual([...keys].sort(), rtrips.map((r) => r.trip_id).sort());
  // kursy szkolne: te same co w usłudze szkolnej wydania
  const refSchool = rtrips.filter((r) => /SZKOL/.test(r.service_id)).map((r) => r.trip_id).sort();
  assert.deepEqual(model.trips.filter((t) => t.school).map((t) => t.key).sort(), refSchool);
  // stop_times kurs po kursie (wydanie ma zdublowane wiersze tego samego stop_sequence)
  const byTrip = new Map();
  for (const r of parseCsv(ref.get('stop_times.txt').toString('utf8'))) {
    if (!byTrip.has(r.trip_id)) byTrip.set(r.trip_id, new Map());
    byTrip.get(r.trip_id).set(r.stop_sequence, `${r.stop_id}@${r.arrival_time}/${r.departure_time}`);
  }
  const diffs = model.trips.filter((t) => {
    const ours = t.stops.map((s) => `${s.stopId}@${formatHms(s.arr)}/${formatHms(s.dep)}`).join(' ');
    return ours !== [...byTrip.get(t.key).values()].join(' ');
  }).map((t) => t.key);
  assert.deepEqual(diffs, Object.keys(STOP_TIMES_DIFFS));
});

test('odbiór 2026-12-07: te same kursy co 12-08, inne strony wejścia', { skip }, () => {
  const d7 = dayModel('2026-12-07').model;
  const d8 = dayModel('2026-12-08').model;
  assert.equal(d7.day, '2026-12-07');
  assert.equal(d7.inputs.length, 422);
  assert.equal(d8.inputs.length, 426);
  assert.deepEqual(d7.trips, d8.trips);
  assert.deepEqual(d7.findings.filter((f) => f.severity === 'error'), []);
});

test('odbiór: kontrola zewnętrzna na wydaniu referencyjnym i na paczce z tego Modelu — 0 urwanych', { skip }, async () => {
  const { model, documents } = dayModel('2026-12-08');
  const summary = (e) => ({ pages: e.pages, departures: e.departures, matched: e.matched, offByOne: e.offByOne.length, duplicates: e.duplicates.length, onTwin: e.onTwin.length, broken: e.broken.length, unrecognized: e.unrecognized.length });
  const ref = readZip(fs.readFileSync(REF_ZIP()));
  // Załącznik C podaje 5455 / 5358 / 67 / 30; trzydzieści „na bliźniaku” to dwa autobusy, których
  // stara paczka nie miała (15 słupków × 2). Wydanie z nimi zgadza się co do odjazdu.
  assert.deepEqual(summary(externalControl({ documents, files: ref, profile, registers })), { pages: 208, departures: 5455, matched: 5388, offByOne: 67, duplicates: 0, onTwin: 0, broken: 0, unrecognized: 0 });

  const { buildGtfs } = await import('../src/build/gtfs.mjs');
  const brand = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', 'przyklad', 'brand.json'), 'utf8'));
  const g = buildGtfs({ model, registers, profile, brand, programVersion: '1.0.0-test' });
  const files = new Map(g.files.map((f) => [f.name, Buffer.from(f.data)]));
  assert.deepEqual(summary(externalControl({ documents, files, profile, registers })), { pages: 208, departures: 5455, matched: 5392, offByOne: 63, duplicates: 0, onTwin: 0, broken: 0, unrecognized: 0 });
});
