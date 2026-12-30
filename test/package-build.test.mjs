// Krok 6: budowa — kalendarz, pliki GTFS, przebiegi z rejestru, determinizm, budowa bez sieci;
// krok 10 (część): NeTEx bez odwołań niezdefiniowanych, GeoJSON, wyłączenie NeTEx nie zmienia rdzenia.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadRegisters } from '../src/registers/load.mjs';
import { loadOperator, loadBrand, REPO_ROOT } from '../src/config.mjs';
import { buildCalendar, activeServices, noSchoolDays, dayTypeOn, packageServices, serviceOfTrip } from '../src/build/calendar.mjs';
import { buildGtfs, feedVersionOf, buildManifest, naturalCompare, COLUMNS } from '../src/build/gtfs.mjs';
import { buildNetex, danglingRefs } from '../src/build/netex.mjs';
import { buildGeojson } from '../src/build/geojson.mjs';
import { runBuild } from '../src/build/index.mjs';
import { parseCsv } from '../src/lib/csv.mjs';
import { readZip } from '../src/lib/zip.mjs';
import { weekday, dateRange } from '../src/lib/time.mjs';
import { createLogger } from '../src/lib/log.mjs';
import * as S from './fixtures/package/synthetic.mjs';

const REG = path.join(REPO_ROOT, 'operators', S.SLUG, 'registers');
const registers = loadRegisters(REG);
const profile = loadOperator(S.SLUG);
const brand = loadBrand(path.join(REPO_ROOT, 'examples', 'przyklad', 'brand.json'));
const PROGRAM = 'zkm-ilawa-gtfs/test';
const quiet = createLogger('test', { quiet: true, sink: () => {} });
const csvOf = (files, name) => parseCsv(String(files.find((f) => f.name === name).data));
const build = (model = S.syntheticModel(registers), regs = registers) => buildGtfs({ model, registers: regs, profile, brand, programVersion: PROGRAM });

test('kalendarz: stałe okno, święta według pola rejestru, usługa szkolna stoi w 70 dniach powszednich bez nauki', () => {
  const cal = buildCalendar(registers.calendar);
  // Usługi z rejestru podzielone na pory dnia, bo w święta jeździ tylko część rozkładu.
  assert.deepEqual(cal.calendar.map((c) => c.service_id), ['NIEDZIELA', 'NIEDZIELA_OD_1900', 'NIEDZIELA_PRZED_1400', 'ROBOCZY', 'ROBOCZY_SZKOLNY', 'SOBOTA', 'SOBOTA_OD_1900']);
  for (const c of cal.calendar) assert.deepEqual([c.start_date, c.end_date], ['20260901', '20271231']);
  assert.equal(cal.calendarDates.length, 136);
  assert.equal(cal.stats.holiday, 66);
  assert.equal(cal.stats.no_school, 70);
  assert.equal(cal.stats.no_school_weekdays, 70);
  // Każdy dzień powszedni bez nauki (i nie święto) — szkolna nie jeździ, zwykła robocza jeździ.
  const holidays = new Set(registers.calendar.holidays.map((h) => h.date));
  const noSchool = [...noSchoolDays(registers.calendar)].filter((d) => weekday(d) <= 5 && !holidays.has(d) && d >= '2026-09-01' && d <= '2027-12-31');
  assert.equal(noSchool.length, 70);
  for (const d of noSchool) {
    const a = activeServices(registers.calendar, d);
    assert.ok(!a.has('ROBOCZY_SZKOLNY') && a.has('ROBOCZY'), d);
  }
  // W święto jeździ rozkład z pola `timetable`, tylko w godzinach `from`–`until`; szkolna nie.
  const on = (d) => [...activeServices(registers.calendar, d)].sort();
  assert.deepEqual(on('2026-12-24'), ['NIEDZIELA', 'NIEDZIELA_PRZED_1400']);
  assert.deepEqual(on('2026-12-25'), []);
  assert.deepEqual(on('2026-12-26'), ['NIEDZIELA', 'NIEDZIELA_OD_1900', 'NIEDZIELA_PRZED_1400']);
  assert.deepEqual(on('2026-12-31'), ['SOBOTA']);
  assert.deepEqual(on('2027-01-01'), ['NIEDZIELA', 'NIEDZIELA_OD_1900']);
  assert.equal(dayTypeOn(registers.calendar, '2026-12-31'), 'S');
  // O porze decyduje odjazd z pierwszego słupka: 18:59 jeszcze jedzie, 19:00 już nie.
  const svc = (dayType, hhmm, school = false) => serviceOfTrip(registers.calendar, { dayType, school, startSecs: (Math.floor(hhmm / 100) * 60 + (hhmm % 100)) * 60 }).id;
  assert.deepEqual([1359, 1400, 1859, 1900].map((h) => svc('N', h)), ['NIEDZIELA_PRZED_1400', 'NIEDZIELA', 'NIEDZIELA', 'NIEDZIELA_OD_1900']);
  assert.deepEqual([1859, 1900].map((h) => svc('S', h)), ['SOBOTA', 'SOBOTA_OD_1900']);
  assert.deepEqual([svc('R', 1900), svc('R', 1900, true)], ['ROBOCZY', 'ROBOCZY_SZKOLNY']);
  assert.equal(dayTypeOn(registers.calendar, '2026-12-24'), 'N');
  assert.equal(dayTypeOn(registers.calendar, '2026-12-09'), 'R');
  assert.equal(dayTypeOn(registers.calendar, '2026-12-12'), 'S');
  // Dzień nauki: obie usługi robocze.
  const a = activeServices(registers.calendar, '2026-12-09');
  assert.ok(a.has('ROBOCZY') && a.has('ROBOCZY_SZKOLNY'));
  // Zgodność calendar_dates z regułą: wiersz tylko tam, gdzie stan ≠ normalny.
  const rows = new Map(cal.calendarDates.map((r) => [`${r.service_id}|${r.date}`, String(r.exception_type)]));
  for (const d of dateRange('2026-09-01', '2027-12-31')) {
    for (const s of packageServices(registers.calendar)) {
      const normal = s.weekdays.includes(weekday(d));
      const active = activeServices(registers.calendar, d).has(s.id);
      const row = rows.get(`${s.id}|${d.replaceAll('-', '')}`);
      assert.equal(row, normal === active ? undefined : active ? '1' : '2', `${s.id} ${d}`);
    }
  }
});

