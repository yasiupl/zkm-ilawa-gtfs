// Odczyt rejestrów 1.0.0 (SPEC 8, CONTRACTS 7) — plików wejściowych budowy.
//
// Rejestry trzymają fakty z pochodzeniem, nie wartości wyliczone (zasada 2): każdy plik
// przechodzi przez swój schemat z `schemas/registers/`, a schemat nie dopuszcza nieznanych
// pól — licznik kursów zapisany w rejestrze wariantów dał kiedyś fałszywy wniosek, że
// wariant `3_4_0` nie ma kursów. Odczyt sprawdza też spójność między plikami (wariant →
// słupki, przebieg → wariant, poprawka → słupek), bo budowa nie może zgadywać, co autor
// rejestru miał na myśli.
//
// Budowa, serwer i pobieracze rejestrów nie zmieniają (8.5) — tu nie ma żadnego zapisu.
import fs from 'node:fs';
import path from 'node:path';
import { parseCsv } from '../lib/csv.mjs';
import { sha256 } from '../lib/hash.mjs';
import { validate } from '../lib/jsonschema.mjs';
import { loadSchema } from '../config.mjs';

/** Pliki rejestrów w kolejności, w jakiej wchodzą do manifestu wejść. */
export const REGISTER_FILES = ['stops.csv', 'lines.json', 'shapes.json', 'calendar.json', 'trips.json', 'corrections.json'];

/** Kolumny `stops.csv`: kolumny `stops.txt` i kolumny pochodzenia (CONTRACTS 7). */
export const STOP_COLUMNS = ['stop_id', 'stop_code', 'stop_name', 'stop_lat', 'stop_lon', 'location_type', 'parent_station', 'status', 'source', 'confirmations', 'checked_at', 'note'];

/** Kolumny, które budowa przepisuje do `stops.txt`; pochodzenie zostaje w rejestrze. */
export const GTFS_STOP_COLUMNS = ['stop_id', 'stop_code', 'stop_name', 'stop_lat', 'stop_lon', 'location_type', 'parent_station'];

const SCHEMAS = {
  'stops.csv': 'registers/stops.schema.json',
  'lines.json': 'registers/lines.schema.json',
  'shapes.json': 'registers/shapes.schema.json',
  'calendar.json': 'registers/calendar.schema.json',
  'trips.json': 'registers/trips.schema.json',
  'corrections.json': 'registers/corrections.schema.json',
};

export class RegisterError extends Error {
  constructor(message, problems = []) {
    super(problems.length ? `${message}:\n  - ${problems.slice(0, 30).join('\n  - ')}${problems.length > 30 ? `\n  … i ${problems.length - 30} więcej` : ''}` : message);
    this.problems = problems;
  }
}

/** Błędy schematu dla wartości jednego pliku rejestru (pusta lista = zgodny). */
export function validateRegister(name, value) {
  const schema = loadSchema(SCHEMAS[name]);
  if (name !== 'stops.csv') return validate(schema, value);
  return value.flatMap((row, i) => validate(schema, row).map((e) => `wiersz ${i + 2} (${row.stop_id ?? '?'}): ${e}`));
}

function readFile(dir, name) {
  const file = path.join(dir, name);
  try {
    return fs.readFileSync(file);
  } catch (e) {
    throw new RegisterError(`Rejestr ${name}: nie można odczytać ${file} (${e.code || e.message})`);
  }
}

function parseJson(name, buf) {
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw new RegisterError(`Rejestr ${name}: niepoprawny JSON (${e.message})`);
  }
}

/** Nagłówek `stops.csv` musi mieć dokładnie kolumny z kontraktu — nadmiarowa kolumna to wartość spoza rejestru. */
function parseStopsCsv(buf) {
  const text = buf.toString('utf8').replace(/^﻿/, '');
  const header = (text.split(/\r?\n/, 1)[0] ?? '').split(',').map((h) => h.trim());
  if (header.join(',') !== STOP_COLUMNS.join(',')) {
    throw new RegisterError('Rejestr stops.csv: zły nagłówek', [`jest: ${header.join(',')}`, `oczekiwany: ${STOP_COLUMNS.join(',')}`]);
  }
  return parseCsv(text);
}

