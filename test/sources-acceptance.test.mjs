// Odbiór ŹRÓDEŁ na archiwum pierwszej implementacji (GTFS_TEST_DATA, tylko odczyt): stare archiwum
// czyta się bez strat, parsery przechodzą przez wszystkie zapisane odpowiedzi, liczby
// Załącznika C i znak `correction` odtwarzają się z danych, kalendarz przewoźnika ze strumienia.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { loadOperator } from '../src/config.mjs';
import { archiveFor } from '../src/archive/raw.mjs';
import { legacyErrorOf, parseDeparturesDate, parseMessages, parseStopPoints, parseVehicles } from '../src/adapters/epasazer/parse.mjs';
import { delaySignEvidence, measureStreamDay } from '../src/adapters/epasazer/measure.mjs';
import { carrierCalendar, streamDayTypeObservations } from '../src/carrier-calendar.mjs';

const DATA = process.env.GTFS_TEST_DATA;
const skip = !DATA && 'brak GTFS_TEST_DATA';
const profile = loadOperator('zkm-ilawa');
const RAW = DATA ? path.join(DATA, 'surowe', profile.slug) : null;
const DAY = '2026-12-08';
const REFERENCE_ZIP = DATA ? path.join(DATA, 'wydania-14-200', 'releases', '2026-09-01-74ef2fe432.zip') : null;

/** Wiersze pliku doby policzone niezależnie od czytnika archiwum. */
function rawLines(file) {
  const buf = file.endsWith('.gz') ? zlib.gunzipSync(fs.readFileSync(file)) : fs.readFileSync(file);
  return buf.toString('utf8').split('\n').filter(Boolean);
}

async function* streamLines(file) {
  const input = file.endsWith('.gz') ? fs.createReadStream(file).pipe(zlib.createGunzip()) : fs.createReadStream(file);
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) if (line) yield line;
}

const count = (s, needle) => s.split(needle).length - 1;

test('stare archiwum strumienia czyta się bez strat (każdy wiersz, bezZmian rozwinięte)', { skip }, async () => {
  const { stream } = archiveFor(RAW, profile);
  const dir = path.join(RAW, 'surowe-zywe');
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl(\.gz)?$/.test(f)).sort();
  assert.deepEqual(stream.days(), files.map((f) => f.slice(0, 10)), 'doby archiwum = pliki');
  for (const f of files) {
    const day = f.slice(0, 10);
    const lines = rawLines(path.join(dir, f)).map((l) => JSON.parse(l));
    const stats = {};
    let i = 0;
    const kinds = { full: 0, unchanged: 0, failed: 0, legacy: 0 };
    // Rekord po rekordzie z wierszem pliku: ta sama chwila, ścieżka, treść (skrót), rodzaj.
    for await (const r of stream.read(day, { stats })) {
      const l = lines[i++];
      assert.equal(r.tMs, l.t_ms ?? l.t * 1000, `${day}#${i}`);
      assert.equal(r.path, l.sciezka, `${day}#${i}`);
      if (l.tresc !== undefined && legacyErrorOf(l.tresc)) {
        // Błąd zapisany po staremu jako treść: czytnik oddaje go jako nieudaną próbę albo (bez
        // poprawki zgłoszonej w pytaniach) jako treść, którą odbiorca rozpoznaje `legacyErrorOf`.
        assert.ok(!r.ok || legacyErrorOf(r.body), `${day}#${i}`);
        kinds.legacy++;
      } else if (l.tresc !== undefined) {
        assert.ok(r.ok && !r.unchanged, `${day}#${i}`);
        if (l.sha) assert.equal(r.sha, l.sha, `${day}#${i}`);
        kinds.full++;
      } else if (l.bezZmian) {
        assert.ok(r.ok && r.unchanged && r.body !== undefined, `${day}#${i}`);
        assert.equal(r.sha, l.bezZmian, `${day}#${i}: bezZmian rozwinięte do właściwej treści`);
        kinds.unchanged++;
      } else {
        assert.equal(r.ok, false, `${day}#${i}`);
        kinds.failed++;
      }
    }
    assert.equal(i, lines.length, `${day}: każdy wiersz oddany`);
    assert.equal(stats.lines, lines.length, `${day}: wiersze`);
    assert.equal(stats.broken, 0, `${day}: uszkodzone wiersze`);
    assert.equal(stats.unresolved, 0, `${day}: bezZmian bez treści`);
    assert.ok(kinds.full > 0 && kinds.unchanged > 0, JSON.stringify(kinds));
  }
});