test('paczka: 347 kursów (R 204, S 89, N 54), kurs słupek po słupku jak wariant, stałe identyfikatory z rejestrów', () => {
  const g = build();
  assert.deepEqual(g.files.map((f) => f.name), ['agency.txt', 'attributions.txt', 'calendar.txt', 'calendar_dates.txt', 'feed_info.txt', 'routes.txt', 'shapes.txt', 'stop_times.txt', 'stops.txt', 'trips.txt']);
  for (const f of g.files) {
    const header = String(f.data).split('\n')[0].split(',');
    if (COLUMNS[f.name]) assert.deepEqual(header.slice(0, COLUMNS[f.name].length), COLUMNS[f.name], f.name);
  }
  assert.equal(g.counts.trips, 347);
  assert.deepEqual(g.counts.trips_by_day_type, { N: 54, R: 204, S: 89 });
  assert.equal(g.counts.stops, 102);
  assert.equal(g.counts.shapes, 27);
  const trips = csvOf(g.files, 'trips.txt');
  const st = csvOf(g.files, 'stop_times.txt');
  const byTrip = new Map();
  for (const r of st) (byTrip.get(r.trip_id) ?? byTrip.set(r.trip_id, []).get(r.trip_id)).push(r);
  const variantOfShape = new Map([...registers.shapes.values()].map((s) => [s.shape_id, s.variant]));
  const perVariant = {};
  for (const t of trips) {
    const variant = registers.variants.get(variantOfShape.get(t.shape_id));
    perVariant[variant.id] = (perVariant[variant.id] ?? 0) + 1;
    const expected = variant.stops.filter((s, i) => s !== variant.stops[i - 1]);
    assert.deepEqual(byTrip.get(t.trip_id).map((r) => r.stop_id), expected, t.trip_id);
    assert.equal(t.direction_id, String(variant.direction));
    assert.equal(t.trip_headsign, variant.destination);
    const rows = byTrip.get(t.trip_id);
    // Na pierwszym słupku nikt nie wysiada, z krańca nikt nie odjeżdża (7.2 reguła 6).
    assert.equal(rows[0].drop_off_type, '1');
    assert.equal(rows.at(-1).pickup_type, '1');
  }
  assert.equal(perVariant['3_4_0'], 21);
  assert.equal(perVariant['3_5_0'], 9);
  // Numer przewoźnika tylko z wpisu aktywnego (21), brygad jeszcze nie znamy.
  assert.equal(trips.filter((t) => t.operator_trip_id).length, 21);
  assert.equal(trips.filter((t) => t.block_id).length, 0);
  // Słupki z poprawką ręczną mają pozycję po poprawce; nazwy linii i kolory z rejestru.
  const stop = csvOf(g.files, 'stops.txt').find((s) => s.stop_id === '090-01');
  assert.deepEqual([stop.stop_lat, stop.stop_lon], ['53.589751', '19.558989']);
  const routes = csvOf(g.files, 'routes.txt');
  assert.deepEqual(routes.map((r) => r.route_short_name), ['1', '2', '3', '4', '5', '7']);
  assert.deepEqual(routes.map((r) => r.route_id), ['L1', 'L2', 'L3', 'L4', 'L5', 'L7']);
  // Wydawca i przewoźnik (12): feed_info z marki, atrybucja obu stron.
  const fi = csvOf(g.files, 'feed_info.txt')[0];
  assert.equal(fi.feed_version, g.feedVersion);
  assert.match(fi.feed_version, /^2026-09-01-[0-9a-f]{10}-Z1$/);
  assert.equal(fi.feed_publisher_url, brand.url);
  const attr = csvOf(g.files, 'attributions.txt');
  assert.equal(attr.find((a) => a.is_operator === '1').organization_name, profile.attribution.name);
  assert.equal(attr.find((a) => a.is_producer === '1').organization_name, brand.name);
});

