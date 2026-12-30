// SERWER — nazwy pól w odpowiedziach (9.2, N17): po angielsku, jedna nazwa na rzecz, ta sama co
// w GTFS i GTFS-RT. Dawne nazwy mają tylko ścieżki wycofywane (9.4).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { parse } from 'yaml';
import { parseCsv } from '../src/lib/csv.mjs';
import { readZip } from '../src/lib/zip.mjs';
import * as keys from '../src/server/keys.mjs';
import { MODES, startFixtureServer } from './fixtures/server/harness.mjs';
import { SLUG, CLOSED_DAY, OPEN_DAY } from './fixtures/server/setup.mjs';

/** Własne odpowiedzi JSON: adres i ścieżka w opisie. Kanały GTFS-RT, SIRI i TIDES mają nazwy ze swoich standardów. */
const RESPONSES = [
  ['/gtfs/releases.json', '/gtfs/releases.json'],
  ['/gtfs-rt/archive', '/gtfs-rt/archive'],
  ['/stops.geojson', '/stops.geojson'],
  ['/routes.geojson', '/routes.geojson'],
  ['/routes.geojson?per=route', '/routes.geojson'],
  ['/v1/variants', '/v1/variants'],
  ['/v1/trip-register', '/v1/trip-register'],
  ['/v1/vehicles', '/v1/vehicles'],
  ['/v1/history/days', '/v1/history/days'],
  [`/v1/history/days/${CLOSED_DAY}`, '/v1/history/days/{date}'],
  [`/v1/history/days/${CLOSED_DAY}/journeys`, '/v1/history/days/{date}/journeys'],
  ['/v1/history/summary', '/v1/history/summary'],
  ['/v1/traffic', '/v1/traffic'],
  ['/v1/route-changes', '/v1/route-changes'],
  ['/reports/build.json', '/reports/build.json'],
  ['/reports/reconciliation.json', '/reports/reconciliation.json'],
];

/** Druga nazwa rzeczy, która ma już nazwę w GTFS albo GTFS-RT. */
const SECOND_NAMES = {
  route_id: ['line', 'lines', 'line_id', 'route'],
  trip_id: ['key', 'keys', 'trip'],
  trip_headsign: ['headsign', 'headsigns', 'destination'],
  direction_id: ['direction'],
  vehicle_id: ['vehicle', 'side'],
  block_id: ['brigade', 'brigades', 'block'],
  operator_trip_id: ['task', 'tasks'],
  variant_id: ['variant'],
  start_time: ['start', 'planned_start', 'reported_starts'],
  end_time: ['end'],
  latitude: ['lat'],
  longitude: ['lon', 'lng'],
  stop_id: ['stop', 'next_stop'],
  route_color: ['color'],
  route_text_color: ['text_color'],
  service_date: ['date', 'day'],
  timestamp: ['updated', 'read_ms'],
  feed_start_date: ['valid_from', 'valid', 'published'],
  feed_end_date: ['valid_to'],
  release: ['version'],
};
const FORBIDDEN = new Map(Object.entries(SECOND_NAMES).flatMap(([name, others]) => others.map((o) => [o, name])));

/** Polskie nazwy z plików na dysku i z odpowiedzi sprzed N17. */
function polishNames(names, out = new Set()) {
  for (const [key, rule] of Object.entries(names)) {
    const [name, inner] = Array.isArray(rule) ? rule : [rule, null];
    if (name !== key) out.add(key);
    if (inner && typeof inner === 'object') polishNames(inner, out);
  }
  return out;
}
const POLISH = new Set([...polishNames(keys.RELEASES), 'dni', 'dzien', 'od', 'do', 'razem', 'linie', 'godziny', 'slupki', 'mediana', 'obserwacji', 'punktualnosc',
  'poziomy', 'wlaczone', 'profil', 'sciezki', 'sciezka', 'wlasnyStan', 'wysoka', 'niska', 'tylko-człowiek', 'informacja', 'pojazdy']);
for (const name of ['profile', 'brand']) POLISH.delete(name); // w manifeście to skróty, ale same słowa są angielskie

function* fields(value, at = '') {
  if (Array.isArray(value)) for (const v of value) yield* fields(v, `${at}[]`);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      yield [k, `${at}.${k}`];
      yield* fields(v, `${at}.${k}`);
    }
  }
}
const badName = (k) => POLISH.has(k) || FORBIDDEN.has(k) || !/^[^A-Z]*$/.test(k);
/** Klucze słowników po identyfikatorze (`routes.L1`, `trips.R`) są danymi, nie nazwami pól. */
const isData = (k) => /^L?\d+[A-Z]?$|^[A-Z]{1,2}$|^\d/.test(k);
const badIn = (body) => [...new Set([...fields(body)].filter(([k]) => badName(k) && !isData(k)).map(([, at]) => at))];

