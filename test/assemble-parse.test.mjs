// Parsery stron Rozkładu7xp (4.2, krok 3) — każda reguła na zapisanej stronie z archiwum
// (`test/fixtures/assemble/`, doba 2026-12-08), przypadki brzegowe przez podmianę fragmentu
// zapisanej strony. Odbiór (GTFS_TEST_DATA): na każdej stronie `r7xp` archiwum liczba odjazdów
// parsera równa się liczbie z niezależnego, prostego licznika.
//   GTFS_TEST_DATA=… node --test test/assemble-parse.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOperator } from '../src/config.mjs';
import { formatHm } from '../src/lib/time.mjs';
import { archiveFor } from '../src/archive/raw.mjs';
import { cleanText } from '../src/adapters/rozklad7xp/html.mjs';
import {
  countDeparturesNaive, dayStartOf, dayTypeOfLpDay, linie, lpDayOf, pageOf, parseLegend, r7xp, rozQR, serviceSecs, stopsLatLng,
} from '../src/adapters/rozklad7xp/parse.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'test', 'fixtures', 'assemble');
const read = (f) => fs.readFileSync(path.join(FIX, f), 'utf8');
const profile = loadOperator('zkm-ilawa');
const kinds = (problems) => problems.map((p) => `${p.severity}:${p.kind}`).sort();
const at = (list, hhmm) => list.find((d) => formatHm(d.time) === hhmm);

test('stopsLatLng: słupki z nazwą, liniami i współrzędnymi; nazwa urwana w encji oznaczona', () => {
  const { stops, problems } = stopsLatLng(read('stopsLatLng.json'));
  assert.equal(stops.length, 88);
  const s = stops.find((x) => x.id === '002-00');
  assert.equal(s.name, 'Długa'); // ł z JSON-a
  assert.deepEqual(s.lines, ['1']);
  assert.ok(Number.isFinite(s.lat) && Number.isFinite(s.lon));
  // „ul. Kwidzy&ńska” — znak & przed literą spoza ASCII to śmieć źródła, nie encja
  assert.ok(stops.some((x) => x.name === 'ul. Kwidzyńska'));
  const cut = stops.find((x) => x.id === '041-02');
  assert.equal(cut.nameTruncated, true);
  assert.equal(cut.name, 'Iława ul. Lipowy Dwór (obok kościo');
  assert.deepEqual(kinds(problems), ['info:truncated_name']);
});

test('linie: wzorce tras w kolejności źródła, z KierAB i nazwami słupków', () => {
  const { patterns, problems } = linie(read('linie.json'));
  assert.equal(problems.length, 0);
  assert.equal(patterns.length, 12);
  assert.deepEqual([...new Set(patterns.map((p) => p.line))], ['1', '2', '3', '4', '5', '7']);
  const a1 = patterns[0];
  assert.equal(a1.id, '00/0/WAP-A-1');
  assert.equal(a1.kierAB, 'A');
  assert.equal(a1.description, 'Dworcowa');
  assert.equal(a1.stops.length, 19);
  assert.deepEqual(a1.stops.slice(0, 2).map((s) => [s.id, s.name]), [['002-01', 'Długa'], ['069-01', 'Iława ul. Lubawska II']]);
  // KierAB jest daną źródła, nie wyprowadzamy go z identyfikatora wzorca (WAP-B-7 ma „A”)
  assert.equal(patterns.find((p) => p.id === '00/0/WAP-B-7').kierAB, 'A');
});

test('r7xp: odjazdy wszystkich typów dni, minuty w zagnieżdżonych <span>, litery, legenda, trasa', () => {
  const html = read('r7xp-005-01-1.html');
  const p = r7xp(html, profile);
  assert.equal(p.stopId, '005-01');
  assert.equal(p.line, '1');
  assert.equal(p.direction, 'Długa');
  assert.equal(p.validFrom, '2026-09-01');
  assert.equal(p.terminal, false);
  assert.equal(p.missing, false);
  assert.deepEqual(p.dayLabels, ['Roboczy', 'Sobota', 'Niedziela']);
  assert.deepEqual(Object.fromEntries(Object.entries(p.days).map(([k, v]) => [k, v.length])), { R: 16, S: 7, N: 6 });
  // „08 | 00c. 35c.” — dwie minuty w osobnych <span> w komórce minut
  assert.deepEqual(at(p.days.R, '08:00').letters, ['c']);
  assert.deepEqual(at(p.days.R, '08:35').letters, ['c']);
  // „13 | 08. 30c.” — minuta bez oznaczenia obok minuty w <span>
  assert.deepEqual(at(p.days.R, '13:08').letters, []);
  assert.deepEqual(at(p.days.R, '13:30').letters, ['c']);
  // dwie litery przy jednej minucie („24sp”)
  assert.deepEqual(at(p.days.R, '07:24').letters, ['s', 'p']);
  // minuta wyróżniona jako „teraz” (własny <span> bez kropki) też jest odjazdem
  assert.deepEqual(at(p.days.R, '19:55').letters, []);
  // legenda i znaczenia z reguł profilu; litera nierozpoznana to wpis, nie zgadywanie
  assert.deepEqual(p.legend.map((e) => [e.letter, e.meaning]), [['c', null], ['s', 'school'], ['p', 'short_destination']]);
  assert.deepEqual(kinds(p.problems), ['warning:unrecognized_letter']);
  assert.equal(p.route.length, 21);
  assert.equal(countDeparturesNaive(html), 16 + 7 + 6);
});