const stopRow = (r) => ({
  ...r,
  stop_lat: Number(r.stop_lat),
  stop_lon: Number(r.stop_lon),
  location_type: Number(r.location_type),
  confirmations: Number(r.confirmations),
});

function duplicates(values) {
  const seen = new Set();
  const dup = new Set();
  for (const v of values) (seen.has(v) ? dup : seen).add(v);
  return [...dup];
}

/** Spójność między plikami — każdy problem osobno, żeby poprawka rejestru była jednym przebiegiem. */
function crossCheck(raw) {
  const problems = [];
  const stopIds = new Set(raw.stops.map((s) => s.stop_id));
  for (const d of duplicates(raw.stops.map((s) => s.stop_id))) problems.push(`stops.csv: powtórzony słupek ${d}`);

  const lineIds = new Set(raw.lines.lines.map((l) => l.line));
  for (const d of duplicates(raw.lines.lines.map((l) => l.line))) problems.push(`lines.json: powtórzona linia ${d}`);
  for (const d of duplicates(raw.lines.lines.map((l) => l.route_id))) problems.push(`lines.json: powtórzony route_id ${d}`);
  const variantIds = new Set(raw.lines.variants.map((v) => v.id));
  for (const d of duplicates(raw.lines.variants.map((v) => v.id))) problems.push(`lines.json: powtórzony wariant ${d}`);
  for (const v of raw.lines.variants) {
    if (!lineIds.has(v.line)) problems.push(`lines.json: wariant ${v.id} należy do linii ${v.line}, której nie ma w rejestrze`);
    const missing = [...new Set(v.stops.filter((s) => !stopIds.has(s)))];
    if (missing.length) problems.push(`lines.json: wariant ${v.id} ma słupki spoza stops.csv: ${missing.join(', ')}`);
  }
  for (const d of duplicates(raw.lines.variants.filter((v) => v.basic).map((v) => `${v.line}|${v.direction}`))) {
    problems.push(`lines.json: dwa warianty podstawowe w linii i kierunku ${d}`);
  }

  for (const d of duplicates(raw.shapes.shapes.map((s) => s.variant))) problems.push(`shapes.json: dwa przebiegi wariantu ${d}`);
  for (const d of duplicates(raw.shapes.shapes.map((s) => s.shape_id))) problems.push(`shapes.json: powtórzony shape_id ${d}`);
  for (const s of raw.shapes.shapes) {
    if (!variantIds.has(s.variant)) problems.push(`shapes.json: przebieg ${s.shape_id} wariantu ${s.variant}, którego nie ma w lines.json`);
  }

  const cal = raw.calendar;
  if (cal.window.start > cal.window.end) problems.push('calendar.json: początek okna po jego końcu');
  const serviceIds = new Set(cal.services.map((s) => s.id));
  const dayTypes = new Set(cal.services.map((s) => s.day_type));
  for (const d of duplicates(cal.services.map((s) => s.id))) problems.push(`calendar.json: powtórzona usługa ${d}`);
  for (const d of duplicates(cal.services.map((s) => `${s.day_type}|${s.school_only}`))) problems.push(`calendar.json: dwie usługi dla typu dnia i szkolności ${d}`);
  for (const d of duplicates(cal.holidays.map((h) => h.date))) problems.push(`calendar.json: powtórzone święto ${d}`);
  for (const h of cal.holidays) {
    if (h.timetable === null) {
      if (h.from || h.until) problems.push(`calendar.json: ${h.date} bez kursów, a ma godziny kursowania`);
      continue;
    }
    if (h.from && h.until && h.from >= h.until) problems.push(`calendar.json: ${h.date} ma początek kursowania po końcu`);
    if (!dayTypes.has(h.timetable)) problems.push(`calendar.json: święto ${h.date} ma rozkład ${h.timetable}, którego nie ma żadna usługa`);
  }
  for (const p of [...cal.school_breaks, ...cal.winter_holidays]) {
    if (p.start > p.end) problems.push(`calendar.json: okres ${p.name ?? p.school_year} zaczyna się po swoim końcu`);
  }
  for (const e of cal.exceptions) {
    if (!serviceIds.has(e.service)) problems.push(`calendar.json: wyjątek ${e.date} dla nieznanej usługi ${e.service}`);
  }
  for (const d of duplicates(cal.exceptions.map((e) => `${e.date}|${e.service}`))) problems.push(`calendar.json: dwa wyjątki dla ${d}`);

  const keys = new Set(raw.trips.trips.map((t) => t.key));
  for (const d of duplicates(raw.trips.trips.map((t) => t.key))) problems.push(`trips.json: powtórzony klucz ${d}`);
  for (const t of raw.trips.trips) {
    if (t.successor && !keys.has(t.successor)) problems.push(`trips.json: następca ${t.successor} kursu ${t.key} nie jest w rejestrze`);
    if (t.status === 'zastąpiony' && !t.replaced_on) problems.push(`trips.json: kurs ${t.key} zastąpiony bez daty`);
  }
  for (const c of raw.corrections.corrections) {
    if (c.target === 'stop' && !stopIds.has(c.id)) problems.push(`corrections.json: poprawka słupka ${c.id}, którego nie ma w stops.csv`);
  }
  return problems;
}

