// Fikstury modułu PACZKA: Model zbudowany z samych rejestrów (bez stron), zaślepka kontroli
// zewnętrznej i instancja w katalogu tymczasowym. Model ma kształt z CONTRACTS §8, czasy są
// syntetyczne (start z klucza + 2 min na słupek) — testy jednostkowe nie potrzebują archiwum.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseKey } from '../../../src/key.mjs';
import { parseCsv } from '../../../src/lib/csv.mjs';
import { formatHms, parseHms } from '../../../src/lib/time.mjs';
import { loadInstance, REPO_ROOT } from '../../../src/config.mjs';
import { openRawArchive } from '../../../src/archive/raw.mjs';

export const SLUG = 'zkm-ilawa';
export const PAGES_DAY = '2026-12-08';

/** Model z rejestru kursów i wariantów: każdy kurs jedzie swoim wariantem słupek po słupku. */
export function syntheticModel(registers, { day = PAGES_DAY } = {}) {
  const trips = [];
  let i = 0;
  for (const key of [...registers.trips.keys()].sort()) {
    const k = parseKey(key);
    const variantId = `${k.line}_${k.variantNo}_${k.direction}`;
    const variant = registers.variants.get(variantId);
    // Co siódmy kurs dnia roboczego oznaczony „s” — usługa szkolna jest w paczce.
    const school = k.dayType === 'R' && i++ % 7 === 0;
    trips.push({
      key,
      dayType: k.dayType,
      line: k.line,
      variantId,
      variantNo: k.variantNo,
      direction: k.direction,
      school,
      letters: school ? ['s'] : [],
      headsign: variant.destination,
      ownVariant: k.ownVariant,
      stops: variant.stops.map((stopId, n) => {
        const t = k.startMin * 60 + n * 120;
        return { stopId, arr: t, dep: t, timepoint: 1, how: 'source' };
      }).reduce((acc, s) => {
        // Słupek dwa razy pod rząd (3_5_0, 020-02) to jeden rekord z postojem (7.2 reguła 5).
        const last = acc.at(-1);
        if (last && last.stopId === s.stopId) last.dep = s.dep;
        else acc.push(s);
        return acc;
      }, []),
    });
  }
  return {
    operator: SLUG,
    day,
    inputs: [{ url: 'test://strona/1', sha: 'a'.repeat(64) }],
    trips,
    findings: [],
  };
}

/** Odjazdy „ze stron”: każdy odjazd kursu z każdego słupka poza krańcem. */
export function departuresOf(model) {
  const out = [];
  for (const t of model.trips) {
    t.stops.slice(0, -1).forEach((s) => out.push({ stopId: s.stopId, line: t.line, dayType: t.dayType, time: formatHms(s.dep) }));
  }
  return out;
}

/**
 * Zaślepka kontroli zewnętrznej o kształcie z CONTRACTS §8: odjazd ze strony ma odpowiednik,
 * gdy w paczce jest odjazd tej linii z tego słupka o tej godzinie.
 */
export function stubExternalControl(departures, { unrecognized = [] } = {}) {
  return async ({ files }) => {
    const st = parseCsv(files.get('stop_times.txt').toString('utf8'));
    const trips = new Map(parseCsv(files.get('trips.txt').toString('utf8')).map((t) => [t.trip_id, t]));
    const routes = new Map(parseCsv(files.get('routes.txt').toString('utf8')).map((r) => [r.route_id, r.route_short_name]));
    // Typ dnia z klucza kursu (6.3) — strona przewoźnika podaje odjazdy osobno dla każdego typu dnia.
    const have = new Set(st.filter((r) => r.pickup_type !== '1').map((r) => `${r.stop_id}|${routes.get(trips.get(r.trip_id)?.route_id)}|${r.trip_id.split('-')[1]}|${r.departure_time}`));
    const broken = departures.filter((d) => !have.has(`${d.stopId}|${d.line}|${d.dayType}|${d.time}`));
    return {
      pages: 1,
      departures: departures.length + unrecognized.length,
      matched: departures.length - broken.length,
      offByOne: [],
      onTwin: [],
      broken,
      unrecognized,
    };
  };
}

export const tmpDir = (prefix = 'gtfs-package-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** Instancja w katalogu tymczasowym: marka przykładowa, profil z repozytorium, cztery klasy danych. */
export function makeInstance(dir, { netex = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'examples', 'przyklad', 'brand.json'), path.join(dir, 'brand.json'));
  const instance = {
    public_url: 'http://localhost:8742',
    brand: 'brand.json',
    operators_dir: path.join(REPO_ROOT, 'operators'),
    operators: [SLUG],
    default_operator: SLUG,
    dirs: { raw: 'surowe', releases: 'wydania', rt: 'rt', out: 'wyniki' },
    modules: { siri: true, netex },
    sunset: '2027-06-30',
    listen: { host: '127.0.0.1', port: 8742 },
  };
  const file = path.join(dir, 'instance.json');
  fs.writeFileSync(file, `${JSON.stringify(instance, null, 2)}\n`);
  return loadInstance(file);
}

/** Jedna strona Rozkładu7xp w archiwum surowym doby — budowa szuka doby ze stronami. */
export function seedPages(cfg, { day = PAGES_DAY, body = '<html>rozklad</html>' } = {}) {
  const profile = cfg.operators.get(SLUG);
  const { documents } = openRawArchive(path.join(cfg.dirs.raw, SLUG), { tz: profile.tz, operator: SLUG });
  documents.put({ source: 'rozklad7xp', url: 'https://example.invalid/r7xp.php?cmd=rozID&ID=1', status: 200, body, tMs: Date.parse(`${day}T10:00:00Z`) });
}

/** Skróty wszystkich plików katalogu (rekurencyjnie) — do porównania „bajt w bajt”. */
export function treeDigest(dir) {
  const out = {};
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return out;
}

export { parseHms };
