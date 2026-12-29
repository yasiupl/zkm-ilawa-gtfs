// Parsery systemu tablic na zapisanych odpowiedziach (krok 3) — wycinki archiwum 8.12.2026
// w test/fixtures/sources (tablice rejestracyjne zastąpione „TEST 00000”).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadOperator } from '../src/config.mjs';
import { localToEpochMs, parseHms, serviceTimeToEpochMs } from '../src/lib/time.mjs';
import {
  SOURCE, canonicalSide, canonicalStopId, isEmptyValue, legacyErrorOf, normalizeName, parseDayTypes,
  parseDeparturesDate, parseLines, parseMessages, parseSourceTime, parseStopPoints, parseVariantId,
  parseVariants, parseVehicles, sourceProfile,
} from '../src/adapters/epasazer/parse.mjs';
import { epasazerPathOf, epasazerPaths, epasazerUrl } from '../src/adapters/epasazer/fetch.mjs';

const profile = loadOperator('zkm-ilawa');
const fixture = (name) => JSON.parse(fs.readFileSync(new URL(`./fixtures/sources/${name}`, import.meta.url), 'utf8'));
const withSource = (patch, top = {}) => ({ ...profile, ...top, sources: { ...profile.sources, [SOURCE]: { ...profile.sources[SOURCE], ...patch } } });

test('pojazdy: wycinek ramki — numer boczny, wariant, słupek, czas lokalny, brak tablic', () => {
  const { t_ms: fetchedMs, body } = fixture('moving_vehicles.json');
  const vehicles = parseVehicles(body, profile);
  assert.equal(vehicles.length, body.length);
  assert.deepEqual(vehicles.map((v) => v.side), ['3', '4', '6', '7', '10', '5', '15', '2', '11', '9']);
  assert.ok(vehicles.every((v) => v.plate === null), 'profil nie publikuje tablic');

  const v3 = vehicles[0];
  assert.equal(v3.sideRaw, '03');
  assert.equal(v3.line, '3');
  assert.equal(v3.variantId, '3_3_1');
  assert.equal(v3.variantNo, 3);
  assert.equal(v3.direction, 1);
  assert.equal(v3.task, '1969');
  assert.equal(v3.brigade, '2BA');
  assert.equal(v3.plannedStart, '13:28:00');
  assert.equal(v3.plannedEnd, '13:52:00');
  assert.equal(v3.delaySec, -59);
  assert.equal(v3.nextStopId, '087-01');
  assert.equal(v3.destination, 'Nowa Wieś');
  assert.equal(v3.inService, true);
  assert.equal(v3.readMs, localToEpochMs('2026-12-08', 13 * 3600 + 27 * 60, 'Europe/Warsaw'));

  // `last_time` to czas lokalny: wiek odczytu w chwili pobrania jest mały i dodatni,
  // a czytany jako UTC wyszedłby godzinę w przyszłości.
  for (const v of vehicles) {
    const age = (fetchedMs - v.readMs) / 1000;
    assert.ok(age >= 0 && age < 120, `wiek odczytu ${age} s`);
    const asUtc = Date.parse(`${body[vehicles.indexOf(v)].last_time.replace(' ', 'T')}Z`);
    assert.ok((fetchedMs - asUtc) / 1000 < -3000);
  }

  // Pojazd bez kursu: pusta wartość „ - ” to brak, nie napis; correction 0 to wypełniacz.
  const idle = vehicles.find((v) => v.side === '15');
  assert.equal(idle.sideRaw, '015');
  assert.equal(idle.inService, false);
  assert.equal(idle.line, null);
  assert.equal(idle.task, null);
  assert.equal(idle.brigade, null);
  assert.equal(idle.plannedStart, null);
  assert.equal(idle.delaySec, null);
  assert.equal(idle.nextStopId, null);
  assert.equal(idle.lat, null, '(0, 0) to brak fiksu');
  assert.equal(idle.lon, null);
  // „- brak -” nie jest pustą wartością z profilu — zostaje napisem (pytanie w .praca/pytania-ZRODLA.md).
  assert.equal(idle.destination, '- brak -');
  assert.equal(parseVehicles(body, withSource({ empty_values: ['- brak -'] }))[6].destination, null);

  // Brygada z literą O zamiast zera zostaje taka, jak podało źródło (normalizacja nazw dotyczy nazw).
  assert.equal(vehicles[1].brigade, 'O1A');
  // Cel z przedrostkiem miejscowości — normalizacja nazw z profilu.
  assert.equal(vehicles[4].destination, 'ul. Lipowy Dwór (ogrody)');
  assert.equal(vehicles[4].nextStopId, null);
});