/** Typ i postać wartości; `null` i pusta lista nic nie mówią o typie. */
function kindOf(v) {
  if (v === null || (Array.isArray(v) && !v.length)) return null;
  if (Array.isArray(v)) return `lista: ${[...new Set(v.map(kindOf).filter(Boolean))].sort().join(' albo ')}`;
  if (typeof v !== 'string') return typeof v;
  for (const [re, name] of [[/^\d{4}-\d\d-\d\dT/, 'chwila ISO 8601'], [/^\d{4}-\d\d-\d\d$/, 'RRRR-MM-DD'], [/^\d{8}$/, 'RRRRMMDD'], [/^\d\d:\d\d(:\d\d)?$/, 'godzina']]) {
    if (re.test(v)) return name === 'godzina' ? `godzina ${v.length === 8 ? 'GG:MM:SS' : 'GG:MM'}` : name;
  }
  return 'napis';
}
/** Słowniki, których klucze są danymi (nazwa pliku, typ dnia, reguła), a nie nazwami pól. */
const isMap = (name) => /_by_|^histogram|^(files|registers|convention)$/.test(name);
/** GeoJSON (RFC 7946) nazywa tak samo współrzędne punktu i linii. */
const GEOJSON = new Set(['coordinates']);

/** Dopisuje do `seen` typ każdego pola: nazwa → typ → gdzie. */
function collectKinds(value, where, seen) {
  if (Array.isArray(value)) for (const v of value) collectKinds(v, where, seen);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const kind = kindOf(v);
      if (kind && !isData(k) && !GEOJSON.has(k)) seen.set(k, new Map(seen.get(k)).set(kind, where));
      if (isMap(k) && v && typeof v === 'object') for (const x of Object.values(v)) collectKinds(x, where, seen);
      else collectKinds(v, where, seen);
    }
  }
}
const conflicts = (seen) => [...seen].filter(([, kinds]) => kinds.size > 1).map(([k, kinds]) => `${k}: ${[...kinds].map(([kind, at]) => `${kind} (${at})`).join(' / ')}`);

/** Typ pola w schemacie opisu, w tych samych słowach co `typeof`. */
function schemaKind(schema) {
  if (schema.$ref) return schema.$ref;
  const type = [].concat(schema.type ?? []).filter((t) => t !== 'null').map((t) => (t === 'integer' ? 'number' : t));
  return type[0] === 'array' ? `array: ${schema.items ? schemaKind(schema.items) : ''}` : type.join('|');
}

/** Pola odpowiedzi, których nie ma w schemacie opisu. */
function undocumented(value, schema, root, at = '') {
  if (schema.$ref) return undocumented(value, root.components.schemas[schema.$ref.split('/').at(-1)], root, at);
  if (Array.isArray(value)) return schema.items ? value.flatMap((v) => undocumented(v, schema.items, root, `${at}[]`)) : [];
  if (!value || typeof value !== 'object') return [];
  if (schema.additionalProperties) return Object.values(value).flatMap((v) => undocumented(v, schema.additionalProperties, root, `${at}.*`));
  if (!schema.properties) return [];
  return Object.entries(value).flatMap(([k, v]) => (schema.properties[k] ? undocumented(v, schema.properties[k], root, `${at}.${k}`) : [`${at}.${k}`]));
}

/** Nazwy pól w schematach opisu. */
function* schemaFields(schema, at) {
  if (!schema || typeof schema !== 'object') return;
  for (const [k, v] of Object.entries(schema.properties ?? {})) {
    yield [k, `${at}.${k}`, v];
    yield* schemaFields(v, `${at}.${k}`);
  }
  yield* schemaFields(schema.items, `${at}[]`);
  yield* schemaFields(schema.additionalProperties, `${at}.*`);
}

