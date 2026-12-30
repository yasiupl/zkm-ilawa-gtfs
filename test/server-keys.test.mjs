// SERWER — nazwy pól w odpowiedziach własnego API (9.2, N17): angielskie wszędzie, polskich
// nie ma. Opis interfejsu wymienia każde pole.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import * as keys from '../src/server/keys.mjs';
import { MODES, startFixtureServer } from './fixtures/server/harness.mjs';
import { SLUG, CLOSED_DAY } from './fixtures/server/setup.mjs';

const RESPONSES = [
  ['/gtfs/releases.json', '/gtfs/releases.json', keys.RELEASES],
  ['/gtfs-rt/archive', '/gtfs-rt/archive', keys.ARCHIVE],
  ['/v1/history/days', '/v1/history/days', keys.HISTORY_DAYS],
  [`/v1/history/days/${CLOSED_DAY}`, '/v1/history/days/{date}', keys.HISTORY_DAY],
  ['/v1/history/summary', '/v1/history/summary', keys.HISTORY_SUMMARY],
];

/** Wszystkie polskie nazwy ze słowników, także zagnieżdżone. */
function polishNames(names, out = new Set()) {
  for (const [key, rule] of Object.entries(names)) {
    const [name, inner] = Array.isArray(rule) ? rule : [rule, null];
    if (name !== key) out.add(key);
    if (inner && typeof inner === 'object') polishNames(inner, out);
  }
  return out;
}
const POLISH = new Set([...RESPONSES.flatMap(([, , names]) => [...polishNames(names)]), 'poziomy', 'wlaczone', 'profil', 'sciezki', 'sciezka', 'wlasnyStan', 'wysoka', 'niska', 'tylko-człowiek', 'informacja', 'pojazdy']);

function* keyPaths(value, at = '') {
  if (Array.isArray(value)) for (const v of value) yield* keyPaths(v, `${at}[]`);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      yield [k, `${at}.${k}`];
      yield* keyPaths(v, `${at}.${k}`);
    }
  }
}
const polishIn = (body) => [...keyPaths(body)].filter(([k]) => POLISH.has(k)).map(([, at]) => at);

/** Pola odpowiedzi, których nie ma w schemacie opisu. */
function undocumented(value, schema, root, at = '') {
  if (schema.$ref) return undocumented(value, root.components.schemas[schema.$ref.split('/').at(-1)], root, at);
  if (Array.isArray(value)) return schema.items ? value.flatMap((v) => undocumented(v, schema.items, root, `${at}[]`)) : [];
  if (!value || typeof value !== 'object') return [];
  if (schema.additionalProperties) return Object.values(value).flatMap((v) => undocumented(v, schema.additionalProperties, root, `${at}.*`));
  if (!schema.properties) return [];
  return Object.entries(value).flatMap(([k, v]) => (schema.properties[k] ? undocumented(v, schema.properties[k], root, `${at}.${k}`) : [`${at}.${k}`]));
}

test('angielskie nazwy zastępują polskie, istniejące pole ma pierwszeństwo', () => {
  const old = { dzien: '2026-12-01', service_date: '2026-12-01', razem: { obserwacji: 2, p90: 5 }, linie: { 1: { mediana: 3 } }, zakres: null };
  assert.deepEqual(keys.english(old, keys.HISTORY_DAY), { service_date: '2026-12-01', total: { observations: 2, p90: 5 }, lines: { 1: { median: 3 } }, range: null });
  assert.equal(keys.english(null, keys.HISTORY_DAY), null);

  const manifest = { wydania: [{ wersja: 'a', liczby: { linii: 6 }, manifest: { waznyOd: 'x', valid_from: 'y' }, bramka: { bledow: 0, kontrola_zewnetrzna: { zgodnych: 5 } }, przejete: { uwaga: 'u' } }] };
  assert.deepEqual(keys.english(manifest, keys.RELEASES).releases, [{ version: 'a', counts: { routes: 6 }, manifest: { valid_from: 'y' }, gate: { errors: 0, external_check: { matched: 5 } }, imported: { note: 'u' } }]);

  const report = { trips: { stats: { proposals: { wysoka: 1, niska: 2, 'tylko-człowiek': 3, informacja: 4 } } } };
  assert.deepEqual(keys.reconciliationKeys(report).trips.stats.proposals, { high: 1, low: 2, human_only: 3, information: 4 });
  assert.deepEqual(keys.reconciliationKeys({ v: 1 }), { v: 1 });
});

for (const mode of MODES) {
  describe(`nazwy pól w odpowiedziach (${mode})`, () => {
    let s;
    let doc;
    before(async () => {
      s = await startFixtureServer({ mode });
      doc = parse((await s.get(`/${SLUG}/openapi.yaml`)).text());
    });
    after(async () => { await s?.close?.(); });

    for (const [url, path, names] of RESPONSES) {
      test(url, async () => {
        const res = await s.get(`/${SLUG}${url}`);
        assert.equal(res.status, 200);
        const body = JSON.parse(res.text());
        assert.deepEqual(polishIn(body), []);
        assert.ok(Object.values(names).some((rule) => Object.hasOwn(body, Array.isArray(rule) ? rule[0] : rule)), 'brak angielskich pól');
        const schema = doc.paths[path].get.responses['200'].content['application/json'].schema;
        assert.deepEqual([...new Set(undocumented(body, schema, doc))], [], 'pola poza opisem');
      });
    }

    test('/status', async () => {
      const body = JSON.parse((await s.get('/status')).text());
      assert.deepEqual(polishIn(body), []);
      assert.ok(body.matched.levels);
      assert.equal(typeof body.siri.enabled, 'boolean');
      assert.ok(body.siri.paths.length && body.netex.path);
    });
  });
}
