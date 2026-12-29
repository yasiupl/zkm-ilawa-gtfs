// Drugi krok uzgadniacza (SPEC 8.5): naniesienie pliku propozycji na rejestry w kopii roboczej
// repozytorium — w dowolnym miejscu; zmiana wchodzi commitem człowieka.
//
// Nanosimy tylko propozycje wybrane (domyślnie pewność `wysoka`), każdą tylko wtedy, gdy rejestr
// ma nadal wartość, przy której ją policzono: rejestr poprawiony w międzyczasie ręcznie wygrywa
// z propozycją. `tylko-człowiek` i `informacja` nie zmieniają niczego. Wynik przechodzi pełny
// odczyt rejestrów (schematy i spójność między plikami) na kopii w katalogu tymczasowym, zanim
// dotknie właściwych plików — rejestr, którego budowa nie przeczyta, nie powstaje.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../lib/atomic.mjs';
import { loadRegisters, REGISTER_FILES, validateRegister } from '../registers/load.mjs';
import { serialize } from '../registers/migrate-legacy.mjs';
import { pointsHash } from './shapes.mjs';

/** Pewności, które w ogóle mogą zmienić rejestr. */
export const APPLICABLE = Object.freeze(['wysoka', 'niska']);

export class ApplyError extends Error {}

const FIELD_LABEL = { block_id: 'brygada', operator_trip_id: 'numer kursu' };

/** `source` wiersza z dopisanym pochodzeniem pola; poprzedni dopisek tego pola znika. */
function mergeSource(source, label, evidence) {
  const parts = String(source ?? '').split('; ').filter((p) => p && !p.startsWith(`${label}: `));
  parts.push(`${label}: ${evidence}`);
  return parts.join('; ');
}

const maxDate = (a, b) => (!a ? b : !b ? a : a > b ? a : b);

/** Sprawdza plik propozycji i wybiera propozycje do naniesienia. */
export function selectProposals(doc, { confidence = ['wysoka'], only = null } = {}) {
  if (!doc || doc.v !== 1 || !Array.isArray(doc.proposals)) throw new ApplyError('To nie jest plik propozycji uzgadniacza (oczekiwane v: 1 i lista proposals)');
  for (const c of confidence) if (!APPLICABLE.includes(c)) throw new ApplyError(`Pewność „${c}” nie zmienia rejestrów — dozwolone: ${APPLICABLE.join(', ')}`);
  const ids = only ? new Set(only) : null;
  const known = new Set(doc.proposals.map((p) => p.id));
  const selected = [];
  const skipped = [];
  for (const id of ids ?? []) if (!known.has(id)) skipped.push({ id, reason: 'nie ma takiej propozycji w pliku' });
  for (const p of [...doc.proposals].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (ids && !ids.has(p.id)) continue;
    if (!p.change) {
      if (ids) skipped.push({ id: p.id, reason: `pewność ${p.confidence} — propozycja bez zmiany, decyzja należy do człowieka` });
      continue;
    }
    if (!APPLICABLE.includes(p.confidence)) {
      if (ids) skipped.push({ id: p.id, reason: `pewność ${p.confidence} nie zmienia rejestrów` });
      continue;
    }
    // `--only` wybiera wprost (także `niska`); bez niego decyduje lista pewności.
    if (!ids && !confidence.includes(p.confidence)) continue;
    selected.push(p);
  }
  return { selected, skipped };
}

function readJsonRegister(dir, name) {
  const file = path.join(dir, name);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ApplyError(`Nie można odczytać rejestru ${name} (${e.code || e.message})`);
  }
  return { text, value: JSON.parse(text) };
}