test('pojazdy: „015” i „15” w jednej ramce to jeden pojazd — zostaje nowszy odczyt', () => {
  const base = fixture('moving_vehicles.json').body[0];
  const older = { ...base, vehicle_side_number: '015', last_time: '2026-12-08 13:27:00' };
  const newer = { ...base, vehicle_side_number: '15', last_time: '2026-12-08 13:27:08', correction: 30 };
  const out = parseVehicles([older, newer, { ...base, vehicle_side_number: '0' }], profile);
  assert.equal(out.length, 2);
  assert.equal(out[0].side, '15');
  assert.equal(out[0].delaySec, 30);
  assert.equal(out[1].side, '0', 'samo zero zostaje zerem');
  assert.equal(parseVehicles([newer, older], profile)[0].delaySec, 30, 'kolejność w ramce nie ma znaczenia');
  // Inna postać numeru w profilu — bez zdejmowania zer.
  assert.equal(canonicalSide('015', { ...profile, vehicles: { ...profile.vehicles, side_number: 'as_is' } }), '015');
  assert.equal(canonicalSide('A12', profile), 'A12');
});

test('pojazdy: znak correction — dodatnia to spóźnienie (dowód na rozkładzie wydania referencyjnego)', () => {
  const { late, early } = fixture('delay-sign.json');
  const tz = profile.tz;
  const plannedMs = (e, field) => serviceTimeToEpochMs(e.service_date, parseHms(e[field]), tz);

  const [l] = parseVehicles([late.vehicle], profile);
  // Odczyt po planowym przyjeździe na następny słupek: pojazd na pewno jest spóźniony.
  assert.ok(l.readMs > plannedMs({ ...late.next, service_date: late.service_date }, 'arrival_time') + 300000);
  assert.ok(l.delaySec > 0, `spóźniony pojazd ma correction ${l.delaySec}`);

  const [e] = parseVehicles([early.vehicle], profile);
  const prevDeparture = plannedMs({ ...early.previous, service_date: early.service_date }, 'departure_time');
  assert.ok(e.readMs < prevDeparture - 180000, 'odczyt przed planowym odjazdem z poprzedniego słupka');
  assert.ok(e.delaySec < 0, `pojazd przed czasem ma correction ${e.delaySec}`);
  // Wartość zgadza się z różnicą czasu co do minuty — ta sama konwencja co `delay` w GTFS-RT.
  assert.ok(Math.abs(e.delaySec - (e.readMs - prevDeparture) / 1000) <= 60);
});

test('pojazdy: odchyłka ponad max_delay_s odrzucona, nie podana jako opóźnienie', () => {
  const base = fixture('moving_vehicles.json').body[0];
  const max = profile.sources[SOURCE].max_delay_s;
  const [ok, over, under] = parseVehicles([
    { ...base, vehicle_side_number: '1', correction: max },
    { ...base, vehicle_side_number: '2', correction: max + 1 },
    { ...base, vehicle_side_number: '3', correction: -(max + 1) },
  ], profile);
  assert.equal(ok.delaySec, max);
  assert.equal(ok.delayRejected, false);
  assert.equal(over.delaySec, null);
  assert.equal(over.delayRejected, true);
  assert.equal(under.delayRejected, true);
  assert.equal(over.inService, true, 'odrzucona jest odchyłka, nie pojazd');
});