/**
 * Wczytuje rejestry z katalogu `operators/<slug>/registers/`.
 * @returns {{stops: Map<string, object>, lines: Map<string, object>, variants: Map<string, object>,
 *   shapes: Map<string, object>, calendar: object, trips: Map<string, object>, corrections: object[],
 *   hashes: Record<string, string>}}
 */
export function loadRegisters(dir) {
  const bufs = Object.fromEntries(REGISTER_FILES.map((name) => [name, readFile(dir, name)]));
  const raw = {
    stops: parseStopsCsv(bufs['stops.csv']),
    lines: parseJson('lines.json', bufs['lines.json']),
    shapes: parseJson('shapes.json', bufs['shapes.json']),
    calendar: parseJson('calendar.json', bufs['calendar.json']),
    trips: parseJson('trips.json', bufs['trips.json']),
    corrections: parseJson('corrections.json', bufs['corrections.json']),
  };
  const schemaProblems = [];
  const byName = { 'stops.csv': raw.stops, 'lines.json': raw.lines, 'shapes.json': raw.shapes, 'calendar.json': raw.calendar, 'trips.json': raw.trips, 'corrections.json': raw.corrections };
  for (const [name, value] of Object.entries(byName)) {
    for (const e of validateRegister(name, value)) schemaProblems.push(`${name}: ${e}`);
  }
  if (schemaProblems.length) throw new RegisterError(`Rejestry w ${dir} nie spełniają schematów`, schemaProblems);
  const problems = crossCheck(raw);
  if (problems.length) throw new RegisterError(`Rejestry w ${dir} są niespójne`, problems);

  return {
    stops: new Map(raw.stops.map((r) => [r.stop_id, stopRow(r)])),
    lines: new Map(raw.lines.lines.map((l) => [l.line, l])),
    variants: new Map(raw.lines.variants.map((v) => [v.id, v])),
    shapes: new Map(raw.shapes.shapes.map((s) => [s.variant, s])),
    calendar: raw.calendar,
    trips: new Map(raw.trips.trips.map((t) => [t.key, t])),
    corrections: raw.corrections.corrections,
    hashes: Object.fromEntries(REGISTER_FILES.map((name) => [name, sha256(bufs[name])])),
  };
}

/**
 * Słupki z naniesionymi poprawkami ręcznymi — to, co trafia do feedu (7.1: poprawkę
 * nanosimy, z powodem, źródłem i datą). Wiersz dostaje `corrections` z listą
 * zastosowanych poprawek, żeby raport budowy mógł je wypisać.
 * @returns {Map<string, object>}
 */
export function effectiveStops(registers) {
  const out = new Map();
  for (const [id, row] of registers.stops) out.set(id, { ...row, corrections: [] });
  for (const c of registers.corrections) {
    if (c.target !== 'stop') continue;
    const row = out.get(c.id);
    if (!row) continue; // odczyt rejestrów już to odrzucił
    Object.assign(row, c.set);
    row.corrections.push({ fields: Object.keys(c.set).sort(), reason: c.reason, source: c.source, date: c.date });
  }
  return out;
}

/** Usługa GTFS kursu: typ dnia przewoźnika + szkolność (7.2 reguły 8 i 13). */
export function serviceFor(calendar, dayType, school) {
  return calendar.services.find((s) => s.day_type === dayType && s.school_only === Boolean(school)) ?? null;
}