test('paczka: timepoint z Modelu, słupek dwa razy pod rząd sklejony z postojem, kurs bez linii w rejestrze to błąd składania', () => {
  const model = S.syntheticModel(registers);
  const t = model.trips.find((x) => x.variantId === '1_5_1');
  t.stops[2] = { ...t.stops[2], timepoint: 0, how: 'interpolated' };
  t.stops.at(-1).timepoint = 0;
  t.stops.at(-1).how = 'terminal';
  const u = model.trips.find((x) => x.variantId === '3_4_0');
  u.stops.splice(3, 0, { ...u.stops[2], arr: u.stops[2].arr, dep: u.stops[2].dep + 60 });
  u.stops[2] = { ...u.stops[2] };
  const g = build(model);
  const st = csvOf(g.files, 'stop_times.txt');
  assert.equal(st.filter((r) => r.timepoint === '0').length, 2);
  assert.equal(g.counts.timepoint0, 2);
  const rows = st.filter((r) => r.trip_id === u.key);
  assert.equal(rows.length, u.stops.length - 1);
  assert.notEqual(rows[2].arrival_time, rows[2].departure_time, 'postój wyrównawczy: przyjazd ≠ odjazd');
  assert.ok(g.findings.some((f) => f.rule === '7.2/5' && f.data.trip === u.key));
  const bad = S.syntheticModel(registers);
  bad.trips[0] = { ...bad.trips[0], line: '99' };
  assert.ok(build(bad).findings.some((f) => f.severity === 'error' && f.rule === '8.2'));
});

test('feed_version: skrót manifestu wejść — zmienia się z rejestrem i wersją programu, nie z czasem', () => {
  const model = S.syntheticModel(registers);
  const a = build(model);
  const b = build(model);
  assert.equal(a.feedVersion, b.feedVersion);
  assert.ok(a.zip.equals(b.zip), 'ta sama paczka co do bajtu');
  const changed = { ...registers, hashes: { ...registers.hashes, 'trips.json': '0'.repeat(64) } };
  assert.notEqual(build(model, changed).feedVersion, a.feedVersion);
  const m = buildManifest({ model, registers, profile, brand, programVersion: 'zkm-ilawa-gtfs/9.9.9' });
  assert.notEqual(feedVersionOf(m), a.feedVersion);
  assert.equal(a.manifest.pages.length, 1);
  assert.equal(a.manifest.profile.length, 64);
  assert.ok(!JSON.stringify(a.manifest).includes(REPO_ROOT), 'manifest bez ścieżek na dysku');
});