test('normalizacja z profilu: pusta wartość, słupek kanoniczny, wariant, nazwy, czas', () => {
  assert.equal(isEmptyValue(' - ', profile), true);
  assert.equal(isEmptyValue('  -  ', profile), true, 'białe znaki wokół pustej wartości');
  assert.equal(isEmptyValue('', profile), true);
  assert.equal(isEmptyValue('-', profile), true, 'porównanie bez białych znaków wokół');
  assert.equal(isEmptyValue('--', profile), false);
  assert.equal(isEmptyValue('0', profile), false);
  assert.equal(canonicalStopId('00501', profile), '005-01');
  assert.equal(canonicalStopId('005-01', profile), '005-01', 'postać kanoniczna zostaje');
  assert.equal(canonicalStopId('X1', profile), 'X1', 'nieznana postać bez zgadywania');
  assert.equal(canonicalStopId(' - ', profile), null);
  assert.equal(canonicalSide('015', profile), '15');
  assert.equal(canonicalSide('15', profile), '15');
  assert.deepEqual(parseVariantId('3_5_0', profile), { id: '3_5_0', line: '3', variantNo: 5, direction: 0, recognized: true });
  assert.deepEqual(parseVariantId('3_X', profile), { id: '3_X', line: null, variantNo: null, direction: null, recognized: false });
  assert.equal(parseVariantId('', profile), null);
  assert.equal(normalizeName('Iława ul. Lubawska O2', profile), 'ul. Lubawska 02');
  assert.equal(normalizeName('Księżnej  Dobrawy 02', profile), 'Księżnej Dobrawy 02');
  assert.equal(normalizeName('Odnowiciela O3', profile), 'Odnowiciela 03');
  assert.equal(normalizeName('OSiR', profile), 'OSiR', 'litera O bez cyfry zostaje');
  assert.equal(parseSourceTime('2026-12-08 13:27:00', profile), Date.parse('2026-12-08T12:27:00Z'));
  assert.equal(parseSourceTime('2026-07-08 13:27:00.123456', profile), Date.parse('2026-07-08T11:27:00Z'), 'czas letni, ułamki odcięte');
  assert.equal(parseSourceTime('2026-12-08T13:27:00Z', profile), Date.parse('2026-12-08T13:27:00Z'), 'strefa jawna wygrywa');
  assert.equal(parseSourceTime('2026-12-08 25:00:00', profile), null);
  assert.equal(parseSourceTime(' - ', profile), null);
});

test('parser bierze wszystko z profilu — inny przewoźnik, inne formaty', () => {
  const other = {
    slug: 'inny', tz: 'Europe/London', agency: { timezone: 'Europe/London', lang: 'en' },
    names: { strip: ['^Town\\s+'], replace: [] }, vehicles: { side_number: 'as_is', publish_plates: true }, day_types: ['W'],
    sources: { [SOURCE]: { base_url: 'http://127.0.0.1:1/api', carrier: '7', empty_value: 'n/a', stop_id: { pattern: '^(\\d{2})(\\d{2})$', format: '$1/$2' }, variant_id: { pattern: '^L(?<line>\\d+)V(?<variant>\\d+)D(?<direction>[01])$' }, max_delay_s: 600 } },
  };
  const [v] = parseVehicles([{ vehicle_side_number: '007', registration_number: 'TEST 00000', task_number: '5', brigade_number: 'n/a', line_variant_id: 'L12V3D0', start_course: '7:05', correction: 601, last_time: '2026-07-01 10:00:00', next_stop_id: '1234', direction: 'Town Hall', position: { lat: 51.5, lon: -0.1 } }], other);
  assert.equal(v.side, '007');
  assert.equal(v.plate, 'TEST 00000', 'profil publikuje tablice');
  assert.equal(v.brigade, null);
  assert.equal(v.line, '12');
  assert.equal(v.variantNo, 3);
  assert.equal(v.direction, 0);
  assert.equal(v.plannedStart, '07:05:00');
  assert.equal(v.delayRejected, true);
  assert.equal(v.nextStopId, '12/34');
  assert.equal(v.destination, 'Hall');
  assert.equal(v.readMs, Date.parse('2026-07-01T09:00:00Z'));
  assert.equal(epasazerPaths(other).vehicles(), 'moving_vehicles/7');
  assert.throws(() => parseVehicles([], { slug: 'bez-zrodla', sources: {} }), TypeError);
  assert.throws(() => sourceProfile({ slug: 'bez-zrodla', sources: {} }), /nie opisuje systemu tablic/);
});