test('indeks wydań: nazwy angielskie, istniejące pole ma pierwszeństwo', () => {
  const index = { wydania: [{ wersja: 'a', liczby: { linii: 6 }, manifest: { waznyOd: '2026-12-01' }, bramka: { bledow: 0, kontrola_zewnetrzna: { zgodnych: 5 } }, przejete: { uwaga: 'u' } }] };
  assert.deepEqual(keys.english(index, keys.RELEASES), { releases: [{ release: 'a', counts: { route_count: 6 }, manifest: { feed_start_date: '20261201' }, gate: { error_count: 0, external_check: { matched_count: 5 } }, imported: { note: 'u' } }] });
  assert.deepEqual(keys.english({ wydania: [{ wersja: 'b', manifest: { valid_from: '2026-12-01', valid_to: '2027-02-28', pages_day: '2026-12-01' } }] }, keys.RELEASES), { releases: [{ release: 'b', manifest: { feed_start_date: '20261201', feed_end_date: '20270228', pages_day: '2026-12-01' } }] });
  assert.deepEqual(keys.english({ wydan: 1, count: 2 }, keys.RELEASES), { count: 2 });
  assert.equal(keys.english(null, keys.RELEASES), null);
});

test('raport uzgadniacza: nazwy wewnętrzne zamienione na każdym poziomie', () => {
  const report = {
    v: 1,
    trips: { stats: { proposals: { wysoka: 1, niska: 2, 'tylko-człowiek': 3, informacja: 4 }, trips: 9 }, examples: [{ key: 'Z1', line: '1', trips: ['Z1', 'Z2'], brigades: ['1A'], status: 'zastąpiony' }] },
    lines: { names: { examples: [{ line: '1', name: 'A–B' }] } },
    stops: { names: { examples: [{ stop: '005-01', name: 'Rynek' }] } },
  };
  assert.deepEqual(keys.reconciliationKeys(report), {
    v: 1,
    trip_checks: { stats: { proposal_counts: { high: 1, low: 2, human_only: 3, information: 4 }, trip_count: 9 }, examples: [{ trip_id: 'Z1', route_short_name: '1', trip_ids: ['Z1', 'Z2'], block_ids: ['1A'], status: 'replaced' }] },
    stop_checks: { names: { examples: [{ stop_name: 'Rynek', stop_id: '005-01' }] } },
    route_checks: { names: { examples: [{ route_long_name: 'A–B', route_short_name: '1' }] } },
  });
  assert.deepEqual(keys.reconciliationKeys({ v: 1 }), { v: 1 });
});

test('raport budowy: daty jak w feed_info.txt, NeTEx zostaje w swoich nazwach', () => {
  const report = { valid: { from: '2026-12-01', to: '2027-02-28' }, manifest: { valid_from: '2026-12-01', valid_to: '2027-02-28', sha: 'x' }, counts: { trips_by_line: { 1: 5 } }, diff: { files: { 'trips.txt': 'zmieniony' } }, derived: { netex: { Line: 6 } } };
  assert.deepEqual(keys.buildReportKeys(report), {
    counts: { trips_by_route: { 1: 5 } }, diff: { files: { 'trips.txt': 'changed' } }, feed_start_date: '20261201', feed_end_date: '20270228',
    manifest: { sha: 'x', feed_start_date: '20261201', feed_end_date: '20270228' }, derived: { netex: { Line: 6 } },
  });
});

