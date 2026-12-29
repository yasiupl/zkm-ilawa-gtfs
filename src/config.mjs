// Konfiguracja: trzy pliki (instance.json, brand.json, operators/<slug>/operator.json)
// i dwie zmienne środowiskowe (GTFS_CONFIG, GTFS_ADMIN_TOKEN) — nic więcej (SPEC 12).
//
// Każdy plik jest walidowany schematem przy starcie; błąd zatrzymuje proces z komunikatem
// zamiast przechodzić na wartości domyślne.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './lib/jsonschema.mjs';
import { parseHms } from './lib/time.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMAS_DIR = path.join(REPO_ROOT, 'schemas');
export const DEFAULT_OPERATORS_DIR = path.join(REPO_ROOT, 'operators');

export class ConfigError extends Error {}

const schemaCache = new Map();
export function loadSchema(name) {
  if (!schemaCache.has(name)) {
    schemaCache.set(name, JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, name), 'utf8')));
  }
  return schemaCache.get(name);
}

function readJsonFile(file, what) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`${what}: nie można odczytać pliku ${file} (${e.code || e.message})`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`${what}: niepoprawny JSON w ${file} (${e.message})`);
  }
}

function checked(value, schemaName, what, file) {
  const errors = validate(loadSchema(schemaName), value);
  if (errors.length) {
    throw new ConfigError(`${what} (${file}) nie spełnia schematu ${schemaName}:\n  - ${errors.slice(0, 20).join('\n  - ')}`);
  }
  return value;
}

/** Profil przewoźnika z katalogu profili, sprawdzony schematem i regułami spójności. */
export function loadOperator(slug, operatorsDir = DEFAULT_OPERATORS_DIR) {
  const dir = path.join(operatorsDir, slug);
  const file = path.join(dir, 'operator.json');
  const profile = checked(readJsonFile(file, `Profil przewoźnika ${slug}`), 'operator.schema.json', `Profil przewoźnika ${slug}`, file);
  if (profile.slug !== slug) throw new ConfigError(`Profil w katalogu ${slug} ma slug „${profile.slug}”`);
  if (parseHms(profile.service_day_start) === null) throw new ConfigError(`${slug}: zły początek doby obsługi`);
  for (const [name, src] of Object.entries(profile.sources)) {
    for (const p of [src.stop_id?.pattern, src.variant_id?.pattern, ...(src.legend_rules || []).map((r) => r.pattern)]) {
      if (p === undefined) continue;
      try { new RegExp(p, 'u'); } catch (e) { throw new ConfigError(`${slug}: zły wzorzec w źródle ${name}: ${p} (${e.message})`); }
    }
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: profile.agency.timezone });
  } catch {
    throw new ConfigError(`${slug}: nieznana strefa czasowa ${profile.agency.timezone}`);
  }
  return Object.freeze({
    ...profile,
    dir,
    registersDir: path.join(dir, 'registers'),
    tz: profile.agency.timezone,
    dayStartSecs: parseHms(profile.service_day_start),
  });
}

export function loadBrand(file) {
  const brand = checked(readJsonFile(file, 'Wydawca'), 'brand.schema.json', 'Wydawca', file);
  return Object.freeze({ ...brand, dir: path.dirname(file) });
}

/**
 * Wczytuje instancję. Ścieżki względne liczone od katalogu `instance.json`.
 * @returns {{ file: string, instance: object, brand: object, operators: Map<string, object>, dirs: {raw: string, releases: string, rt: string, out: string}, operatorsDir: string }}
 */
export function loadInstance(file = process.env.GTFS_CONFIG) {
  if (!file) throw new ConfigError('Brak GTFS_CONFIG — ścieżki do instance.json');
  const abs = path.resolve(file);
  const base = path.dirname(abs);
  const instance = checked(readJsonFile(abs, 'Instancja'), 'instance.schema.json', 'Instancja', abs);
  const at = (p) => path.resolve(base, p);
  const operatorsDir = instance.operators_dir ? at(instance.operators_dir) : DEFAULT_OPERATORS_DIR;
  if (!instance.operators.includes(instance.default_operator)) {
    throw new ConfigError(`Przewoźnik domyślny „${instance.default_operator}” nie jest na liście przewoźników instancji`);
  }
  const operators = new Map(instance.operators.map((slug) => [slug, loadOperator(slug, operatorsDir)]));
  const dirs = Object.fromEntries(Object.entries(instance.dirs).map(([k, v]) => [k, at(v)]));
  const distinct = new Set(Object.values(dirs));
  if (distinct.size !== 4) throw new ConfigError('Cztery klasy danych muszą leżeć w czterech różnych katalogach (13.2)');
  return Object.freeze({ file: abs, instance, brand: loadBrand(at(instance.brand)), operators, dirs, operatorsDir });
}

/** Katalogi jednego przewoźnika we wszystkich klasach danych. */
export function operatorDirs(cfg, slug) {
  return {
    raw: path.join(cfg.dirs.raw, slug),
    releases: path.join(cfg.dirs.releases, slug),
    rt: path.join(cfg.dirs.rt, slug),
    out: path.join(cfg.dirs.out, slug),
    registers: path.join(cfg.operatorsDir, slug, 'registers'),
  };
}

/** Token administracyjny ze środowiska; brak = operacje administracyjne wyłączone (NF4). */
export const adminToken = () => process.env.GTFS_ADMIN_TOKEN || null;