test('spis dokumentów starego archiwum czyta się bez strat, każda treść na miejscu', { skip }, () => {
  const { documents } = archiveFor(RAW, profile);
  const dir = path.join(RAW, 'surowe-rozklad', 'dni');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort() : [];
  assert.deepEqual(documents.days(), files.map((f) => f.slice(0, 10)));
  let total = 0;
  for (const f of files) {
    const lines = rawLines(path.join(dir, f)).length;
    const { records, broken } = documents.records(f.slice(0, 10));
    assert.equal(broken, 0);
    assert.equal(records.length, lines);
    for (const r of records) {
      if (r.sha) assert.ok(fs.existsSync(path.join(RAW, 'surowe-rozklad', 'tresci', r.sha.slice(0, 2), `${r.sha}.gz`)), `brak treści ${r.sha}`);
    }
    total += lines;
  }
  assert.ok(total > 0);
});

test('parsery na każdej zapisanej odpowiedzi doby 8.12 (liczone niezależnie z tekstu)', { skip }, async () => {
  const file = path.join(RAW, 'surowe-zywe', `${DAY}.jsonl`);
  const n = { frames: 0, entries: 0, vehicles: 0, legacyErrors: 0, departures: 0, depEntries: 0, placeholders: 0, gone: 0, real: 0, rejected: 0, msgs: 0, stops: 0 };
  for await (const line of streamLines(file)) {
    if (!line.includes('"tresc"')) continue;
    const r = JSON.parse(line);
    const p = r.sciezka;
    if (p === 'moving_vehicles/1') {
      if (legacyErrorOf(r.tresc)) {
        n.legacyErrors++;
        assert.deepEqual(parseVehicles(r.tresc, profile), []);
        continue;
      }
      n.frames++;
      const entries = count(line, '"vehicle_side_number"');
      n.entries += entries;
      const sides = new Set(r.tresc.map((v) => String(v.vehicle_side_number).trim().replace(/^0+(?=\d)/, '')));
      const vs = parseVehicles(r.tresc, profile);
      assert.equal(vs.length, sides.size, `t=${r.t}: jeden pojazd na numer kanoniczny`);
      n.vehicles += vs.length;
      for (const v of vs) {
        assert.equal(v.plate, null);
        assert.equal(v.delayRejected, false);
        assert.ok(v.readMs !== null, `t=${r.t}: odczyt bez czasu`);
        assert.ok(v.nextStopId === null || /^\d{3}-\d{2}$/.test(v.nextStopId), v.nextStopId);
        if (v.inService) assert.ok(v.line && v.variantNo !== null && v.direction !== null && v.task && v.plannedStart);
        else assert.equal(v.delaySec, null);
      }
    } else if (p.startsWith('departures/')) {
      const d = parseDeparturesDate(r.tresc, profile);
      const entries = count(line, '"dep_time":');
      // `departures/nearest` dopełnia tablicę pustymi wierszami (wszystkie pola null).
      const placeholders = count(line, '"stop_point_id":null');
      n.depEntries += entries - placeholders;
      n.placeholders += placeholders;
      if (p.startsWith('departures/date/')) assert.equal(placeholders, 0, p);
      assert.equal(d.departures.length, entries - placeholders, p);
      assert.equal(d.skipped, placeholders, p);
      n.departures += d.departures.length;
      for (const x of d.departures) {
        if (x.departed) {
          n.gone++;
          assert.equal(x.realMs, null, `${p}: odjazd zrealizowany bez czasu rzeczywistego`);
        }
        if (x.realMs !== null) n.real++;
        if (x.delayRejected) {
          n.rejected++;
          assert.equal(x.realMs, null);
        }
      }
    } else if (p === 'msgs/1') {
      n.msgs++;
      assert.ok(Array.isArray(parseMessages(r.tresc, profile)));
    } else if (p === 'stop_points/1') {
      const stops = parseStopPoints(r.tresc, profile);
      assert.equal(stops.length, count(line, '"symbol"'));
      n.stops = stops.length;
      assert.ok(stops.some((s) => s.inBbox === false), 'słupek poza prostokątem wykryty');
    }
  }
  // Załącznik C: 36 182 odczyty w ramkach z treścią — tu policzone z tekstu archiwum.
  assert.equal(n.entries, 36182);
  assert.equal(n.legacyErrors, 1, 'jedna odpowiedź 500 zapisana po staremu jako treść');
  assert.ok(n.frames > 5000 && n.departures > 0 && n.gone > 0 && n.msgs > 0 && n.stops > 0, JSON.stringify(n));
  assert.equal(n.departures, n.depEntries, 'każdy odjazd ma słupek i godzinę');
  // Dwa odjazdy z `departures/nearest` (≈10:23) mają w `real_time` chwilę odpowiedzi bez „<<<”,
  // 3 h po planowej godzinie — odrzucone progiem z profilu, nie podane jako opóźnienie.
  assert.equal(n.rejected, 2);
  assert.ok(n.real > 6000);
});