for (const mode of MODES) {
  describe(`nazwy pól w odpowiedziach (${mode})`, () => {
    let s;
    let doc;
    const get = async (url) => {
      const res = await s.get(`/${SLUG}${url}`);
      assert.equal(res.status, 200, url);
      return res.json();
    };
    before(async () => {
      s = await startFixtureServer({ mode });
      doc = parse((await s.get(`/${SLUG}/openapi.yaml`)).text());
    });
    after(async () => { await s?.close?.(); });

    for (const [url, path] of RESPONSES) {
      test(url, async () => {
        const body = await get(url);
        assert.deepEqual(badIn(body), [], 'druga albo polska nazwa');
        const { schema } = Object.values(doc.paths[path].get.responses['200'].content)[0];
        if (schema) assert.deepEqual([...new Set(undocumented(body, schema, doc))], [], 'pola poza opisem');
      });
    }

    test('/status', async () => {
      const body = await get('/status');
      assert.deepEqual(badIn(body), []);
      assert.equal(typeof body.realtime.bound_count, 'number');
      assert.equal(typeof body.siri.enabled, 'boolean');
      assert.ok(body.siri.paths.length && body.netex.path);
    });

    test('archiwum RT: nazwy z GTFS-RT, doba zamknięta i bieżąca', async () => {
      for (const day of [CLOSED_DAY, OPEN_DAY]) {
        const res = await s.get(`/${SLUG}/gtfs-rt/archive/${day}.jsonl.gz`);
        assert.equal(res.status, 200);
        const rows = zlib.gunzipSync(res.body).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.ok(rows.length);
        assert.deepEqual(badIn(rows), [], day);
        for (const k of ['trip_id', 'route_id', 'vehicle_id', 'latitude', 'longitude', 'stop_id', 'timestamp']) assert.ok(k in rows[0], k);
      }
    });

    test('ta sama nazwa ma wszędzie ten sam typ i tę samą postać', async () => {
      const seen = new Map();
      for (const url of [...RESPONSES.map(([u]) => u), '/status']) collectKinds(await get(url), url, seen);
      for (const day of [CLOSED_DAY, OPEN_DAY]) {
        const res = await s.get(`/${SLUG}/gtfs-rt/archive/${day}.jsonl.gz`);
        collectKinds(zlib.gunzipSync(res.body).toString('utf8').trim().split('\n').map((l) => JSON.parse(l)), 'archiwum RT', seen);
      }
      assert.ok(seen.size > 100, 'za mało pól, żeby test coś znaczył');
      assert.deepEqual(conflicts(seen), []);
    });

    test('ta sama nazwa ma w opisie interfejsu jeden typ', async () => {
      for (const file of ['openapi.yaml', 'openapi.yaml?lang=en']) {
        const spec = parse((await s.get(`/${SLUG}/${file}`)).text());
        const seen = new Map();
        for (const [name, schema] of Object.entries(spec.components.schemas)) {
          if (name === 'Problem') continue; // kształt błędu z RFC 9457, `status` to w nim kod HTTP
          for (const [k, at, field] of schemaFields(schema, name)) {
            const kind = schemaKind(field);
            if (kind) seen.set(k, new Map(seen.get(k)).set(kind, at));
          }
        }
        assert.ok(seen.size > 50);
        assert.deepEqual(conflicts(seen), [], file);
      }
    });

    test('ta sama rzecz ma tę samą wartość pod tą samą nazwą', async () => {
      const { routes, variants } = await get('/v1/variants');
      const routeIds = new Set(routes.map((r) => r.route_id));
      assert.ok(variants.every((v) => routeIds.has(v.route_id)));
      const variantIds = new Set(variants.map((v) => v.variant_id));
      const shapes = (await get('/routes.geojson')).features.map((f) => f.properties);
      assert.ok(shapes.length && shapes.every((p) => routeIds.has(p.route_id) && variantIds.has(p.variant_id)));
      const zip = readZip((await s.get(`/${SLUG}/gtfs/static.zip`)).body);
      const tripIds = new Set(parseCsv(zip.get('trips.txt').toString('utf8')).map((t) => t.trip_id));
      const bound = (await get('/v1/vehicles')).vehicles.filter((v) => v.trip_id);
      assert.ok(bound.length);
      for (const v of bound) assert.ok(tripIds.has(v.trip_id) && routeIds.has(v.route_id), v.trip_id);
    });

    test('parametr o dawnej nazwie: 400 z nową nazwą, a nie odpowiedź bez filtra', async () => {
      for (const [url, name] of [
        ['/v1/variants?line=3', 'route_id'], ['/routes.geojson?line=3', 'route_id'], ['/v1/trip-register?line=3', 'route_id'],
        ['/v1/trip-register?key=Z1', 'trip_id'], [`/v1/history/summary?from=${CLOSED_DAY}&to=${CLOSED_DAY}&line=3`, 'route_id'],
      ]) {
        const res = await s.get(`/${SLUG}${url}`);
        assert.equal(res.status, 400, url);
        assert.ok(res.json().detail.includes(name), url);
      }
      assert.equal((await s.get(`/${SLUG}/routes.geojson?per=line`)).status, 400);
    });

    test('ścieżka wycofywana shapes.geojson zachowuje dawne nazwy', async () => {
      const all = (await get('/shapes.geojson')).features;
      const only3 = (await get('/shapes.geojson?line=3')).features;
      assert.ok(only3.length && only3.length < all.length);
      for (const { properties: p } of only3) {
        assert.equal(p.line, '3');
        assert.match(p.color, /^#/);
        for (const k of ['name', 'variant', 'headsigns']) assert.ok(k in p, k);
      }
    });

    test('opis interfejsu nie zna drugich nazw', () => {
      const bad = [];
      for (const [path, item] of Object.entries(doc.paths)) {
        if (item.get?.deprecated || path.startsWith('/siri/')) continue;
        for (const p of item.get?.parameters ?? []) if (p.in === 'query' && badName(p.name)) bad.push(`${path}?${p.name}`);
      }
      for (const [name, schema] of Object.entries(doc.components.schemas)) {
        for (const [k, at] of schemaFields(schema, name)) if (badName(k)) bad.push(at);
      }
      assert.deepEqual(bad, []);
    });
  });
}