function applyTrip(trips, p) {
  const rows = trips.trips;
  const c = p.change;
  const row = rows.find((t) => t.key === c.key);
  if (!row) return 'klucza nie ma w rejestrze kursów';
  if (p.action === 'set') {
    const field = Object.keys(c.set)[0];
    if (!FIELD_LABEL[field]) return `nieznane pole ${field}`;
    if (row.status !== 'aktywny') return `kurs ma status ${row.status}`;
    if ((row[field] ?? null) !== (p.current ?? null)) return `rejestr zmienił się od propozycji: ${field} = ${row[field] ?? 'brak'}, propozycję liczono przy ${p.current ?? 'brak'}`;
    row[field] = c.set[field];
    row.confirmations = Math.max(row.confirmations ?? 0, c.confirmations ?? 0);
    row.checked_at = maxDate(row.checked_at, c.checked_at);
    row.source = mergeSource(row.source, FIELD_LABEL[field], c.source);
    return null;
  }
  if (p.action === 'replace') {
    if (row.status !== 'aktywny') return `kurs ma już status ${row.status}`;
    if ((row.operator_trip_id ?? null) !== (p.current?.operator_trip_id ?? null)) return `rejestr zmienił się od propozycji: numer kursu ${row.operator_trip_id ?? 'brak'}`;
    Object.assign(row, c.set);
    if (c.add && !rows.some((t) => t.key === c.add.key)) {
      rows.push({ ...c.add });
      rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }
    return null;
  }
  return `nieznane działanie ${p.action}`;
}

function applyShape(shapes, p) {
  const c = p.change;
  const shape = shapes.shapes.find((s) => s.variant === c.variant);
  if (!shape) return 'wariantu nie ma w rejestrze przebiegów';
  if (pointsHash(shape.points) !== p.current?.points_sha || shape.fingerprint?.osm_extract?.sha256 !== p.current?.osm_extract_sha256) {
    return 'przebieg w rejestrze zmienił się od propozycji';
  }
  shape.points = c.points;
  shape.fingerprint = c.fingerprint;
  shape.note = c.note;
  return null;
}

/**
 * Nanosi propozycje na rejestry w katalogu `dir`.
 * @returns {{applied: string[], skipped: {id, reason}[], files: string[], before: object, after: object}}
 */
export function applyProposals({ doc, dir, confidence = ['wysoka'], only = null, dryRun = false }) {
  const { selected, skipped } = selectProposals(doc, { confidence, only });
  // Rejestry muszą być czytelne przed zmianą — inaczej nie wiadomo, co poprawiamy.
  const before = loadRegisters(dir).hashes;
  const files = {
    'trips.json': readJsonRegister(dir, 'trips.json'),
    'shapes.json': readJsonRegister(dir, 'shapes.json'),
  };
  const applied = [];
  const changed = new Set();
  for (const p of selected) {
    let problem;
    if (p.register === 'trips') problem = applyTrip(files['trips.json'].value, p);
    else if (p.register === 'shapes') problem = applyShape(files['shapes.json'].value, p);
    else problem = `nieznany rejestr ${p.register}`;
    if (problem) {
      skipped.push({ id: p.id, reason: problem });
      continue;
    }
    applied.push(p.id);
    changed.add(`${p.register}.json`);
  }

  const out = {};
  for (const name of [...changed].sort()) {
    const errors = validateRegister(name, files[name].value);
    if (errors.length) throw new ApplyError(`Po naniesieniu ${name} nie spełnia schematu: ${errors.slice(0, 5).join('; ')}`);
    out[name] = serialize(name, files[name].value);
  }
  // Pełny odczyt na kopii: schematy i spójność między plikami (np. następca w rejestrze).
  let after = before;
  if (Object.keys(out).length) {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-uzgadniacz-'));
    try {
      for (const name of REGISTER_FILES) {
        if (out[name] !== undefined) fs.writeFileSync(path.join(stage, name), out[name]);
        else fs.copyFileSync(path.join(dir, name), path.join(stage, name));
      }
      after = loadRegisters(stage).hashes;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    if (!dryRun) for (const [name, text] of Object.entries(out)) writeFileAtomic(path.join(dir, name), text);
  }
  return { applied, skipped, files: Object.keys(out), before, after, dryRun };
}