test('determinizm: inna strefa procesu i inna data systemowa — te same bajty paczki i plików pochodnych; budowa z odciętą siecią', () => {
  const child = path.join(REPO_ROOT, 'test', 'fixtures', 'package', 'build-child.mjs');
  const run = (env) => JSON.parse(execFileSync(process.execPath, [child], { env: { ...process.env, ...env }, encoding: 'utf8' }));
  const a = run({ TZ: 'UTC', FAKE_SHIFT_MS: '0' });
  const b = run({ TZ: 'Europe/Warsaw', FAKE_SHIFT_MS: String(400 * 86400000), NO_NETWORK: '1' });
  const c = run({ TZ: 'America/New_York', FAKE_SHIFT_MS: String(-100 * 86400000) });
  assert.equal(a.tz, 'UTC');
  assert.equal(b.tz, 'Europe/Warsaw');
  assert.notEqual(a.year, b.year, 'zegar procesu przesunięty');
  assert.equal(b.networkBlocked, true, 'próba połączenia rzuca NetworkForbidden');
  for (const r of [a, b, c]) assert.equal(r.result, 'published');
  for (const k of ['release', 'feed_version', 'zip', 'netex', 'stops', 'routes']) {
    assert.ok(a[k], k);
    assert.equal(b[k], a[k], k);
    assert.equal(c[k], a[k], k);
  }
});

