#!/usr/bin/env node
// Jednorazowe przeniesienie rejestrów pierwszej implementacji do formatu 1.0.0 (SPEC 15, krok 4).
//
//   node src/registers/migrate-legacy.mjs --from <katalog automatyzacji pierwszej implementacji> \
//        --operator <slug> [--to <katalog rejestrów>] [--apply]
//
// Bez `--apply` niczego nie zapisuje — tylko wypisuje, co by zapisał (8.5: zasiew nie zapisuje
// bez wyraźnego polecenia). Czyta wyłącznie stare **rejestry** (`rejestry/*.csv|json`,
// `korekty.json`) i tabelę kolorów linii z kodu starej budowy — nigdy opublikowanych wyników
// budowy (8.5: rejestry nie mogą być pochodną poprzedniej budowy).
//
// Co zmienia się przy przenosinach i dlaczego:
// - wartości wyliczone wypadają (zasada 2): liczba kursów wariantu, flaga „najdłuższy”, liczba
//   słupków kursu, liczba punktów i odcinków przebiegu — wylicza je budowa i podaje raport;
// - cechy kursu (linia, typ dnia, wariant, start) wypadają z rejestru kursów, bo klucz odwraca
//   się bez tabeli (6.3);
// - poprawka ręczna słupka przechodzi do `corrections.json` (z powodem, źródłem i datą);
// - święta dostają pole rozkładu (typ dnia), a nie założenie w kodzie (8.3);
// - ferie zimowe dostają osobną listę ze źródłem — nie są wyliczalne;
// - identyfikator przebiegu (`shape_id`) zostaje zapisany przy wariancie: w pierwszej
//   implementacji nadawała go budowa po kolei, a identyfikator zależny od kolejności rozrywa
//   się przy każdej zmianie (6.2). Wartości są te same co w dotychczasowych wydaniach.
import fs from 'node:fs';
import path from 'node:path';
import { parseCsv, toCsv } from '../lib/csv.mjs';
import { writeFileAtomic } from '../lib/atomic.mjs';
import { addDays } from '../lib/time.mjs';
import { loadOperator, DEFAULT_OPERATORS_DIR } from '../config.mjs';
import { STOP_COLUMNS, validateRegister, loadRegisters, RegisterError } from './load.mjs';

const LEGACY_WEEKDAYS = { poniedzialek: 1, wtorek: 2, sroda: 3, czwartek: 4, piatek: 5, sobota: 6, niedziela: 7 };
const LEGACY_TIMETABLE_DAY = { niedzielny: 7, sobotni: 6, roboczy: 1 };