test('r7xp: druga strona — litera skróconego celu, trasa „min, przystanki”, błąd PHP nie psuje odjazdów', () => {
  const html = read('r7xp-051-01-1.html');
  const p = r7xp(html, profile);
  assert.deepEqual([p.stopId, p.line, p.direction], ['051-01', '1', 'Dworcowa']);
  assert.deepEqual(Object.fromEntries(Object.entries(p.days).map(([k, v]) => [k, v.length])), { R: 19, S: 14, N: 12 });
  assert.deepEqual(p.days.R.slice(0, 2).map((d) => [formatHm(d.time), d.letters.join('')]), [['07:23', ''], ['08:26', 'd']]);
  assert.deepEqual(p.legend, [{ letter: 'd', text: 'do Długiej', meaning: 'short_destination' }]);
  assert.equal(p.route.length, 19);
  // przed tym słupkiem „- Nazwa” bez minut, od niego „min - Nazwa”
  assert.deepEqual(p.route[0], { stopId: '002-01', offsetMin: null, name: 'Długa' });
  assert.deepEqual(p.route[4], { stopId: '051-01', offsetMin: 0, name: 'Piaskowa' });
  assert.deepEqual(p.route.at(-1), { stopId: '079-00', offsetMin: 26, name: 'Dworcowa' });
  assert.equal(countDeparturesNaive(html), 19 + 14 + 12);
});

test('r7xp: strona krańca (pusty kierunek, przyjazdy, błąd PHP) i strona „Brak rozkładu”', () => {
  const html = read('r7xp-006-00-5.html');
  const t = r7xp(html, profile);
  assert.equal(t.terminal, true);
  assert.equal(t.direction, '');
  assert.equal(t.broken, true);
  assert.deepEqual(Object.keys(t.days), ['R']);
  assert.equal(t.days.R.length, 4);
  assert.deepEqual(t.days.R[0].letters, ['s', 't']);
  assert.deepEqual(kinds(t.problems), ['info:terminal_page_broken', 'warning:letter_without_legend', 'warning:letter_without_legend']);
  assert.equal(countDeparturesNaive(html), 4);

  const m = r7xp(read('r7xp-029-01-7.html'), profile);
  assert.equal(m.missing, true);
  assert.equal(m.stopId, '029-01');
  assert.deepEqual(m.days, {});
  assert.deepEqual(kinds(m.problems), ['warning:missing_timetable']);
});

test('r7xp: nieznana etykieta typu dnia to błąd strony, godziny ≥ 24:00 nie są obcinane', () => {
  const base = read('r7xp-005-01-1.html');
  const unknown = r7xp(base.replace('> Roboczy</button>', '> Świąteczny</button>'), profile);
  assert.deepEqual(Object.keys(unknown.days).sort(), ['N', 'S']);
  assert.ok(unknown.problems.some((x) => x.kind === 'unknown_day_label' && x.severity === 'error' && x.data.label === 'Świąteczny'));

  const late = r7xp(base.replace('<span class="godz bg-secondary bg-gradient">21</span>', '<span class="godz bg-secondary bg-gradient">24</span>'), profile);
  const last = late.days.R.at(-1);
  assert.equal(last.time, 24 * 3600 + 5 * 60);
  assert.equal(formatHm(last.time), '24:05');
});

test('doba obsługi: godzina przed początkiem doby należy do doby poprzedniej (+24 h), ≥ 24:00 bez zmian', () => {
  const start = dayStartOf(profile);
  assert.equal(start, 3 * 3600);
  assert.equal(serviceSecs('00', '15', start), 24 * 3600 + 15 * 60);
  assert.equal(serviceSecs('02', '59', start), 26 * 3600 + 59 * 60);
  assert.equal(serviceSecs('03', '00', start), 3 * 3600);
  assert.equal(serviceSecs('24', '10', start), 24 * 3600 + 10 * 60);
  assert.deepEqual([lpDayOf('R', profile), lpDayOf('S', profile), lpDayOf('N', profile)], [1, 2, 3]);
  assert.equal(dayTypeOfLpDay('3', profile), 'N');
});