test('NeTEx: każde odwołanie ma definicję, kursy z czasami, kalendarz z przypisaniem do dat', () => {
  const g = build();
  const n = buildNetex({ files: g.files, profile, brand, registers });
  assert.deepEqual(danglingRefs(n.xml), []);
  assert.equal(n.counts.dangling_refs, 0);
  assert.equal(n.counts.service_journeys, 347);
  assert.equal(n.counts.stop_places, 102);
  assert.equal(n.counts.routes, 27);
  assert.equal(n.counts.day_types, 7);
  assert.match(n.xml, /<PublicationTimestamp>2026-09-01T00:00:00<\/PublicationTimestamp>/);
  assert.equal((n.xml.match(/<DayTypeAssignment /g) ?? []).length, 7 + 136);
  // Identyfikatory według 6.5: [przewoźnik]:[Typ]:[id z GTFS].
  assert.ok(n.xml.includes(`id="${S.SLUG}:ServiceJourney:Z1-`));
  assert.ok(!/Z1-[A-Z]-\d+-\d{2}-\d-\d{4}"[^>]*>\s*<\/ServiceJourney>/.test(n.xml));
  // Wykrywanie działa: usunięta definicja słupka to odwołanie bez definicji.
  const broken = n.xml.replace(`<ScheduledStopPoint id="${S.SLUG}:ScheduledStopPoint:090-01"`, '<ScheduledStopPoint id="x"');
  assert.ok(danglingRefs(broken).includes(`${S.SLUG}:ScheduledStopPoint:090-01`));
  // Godzina po północy: przesunięcie doby zamiast 24:xx.
  assert.ok(!/<(Arrival|Departure)Time>2[4-9]:/.test(n.xml));
  assert.equal(buildNetex({ files: g.files, profile, brand, registers }).xml, n.xml, 'odtwarzalny co do bajtu');
});

test('GeoJSON: każdy słupek osobnym punktem w prostokącie przewoźnika, przebieg na wariant', () => {
  const g = build();
  const { stops, routes } = buildGeojson({ files: g.files, registers });
  assert.equal(stops.type, 'FeatureCollection');
  assert.equal(stops.features.length, 102);
  const { bbox } = profile;
  for (const f of stops.features) {
    assert.equal(f.geometry.type, 'Point');
    const [lon, lat] = f.geometry.coordinates;
    assert.ok(lat >= bbox.min_lat && lat <= bbox.max_lat && lon >= bbox.min_lon && lon <= bbox.max_lon, f.id);
  }
  assert.equal(new Set(stops.features.map((f) => f.id)).size, 102);
  const routeRows = new Map(parseCsv(g.files.find((f) => f.name === 'routes.txt').data).map((r) => [r.route_id, r]));
  for (const { properties: p } of stops.features) {
    assert.deepEqual(p.route_short_names, p.route_ids.map((id) => routeRows.get(id).route_short_name), p.stop_id);
    assert.equal(p.terminus_only, p.route_ids.length === 0, p.stop_id);
  }
  for (const { properties: p } of routes.features) {
    const r = routeRows.get(p.route_id);
    assert.deepEqual([p.route_short_name, p.route_long_name ?? '', p.route_color ?? ''], [r.route_short_name, r.route_long_name, r.route_color], p.route_id);
  }
  assert.equal(stops.features.filter((f) => f.properties.disputed).length, 2);
  assert.equal(routes.features.length, 27);
  for (const f of routes.features) {
    assert.equal(f.geometry.type, 'LineString');
    assert.ok(f.geometry.coordinates.length >= 2);
    assert.ok(registers.variants.has(f.properties.variant_id), f.id);
  }
  assert.equal(routes.features.reduce((n, f) => n + f.properties.trip_count, 0), 347);
  const lines = routes.features.map((f) => f.properties.route_short_name);
  assert.deepEqual(lines, [...lines].sort(naturalCompare), 'kolejność po linii');
});

test('nakładki: wyłączenie NeTEx w instancji nie zmienia paczki ani GeoJSON', async () => {
  const run = async (netex) => {
    const cfg = S.makeInstance(S.tmpDir(), { netex });
    S.seedPages(cfg);
    const model = S.syntheticModel(registers);
    const r = await runBuild({ cfg, slug: S.SLUG, today: '2026-12-09', log: quiet, deps: { assemble: async () => model, externalControl: S.stubExternalControl(S.departuresOf(model)) } });
    const out = path.join(cfg.dirs.out, S.SLUG, 'derived', r.report.release.name);
    return { r, zip: fs.readFileSync(path.join(cfg.dirs.releases, S.SLUG, 'releases', `${r.report.release.name}.zip`)), files: fs.readdirSync(out).sort(), stops: fs.readFileSync(path.join(out, 'stops.geojson')) };
  };
  const on = await run(true);
  const off = await run(false);
  assert.deepEqual(on.files, ['netex.zip', 'routes.geojson', 'stops.geojson']);
  assert.deepEqual(off.files, ['routes.geojson', 'stops.geojson']);
  assert.ok(on.zip.equals(off.zip));
  assert.ok(on.stops.equals(off.stops));
  assert.equal(on.r.report.derived['netex.zip'].counts.dangling_refs, 0);
  // NeTEx w paczce pochodnej: jeden dokument, znacznik czasu = początek ważności.
  const nz = readZip(fs.readFileSync(path.join(on.r.reportFile, '..', '..', 'derived', on.r.report.release.name, 'netex.zip')));
  assert.deepEqual([...nz.keys()], ['netex.xml']);
});

// --- odbiór na danych testowych: paczka z Modelu odtworzonego z wydania referencyjnego
const DATA = process.env.GTFS_TEST_DATA;
const REF = DATA && path.join(DATA, 'wydanie-swieta', '2026-09-01-6c8c69ed15.zip');

test('odbiór: rejestry + Model z wydania referencyjnego dają pliki referencyjne (poza nowymi kolumnami)', { skip: !DATA && 'brak GTFS_TEST_DATA' }, async () => {
  const { modelFromRelease } = await import('./fixtures/package/model-from-release.mjs');
  const refZip = fs.readFileSync(REF);
  const ref = readZip(refZip);
  const g = build(modelFromRelease(refZip, profile));
  const files = new Map(g.files.map((f) => [f.name, String(f.data)]));
  for (const name of ['agency.txt', 'calendar.txt', 'calendar_dates.txt', 'routes.txt', 'shapes.txt', 'stops.txt']) {
    assert.equal(files.get(name), ref.get(name).toString('utf8'), name);
  }
  // trips.txt: kolumna numeru przewoźnika ma nową, neutralną nazwę (N2) — reszta bez zmian.
  const cut = (text, n) => text.trim().split('\n').map((l) => l.split(',').slice(0, n).join(',')).join('\n');
  assert.equal(cut(files.get('trips.txt'), 7), cut(ref.get('trips.txt').toString('utf8'), 7));
  // stop_times.txt: nowa kolumna timepoint, siedem pierwszych identycznych.
  assert.equal(cut(files.get('stop_times.txt'), 7), cut(ref.get('stop_times.txt').toString('utf8'), 7));
  assert.equal(g.counts.trips, 347);
  assert.deepEqual(g.counts.trips_by_day_type, { N: 54, R: 204, S: 89 });
  assert.equal(g.counts.stop_times, 5454);
});