test('odjazdy z doby: typ dnia z odpowiedzi, pusta odpowiedź bez typu, sprzeczność bez zgadywania', () => {
  const dd = fixture('departures_date.json');
  const r = parseDeparturesDate(dd['2026-12-08'], profile, { date: '2026-12-08' });
  assert.equal(r.dayType, 'R');
  assert.deepEqual(r.dayTypes, ['R']);
  assert.equal(r.departures.length, dd['2026-12-08'].length);
  for (const d of r.departures) {
    assert.equal(d.stopId, '082-02');
    assert.match(d.time, /^\d{2}:\d{2}:\d{2}$/);
    assert.equal(d.dayType, 'R');
    assert.ok(d.operatorTripId);
    assert.ok(d.variantId && d.variantNo !== null && d.direction !== null);
  }
  assert.equal(parseDeparturesDate(dd['2026-12-12'], profile).dayType, 'S');
  assert.equal(parseDeparturesDate(dd['2026-12-13'], profile).dayType, 'N');
  assert.deepEqual(parseDeparturesDate(dd.empty.body, profile), { dayType: null, dayTypes: [], departures: [], skipped: 0 });
  const mixed = parseDeparturesDate([...dd['2026-12-12'], ...dd['2026-12-13']], profile);
  assert.equal(mixed.dayType, null);
  assert.deepEqual(mixed.dayTypes, ['N', 'S']);
  // Odjazd bez słupka albo godziny nie jest odjazdem, ale jego typ dnia się liczy.
  const broken = parseDeparturesDate([{ ...dd['2026-12-12'][0], dep_time: ' - ' }], profile);
  assert.equal(broken.skipped, 1);
  assert.equal(broken.dayType, 'S');
  assert.equal(parseDeparturesDate({ blad: 500, tresc: '<html>' }, profile).dayType, null);
});

test('odjazdy: „<<<” to odjazd zrealizowany — real_time to chwila odpowiedzi, nie czas rzeczywisty', () => {
  const { body } = fixture('departures_nearest.json');
  const [gone, real, plain] = parseDeparturesDate(body, profile).departures;
  assert.equal(gone.departed, true);
  assert.equal(gone.realMs, null);
  assert.equal(gone.delaySec, null);
  assert.equal(real.departed, false);
  assert.equal(real.time, '05:41:00');
  assert.equal(real.realMs, Date.parse('2026-12-08T04:39:30Z'));
  assert.equal(real.delaySec, -90);
  assert.equal(plain.realMs, null, 'bez `_real` nie ma czasu rzeczywistego');
  assert.equal(plain.stopId, '006-02');
  // Odchyłka czasu rzeczywistego ponad próg z profilu odpada (dawne „13 h opóźnienia”).
  const far = parseDeparturesDate([{ ...body[1], real_time: '2026-12-08T18:40:00' }], profile).departures[0];
  assert.equal(far.realMs, null);
  assert.equal(far.delayRejected, true);
});

test('komunikaty: kształt nieustalony — parser odporny, identyfikatory stałe', () => {
  assert.deepEqual(parseMessages([], profile), []);
  assert.deepEqual(parseMessages({ blad: 500, tresc: '<html>' }, profile), []);
  for (const junk of [null, undefined, 42, true, {}, [null, 1, [], {}], '   ', { a: { b: 1 } }]) {
    assert.deepEqual(parseMessages(junk, profile), [], `bez wyjątku i bez śmieci dla ${JSON.stringify(junk)}`);
  }
  const items = [
    { id: 17, title: 'Objazd', content: 'Linia 3 kursuje objazdem', date_from: '2026-12-08 05:00:00', date_until: '2026-12-09 23:00:00', lines: '3, 5', stop_points: ['00501', { id: '00602' }] },
    { message: 'Zmiana rozkładu', line_variant_id: '1_4_1' },
    { text: ' - ' },
    { opis: 'bez tekstu w znanych polach' },
  ];
  const out = parseMessages(items, profile);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], {
    id: '17', text: 'Linia 3 kursuje objazdem', title: 'Objazd', lang: 'pl',
    start_ms: Date.parse('2026-12-08T04:00:00Z'), end_ms: Date.parse('2026-12-09T22:00:00Z'),
    lines: ['3', '5'], stops: ['005-01', '006-02'],
  });
  assert.equal(out[1].text, 'Zmiana rozkładu');
  assert.deepEqual(out[1].lines, ['1']);
  assert.match(out[1].id, /^m-[0-9a-f]{10}$/);
  assert.equal(parseMessages(items, profile)[1].id, out[1].id, 'identyfikator stały między ramkami');
  assert.deepEqual(parseMessages({ messages: items }, profile), out, 'obiekt z listą');
  assert.equal(parseMessages(items[1], profile)[0].id, out[1].id, 'pojedynczy komunikat');
  assert.equal(parseMessages('Uwaga: utrudnienia', profile)[0].text, 'Uwaga: utrudnienia');
  // „||” rozdziela kierunki w opisie jednej linii, nie linie.
  assert.deepEqual(parseMessages([{ text: 'x', lines: '3 - Nowa Wieś - >Długa || Długa - >Nowa Wieś' }], profile)[0].lines, ['3']);
  assert.equal(parseMessages([items[1], items[1]], profile).length, 1, 'duplikat w jednej odpowiedzi');
  assert.equal(parseMessages([{ text: 'x', title: { pl: 'Tytuł', en: 'Title' } }], profile)[0].title, 'Tytuł');
});