test('rozQR: typ dnia z etykiety strony, przebiegi z wierszami bez nazwy, pełna lista pozycji', () => {
  const html = read('rozQR-005-01-1-0700.html');
  const q = rozQR(html, profile);
  assert.equal(q.stopName, 'Dworcowa');
  assert.deepEqual([q.dayLabel, q.dayType], ['Roboczy', 'R']);
  assert.equal(q.departures.length, 6);
  assert.equal(q.listed.length, 6);
  const d = q.departures.find((x) => x.line === '1');
  assert.equal(formatHm(d.time), '07:24');
  assert.deepEqual(d.letters, ['s', 'p']);
  assert.equal(d.run.length, 13);
  assert.equal(d.run[0].name, 'Dworcowa');
  assert.equal(d.run[0].time, d.time);
  // ostatni wiersz: godzina bez nazwy (kraniec spoza wykazu źródła) — zostaje, decyduje budowa
  assert.equal(d.run.at(-1).name, '');
  assert.equal(formatHm(d.run.at(-1).time), '07:44');
  assert.ok(d.run.every((r, i) => i === 0 || r.time >= d.run[i - 1].time));
  assert.deepEqual(kinds(q.problems), ['info:unnamed_run_row']);

  const unknown = rozQR(html.replace('nrStop=005-01">Roboczy</a>', 'nrStop=005-01">Świąteczny</a>'), profile);
  assert.equal(unknown.dayType, null);
  assert.ok(unknown.problems.some((x) => x.kind === 'unknown_day_label' && x.severity === 'error'));
});

test('encje i nazwy: dekodowanie, urwana encja na końcu, śmieciowy & przed literą', () => {
  assert.deepEqual(cleanText('I&#322;awa  ul.&nbsp;Lubawska'), { text: 'Iława ul. Lubawska', truncated: false });
  assert.deepEqual(cleanText('Lipowy Dwór (obok kościo&#x01'), { text: 'Lipowy Dwór (obok kościo', truncated: true });
  assert.deepEqual(cleanText('Kamie&ń Duży'), { text: 'Kamień Duży', truncated: false });
  assert.deepEqual(parseLegend('Legenda: s- kursuje w dni nauki szkolnej / k- do Celu /między wiaduktami/'), [
    { letter: 's', text: 'kursuje w dni nauki szkolnej' },
    { letter: 'k', text: 'do Celu /między wiaduktami/' },
  ]);
});

test('rodzaj strony z adresu', () => {
  const kind = (u) => pageOf(u)?.kind ?? null;
  assert.equal(kind('https://example.invalid/m/data2json.php?IDKlienta=X&co=stopsLatLng'), 'stopsLatLng');
  assert.equal(kind('https://example.invalid/m/data2json.php?IDKlienta=X&co=linie'), 'linie');
  assert.equal(kind('https://example.invalid/m/rozQR.php?IDKlienta=X&nrStop=005-01&LpDay=1&Time=07%3A00'), 'rozQR');
  assert.equal(kind('https://example.invalid/m/r7xp.php?IDKlienta=X&cmd=rozID&ID=005-01&IDLinii=1'), 'r7xp');
});

// --- odbiór kroku 3 na archiwum ------------------------------------------------------------
const DATA = process.env.GTFS_TEST_DATA;
const skip = !DATA && 'brak GTFS_TEST_DATA';

for (const [day, want] of [['2026-12-07', { pages: 208, departures: 5455 }], ['2026-12-08', { pages: 208, departures: 5455 }]]) {
  test(`odbiór ${day}: każda strona r7xp — parser liczy tyle odjazdów co prosty licznik`, { skip }, () => {
    const arch = archiveFor(path.join(path.resolve(DATA), 'surowe', profile.slug), profile);
    const docs = arch.documents.documentsOfDay(day, { source: 'rozklad7xp' });
    let pages = 0;
    let departures = 0;
    const wrong = [];
    for (const [url, { text }] of docs) {
      if (pageOf(url)?.kind !== 'r7xp') continue;
      const p = r7xp(text, profile);
      const n = Object.values(p.days).reduce((a, l) => a + l.length, 0);
      if (n !== countDeparturesNaive(text)) wrong.push(`${url}: ${n} ≠ ${countDeparturesNaive(text)}`);
      if (p.problems.some((x) => x.severity === 'error')) wrong.push(`${url}: ${p.problems.map((x) => x.kind).join(',')}`);
      pages++;
      departures += n;
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual({ pages, departures }, want);
  });
}