test('Załącznik C na archiwum 8.12: odczyty, kursy z brygadą i zadaniem, wiek odczytu', { skip, timeout: 120000 }, async () => {
  const { stream } = archiveFor(RAW, profile);
  const m = await measureStreamDay(stream, DAY, profile);
  assert.deepEqual(m.stream, { lines: 30335, broken: 0, unresolved: 0 });
  // Jedna odpowiedź 500 zapisana po staremu jako treść — czytnik z poprawką oddaje ją jako błąd.
  assert.equal(m.frames.legacy_errors + m.frames.errors, 1);
  assert.equal(m.readings.in_full_frames, 36182);
  assert.equal(m.in_service.all_frames, 37954, '11.2: 37 954 odczyty w służbie');
  assert.equal(m.trips.count, 149);
  assert.equal(m.trips.with_brigade, 149);
  assert.equal(m.trips.with_task, 149);
  assert.deepEqual(m.trips.multi_brigade, [], 'żaden kurs pod dwiema brygadami');
  assert.deepEqual(m.trips.multi_task, []);
  assert.equal(m.age_s.median, 10);
  assert.equal(m.age_s.p99, 20);
  assert.equal(m.age_s.max, 130);
  assert.equal(m.age_s.over_ttl, 6, '11.2: 6 odczytów starszych niż 120 s');
  assert.equal(m.delay_rejected, 0);
});

test('znak correction na rozkładzie wydania referencyjnego: dodatnia = spóźnienie', { skip: skip || (!fs.existsSync(REFERENCE_ZIP) && 'brak wydania referencyjnego'), timeout: 120000 }, async () => {
  const { stream } = archiveFor(RAW, profile);
  const e = await delaySignEvidence(stream, DAY, profile, fs.readFileSync(REFERENCE_ZIP), { dayType: 'R' });
  assert.ok(e.compared > 20000, JSON.stringify(e));
  assert.equal(e.fits_negative, 0, 'żaden odczyt nie pasuje tylko do odwrotnego znaku');
  assert.ok(e.fits_positive > 10000);
  assert.ok(e.late_clear.positive > 3000);
  assert.equal(e.late_clear.negative, 0);
  assert.ok(e.early_clear.negative > 2000);
  assert.equal(e.early_clear.positive, 0);
});

test('kalendarz przewoźnika z departures/date w strumieniu 8.12 (adapter zgodności)', { skip }, async () => {
  const { stream, documents } = archiveFor(RAW, profile);
  const observations = await streamDayTypeObservations(stream, { days: [DAY] }, profile);
  const cal = carrierCalendar(documents, { from: DAY, to: '2027-01-21', observations }, profile);
  assert.deepEqual(cal.findings, []);
  assert.deepEqual(cal.missing, []);
  assert.equal(Object.keys(cal.days).length, 45);
  assert.deepEqual(cal.stats, { responses: 418, with_day_type: 292, empty: 126, unreadable: 0 });
  for (const d of ['2026-12-12', '2026-12-19', '2026-12-26', '2027-01-02']) assert.equal(cal.days[d], 'S', d);
  for (const d of ['2026-12-13', '2026-12-20', '2026-12-27', '2027-01-03']) assert.equal(cal.days[d], 'N', d);
  // Źródło podaje R w święta (25.12, 1.01, 6.01) — rozbieżność z rejestrem kalendarza zgłoszona w pytaniach.
  for (const d of ['2026-12-25', '2027-01-01', '2027-01-06']) assert.equal(cal.days[d], 'R', d);
});