test('rejestry systemu tablic: słupki, linie, warianty, ciąg słupków wariantu, typy dni', () => {
  const stops = parseStopPoints(fixture('stop_points.json').body, profile);
  const byId = Object.fromEntries(stops.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId), ['002-00', '004-01', '004-02', '020-02', '082-00', '090-01']);
  assert.equal(byId['004-02'].name, 'ul. Lubawska 02', 'przedrostek miejscowości zdjęty, O → 0');
  assert.equal(byId['004-02'].nameRaw, 'Iława ul. Lubawska O2');
  assert.equal(byId['004-02'].idRaw, '00402');
  assert.deepEqual(byId['004-02'].lines, ['1']);
  assert.equal(byId['004-01'].inBbox, true);
  assert.equal(byId['090-01'].inBbox, false, 'słupek 33 km od miasta — poza prostokątem z profilu');

  const lines = parseLines(fixture('lines_1.json').body, profile);
  assert.equal(lines.length, 6);
  assert.deepEqual(lines[0], { id: '1', line: '1', name: 'Piaskowa - Odnowiciela', nameRaw: '1 - Piaskowa - Odnowiciela' });

  const variants = parseVariants(fixture('variants_1_line_id_3.json').body, profile);
  assert.equal(variants.length, 7);
  assert.ok(variants.every((v) => v.recognized && v.line === '3' && v.lineId === '3' && (v.direction === 0 || v.direction === 1)));
  assert.equal(variants[0].id, '3_1_1');
  assert.equal(variants[0].destination, 'Księżnej Dobrawy 02');
  assert.equal(variants[0].main, false);

  const seq = parseStopPoints(fixture('stop_points_1_by_variant_3_5_0.json').body, profile);
  assert.equal(seq.length, 16);
  assert.ok(seq.every((s) => /^\d{3}-\d{2}$/.test(s.id)), 'identyfikatory kanoniczne');
  assert.equal(seq[0].id, '029-01');

  assert.deepEqual(parseDayTypes([{ id: 'R', name: 'Robocze', mask: 31 }, 'S', 'R', { symbol: 'X' }, null], profile), [
    { id: 'R', name: 'Robocze', mask: 31, known: true },
    { id: 'S', name: null, mask: null, known: true },
    { id: 'X', name: null, mask: null, known: false },
  ]);
  for (const junk of [null, 42, 'x', {}, { blad: 500 }]) {
    assert.deepEqual(parseStopPoints(junk, profile), []);
    assert.deepEqual(parseLines(junk, profile), []);
    assert.deepEqual(parseVariants(junk, profile), []);
    assert.deepEqual(parseDayTypes(junk, profile), []);
    assert.deepEqual(parseVehicles(junk, profile), []);
  }
});

test('stary zapis błędu w treści i adresy źródła z profilu', () => {
  assert.deepEqual(legacyErrorOf({ blad: 500, tresc: '<html>' }), { status: 500, error: '500', head: '<html>' });
  assert.equal(legacyErrorOf({ blad: 500, inne: 1 }), null);
  assert.equal(legacyErrorOf([]), null);
  const p = epasazerPaths(profile);
  assert.equal(p.vehicles(), 'moving_vehicles/1');
  assert.equal(p.messages(), 'msgs/1');
  assert.equal(p.departuresDate('00501', '2026-12-08'), 'departures/date/1/00501/20261208');
  assert.equal(p.stopPointsByVariant('3_5_0'), 'stop_points/1/by_variant/3_5_0');
  assert.equal(p.variants('3'), 'variants/1/line_id/3');
  const url = epasazerUrl(profile, p.lines());
  assert.equal(url, `${profile.sources[SOURCE].base_url}/lines/1`);
  assert.equal(epasazerPathOf(profile, url), 'lines/1');
  assert.equal(epasazerPathOf(profile, 'http://127.0.0.1/lines/1'), null);
});