/** Wielkanoc (algorytm Meeusa/Jonesa/Butchera) jako `YYYY-MM-DD` — bez `Date` w strefie procesu. */
export function easter(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Nazwa dnia ustawowo wolnego (ustawa z 18 stycznia 1951 r. z późn. zm.) albo `null`. */
export function holidayName(date) {
  const year = Number(date.slice(0, 4));
  const e = easter(year);
  const fixed = {
    '01-01': 'Nowy Rok', '01-06': 'Trzech Króli', '05-01': 'Święto Pracy', '05-03': 'Święto Konstytucji 3 Maja',
    '08-15': 'Wniebowzięcie Najświętszej Maryi Panny', '11-01': 'Wszystkich Świętych',
    '11-11': 'Narodowe Święto Niepodległości', '12-24': 'Wigilia Bożego Narodzenia',
    '12-25': 'Boże Narodzenie (pierwszy dzień)', '12-26': 'Boże Narodzenie (drugi dzień)',
  };
  const movable = {
    [e]: 'Wielkanoc', [addDays(e, 1)]: 'Poniedziałek Wielkanocny',
    [addDays(e, 49)]: 'Zesłanie Ducha Świętego', [addDays(e, 60)]: 'Boże Ciało',
  };
  return movable[date] ?? fixed[date.slice(5)] ?? null;
}

/** Cel bez numeru słupka: „Kościuszki 02” → „Kościuszki”, „Nowa Wieś P 8” → „Nowa Wieś” (7.2 reguła 7). */
export const withoutStopNumber = (name) => String(name ?? '')
  .replace(/\s+(?:P\s?\d{1,2}|O\s?\d{1,2}|\d{1,2})$/u, '')
  .replace(/\s+/gu, ' ')
  .trim();

/** `00501` i `005-01` to ten sam słupek; rejestr 1.0.0 trzyma postać kanoniczną z profilu. */
function canonicalStop(id, profile) {
  const fmt = profile.sources?.epasazer?.stop_id;
  const s = String(id ?? '').trim();
  if (!fmt) return s;
  const bare = s.replaceAll('-', '');
  const re = new RegExp(fmt.pattern, 'u');
  return re.test(bare) ? bare.replace(re, fmt.format) : s;
}

/**
 * Tabela kolorów linii z kodu starej budowy (`KOLORY = { 1: 'C0392B', … }`). Przewoźnik kolorów
 * nie publikuje — nadała je pierwsza implementacja i w niej były rejestrem.
 */
export function legacyColors(buildSource) {
  const m = /KOLORY\s*=\s*\{([^}]*)\}/u.exec(buildSource);
  if (!m) return {};
  const out = {};
  for (const p of m[1].matchAll(/['"]?([A-Za-z0-9]+)['"]?\s*:\s*['"]([0-9A-Fa-f]{6})['"]/gu)) out[p[1]] = p[2].toUpperCase();
  return out;
}

/** Pole numeru kursu przewoźnika ma w starym rejestrze w nazwie skrót przewoźnika — szukamy go po przedrostku. */
const legacyTripNumber = (entry) => {
  const field = Object.keys(entry).find((k) => /^numer/u.test(k));
  return field && entry[field] !== null && entry[field] !== undefined && entry[field] !== '' ? String(entry[field]) : null;
};

/** Kolejność kluczy, w której stara budowa nadawała `S000`, `S001`… — pierwsze wystąpienie wariantu. */
function legacyShapeIds(trips) {
  const order = [...trips].sort((a, b) => a.klucz.localeCompare(b.klucz));
  const ids = new Map();
  for (const t of order) {
    if (t.status === 'zastapiony' || !t.wariant || ids.has(t.wariant)) continue;
    ids.set(t.wariant, `S${String(ids.size).padStart(3, '0')}`);
  }
  return ids;
}

/**
 * Składa rejestry 1.0.0 z plików pierwszej implementacji. Czysta funkcja: wejście to treści plików.
 * @returns {{files: Record<string, object|object[]>, summary: object, warnings: string[]}}
 */
export function migrate({ stopsCsv, linesJson, shapesJson, calendarJson, tripsJson, correctionsJson, buildSource = '' }, profile) {
  const warnings = [];
  const seeded = linesJson.zasiew?.data ?? calendarJson.zasiew?.data ?? null;
  const [ownFrom, ownTo] = profile.key.own_variant_range;

  // --- przystanki
  const legacyCorrections = Object.entries(correctionsJson.przystanki ?? {});
  const correctedIds = new Set(legacyCorrections.map(([id]) => canonicalStop(id, profile)));
  const stops = parseCsv(stopsCsv).map((r) => {
    const id = canonicalStop(r.stop_id, profile);
    const disputed = r.zrodlo === 'sporny';
    let source = r.zrodlo;
    let note = r.uwaga ?? '';
    if (disputed) source = 'pozycja dotychczas publikowana';
    if (correctedIds.has(id)) note = 'pozycja z poprawki ręcznej — powód, źródło i data w corrections.json';
    return {
      stop_id: id,
      stop_code: r.stop_code || id,
      stop_name: r.stop_name,
      stop_lat: r.stop_lat,
      stop_lon: r.stop_lon,
      location_type: r.location_type || '0',
      parent_station: r.parent_station ?? '',
      status: disputed ? 'sporny' : 'ok',
      source,
      confirmations: String(r.potwierdzenia === '' || r.potwierdzenia === undefined ? 0 : Number(r.potwierdzenia)),
      checked_at: r.sprawdzono || seeded,
      note,
    };
  }).sort((a, b) => (a.stop_id < b.stop_id ? -1 : a.stop_id > b.stop_id ? 1 : 0));

  const corrections = legacyCorrections.map(([id, c]) => ({
    target: 'stop',
    id: canonicalStop(id, profile),
    set: { stop_lat: c.lat, stop_lon: c.lon },
    reason: c.powod,
    source: c.zrodlo,
    date: c.data,
  })).sort((a, b) => (a.id < b.id ? -1 : 1));

  // --- linie i warianty
  const colors = legacyColors(buildSource);
  const lines = (linesJson.linie ?? []).map((l) => {
    const color = colors[l.id] ?? null;
    if (!color) warnings.push(`linia ${l.id}: brak koloru w tabeli starej budowy — wpisz kolor ręcznie`);
    return {
      line: String(l.id),
      route_id: `L${l.id}`,
      name: '',
      carrier_name: l.nazwa ?? null,
      color: color ?? '1F2937',
      text_color: 'FFFFFF',
      route_type: 3,
      source: `${l.zrodlo ?? 'system tablic'} (lines); kolor nadany przez wydawcę w pierwszej implementacji — przewoźnik kolorów nie publikuje`,
      confirmations: 1,
      checked_at: seeded,
      note: 'Nazwa z systemu tablic jest nieaktualna (Załącznik D), więc nie trafia do feedu: route_long_name zostaje puste do czasu, aż człowiek wpisze nazwę ze źródłem.',
    };
  });

  const basicNote = 'Flaga nasza, nie przewoźnika (przewoźnik ma flagę main wyzerowaną na wszystkich wariantach). Reguła 8.2: podstawowy jest wariant z największą liczbą kursów w kierunku, przy remisie dłuższy, potem o niższym numerze. Liczby kursów nie zapisujemy — podaje je raport budowy.';
  const variants = (linesJson.warianty ?? []).map((w) => {
    const own = w.wariant >= ownFrom && w.wariant <= ownTo;
    return {
      id: w.id,
      line: String(w.linia),
      variant_no: w.wariant,
      direction: w.kierunek,
      ...(w.zrodloKierunku ? { direction_source: w.zrodloKierunku } : {}),
      destination: withoutStopNumber(w.kierunekOpis),
      carrier_destination: w.kierunekOpis,
      stops: w.slupki.map((s) => canonicalStop(s, profile)),
      basic: Boolean(w.podstawowy),
      basic_note: basicNote,
      status: own || w.status === 'nieustalony' ? 'nieustalony' : 'przewoźnik',
      source: w.zrodlo ?? 'system tablic',
      confirmations: 1,
      checked_at: seeded,
      note: '',
    };
  });

  // --- przebiegi
  const shapeIds = legacyShapeIds(tripsJson.kursy ?? []);
  const shapes = Object.entries(shapesJson.przebiegi ?? {}).map(([variant, p]) => {
    const fp = p.odcisk ?? shapesJson.zasiew?.odcisk ?? {};
    const shapeId = shapeIds.get(variant);
    if (!shapeId) warnings.push(`przebieg wariantu ${variant}: żaden aktywny kurs go nie używa — shape_id nadany na końcu`);
    return {
      variant,
      shape_id: shapeId ?? null,
      points: p.punkty,
      source: (p.zPrzejazdow ?? 0) >= 5 ? 'gps' : 'routing',
      fingerprint: {
        osm_extract: {
          ...(fp.osm?.plik ? { file: fp.osm.plik } : {}),
          date: fp.osm?.data,
          sha256: fp.osm?.skrot,
          ...(Number.isInteger(fp.osm?.bajtow) ? { bytes: fp.osm.bajtow } : {}),
        },
        router: fp.trasownik,
        computed_at: fp.wyliczono,
        passes: p.zPrzejazdow ?? 0,
        ...(fp.skrotBiblioteki ? { segment_library_sha: fp.skrotBiblioteki } : {}),
      },
      note: p.zrodlo ? `pierwsza implementacja: ${p.zrodlo}; skrót wycinka OSM zapisany wtedy w 16 znakach` : '',
    };
  });
  let next = shapeIds.size;
  for (const s of shapes) if (!s.shape_id) s.shape_id = `S${String(next++).padStart(3, '0')}`;
  shapes.sort((a, b) => (a.shape_id < b.shape_id ? -1 : 1));

  // --- kalendarz
  const legacyServices = calendarJson.uslugi ?? [];
  const services = legacyServices.map((u) => ({
    id: u.id,
    day_type: u.typDniaPrzewoznika,
    weekdays: (u.dni ?? []).map((d) => LEGACY_WEEKDAYS[d]).sort((a, b) => a - b),
    school_only: Boolean(u.tylkoDniNauki),
    // Założenie „święto = ten rozkład” było opisem usługi; w 1.0.0 jest polem każdego święta.
    note: String(u.opis ?? '').replace(/;[^;]*(ustawowo wolne|święta).*$/u, ''),
  }));
  const dayTypeOfWeekday = (wd) => services.find((s) => !s.school_only && s.weekdays.includes(wd))?.day_type ?? null;
  const holidays = (calendarJson.swieta ?? []).map((s) => {
    const timetable = dayTypeOfWeekday(LEGACY_TIMETABLE_DAY[s.rozklad]);
    if (!timetable) warnings.push(`święto ${s.data}: nieznany rozkład „${s.rozklad}”`);
    const name = holidayName(s.data);
    if (!name) warnings.push(`święto ${s.data}: data nie jest dniem ustawowo wolnym`);
    return {
      date: s.data,
      name: name ?? 'dzień wolny',
      timetable,
      source: `ustawa o dniach wolnych od pracy; rozkład w święto (${s.rozklad}) to założenie pierwszej implementacji, nie informacja przewoźnika`,
    };
  });
  // Ogłoszenia przewoźnika (`kursowanieSwiateczne`): inny typ dnia, tylko część doby albo brak kursów.
  for (const k of calendarJson.kursowanieSwiateczne ?? []) {
    let h = holidays.find((x) => x.date === k.data);
    if (!h) {
      h = { date: k.data, name: holidayName(k.data) ?? (k.data.endsWith('-12-31') ? 'Sylwester' : 'dzień ze skróconym kursowaniem') };
      holidays.push(h);
    }
    Object.assign(h, { timetable: k.typDnia ?? null, ...(k.od ? { from: k.od } : {}), ...(k.do ? { until: k.do } : {}), source: k.zrodlo });
  }
  holidays.sort((a, b) => (a.date < b.date ? -1 : 1));
  const periods = calendarJson.przerwyWNauce ?? [];
  const isWinter = (p) => /^ferie zimowe/u.test(p.nazwa);
  const schoolBreaks = periods.filter((p) => !isWinter(p)).map((p) => ({ name: p.nazwa, start: p.od, end: p.do, source: p.zrodlo }));
  const winterHolidays = periods.filter(isWinter).map((p) => {
    const y = Number(p.od.slice(0, 4));
    const schoolYear = Number(p.od.slice(5, 7)) >= 9 ? `${y}/${y + 1}` : `${y - 1}/${y}`;
    return { school_year: schoolYear, voivodeship: profile.voivodeship, start: p.od, end: p.do, source: p.zrodlo };
  });
  const window = { start: calendarJson.zasiew?.waznyOd, end: calendarJson.zasiew?.waznyDo };
  // Ferie, których nie znamy, a okno je obejmuje: zasiew ostrzega i nie zgaduje (8.3).
  for (let y = Number(window.start.slice(0, 4)); y <= Number(window.end.slice(0, 4)); y++) {
    const febFirst = `${y}-02-01`;
    if (febFirst < window.start || febFirst > window.end) continue;
    if (!winterHolidays.some((w) => w.start.startsWith(String(y)))) {
      warnings.push(`ferie zimowe ${y - 1}/${y} (${profile.voivodeship}) nieznane — dopisz je ręcznie ze źródłem, inaczej usługa szkolna jeździ w ferie`);
    }
  }
  const calendar = {
    window: { ...window, note: 'Stałe okno ważności (8.3): okno liczone od dnia budowy dawało nowe wydanie każdej nocy.' },
    services,
    holidays,
    school_breaks: schoolBreaks,
    winter_holidays: winterHolidays,
    exceptions: (calendarJson.wyjatki ?? []).map((w) => ({ date: w.data, service: w.usluga, type: w.typ === 'dodaj' ? 'add' : 'remove', reason: w.powod ?? w.opis ?? '' })),
    source: `rejestr kalendarza pierwszej implementacji (zasiew ${calendarJson.zasiew?.data ?? '?'})`,
    checked_at: calendarJson.zasiew?.data ?? seeded,
  };

  // --- kursy
  const trips = (tripsJson.kursy ?? []).map((k) => {
    const number = legacyTripNumber(k);
    const replaced = k.status === 'zastapiony';
    return {
      key: k.klucz,
      operator_trip_id: number,
      block_id: k.brygada ?? null,
      status: replaced ? 'zastąpiony' : 'aktywny',
      successor: k.nastepca ?? null,
      replaced_on: k.zastapiono ?? null,
      source: number ? `system tablic, ${k.zrodloNumeru ?? 'departures/date'}` : `rejestr kursów pierwszej implementacji (zasiew ${tripsJson.zasiew?.data ?? '?'})`,
      confirmations: number ? 1 : 0,
      checked_at: (number ? k.potwierdzono : null) ?? tripsJson.zasiew?.data ?? null,
      note: '',
    };
  }).sort((a, b) => (a.key < b.key ? -1 : 1));

  const files = {
    'stops.csv': stops,
    'lines.json': { lines, variants },
    'shapes.json': { shapes },
    'calendar.json': calendar,
    'trips.json': { trips },
    'corrections.json': { corrections },
  };
  const own = variants.filter((v) => v.variant_no >= ownFrom && v.variant_no <= ownTo);
  const summary = {
    stops: stops.length,
    stops_with_position: stops.filter((s) => s.stop_lat !== '' && s.stop_lon !== '').length,
    disputed: stops.filter((s) => s.status === 'sporny').map((s) => s.stop_id),
    corrections: corrections.map((c) => c.id),
    lines: lines.length,
    variants: variants.length,
    variants_by_line: Object.fromEntries(lines.map((l) => [l.line, variants.filter((v) => v.line === l.line).length])),
    basic: variants.filter((v) => v.basic).length,
    own_range: own.map((v) => v.id),
    shapes: shapes.length,
    calendar: { window: `${window.start}…${window.end}`, services: services.length, holidays: holidays.length, school_breaks: schoolBreaks.length, winter_holidays: winterHolidays.length },
    trips: trips.length,
    trips_with_operator_id: trips.filter((t) => t.operator_trip_id).length,
    trips_with_block: trips.filter((t) => t.block_id).length,
  };
  return { files, summary, warnings };
}

/** Postać pliku: JSON z wcięciem, para współrzędnych w jednym wierszu — zmiana przebiegu czytelna w historii. */
export function serialize(name, value) {
  if (name.endsWith('.csv')) return toCsv(value, STOP_COLUMNS);
  return `${JSON.stringify(value, null, 2)
    .replace(/\[\s+(-?\d+(?:\.\d+)?),\s+(-?\d+(?:\.\d+)?)\s+\]/gu, '[$1, $2]')
    .replace(/("weekdays": )\[([\d,\s]+)\]/gu, (_, k, list) => `${k}[${list.replace(/\s+/gu, '').split(',').join(', ')}]`)}\n`;
}

function readLegacy(from) {
  const read = (p) => fs.readFileSync(path.join(from, p), 'utf8');
  const json = (p) => JSON.parse(read(p));
  let buildSource = '';
  try { buildSource = read('gtfs.mjs'); } catch { /* bez tabeli kolorów — ostrzeżenie przy każdej linii */ }
  return {
    stopsCsv: read('rejestry/przystanki.csv'),
    linesJson: json('rejestry/linie-warianty.json'),
    shapesJson: json('rejestry/przebiegi.json'),
    calendarJson: json('rejestry/kalendarz.json'),
    tripsJson: json('rejestry/kursy.json'),
    correctionsJson: fs.existsSync(path.join(from, 'korekty.json')) ? json('korekty.json') : {},
    buildSource,
  };
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : null;
}

export async function main(argv = process.argv.slice(2), out = (s) => process.stdout.write(`${s}\n`)) {
  const from = arg(argv, '--from');
  const slug = arg(argv, '--operator');
  if (!from || !slug) {
    out('Użycie: node src/registers/migrate-legacy.mjs --from <katalog automatyzacji pierwszej implementacji> --operator <slug> [--to <katalog>] [--apply]');
    return 2;
  }
  const profile = loadOperator(slug, arg(argv, '--operators-dir') ?? DEFAULT_OPERATORS_DIR);
  const to = path.resolve(arg(argv, '--to') ?? profile.registersDir);
  const { files, summary, warnings } = migrate(readLegacy(path.resolve(from)), profile);

  const problems = Object.entries(files).flatMap(([name, value]) => validateRegister(name, value).map((e) => `${name}: ${e}`));
  out(JSON.stringify(summary, null, 2));
  for (const w of warnings) out(`UWAGA: ${w}`);
  if (problems.length) {
    out(`Wynik nie spełnia schematów (${problems.length}):\n  ${problems.slice(0, 30).join('\n  ')}`);
    return 1;
  }
  for (const [name, value] of Object.entries(files)) {
    const text = serialize(name, value);
    const file = path.join(to, name);
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    const state = current === null ? 'nowy' : current === text ? 'bez zmian' : 'zmieniony';
    out(`${name}: ${state} (${Buffer.byteLength(text)} B)`);
    if (argv.includes('--apply') && state !== 'bez zmian') writeFileAtomic(file, text);
  }
  if (!argv.includes('--apply')) {
    out(`Bez --apply nic nie zapisałem (${to}).`);
    return 0;
  }
  try {
    loadRegisters(to);
  } catch (e) {
    if (e instanceof RegisterError) {
      out(`Zapisane rejestry nie wczytują się: ${e.message}`);
      return 1;
    }
    throw e;
  }
  out(`Zapisane i sprawdzone: ${to}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  process.exitCode = await main();
}
